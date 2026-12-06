import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AwsBlock, AwsError, remoteNodeLine, SSH_WAIT_S, sshWaitOf, waitSsh } from "../src/remote/instance.ts";
import {
	laneName,
	loadRemoteCfg,
	type RemoteStep,
	remoteHooks,
	runSteps,
	transportFailure,
} from "../src/remote/suite.ts";
import { RemoteUnreachable } from "../src/testpool/suite.ts";
import { withHooks } from "./support/hooks.ts";

// Ticket t01: a rented machine that is no longer running must send the landing back to this machine at once, not after
// the ssh wait. The ssh is a fake executable on PATH that never answers (exit 255); no real machine is contacted.

function withDeadSsh<T>(body: () => T): T {
	const dir = mkdtempSync(join(tmpdir(), "remote-fallback-"));
	const saved = process.env.PATH;
	try {
		mkdirSync(join(dir, "bin"));
		writeFileSync(
			join(dir, "bin", "ssh"),
			"#!/bin/sh\necho 'ssh: connect to host 192.0.2.1 port 22: Operation timed out' >&2\nexit 255\n",
		);
		chmodSync(join(dir, "bin", "ssh"), 0o755);
		process.env.PATH = `${join(dir, "bin")}:${saved ?? ""}`;
		return body();
	} finally {
		process.env.PATH = saved;
		rmSync(dir, { recursive: true, force: true });
	}
}

const cfg = { user: "suite" };

test("a terminated instance ends the ssh wait on the first failed attempt", () => {
	let slept = 0;
	let now = 0;
	withDeadSsh(() =>
		assert.throws(
			() =>
				waitSsh(
					cfg,
					"192.0.2.1",
					300,
					(s) => {
						slept += s;
						now += s;
					},
					() => now,
					() => "terminated",
				),
			(e: unknown) => e instanceof AwsError && /instance is terminated, not running/.test(e.message),
		),
	);
	assert.equal(slept, 0);
});

test("a running instance that never answers gives up within the configured wait", () => {
	let now = 0;
	withDeadSsh(() =>
		assert.throws(
			() =>
				waitSsh(
					cfg,
					"192.0.2.1",
					20,
					(s) => {
						now += s;
					},
					() => now,
					() => "running",
				),
			(e: unknown) => e instanceof AwsError && /not ready after 20 s: ssh did not answer \(exit 255/.test(e.message),
		),
	);
	assert.ok(now <= 30, `waited ${now} s past a 20 s ceiling`);
});

test("the ssh wait ceiling comes from landing.remote.aws.ssh_wait_s, SSH_WAIT_S when unset", () => {
	const a = {
		profile: "p",
		region: "r",
		instance_type: "t",
		key_name: "k",
		security_group: "s",
		tag: "a=b",
	} as AwsBlock;
	assert.equal(sshWaitOf(a), SSH_WAIT_S);
	assert.equal(sshWaitOf({ ...a, ssh_wait_s: 90 }), 90);
	assert.equal(sshWaitOf({ ...a, ssh_wait_s: 0 }), SSH_WAIT_S);
});

test("ssh that never answers gives up at the answer ceiling, not the ready ceiling", () => {
	let now = 0;
	withDeadSsh(() =>
		assert.throws(
			() =>
				waitSsh(
					cfg,
					"192.0.2.1",
					300,
					(s) => {
						now += s;
					},
					() => now,
					() => "running",
					120,
				),
			(e: unknown) => e instanceof AwsError && /not ready after 120 s: ssh did not answer/.test(e.message),
		),
	);
	assert.ok(now >= 120 && now < 300, `gave up after ${now} s`);
});

test("once ssh has answered, the wait for the ready file runs to the ready ceiling", () => {
	const dir = mkdtempSync(join(tmpdir(), "remote-fallback-"));
	const saved = process.env.PATH;
	let now = 0;
	try {
		mkdirSync(join(dir, "bin"));
		writeFileSync(join(dir, "bin", "ssh"), "#!/bin/sh\nexit 1\n");
		chmodSync(join(dir, "bin", "ssh"), 0o755);
		process.env.PATH = `${join(dir, "bin")}:${saved ?? ""}`;
		assert.throws(
			() =>
				waitSsh(
					cfg,
					"192.0.2.1",
					300,
					(s) => {
						now += s;
					},
					() => now,
					() => "running",
					120,
				),
			(e: unknown) => e instanceof AwsError && /not ready after 300 s: ssh answered/.test(e.message),
		);
	} finally {
		process.env.PATH = saved;
		rmSync(dir, { recursive: true, force: true });
	}
	assert.ok(now >= 300, `gave up after ${now} s`);
});

// t49: a remote that cannot install the lock's dependencies (npm exits 1, no network) sends the node steps back to
// this machine as an infra failure; they are not red on the remote's word. The remote is the local shim.
test("npm ci failing on the remote: the node step is rerun here and not red", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-deps-fail-")));
	const lines: string[] = [];
	const restore = withHooks({ say: (m) => lines.push(m) });
	try {
		const tree = join(root, "repo");
		mkdirSync(tree);
		writeFileSync(join(tree, "package.json"), '{"name":"t"}\n');
		writeFileSync(join(tree, "package-lock.json"), '{"lockfileVersion":3}\n');
		const git = (...a: string[]) => spawnSync("git", ["-C", tree, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
		git("init", "-q");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		const npm = join(root, "npm");
		writeFileSync(npm, "#!/bin/sh\necho 'npm error network ENOTFOUND registry.npmjs.org' >&2\nexit 1\n");
		chmodSync(npm, 0o755);
		const c = {
			...loadRemoteCfg(),
			enabled: true,
			host: "shim",
			python: "python3",
			node: "node",
			npm,
			aws: null,
			local_only: [],
			jobs: 1,
		};
		const step: RemoteStep = ["n", [process.execPath, "-e", "console.log('here')"], undefined];
		const got = await runSteps(tree, [step], c, join(root, "remote_home"));
		const r = got.n;
		assert.ok(r, "no result for the node step");
		assert.deepEqual([r.ok, r.infra, r.tail.at(-1)], [true, false, "here"], r.line);
		assert.match(
			r.line,
			/rerun here: remote dependencies failed to install \(npm ci rc 1: npm error network ENOTFOUND/,
		);
		assert.ok(
			lines.some((l) => l.startsWith("remote dependencies failed to install")),
			lines.join("\n"),
		);
	} finally {
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

// t49 item 4: up prints the remote's `node -v` once ssh answers; an ssh that cannot run it says why, not nothing.
test("the remote node line names the failure when node -v cannot run", () => {
	const line = withDeadSsh(() => remoteNodeLine(cfg, "192.0.2.1"));
	assert.match(line, /^node: missing \(node -v exit 255: ssh: connect to host/);
});

// t74a: 2026-11-02 rsync to i-0aaaaaaaaaaaaaaa1 connected and then held 21 min at 0% CPU (ConnectTimeout bounds only the
// connect). The fake rsync below connects and never sends: it gives up (rc 30, as rsync does) only when it was given
// --timeout, and otherwise sits for HANG_S, after which the run goes on as if synced. The landing must get the infra
// refusal (RemoteUnreachable, which sends it back to this machine) within the timeout, not after the hang.
const HANG_S = 4;

test("an rsync whose peer connects and then goes silent ends at --timeout as an infra refusal and not a hang", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-io-hang-")));
	const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
	try {
		const tree = join(root, "repo");
		mkdirSync(tree);
		writeFileSync(join(tree, "a.txt"), "a\n");
		spawnSync("git", ["-C", tree, "init", "-q"]);
		spawnSync("git", ["-C", tree, "add", "."]);
		const bin = join(root, "bin");
		mkdirSync(bin);
		mkdirSync(join(root, "home"));
		writeFileSync(join(bin, "ssh"), "#!/bin/sh\nexit 0\n");
		writeFileSync(
			join(bin, "rsync"),
			`#!/bin/sh\nfor a in "$@"; do case "$a" in --timeout=*) echo "[sender] io timeout after \${a#--timeout=} seconds -- exiting" >&2; exit 30;; esac; done\nsleep ${HANG_S}\nexit 0\n`,
		);
		chmodSync(join(bin, "ssh"), 0o755);
		chmodSync(join(bin, "rsync"), 0o755);
		process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
		process.env.HOME = join(root, "home");
		const c = { ...loadRemoteCfg(), enabled: true, host: "192.0.2.1", aws: null, local_only: [], rsync_timeout: 1 };
		const step: RemoteStep = ["s", ["true"], undefined];
		const t0 = performance.now();
		await assert.rejects(
			() => runSteps(tree, [step], c, null, 1),
			(e: unknown) =>
				e instanceof RemoteUnreachable && /rsync to the remote failed \(rc 30\): .*io timeout/.test(e.message),
		);
		const took = (performance.now() - t0) / 1000;
		assert.ok(took < HANG_S, `took ${took.toFixed(1)} s: waited out the hang instead of the timeout`);
	} finally {
		process.env.PATH = saved.PATH;
		process.env.HOME = saved.HOME;
		rmSync(root, { recursive: true, force: true });
	}
});

// t104: 2026-11-04 33b2 landing: 37 suite steps came back `FAILED rc 255` with the tail
// `mux_client_request_session: read from master failed: Broken pipe`. rc 255 is ssh's own exit code, a transport
// failure and not a red test; the step must be rerun and only the rerun's verdict counts. Which 255 is ssh's:
// one with ssh's own words in its tail, or a bare one after which the machine's ssh master is gone or is not the one the
// call started with (a mux client prints nothing when its master dies mid-step: second cloud review, OpenSSH 9.6p1).
// A bare 255 with the same master still up is the test's own verdict.
const BROKEN_PIPE = "mux_client_request_session: read from master failed: Broken pipe";
const HOST_A = "192.0.2.1";
const HOST_B = "192.0.2.2";

// How a machine answers a step command (one that carries MARK_STEP); setup commands always answer.
type Mode =
	| "broken" // the session could not be set up: mux_client text, rc 255
	| "dropped" // a connection that is not multiplexed lost the remote: `Connection to <host> closed by remote host.`
	| "keepalive" // a connection that is not multiplexed gave up on keepalive: `Timeout, server <host> not responding.`
	| "killed" // a multiplexed step: the master died mid-step, rc 255, nothing printed, the master is gone
	| "respawned" // a multiplexed step: the master died mid-step and another took its place (new pid), rc 255, nothing printed
	| "silent" // rc 255 with no text and the master still up (a test that exits 255 by itself)
	| "app" // rc 255 with a test's own output that names a refused connection, the master still up
	| "missing" // the command is not there: rc 127
	| "slow" // answers, after a second
	| "hang"; // never answers; exits 255 when killed

interface Scenario {
	steps: RemoteStep[];
	modes: Partial<Record<string, Mode>>;
	peers: SuiteCfgLike[];
	jobs?: number;
	timeout?: number;
	// steps of a peer's own landing running at the same time on that peer (host HOST_B)
	own?: RemoteStep[];
}
type SuiteCfgLike = { host: string; task: string; jobs?: number };

const peer = (host: string, jobs = 1): SuiteCfgLike => ({ host, task: `t-${host}`, jobs });

// Runs `steps` on HOST_A through a fake ssh/rsync pair. Every step command is logged with its target; `-O check`
// answers from a pid file per target (present: `Master running (pid=N)`, absent: ssh's real "No such file" text).
async function onBrokenMasters(opts: Scenario) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-255-")));
	const saved = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		MODES: process.env.T104_MODES,
		LOG: process.env.T104_LOG,
		PIDS: process.env.T104_PIDS,
	};
	const peersWas = remoteHooks.peers;
	const sleepWas = remoteHooks.sleep;
	const lines: string[] = [];
	const restore = withHooks({ say: (m) => lines.push(m) });
	try {
		const tree = join(root, "repo");
		mkdirSync(tree);
		writeFileSync(join(tree, "a.txt"), "a\n");
		spawnSync("git", ["-C", tree, "init", "-q"]);
		spawnSync("git", ["-C", tree, "add", "."]);
		const bin = join(root, "bin");
		mkdirSync(bin);
		mkdirSync(join(root, "home"));
		mkdirSync(join(root, "pids"));
		writeFileSync(
			join(bin, "ssh"),
			[
				"#!/bin/sh",
				'for a in "$@"; do prev="$last"; last="$a"; case "$a" in check) chk=1;; esac; done',
				'if [ -n "$chk" ]; then',
				'  if [ -f "$T104_PIDS/$last" ]; then echo "Master running (pid=$(cat "$T104_PIDS/$last"))" >&2; exit 0; fi',
				'  echo "Control socket connect($last): No such file or directory" >&2; exit 255',
				"fi",
				'case "$last" in *MARK_STEP*) echo "$prev" >> "$T104_LOG"',
				'  mode=$(grep "^$prev=" "$T104_MODES" | cut -d= -f2)',
				'  case "$mode" in',
				`    broken) echo '${BROKEN_PIPE}' >&2; exit 255;;`,
				"    dropped) echo 'Connection to 192.0.2.1 closed by remote host.' >&2; exit 255;;",
				"    keepalive) echo 'Timeout, server 192.0.2.1 not responding.' >&2; exit 255;;",
				'    killed) rm -f "$T104_PIDS/$prev"; exit 255;;',
				'    respawned) echo 777 > "$T104_PIDS/$prev"; exit 255;;',
				"    silent) exit 255;;",
				"    app) echo 'ConnectionRefusedError: [Errno 111] Connection refused' >&2; exit 255;;",
				"    missing) echo 'sh: x: command not found' >&2; exit 127;;",
				"    slow) sleep 1;;",
				"    hang) trap 'rm -f \"$T104_PIDS/$prev\"; exit 255' TERM; sleep 5 & wait $!;;",
				"  esac;;",
				"esac",
				"exit 0",
				"",
			].join("\n"),
		);
		writeFileSync(join(bin, "rsync"), "#!/bin/sh\ncat >/dev/null\nexit 0\n");
		chmodSync(join(bin, "ssh"), 0o755);
		chmodSync(join(bin, "rsync"), 0o755);
		writeFileSync(join(root, "ssh.log"), "");
		writeFileSync(
			join(root, "modes"),
			`${Object.entries(opts.modes)
				.map(([h, m]) => `suite@${h}=${m}`)
				.join("\n")}\n`,
		);
		for (const h of [HOST_A, HOST_B, ...opts.peers.map((p) => p.host)])
			writeFileSync(join(root, "pids", `suite@${h}`), "100\n");
		process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
		process.env.HOME = join(root, "home");
		process.env.T104_MODES = join(root, "modes");
		process.env.T104_LOG = join(root, "ssh.log");
		process.env.T104_PIDS = join(root, "pids");
		remoteHooks.sleep = () => {};
		const base = {
			...loadRemoteCfg(),
			enabled: true,
			aws: null,
			local_only: [],
			jobs: opts.jobs ?? 1,
			...(opts.timeout ? { step_timeout: opts.timeout } : {}),
		};
		const c = { ...base, host: HOST_A, task: "a" };
		remoteHooks.peers = () => opts.peers.map((p) => ({ ...base, ...p }));
		const logOf = () => readFileSync(join(root, "ssh.log"), "utf8").split("\n").filter(Boolean);
		let ownRun: Promise<unknown> | null = null;
		if (opts.own) {
			ownRun = runSteps(tree, opts.own, { ...base, host: HOST_B, task: `t-${HOST_B}`, jobs: 1 }, null, 1);
			for (let i = 0; i < 150 && !logOf().includes(`suite@${HOST_B}`); i++)
				await new Promise((r) => setTimeout(r, 20));
		}
		const got = await runSteps(tree, opts.steps, c, null, opts.jobs ?? 1);
		await ownRun;
		return { got, lines, log: logOf() };
	} finally {
		remoteHooks.peers = peersWas;
		remoteHooks.sleep = sleepWas;
		restore();
		process.env.PATH = saved.PATH;
		process.env.HOME = saved.HOME;
		for (const [k, v] of [
			["T104_MODES", saved.MODES],
			["T104_LOG", saved.LOG],
			["T104_PIDS", saved.PIDS],
		] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(root, { recursive: true, force: true });
	}
}

const stepOf = (label: string, body: string): RemoteStep => [label, ["sh", "-c", `${body} # MARK_STEP`], undefined];
const A = `suite@${HOST_A}`;
const B = `suite@${HOST_B}`;
const oks = (got: Record<string, { ok: boolean } | null>) => Object.values(got).map((r) => r?.ok);

test("a remote step that dies with ssh rc 255 is rerun here and its green rerun is not red", async () => {
	const { got, lines } = await onBrokenMasters({
		steps: [stepOf("s", "exit 0")],
		modes: { [HOST_A]: "broken" },
		peers: [],
	});
	assert.equal(got.s?.ok, true, `${got.s?.line}`);
	assert.ok(
		lines.some((l) => /^s: .*fallback/.test(l) && l.includes("Broken pipe")),
		lines.join("\n"),
	);
});

test("with no machine left the rerun here decides: a red rerun is red", async () => {
	const { got } = await onBrokenMasters({
		steps: [stepOf("s", "exit 1")],
		modes: { [HOST_A]: "broken" },
		peers: [],
	});
	assert.equal(got.s?.ok, false);
	assert.match(got.s?.line ?? "", /FAILED rc 1/);
});

test("another live machine takes the step first; the local command (red) never runs; the green line names both", async () => {
	const { got, lines, log } = await onBrokenMasters({
		steps: [stepOf("s", "exit 1")],
		modes: { [HOST_A]: "broken" },
		peers: [peer(HOST_B)],
	});
	assert.equal(got.s?.ok, true, `${got.s?.line}`);
	assert.deepEqual(log, [A, B]);
	assert.ok(
		lines.some((l) => new RegExp(`^s: fallback ${HOST_A} -> ${HOST_B}`).test(l)),
		lines.join("\n"),
	);
	assert.ok((got.s?.line ?? "").includes(`[rerun on another machine: ${HOST_A} -> ${HOST_B}]`), got.s?.line);
});

test("both machines broken: a step goes once to the peer and once here, then stops", async () => {
	const { got, lines, log } = await onBrokenMasters({
		steps: [stepOf("s", "exit 255")],
		modes: { [HOST_A]: "broken", [HOST_B]: "broken" },
		peers: [peer(HOST_B)],
	});
	// the local command exits 255 by itself: red, not another round
	assert.equal(got.s?.ok, false);
	assert.match(got.s?.line ?? "", /FAILED rc 255/);
	assert.deepEqual(log, [A, B]);
	assert.ok(
		lines.some((l) => /fallback .* -> local/.test(l)),
		lines.join("\n"),
	);
	assert.ok(
		lines.some((l) => /transport failed for 1 step\(s\): 0 rerun on another machine, 1 rerun here/.test(l)),
		lines.join("\n"),
	);
});

test("a machine whose master broke gets no further steps", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0"), stepOf("c", "exit 0")],
		modes: { [HOST_A]: "broken" },
		peers: [],
	});
	assert.deepEqual(oks(got), [true, true, true]);
	assert.deepEqual(log, [A]);
});

// ---- cloud review t104, round one ----

test("a peer's own silent 255 with its master still up is that step's verdict and does not condemn the peer (P2)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "broken", [HOST_B]: "silent" },
		peers: [peer(HOST_B)],
	});
	assert.deepEqual(oks(got), [false, false]);
	assert.deepEqual(log, [A, B, B]);
});

test("a peer that cannot be synced is said once and the step goes home; a host=auto peer is named by its task (S2, P3)", async () => {
	const { got, lines } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0")],
		modes: { [HOST_A]: "broken" },
		peers: [{ host: "auto", task: "t-auto" }],
	});
	assert.equal(got.a?.ok, true, got.a?.line);
	assert.ok(
		lines.some((l) => /peer t-auto failed to sync/.test(l)),
		lines.join("\n"),
	);
});

test("a peer that lacks the command is rerun here and is not counted as a moved step (S5)", async () => {
	const { got, lines } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0")],
		modes: { [HOST_A]: "broken", [HOST_B]: "missing" },
		peers: [peer(HOST_B)],
	});
	assert.equal(got.a?.ok, true, got.a?.line);
	assert.ok(
		lines.some((l) => /0 rerun on another machine/.test(l)),
		lines.join("\n"),
	);
});

test("a peer takes no more rerouted steps than its slots: the step that finds it full goes home (P4)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "broken", [HOST_B]: "slow" },
		peers: [peer(HOST_B, 1)],
		jobs: 2,
	});
	assert.deepEqual(oks(got), [true, true]);
	assert.equal(log.filter((h) => h === B).length, 1, log.join(","));
});

test("a host=auto machine is named by its task, a fixed host by its address (P3)", () => {
	const base = { aws: null };
	assert.equal(laneName({ ...base, host: "auto", task: "land-2" }), "land-2");
	assert.equal(laneName({ ...base, host: "auto", task: null }), "landing");
	assert.equal(laneName({ ...base, host: HOST_B, task: "x" }), HOST_B);
});

// ---- cloud review t104, round two ----

// A mux client prints nothing when its master dies mid-step. The only witness is the master itself.
test("a bare 255 after which the master is gone is ssh's: rerouted, and the machine takes no more steps (P1)", async () => {
	const { got, lines, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "killed" },
		peers: [peer(HOST_B)],
	});
	assert.deepEqual(oks(got), [true, true]);
	assert.deepEqual(log, [A, B, B]);
	assert.ok(
		lines.some((l) => /^a: fallback .*master/.test(l) || /^a: fallback/.test(l)),
		lines.join("\n"),
	);
});

test("a bare 255 after which another master has taken over (new pid) is ssh's: rerouted (P1)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0")],
		modes: { [HOST_A]: "respawned" },
		peers: [peer(HOST_B)],
	});
	assert.deepEqual(oks(got), [true]);
	assert.deepEqual(log, [A, B]);
});

test("a bare 255 with the same master still up is the test's own red: not rerouted, the machine keeps its steps (P1)", async () => {
	const { got, lines, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "silent" },
		peers: [peer(HOST_B)],
	});
	assert.deepEqual(oks(got), [false, false]);
	assert.match(got.a?.line ?? "", /FAILED rc 255/);
	assert.deepEqual(log, [A, A]);
	assert.ok(
		lines.every((l) => !/fallback/.test(l)),
		lines.join("\n"),
	);
});

test("a 255 whose output names a refused connection but whose master is up is the test's own: red, not rerouted (S1)", async () => {
	const { got, lines } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "app" },
		peers: [peer(HOST_B)],
	});
	assert.deepEqual(oks(got), [false, false]);
	assert.ok(
		lines.every((l) => !/fallback/.test(l)),
		lines.join("\n"),
	);
});

test("a connection that is not multiplexed and lost the remote prints ssh's words: rerouted, machine dead (S2a)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "dropped" },
		peers: [],
	});
	assert.deepEqual(oks(got), [true, true]);
	assert.deepEqual(log, [A]);
});

test("keepalive giving up on a connection that is not multiplexed prints ssh's words: rerouted, machine dead (S1c)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "keepalive" },
		peers: [],
	});
	assert.deepEqual(oks(got), [true, true]);
	assert.deepEqual(log, [A]);
});

test("a peer whose ssh broke is dead for the rest of the call: the next rerouted step does not go to it (S2b)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0"), stepOf("b", "exit 0")],
		modes: { [HOST_A]: "broken", [HOST_B]: "broken" },
		peers: [peer(HOST_B)],
	});
	assert.deepEqual(oks(got), [true, true]);
	assert.deepEqual(log, [A, B]);
});

test("a step that timed out is a timeout, not a transport failure, even when its ssh exits 255 (S2c)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("s", "exit 0")],
		modes: { [HOST_A]: "hang" },
		peers: [peer(HOST_B)],
		timeout: 1,
	});
	assert.equal(got.s?.ok, false);
	assert.match(got.s?.line ?? "", /rc 124/);
	assert.deepEqual(log, [A]);
});

test("steps the peer is running for its own landing count against its slots: the rerouted step goes home (P2)", async () => {
	const { got, log } = await onBrokenMasters({
		steps: [stepOf("a", "exit 0")],
		modes: { [HOST_A]: "broken", [HOST_B]: "slow" },
		peers: [peer(HOST_B, 1)],
		own: [stepOf("own", "exit 0")],
	});
	assert.deepEqual(oks(got), [true]);
	assert.deepEqual(
		log.filter((h) => h === B),
		[B],
	);
});

// ssh's own words, copied from OpenSSH_9.6p1 (second cloud review), with the \r a tty adds; and a test's own words
test("transportFailure reads ssh's words and nothing a test prints (S1, S2)", () => {
	const t = { status: 255, timedOut: false };
	for (const text of [
		"Connection to 127.0.0.1 closed by remote host.\r",
		"Timeout, server 127.0.0.1 not responding.\r",
		"ssh: connect to host 127.0.0.1 port 2299: Connection refused",
		"ssh: connect to host 127.0.0.1 port 22: Connection timed out",
		"Connection closed by 127.0.0.1 port 22",
		"kex_exchange_identification: read: Connection reset by peer",
		"kex_exchange_identification: Connection closed by remote host banner exchange",
		BROKEN_PIPE,
		"client_loop: send disconnect: Broken pipe",
		"packet_write_wait: Connection to 127.0.0.1 port 22: Broken pipe",
	])
		assert.equal(transportFailure(t, [text]), true, text);
	for (const text of [
		"ConnectionRefusedError: [Errno 111] Connection refused",
		"curl: (7) Failed to connect to localhost port 8080 after 0 ms: Connection refused",
		"AssertionError: expected 'Connection closed by peer'",
		"started",
		"",
	])
		assert.equal(transportFailure(t, [text]), false, text);
	assert.equal(transportFailure({ status: 255, timedOut: true }, [BROKEN_PIPE]), false);
	assert.equal(transportFailure({ status: 1, timedOut: false }, [BROKEN_PIPE]), false);
});

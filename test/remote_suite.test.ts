import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { remoteSuiteMain } from "../src/cli/remote_suite.ts";
import { parseJsonText, pythonKeys } from "../src/core/python_text.ts";
import {
	AwsError,
	awsBin,
	down,
	epochOf,
	instanceHooks,
	instanceLines,
	instanceSeams,
	isoOfEpoch,
	keepOf,
	readInstanceState,
	SSH_AUTO_OPTS,
	up,
	writeInstanceState,
} from "../src/remote/instance.ts";
import {
	closeMaster,
	controlOpts,
	doctor,
	effectiveJobs,
	ensureMachine,
	infraFailure,
	loadRemoteCfg,
	lockKey,
	RETRY_SLEEP,
	type RemoteStep,
	type Res,
	reachable,
	remoteArgv,
	remoteHooks,
	remoteSuite,
	resolveHost,
	result,
	runner,
	runSteps,
	Shim,
	Ssh,
	type SuiteCfg,
	stepRuntime,
	syncSet,
	taskCfg,
} from "../src/remote/suite.ts";
import { opts, RemoteUnreachable, suiteSteps } from "../src/testpool/suite.ts";
import { sh } from "./support/git.ts";
import { withHooks } from "./support/hooks.ts";

// tools/test_remote_suite.py. The remote is the local shim (the same sync and execution path with ssh replaced by a
// local subprocess and the remote home by a temporary directory); the cloud is a fake `aws` and a fake `ssh` on PATH.
// Python's mock.patch becomes the exported seams (remoteHooks, instanceHooks, instanceSeams, withHooks), restored
// after each test.

const PY = "python3";
const REMOTE_CLI = fileURLToPath(new URL("../src/cli/remote_suite.ts", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const FAKE_AWS_SCRIPT = String.raw`#!/usr/bin/env python3
import json, os, sys
d = os.environ["FAKE_AWS_DIR"]
args = sys.argv[1:]
open(d + "/log.jsonl", "a").write(json.dumps(args) + "\n")
sp = d + "/state.json"
st = json.load(open(sp)) if os.path.exists(sp) else {"n": 0, "inst": {}}
def save(): json.dump(st, open(sp, "w"))
if args[:2] == ["ssm", "get-parameter"]:
    print("ami-fake")
elif args[:2] == ["ec2", "describe-instances"]:
    want = [a for a in args if a.startswith("Name=instance-state-name")][0].split("Values=")[1].split(",")
    tagged = dict(a[len("Name=tag:"):].split(",Values=") for a in args if a.startswith("Name=tag:"))
    ins = [{"InstanceId": i, "PublicIpAddress": "203.0.113.%d" % v["n"], "State": {"Name": v["state"]}, "LaunchTime": "2026-10-21T12:00:00+00:00",
            "InstanceType": v.get("type", "c7i-flex.large"), "Tags": [{"Key": k, "Value": x} for k, x in v.get("tags", {}).items()]}
           for i, v in st["inst"].items() if v["state"] in want and all(v.get("tags", {}).get(k) == x for k, x in tagged.items())]
    print(json.dumps({"Reservations": [{"Instances": ins}] if ins else []}))
elif args[:2] == ["ec2", "run-instances"]:
    if "--instance-market-options" in args and os.environ.get("FAKE_AWS_SCP_DENY"):
        sys.stderr.write("An error occurred (UnauthorizedOperation): explicit deny in a service control policy: DenySpotMarketType\n")
        sys.exit(254)
    st["n"] += 1
    iid = "i-fake%d" % st["n"]
    spec = args[args.index("--tag-specifications") + 1]
    tags = dict(t.split(",Value=") for t in [x.strip("{}") .replace("Key=", "", 1) for x in spec.split("Tags=[")[1].rstrip("]").split("},{")])
    st["inst"][iid] = {"n": st["n"], "state": "running", "tags": tags, "type": args[args.index("--instance-type") + 1]}
    save()
    print(json.dumps({"Instances": [{"InstanceId": iid}]}))
elif args[:2] == ["ec2", "terminate-instances"]:
    for i in args[args.index("--instance-ids") + 1:]:
        if i in st["inst"]:
            st["inst"][i]["state"] = "terminated"
    save()
elif args[:2] == ["ec2", "wait"]:
    pass
elif args[:2] == ["service-quotas", "get-service-quota"]:
    if os.environ.get("FAKE_AWS_QUOTA_DENY"):
        sys.stderr.write("AccessDenied\n")
        sys.exit(254)
    print(os.environ.get("FAKE_AWS_QUOTA", "16.0"))
`;

// the fake machine's ssh: logs its arguments, then answers "ready" (or fails like a dead connection)
const FAKE_SSH_SCRIPT = `#!/bin/sh
[ -n "$FAKE_CMD_LOG" ] && echo "ssh $*" >> "$FAKE_CMD_LOG"
[ -n "$FAKE_SSH_FAIL" ] && { echo "ssh: connect to host: Connection timed out" >&2; exit 255; }
if [ -n "$FAKE_SSH_NOREADY" ]; then
    case "$*" in
        *"test -f"*) exit 1 ;;
        *) echo "ls: cannot access '/home/suite/.ready'"; echo "E: Could not get lock /var/lib/dpkg/lock-frontend"; exit 0 ;;
    esac
fi
exit 0
`;

const FAKE_RSYNC_SCRIPT = `#!/bin/sh
[ -n "$FAKE_CMD_LOG" ] && echo "rsync $*" >> "$FAKE_CMD_LOG"
exit 0
`;

// ssh whose exit codes are scripted: the n-th call exits with the n-th word of $FAKE_RCS (the last word repeats)
const SCRIPTED_SSH = `#!/bin/sh
n=$(cat "$FAKE_CNT" 2>/dev/null || echo 0)
n=$((n+1))
echo "$n" > "$FAKE_CNT"
rc=$(echo "$FAKE_RCS" | awk -v n="$n" '{print (n<=NF)?$n:$NF}')
if [ "$rc" = 0 ]; then echo out; exit 0; fi
echo "$FAKE_ERR" >&2
exit "$rc"
`;

// ssh that runs the command in $FAKE_REMOTE_HOME (so rsync's server end works too); any command naming "flaky" is a
// dead connection
const PASSTHROUGH_SSH = `#!/bin/sh
while [ "$1" = "-o" ] || [ "$1" = "-l" ]; do shift 2; done
shift
case "$*" in
    *flaky*) echo "Connection timed out during banner exchange" >&2; exit 255 ;;
esac
export HOME="$FAKE_REMOTE_HOME"
cd "$HOME" || exit 1
exec sh -c "$*"
`;

// ssh --version-like wrapper that reports the given core count to the nproc probe and otherwise is python3
const pyWrapper = (cores: string) =>
	`#!/bin/sh\nif [ "$2" = "import os;print(os.cpu_count())" ]; then echo ${cores}; else exec python3 "$@"; fi\n`;

// ---- plumbing: cleanups run after each test, in reverse ----

const undo: (() => void)[] = [];
afterEach(() => {
	while (undo.length) undo.pop()?.();
});

function setEnv(key: string, value: string | undefined): void {
	const before = process.env[key];
	undo.push(() => {
		if (before === undefined) delete process.env[key];
		else process.env[key] = before;
	});
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function remoteScratch(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "remote-suite-")));
	undo.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function script(path: string, text: string): string {
	writeFileSync(path, text);
	chmodSync(path, 0o755);
	return path;
}

function patch<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): void {
	const before = target[key];
	undo.push(() => {
		target[key] = before;
	});
	target[key] = value;
}

async function quiet<T>(body: () => Promise<T> | T): Promise<T> {
	const out = process.stdout.write.bind(process.stdout);
	const err = process.stderr.write.bind(process.stderr);
	process.stdout.write = () => true;
	process.stderr.write = () => true;
	try {
		return await body();
	} finally {
		process.stdout.write = out;
		process.stderr.write = err;
	}
}

function said(): string[] {
	const lines: string[] = [];
	undo.push(withHooks({ say: (m) => lines.push(m) }));
	return lines;
}

// the DEFAULTS of src/remote/suite.ts, which the module keeps private
function suiteCfg(over: Partial<SuiteCfg> = {}): SuiteCfg {
	return {
		enabled: true,
		host: "shim",
		user: "suite",
		python: PY,
		node: "node",
		keep_jobs: 3,
		local_only: [],
		fallback: "local",
		connect_timeout: 30,
		step_timeout: 1800,
		nice: 10,
		aws: null,
		jobs: null,
		task: null,
		...over,
	};
}

// An unreachable host without a network: an `ssh` ahead of PATH that fails the way a dead DNS name does (exit 255), and
// recorded sleeps, so the fallback arms never wait on a real resolver or connect timeout.
const DEAD_SSH = `#!/bin/sh
echo "ssh: Could not resolve hostname nonexistent.invalid: nodename nor servname provided, or not known" >&2
exit 255
`;
function deadHost() {
	const bin = join(remoteScratch(), "bin");
	mkdirSync(bin);
	script(join(bin, "ssh"), DEAD_SSH);
	setEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
	sleepRecorder();
	return { host: "nonexistent.invalid", user: "suite", connect_timeout: 4 } as const;
}

const remoteStep = (label: string, argv: readonly string[]): RemoteStep => [label, argv, undefined];

function sleepRecorder(): number[] {
	const seen: number[] = [];
	patch(remoteHooks, "sleep", (s: number) => {
		seen.push(s);
	});
	return seen;
}

function must<T>(v: T | null | undefined): T {
	assert.notEqual(v, null);
	assert.notEqual(v, undefined);
	return v as T;
}

interface Layout {
	root: string;
	tree: string;
	shim: string;
}

// Python's Fixture: a one-commit repository plus an untracked file that goes and an ignored one that stays; HOME is
// scratch so the ssh control directory is not the real one.
function remoteFixture(): Layout {
	const root = remoteScratch();
	const tree = join(root, "repo");
	const shim = join(root, "remote_home");
	mkdirSync(tree);
	mkdirSync(join(root, "home"));
	setEnv("HOME", join(root, "home"));
	sh(tree, "init", "-q", "-b", "main");
	const files: [string, string][] = [
		["a.py", "print('a')\n"],
		[".gitignore", "ign.txt\n"],
		["logs/a.jsonl", "{}\n"],
		[".claude/store/x", "db\n"],
		[".claude/data/y", "d\n"],
		[".env", "SECRET=1\n"],
		["key.pem", "k\n"],
	];
	for (const [rel, text] of files) {
		mkdirSync(join(tree, rel, ".."), { recursive: true });
		writeFileSync(join(tree, rel), text);
	}
	sh(tree, "add", "-f", ".");
	sh(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
	writeFileSync(join(tree, "new.py"), "print('new')\n"); // untracked, not ignored: goes
	writeFileSync(join(tree, "ign.txt"), "ignored\n"); // ignored: stays
	return { root, tree, shim };
}

const awsBlock = (over: Record<string, unknown> = {}) => ({
	profile: "suite-cli",
	region: "eu-north-1",
	instance_type: "c7i-flex.large",
	on_demand: true,
	keep_minutes: 90,
	security_group: "sg-1",
	key_name: "suite",
	tag: "purpose=suite",
	...over,
});

interface Fake {
	dir: string;
	cfg: SuiteCfg;
	calls: (...prefix: string[]) => string[][];
}

// Python's Fake (test_remote_instance.py): fake `aws`, `ssh` and `rsync` executables ahead of PATH, scratch state.
function fake(): Fake {
	const dir = remoteScratch();
	mkdirSync(join(dir, "bin"));
	script(join(dir, "bin/aws"), FAKE_AWS_SCRIPT);
	script(join(dir, "bin/ssh"), FAKE_SSH_SCRIPT);
	script(join(dir, "bin/rsync"), FAKE_RSYNC_SCRIPT);
	writeFileSync(join(dir, "key.pub"), "ssh-ed25519 AAAATESTKEY suite\n");
	setEnv("FAKE_AWS_DIR", dir);
	setEnv("REMOTE_SUITE_AWS", join(dir, "bin/aws"));
	setEnv("REMOTE_SUITE_STATE_DIR", join(dir, "state"));
	setEnv("PATH", `${join(dir, "bin")}:${process.env.PATH ?? ""}`);
	setEnv("FAKE_CMD_LOG", join(dir, "cmds.log"));
	for (const k of ["FAKE_AWS_SCP_DENY", "FAKE_SSH_FAIL", "FAKE_SSH_NOREADY", "FAKE_AWS_QUOTA", "FAKE_AWS_QUOTA_DENY"])
		setEnv(k, undefined);
	const cfg = suiteCfg({ host: "auto", aws: awsBlock({ public_key: join(dir, "key.pub") }) });
	const calls = (...prefix: string[]) => {
		const f = join(dir, "log.jsonl");
		if (!existsSync(f)) return [];
		return readFileSync(f, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => parseJsonText(l) as string[])
			.filter((r) => prefix.every((p, i) => r[i] === p));
	};
	return { dir, cfg, calls };
}

function cmdLog(f: Fake): string[] {
	const p = join(f.dir, "cmds.log");
	return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
}

// no detached watcher outlives a test: the deadline is still written, the process is only recorded
function stubWatcher(): string[][] {
	const started: string[][] = [];
	patch(instanceHooks, "spawnWatcher", (argv: readonly string[]) => {
		started.push([...argv]);
	});
	return started;
}

function runCli(args: string[], cfg: unknown, extra: NodeJS.ProcessEnv = {}) {
	return spawnSync(process.execPath, [REMOTE_CLI, ...args], {
		encoding: "utf8",
		env: { ...process.env, REMOTE_SUITE_CFG: JSON.stringify(cfg), ...extra },
	});
}

interface RunJson {
	rc: number;
	tail: string[];
	seconds?: number;
}

// ---- SyncSet ----

describe("SyncSet", () => {
	test("the rsync exclusion set keeps local derived files and secrets off the remote", () => {
		const { tree } = remoteFixture();
		const got = new Set(syncSet(tree));
		for (const want of ["a.py", "new.py", "logs/a.jsonl", ".gitignore"]) assert.ok(got.has(want), [...got].join(","));
		for (const bad of [".claude/store/x", ".claude/data/y", ".env", "key.pem", "ign.txt"])
			assert.ok(!got.has(bad), bad);
	});

	test("what arrives on the remote is the sync set", async () => {
		const { tree, shim } = remoteFixture();
		const probe =
			"import os;print([os.path.exists(p) for p in ('a.py','new.py','.claude/store/x','.env','ign.txt')])";
		const res = must((await runSteps(tree, [remoteStep("probe", [PY, "-c", probe])], suiteCfg(), shim)).probe);
		assert.equal(res.tail.at(-1), "[True, True, False, False, False]");
	});
});

// ---- Run ----

describe("Run", () => {
	test("rc, tail and seconds come back", async () => {
		const { tree, shim } = remoteFixture();
		const steps = [
			remoteStep("ok", [PY, "-c", "print('hi')"]),
			remoteStep("bad", [PY, "-c", "import sys;print('x');sys.exit(3)"]),
		];
		const got = await runSteps(tree, steps, suiteCfg(), shim);
		const ok = must(got.ok);
		const bad = must(got.bad);
		assert.deepEqual([ok.ok, ok.rc, ok.tail.at(-1)], [true, 0, "hi"]);
		assert.deepEqual([bad.ok, bad.rc], [false, 3]);
		assert.ok(bad.line.includes("bad: FAILED rc 3  x"), bad.line);
		assert.ok(ok.elapsed >= 0);
	});

	test("the job directory is a repository so git-asking tests work", async () => {
		const { tree, shim } = remoteFixture();
		const res = must((await runSteps(tree, [remoteStep("g", ["git", "ls-files"])], suiteCfg(), shim)).g);
		assert.ok(res.ok, res.line);
		assert.ok(res.tail.includes("a.py"), res.tail.join(","));
	});

	test("the tail is at most forty lines", async () => {
		const { tree, shim } = remoteFixture();
		const res = must(
			(
				await runSteps(
					tree,
					[remoteStep("long", [PY, "-c", "print('\\n'.join(map(str, range(100))))"])],
					suiteCfg(),
					shim,
				)
			).long,
		);
		assert.deepEqual([res.tail.length, res.tail.at(-1)], [40, "99"]);
	});

	test("the remote runs at the configured nice", async () => {
		// `nice -n 12` is relative to the runner (land.py itself runs at 10): read the priority without os.nice(0),
		// which raises PermissionError in a child that is already near the ceiling.
		const { tree, shim } = remoteFixture();
		const res = must(
			(
				await runSteps(
					tree,
					[remoteStep("n", [PY, "-c", "import os;print(os.getpriority(os.PRIO_PROCESS, 0))"])],
					suiteCfg({ nice: 12 }),
					shim,
				)
			).n,
		);
		const outer = getPriority(0);
		const got = Number(res.tail.at(-1));
		assert.ok(Math.min(19, outer + 12) <= got && got <= outer + 12, `${outer} ${res.tail.join(",")}`); // the ceiling is 19 on Linux, 20 on macOS
	});

	test("the local tree path in argv becomes the remote cwd", async () => {
		const { tree, shim } = remoteFixture();
		const res = must(
			(await runSteps(tree, [remoteStep("p", [PY, "-c", "import sys;print(sys.argv[1])", tree])], suiteCfg(), shim))
				.p,
		);
		assert.equal(res.tail.at(-1), ".");
	});

	test("only keep_jobs job directories stay", async () => {
		const { tree, shim } = remoteFixture();
		for (let i = 0; i < 4; i += 1) {
			writeFileSync(join(tree, "new.py"), `print(${i})\n`);
			await runSteps(tree, [remoteStep("t", [PY, "-c", "pass"])], suiteCfg({ keep_jobs: 2 }), shim);
		}
		const lib = readdirSync(join(shim, "suite"))[0] ?? "";
		assert.equal(readdirSync(join(shim, "suite", lib)).length, 2);
	});
});

// ---- Concurrency ----

describe("Concurrency", () => {
	test("the remote concurrency is capped by the remote core count", async () => {
		const { root, tree, shim } = remoteFixture();
		const run = join(root, "running");
		const log = join(root, "seen");
		mkdirSync(run);
		const code =
			`import os,time;d=${JSON.stringify(run)};n=os.getpid();open(d+'/'+str(n),'w');` +
			`open(${JSON.stringify(log)},'a').write(str(len(os.listdir(d)))+chr(10));time.sleep(0.5);os.remove(d+'/'+str(n))`;
		const steps = Array.from({ length: 6 }, (_, i) => remoteStep(`s${i}`, [PY, "-c", code]));
		const wrapper = script(join(root, "py_two_cores"), pyWrapper("2")); // the remote says it has 2 cores
		const got = await runSteps(tree, steps, suiteCfg({ python: wrapper }), shim, 4);
		const results: (Res | null)[] = steps.map(([label]) => got[label] ?? null);
		assert.ok(
			results.every((r) => r?.ok),
			results.map((r) => r?.line).join("\n"),
		);
		const seen = readFileSync(log, "utf8").split(/\s+/).filter(Boolean).map(Number);
		assert.deepEqual([seen.length, Math.max(...seen)], [6, 2]);
	});

	test("an unreadable core count falls back to two and says so", async () => {
		const { root, shim } = remoteFixture();
		const lines = said();
		const wrapper = script(join(root, "py_no_cores"), pyWrapper("not-a-number"));
		assert.equal(await effectiveJobs(new Shim(shim), suiteCfg({ python: wrapper }), 4), 2);
		assert.ok(
			lines.some((l) => l.includes("cannot read the remote's core count, using 2 jobs")),
			lines.join("|"),
		);
	});

	test("an explicit jobs key overrides the core count", async () => {
		const { root, shim } = remoteFixture();
		const wrapper = script(join(root, "py_two_cores"), pyWrapper("2"));
		const t = new Shim(shim);
		assert.equal(await effectiveJobs(t, suiteCfg({ python: wrapper, jobs: 3 }), 4), 3);
		assert.equal(await effectiveJobs(t, suiteCfg({ python: wrapper }), 4), 2);
		assert.equal(await effectiveJobs(t, suiteCfg({ python: wrapper }), 1), 1);
	});
});

// ---- SshRetry: rc 255 is ssh failing (the banner timeout of 2026-10-22), not the command ----

describe("SshRetry", () => {
	const BANNER = "Connection timed out during banner exchange";

	// a scripted ssh on PATH; the recorded sleeps are what the retry waited
	async function go(rcs: number[], err = BANNER) {
		const root = remoteScratch();
		mkdirSync(join(root, "home"));
		setEnv("HOME", join(root, "home"));
		mkdirSync(join(root, "bin"));
		script(join(root, "bin/ssh"), SCRIPTED_SSH);
		setEnv("PATH", `${join(root, "bin")}:${process.env.PATH ?? ""}`);
		setEnv("FAKE_CNT", join(root, "count"));
		setEnv("FAKE_RCS", rcs.join(" "));
		setEnv("FAKE_ERR", err);
		const sleeps = sleepRecorder();
		const p = await new Ssh(suiteCfg({ host: "box" })).run(["true"]);
		const calls = Number(readFileSync(join(root, "count"), "utf8").trim());
		return { calls, sleeps, p };
	}

	test("255 then 0 is green and the result line says retried", async () => {
		const { calls, sleeps, p } = await go([255, 0]);
		assert.deepEqual([p.status, calls, p.retried], [0, 2, true]);
		assert.deepEqual(sleeps, [RETRY_SLEEP]);
		assert.ok(result("t", p.status, ["out"], 0.1, p.retried).line.includes("retry"));
	});

	test("255 twice is an ssh failure line, not a failed test", async () => {
		const { calls, p } = await go([255, 255]);
		const line = result("t", p.status, ["x"], 0.1, p.retried);
		assert.deepEqual([p.status, calls], [255, 2]);
		assert.ok(line.line.includes("ssh failed (retried once)"), line.line);
		assert.ok(!line.line.includes("FAILED"), line.line);
	});

	test("a 255 without a connection failure message is not retried", async () => {
		const { calls, sleeps, p } = await go([255], "pytest: something exited 255 by itself");
		assert.deepEqual([p.status, calls, p.retried], [255, 1, false]);
		assert.deepEqual(sleeps, []);
		const res = result("t", p.status, ["x"], 0.1, p.retried);
		assert.deepEqual([res.infra, res.line.includes("FAILED rc 255")], [false, true]);
	});

	test("two connection failures mark the result infra and a green retry does not", async () => {
		const first = await go([255, 255]);
		assert.ok(result("t", first.p.status, ["x"], 0.1, first.p.retried).infra);
		const second = await go([255, 0]);
		assert.ok(!result("t", second.p.status, ["out"], 0.1, second.p.retried).infra);
	});

	test("run_steps reruns two connection failures here and the rerun decides", async () => {
		// ssh here runs the command in a scratch home (rsync's server end included); a command named flaky is a dead connection
		const { root, tree, shim } = remoteFixture();
		mkdirSync(join(root, "bin"));
		script(join(root, "bin/ssh"), PASSTHROUGH_SSH);
		setEnv("PATH", `${join(root, "bin")}:${process.env.PATH ?? ""}`);
		setEnv("FAKE_REMOTE_HOME", shim);
		mkdirSync(shim, { recursive: true });
		sleepRecorder();
		const got = must(
			(await runSteps(tree, [remoteStep("f", ["sh", "-c", "exit 0 # flaky"])], suiteCfg({ jobs: 1 }), null)).f,
		);
		// t104: a step ssh could not carry is rerun here and only the rerun decides (green here: not red, not infra)
		assert.deepEqual(
			[got.ok, got.infra, got.line.includes("rerun here: ssh transport failed")],
			[true, false, true],
			got.line,
		);
	});

	test("a command exit other than 255 is not retried", async () => {
		const { calls, sleeps, p } = await go([3]);
		assert.deepEqual([p.status, calls, p.retried], [3, 1, false]);
		assert.deepEqual(sleeps, []);
	});
});

// ---- LocalOnly ----

describe("LocalOnly", () => {
	test("a local-only step never reaches the remote and is reported skipped", async () => {
		const { root, tree, shim } = remoteFixture();
		const marker = join(root, "ran");
		const steps = [
			remoteStep("L", [PY, "-c", `open(${JSON.stringify(marker)}, 'w')`]),
			remoteStep("M", [PY, "-c", "pass"]),
		];
		const c = suiteCfg({ local_only: ["L"] });
		const got = await runSteps(tree, steps, c, shim);
		assert.equal(got.L, null);
		assert.ok(must(got.M).ok);
		assert.ok(!existsSync(marker));
		const [failed, lines] = await remoteSuite(tree, steps, c, shim);
		assert.deepEqual(failed, []);
		assert.ok(lines.includes("L: skipped=local_only"), lines.join("|"));
	});
});

// ---- Fallback ----

describe("Fallback", () => {
	test("fallback local runs the steps here and says so", async () => {
		const { root, tree } = remoteFixture();
		const marker = join(root, "ran_here");
		const lines = said();
		const steps = [remoteStep("S", [PY, "-c", `open(${JSON.stringify(marker)}, 'w')`])];
		const [failed, out] = await remoteSuite(tree, steps, suiteCfg({ fallback: "local", ...deadHost() }));
		assert.deepEqual(failed, []);
		assert.ok(existsSync(marker));
		assert.ok(
			out.some((l) => l.includes("remote unreachable, running here")),
			out.join("|"),
		);
		assert.ok(lines.length > 0);
	});

	test("fallback refuse raises and runs nothing", async () => {
		const { root, tree } = remoteFixture();
		const marker = join(root, "ran_here");
		said();
		const steps = [remoteStep("S", [PY, "-c", `open(${JSON.stringify(marker)}, 'w')`])];
		await assert.rejects(
			remoteSuite(tree, steps, suiteCfg({ fallback: "refuse", ...deadHost() })),
			RemoteUnreachable,
		);
		assert.ok(!existsSync(marker));
	});

	test("an unknown fallback value is refused", async () => {
		const { shim } = remoteFixture();
		await assert.rejects(runner(suiteCfg({ fallback: "maybe" as SuiteCfg["fallback"] }), shim), /fallback must be/);
	});
});

// ---- Suite ----

describe("Suite", () => {
	test("suite returns failed labels and one line per step", async () => {
		const { tree, shim } = remoteFixture();
		const steps = [remoteStep("ok", [PY, "-c", "pass"]), remoteStep("bad", [PY, "-c", "raise SystemExit(1)"])];
		const [failed, lines] = await remoteSuite(tree, steps, suiteCfg(), shim);
		assert.deepEqual(failed, ["bad"]);
		assert.equal(lines.length, 2);
	});
});

// ---- Doctor ----

describe("Doctor", () => {
	test("doctor reports python, disk and the last sync", async () => {
		const { tree, shim } = remoteFixture();
		await runSteps(tree, [remoteStep("t", [PY, "-c", "pass"])], suiteCfg(), shim);
		const [rc, lines] = await doctor(suiteCfg(), shim);
		const text = lines.join("\n");
		assert.equal(rc, 0, text);
		for (const key of ["reachable: yes", "python: ", "disk: ", "last sync: "]) assert.ok(text.includes(key), text);
		assert.ok(!text.includes("last sync: never"), text);
	});

	test("doctor prints how many steps are local-only", async () => {
		const { shim } = remoteFixture();
		const [, lines] = await doctor(suiteCfg({ local_only: ["a", "b"] }), shim);
		assert.ok(lines.includes("local_only: 2 step(s) stay on this machine"), lines.join("|"));
	});

	test("run --tail keeps the whole log and the default is forty lines", () => {
		const { tree, shim } = remoteFixture();
		const cmd = [PY, "-c", "print(*range(100), sep=chr(10))"];
		for (const [tail, want] of [
			[[], 40],
			[["--tail", "100"], 100],
		] as const) {
			const p = runCli(["run", "--tree", tree, "--local-shim", shim, "--json", ...tail, "--", ...cmd], suiteCfg());
			assert.equal((parseJsonText(p.stdout) as RunJson).tail.length, want, p.stdout + p.stderr);
		}
	});

	test("doctor on an unreachable host exits 1", async () => {
		remoteFixture();
		const [rc, lines] = await doctor(suiteCfg({ ...deadHost() }), null);
		assert.equal(rc, 1);
		assert.ok(lines.join("\n").includes("reachable: no"));
	});
});

// ---- Cli ----

describe("Cli", () => {
	test("run prints the command's tail last and exits with its rc", () => {
		const { tree, shim } = remoteFixture();
		let p = runCli(
			["run", "--tree", tree, "--local-shim", shim, "--", PY, "-c", "print('first');print('last')"],
			suiteCfg(),
		);
		assert.deepEqual([p.status, p.stdout.trim().split("\n").at(-1)], [0, "last"], p.stdout + p.stderr);
		p = runCli(["run", "--tree", tree, "--local-shim", shim, "--", PY, "-c", "raise SystemExit(5)"], suiteCfg());
		assert.equal(p.status, 5);
	});

	test("run --json has rc, tail and seconds", () => {
		const { tree, shim } = remoteFixture();
		const p = runCli(
			["run", "--tree", tree, "--local-shim", shim, "--json", "--", PY, "-c", "print('z')"],
			suiteCfg(),
		);
		const d = parseJsonText(p.stdout) as RunJson;
		assert.deepEqual([d.rc, d.tail.at(-1)], [0, "z"]);
		assert.ok(pythonKeys(d).includes("seconds"));
	});

	test("suite --json runs land steps and marks local-only", async () => {
		// the tree is this repository's own checkout, so the steps are the suite's real enumeration (nothing copied here);
		// the label is taken from that enumeration, not written down: a hardcoded one went empty once the file left the suite
		const { shim } = remoteFixture();
		const { steps } = await suiteSteps(REPO_ROOT, REPO_ROOT, [], opts({ full: true }));
		const label = steps.find((s) => s.argv)?.label;
		assert.ok(label, "the suite enumerates no step on this checkout");
		const p = runCli(
			["suite", "--tree", REPO_ROOT, "--local-shim", shim, "--json", "--only", label],
			suiteCfg({ local_only: [label] }),
		);
		const rows = parseJsonText(p.stdout) as { label: string; skipped?: string }[];
		assert.deepEqual(
			rows.map((r) => r.label),
			[label],
			p.stdout + p.stderr,
		);
		assert.equal(rows[0]?.skipped, "local_only");
	});
});

// ---- HostAuto: `host: auto` is the ip in instance.json ----

describe("HostAuto", () => {
	function withState(): string {
		const { root } = remoteFixture();
		const state = join(root, "state");
		setEnv("REMOTE_SUITE_STATE_DIR", state);
		return state;
	}

	test("host auto resolves from instance.json", () => {
		const state = withState();
		mkdirSync(state);
		writeFileSync(join(state, "instance.json"), JSON.stringify({ id: "i-1", ip: "203.0.113.9", started_at: "x" }));
		assert.equal(resolveHost(suiteCfg({ host: "auto" })), "203.0.113.9");
		assert.equal(resolveHost(suiteCfg({ host: "box" })), "box");
		assert.ok(new Ssh(suiteCfg({ host: "auto" })).target.includes("suite@203.0.113.9"));
	});

	test("host auto without an instance is unreachable and follows the fallback", async () => {
		withState();
		said();
		assert.throws(() => resolveHost(suiteCfg({ host: "auto" })), RemoteUnreachable);
		assert.equal(await reachable(suiteCfg({ host: "auto" }), null), false);
		await assert.rejects(runner(suiteCfg({ host: "auto", fallback: "refuse" }), null), RemoteUnreachable);
		assert.equal(await runner(suiteCfg({ host: "auto", fallback: "local" }), null), "local");
	});

	test("doctor has an instance line and up --dry-run prints the aws command", async () => {
		withState();
		const [, lines] = await doctor(suiteCfg({ host: "auto" }), null);
		assert.equal(lines[0], "instance: n/a (landing.remote.aws is not set)");
		const p = runCli(["up", "--dry-run"], {
			enabled: true,
			host: "auto",
			aws: {
				profile: "p",
				region: "r",
				instance_type: "t",
				on_demand: true,
				security_group: "sg",
				key_name: "k",
				tag: "purpose=suite",
			},
		});
		assert.equal(p.status, 0, p.stderr);
		assert.ok(p.stdout.includes("+ aws ec2 run-instances"), p.stdout);
		assert.ok(!p.stdout.includes("market"), p.stdout);
	});
});

// ---- OnDemandFixes: a machine always has a deadline, doctor probes the ip in instance.json ----

describe("OnDemandFixes", () => {
	async function cliVerb(f: Fake, verb: string): Promise<number> {
		setEnv("REMOTE_SUITE_CFG", JSON.stringify(f.cfg));
		return quiet(() => remoteSuiteMain(verb === "down" ? [verb] : [verb, "--yes"]));
	}
	const deadlineGap = () => {
		const st = must(readInstanceState());
		return (must(epochOf(st.deadline)) - must(epochOf(st.started_at))) as number;
	};
	const near = (got: number, want: number, delta: number) =>
		assert.ok(Math.abs(got - want) <= delta, `${got} is not within ${delta} of ${want}`);

	test("up without a flag writes a deadline of started_at plus keep_minutes", async () => {
		const f = fake();
		stubWatcher();
		assert.equal(await cliVerb(f, "up"), 0);
		assert.notEqual(readInstanceState()?.deadline ?? null, null);
		near(deadlineGap(), 90 * 60, 10);
	});

	test("up on a config without keep_minutes still gets the default deadline", async () => {
		const f = fake();
		stubWatcher();
		const aws = { ...f.cfg.aws } as Record<string, unknown>;
		delete aws.keep_minutes;
		f.cfg.aws = aws as unknown as SuiteCfg["aws"];
		await cliVerb(f, "up");
		near(deadlineGap(), 90 * 60, 10);
	});

	test("up --dry-run prints the deadline", () => {
		const f = fake();
		const p = runCli(["up", "--dry-run"], f.cfg);
		assert.ok(p.stdout.includes("deadline"), p.stdout + p.stderr);
	});

	test("an instance past its deadline is terminated by doctor and by the next up with one line said", async () => {
		const f = fake();
		stubWatcher();
		await cliVerb(f, "up");
		const old = must(readInstanceState()).id;
		writeInstanceState({ ...must(readInstanceState()), deadline: isoOfEpoch(Date.now() / 1000 - 60) });
		const lines = instanceLines(f.cfg);
		assert.equal(readInstanceState(), null);
		assert.equal(f.calls("ec2", "terminate-instances").length, 1);
		assert.ok(!lines.join("\n").includes(old));
		await cliVerb(f, "up");
		writeInstanceState({ ...must(readInstanceState()), deadline: isoOfEpoch(Date.now() / 1000 - 60) });
		await cliVerb(f, "up"); // reaps the old one, then starts a new one
		assert.equal(f.calls("ec2", "terminate-instances").length, 2);
		assert.notEqual(must(readInstanceState()).id, old);
	});

	test("doctor reachable line names the instance ip when host is empty", async () => {
		const f = fake();
		writeInstanceState({
			id: "i-1",
			ip: "203.0.113.9",
			started_at: "x",
			deadline: isoOfEpoch(Date.now() / 1000 + 3600),
		});
		const [, lines] = await doctor(suiteCfg({ enabled: true, host: "", connect_timeout: 1, aws: f.cfg.aws }), null);
		const line = lines.find((l) => l.startsWith("reachable:")) ?? "";
		assert.ok(line.includes("203.0.113.9"), lines.join("|"));
	});
});

// ---- TaskMachines: `task` picks the machine; one ssh master per machine ----

describe("TaskMachines", () => {
	function machines(): Fake {
		const f = fake();
		mkdirSync(join(f.dir, "home")); // control_opts makes ~/.ssh: not the real one
		setEnv("HOME", join(f.dir, "home"));
		f.cfg = suiteCfg({ host: "auto", user: "suite", aws: f.cfg.aws, task: null });
		return f;
	}
	const tcfg = (f: Fake, task: string | null = null) => ({ ...f.cfg, task });

	test("host auto reads the instance.json of the task", () => {
		const f = machines();
		writeInstanceState({ id: "i-l", ip: "203.0.113.1" });
		writeInstanceState({ id: "i-a", ip: "203.0.113.2" }, "alpha");
		writeInstanceState({ id: "i-b", ip: "203.0.113.3" }, "beta");
		assert.deepEqual(
			[null, "alpha", "beta"].map((t) => resolveHost(tcfg(f, t))),
			["203.0.113.1", "203.0.113.2", "203.0.113.3"],
		);
		assert.throws(() => resolveHost(tcfg(f, "gamma")), RemoteUnreachable);
	});

	test("ssh opts ride one master connection with a socket per task", () => {
		const f = machines();
		writeInstanceState({ id: "i-a", ip: "203.0.113.2" }, "alpha");
		writeInstanceState({ id: "i-b", ip: "203.0.113.3" }, "远端多实例");
		const a = new Ssh(tcfg(f, "alpha")).opts;
		const b = new Ssh(tcfg(f, "远端多实例")).opts;
		for (const o of [a, b]) {
			assert.ok(o.includes("ControlMaster=auto"));
			assert.ok(o.includes("ControlPersist=10m"));
		}
		const path = (o: string[]) => o.find((x) => x.startsWith("ControlPath=")) ?? "";
		assert.match(path(a), /^ControlPath=~\/\.ssh\/cm-[0-9a-f]{8}-%C$/);
		assert.notEqual(path(a), path(b));
		assert.ok(path(b).length < 60, "a unicode task name must not lengthen the socket path");
	});

	test("the ssh that runs a step and the rsync carry the control options", async () => {
		const f = machines();
		writeInstanceState({ id: "i-a", ip: "203.0.113.2" }, "alpha");
		const t = new Ssh(tcfg(f, "alpha"));
		await t.run(["true"]);
		t.put(".", ["x"], "suite/x");
		const seen = cmdLog(f);
		assert.ok(seen.length > 0);
		assert.ok(
			seen.every((c) => c.includes("ControlPersist=10m")),
			seen.join("\n"),
		);
		assert.ok(seen.some((c) => c.startsWith("rsync ")));
		assert.ok(seen.some((c) => c.startsWith("ssh ")));
		assert.ok(existsSync(join(f.dir, "home/.ssh")));
	});

	test("ensure_machine starts the task's machine once and only for a task", () => {
		const f = machines();
		patch(instanceSeams, "scheduleExpiry", () => 0);
		ensureMachine(tcfg(f), null); // no task: the landing flow starts its own machine, not this
		ensureMachine(tcfg(f, "alpha"), "/some/shim"); // a shim has no machine
		assert.deepEqual(f.calls("ec2", "run-instances"), []);
		ensureMachine(tcfg(f, "alpha"), null);
		ensureMachine(tcfg(f, "alpha"), null); // second call reuses
		assert.equal(f.calls("ec2", "run-instances").length, 1);
		assert.notEqual(readInstanceState("alpha"), null);
		assert.equal(readInstanceState(), null);
	});

	test("doctor with a task reports that task's machine", async () => {
		const f = machines();
		patch(instanceSeams, "scheduleExpiry", () => 0);
		ensureMachine(tcfg(f, "alpha"), null);
		const [, lines] = await doctor(tcfg(f, "alpha"), null);
		assert.ok(
			(lines[0] ?? "").startsWith("instance: running i-fake1 203.0.113.1") &&
				(lines[0] ?? "").endsWith("task=alpha"),
			lines.join("|"),
		);
		assert.ok(lines.includes("reachable: yes 203.0.113.1"), lines.join("|"));
		assert.equal((await doctor(tcfg(f, "beta"), null))[1][0], "instance: none");
	});

	test("a task in the config is dropped and only the flag sets it", () => {
		// land.py never passes a task and always uses the landing machine, so a configured task would send doctor and
		// the suite to different machines.
		fake();
		for (const t of ["../x", "ok-1"]) {
			setEnv("REMOTE_SUITE_CFG", JSON.stringify({ task: t }));
			assert.equal(loadRemoteCfg().task, null);
			assert.equal(taskCfg("flag-1").task, "flag-1");
			assert.throws(() => taskCfg("../x"), AwsError);
		}
	});

	test("doctor with a task never starts a machine", async () => {
		const f = machines();
		await doctor(tcfg(f, "alpha"), null);
		assert.deepEqual(f.calls("ec2", "run-instances"), []);
	});

	test("down closes the ssh master of that machine", async () => {
		const f = machines();
		setEnv("REMOTE_SUITE_CFG", JSON.stringify(tcfg(f)));
		stubWatcher();
		assert.equal(await quiet(() => remoteSuiteMain(["up", "--yes", "--task", "alpha", "--keep-minutes", "0"])), 0);
		assert.equal(await quiet(() => remoteSuiteMain(["down", "--task", "alpha"])), 0);
		const exits = cmdLog(f).filter((c) => c.startsWith("ssh -O exit"));
		assert.equal(exits.length, 1, cmdLog(f).join("\n"));
		assert.ok((exits[0] ?? "").includes("suite@203.0.113.1"));
		assert.ok((exits[0] ?? "").includes(controlOpts("alpha").join(" ")));
		assert.ok(!(exits[0] ?? "").includes(controlOpts(null).join(" ")));
		closeMaster(tcfg(f, "alpha"), "203.0.113.1");
		const last = cmdLog(f).at(-1) ?? "";
		assert.ok(last.startsWith("ssh -O exit"), last);
		assert.ok(last.includes("suite@203.0.113.1"));
	});

	test("cli up and down take a task and leave the others", async () => {
		const f = machines();
		setEnv("REMOTE_SUITE_CFG", JSON.stringify(tcfg(f)));
		stubWatcher();
		const main = (...a: string[]) => quiet(() => remoteSuiteMain(a));
		assert.equal(await main("up", "--yes", "--task", "alpha", "--keep-minutes", "0"), 0);
		assert.equal(await main("up", "--yes", "--task", "beta", "--keep-minutes", "0"), 0);
		assert.equal(await main("down", "--task", "alpha"), 0);
		assert.equal(readInstanceState("alpha"), null);
		assert.notEqual(readInstanceState("beta"), null);
		assert.equal(await main("up", "--yes", "--task", "a/b", "--keep-minutes", "0"), 3); // a bad name is refused before any aws call
		assert.equal(f.calls("ec2", "run-instances").length, 2);
	});
});

// ---- the real-cloud and real-ssh arms ----

test(
	"RealPython: the rented machine has python 3.14 at the configured path",
	{
		skip:
			process.env.REMOTE_SUITE_REAL_AWS === "1"
				? false
				: "SKIP: REMOTE_SUITE_REAL_AWS=1 not set (the arm starts a real billed instance)",
	},
	(t) => {
		if (spawnSync(awsBin(), ["sts", "get-caller-identity", "--profile", "suite-cli"]).status !== 0) {
			t.skip("SKIP: no suite-cli credentials");
			return;
		}
		setEnv("REMOTE_SUITE_STATE_DIR", remoteScratch());
		const c = loadRemoteCfg();
		try {
			const st = must(up(c, { keepMinutes: keepOf(c) }));
			const p = spawnSync(
				"ssh",
				[...SSH_AUTO_OPTS, "-o", "BatchMode=yes", `${c.user}@${st.ip}`, c.python, "--version"],
				{
					encoding: "utf8",
				},
			);
			assert.ok(`${p.stdout}${p.stderr}`.includes("3.14"), `${p.stdout}${p.stderr}`);
		} finally {
			down(c);
		}
	},
);

const sshLocalhost =
	spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "localhost", "true"]).status === 0;

test(
	"RealSsh: the same step through real ssh",
	{
		skip: sshLocalhost
			? false
			: "SKIP real-ssh arm: `ssh -o BatchMode=yes localhost true` fails here (Remote Login is off); the shim arms cover the same path",
	},
	async () => {
		const realHome = process.env.HOME;
		const { tree } = remoteFixture();
		setEnv("HOME", realHome);
		const res = must(
			(
				await runSteps(
					tree,
					[remoteStep("h", [PY, "-c", "print('hi')"])],
					suiteCfg({ host: "localhost", user: process.env.USER ?? "" }),
				)
			).h,
		);
		assert.equal(res.tail.at(-1), "hi");
	},
);

// ---- Interpreter (t44): each step gets its own runtime on the remote; a remote that cannot run it hands it back ----

describe("Interpreter", () => {
	const REMOTE_PY = "/usr/local/bin/python3.14";

	test("a node step is sent as node, a python step as remote.python", () => {
		const c = { python: REMOTE_PY, node: "node" };
		assert.deepEqual(remoteArgv([process.execPath, "--test", "test/remote_suite.test.ts"], "/t", c), [
			"node",
			"--test",
			"test/remote_suite.test.ts",
		]);
		assert.deepEqual(remoteArgv(["python3", "-m", "x"], "/t", c), [REMOTE_PY, "-m", "x"]);
		assert.deepEqual(remoteArgv(["git", "ls-files"], "/t", c), ["git", "ls-files"]);
		assert.deepEqual(
			[stepRuntime([process.execPath]), stepRuntime(["python3"]), stepRuntime(["sh"])],
			["node", "python", "other"],
		);
	});

	test("a remote without node runs node steps here and says so", async () => {
		const { tree, shim } = remoteFixture();
		const lines = said();
		const step = remoteStep("n", [process.execPath, "-e", "console.log('ran')"]);
		const res = must((await runSteps(tree, [step], suiteCfg({ node: "/nonexistent/node" }), shim)).n);
		assert.equal(res.ok, true, res.line);
		assert.ok(res.line.includes("rerun here: remote has no node"), res.line);
		assert.ok(
			lines.some((l) => l.includes("remote has no node")),
			lines.join("|"),
		);
	});

	test("a remote with node runs node steps there", async () => {
		const { tree, shim } = remoteFixture();
		const res = must((await runSteps(tree, [remoteStep("n", [process.execPath, "-e", "1"])], suiteCfg(), shim)).n);
		assert.equal(res.ok, true, res.line);
		assert.ok(!res.line.includes("rerun here"), res.line);
	});
});

// ---- InfraClass (t44): a missing runtime or command on the remote is an infrastructure error, not a test red ----

describe("InfraClass", () => {
	const CORES = 'case "$2" in *cpu_count*) echo 2; exit 0;; esac';
	const wrapper = (root: string, name: string, body: string) =>
		script(join(root, name), `#!/bin/sh\n${CORES}\n${body}\n`);

	test("infra_failure: rc 127 and the runtime markers, not an ordinary red", () => {
		assert.equal(infraFailure(127, []), true);
		assert.equal(infraFailure(2, ["Unknown option: --test", "usage: /usr/local/bin/python3.14 ..."]), true);
		assert.equal(infraFailure(1, ["sh: node: command not found"]), true);
		assert.equal(infraFailure(3, ["AssertionError"]), false);
		assert.equal(infraFailure(0, ["command not found"]), false);
	});

	test("a step the remote cannot run (Unknown option: --test) is rerun here and not counted red", async () => {
		const { root, tree, shim } = remoteFixture();
		const lines = said();
		const py = wrapper(
			root,
			"py_wrong",
			'echo "Unknown option: --test" >&2\necho "usage: /usr/local/bin/python3.14 [option]" >&2\nexit 2',
		);
		const steps = [remoteStep("p", ["python3", "-c", "print('local')"])];
		const res = must((await runSteps(tree, steps, suiteCfg({ python: py }), shim)).p);
		assert.equal(res.ok, true, res.line);
		assert.ok(res.line.includes("rerun here: remote infrastructure error rc 2"), res.line);
		assert.ok(
			lines.some((l) => l.includes("remote infrastructure error")),
			lines.join("|"),
		);
		const [failed] = await remoteSuite(tree, steps, suiteCfg({ python: py }), shim);
		assert.deepEqual(failed, []);
	});

	test("rc 127 on the remote is rerun here", async () => {
		const { root, tree, shim } = remoteFixture();
		said();
		const py = wrapper(root, "py_missing", "exit 127");
		const steps = [remoteStep("p", ["python3", "-c", "pass"])];
		const res = must((await runSteps(tree, steps, suiteCfg({ python: py }), shim)).p);
		assert.equal(res.ok, true, res.line);
		assert.ok(res.line.includes("rerun here"), res.line);
	});

	test("an ordinary red stays a remote red", async () => {
		const { tree, shim } = remoteFixture();
		const steps = [remoteStep("b", ["python3", "-c", "import sys;sys.exit(3)"])];
		const res = must((await runSteps(tree, steps, suiteCfg(), shim)).b);
		assert.deepEqual([res.ok, res.rc], [false, 3]);
		assert.ok(!res.line.includes("rerun here"), res.line);
	});
});

// ---- Deps (t49): the remote job tree gets the dependencies of its package-lock, installed once per lock ----

// npm that logs each start and leaves a one-module node_modules; FAKE_NPM_RC makes it fail after logging
const FAKE_NPM = `#!/bin/sh
echo "$*" >> "$FAKE_NPM_LOG"
[ -n "$FAKE_NPM_SLEEP" ] && sleep "$FAKE_NPM_SLEEP"
[ -n "$FAKE_NPM_RC" ] && { echo "npm error network ENOTFOUND registry.npmjs.org" >&2; exit "$FAKE_NPM_RC"; }
mkdir -p node_modules/fakepkg
echo '{"name":"fakepkg","type":"module","main":"index.js"}' > node_modules/fakepkg/package.json
echo 'export const v = "from-dep";' > node_modules/fakepkg/index.js
`;

function depsFixture() {
	const lay = remoteFixture();
	said();
	const npm = script(join(lay.root, "npm"), FAKE_NPM);
	const log = join(lay.root, "npm.log");
	setEnv("FAKE_NPM_LOG", log);
	setEnv("FAKE_NPM_RC", undefined);
	setEnv("FAKE_NPM_SLEEP", undefined);
	writeFileSync(join(lay.tree, "package.json"), '{"name":"t","type":"module"}\n');
	writeFileSync(join(lay.tree, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
	const starts = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
	return { ...lay, npm, starts };
}

const importStep = remoteStep("imp", [
	process.execPath,
	"--input-type=module",
	"-e",
	"const m = await import('fakepkg'); console.log(m.v)",
]);

describe("Deps", () => {
	test("lock key unchanged: no reinstall; lock changed: npm ci again; the step imports the package", async () => {
		const f = depsFixture();
		const cfg = suiteCfg({ npm: f.npm });
		const first = must((await runSteps(f.tree, [importStep], cfg, f.shim)).imp);
		assert.deepEqual([first.ok, first.tail.at(-1), f.starts()], [true, "from-dep", 1], first.line);
		const key = lockKey(f.tree, syncSet(f.tree));
		writeFileSync(join(f.tree, "a.py"), "print('moved, lock did not')\n");
		const again = must((await runSteps(f.tree, [importStep], cfg, f.shim)).imp);
		assert.deepEqual([again.ok, f.starts(), lockKey(f.tree, syncSet(f.tree))], [true, 1, key], again.line);
		writeFileSync(join(f.tree, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n');
		assert.notEqual(lockKey(f.tree, syncSet(f.tree)), key);
		const moved = must((await runSteps(f.tree, [importStep], cfg, f.shim)).imp);
		assert.deepEqual([moved.ok, f.starts()], [true, 2], moved.line);
	});

	// jobs is explicit: effectiveJobs would otherwise take min(jobs, cores), and with 2 workers both are held by steps
	// waiting for deps, so the python step cannot start until the install ended (red on every 2-core landing machine)
	const pythonDoesNotWaitForDeps = async (jobs: number) => {
		const f = depsFixture();
		setEnv("FAKE_NPM_SLEEP", "1");
		// an `npm run -s check` stand-in: basename npm, red when node_modules/fakepkg is not there yet (t52: biome not found)
		mkdirSync(join(f.root, "bin"), { recursive: true });
		const runner = script(
			join(f.root, "bin", "npm"),
			"#!/bin/sh\n[ -e node_modules/fakepkg/index.js ] || { echo 'sh: 1: biome: not found' >&2; exit 1; }\necho checked\n",
		);
		const steps = [
			remoteStep("check", [runner, "run", "-s", "check"]),
			importStep,
			remoteStep("py", [PY, "-c", "import os; print(os.path.exists('node_modules'))"]),
		];
		const got = await runSteps(f.tree, steps, suiteCfg({ npm: f.npm, jobs }), f.shim, 3);
		const [check, imp, py] = [must(got.check), must(got.imp), must(got.py)];
		assert.deepEqual(
			[check.ok, check.tail.at(-1), imp.ok, imp.tail.at(-1), py.ok, f.starts()],
			[true, "checked", true, "from-dep", true, 1],
			`${check.line} | ${imp.line} | ${py.line}`,
		);
		assert.ok(!check.line.includes("rerun here") && !imp.line.includes("rerun here"), check.line);
		// the python step ran while npm was still installing: the deps link was not there yet
		assert.equal(py.tail.at(-1), "False", `python waited for deps: ${py.line}`);
	};

	test("order: no step that reads node_modules (node, npm run) starts before deps; a python step does not wait", () =>
		pythonDoesNotWaitForDeps(3));

	test(
		"2 workers: the python step is starved by node steps waiting for deps",
		{ todo: "known defect: run_steps holds a worker while a node step waits for deps" },
		() => pythonDoesNotWaitForDeps(2),
	);

	test("python-only steps never start npm, and a tree without a lock has no key", async () => {
		const f = depsFixture();
		await runSteps(f.tree, [remoteStep("py", [PY, "-c", "pass"])], suiteCfg({ npm: f.npm }), f.shim);
		assert.equal(f.starts(), 0);
		assert.equal(lockKey(f.tree, ["a.py"]), null);
	});

	test("no package-lock in the sync set: a needsDeps step reruns here, not red on the remote", async () => {
		const f = depsFixture();
		rmSync(join(f.tree, "package-lock.json"));
		const step = remoteStep("nolock", [
			process.execPath,
			"-e",
			"console.log(require('node:fs').existsSync('node_modules') ? 'deps' : 'here')",
		]);
		const res = must((await runSteps(f.tree, [step], suiteCfg({ npm: f.npm }), f.shim)).nolock);
		assert.deepEqual([res.ok, f.starts()], [true, 0], res.line);
		assert.ok(
			res.line.includes("rerun here: remote dependencies failed to install (the sync set has no package-lock.json)"),
			res.line,
		);
	});
});

// t74a: ConnectTimeout bounds only the connect; a peer that connects and goes silent is ended by ssh keepalives, whose
// values come from landing.remote; ssh's own give-up line is an infra failure, rerun here, never a red.
describe("IoTimeout", () => {
	test("every ssh carries ServerAliveInterval and ServerAliveCountMax from the config with 15 and 4 when unset", () => {
		const home = mkdtempSync(join(tmpdir(), "remote-io-"));
		const saved = process.env.HOME;
		process.env.HOME = home;
		try {
			const set = new Ssh(suiteCfg({ host: "box", server_alive_interval: 7, server_alive_count_max: 3 })).opts;
			assert.ok(set.includes("ServerAliveInterval=7") && set.includes("ServerAliveCountMax=3"), set.join(" "));
			const unset = new Ssh(suiteCfg({ host: "box" })).opts;
			assert.ok(
				unset.includes("ServerAliveInterval=15") && unset.includes("ServerAliveCountMax=4"),
				unset.join(" "),
			);
		} finally {
			process.env.HOME = saved;
			rmSync(home, { recursive: true, force: true });
		}
	});

	// t104: ssh's keepalive give-up is read once, by transportFailure (test/remote_fallback.test.ts), not by this table
	test("a remote lacking the runtime is an infra failure; a test's own failure and ssh's words are not", () => {
		assert.equal(infraFailure(127, []), true);
		assert.equal(infraFailure(255, ["Timeout, server 192.0.2.1 not responding."]), false);
		assert.equal(infraFailure(255, ["AssertionError"]), false);
	});
});

// t72: landing.remote.instances machines per landing (default 1, capped by max_instances), one task each, and one
// USD line per machine at the configured price.
const SUITE_URL = new URL("../src/remote/suite.ts", import.meta.url).href;
describe("Fleet", () => {
	test("instances defaults to 1, is capped by max_instances and a bad value is 1 with a note", async () => {
		const { instanceCount } = await import(SUITE_URL);
		const said: string[] = [];
		const restore = withHooks({ say: (l) => said.push(l) });
		try {
			assert.equal(instanceCount({}), 1);
			assert.equal(instanceCount({ instances: 3, max_instances: 4 }), 3);
			assert.equal(instanceCount({ instances: 9, max_instances: 4 }), 4);
			assert.equal(instanceCount({ instances: "x" }), 1);
			assert.equal(instanceCount({ instances: 0 }), 1);
		} finally {
			restore();
		}
		assert.equal(said.filter((l) => l.includes("landing.remote.instances")).length, 3, said.join("\n"));
	});

	test("member tasks: the landing's own task first, then -2, -3", async () => {
		const { memberTasks } = await import(SUITE_URL);
		assert.deepEqual(memberTasks(null, 1), [null]);
		assert.deepEqual(memberTasks(null, 3), [null, "landing-2", "landing-3"]);
		assert.deepEqual(memberTasks("x", 2), ["x", "x-2"]);
	});

	test("one USD line per machine: hours up times the configured price", async () => {
		const { usdLines } = await import(SUITE_URL);
		const now = epochOf("2026-11-02T12:00:00Z") ?? 0;
		const lines = usdLines(
			[
				{ task: null, state: { id: "i-a", started_at: "2026-11-02T11:00:00Z" } },
				{ task: "landing-2", state: { id: "i-b", started_at: "2026-11-02T11:30:00Z" } },
			],
			0.25,
			now,
		);
		assert.deepEqual(lines, [
			"remote: landing i-a up 1.00 h x 0.25 USD/h = 0.2500 USD",
			"remote: landing-2 i-b up 0.50 h x 0.25 USD/h = 0.1250 USD",
			"remote: 2 machine(s), 0.3750 USD",
		]);
		const unpriced = usdLines([{ task: null, state: { id: "i-a", started_at: "2026-11-02T11:00:00Z" } }], null, now);
		assert.ok(String(unpriced[0]).includes("no price"), unpriced.join("|"));
	});

	test("the price and the instance keys come from landing.json", () => {
		const path = fileURLToPath(new URL("../adhoc_jobs/config/landing.json", import.meta.url));
		const raw = parseJsonText(readFileSync(path, "utf8")) as {
			remote: { value: { instances: unknown; max_instances: unknown; aws: { usd_per_hour: unknown } } };
		};
		const { instances, max_instances: cap, aws } = raw.remote.value;
		assert.ok(Number.isInteger(instances) && (instances as number) >= 1, `instances ${instances}`);
		assert.ok(Number.isInteger(cap), `max_instances ${cap}`);
		assert.ok((instances as number) <= (cap as number), `instances ${instances} above max_instances ${cap}`);
		assert.ok(typeof aws.usd_per_hour === "number" && aws.usd_per_hour > 0, `usd_per_hour ${aws.usd_per_hour}`);
	});
});

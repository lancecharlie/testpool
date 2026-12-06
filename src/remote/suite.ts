import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { runProcess } from "../core/process.ts";
import { projectId } from "../core/project_cache.ts";
import { parseJsonText, pythonEntries, pythonRepr } from "../core/python_text.ts";
import { landCfg as landingCfg, landSay, Stop } from "../landbase/base.ts";
import { type RemoteBackend, type RemoteCfg, type RemoteResult, RemoteUnreachable } from "../testpool/suite.ts";
import {
	type AwsBlock,
	AwsError,
	checkTask,
	down,
	epochOf,
	type FleetMember,
	InstanceInUse,
	instanceHooks,
	instanceLines,
	keepOf,
	readInstanceState,
	SSH_AUTO_OPTS,
	type State,
	scheduleExpiry,
	sshAliveOpts,
	taskOf,
	up,
	upFleet,
} from "./instance.ts";

// tools/remote_suite.py: run a tree's suite steps on the rented machine instead of this one (ruling
// an internal ruling). Transport is ssh (one master connection per machine) or, for a machine with no ssh
// server, a local shim directory; the job is the tree's tracked plus untracked-not-ignored files, synced by rsync.

export const DEFAULT_TAIL = 40;
export const SSH_FAIL = 255;
export const RETRY_SLEEP = 5;
export const RSYNC_TIMEOUT = 120;
const RETRY_MARKERS = ["banner exchange", "Connection timed out", "Connection refused", "Connection closed by"];
export const SAFE_JOBS = 2;
const EXCLUDE_PREFIX = [".git/", ".claude/store/", ".claude/data/", ".claude/worktrees/"];
const EXCLUDE_RX =
	/(^|\/)(__pycache__\/.*|\.env[^/]*|id_(rsa|ed25519|ecdsa)[^/]*|[^/]*\.(pem|key|p12|pyc)|\.DS_Store|settings\.local\.json)$/;

export interface SuiteCfg extends RemoteCfg {
	host: string;
	user: string;
	python: string;
	node: string;
	// npm for the dependency install; unset: the npm beside `node` when node is a path, else `npm` on PATH
	npm?: string;
	keep_jobs: number;
	connect_timeout: number;
	// t74a: rsync --timeout (seconds without data before rsync gives up, rc 30); ssh keepalives come from sshAliveOpts
	rsync_timeout?: number;
	server_alive_interval?: number;
	server_alive_count_max?: number;
	step_timeout: number;
	nice: number;
	aws: AwsBlock | null;
	jobs: unknown;
	task: string | null;
	// t72: machines per landing and their cap (instanceCount)
	instances?: unknown;
	max_instances?: unknown;
}

const DEFAULTS: SuiteCfg = {
	enabled: false,
	host: "",
	user: "suite",
	python: "python3",
	node: "node",
	keep_jobs: 5,
	local_only: [],
	fallback: "local",
	connect_timeout: 30,
	rsync_timeout: RSYNC_TIMEOUT,
	step_timeout: 1800,
	nice: 10,
	aws: null,
	jobs: null,
	task: null,
};

// Seams the tests replace (Python patches time.sleep and TAIL).
export const remoteHooks = {
	sleep: (seconds: number) => instanceHooks.sleep(seconds),
	tail: DEFAULT_TAIL,
	// t104: the other machines of this landing, where a step whose ssh died may be rerun (none with one machine)
	peers: (c: SuiteCfg): SuiteCfg[] => (fleet ?? []).filter((m) => m.task !== c.task),
};

const isRemoteObject = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);

// load_cfg(): landing.remote over the defaults (REMOTE_SUITE_CFG replaces the file); `task` only from --task.
export function loadRemoteCfg(): SuiteCfg {
	return { ...rawCfg(), task: null };
}

function rawCfg(): SuiteCfg {
	const raw = process.env.REMOTE_SUITE_CFG;
	if (raw) {
		const doc: unknown = parseJsonText(raw);
		return { ...DEFAULTS, ...(isRemoteObject(doc) ? doc : {}) } as SuiteCfg;
	}
	const remote = landingCfg("landing.remote");
	const got = { ...DEFAULTS, ...(isRemoteObject(remote) ? remote : {}) } as SuiteCfg;
	if (!isRemoteObject(remote) || !Object.hasOwn(remote, "nice")) got.nice = Number(landingCfg("landing.nice"));
	return got;
}

export const excluded = (rel: string) => EXCLUDE_PREFIX.some((p) => rel.startsWith(p)) || EXCLUDE_RX.test(rel);

// sync_set(): tracked files plus untracked-but-not-ignored ones that exist, minus the exclusions; sorted.
export function syncSet(tree: string): string[] {
	const p = spawnSync("git", ["-C", tree, "ls-files", "-co", "--exclude-standard", "-z"], {
		encoding: "utf8",
		maxBuffer: 1 << 30,
	});
	if (p.status !== 0) throw new Error(`git ls-files failed: ${p.stderr}`);
	return p.stdout
		.split("\0")
		.filter((n) => {
			if (!n || excluded(n)) return false;
			try {
				return statSync(join(tree, n)).isFile();
			} catch {
				return false;
			}
		})
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function jobId(tree: string, files: readonly string[]): string {
	const h = createHash("sha1");
	for (const f of files) {
		h.update(Buffer.concat([Buffer.from(f), Buffer.from([0])]));
		h.update(
			createHash("sha1")
				.update(readFileSync(join(tree, f)))
				.digest(),
		);
	}
	return h.digest("hex").slice(0, 16);
}

// The project's directory on the machine: its cache id, so two projects with the same name keep separate jobs and
// separate dependencies, and one's keep_jobs never evicts the other's.
export function libraryOf(tree: string): string {
	return projectId(tree);
}

export interface RunResult {
	status: number | null;
	stdout: string;
	stderr: string;
	retried: boolean;
	timedOut: boolean;
}

export interface Transport {
	base(): string;
	run(
		argv: readonly string[],
		o?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; nice?: number },
	): Promise<RunResult>;
	put(tree: string, files: readonly string[], rel: string): RunResult;
	// t104: is the connection to the machine up, and which master process carries it (null: not told)
	master(): Promise<Master>;
}

export interface Master {
	alive: boolean;
	pid: number | null;
}

const MASTER_CHECK_TIMEOUT = 10;

async function runCmd(
	argv: readonly string[],
	cwd: string | undefined,
	env: NodeJS.ProcessEnv,
	timeoutS: number,
): Promise<RunResult> {
	const r = await runProcess(argv, { cwd, env, timeoutMs: timeoutS * 1000 });
	return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr, retried: false, timedOut: r.timedOut };
}

// Shim: the remote as a directory here; ssh becomes a subprocess, ~ becomes `root`.
export class Shim implements Transport {
	readonly root: string;
	constructor(root: string) {
		this.root = root;
		mkdirSync(root, { recursive: true });
	}
	base() {
		return join(this.root, "suite");
	}
	run(argv: readonly string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; nice?: number } = {}) {
		const words = [...(o.nice ? ["nice", "-n", String(o.nice)] : []), ...argv];
		const cwd = o.cwd && !o.cwd.startsWith("/") ? join(this.root, o.cwd) : o.cwd;
		return runCmd(words, cwd ?? this.root, { ...process.env, ...o.env }, o.timeout ?? 60);
	}
	master(): Promise<Master> {
		return Promise.resolve({ alive: true, pid: null });
	}
	put(tree: string, files: readonly string[], rel: string): RunResult {
		const dest = join(this.root, rel);
		mkdirSync(dest, { recursive: true });
		const p = spawnSync("rsync", ["-a", "--files-from=-", `${tree}/`, `${dest}/`], {
			input: `${files.join("\n")}\n`,
			encoding: "utf8",
		});
		return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? "", retried: false, timedOut: false };
	}
}

export const isAuto = (c: SuiteCfg) => c.host === "auto" || (!c.host && Boolean(c.aws));

// resolve_host(): `host`, or for auto the ip in the task's instance.json.
export function resolveHost(c: SuiteCfg): string {
	if (!isAuto(c)) return c.host;
	const st = readInstanceState(c.task);
	if (!st?.ip)
		throw new RemoteUnreachable(
			"landing.remote.host is auto and there is no instance (instance.json is empty: call testpool_remote_up with confirm_cost)",
		);
	return st.ip;
}

// control_opts(): one master connection per machine; the socket name carries 8 hex of the task.
export function controlOpts(task: string | null): string[] {
	mkdirSync(join(process.env.HOME ?? homedir(), ".ssh"), { recursive: true, mode: 0o700 });
	const tag = createHash("sha1").update(taskOf(task)).digest("hex").slice(0, 8);
	return ["-o", "ControlMaster=auto", "-o", `ControlPath=~/.ssh/cm-${tag}-%C`, "-o", "ControlPersist=10m"];
}

const remoteShellQuote = (s: string) => (s && /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\"'\"'")}'`);

export class Ssh implements Transport {
	readonly target: string;
	readonly opts: string[];
	readonly rsyncTimeout: number;
	readonly connectTimeout: number;
	constructor(c: SuiteCfg) {
		const host = resolveHost(c);
		this.rsyncTimeout = c.rsync_timeout ?? RSYNC_TIMEOUT;
		this.connectTimeout = c.connect_timeout;
		this.target = c.user ? `${c.user}@${host}` : host;
		this.opts = [
			"-o",
			"BatchMode=yes",
			"-o",
			`ConnectTimeout=${c.connect_timeout}`,
			...sshAliveOpts(c),
			...controlOpts(c.task),
			...(isAuto(c) ? SSH_AUTO_OPTS : []),
		];
	}
	base() {
		return "~/suite";
	}
	async run(
		argv: readonly string[],
		o: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; nice?: number } = {},
	) {
		let words = [...(o.nice ? ["nice", "-n", String(o.nice)] : []), ...argv];
		if (o.env) words = ["env", ...pythonEntries(o.env).map(([k, v]) => `${k}=${v}`), ...words];
		const cmd = (o.cwd ? `cd ${remoteShellQuote(o.cwd)} && ` : "") + words.map(remoteShellQuote).join(" ");
		const once = () => runCmd(["ssh", ...this.opts, this.target, cmd], undefined, process.env, o.timeout ?? 60);
		let p = await once();
		// only a connection that never came up is rerun; a command's own 255 is not
		if (p.status === SSH_FAIL && RETRY_MARKERS.some((m) => p.stderr.includes(m))) {
			remoteHooks.sleep(RETRY_SLEEP);
			p = { ...(await once()), retried: true };
		}
		return p;
	}
	// `ssh -O check` asks the multiplexing master itself: a mux client prints nothing when its master dies mid-step,
	// so the master is the only witness (OpenSSH 9.6p1: `Master running (pid=N)`, or rc 255 `No such file or directory`)
	async master(): Promise<Master> {
		try {
			const p = await runCmd(
				["ssh", ...this.opts, "-O", "check", this.target],
				undefined,
				process.env,
				MASTER_CHECK_TIMEOUT,
			);
			const pid = /pid=(\d+)/.exec(`${p.stdout}${p.stderr}`);
			return { alive: p.status === 0 && !p.timedOut, pid: pid ? Number(pid[1]) : null };
		} catch {
			return { alive: false, pid: null };
		}
	}
	put(tree: string, files: readonly string[], rel: string): RunResult {
		spawnSync("ssh", [...this.opts, this.target, `mkdir -p ${remoteShellQuote(rel)}`], {
			timeout: (this.connectTimeout + 60) * 1000,
		});
		const p = spawnSync(
			"rsync",
			[
				"-a",
				`--timeout=${this.rsyncTimeout}`,
				"-e",
				`ssh ${this.opts.join(" ")}`,
				"--files-from=-",
				`${tree}/`,
				`${this.target}:${rel}/`,
			],
			{
				input: `${files.join("\n")}\n`,
				encoding: "utf8",
			},
		);
		return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? "", retried: false, timedOut: false };
	}
}

export const transport = (c: SuiteCfg, shim: string | null): Transport =>
	shim !== null ? new Shim(shim || mkdtempSync(join(tmpdir(), "remote-shim-"))) : new Ssh(c);

export async function reachable(c: SuiteCfg, shim: string | null): Promise<boolean> {
	try {
		const r = await transport(c, shim).run(["true"], { timeout: c.connect_timeout + 10 });
		return r.status === 0;
	} catch {
		return false;
	}
}

// runner(): 'remote' when the machine answers; else fallback: local prints one loud line, refuse raises.
export async function runner(c: SuiteCfg, shim: string | null): Promise<"remote" | "local"> {
	if (c.fallback !== "local" && c.fallback !== "refuse")
		throw new Error(`landing.remote.fallback must be local or refuse, not ${pythonRepr(c.fallback)}`);
	if (rentedElsewhere) {
		landSay(
			"!!! remote claimed by another landing, running here (landing.remote: the task's machine is claimed by a live landing)",
		);
		return "local";
	}
	if (await reachable(c, shim)) return "remote";
	if (c.fallback === "refuse")
		throw new RemoteUnreachable(
			`remote suite host ${pythonRepr(c.host)} is unreachable and landing.remote.fallback is refuse`,
		);
	landSay(
		`!!! remote unreachable, running here (${pythonRepr(c.host)} does not answer; landing.remote.fallback=local)`,
	);
	return "local";
}

async function prune(t: Transport, lib: string, keep: number, current: string): Promise<void> {
	const code =
		"import os,sys,shutil\nb=os.path.expanduser(sys.argv[1]);k=int(sys.argv[2]);c=sys.argv[3]\n" +
		"d=sorted((os.path.join(b,n) for n in os.listdir(b)),key=os.path.getmtime,reverse=True)\n" +
		"[shutil.rmtree(p,ignore_errors=True) for p in d[k:] if os.path.basename(p)!=c]\n" +
		// the project's installed dependencies: the newest few, whichever one the kept jobs link stays with them
		"e=os.path.join(os.path.dirname(b),'.deps',os.path.basename(b))\n" +
		"f=sorted((os.path.join(e,n) for n in os.listdir(e)),key=os.path.getmtime,reverse=True) if os.path.isdir(e) else []\n" +
		"[shutil.rmtree(p,ignore_errors=True) for p in f[k:]]\n";
	try {
		await t.run(["python3", "-c", code, `${t.base()}/${lib}`, String(keep), current], { timeout: 300 });
	} catch {
		/* tidying old jobs never fails a run that has its results */
	}
}

const tailOf = (p: { stdout: string; stderr: string }) => {
	const text = `${p.stdout}${p.stderr}`.trim();
	return text ? text.split("\n").slice(-remoteHooks.tail) : [];
};

export interface Res extends RemoteResult {
	rc: number | null;
	infra: boolean;
	// Set when the step ran on this machine after all: why the remote could not run it.
	here?: string;
}

export function result(label: string, rc: number | null, tail: string[], seconds: number, retried = false): Res {
	const ok = rc === 0;
	const last = (tail.at(-1) ?? "").slice(0, 120);
	// kept for direct callers: runSteps reroutes a 255 that ssh itself reported (transportFailure) before it gets here
	if (rc === SSH_FAIL && retried)
		return { ok, line: `${label}: ssh failed (retried once)  ${last}`, elapsed: seconds, rc, tail, infra: true };
	const note = retried ? " (after one ssh retry)" : "";
	return {
		ok,
		line: `${label}: ${ok ? "ok" : `FAILED rc ${rc}`}${note}  ${last}`,
		elapsed: seconds,
		rc,
		tail,
		infra: false,
	};
}

export async function remoteNproc(t: Transport, c: SuiteCfg): Promise<number | null> {
	try {
		const p = await t.run([c.python, "-c", "import os;print(os.cpu_count())"], { timeout: c.connect_timeout + 30 });
		const n = Number(p.stdout.trim());
		return p.status === 0 && Number.isInteger(n) && p.stdout.trim() ? n : null;
	} catch {
		return null;
	}
}

// effective_jobs(): landing.remote.jobs when set, else min(jobs, remote cores); unreadable cores cap at SAFE_JOBS, said.
export async function effectiveJobs(t: Transport, c: SuiteCfg, jobs: number): Promise<number> {
	if (c.jobs) return Math.max(1, Math.trunc(Number(c.jobs)));
	const n = await remoteNproc(t, c);
	if (!n) {
		landSay(`cannot read the remote's core count, using ${Math.min(jobs, SAFE_JOBS)} jobs`);
		return Math.max(1, Math.min(jobs, SAFE_JOBS));
	}
	return Math.max(1, Math.min(jobs, n));
}

export type StepRuntime = "node" | "python" | "other";

// step_runtime(): which interpreter a step's argv[0] asks for; this machine's node binary and plain `node` are node.
export function stepRuntime(argv: readonly string[]): StepRuntime {
	const a = argv[0] ?? "";
	if (a === process.execPath || basename(a) === "node") return "node";
	if (/^python3?(\.\d+)?$/.test(basename(a))) return "python";
	return "other";
}

// remote_argv(): argv[0] by the step's own runtime (node steps get remote.node, python steps remote.python;
// t44: node steps used to get remote.python and failed with `Unknown option: --test`); the tree's path becomes ".".
export function remoteArgv(argv: readonly string[], tree: string, c: Pick<SuiteCfg, "python" | "node">): string[] {
	const rt = stepRuntime(argv);
	return argv.map((a, i) => {
		if (i === 0 && rt === "node") return c.node;
		if (i === 0 && rt === "python") return c.python;
		if (a.startsWith("/")) {
			try {
				const real = realpathSync(a);
				if (real === tree) return ".";
				if (real.startsWith(`${tree}/`)) return real.slice(tree.length + 1);
			} catch {
				/* keep */
			}
		}
		return a;
	});
}

// needs_deps(): the step reads the job's node_modules: a node step, or npm/npx (t52: `npm run -s check` counted as
// "other", started ~1.2 s before the deps link, and its biome was `not found`, rc 127).
export function needsDeps(argv: readonly string[]): boolean {
	return stepRuntime(argv) === "node" || ["npm", "npx"].includes(basename(argv[0] ?? ""));
}

// A test that reads the rule source checkout fails with this text when the machine has none
// (t54: the remote box has no rule source; session_command_strings and dispatch_peer_dry_parity were red there).
export const NO_RULE_SOURCE = "infra: no rule source checkout at";

// (ssh's keepalive give-up, `Timeout, server <host> not responding`, is read once, in SSH_WORDS)
const INFRA_MARKERS = ["command not found", "Unknown option: --test", NO_RULE_SOURCE];

// infra_failure(): a red that says the remote lacks the runtime or the command (rc 127, or a marker in the tail),
// not that the test failed; such a step is rerun here and never counted red on the remote's word.
export function infraFailure(rc: number | null, tail: readonly string[]): boolean {
	if (rc === 0) return false;
	if (rc === 127) return true;
	const text = tail.join("\n");
	return INFRA_MARKERS.some((m) => text.includes(m));
}

async function remoteHasNode(t: Transport, c: SuiteCfg): Promise<boolean> {
	try {
		const p = await t.run([c.node, "--version"], { timeout: c.connect_timeout + 30 });
		return p.status === 0 && /^v\d+/.test(p.stdout.trim());
	} catch {
		return false;
	}
}

// lock_key(): the git blob sha of package-lock.json in the sync set, the key of the remote's installed dependencies
// (t49: node_modules is ignored, so the job tree had none and every step importing a package was red); null without a lock.
export function lockKey(tree: string, files: readonly string[]): string | null {
	if (!files.includes("package-lock.json")) return null;
	const body = readFileSync(join(tree, "package-lock.json"));
	return createHash("sha1")
		.update(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]))
		.digest("hex");
}

export const npmOf = (c: Pick<SuiteCfg, "node" | "npm">): string =>
	c.npm || (c.node.includes("/") ? join(dirname(c.node), "npm") : "npm");

// Run in <base>: .deps/<key> is installed once per lock (npm ci into a temp dir, renamed when it finished) and reused
// while the key holds; the job's node_modules is a link to it. $1 key, $2 job dir under <base>, $3 npm.
// Not the local node_modules: its biome and typescript binaries are this machine's platform (darwin-arm64).
const DEPS_SH = [
	'd=".deps/$1"; j="$2"',
	'if [ ! -f "$d/.ok" ]; then',
	'  rm -rf "$d"; t="$d.tmp.$$"; rm -rf "$t"; mkdir -p "$t" || exit 1',
	'  cp "$j/package.json" "$j/package-lock.json" "$t/" && (cd "$t" && "$3" ci --no-audit --no-fund) && touch "$t/.ok" && { [ -e "$d" ] || mv "$t" "$d"; }',
	'  rc=$?; rm -rf "$t"; [ "$rc" -eq 0 ] || exit "$rc"; echo "deps: installed $1"',
	'else echo "deps: reused $1"; fi',
	'ln -sfn "../../.deps/$1/node_modules" "$j/node_modules"',
].join("\n");

export interface Deps {
	ok: boolean;
	line: string;
}

// ensure_deps(): the job directory gets the dependencies of its lock; a failed install (npm red, no network) is not
// ok, and the steps that need it go back to this machine as an infra failure, never red on the remote's word.
export async function ensureDeps(t: Transport, c: SuiteCfg, rel: string, key: string): Promise<Deps> {
	const job = rel.replace(/^suite\//, "");
	try {
		const scoped = `${job.split("/")[0]}/${key}`;
		const p = await t.run(["sh", "-c", DEPS_SH, "sh", scoped, job, npmOf(c)], { cwd: "suite", timeout: 900 });
		const last = (tailOf(p).at(-1) ?? "").slice(0, 160);
		if (p.status === 0 && !p.timedOut) return { ok: true, line: last };
		return { ok: false, line: `npm ci rc ${p.timedOut ? "timeout" : p.status}: ${last}` };
	} catch (error) {
		return { ok: false, line: `npm ci did not run: ${String(error).slice(0, 160)}` };
	}
}

// t104: one sync of the job tree to a machine. The job directory is a one-commit repository: tests ask git for the
// toplevel, ls-files, a HEAD; and a library with an empty event-stream store, since .claude/store/ is never synced
// (EXCLUDE_PREFIX) and readers that refuse a library without one (roles' peerRows) read an empty file as an empty
// table (t65).
async function syncJob(t: Transport, tree: string, files: readonly string[], rel: string): Promise<void> {
	const put = t.put(tree, files, rel);
	if (put.status !== 0)
		throw new RemoteUnreachable(
			`rsync to the remote failed (rc ${put.status}): ${(put.stderr || put.stdout).trim().slice(-300)}`,
		);
	await t.run(
		[
			"sh",
			"-c",
			"[ -d .git ] || { git init -q && git add -A && git -c user.name=suite -c user.email=suite@localhost commit -q -m job; }; " +
				"mkdir -p .claude/store && { [ -e .claude/store/log.sqlite ] || : > .claude/store/log.sqlite; }",
		],
		{ cwd: rel, timeout: 600 },
	);
}

interface Lane {
	name: string;
	t: Transport;
	c: SuiteCfg;
	rel: string;
	deps: Promise<Deps>;
	// a peer's slots for other machines' broken steps; absent on the landing's own machine
	gate?: { id: string; limit: number };
}

export type RemoteStep = readonly [string, readonly string[], NodeJS.ProcessEnv | undefined];

// run_steps(): {label: Res | null}; null = local_only, never sent. One sync, then the steps `jobs` at a time.
export async function runSteps(
	treeIn: string,
	steps: readonly RemoteStep[],
	cIn?: SuiteCfg,
	shim: string | null = null,
	jobs = 4,
): Promise<Record<string, Res | null>> {
	const c = cIn ?? loadRemoteCfg();
	const tree = realpathSync(treeIn);
	const local = new Set(c.local_only);
	const todo = steps.filter(([label]) => !local.has(label));
	const out: Record<string, Res | null> = {};
	for (const [label] of steps) if (local.has(label)) out[label] = null;
	if (!todo.length) return out;
	const t = transport(c, shim);
	const files = syncSet(tree);
	const jid = jobId(tree, files);
	const lib = libraryOf(tree);
	const rel = `suite/${lib}/${jid}`;
	await syncJob(t, tree, files, rel);
	// started before the jobs probe and not awaited here: python steps run while npm installs, only steps that read
	// node_modules (needs_deps) wait
	// a node project (package.json synced) whose package-lock is not in the sync set has nothing to install from: its
	// node/npm steps would go red on the remote with `Cannot find module` (no infra marker), so they rerun here
	// (ci carry-line-testinfra review 2 F1); a tree without package.json has no dependencies to miss
	const key = todo.some(([, argv]) => needsDeps(argv)) ? lockKey(tree, files) : null;
	const wantsDeps = key !== null || (todo.some(([, argv]) => needsDeps(argv)) && files.includes("package.json"));
	const depsP: Promise<Deps> = key
		? ensureDeps(t, c, rel, key)
		: Promise.resolve(
				wantsDeps ? { ok: false, line: "the sync set has no package-lock.json" } : { ok: true, line: "" },
			);
	if (wantsDeps)
		void depsP.then((d) =>
			landSay(d.ok ? d.line : `remote dependencies failed to install (${d.line}), node steps run here instead`),
		);
	const width = await effectiveJobs(t, c, jobs);
	const hasNode = todo.some(([, argv]) => stepRuntime(argv) === "node") ? await remoteHasNode(t, c) : true;
	if (!hasNode) landSay(`remote has no node (${c.node} --version failed), node steps run here instead`);
	const flight = new Flight(tree, files, { name: laneName(c), t, c, rel, deps: depsP }, key, shim, jobs);
	await flight.begin();
	let next = 0;
	const worker = async () => {
		while (next < todo.length) {
			const step = todo[next++];
			if (!step) break;
			const [label, argv] = step;
			if (!hasNode && stepRuntime(argv) === "node") {
				out[label] = await rerunHere(tree, step, "remote has no node");
				continue;
			}
			if (needsDeps(argv)) {
				const deps = await depsP;
				if (!deps.ok) {
					out[label] = await rerunHere(tree, step, `remote dependencies failed to install (${deps.line})`);
					continue;
				}
			}
			out[label] = await flight.run(step);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, width) }, worker));
	flight.sayTotals();
	await prune(t, lib, c.keep_jobs, jid);
	return out;
}

// t104: ssh's own words for a connection that is gone or never came up, line-anchored: a test's own output says
// `Connection refused` too (RETRY_MARKERS stay what Ssh.run reads in stderr, not what decides a step). A multiplexed step
// prints none of these when its master dies mid-step: that case is decided by the master (Flight.lost).
const SSH_WORDS: RegExp[] = [
	/^ssh: connect to host .*: Connection (refused|timed out)/m,
	/^Connection closed by .* port \d+/m,
	/^kex_exchange_identification: .*banner exchange/m,
	/^mux_client_/m,
	/^client_loop:/m,
	/^packet_write_wait:/m,
	/^kex_exchange_identification:/m,
	/^Timeout, server .* not responding/m,
	/^Connection to .* closed by remote host/m,
];

const lastLine = (tail: readonly string[]) => (tail.at(-1) ?? "").slice(0, 120);

interface Attempt {
	p: RunResult;
	seconds: number;
	tail: string[];
}

// t104: ssh's words in a 255's tail (not a timeout). A bare 255 is decided by the machine's master (Flight.lost).
export function transportFailure(p: Pick<RunResult, "status" | "timedOut">, tail: readonly string[]): boolean {
	if (p.timedOut || p.status !== SSH_FAIL) return false;
	const text = tail.join("\n");
	return SSH_WORDS.some((rx) => rx.test(text));
}

const isInfra = (a: Attempt) => !a.p.timedOut && infraFailure(a.p.status, a.tail);

// the name a machine goes by in lines: an auto host is its task (every machine of a fleet says host=auto)
export const laneName = (c: Pick<SuiteCfg, "host" | "task" | "aws">): string =>
	isAuto(c as SuiteCfg) || !c.host ? taskOf(c.task) : c.host;

// t104: steps in flight on a machine, its own landing's and other machines' rerouted ones, across all Flights; a peer takes
// a rerouted step only while this is below its slots
const peerBusy = new Map<string, number>();
const slotKey = (c: Pick<SuiteCfg, "task" | "host">): string => c.task ?? c.host ?? "";
const takeSlot = (key: string) => peerBusy.set(key, (peerBusy.get(key) ?? 0) + 1);
const freeSlot = (key: string) => peerBusy.set(key, Math.max(0, (peerBusy.get(key) ?? 1) - 1));

// t104: the steps of one runSteps call on their machine, and what becomes of a step whose ssh broke: rerun once on
// another live machine of the landing (remoteHooks.peers) with a free slot, then once here; only the rerun's verdict
// counts. A machine whose master broke is dead for the rest of the call: the steps still queued for it go straight to
// the reroute.
class Flight {
	private readonly dead = new Set<Transport>();
	// the master process each machine's connection had when the call started (null: not told)
	private readonly pids = new Map<Transport, number | null>();
	private readonly peers = new Map<string, Promise<Lane | null>>();
	private readonly ran = new Map<string, number>();
	private broken = 0;
	private moved = 0;
	private home = 0;
	private readonly tree: string;
	private readonly files: readonly string[];
	private readonly primary: Lane;
	private readonly key: string | null;
	private readonly shim: string | null;
	private readonly jobs: number;
	constructor(
		tree: string,
		files: readonly string[],
		primary: Lane,
		key: string | null,
		shim: string | null,
		jobs: number,
	) {
		this.tree = tree;
		this.files = files;
		this.primary = primary;
		this.key = key;
		this.shim = shim;
		this.jobs = jobs;
	}

	async begin(): Promise<void> {
		this.pids.set(this.primary.t, (await this.primary.t.master()).pid);
	}

	async run(step: RemoteStep): Promise<Res> {
		const [label, argv, env] = step;
		if (this.dead.has(this.primary.t))
			return this.reroute(
				step,
				this.primary,
				"this machine's ssh master is judged dead, no more steps go to it",
				null,
			);
		const key = slotKey(this.primary.c);
		takeSlot(key);
		let a: Attempt;
		try {
			a = await this.attempt(this.primary, argv, env);
		} finally {
			freeSlot(key);
		}
		if (!(await this.carried(this.primary, a)))
			return this.reroute(
				step,
				this.primary,
				lastLine(a.tail) || "rc 255, the ssh master is no longer the one it started with",
				a.seconds,
			);
		return this.settle(label, step, a, this.primary);
	}

	// false: ssh could not carry the step; the machine is then dead for the rest of the call
	private async carried(lane: Lane, a: Attempt): Promise<boolean> {
		if (!(await this.lost(lane, a))) return true;
		this.dead.add(lane.t);
		return false;
	}

	// ssh's words, or a bare 255 after which the machine's master is gone or is not the one the call started with; a bare 255
	// with the same master still up is the test's own verdict. Without a recorded pid only "is it up" is asked.
	private async lost(lane: Lane, a: Attempt): Promise<boolean> {
		if (a.p.timedOut || a.p.status !== SSH_FAIL) return false;
		if (transportFailure(a.p, a.tail)) return true;
		const now = await lane.t.master();
		if (!now.alive) return true;
		const was = this.pids.get(lane.t) ?? null;
		return was !== null && now.pid !== null && now.pid !== was;
	}

	private async attempt(lane: Lane, argv: readonly string[], env: NodeJS.ProcessEnv | undefined): Promise<Attempt> {
		const t0 = performance.now();
		const p = await lane.t.run(remoteArgv(argv, this.tree, lane.c), {
			cwd: lane.rel,
			env,
			timeout: lane.c.step_timeout,
			nice: lane.c.nice,
		});
		return { p, seconds: (performance.now() - t0) / 1000, tail: tailOf(p) };
	}

	private async settle(label: string, step: RemoteStep, a: Attempt, lane: Lane): Promise<Res> {
		const { p, tail } = a;
		if (isInfra(a)) {
			landSay(`${label}: remote infrastructure error rc ${p.status} (${lastLine(tail)}), rerunning here`);
			return this.here(step, `remote infrastructure error rc ${p.status}`);
		}
		this.count(lane.name);
		return p.timedOut
			? result(label, 124, [`timed out after ${lane.c.step_timeout}s`], a.seconds)
			: result(label, p.status, tail, a.seconds, p.retried);
	}

	private count(name: string) {
		this.ran.set(name, (this.ran.get(name) ?? 0) + 1);
	}

	private here(step: RemoteStep, why: string): Promise<Res> {
		this.count("local");
		return rerunHere(this.tree, step, why);
	}

	private peerLane(m: SuiteCfg): Promise<Lane | null> {
		const id = slotKey(m);
		const known = this.peers.get(id);
		if (known) return known;
		const made = (async (): Promise<Lane | null> => {
			try {
				const t = transport(m, this.shim);
				const rel = this.primary.rel;
				await syncJob(t, this.tree, this.files, rel);
				this.pids.set(t, (await t.master()).pid);
				const deps = this.key ? ensureDeps(t, m, rel, this.key) : this.primary.deps;
				const limit = await effectiveJobs(t, m, this.jobs);
				return { name: laneName(m), t, c: m, rel, deps, gate: { id, limit } };
			} catch (error) {
				if (!(error instanceof RemoteUnreachable)) throw error;
				landSay(
					`peer ${laneName(m)} failed to sync, not rerouting to it: ${error.message.split("\n")[0]?.slice(0, 200)}`,
				);
				return null;
			}
		})();
		this.peers.set(id, made);
		return made;
	}

	// the first live peer with a free slot, its slot taken (give it back with give)
	private async livePeer(argv: readonly string[]): Promise<Lane | null> {
		for (const m of remoteHooks.peers(this.primary.c)) {
			const lane = await this.peerLane(m);
			if (!lane?.gate || this.dead.has(lane.t)) continue;
			if (needsDeps(argv) && !(await lane.deps).ok) continue;
			if ((peerBusy.get(lane.gate.id) ?? 0) >= lane.gate.limit) continue;
			takeSlot(lane.gate.id);
			return lane;
		}
		return null;
	}

	private give(lane: Lane) {
		if (lane.gate) freeSlot(lane.gate.id);
	}

	private async reroute(step: RemoteStep, from: Lane, why: string, spent: number | null): Promise<Res> {
		const [label, argv, env] = step;
		this.broken++;
		const used = spent === null ? "" : `, ${spent.toFixed(1)}s spent`;
		let origin = from.name;
		let reason = why;
		const alt = await this.livePeer(argv);
		if (alt) {
			landSay(
				`${label}: fallback ${origin} -> ${alt.name} (ssh transport failed, rerun on another machine${used}): ${why}`,
			);
			let b: Attempt;
			try {
				b = await this.attempt(alt, argv, env);
			} finally {
				this.give(alt);
			}
			if (await this.carried(alt, b)) {
				const r = await this.settle(label, step, b, alt);
				if (isInfra(b)) return r;
				this.moved++;
				return { ...r, line: `${r.line}  [rerun on another machine: ${from.name} -> ${alt.name}]` };
			}
			origin = alt.name;
			reason = lastLine(b.tail);
		}
		this.home++;
		landSay(`${label}: fallback ${origin} -> local (ssh transport failed, rerun here${used}): ${reason}`);
		return this.here(step, `ssh transport failed ${reason}`);
	}

	sayTotals() {
		if (!this.broken) return;
		const spread = [...this.ran].map(([name, n]) => `${name} ${n}`).join(", ");
		landSay(
			`ssh transport failed for ${this.broken} step(s): ${this.moved} rerun on another machine, ${this.home} rerun here; runners (this runSteps): ${spread}`,
		);
	}
}

async function runOneHere(tree: string, [label, argv, env]: RemoteStep): Promise<Res> {
	const t0 = performance.now();
	const p = await runCmd(argv, tree, { ...process.env, ...env }, 24 * 3600);
	return result(label, p.status, tailOf(p), (performance.now() - t0) / 1000);
}

// rerun_here(): a step the remote could not run, run on this machine; the line says why it came back.
async function rerunHere(tree: string, step: RemoteStep, why: string): Promise<Res> {
	const r = await runOneHere(tree, step);
	return { ...r, here: why, line: `${r.line}  [rerun here: ${why}]` };
}

async function runHere(tree: string, steps: readonly RemoteStep[]): Promise<Record<string, Res>> {
	const out: Record<string, Res> = {};
	for (const step of steps) out[step[0]] = await runOneHere(tree, step);
	return out;
}

// suite(): (failed labels, one line per step), the shape of a local suite; an unreachable remote follows fallback.
export async function remoteSuite(
	tree: string,
	steps: readonly RemoteStep[],
	cIn?: SuiteCfg,
	shim: string | null = null,
	jobs = 4,
): Promise<[string[], string[]]> {
	const c = cIn ?? loadRemoteCfg();
	const where = await runner(c, shim);
	const got: Record<string, Res | null> =
		where === "remote" ? await runSteps(tree, steps, c, shim, jobs) : await runHere(tree, steps);
	const failed: string[] = [];
	const lines: string[] = [];
	if (where === "local") lines.push(`remote unreachable, running here (${steps.length} step(s))`);
	for (const [label] of steps) {
		const r = got[label];
		if (!r) lines.push(`${label}: skipped=local_only`);
		else {
			lines.push(r.line);
			if (!r.ok) failed.push(label);
		}
	}
	return [failed, lines];
}

export async function doctor(cIn?: SuiteCfg, shim: string | null = null): Promise<[number, string[]]> {
	const c = cIn ?? loadRemoteCfg();
	const lines = shim === null ? instanceLines(c) : ["instance: n/a (local shim)"];
	let addr: string;
	try {
		addr = shim !== null ? "local shim" : resolveHost(c);
	} catch (error) {
		if (!(error instanceof RemoteUnreachable)) throw error;
		addr = "no instance in instance.json";
	}
	lines.push(`local_only: ${c.local_only.length} step(s) stay on this machine`);
	const ok = await reachable(c, shim);
	lines.push(`reachable: ${ok ? "yes" : "no"} ${addr}`);
	if (!ok) return [1, lines];
	const t = transport(c, shim);
	const py = await t.run([c.python, "--version"]);
	lines.push(`python: ${(py.stdout + py.stderr).trim() || "missing"}`);
	const df = await t.run(["df", "-h", "."]);
	lines.push(
		`disk: ${df.status === 0 && df.stdout.trim() ? (df.stdout.trim().split("\n").at(-1) ?? "") : "unreadable"}`,
	);
	const code =
		"import os,sys,glob,time\nps=glob.glob(os.path.join(os.path.expanduser(sys.argv[1]),'*','*'))\n" +
		"print(time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime(max(map(os.path.getmtime,ps)))) if ps else 'never')\n";
	const ls = await t.run([c.python, "-c", code, t.base()]);
	lines.push(`last sync: ${ls.stdout.trim() || "unreadable"}`);
	return [py.status === 0 ? 0 : 1, lines];
}

// task_cfg(): the config with --task applied.
export function taskCfg(task: string | null | undefined): SuiteCfg {
	const c = loadRemoteCfg();
	if (task) c.task = checkTask(task);
	return c;
}

// close_master(): end the ssh master connection to a machine just destroyed; never fails.
export function closeMaster(c: SuiteCfg, ip: string | null | undefined): void {
	if (!ip) return;
	spawnSync("ssh", ["-O", "exit", ...controlOpts(c.task), c.user ? `${c.user}@${ip}` : ip], { timeout: 10_000 });
}

export function ensureMachine(c: SuiteCfg, shim: string | null): void {
	if (c.task && c.aws && shim === null && isAuto(c)) up(c, { keepMinutes: keepOf(c), task: c.task });
}

// t72: the machines of this landing while onRented holds N > 1 of them (each a SuiteCfg with its own task); null
// with one machine, which keeps the one-machine path exactly as it was.
let fleet: SuiteCfg[] | null = null;

// landing.remote.instances: machines per landing, a positive integer, default 1, at most landing.remote.max_instances.
export function instanceCount(c: { instances?: unknown; max_instances?: unknown }): number {
	const raw = c.instances;
	if (raw === undefined || raw === null) return 1;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
		landSay(`landing.remote.instances ${JSON.stringify(raw)} is not a positive integer; one machine`);
		return 1;
	}
	const cap = c.max_instances;
	if (!(typeof cap === "number" && Number.isInteger(cap) && cap >= 1)) {
		if (raw > 1)
			landSay(`landing.remote.max_instances ${JSON.stringify(cap)} is not a positive integer; one machine`);
		return 1;
	}
	if (raw > cap) {
		landSay(`landing.remote.instances ${raw} is above landing.remote.max_instances ${cap}; ${cap} machines`);
		return cap;
	}
	return raw;
}

// The tasks of a landing's N machines: its own task first (null: landing), then <task>-2 ... <task>-N, each with its
// own instance.json, deadline, claim and ssh master (one machine per task, 0292).
export function memberTasks(task: string | null, n: number): (string | null)[] {
	return Array.from({ length: n }, (_, i) => (i === 0 ? task : `${taskOf(task)}-${i + 1}`));
}

const priceOf = (a: AwsBlock | Record<string, unknown>): number | null =>
	typeof a.usd_per_hour === "number" && a.usd_per_hour >= 0 ? a.usd_per_hour : null;

// usd_lines(): one line per machine, hours since started_at times landing.remote.aws.usd_per_hour, then the sum.
export function usdLines(
	members: readonly { task: string | null; state: Pick<State, "id" | "started_at"> }[],
	price: number | null,
	now = instanceHooks.now(),
): string[] {
	let total = 0;
	const lines = members.map(({ task, state }) => {
		const since = epochOf(state.started_at);
		if (since === null)
			return `remote: ${taskOf(task)} ${state.id} started_at ${JSON.stringify(state.started_at)} unreadable, USD unknown`;
		const hours = Math.max(0, now - since) / 3600;
		const head = `remote: ${taskOf(task)} ${state.id} up ${hours.toFixed(2)} h`;
		if (price === null) return `${head}, no price (landing.remote.aws.usd_per_hour unset)`;
		total += hours * price;
		return `${head} x ${price} USD/h = ${(hours * price).toFixed(4)} USD`;
	});
	return price === null ? lines : [...lines, `remote: ${members.length} machine(s), ${total.toFixed(4)} USD`];
}

// say_usd(): the USD lines never stand between a machine and its teardown: a failure to read or print them is said
// and the teardown goes on (self review S2).
function sayUsd(lines: () => string[]): void {
	try {
		for (const line of lines()) landSay(line);
	} catch (error) {
		landSay(`remote: USD not computed (${error instanceof Error ? error.message : String(error)})`);
	}
}

// on_fleet(): onRented for N > 1 machines: rent all (upFleet boots them side by side), run with the ones that came
// up, then let each go the way one machine goes (keep: its expiry; else down) and print each one's USD. A member
// that failed to start is said once and leaves its share to the others and to this machine.
async function onFleet<T>(c: SuiteCfg, n: number, run: () => Promise<T>): Promise<T> {
	const a = c.aws as AwsBlock;
	const got: FleetMember[] = upFleet(c, memberTasks(c.task, n));
	for (const m of got)
		if (m.error)
			landSay(
				`!!! remote ${taskOf(m.task)} failed to boot, its share of steps runs here (${(m.error.message.split("\n")[0] ?? "").slice(0, 200)})`,
			);
	const live = got.filter((m): m is FleetMember & { state: State } => m.state !== null);
	if (live.length < got.length && c.fallback === "refuse") {
		// refuse means no share runs here: one machine short is refused as one machine down is (self review S3)
		for (const m of live) down({ ...c, task: m.task }, { task: m.task });
		throw new Stop(
			1,
			`${got.length - live.length} of ${got.length} remote suite machines could not be started and landing.remote.fallback is refuse`,
		);
	}
	const before = fleet;
	fleet = live.map((m) => ({ ...c, task: m.task }));
	try {
		return await run();
	} finally {
		fleet = before;
		sayUsd(() => usdLines(live, priceOf(a)));
		for (const m of live) {
			try {
				if (a.keep_minutes) scheduleExpiry(m.state.id, Number(a.keep_minutes), undefined, m.task);
				else down({ ...c, task: m.task }, { task: m.task });
			} catch (error) {
				// biome-ignore lint/correctness/noUnsafeFinally: as in the one-machine teardown, a non-AWS failure wins
				if (!(error instanceof AwsError)) throw error;
				landSay(
					`!!! remote ${taskOf(m.task)} failed to terminate and may still be running; call testpool_remote_down with task ${taskOf(m.task)} (${(error.message.split("\n")[0] ?? "").slice(0, 200)})`,
				);
			}
		}
	}
}

// t74a: set by onRented while up refused the machine because another live landing holds it; runner() then sends this
// run to this machine, and the teardown leaves that landing's machine, deadline and ssh rule alone.
let rentedElsewhere = false;

// The suite's view of all this (src/testpool/suite.ts RemoteBackend).
export const remoteBackend: RemoteBackend = {
	loadCfg: loadRemoteCfg,
	runner: async (c, shim) => {
		if (fleet === null || shim !== null) return runner(c as SuiteCfg, shim);
		const answering: SuiteCfg[] = [];
		for (const m of fleet) if (await reachable(m, shim)) answering.push(m);
		for (const m of fleet)
			if (!answering.includes(m))
				landSay(`!!! remote ${taskOf(m.task)} does not answer, its share of steps runs here`);
		fleet = answering;
		if (answering.length) return "remote";
		if (c.fallback === "refuse")
			throw new RemoteUnreachable("no remote machine of the fleet answers and landing.remote.fallback is refuse");
		landSay("!!! remote unreachable, running here (no machine of the fleet answers; landing.remote.fallback=local)");
		return "local";
	},
	members: (c, shim) => (fleet === null || shim !== null ? [c] : fleet),
	effectiveJobs: (c, shim, jobs) => effectiveJobs(transport(c as SuiteCfg, shim), c as SuiteCfg, jobs),
	runSteps: async (wt, steps, c, shim, slots) => {
		const got = await runSteps(wt, steps, c as SuiteCfg, shim, slots);
		const out: Record<string, RemoteResult> = {};
		for (const [label, r] of pythonEntries(got)) if (r) out[label] = r;
		return out;
	},
	runnerName: (c, shim) => {
		let st = null;
		try {
			st = shim !== null ? null : readInstanceState((c as SuiteCfg).task ?? null);
		} catch {
			st = null;
		}
		return `remote:${st ? st.id : c.host || "auto"}`;
	},
	// run_on_rented(): with landing.remote.aws the machine is rented per landing (not with the local shim).
	onRented: async (c, run) => {
		const a = c.aws;
		if (!a || process.env.REMOTE_SUITE_SHIM) return run();
		const n = instanceCount(c as SuiteCfg);
		if (n > 1) return onFleet(c as SuiteCfg, n, run);
		try {
			up(c as SuiteCfg);
		} catch (error) {
			if (error instanceof InstanceInUse) {
				landSay(
					`!!! remote claimed by another landing, running here (${(error.message.split("\n")[0] ?? "").slice(0, 200)})`,
				);
				const before = rentedElsewhere;
				rentedElsewhere = true;
				try {
					return await run();
				} finally {
					rentedElsewhere = before;
				}
			}
			if (!(error instanceof AwsError)) throw error;
			if (c.fallback === "refuse")
				throw new Stop(
					1,
					`remote suite machine could not be started and landing.remote.fallback is refuse: ${error.message}`,
				);
			landSay(`!!! remote failed to boot, running here (${(error.message.split("\n")[0] ?? "").slice(0, 200)})`);
		}
		try {
			return await run();
		} finally {
			try {
				if (!rentedElsewhere)
					sayUsd(() => {
						const st = readInstanceState(null);
						return st ? usdLines([{ task: null, state: st }], priceOf(a)) : [];
					});
				if (a.keep_minutes) {
					const st = readInstanceState(null);
					if (st) scheduleExpiry(st.id, Number(a.keep_minutes));
				} else down(c as SuiteCfg);
			} catch (error) {
				// biome-ignore lint/correctness/noUnsafeFinally: Python raises from the same finally: a failed teardown that is not an AWS refusal wins over the suite result
				if (!(error instanceof AwsError)) throw error;
				landSay(
					`!!! remote failed to terminate and may still be running; call testpool_remote_down (${(error.message.split("\n")[0] ?? "").slice(0, 200)})`,
				);
			}
		}
	},
};

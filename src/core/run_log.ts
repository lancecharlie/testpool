import { appendFileSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getConfig } from "../config/loader.ts";
import { currentCall, type RunLog } from "./call_context.ts";
import { projectId } from "./project_cache.ts";
import { VERSION } from "./version.ts";

// One JSON-lines file per tool call (or per run of the detached expiry watcher): what it was asked, every line it
// printed, every step and aws call, how it ended. Logs answer "what happened on that run", so they live apart from the
// caches, which a user may clear at any time. Writing a log never changes a run: the first failure turns logging off
// for that run with one line on stderr. Code that runs outside a logged call writes nothing.

export interface LogPolicy {
	retainDays: number;
	maxRunsPerProject: number;
	maxRunMb: number;
}
const DEFAULT_POLICY: LogPolicy = { retainDays: 30, maxRunsPerProject: 200, maxRunMb: 50 };
const POLICY_KEYS: Record<keyof LogPolicy, string> = {
	retainDays: "log.retain_days",
	maxRunsPerProject: "log.max_runs_per_project",
	maxRunMb: "log.max_run_mb",
};
const DAY_MS = 86_400_000;
// Milliseconds since 0.7.0, when one server process began writing many runs; older names have none.
const RUN_FILE_RX = /^\d{8}T\d{6}(?:\d{3})?Z-\d+-[a-z_]+\.jsonl$/;
const ID_RX = /^[A-Za-z0-9._-]*-[0-9a-f]{12}$/;
const GC_STAMP = "last_gc";
// A value after a credential-looking name, in argv or in anything a test printed.
const SECRET_RX = /((?:[A-Za-z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?))["']?\s*[=:]\s*["']?)[^\s"',;]+/gi;

export const redact = (text: string): string => text.replace(SECRET_RX, "$1[redacted]");

export function logPolicy(read: (reference: string) => unknown = getConfig): LogPolicy {
	const policy = { ...DEFAULT_POLICY };
	for (const name of Object.keys(POLICY_KEYS) as (keyof LogPolicy)[]) {
		try {
			const value = read(POLICY_KEYS[name]);
			if (typeof value === "number" && Number.isFinite(value) && value > 0) policy[name] = value;
		} catch {
			/* No such file or key: the default stands. */
		}
	}
	return policy;
}

export function logRoot(env: NodeJS.ProcessEnv = process.env): string {
	if (env.TESTPOOL_STATE_DIR) return resolve(env.TESTPOOL_STATE_DIR);
	if (env.XDG_STATE_HOME) return join(resolve(env.XDG_STATE_HOME), "testpool");
	return join(env.HOME ?? homedir(), ".local", "state", "testpool");
}

export const projectLogDir = (root: string, env: NodeJS.ProcessEnv = process.env): string =>
	join(logRoot(env), "projects", projectId(root), "runs");

// The detached expiry watcher is one process and one run; everything else logs per call.
let processLog: RunLog | null = null;
const activeLog = (): RunLog | null => {
	const call = currentCall();
	return call ? call.log : processLog;
};
function drop(run: RunLog): void {
	const call = currentCall();
	if (call?.log === run) call.log = null;
	if (processLog === run) processLog = null;
}

function write(run: RunLog, row: Record<string, unknown>): void {
	const line = `${JSON.stringify({ t: new Date().toISOString(), ...row })}\n`;
	try {
		if (run.written + line.length > run.limit) {
			if (run.full) return;
			run.full = true;
			appendFileSync(run.file, `${JSON.stringify({ t: new Date().toISOString(), kind: "truncated" })}\n`);
			return;
		}
		appendFileSync(run.file, line, { mode: 0o600 });
		run.written += line.length;
	} catch (error) {
		drop(run);
		run.warn(`testpool log: ${run.file} not writable (${String(error)}); this run goes unlogged\n`);
	}
}

/** Adds one event to the current run's log; nothing happens outside a logged run. */
export function logEvent(kind: string, fields: Record<string, unknown> = {}): void {
	const run = activeLog();
	if (run) write(run, { kind, ...fields });
}

/** One printed line, into the current run's log. */
export function logLine(stream: "stdout" | "stderr", line: string): void {
	if (line) logEvent("out", { stream, line: redact(line) });
}

export const runLogFile = (): string | null => activeLog()?.file ?? null;

function tee(stream: NodeJS.WriteStream, name: "stdout" | "stderr"): (text: string) => void {
	const original = stream.write.bind(stream) as (text: string) => boolean;
	let pending = "";
	stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		try {
			pending += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) logLine(name, line);
		} catch {
			/* The tool's own output goes on whatever the log does. */
		}
		return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
	}) as typeof stream.write;
	return original;
}

/**
 * Opens a run's log file and writes its first row; null when it cannot be written (said on stderr). The caller keeps
 * it: on its Call for a tool call, and ends it with endRunLog.
 */
export function openRunLog(
	tool: string,
	argv: readonly string[],
	root: string,
	env: NodeJS.ProcessEnv = process.env,
): RunLog | null {
	const realErr = (text: string) => void process.stderr.write(text);
	try {
		const policy = logPolicy();
		const directory = projectLogDir(root, env);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		let file = "";
		for (let at = Date.now(); ; at++) {
			const stamp = new Date(at).toISOString().replace(/[-:.]/g, "");
			file = join(directory, `${stamp}-${process.pid}-${tool}.jsonl`);
			try {
				writeFileSync(file, "", { mode: 0o600, flag: "wx" });
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		const run: RunLog = {
			file,
			written: 0,
			limit: policy.maxRunMb * 1048576,
			full: false,
			started: performance.now(),
			warn: realErr,
		};
		write(run, {
			kind: "run_start",
			version: VERSION,
			tool,
			argv: argv.map(redact),
			root: resolve(root),
			cwd: process.cwd(),
			pid: process.pid,
			node: process.version,
		});
		pruneRuns(directory, policy, Date.now(), file);
		autoGcLogs(env, policy);
		return run;
	} catch (error) {
		realErr(`testpool log: cannot start (${String(error)}); this run goes unlogged\n`);
		return null;
	}
}

export function endRunLog(run: RunLog, rc: number): void {
	write(run, { kind: "run_end", rc, seconds: Math.round((performance.now() - run.started) / 10) / 100 });
}

/** The expiry watcher's log: this process is one run, so everything it prints goes in, and the end is its exit. */
export function startRunLog(
	tool: string,
	argv: readonly string[],
	root: string,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	if (processLog) return processLog.file;
	const run = openRunLog(tool, argv, root, env);
	if (!run) return null;
	processLog = run;
	tee(process.stdout, "stdout");
	const originalErr = tee(process.stderr, "stderr");
	run.warn = (text) => void originalErr(text);
	process.once("exit", (code) => endRunLog(run, code));
	return run.file;
}

// Past the retention period or past the per-project count, oldest first; only files named like a run log.
function pruneRuns(
	directory: string,
	policy: LogPolicy,
	now: number,
	current: string | null,
	dryRun = false,
): string[] {
	const names = readdirSync(directory)
		.filter((name) => RUN_FILE_RX.test(name))
		.sort()
		.reverse();
	const gone: string[] = [];
	for (const [index, name] of names.entries()) {
		const path = join(directory, name);
		if (path === current) continue;
		const found = lstatSync(path, { throwIfNoEntry: false });
		if (!found?.isFile()) continue;
		if (index >= policy.maxRunsPerProject || now - found.mtimeMs > policy.retainDays * DAY_MS) {
			gone.push(path);
			if (!dryRun) rmSync(path, { force: true });
		}
	}
	return gone;
}

/** Applies retention to every project's logs; a project left with no run is removed. */
export function gcLogs(
	options: { env?: NodeJS.ProcessEnv; policy?: LogPolicy; now?: number; dryRun?: boolean } = {},
): string[] {
	const env = options.env ?? process.env;
	const base = join(logRoot(env), "projects");
	const policy = options.policy ?? logPolicy();
	const gone: string[] = [];
	let projects: string[];
	try {
		projects = readdirSync(base).filter((id) => ID_RX.test(id));
	} catch {
		return gone;
	}
	for (const id of projects) {
		const directory = join(base, id, "runs");
		try {
			gone.push(
				...pruneRuns(directory, policy, options.now ?? Date.now(), activeLog()?.file ?? null, options.dryRun),
			);
			if (!options.dryRun && readdirSync(directory).length === 0)
				rmSync(join(base, id), { recursive: true, force: true });
		} catch {
			/* A project that cannot be read now is looked at next time. */
		}
	}
	return gone;
}

function autoGcLogs(env: NodeJS.ProcessEnv, policy: LogPolicy): void {
	const stamp = join(logRoot(env), GC_STAMP);
	const last = statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0;
	if (Date.now() - last < DAY_MS) return;
	writeFileSync(stamp, "");
	gcLogs({ env, policy });
}

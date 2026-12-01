import { appendFileSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getConfig } from "../config/loader.ts";
import { projectId } from "./project_cache.ts";
import { VERSION } from "./version.ts";

// One JSON-lines file per invocation of a CLI: what it was asked, every line it printed, every step and aws call, how
// it ended. Logs answer "what happened on that run", so they live apart from the caches, which a user may clear at any
// time. Writing a log never changes a run: the first failure turns logging off for the process with one line on stderr.
// Tests and library callers that never call startRunLog write nothing.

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
const RUN_FILE_RX = /^\d{8}T\d{6}Z-\d+-[a-z_]+\.jsonl$/;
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

interface Active {
	file: string;
	written: number;
	limit: number;
	full: boolean;
	warn: (text: string) => void;
}
let active: Active | null = null;

function write(run: Active, row: Record<string, unknown>): void {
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
		active = null;
		run.warn(`testpool log: ${run.file} not writable (${String(error)}); this run goes unlogged\n`);
	}
}

/** Adds one event to this process's run log; nothing happens outside a logged run. */
export function logEvent(kind: string, fields: Record<string, unknown> = {}): void {
	if (active) write(active, { kind, ...fields });
}

export const runLogFile = (): string | null => active?.file ?? null;

function tee(stream: NodeJS.WriteStream, name: "stdout" | "stderr"): (text: string) => void {
	const original = stream.write.bind(stream) as (text: string) => boolean;
	let pending = "";
	stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		try {
			pending += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) if (line) logEvent("out", { stream: name, line: redact(line) });
		} catch {
			/* The tool's own output goes on whatever the log does. */
		}
		return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
	}) as typeof stream.write;
	return original;
}

/** Starts this process's log. Call once, from a CLI entry point, as soon as the project root is known. */
export function startRunLog(
	tool: string,
	argv: readonly string[],
	root: string,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	if (active) return active.file;
	const warn = (text: string) => void process.stderr.write(text);
	try {
		const policy = logPolicy();
		const directory = projectLogDir(root, env);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const stamp = new Date()
			.toISOString()
			.replace(/[-:]/g, "")
			.replace(/\.\d{3}/, "");
		const file = join(directory, `${stamp}-${process.pid}-${tool}.jsonl`);
		writeFileSync(file, "", { mode: 0o600 });
		active = { file, written: 0, limit: policy.maxRunMb * 1048576, full: false, warn };
		const started = performance.now();
		logEvent("run_start", {
			version: VERSION,
			tool,
			argv: argv.map(redact),
			root: resolve(root),
			cwd: process.cwd(),
			pid: process.pid,
			node: process.version,
		});
		tee(process.stdout, "stdout");
		const originalErr = tee(process.stderr, "stderr");
		if (active) active.warn = (text) => void originalErr(text);
		process.once("exit", (code) => {
			logEvent("run_end", { rc: code, seconds: Math.round((performance.now() - started) / 10) / 100 });
		});
		pruneRuns(directory, policy, Date.now(), file);
		autoGcLogs(env, policy);
		return file;
	} catch (error) {
		active = null;
		warn(`testpool log: cannot start (${String(error)}); this run goes unlogged\n`);
		return null;
	}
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
			gone.push(...pruneRuns(directory, policy, options.now ?? Date.now(), active?.file ?? null, options.dryRun));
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

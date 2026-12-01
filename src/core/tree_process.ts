import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isFileSync } from "./fs.ts";
import { pathJoinLikePython } from "./python_path.ts";
import { parseJsonText } from "./python_text.ts";

// The landing block's processes into a library tree: the library's own event-stream entry (log_ts.sh, the sh entry
// scaffold lays beside where log.py was: ticket 21, an internal ruling; context-infra has the same file), and
// Python for what is still Python (the rule source's rehearse.py and peer tools, the test pool's scripts: ticket 16).
// A caller decides what a failure means.

export const LAND_PYTHON = "python3";
export const LOG_PY = "adhoc_jobs/log_stream/log.py";
export const LOG_ENTRY = "adhoc_jobs/log_stream/log_ts.sh";

export interface PythonOptions {
	cwd?: string;
	input?: string;
	timeoutS?: number;
	env?: NodeJS.ProcessEnv;
}

// The argv of a python3 step run through timedStep (which spawns it itself).
export const pythonArgv = (...args: string[]): string[] => [LAND_PYTHON, "-B", ...args];

const spawnOpts = (o: PythonOptions) => ({
	cwd: o.cwd,
	input: o.input,
	env: o.env ?? process.env,
	encoding: "utf8" as const,
	timeout: (o.timeoutS ?? 120) * 1000,
	maxBuffer: 1 << 30,
});

// Node reports a missing cwd exactly like a missing executable (ENOENT, path = the command): tell the two apart here.
export function spawnFailure(cmd: string, error: Error, cwd: string | undefined, env: NodeJS.ProcessEnv): Error {
	if ((error as NodeJS.ErrnoException).code !== "ENOENT") return error;
	const why =
		cwd !== undefined && !existsSync(cwd)
			? `the working directory ${cwd} does not exist`
			: `the executable ${cmd} was not found on PATH (${env.PATH ?? "PATH unset"})`;
	return new Error(`spawn ${cmd}: ${why}`, { cause: error });
}

// python3 -B <args…>, synchronously; a spawn failure's error says whether the executable or the cwd was missing.
export function runPython(args: readonly string[], o: PythonOptions = {}): SpawnSyncReturns<string> {
	const opts = spawnOpts(o);
	const r = spawnSync(LAND_PYTHON, ["-B", ...args], opts);
	if (r.error) r.error = spawnFailure(LAND_PYTHON, r.error, opts.cwd, opts.env);
	return r;
}

// The library tree `d`'s file at `rel`: the root layout's, or `.claude/`'s when only that one is there.
function layoutPath(d: string, rel: string): string {
	return isFileSync(pathJoinLikePython(d, rel)) || !isFileSync(pathJoinLikePython(d, ".claude", rel))
		? rel
		: `.claude/${rel}`;
}

// log.py's path in `d`: what the test pool's `log.py --self-test` step runs (Python until ticket 16).
export const logPy = (d: string): string => layoutPath(d, LOG_PY);

// The event-stream entry's path in `d`.
export const logEntry = (d: string): string => layoutPath(d, LOG_ENTRY);

// Laid over the env a tree's entry runs under, so the library is the tree itself, not one an outer entry named (both
// entries take LOG_LIBRARY_ROOT, the TS-laid one also LOG_TAGS_FILE, before their own defaults; spawn drops undefined).
export const LOG_ENV_UNSET: NodeJS.ProcessEnv = { LOG_LIBRARY_ROOT: undefined, LOG_TAGS_FILE: undefined };

export const logEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({ ...env, ...LOG_ENV_UNSET });

// The argv of `log <args…>` of the tree `d`: its entry under sh (timedStep spawns it with the caller's env).
export const landLogArgv = (d: string, ...args: string[]): string[] => [
	"sh",
	pathJoinLikePython(d, logEntry(d)),
	...args,
];

// `log <args…>` of the tree `repo`, run there; null when the tree has no entry.
export function landRunLog(
	repo: string,
	args: readonly string[],
	o: Omit<PythonOptions, "cwd"> = {},
): SpawnSyncReturns<string> | null {
	const entry = pathJoinLikePython(repo, logEntry(repo));
	if (!isFileSync(entry)) return null;
	return spawnSync("sh", [entry, ...args], spawnOpts({ ...o, cwd: repo, env: logEnv(o.env) }));
}

// `log <args…>` parsed as JSON; null when there is no entry, it fails, prints nothing, or prints no JSON.
export function landLogJson(repo: string, args: readonly string[]): unknown {
	const p = landRunLog(repo, args);
	if (!p || p.error || p.status !== 0 || !p.stdout.trim()) return null;
	try {
		return parseJsonText(p.stdout);
	} catch {
		return null;
	}
}

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join, parse, resolve, sep } from "node:path";
import { isDirectorySync, isFileSync } from "../core/fs.ts";
import { repoRoot } from "../core/git.ts";
import { projectCacheDir } from "../core/project_cache.ts";
import { pythonJsonLine } from "../core/python_text.ts";
import { readFileSync, realpathSync } from "../core/recorded_fs.ts";
import { roundDecimal } from "../core/statistics.ts";

export interface CheckRecordInput {
	check: string;
	scanned: number;
	hits: number;
	// ledger.py's record() takes any string; only the CLI holds it to RESULTS (a pending row is recorded as written).
	result: string;
	runner?: string;
	checkout?: string;
	note?: string;
	blob?: string;
	elapsed?: number;
	arms?: readonly string[];
	retry?: boolean;
	ts?: string;
	runTs?: string;
	run?: string;
	toolSha?: string;
	tsStart?: string;
}

export interface CheckRecord {
	ts: string;
	check_id: string;
	scanned: number;
	hits: number;
	result: string;
	runner: string;
	checkout: string;
	session?: string;
	note?: string;
	unregistered?: true;
	blob?: string;
	elapsed?: number;
	arms?: string[];
	retry?: true;
	run_ts?: string;
	run?: string;
	tool_sha?: string;
	ts_start?: string;
}

export interface RecordOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	// The project whose ledger takes the row when $CHECK_LEDGER_DIR is unset; default cwd.
	repo?: string;
	// The check ids this caller declares; a row outside the set is marked unregistered. Unset: no row is marked.
	knownChecks?: ReadonlySet<string>;
	now?: () => Date;
}

const FLOAT_FIELDS: ReadonlySet<string> = new Set(["elapsed"]);

// ledger.py checkout_of(): the git top level of cwd, else cwd resolved.
export function checkoutOf(cwd: string, env: NodeJS.ProcessEnv): string {
	return plainToplevel(cwd, env) ?? (repoRoot(cwd, env) || resolve(cwd));
}

// What `git rev-parse --show-toplevel` prints in the plain case, read off the file system: the nearest ancestor
// of cwd (realpathed, as git prints it) holding a .git directory with HEAD or a .git file whose gitdir exists.
// null hands the case to git, whose spawn is ~17 ms of a ~20 ms fast log.py check: a GIT_* variable that steers
// discovery, a cwd inside a .git directory, a malformed .git, a bare repository on the way up, or no .git at all.
export function plainToplevel(cwd: string, env: NodeJS.ProcessEnv): string | null {
	if (env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_CEILING_DIRECTORIES || env.GIT_DISCOVERY_ACROSS_FILESYSTEM)
		return null;
	let directory: string;
	try {
		directory = realpathSync(resolve(cwd));
	} catch {
		return null;
	}
	if (directory.split(sep).includes(".git")) return null;
	for (;;) {
		const marker = join(directory, ".git");
		if (isDirectorySync(marker)) return isFileSync(join(marker, "HEAD")) ? directory : null;
		if (isFileSync(marker)) return gitdirExists(marker) ? directory : null;
		// A bare repository on the way up: git stops here (and fails), so the parent's .git is not the answer.
		if (isBareShaped(directory)) return null;
		if (directory === parse(directory).root) return null;
		directory = dirname(directory);
	}
}

function isBareShaped(directory: string): boolean {
	return (
		isFileSync(join(directory, "HEAD")) &&
		isDirectorySync(join(directory, "objects")) &&
		isDirectorySync(join(directory, "refs"))
	);
}

// A .git file's "gitdir: <path>" line, relative paths against the file's directory; true only if that directory exists.
function gitdirExists(marker: string): boolean {
	let text: string;
	try {
		text = readFileSync(marker).toString("utf8", 0, 4096);
	} catch {
		return false;
	}
	const line = text.split("\n")[0]?.replace(/\r$/, "") ?? "";
	if (!line.startsWith("gitdir: ")) return false;
	return isDirectorySync(resolve(dirname(marker), line.slice("gitdir: ".length)));
}

// $CHECK_LEDGER_DIR when the caller names one, else this project's own cache directory: the ledger answers "was this
// test green", so a ledger shared between projects would pass one project's green to another.
export function ledgerDirectory(repo: string, env: NodeJS.ProcessEnv): string {
	return env.CHECK_LEDGER_DIR || join(projectCacheDir(repo, env), "ledger");
}

export async function recordCheck(input: CheckRecordInput, options: RecordOptions): Promise<CheckRecord> {
	if (!Number.isSafeInteger(input.scanned) || !Number.isSafeInteger(input.hits)) {
		throw new TypeError("scanned and hits must be safe integers");
	}
	if (input.elapsed !== undefined && !Number.isFinite(input.elapsed))
		throw new TypeError("elapsed must be a finite number");
	const cwd = options.cwd ?? process.cwd();
	const env = options.env ?? process.env;
	const row: CheckRecord = {
		ts:
			input.ts ||
			(options.now ?? (() => new Date()))()
				.toISOString()
				.replace(/\.\d{3}Z$/, "Z"),
		check_id: input.check,
		scanned: input.scanned,
		hits: input.hits,
		result: input.result,
		runner: input.runner || "manual",
		checkout: input.checkout || checkoutOf(cwd, env),
	};
	if (env.CLAUDE_CODE_SESSION_ID) row.session = env.CLAUDE_CODE_SESSION_ID;
	if (input.note) row.note = input.note;
	if (input.blob) row.blob = input.blob;
	if (input.elapsed !== undefined) row.elapsed = roundDecimal(input.elapsed, 1);
	if (input.arms?.length) row.arms = [...input.arms];
	if (input.retry) row.retry = true;
	if (input.runTs) row.run_ts = input.runTs;
	if (input.run) row.run = input.run;
	if (input.toolSha) row.tool_sha = input.toolSha;
	if (input.tsStart) row.ts_start = input.tsStart;
	if (options.knownChecks && !options.knownChecks.has(input.check)) row.unregistered = true;
	const directory = ledgerDirectory(options.repo ?? cwd, env);
	await mkdir(resolve(cwd, directory), { recursive: true });
	await appendFile(resolve(cwd, directory, "checks.jsonl"), `${pythonJsonLine({ ...row }, FLOAT_FIELDS)}\n`, "utf8");
	return row;
}

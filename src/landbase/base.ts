import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { configDirectoriesOf, getConfig, type JsonValue } from "../config/loader.ts";
import { pathJoinLikePython } from "../core/python_path.ts";
import { RULE_SOURCE } from "../core/rule_source.ts";
import { errorMessage, sleepSync } from "../core/sync.ts";
import { landLogJson, landRunLog, logEntry } from "../core/tree_process.ts";

// Below landing, testpool, remote and dispatch: the Stop error, the seams a test replaces, the config reader, the git
// runner and the tree's event-stream calls. landing/common.ts adds the peer and harness ports on the same `hooks`.

export const STREAM_SUBJECT = "peer-tool";
export const INDEX_LOCK_RETRIES = 5; // an internal ruling: another process's index.lock is waited out
export const RETRY_WAIT_S = 2;
const WRITE_VERBS = ["merge", "commit", "checkout", "add"];
// commit and checkout exit 128 naming index.lock; a merge that meets the lock exits 1 or 128 with these words
const LOCK_MARKS = ["index.lock", "Unable to write index"];

export class Stop extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.name = "Stop";
		this.code = code;
	}
}

// The seams the Python tests patch (unittest.mock.patch.object on the landing modules): every landing module calls
// these through `hooks`, and a test replaces one with `withHooks`. Gates and the stream readers are filled in by the
// modules that define them.
export interface BaseHooks {
	say: (message: string) => void;
	ruleSource: () => string;
	streamJson: (repo: string, command: string, flags?: readonly string[]) => Row[] | null;
	streamAdd: (
		repo: string,
		kind: string,
		text: string,
		flags?: readonly string[],
		subject?: string,
	) => [boolean, string];
	git: (repo: string, args: readonly string[], env?: NodeJS.ProcessEnv) => GitResult;
	sleep: (seconds: number) => void;
	// a config value of the rule source (Python tests patched landing.common._cfg and testpool.suite._cfg)
	cfg: (reference: string, root: string) => JsonValue;
}

export interface GitResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export const baseHooks: BaseHooks = {
	say: (message) => {
		process.stdout.write(`${message}\n`);
	},
	ruleSource: () => RULE_SOURCE,
	streamJson: (repo, command, flags) => subprocessStreamJson(repo, command, flags),
	streamAdd: (repo, kind, text, flags, subject) => subprocessStreamAdd(repo, kind, text, flags, subject),
	git: (repo, args, env) =>
		spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: env ?? process.env, maxBuffer: 1 << 30 }),
	sleep: (seconds) => sleepSync(seconds),
	cfg: (reference, root) => getConfig(reference, configDirectoriesOf(root)),
};

export const landSay = (message: string) => baseHooks.say(message);

// _cfg(): a value from the rule source's config; a ConfigError stops the landing with its message (SystemExit).
export function landCfg(reference: string, root = RULE_SOURCE): JsonValue {
	try {
		return baseHooks.cfg(reference, root);
	} catch (error) {
		throw new Stop(1, errorMessage(error));
	}
}

// LAND_TIMING=1: one stderr line per segment (real ms, this process's CPU ms, landGit calls since the last mark).
// Off by default; stdout never carries it.
const marks = { real: performance.now(), cpu: process.cpuUsage(), git: 0 };
export function landMark(segment: string): void {
	if (process.env.LAND_TIMING !== "1") return;
	const now = performance.now();
	const cpu = process.cpuUsage(marks.cpu);
	process.stderr.write(
		`land-timing\t${segment}\treal_ms=${(now - marks.real).toFixed(0)}\tcpu_ms=${((cpu.user + cpu.system) / 1000).toFixed(0)}\tgit=${marks.git}\n`,
	);
	Object.assign(marks, { real: now, cpu: process.cpuUsage(), git: 0 });
}

export const landGit = (repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): GitResult => {
	marks.git++;
	return baseHooks.git(repo, args, env);
};

// git_ok(): stdout of a landGit call that must succeed, stripped. A write step (merge, commit, checkout, add) that meets
// index.lock waits RETRY_WAIT_S and tries again, INDEX_LOCK_RETRIES times; a merge left half-done by the lock is
// aborted before the retry. Any other failure, and a read, stops at once.
export function gitOk(repo: string, args: readonly string[], what?: string, env?: NodeJS.ProcessEnv): string {
	const label = what ?? `git ${args.join(" ")}`;
	let tries = 0;
	for (;;) {
		const p = landGit(repo, args, env);
		if (p.status === 0) return p.stdout.trim();
		const locked = WRITE_VERBS.includes(args[0] ?? "") && LOCK_MARKS.some((mark) => (p.stderr ?? "").includes(mark));
		if (!locked) throw new Stop(1, `${label} failed (rc ${p.status}): ${(p.stderr || p.stdout).trim()}`);
		if (tries >= INDEX_LOCK_RETRIES)
			throw new Stop(
				1,
				`${label} failed (rc ${p.status}): index.lock still held after ${INDEX_LOCK_RETRIES} retries: ${p.stderr.trim()}`,
			);
		tries++;
		landSay(`git ${args[0]}: index.lock held, retry ${tries}/${INDEX_LOCK_RETRIES} in ${RETRY_WAIT_S} s`);
		baseHooks.sleep(RETRY_WAIT_S);
		if (args[0] === "merge" && existsSync(pathJoinLikePython(repo, ".git/MERGE_HEAD"))) {
			let aborted = false;
			for (let i = 0; i < INDEX_LOCK_RETRIES && !aborted; i++) {
				if (landGit(repo, ["merge", "--abort"]).status === 0) aborted = true;
				else baseHooks.sleep(RETRY_WAIT_S);
			}
			if (!aborted) {
				landSay(`merge --abort failed ${INDEX_LOCK_RETRIES} times, MERGE_HEAD still present`);
				throw new Stop(
					1,
					`${label}: a half-done merge could not be aborted (${INDEX_LOCK_RETRIES} tries), MERGE_HEAD still present`,
				);
			}
		}
	}
}

export const landCommonDir = (start: string) =>
	landGit(start, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

export const commonReal = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

// commonGitDir(): the realpath of `tree`'s git common dir (symlinked spellings such as /tmp and /private/tmp compare
// equal), or null when `tree` is not in a git repository. The one resolver for "same repository?" questions.
export function commonGitDir(tree: string): string | null {
	const p = landCommonDir(tree);
	return p.status === 0 ? commonReal(p.stdout.trim()) : null;
}

export type Row = Record<string, unknown>;

// stream_json(): `log <cmd> --json` of the tree, parsed; null when its entry cannot answer.
export const streamJson = (repo: string, command: string, flags: readonly string[] = []) =>
	baseHooks.streamJson(repo, command, flags);

export function subprocessStreamJson(repo: string, command: string, flags: readonly string[] = []): Row[] | null {
	const out = landLogJson(repo, [command, "--json", ...flags]);
	return Array.isArray(out) ? (out as Row[]) : null;
}

// stream_add(): one `log a <kind>` row written as a tool (LOG_WRITER=tool); [ok, first stdout line or the error].
export const streamAdd = (
	repo: string,
	kind: string,
	text: string,
	flags: readonly string[] = [],
	subject: string = STREAM_SUBJECT,
) => baseHooks.streamAdd(repo, kind, text, flags, subject);

export function subprocessStreamAdd(
	repo: string,
	kind: string,
	text: string,
	flags: readonly string[] = [],
	subject: string = STREAM_SUBJECT,
): [boolean, string] {
	const p = landRunLog(repo, ["a", kind, subject, text, ...flags], { env: { ...process.env, LOG_WRITER: "tool" } });
	if (!p) return [false, `no ${logEntry(repo)}`];
	const first = (p.stdout ?? "").trim().split("\n")[0] ?? "";
	return p.status === 0
		? [true, first]
		: [false, `rc ${p.status}: ${((p.stderr || p.stdout) ?? "").trim().slice(0, 200)}`];
}

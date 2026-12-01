import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getConfig } from "../config/loader.ts";

// Every cache this tool keeps lives under one directory per project: <cache root>/projects/<name>-<hash>/.
//
// Isolation: a project is its git common directory, so the worktrees of one repository share a cache and two clones,
// or two repositories with the same name, do not. A directory outside git is its own project. Cached results are keyed
// by test label and content, so without this split two projects holding the same test and sources would pass each
// other's green.
//
// Lifecycle: projectCacheDir() is the one way in, so it also marks the project used and starts the throttled gc. A path
// that reaches a cache cannot miss either.

export interface CachePolicy {
	/** A project, a checkout's closures and ledger rows unused for this long are removed. */
	ttlDays: number;
	/** A green result older than this no longer skips its test. */
	greenTtlDays: number;
	/** Above this total the least recently used projects are removed; the current one never is. */
	maxTotalMb: number;
	/** Automatic gc runs at most this often. */
	gcIntervalHours: number;
}

const DEFAULT_POLICY: CachePolicy = { ttlDays: 30, greenTtlDays: 14, maxTotalMb: 1024, gcIntervalHours: 24 };
const POLICY_KEYS: Record<keyof CachePolicy, string> = {
	ttlDays: "cache.ttl_days",
	greenTtlDays: "cache.green_ttl_days",
	maxTotalMb: "cache.max_total_mb",
	gcIntervalHours: "cache.gc_interval_hours",
};
const DAY_MS = 86_400_000;
// gc deletes only under a root carrying this marker and only directories named like an id, so a mistyped
// TESTPOOL_CACHE_DIR (say, $HOME with a ~/projects in it) cannot cost anyone a directory.
const ROOT_MARKER = ".testpool-cache";
const ID_RX = /^[A-Za-z0-9._-]*-[0-9a-f]{12}$/;
const META_FILE = "meta.json";
const GC_STAMP = "last_gc";

export function cachePolicy(read: (reference: string) => unknown = getConfig): CachePolicy {
	const policy = { ...DEFAULT_POLICY };
	for (const name of Object.keys(POLICY_KEYS) as (keyof CachePolicy)[]) {
		try {
			const value = read(POLICY_KEYS[name]);
			if (typeof value === "number" && Number.isFinite(value) && value > 0) policy[name] = value;
		} catch {
			/* No such file or key: the default stands. */
		}
	}
	return policy;
}

export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
	if (env.TESTPOOL_CACHE_DIR) return resolve(env.TESTPOOL_CACHE_DIR);
	if (env.XDG_CACHE_HOME) return join(resolve(env.XDG_CACHE_HOME), "testpool");
	return join(env.HOME ?? homedir(), ".cache", "testpool");
}

const realOf = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

// The directory that names the project, and the name to show for it.
function projectSource(root: string): { source: string; name: string } {
	const tree = realOf(root);
	const common = spawnSync("git", ["-C", tree, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
		encoding: "utf8",
		env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
	});
	const path = common.status === 0 ? common.stdout.trim() : "";
	if (!path) return { source: tree, name: basename(tree) };
	const source = realOf(path);
	return { source, name: basename(source) === ".git" ? basename(dirname(source)) : basename(tree) };
}

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

const ids = new Map<string, { id: string; source: string }>();
function identity(root: string): { id: string; source: string } {
	const key = realOf(root);
	const known = ids.get(key);
	if (known) return known;
	const { source, name } = projectSource(root);
	const safe = name.replace(/[^A-Za-z0-9._-]/g, "_") || "project";
	const found = { id: `${safe}-${hashOf(source)}`, source };
	ids.set(key, found);
	return found;
}

export const projectId = (root: string): string => identity(root).id;

/** A directory of one checkout inside its project: the closure stamp holds paths, so it cannot be shared between them. */
export const checkoutCacheDir = (root: string, env: NodeJS.ProcessEnv = process.env): string =>
	join(projectCacheDir(root, env), "checkouts", hashOf(realOf(root)));

const entered = new Set<string>();

/** The cache directory of the project holding `root`, created and marked used; the first call also runs a due gc. */
export function projectCacheDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
	const { id, source } = identity(root);
	const top = cacheRoot(env);
	const directory = join(top, "projects", id);
	const once = `${top}\0${id}`;
	if (!entered.has(once)) {
		entered.add(once);
		try {
			touchProject(directory, source, top);
			autoGc(env, id);
		} catch {
			/* A cache that cannot be set up costs a rebuild, never a run. */
		}
	}
	return directory;
}

function touchProject(directory: string, source: string, top: string): void {
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(top, ROOT_MARKER), "testpool cache root; safe to delete with everything beside it\n");
	const now = new Date().toISOString();
	const before = readMeta(directory);
	writeAtomic(join(directory, META_FILE), JSON.stringify({ source, created: before?.created ?? now, last_used: now }));
}

interface Meta {
	source?: string;
	created?: string;
	last_used?: string;
}

function readMeta(directory: string): Meta | null {
	try {
		return JSON.parse(readFileSync(join(directory, META_FILE), "utf8")) as Meta;
	} catch {
		return null;
	}
}

function writeAtomic(path: string, text: string): void {
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, text);
	renameSync(temporary, path);
}

function sizeOf(path: string): number {
	const found = lstatSync(path, { throwIfNoEntry: false });
	if (!found) return 0;
	if (!found.isDirectory()) return found.size;
	let total = 0;
	for (const name of readdirSync(path)) total += sizeOf(join(path, name));
	return total;
}

const parseMs = (text: unknown): number | null => {
	const ms = typeof text === "string" ? Date.parse(text) : Number.NaN;
	return Number.isNaN(ms) ? null : ms;
};

/** Whether a green ledger row may still skip its test; a row whose age cannot be read may not. */
export function greenStillValid(ts: unknown, policy: CachePolicy = cachePolicy(), now = Date.now()): boolean {
	const ms = parseMs(ts);
	return ms !== null && now - ms <= policy.greenTtlDays * DAY_MS;
}

export interface ProjectEntry {
	id: string;
	directory: string;
	source: string | null;
	lastUsed: number;
	bytes: number;
}

export function listProjects(env: NodeJS.ProcessEnv = process.env): ProjectEntry[] {
	const base = join(cacheRoot(env), "projects");
	let names: string[];
	try {
		names = readdirSync(base);
	} catch {
		return [];
	}
	const out: ProjectEntry[] = [];
	for (const id of names) {
		const directory = join(base, id);
		const found = lstatSync(directory, { throwIfNoEntry: false });
		if (!ID_RX.test(id) || !found?.isDirectory()) continue;
		const meta = readMeta(directory);
		out.push({
			id,
			directory,
			source: meta?.source ?? null,
			lastUsed: parseMs(meta?.last_used) ?? found.mtimeMs,
			bytes: sizeOf(directory),
		});
	}
	return out;
}

export interface GcReport {
	removed: { id: string; why: string; bytes: number }[];
	trimmedRows: number;
	removedCheckouts: number;
	keptBytes: number;
	refused?: string;
}

// Rows too old to matter go; a line that does not parse goes too, since it can vouch for nothing. Written beside and
// renamed, so a reader sees a whole file; a row appended during the rewrite can be lost, which costs one rerun.
function trimLedger(file: string, cutoff: number, dryRun: boolean): number {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return 0;
	}
	const lines = text.split("\n").filter(Boolean);
	const kept = lines.filter((line) => {
		try {
			const ms = parseMs((JSON.parse(line) as { ts?: unknown }).ts);
			return ms !== null && ms >= cutoff;
		} catch {
			return false;
		}
	});
	const dropped = lines.length - kept.length;
	if (dropped && !dryRun) writeAtomic(file, kept.length ? `${kept.join("\n")}\n` : "");
	return dropped;
}

function trimCheckouts(directory: string, cutoff: number, dryRun: boolean): number {
	const base = join(directory, "checkouts");
	let names: string[];
	try {
		names = readdirSync(base);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		const path = join(base, name);
		const found = lstatSync(path, { throwIfNoEntry: false });
		if (!found?.isDirectory() || found.mtimeMs >= cutoff) continue;
		removed++;
		if (!dryRun) rmSync(path, { recursive: true, force: true });
	}
	return removed;
}

/**
 * Removes projects whose source is gone or that went unused past the ttl, then trims the rest, then evicts the least
 * recently used until the total fits. `keep` is never removed as a whole. A root without the marker is refused.
 */
export function gcCaches(
	options: { env?: NodeJS.ProcessEnv; policy?: CachePolicy; now?: number; keep?: string; dryRun?: boolean } = {},
): GcReport {
	const env = options.env ?? process.env;
	const top = cacheRoot(env);
	const report: GcReport = { removed: [], trimmedRows: 0, removedCheckouts: 0, keptBytes: 0 };
	if (!lstatSync(join(top, ROOT_MARKER), { throwIfNoEntry: false })) {
		report.refused = `${top} has no ${ROOT_MARKER}; not a testpool cache root, nothing removed`;
		return report;
	}
	const policy = options.policy ?? cachePolicy();
	const now = options.now ?? Date.now();
	const cutoff = now - policy.ttlDays * DAY_MS;
	const drop = (entry: ProjectEntry, why: string) => {
		report.removed.push({ id: entry.id, why, bytes: entry.bytes });
		if (!options.dryRun) rmSync(entry.directory, { recursive: true, force: true });
	};
	const alive: ProjectEntry[] = [];
	for (const entry of listProjects(env)) {
		if (entry.id !== options.keep) {
			if (entry.source !== null && !lstatSync(entry.source, { throwIfNoEntry: false })) {
				drop(entry, "source gone");
				continue;
			}
			if (entry.lastUsed < cutoff) {
				drop(entry, `unused for over ${policy.ttlDays} days`);
				continue;
			}
		}
		report.trimmedRows += trimLedger(
			join(entry.directory, "ledger", "checks.jsonl"),
			cutoff,
			options.dryRun ?? false,
		);
		report.removedCheckouts += trimCheckouts(entry.directory, cutoff, options.dryRun ?? false);
		alive.push({ ...entry, bytes: options.dryRun ? entry.bytes : sizeOf(entry.directory) });
	}
	let total = alive.reduce((sum, entry) => sum + entry.bytes, 0);
	const limit = policy.maxTotalMb * 1024 * 1024;
	const kept: ProjectEntry[] = [];
	for (const entry of [...alive].sort((a, b) => a.lastUsed - b.lastUsed)) {
		if (total > limit && entry.id !== options.keep) {
			drop(entry, `over the ${policy.maxTotalMb} MB limit, least recently used`);
			total -= entry.bytes;
		} else kept.push(entry);
	}
	report.keptBytes = kept.reduce((sum, entry) => sum + entry.bytes, 0);
	return report;
}

function autoGc(env: NodeJS.ProcessEnv, keep: string): void {
	const stamp = join(cacheRoot(env), GC_STAMP);
	const policy = cachePolicy();
	const last = statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0;
	if (Date.now() - last < policy.gcIntervalHours * 3_600_000) return;
	// Stamped first: a gc that throws waits for the next interval rather than running on every suite.
	writeFileSync(stamp, "");
	const report = gcCaches({ env, policy, keep });
	// Said aloud, and so in the run log: a skip that stops happening should have an explanation somewhere.
	if (report.removed.length || report.trimmedRows || report.removedCheckouts)
		process.stderr.write(
			`cache: gc removed ${report.removed.length} project(s) (${report.removed.map((r) => `${r.id}: ${r.why}`).join("; ") || "none"}), ${report.removedCheckouts} checkout(s), ${report.trimmedRows} ledger row(s)\n`,
		);
}

/** Removes one project's cache, or every project's. Returns what went. */
export function clearCaches(target: { root?: string; all?: boolean }, env: NodeJS.ProcessEnv = process.env): string[] {
	const want = target.root ? projectId(target.root) : null;
	const gone: string[] = [];
	for (const entry of listProjects(env)) {
		if (!target.all && entry.id !== want) continue;
		rmSync(entry.directory, { recursive: true, force: true });
		gone.push(entry.id);
	}
	return gone;
}

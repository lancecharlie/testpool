import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { runProcess } from "../core/process.ts";
import { parseJsonText } from "../core/python_text.ts";
import { type Functions, functionsPart, type PyBlockCache } from "./py_blocks.ts";

export interface KeyOptions {
	env?: NodeJS.ProcessEnv;
	say?: (line: string) => void;
	/** A table from keyTable(); without one, stepKey reuses this process's table for the root. */
	table?: KeyTable | null;
	/** Python files keyed by the functions that ran in them (py_blocks.ts) instead of their bytes, when blocks has
	 * their fingerprint. */
	functions?: Functions;
	blocks?: PyBlockCache;
}

/**
 * One git read per run: index blob shas of clean regular files and HEAD's tree shas.
 * A file that was dirty when the table was read, or whose stat moved since, is hashed from disk instead.
 */
export interface KeyTable {
	blobs: Map<string, string>;
	dirty: Set<string>;
	trees: Map<string, string> | null;
	treeError: string | null;
	builtAtMs: number;
	seen: Map<string, string>;
	/** The caller writes nothing while it holds the table, so a file checked once is not stat'ed again. */
	frozen: boolean;
	/** Frozen tables only: files the index could not vouch for, hashed from disk once. */
	read: Map<string, string | null>;
	indexPath: string;
	indexStamp: string;
	/** core.trustctime=false or core.checkStat=minimal: git's clean bill misses edits a stat would show, so disk wins */
	statUntrusted?: boolean;
}

export async function blobSha(path: string): Promise<string> {
	return blobShaOf(await readFile(path));
}

// The git blob sha of these bytes.
function blobShaOf(bytes: Buffer): string {
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function cacheStampOf(path: string): string | null {
	const s = statSync(path, { bigint: true, throwIfNoEntry: false });
	return s ? `${s.mtimeNs}:${s.ctimeNs}:${s.size}:${s.ino}` : null;
}

function nulFields(text: string): string[] {
	return text.split("\0").filter(Boolean);
}

interface TableCache {
	version: number;
	indexPath: string;
	head: string;
	indexStamp: string;
	blobs: [string, string][];
	trees: [string, string][];
}

const TABLE_CACHE_VERSION = 1;
export const TABLE_CACHE_FILE = "key_table.json";

// Unreadable, truncated or foreign: a miss, so the table is rebuilt and the file rewritten.
async function readTableCache(path: string, want: Omit<TableCache, "blobs" | "trees">): Promise<TableCache | null> {
	try {
		const c = parseJsonText(await readFile(path, "utf8")) as unknown as TableCache;
		const ok =
			c.version === want.version &&
			c.indexPath === want.indexPath &&
			c.head === want.head &&
			c.indexStamp === want.indexStamp &&
			Array.isArray(c.blobs) &&
			Array.isArray(c.trees);
		return ok ? c : null;
	} catch {
		return null; // unreadable or truncated: rebuild
	}
}

async function writeTableCache(path: string, c: TableCache): Promise<void> {
	try {
		await mkdir(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		await writeFile(tmp, JSON.stringify(c));
		await rename(tmp, path);
	} catch {
		/* An unwritable cache only costs the next process a rebuild. */
	}
}

/**
 * With `cacheDir`, the index and HEAD parts persist across processes in `<cacheDir>/key_table.json`, keyed by the
 * index path, HEAD's sha and the index file's stat stamp; a hit runs `git diff-files` for the dirty set and no
 * ls-files/ls-tree. The dirty set is never cached: it is what an unstaged edit moves.
 */
export async function keyTable(
	root: string,
	options: KeyOptions & { frozen?: boolean; cacheDir?: string } = {},
): Promise<KeyTable | null> {
	const git = (...args: string[]) => runProcess(["git", "-C", root, ...args], { env: options.env });
	const builtAtMs = Date.now();
	const [both, dirty, trustCtime, checkStat] = await Promise.all([
		git("rev-parse", "--absolute-git-dir", "HEAD"),
		git("diff-files", "--name-only", "-z"),
		git("config", "--type=bool", "--get", "core.trustctime"),
		git("config", "--get", "core.checkStat"),
	]);
	const statUntrusted = trustCtime.stdout.trim() === "false" || checkStat.stdout.trim() === "minimal";
	if (dirty.exitCode !== 0) return null;
	// an unborn HEAD fails the pair: the git dir alone, and nothing is cached
	const dir = both.exitCode === 0 ? both : await git("rev-parse", "--absolute-git-dir");
	if (dir.exitCode !== 0) return null;
	const [gitDir = "", head = ""] = both.exitCode === 0 ? dir.stdout.trim().split("\n") : [dir.stdout.trim()];
	const indexPath = resolve(gitDir, "index");
	const stamp = cacheStampOf(indexPath) ?? "";
	const cachePath = options.cacheDir && head && stamp ? join(options.cacheDir, TABLE_CACHE_FILE) : null;
	const want = { version: TABLE_CACHE_VERSION, indexPath, head, indexStamp: stamp };
	const table = (
		blobs: Map<string, string>,
		trees: Map<string, string> | null,
		treeError: string | null,
		indexStamp: string,
	): KeyTable => ({
		blobs,
		dirty: new Set(nulFields(dirty.stdout)),
		trees,
		treeError,
		builtAtMs,
		seen: new Map(),
		frozen: options.frozen ?? false,
		read: new Map(),
		indexPath,
		indexStamp,
		statUntrusted,
	});
	const hit = cachePath ? await readTableCache(cachePath, want) : null;
	if (hit) return table(new Map(hit.blobs), new Map(hit.trees), null, stamp);
	const [listed, tree] = await Promise.all([
		git("ls-files", "-v", "-s", "-z"),
		git("ls-tree", "-r", "-t", "-z", "HEAD"),
	]);
	if (listed.exitCode !== 0) return null;
	const blobs = new Map<string, string>();
	for (const entry of nulFields(listed.stdout)) {
		const match = /^(\S) (\d+) ([0-9a-f]{40}) (\d)\t(.*)$/s.exec(entry);
		// The index sha equals the old from-disk hash only when git stores the bytes as they are on disk:
		// no CRLF conversion in the work tree (.gitattributes `* text=auto eol=lf`) and no
		// assume-unchanged (lowercase tag) or skip-worktree (S) entry, whose disk bytes git does not vouch for.
		// Symlinks (120000) and submodules (160000) keep the stat-and-read path, which follows links.
		if (!match || match[1] !== "H" || match[4] !== "0") continue;
		if (match[2] === "100644" || match[2] === "100755") blobs.set(match[5] as string, match[3] as string);
	}
	let trees: Map<string, string> | null = null;
	let treeError: string | null = null;
	if (tree.exitCode === 0) {
		trees = new Map();
		for (const entry of nulFields(tree.stdout)) {
			const match = /^\d+ tree ([0-9a-f]{40})\t(.*)$/s.exec(entry);
			if (match) trees.set(match[2] as string, match[1] as string);
		}
	} else treeError = `git ls-tree HEAD failed (rc ${tree.exitCode}): ${tree.stderr.trim().slice(0, 200)}`;
	const after = cacheStampOf(indexPath) ?? "";
	// an index rewritten while it was read may match neither stamp: this process keeps it, the file does not
	if (cachePath && trees && after === stamp)
		await writeTableCache(cachePath, { ...want, blobs: [...blobs], trees: [...trees] });
	return table(blobs, trees, treeError, after);
}

const tables = new Map<string, Promise<KeyTable | null>>();

async function tableFor(root: string, options: KeyOptions): Promise<KeyTable | null> {
	if (options.table !== undefined) return options.table;
	if (options.env) return keyTable(root, options);
	const cached = tables.get(root);
	const table = cached ? await cached : null;
	// add, commit and checkout rewrite the index, and only they move the index shas or HEAD's trees
	if (cached && (table === null || cacheStampOf(table.indexPath) === table.indexStamp)) return table;
	const fresh = keyTable(root, options);
	tables.set(root, fresh);
	return fresh;
}

// The index sha when the table still vouches for the file; null when it is gone; undefined when it must be read from disk.
// Synchronous so that the common case costs no await per file.
function indexedSha(root: string, file: string, table: KeyTable | null): string | null | undefined {
	const indexed = table && !table.statUntrusted && !table.dirty.has(file) ? table.blobs.get(file) : undefined;
	if (table && indexed) {
		if (table.frozen && table.seen.has(file)) return indexed;
		const s = statSync(resolve(root, file), { bigint: true, throwIfNoEntry: false });
		if (!s) return null;
		const stamp = `${s.mtimeNs}:${s.ctimeNs}:${s.size}:${s.ino}`;
		const first = table.seen.get(file);
		if (first === undefined) {
			// Changed within a second of the index being written: git compares whole-second times, so a same-size edit
			// there, with an mtime kept from before (cp -p, rsync -t, tar), leaves the entry looking clean to
			// `git diff-files`. Such a file is read from disk.
			const indexMtimeNs = BigInt(table.indexStamp.split(":")[0] || "0");
			if (s.ctimeNs >= indexMtimeNs - 1_000_000_000n) return undefined;
			// touched after the table was read: the index sha may predate the edit
			if (Number((s.mtimeNs > s.ctimeNs ? s.mtimeNs : s.ctimeNs) / 1_000_000n) < table.builtAtMs) {
				table.seen.set(file, stamp);
				return indexed;
			}
		} else if (first === stamp) return indexed;
	}
	return undefined;
}

// A stat that says "not there" for any path that cannot be there: absent, or below a file (a/b where a is a file)
function statOrNull(fn: typeof statSync | typeof lstatSync, path: string): import("node:fs").Stats | undefined {
	try {
		return fn(path, { throwIfNoEntry: false });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
		throw error;
	}
}

// The blob sha stepKey would use for each file: the index's when it still vouches for the file, else the disk's.
export async function fileShas(
	root: string,
	files: readonly string[],
	options: KeyOptions = {},
): Promise<Map<string, string>> {
	const table = await tableFor(root, options);
	const out = new Map<string, string>();
	for (const file of files) {
		let sha = indexedSha(root, file, table);
		if (sha === undefined) sha = await diskSha(resolve(root, file));
		if (sha) out.set(file, sha);
	}
	return out;
}

async function diskSha(path: string): Promise<string | null> {
	let isFile = false;
	try {
		isFile = (await stat(path)).isFile();
	} catch {
		/* Missing files add no blob. */
	}
	return isFile ? blobSha(path) : null;
}

export async function treeSha(root: string, directory: string, options: KeyOptions = {}): Promise<string | null> {
	const path = directory.replace(/\/+$/, "");
	const listed = await runProcess(["git", "-C", root, "ls-tree", "HEAD", "--", path], { env: options.env });
	if (listed.exitCode !== 0)
		throw new Error(
			`git ls-tree HEAD -- ${directory} failed (rc ${listed.exitCode}): ${listed.stderr.trim().slice(0, 200)}`,
		);
	if (!listed.stdout.trim()) return null;
	const result = await runProcess(["git", "-C", root, "rev-parse", `HEAD:${path}`], { env: options.env });
	if (result.exitCode !== 0)
		throw new Error(
			`git rev-parse HEAD:${directory} failed (rc ${result.exitCode}): ${result.stderr.trim().slice(0, 200)}`,
		);
	return result.stdout.trim();
}

// t82: tables keyed by the rows a step reads, not the whole file. A row belongs to a step when its first column is
// one of the step's key files; comment lines (the header) belong to every step. A step reads the whole table when a
// code key file names the table or cannot be read: then the blob keys it. Data files that name it (tables.json,
// pools.json) read nothing; the code they steer is what reads. New code that names the table counts as a reader until
// it is listed here with a reason (t82d review F1: a hand-listed reader set missed five files that read the table).
export const ROW_KEYED_TABLES: readonly string[] = ["adhoc_jobs/config/tests.tsv"];

// src/ files that name the table and do not read its rows. A file exporting the path is not here: its importers read.
export const TABLE_NAME_ONLY: Readonly<Record<string, string>> = {
	"src/testpool/cache.ts": "computes keys; a step's result depends on it through its own rows only",
	"src/dispatch/entry.ts": "compares a changed path with the table's path, opens nothing",
	"src/testpool/python_scan.ts": "names the table in a comment",
	"src/core/rule_source.ts": "names the table in a comment",
};

const tableName = (table: string) => table.slice(table.lastIndexOf("/") + 1);
const isCode = (file: string) => /\.(ts|mts|js|mjs|cjs|py|sh)$/.test(file);

// The rows of `text` a step with these key files reads, or null when it reads the whole table.
// `readText` gives a key file's text (null: unreadable). Pure, so a replay over git trees keys the same way.
export function tableRows(
	table: string,
	text: string,
	files: readonly string[],
	readText: (file: string) => string | null,
): string | null {
	const name = tableName(table);
	for (const f of files) {
		if (f === table || f.endsWith("/") || f in TABLE_NAME_ONLY || !isCode(f)) continue;
		const t = readText(f);
		if (t === null || t.includes(name)) return null;
	}
	const own = new Set(files);
	const kept = text.split("\n").filter((line) => line.startsWith("#") || own.has(line.split("\t")[0] as string));
	return kept.join("\n");
}

function keyFileTextOrNull(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "EISDIR") return null; // unreadable: tableRows keys the whole table
		throw error;
	}
}

export async function stepKey(
	root: string,
	files: readonly string[],
	options: KeyOptions = {},
): Promise<string | null> {
	const table = await tableFor(root, options);
	const parts: string[] = [];
	for (const file of files) {
		if (file.endsWith("/")) {
			const error = table ? table.treeError : `git ls-tree HEAD -- ${file} failed: not a git work tree`;
			if (error) {
				(options.say ?? console.log)(`suite: no cache key (${error}); the step runs`);
				return null;
			}
			const sha = table?.trees?.get(file.replace(/\/+$/, ""));
			if (sha) parts.push(`${file}:tree:${sha}`);
		} else {
			// where a symlink points is seen by readlink and lstat, whatever the target holds
			const link = statOrNull(lstatSync, resolve(root, file));
			if (link?.isSymbolicLink()) parts.push(`${file}:link:${readlinkSync(resolve(root, file))}`);
			const indexed = indexedSha(root, file, table);
			let sha = indexed;
			if (sha === undefined) {
				sha = table?.frozen ? table.read.get(file) : undefined;
				if (sha === undefined) sha = await diskSha(resolve(root, file));
				if (table?.frozen) table.read.set(file, sha);
			}
			if (!sha) {
				// an absent path adds nothing; one that is a directory says so, so that a path appearing as a directory
				// (a new package, an overrides/ folder a test checks for) changes the key
				if (statOrNull(statSync, resolve(root, file))?.isDirectory()) parts.push(`${file}:dir`);
				continue;
			}
			const ran = file.endsWith(".py") ? options.functions?.[file] : undefined;
			const blocks = ran ? options.blocks?.get(sha) : undefined;
			if (ran && blocks) {
				parts.push(`${file}:py:${functionsPart(blocks, ran)}`);
				if ((statOrNull(statSync, resolve(root, file))?.mode ?? 0) & 0o111) parts.push(`${file}:x`);
				continue;
			}
			const text = ROW_KEYED_TABLES.includes(file) ? keyFileTextOrNull(resolve(root, file)) : null;
			// the rows are only trusted from the blob the table vouched for; disk moved past it: the sha keys the step
			const rows =
				text === null || blobShaOf(Buffer.from(text, "utf8")) !== sha
					? null
					: tableRows(file, text, files, (f) => keyFileTextOrNull(resolve(root, f)));
			parts.push(rows === null ? `${file}:${sha}` : `${file}:rows:${createHash("sha1").update(rows).digest("hex")}`);
			// what a test can see besides the bytes: the executable bit
			if ((statOrNull(statSync, resolve(root, file))?.mode ?? 0) & 0o111) parts.push(`${file}:x`);
		}
	}
	return parts.length ? createHash("sha1").update(parts.join("\n")).digest("hex") : null;
}

// stepKey's formula over a tree listing (path -> blob or tree sha, as `git ls-tree -r -t` prints), so a key can be
// recomputed on a tree that is not checked out. Same parts and hash as stepKey; a path absent from the listing is skipped.
export function keyFromList(files: readonly string[], listing: ReadonlyMap<string, string>): string | null {
	const parts: string[] = [];
	for (const file of files) {
		const tree = file.endsWith("/");
		const sha = listing.get(tree ? file.replace(/\/+$/, "") : file);
		if (sha) parts.push(tree ? `${file}:tree:${sha}` : `${file}:${sha}`);
	}
	return parts.length ? createHash("sha1").update(parts.join("\n")).digest("hex") : null;
}

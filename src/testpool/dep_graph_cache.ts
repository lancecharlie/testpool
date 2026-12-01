import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isFileSync } from "../core/fs.ts";
import { runProcess } from "../core/process.ts";
import { checkoutCacheDir, projectCacheDir } from "../core/project_cache.ts";
import { parseJsonText } from "../core/python_text.ts";
import { blobSha } from "./cache.ts";
import { CODE, DEP_GRAPH_CONFIG_DIRECTORIES, METADATA_FILES, NativeGraph } from "./dep_graph.ts";

// Everything the graph reads besides its existence probes: the compiler's sources and config, the lockfile
// (pins the compiler and type packages), the code index (R neighbours) and the shared config directories.
const KEY_INPUTS = ["src", "test", ...METADATA_FILES, ...DEP_GRAPH_CONFIG_DIRECTORIES];
const CLOSURE_CACHE_VERSION = 3;
// Shared closure files kept per project, most recent first; older ones are pruned on every write.
const SHARED_KEEP = 16;

// Paths porcelain v2 reports as differing from HEAD; a rename (type 2) is followed by its original path.
function statusPaths(output: string): string[] {
	const tokens = output.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		const fields = ({ "1": 8, "2": 9, u: 10, "?": 1 } as Record<string, number>)[token[0] ?? ""];
		if (fields === undefined || token[1] !== " ") continue;
		paths.push(token.split(" ").slice(fields).join(" "));
		if (token[0] === "2") paths.push(tokens[++i] ?? "");
	}
	return [...new Set(paths)].sort();
}

// Tree of the key inputs as the working tree has them: HEAD's entries plus the blob of every dirty or
// untracked path. Null outside a git checkout, so the caller rebuilds and stores nothing.
export async function closureKey(root: string): Promise<string | null> {
	const [tree, status] = await Promise.all([
		runProcess(["git", "-C", root, "ls-tree", "HEAD", "--", ...KEY_INPUTS]),
		runProcess([
			"git",
			"-C",
			root,
			"--no-optional-locks",
			"status",
			"--porcelain=v2",
			"-z",
			"--untracked-files=all",
			"--",
			...KEY_INPUTS,
		]),
	]);
	if (tree.exitCode !== 0 || status.exitCode !== 0) return null;
	const dirty = await Promise.all(
		statusPaths(status.stdout).map(async (path) => {
			try {
				return `${path}:${await blobSha(join(root, path))}`;
			} catch {
				return `${path}:-`;
			}
		}),
	);
	return createHash("sha1")
		.update(`closures v${CLOSURE_CACHE_VERSION}\n${tree.stdout}\n${dirty.join("\n")}`)
		.digest("hex");
}

// What the closures depend on outside the keyed tree. A probe inside a key input is already covered by the key
// (tracked and untracked alike; a gitignored file under src/ or test/ is the one blind spot). Outside it, every
// probed file that existed must still be a file and every probed path that did not exist must still not be one.
// Both lists are root-relative, so a closure file stored by one checkout holds for any checkout of the same key.
interface Witnesses {
	present: string[];
	missing: string[];
}

function keyed(path: string): boolean {
	return KEY_INPUTS.some((input) => path === input || path.startsWith(`${input}/`));
}

function witnesses(probes: readonly [string, boolean][]): Witnesses {
	const outside = probes.filter(([path]) => !keyed(path));
	return {
		present: outside.filter(([, found]) => found).map(([path]) => path),
		missing: outside.filter(([, found]) => !found).map(([path]) => path),
	};
}

function witnessesHold(root: string, held: Witnesses): boolean {
	return (
		Array.isArray(held?.present) &&
		Array.isArray(held.missing) &&
		held.present.every((path) => isFileSync(join(root, path))) &&
		held.missing.every((path) => !isFileSync(join(root, path)))
	);
}

// Closures as indexes into one sorted file table: 242 closures of ~154 paths share ~900 distinct files.
interface ClosureCache {
	version: number;
	witnesses: Witnesses;
	files: string[];
	closures: Record<string, number[] | null>;
}

function readClosures(root: string, path: string, tests: readonly string[]): Map<string, string[] | null> | null {
	let cache: ClosureCache;
	try {
		cache = parseJsonText(readFileSync(path, "utf8")) as ClosureCache;
	} catch {
		return null;
	}
	if (cache?.version !== CLOSURE_CACHE_VERSION || !witnessesHold(root, cache.witnesses)) return null;
	const closures = new Map<string, string[] | null>();
	for (const test of tests) {
		if (!Object.hasOwn(cache.closures, test)) return null;
		const indexes = cache.closures[test];
		const files = indexes ? indexes.map((index) => cache.files[index] ?? "") : null;
		// The key covers the content of src/, test/ and the metadata only. A code file elsewhere (lib/, app/, a
		// workspace package) can gain an import without changing the key, so a closure reaching one is rebuilt.
		if (!keyed(test) || files?.some((file) => CODE.test(file) && !keyed(file))) return null;
		closures.set(test, files);
	}
	return closures;
}

// Rename is atomic within a directory: a concurrent reader sees a whole old file, a whole new one, or none.
function writeAtomically(path: string, text: string): void {
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(temporary, text);
		renameSync(temporary, path);
	} catch {
		/* An unwritable cache costs the next run a rebuild, never a wrong closure. */
		rmSync(temporary, { force: true });
	}
}

// Keeps the `keep` newest closure files (by mtime) besides `current`.
function pruneClosures(directory: string, current: string, keep = 0): void {
	try {
		const others = readdirSync(directory)
			.filter((name) => /^[0-9a-f]{40}\.json$/.test(name) && name !== current)
			.map((name) => [name, statSync(join(directory, name), { throwIfNoEntry: false })?.mtimeMs ?? 0] as const)
			.sort(([, a], [, b]) => b - a);
		for (const [name] of others.slice(keep)) rmSync(join(directory, name), { force: true });
	} catch {
		/* Pruning is housekeeping; a leftover entry is only disk. */
	}
}

// Closures every checkout of the project reads, each hit re-checked against the reading checkout's own probes.
const sharedDirectory = (root: string): string => join(projectCacheDir(root), "dep_graph");

function encode(closures: ReadonlyMap<string, string[] | null>): Pick<ClosureCache, "files" | "closures"> {
	const files = [...new Set([...closures.values()].flatMap((closure) => closure ?? []))].sort();
	const index = new Map(files.map((file, position) => [file, position]));
	const encoded: Record<string, number[] | null> = {};
	for (const [test, closure] of closures) encoded[test] = closure?.map((file) => index.get(file) ?? -1) ?? null;
	return { files, closures: encoded };
}

// Size, mtime and inode of every file and directory under the key inputs, so an untouched tree reuses the key
// without spawning git. Null while anything changed in the last two seconds: an edit inside the same clock
// tick would keep the stamp, so recent trees always go through git (git's own racy-index rule).
const RACY_MS = 2000;

// One string per input, no per-entry array or sort: this walk is most of a warm run (t13e).
export function treeStamp(root: string, now = Date.now()): string | null {
	const hash = createHash("sha1");
	for (const input of KEY_INPUTS) {
		const top = statSync(join(root, input), { throwIfNoEntry: false });
		if (top && top.mtimeMs > now - RACY_MS) return null;
		hash.update(top ? `${input} ${top.size} ${top.mtimeMs} ${top.ino}\n` : `${input} -\n`);
		if (!top?.isDirectory()) continue;
		let text = "";
		for (const entry of readdirSync(join(root, input), { recursive: true, withFileTypes: true })) {
			const path = join(entry.parentPath, entry.name);
			const found = statSync(path, { throwIfNoEntry: false });
			if (found && found.mtimeMs > now - RACY_MS) return null;
			text += found ? `${path} ${found.size} ${found.mtimeMs} ${found.ino}\n` : `${path} -\n`;
		}
		hash.update(text);
	}
	return hash.digest("hex");
}

// A glob whose literal leading components name a key input matches only paths the stamp walks, so an unchanged
// stamp means an unchanged match list. Anything else (absolute, "..", a wildcard first component) is globbed.
function stampCovers(pattern: string): boolean {
	const components = pattern.split("/");
	if (isAbsolute(pattern) || components.some((part) => part === ".." || part === ".")) return false;
	const wild = components.findIndex((part) => /[*?[]/.test(part));
	const literal = wild < 0 ? components : components.slice(0, wild);
	return literal.length > 0 && keyed(literal.join("/"));
}

interface StampRecord {
	stamp?: unknown;
	key?: unknown;
	globs?: Record<string, unknown>;
}

function stampFile(root: string): string {
	return join(checkoutCacheDir(root), "dep_graph", "stamp.json");
}

function readDepGraphStamp(root: string): StampRecord | null {
	try {
		return parseJsonText(readFileSync(stampFile(root), "utf8")) as StampRecord;
	} catch {
		return null; /* No stamp yet: the key comes from git. */
	}
}

// Test files and their closureFiles for a native suite. While the key inputs' stamp is unchanged, the match list of
// covered patterns comes from stamp.json and the closures from the keyed cache file: no glob, no git.
export async function testsAndClosures(
	root: string,
	patterns: readonly string[],
	discover: (root: string, patterns: readonly string[]) => Promise<string[]>,
): Promise<{ tests: string[]; closures: Map<string, string[] | null> }> {
	const stamp = treeStamp(root);
	const known = readDepGraphStamp(root);
	const stamped = stamp !== null && known?.stamp === stamp;
	const covered = patterns.every(stampCovers);
	const glob = JSON.stringify(patterns);
	const stored = stamped && covered ? known?.globs?.[glob] : undefined;
	const reused = Array.isArray(stored) && stored.every((test) => typeof test === "string");
	const tests = reused ? (stored as string[]) : await discover(root, patterns);
	// The stamp was taken before the glob, so a test added in between leaves a stamp the next run does not match.
	const globs = covered && !reused ? { ...(stamped ? known?.globs : {}), [glob]: tests } : undefined;
	return { tests, closures: await closuresAt(root, tests, stamp, known, globs) };
}

// closureFiles for each test: read from the checkout's cache while the key inputs' tree is unchanged, else rebuilt and stored.
export async function closuresByTree(root: string, tests: readonly string[]): Promise<Map<string, string[] | null>> {
	return closuresAt(root, tests, treeStamp(root), readDepGraphStamp(root), undefined);
}

// globs, when given, is a new match table for stamp.json; otherwise the stored one is kept.
async function closuresAt(
	root: string,
	tests: readonly string[],
	stamp: string | null,
	known: StampRecord | null,
	globs: Record<string, unknown> | undefined,
): Promise<Map<string, string[] | null>> {
	const directory = dirname(stampFile(root));
	const stamped = stamp !== null && known?.stamp === stamp && typeof known.key === "string";
	const sha = stamped ? String(known?.key) : await closureKey(root);
	if (!sha) {
		const graph = new NativeGraph(root);
		try {
			return new Map(tests.map((test) => [test, graph.closureFiles(test)]));
		} finally {
			graph.close();
		}
	}
	const name = `${sha}.json`;
	const path = join(directory, name);
	let closures = readClosures(root, path, tests);
	if (!closures) {
		const shared = sharedDirectory(root);
		const sharedPath = shared !== directory ? join(shared, name) : null;
		closures = sharedPath ? readClosures(root, sharedPath, tests) : null;
		let text: string;
		if (closures) text = readFileSync(sharedPath as string, "utf8");
		else {
			const graph = new NativeGraph(root);
			try {
				closures = new Map(tests.map((test) => [test, graph.closureFiles(test)]));
				text = JSON.stringify({
					version: CLOSURE_CACHE_VERSION,
					witnesses: witnesses(graph.probed()),
					...encode(closures),
				});
			} finally {
				graph.close();
			}
			if (sharedPath) {
				writeAtomically(sharedPath, text);
				pruneClosures(shared, name, SHARED_KEEP);
			}
		}
		writeAtomically(path, text);
		pruneClosures(directory, name);
	}
	// The stamp was taken before the key, so a file edited in between leaves a stale stamp that next run misses.
	if (stamp !== null && (!stamped || globs))
		writeAtomically(
			stampFile(root),
			JSON.stringify({ stamp, key: sha, globs: globs ?? (stamped ? known?.globs : undefined) }),
		);
	return closures;
}

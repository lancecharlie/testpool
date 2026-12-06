import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkoutCacheDir, projectCacheDir } from "../src/core/project_cache.ts";
import { closuresByTree, testsAndClosures, treeStamp } from "../src/testpool/dep_graph_cache.ts";
import { allTestFiles } from "../src/testpool/profile.ts";
import { sh } from "./support/git.ts";

process.env.TESTPOOL_CACHE_DIR = mkdtempSync(join(tmpdir(), "testpool-cache-"));

// Closures persisted in .claude/data/dep_graph by the tree sha of the graph's inputs (ticket t13c): an edit to
// any keyed input or to a probed path outside it must reach the next run, and concurrent writers leave whole files.
const cacheOf = (root: string) => join(checkoutCacheDir(root), "dep_graph");
const MODULE = new URL("../src/testpool/dep_graph_cache.ts", import.meta.url).pathname;

function put(root: string, path: string, text: string): void {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
}

function project(git = true): string {
	const root = mkdtempSync(join(tmpdir(), "context-closure-cache-"));
	put(
		root,
		"tsconfig.json",
		JSON.stringify({ compilerOptions: { module: "NodeNext", noEmit: true }, include: ["**/*.ts"] }),
	);
	put(root, "src/a.ts", "export const a = 1;\n");
	put(root, "src/b.ts", "export const b = 2;\n");
	put(root, "test/x.test.ts", "import '../src/a.ts';\n");
	if (git) {
		sh(root, "init", "-q");
		sh(root, "add", "-A");
		sh(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture");
	}
	return root;
}

function entries(root: string): string[] {
	return existsSync(cacheOf(root)) ? readdirSync(cacheOf(root)).sort() : [];
}

// Push every mtime under the root back so treeStamp is willing to stamp it.
function age(root: string, seconds = 60): void {
	const past = new Date(Date.now() - seconds * 1000);
	for (const entry of ["", ...readdirSync(root, { recursive: true }).map(String)])
		if (!entry.startsWith(".git") && !entry.startsWith(".claude")) utimesSync(join(root, entry), past, past);
}

async function closureOf(root: string): Promise<string[] | null | undefined> {
	return (await closuresByTree(root, ["test/x.test.ts"])).get("test/x.test.ts");
}

test("a second run on an unchanged tree reads the stored closure", async () => {
	const root = project();
	try {
		const first = await closureOf(root);
		assert.deepEqual(first, ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
		const stored = entries(root).filter((name) => /^[0-9a-f]{40}\.json$/.test(name));
		assert.equal(stored.length, 1);
		assert.deepEqual(await closureOf(root), first);
		assert.deepEqual(
			entries(root).filter((name) => name.endsWith(".tmp")),
			[],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a new import in an uncommitted test file changes that test's closure", async () => {
	const root = project();
	try {
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
		put(root, "test/x.test.ts", "import '../src/a.ts';\nimport '../src/b.ts';\n");
		assert.deepEqual(await closureOf(root), ["src/a.ts", "src/b.ts", "test/x.test.ts", "tsconfig.json"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the stamp skips git on an aged tree and a later edit still reaches the closure", async () => {
	const root = project();
	try {
		age(root);
		assert.notEqual(treeStamp(root), null);
		await closureOf(root);
		assert.ok(entries(root).includes("stamp.json"));
		put(root, "test/x.test.ts", "import '../src/b.ts';\n");
		assert.equal(treeStamp(root), null, "a file changed within the racy window is never stamped");
		assert.deepEqual(await closureOf(root), ["src/b.ts", "test/x.test.ts", "tsconfig.json"]);
		age(root);
		assert.deepEqual(await closureOf(root), ["src/b.ts", "test/x.test.ts", "tsconfig.json"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a path literal outside the keyed tree that appears later joins the closure", async () => {
	const root = project();
	try {
		put(root, "test/x.test.ts", "import '../src/a.ts';\nexport const data = 'tools/data/table.json';\n");
		age(root);
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
		put(root, "tools/data/table.json", "{}\n");
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tools/data/table.json", "tsconfig.json"]);
		rmSync(join(root, "tools/data/table.json"));
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("outside a git checkout closures are built and nothing is stored", async () => {
	const root = project(false);
	try {
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
		assert.deepEqual(entries(root), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a corrupt cache file is a miss, not an error", async () => {
	const root = project();
	try {
		await closureOf(root);
		for (const name of entries(root)) writeFileSync(join(cacheOf(root), name), '{"version":');
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function writer(root: string): Promise<number | null> {
	const script = `const { closuresByTree } = await import(${JSON.stringify(MODULE)});
await closuresByTree(${JSON.stringify(root)}, ["test/x.test.ts"]);`;
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
		child.on("close", resolve);
	});
}

test("concurrent writers leave only whole, parseable cache files", async () => {
	const root = project();
	try {
		age(root);
		assert.deepEqual(await Promise.all([writer(root), writer(root), writer(root), writer(root)]), [0, 0, 0, 0]);
		const names = entries(root);
		assert.deepEqual(
			names.filter((name) => name.endsWith(".tmp")),
			[],
		);
		assert.ok(names.length >= 2, names.join(", "));
		for (const name of names) JSON.parse(readFileSync(join(cacheOf(root), name), "utf8"));
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// The test list rides on the same stamp (ticket t13e): reused only for patterns inside the stamped tree.
async function suiteOf(root: string, patterns = ["test/*.test.ts"]): Promise<string[]> {
	let globbed = 0;
	const { tests } = await testsAndClosures(root, patterns, (at, wanted) => {
		globbed++;
		return allTestFiles(at, wanted);
	});
	return [...tests, `globbed=${globbed}`];
}

test("an aged tree reuses the stored test list and a new test file still joins it", async () => {
	const root = project();
	try {
		age(root);
		assert.deepEqual(await suiteOf(root), ["test/x.test.ts", "globbed=1"]);
		assert.deepEqual(await suiteOf(root), ["test/x.test.ts", "globbed=0"]);
		put(root, "test/y.test.ts", "import '../src/b.ts';\n");
		age(root);
		assert.deepEqual(await suiteOf(root), ["test/x.test.ts", "test/y.test.ts", "globbed=1"]);
		rmSync(join(root, "test/y.test.ts"));
		age(root);
		assert.deepEqual(await suiteOf(root), ["test/x.test.ts", "globbed=1"]);
		assert.deepEqual(await suiteOf(root), ["test/x.test.ts", "globbed=0"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a pattern outside the stamped tree is globbed on every run", async () => {
	const root = project();
	try {
		put(root, "tools/z.test.ts", "export {};\n");
		age(root);
		assert.deepEqual(await suiteOf(root, ["tools/*.test.ts"]), ["tools/z.test.ts", "globbed=1"]);
		assert.deepEqual(await suiteOf(root, ["tools/*.test.ts"]), ["tools/z.test.ts", "globbed=1"]);
		assert.deepEqual(await suiteOf(root, ["*/*.test.ts"]), ["test/x.test.ts", "tools/z.test.ts", "globbed=1"]);
		assert.deepEqual(await suiteOf(root, ["*/*.test.ts"]), ["test/x.test.ts", "tools/z.test.ts", "globbed=1"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// A land preview worktree is new on every run, so its own .claude/data is always empty (ticket: faster empty land run, 3): closure
// files are also kept in the main worktree's .claude/store and read from any worktree of the same repository,
// each hit re-checked against the reading worktree's own probes.
test("a linked worktree reads the closure another checkout stored, and its own probes still decide", async () => {
	const root = project();
	const linked = join(mkdtempSync(join(tmpdir(), "context-closure-linked-")), "wt");
	try {
		put(root, "test/x.test.ts", "import '../src/a.ts';\nexport const data = 'tools/data/table.json';\n");
		sh(root, "add", "-A");
		sh(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "probe");
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
		const shared = join(projectCacheDir(root), "dep_graph");
		const [name] = readdirSync(shared).filter((entry) => /^[0-9a-f]{40}\.json$/.test(entry));
		assert.ok(name, "the build stored a shared closure file");
		// Mark the shared file so a hit is visible: the closure now names a file only the stored copy has.
		const sharedPath = join(shared, name);
		const stored = JSON.parse(readFileSync(sharedPath, "utf8"));
		stored.files = [...stored.files, "src/marker.ts"];
		stored.closures["test/x.test.ts"] = [...stored.closures["test/x.test.ts"], stored.files.length - 1];
		writeFileSync(sharedPath, JSON.stringify(stored));
		sh(root, "worktree", "add", "-q", "--detach", linked, "HEAD");
		assert.deepEqual(await closureOf(linked), ["src/a.ts", "test/x.test.ts", "tsconfig.json", "src/marker.ts"]);
		assert.ok(readdirSync(cacheOf(linked)).includes(name), "the hit is copied into the worktree's own cache");
		// A probed path that was missing when the shared file was written exists in a second worktree: rebuilt there.
		const second = join(dirname(linked), "wt2");
		sh(root, "worktree", "add", "-q", "--detach", second, "HEAD");
		put(second, "tools/data/table.json", "{}\n");
		assert.deepEqual(await closureOf(second), [
			"src/a.ts",
			"test/x.test.ts",
			"tools/data/table.json",
			"tsconfig.json",
		]);
	} finally {
		rmSync(dirname(linked), { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

test("a common dir not named .git is still one project and nothing is written beside it or into the checkout", async () => {
	const root = project(false);
	const outer = mkdtempSync(join(tmpdir(), "context-closure-separate-"));
	const gitDir = join(outer, "repo.git");
	try {
		sh(root, "init", "-q", `--separate-git-dir=${gitDir}`);
		sh(root, "add", "-A");
		sh(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture");
		assert.deepEqual(await closureOf(root), ["src/a.ts", "test/x.test.ts", "tsconfig.json"]);
		assert.ok(
			entries(root).some((entry) => entry.endsWith(".json")),
			"the checkout's cache is still written",
		);
		assert.ok(!existsSync(join(outer, ".claude")), "nothing is written beside the separate git dir");
		assert.ok(!existsSync(join(root, ".claude")), "nothing is written into the checkout");
	} finally {
		rmSync(outer, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

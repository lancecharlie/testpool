import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { blobSha, keyTable, stepKey, TABLE_CACHE_FILE, tableRows, treeSha } from "../src/testpool/cache.ts";
import { missingTreeKeyTests, TREE_KEY_TESTS_FILE, treeKeyTests } from "../src/testpool/dep_graph.ts";
import { affected } from "../src/testpool/policy.ts";
import { BIOME_LABEL, biomeStep, isDotGit, stepKeyFiles, tsTreeSteps } from "../src/testpool/suite.ts";
import { withHooks } from "./support/hooks.ts";

// Contract: blob_sha/tree_sha/step_key in tools/testpool/suite.py.
test("blob hashing matches Git's object format including Unicode byte lengths", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-cache-"));
	try {
		const path = join(directory, "data.txt");
		await writeFile(path, "中文😀\n");
		const expected = execFileSync("git", ["hash-object", "--", path], { encoding: "utf8" }).trim();
		assert.equal(await blobSha(path), expected);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("file keys change with contents and order, while missing entries do not fabricate a key", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-cache-"));
	try {
		await writeFile(join(directory, "a.ts"), "a");
		await writeFile(join(directory, "b.ts"), "b");
		const original = await stepKey(directory, ["a.ts", "b.ts"]);
		assert.match(original ?? "", /^[0-9a-f]{40}$/);
		assert.notEqual(await stepKey(directory, ["b.ts", "a.ts"]), original);
		await writeFile(join(directory, "a.ts"), "changed");
		assert.notEqual(await stepKey(directory, ["a.ts", "b.ts"]), original);
		assert.equal(await stepKey(directory, ["missing.ts"]), null);
		assert.equal(await stepKey(directory, []), null);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("directory keys use the committed Git tree, so a newly committed file invalidates a cached scan", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-cache-"));
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
	};
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			[
				"-C",
				directory,
				"-c",
				"user.name=fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ env, encoding: "utf8" },
		).trim();
	try {
		git("init", "-q");
		await mkdir(join(directory, "src"));
		await writeFile(join(directory, "src/a.ts"), "a");
		git("add", "src/a.ts");
		git("commit", "-qm", "fixture");
		assert.equal(await treeSha(directory, "src/", { env }), git("rev-parse", "HEAD:src"));
		assert.equal(await treeSha(directory, "absent/", { env }), null);
		const original = await stepKey(directory, ["src/"], { env });
		await writeFile(join(directory, "src/b.ts"), "b");
		git("add", "src/b.ts");
		git("commit", "-qm", "fixture next");
		assert.notEqual(await stepKey(directory, ["src/"], { env }), original);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("keyFromList over a tree listing gives the same key as stepKey on that checkout", async () => {
	// Loaded at run time so a missing export reds on the assertion below, not as a module load error.
	const cache = (await import("../src/testpool/cache.ts")) as Record<string, unknown>;
	assert.equal(typeof cache.keyFromList, "function");
	const keyFromList = cache.keyFromList as (
		files: readonly string[],
		listing: ReadonlyMap<string, string>,
	) => string | null;
	const directory = await mkdtemp(join(tmpdir(), "context-cache-"));
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
	};
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			[
				"-C",
				directory,
				"-c",
				"user.name=fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ env, encoding: "utf8" },
		);
	try {
		git("init", "-q");
		await mkdir(join(directory, "src"));
		await writeFile(join(directory, "a.ts"), "a");
		await writeFile(join(directory, "src/b.ts"), "b");
		git("add", "a.ts", "src/b.ts");
		git("commit", "-qm", "fixture");
		const listing = new Map<string, string>();
		for (const line of git("ls-tree", "-r", "-t", "HEAD").split("\n")) {
			const tab = line.indexOf("\t");
			if (tab > 0) listing.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[2] as string);
		}
		const files = ["a.ts", "src/", "missing.ts"];
		const expected = await stepKey(directory, files, { env });
		assert.match(expected ?? "", /^[0-9a-f]{40}$/);
		assert.equal(keyFromList(files, listing), expected);
		assert.equal(keyFromList(["missing.ts"], listing), null);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("Git errors disable the cache key and explain why rather than hashing an incomplete dependency set", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-cache-"));
	try {
		await writeFile(join(directory, "a.ts"), "a");
		const warnings: string[] = [];
		assert.equal(await stepKey(directory, ["a.ts", "src/"], { say: (line) => warnings.push(line) }), null);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /no cache key.*the step runs/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

// The pre-table algorithm (t13a): hash each file from disk, ask Git for each directory. Kept as the equality oracle.
async function stepKeyFromDisk(root: string, files: readonly string[], env?: NodeJS.ProcessEnv) {
	const parts: string[] = [];
	for (const file of files) {
		if (file.endsWith("/")) {
			const sha = await treeSha(root, file, { env });
			if (sha) parts.push(`${file}:tree:${sha}`);
		} else if (existsSync(join(root, file)) && statSync(join(root, file)).isFile()) {
			parts.push(`${file}:${await blobSha(join(root, file))}`);
			// the executable bit is part of what a test can see
			if (statSync(join(root, file)).mode & 0o111) parts.push(`${file}:x`);
		}
	}
	return parts.length ? createHash("sha1").update(parts.join("\n")).digest("hex") : null;
}

async function fixtureRepo() {
	const directory = await mkdtemp(join(tmpdir(), "context-cache-"));
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
	};
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			["-C", directory, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args],
			{ env, encoding: "utf8" },
		).trim();
	git("init", "-q");
	await mkdir(join(directory, "src/deep"), { recursive: true });
	await writeFile(join(directory, "src/a.ts"), "a\n");
	await writeFile(join(directory, "src/deep/中文.ts"), "中文😀\n");
	await writeFile(join(directory, "tool.sh"), "#!/bin/sh\n");
	await chmod(join(directory, "tool.sh"), 0o755);
	git("add", "-A");
	git("commit", "-qm", "fixture");
	// tables are read after this pause, so the fixture files count as settled
	await new Promise((done) => setTimeout(done, 20));
	return { directory, env, git };
}

const KEYED = ["src/a.ts", "src/deep/中文.ts", "tool.sh", "missing.ts", "src/", "src/deep/", "absent/"];

test("on a clean tree the git table gives byte-identical keys to hashing every file from disk", async () => {
	const { directory, env } = await fixtureRepo();
	try {
		const expected = await stepKeyFromDisk(directory, KEYED, env);
		assert.match(expected ?? "", /^[0-9a-f]{40}$/);
		assert.equal(await stepKey(directory, KEYED, { env }), expected);
		const table = await keyTable(directory, { env, frozen: true });
		assert.ok(table);
		assert.equal(table.blobs.get("src/deep/中文.ts"), await blobSha(join(directory, "src/deep/中文.ts")));
		assert.equal(await stepKey(directory, KEYED, { env, table }), expected);
		for (const file of KEYED)
			assert.equal(
				await stepKey(directory, [file], { env, table }),
				await stepKeyFromDisk(directory, [file], env),
				file,
			);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("an unstaged edit to a keyed file changes the key, whether made after or before the table was read", async () => {
	const { directory, env } = await fixtureRepo();
	try {
		const table = await keyTable(directory, { env });
		const original = await stepKey(directory, ["src/a.ts"], { env, table });
		assert.equal(original, await stepKeyFromDisk(directory, ["src/a.ts"], env));
		await writeFile(join(directory, "src/a.ts"), "edited after\n");
		const afterRead = await stepKey(directory, ["src/a.ts"], { env, table });
		assert.notEqual(afterRead, original);
		assert.equal(afterRead, await stepKeyFromDisk(directory, ["src/a.ts"], env));
		// dirty when the table is read: diff-files lists it, so its index sha is never used
		await new Promise((done) => setTimeout(done, 20));
		const dirtyTable = await keyTable(directory, { env, frozen: true });
		assert.ok(dirtyTable?.dirty.has("src/a.ts"));
		assert.equal(await stepKey(directory, ["src/a.ts"], { env, table: dirtyTable }), afterRead);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("an assume-unchanged file is hashed from disk, since git no longer vouches for its bytes", async () => {
	const { directory, env, git } = await fixtureRepo();
	try {
		git("update-index", "--assume-unchanged", "src/a.ts");
		await writeFile(join(directory, "src/a.ts"), "hidden edit\n");
		await new Promise((done) => setTimeout(done, 20));
		const table = await keyTable(directory, { env, frozen: true });
		assert.equal(table?.blobs.has("src/a.ts"), false);
		assert.equal(
			await stepKey(directory, ["src/a.ts"], { env, table }),
			await stepKeyFromDisk(directory, ["src/a.ts"], env),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a frozen table keys the plan of a whole run with one git read", async () => {
	const { directory, env } = await fixtureRepo();
	try {
		const table = await keyTable(directory, { env, frozen: true });
		const keys = [];
		for (let step = 0; step < 50; step++) keys.push(await stepKey(directory, KEYED, { env, table }));
		assert.equal(new Set(keys).size, 1);
		assert.equal(keys[0], await stepKeyFromDisk(directory, KEYED, env));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

// t13d: the table cached across processes in <cacheDir>/key_table.json (outside the work tree, so it dirties nothing).
async function cachedFixture() {
	const fixture = await fixtureRepo();
	const cacheDir = `${fixture.directory}.cache`;
	return { ...fixture, cacheDir, cacheFile: join(cacheDir, TABLE_CACHE_FILE) };
}

async function plant(cacheFile: string, file: string) {
	const c = JSON.parse(await readFile(cacheFile, "utf8"));
	c.blobs = c.blobs.map(([f, s]: [string, string]) => [f, f === file ? FAKE : s]);
	await writeFile(cacheFile, JSON.stringify(c));
}

const FAKE = "0".repeat(40);
const settle = () => new Promise((done) => setTimeout(done, 20));

test("a cached table gives the same keys as hashing from disk, both when it is built and when it is hit", async () => {
	const { directory, env, cacheDir, cacheFile } = await cachedFixture();
	try {
		const expected = await stepKeyFromDisk(directory, KEYED, env);
		const built = await keyTable(directory, { env, frozen: true, cacheDir });
		assert.ok(existsSync(cacheFile), "a miss writes the cache back");
		assert.equal(await stepKey(directory, KEYED, { env, table: built }), expected);
		const hit = await keyTable(directory, { env, frozen: true, cacheDir });
		assert.equal(await stepKey(directory, KEYED, { env, table: hit }), expected);
		// the hit really read the file: a planted sha shows through
		await plant(cacheFile, "tool.sh");
		assert.equal((await keyTable(directory, { env, cacheDir }))?.blobs.get("tool.sh"), FAKE);
	} finally {
		await rm(directory, { recursive: true, force: true });
		await rm(cacheDir, { recursive: true, force: true });
	}
});

test("a git add or a commit invalidates the cached table, and the key follows", async () => {
	const { directory, env, git, cacheDir, cacheFile } = await cachedFixture();
	try {
		const keyed = ["src/a.ts", "src/"];
		const original = await stepKey(directory, keyed, { env, table: await keyTable(directory, { env, cacheDir }) });
		await writeFile(join(directory, "src/a.ts"), "staged edit\n");
		await plant(cacheFile, "src/a.ts");
		git("add", "src/a.ts");
		await settle();
		const afterAdd = await keyTable(directory, { env, frozen: true, cacheDir });
		assert.notEqual(afterAdd?.blobs.get("src/a.ts"), FAKE, "the index stamp moved: rebuilt");
		const addKey = await stepKey(directory, keyed, { env, table: afterAdd });
		assert.notEqual(addKey, original);
		assert.equal(addKey, await stepKeyFromDisk(directory, keyed, env));
		await plant(cacheFile, "src/a.ts");
		git("commit", "-qm", "edit");
		await settle();
		const afterCommit = await keyTable(directory, { env, frozen: true, cacheDir });
		assert.notEqual(afterCommit?.blobs.get("src/a.ts"), FAKE, "HEAD moved: rebuilt");
		const commitKey = await stepKey(directory, keyed, { env, table: afterCommit });
		assert.notEqual(commitKey, addKey, "src/ is keyed by HEAD's tree");
		assert.equal(commitKey, await stepKeyFromDisk(directory, keyed, env));
	} finally {
		await rm(directory, { recursive: true, force: true });
		await rm(cacheDir, { recursive: true, force: true });
	}
});

test("on a cache hit an unstaged edit made before the table is read still changes the key", async () => {
	const { directory, env, cacheDir } = await cachedFixture();
	try {
		const original = await stepKey(directory, ["src/a.ts"], {
			env,
			table: await keyTable(directory, { env, cacheDir }),
		});
		await writeFile(join(directory, "src/a.ts"), "unstaged edit, longer\n");
		await settle();
		const hit = await keyTable(directory, { env, frozen: true, cacheDir });
		const key = await stepKey(directory, ["src/a.ts"], { env, table: hit });
		assert.notEqual(key, original);
		assert.equal(key, await stepKeyFromDisk(directory, ["src/a.ts"], env));
	} finally {
		await rm(directory, { recursive: true, force: true });
		await rm(cacheDir, { recursive: true, force: true });
	}
});

test("a truncated or foreign cache file is rebuilt without an error and the key stays right", async () => {
	const { directory, env, cacheDir, cacheFile } = await cachedFixture();
	try {
		const expected = await stepKeyFromDisk(directory, KEYED, env);
		await keyTable(directory, { env, cacheDir });
		const whole = await readFile(cacheFile, "utf8");
		await writeFile(cacheFile, whole.slice(0, Math.floor(whole.length / 2)));
		const truncated = await keyTable(directory, { env, frozen: true, cacheDir });
		assert.equal(await stepKey(directory, KEYED, { env, table: truncated }), expected);
		assert.doesNotThrow(() => JSON.parse(readFileSync(cacheFile, "utf8")), "rewritten whole");
		await writeFile(cacheFile, JSON.stringify({ ...JSON.parse(whole), version: 999, blobs: [["tool.sh", FAKE]] }));
		const foreign = await keyTable(directory, { env, frozen: true, cacheDir });
		assert.equal(await stepKey(directory, KEYED, { env, table: foreign }), expected);
	} finally {
		await rm(directory, { recursive: true, force: true });
		await rm(cacheDir, { recursive: true, force: true });
	}
});

// t36 review: a mistyped path in tree_key_tests.json keyed nothing and said nothing; the landing now names it.
test("a declared tree-key path that is not a file is said by tsTreeSteps, and the real table has none", async () => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	assert.deepEqual(missingTreeKeyTests(root, treeKeyTests(root)), [], "every row of the real table is a file");
	const { directory } = await fixtureRepo();
	const said: string[] = [];
	const restore = withHooks({ say: (m: string) => void said.push(m) });
	try {
		await mkdir(join(directory, "adhoc_jobs/config"), { recursive: true });
		await mkdir(join(directory, "test"), { recursive: true });
		await writeFile(
			join(directory, "tsconfig.json"),
			'{"compilerOptions":{"allowImportingTsExtensions":true,"noEmit":true}}\n',
		);
		await writeFile(join(directory, "test/a.test.ts"), 'import "../src/a.ts";\n');
		const rows = [{ path: "test/a.test.ts" }, { path: "test/typo.test.ts" }];
		await writeFile(join(directory, TREE_KEY_TESTS_FILE), JSON.stringify({ tests: { value: rows } }));
		const steps = await tsTreeSteps(directory, ["test/a.test.ts"]);
		assert.deepEqual(
			said.filter((m) => m.includes("test/typo.test.ts")),
			[
				`suite: ${TREE_KEY_TESTS_FILE} declares test/typo.test.ts, which is not a file in the previewed tree; the row keys nothing`,
			],
		);
		assert.ok(!said.some((m) => m.includes("declares test/a.test.ts")), "a declared file that exists is not said");
		assert.ok(
			steps.get("test/a.test.ts")?.keyFiles?.includes("src/deep/中文.ts"),
			"the existing row still keys the tree",
		);
	} finally {
		restore();
		await rm(directory, { recursive: true, force: true });
	}
});

test("the biome step joins a TS tree with a check script, keyed on the whole tree, and no other tree", async () => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const own = biomeStep(root);
	assert.equal(own?.label, BIOME_LABEL);
	assert.deepEqual(own?.argv, ["npm", "run", "-s", "check"]);
	assert.ok(own?.keyFiles?.includes("src/remote/instance.ts") && own.keyFiles.includes("biome.json"));
	const { directory } = await fixtureRepo();
	try {
		assert.equal(biomeStep(directory), null, "no biome.json: no step");
		await writeFile(join(directory, "biome.json"), "{}\n");
		await writeFile(join(directory, "package.json"), '{"scripts":{"test":"x"}}\n');
		assert.equal(biomeStep(directory), null, "no check script: no step");
		await writeFile(join(directory, "package.json"), '{"scripts":{"check":"biome check src"}}\n');
		assert.deepEqual(biomeStep(directory)?.keyFiles, ["biome.json", "package.json", "src/a.ts", "src/deep/中文.ts"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

// t77: a TS file naming ".git" put the linked worktree's .git file (its gitdir line, a random preview path) into the
// closure, so 197 of t71's 200 steps keyed on the checkout's location and never skipped. A step's key reads content.
async function twoWorktrees() {
	const { directory, git } = await fixtureRepo();
	await writeFile(
		join(directory, "tsconfig.json"),
		'{"compilerOptions":{"allowImportingTsExtensions":true,"noEmit":true}}\n',
	);
	await mkdir(join(directory, "test"));
	await writeFile(join(directory, "src/git.ts"), 'export const DOT_GIT = ".git";\n');
	await writeFile(join(directory, "test/git.test.ts"), 'import { DOT_GIT } from "../src/git.ts";\nvoid DOT_GIT;\n');
	await writeFile(join(directory, "src/plain.ts"), "export const PLAIN = 1;\n");
	await writeFile(join(directory, "test/plain.test.ts"), 'import { PLAIN } from "../src/plain.ts";\nvoid PLAIN;\n');
	git("add", "-A");
	git("commit", "-qm", "tests");
	const parent = await mkdtemp(join(tmpdir(), "context-cache-wt-"));
	const paths = [join(parent, "one"), join(parent, "deeper/two")];
	for (const path of paths) git("worktree", "add", "-q", "--detach", path, "HEAD");
	const done = async () => {
		await rm(parent, { recursive: true, force: true });
		await rm(directory, { recursive: true, force: true });
	};
	return { paths: paths as [string, string], done };
}

const WT_TESTS = ["test/git.test.ts", "test/plain.test.ts"];

test("the same tree in two worktree paths gives every TS step the same key and .git in no closure", async () => {
	const { paths, done } = await twoWorktrees();
	try {
		const keysAt = async (wt: string) => {
			const steps = await tsTreeSteps(wt, WT_TESTS);
			const out = new Map<string, string | null>();
			for (const [label, st] of steps) {
				assert.ok(st.keyFiles, `${label} has key files`);
				assert.ok(!st.keyFiles.some((f) => /^\.git(\/|$)/.test(f)), `${label}: .git is not a key file`);
				out.set(label, await stepKey(wt, st.keyFiles));
			}
			return out;
		};
		const one = await keysAt(paths[0]);
		const two = await keysAt(paths[1]);
		assert.deepEqual([...one.keys()].sort(), WT_TESTS);
		for (const label of WT_TESTS) {
			assert.match(one.get(label) ?? "", /^[0-9a-f]{40}$/);
			assert.equal(two.get(label), one.get(label), `${label}: the key does not depend on the checkout's path`);
		}
		const holder = (await tsTreeSteps(paths[0], WT_TESTS)).get("test/git.test.ts")?.keyFiles ?? [];
		assert.ok(holder.includes("src/git.ts"), "the file holding the literal stays in the closure");
	} finally {
		await done();
	}
});

test("after a green run an edit to one test file leaves only the steps whose closure holds it to run", async () => {
	const { paths, done } = await twoWorktrees();
	try {
		const green = new Map<string, string | null>();
		for (const [label, st] of await tsTreeSteps(paths[0], WT_TESTS))
			green.set(label, await stepKey(paths[0], st.keyFiles ?? []));
		// the next landing previews the edited tree at another path
		await writeFile(
			join(paths[1], "test/plain.test.ts"),
			'import { PLAIN } from "../src/plain.ts";\nvoid PLAIN + 1;\n',
		);
		const after = await tsTreeSteps(paths[1], WT_TESTS);
		const rerun: string[] = [];
		for (const [label, st] of after) {
			assert.ok(st.keyFiles?.length, `${label} is keyed (an unkeyed step always runs and proves nothing)`);
			if ((await stepKey(paths[1], st.keyFiles ?? [])) !== green.get(label)) rerun.push(label);
		}
		assert.deepEqual(rerun, ["test/plain.test.ts"]);
		assert.ok(affected(after.get("test/plain.test.ts")?.keyFiles ?? [], new Set(["test/plain.test.ts"])));
	} finally {
		await done();
	}
});

test("a python step keys on its closure without the worktree's own gitdir file and a test.ts step on itself", () => {
	const closures = { "tests/test_a.py": ["tests/test_a.py", ".git", "tools/x.py"], "tests/only.py": [".git"] };
	assert.deepEqual(stepKeyFiles("tests/test_a.py", closures), ["tests/test_a.py", "tools/x.py"]);
	assert.equal(stepKeyFiles("tests/only.py", closures), null);
	assert.equal(stepKeyFiles("tests/unscanned.py", closures), null);
	assert.deepEqual(stepKeyFiles("test/a.test.ts", closures), ["test/a.test.ts"]);
	assert.equal(isDotGit(".gitignore"), false);
	assert.equal(isDotGit(".git/HEAD"), true);
});

// t82: tests.tsv keys by the rows a step reads (comment lines plus the rows naming one of its key files), so a
// landing that registers or edits one test's row no longer invalidates every step whose closure holds the table.
async function rowFixture(): Promise<{
	dir: string;
	key: (files: string[]) => Promise<string | null>;
	edit: (from: string, to: string) => Promise<void>;
}> {
	const dir = await mkdtemp(join(tmpdir(), "context-rowkey-"));
	await mkdir(join(dir, "adhoc_jobs/config"), { recursive: true });
	await mkdir(join(dir, "test"));
	await mkdir(join(dir, "src"));
	await writeFile(
		join(dir, "adhoc_jobs/config/tests.tsv"),
		"# header: columns\ntest/a.test.ts\ttest/a.test.ts\ttest\tany\ntest/b.test.ts\ttest/b.test.ts\ttest\tany\n",
	);
	await writeFile(join(dir, "test/a.test.ts"), "import '../src/x.ts';\n");
	await writeFile(join(dir, "test/b.test.ts"), "import '../src/x.ts';\n");
	await writeFile(join(dir, "src/x.ts"), "export const t = 1;\n");
	const path = join(dir, "adhoc_jobs/config/tests.tsv");
	return {
		dir,
		key: (files) => stepKey(dir, files, { table: null }),
		edit: async (from, to) => writeFile(path, (await readFile(path, "utf8")).replace(from, to)),
	};
}
const TSV = "adhoc_jobs/config/tests.tsv";

test("editing test A's own tests.tsv row moves A's key and leaves B's", async () => {
	const f = await rowFixture();
	try {
		const [a0, b0] = [
			await f.key(["test/a.test.ts", "src/x.ts", TSV]),
			await f.key(["test/b.test.ts", "src/x.ts", TSV]),
		];
		await f.edit("test/a.test.ts\ttest\tany", "test/a.test.ts\ttest\tlocal");
		assert.notEqual(await f.key(["test/a.test.ts", "src/x.ts", TSV]), a0);
		assert.equal(await f.key(["test/b.test.ts", "src/x.ts", TSV]), b0);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("editing the tests.tsv header moves every step's key that reads the table", async () => {
	const f = await rowFixture();
	try {
		const [a0, b0] = [
			await f.key(["test/a.test.ts", "src/x.ts", TSV]),
			await f.key(["test/b.test.ts", "src/x.ts", TSV]),
		];
		await f.edit("# header: columns", "# header: columns changed");
		assert.notEqual(await f.key(["test/a.test.ts", "src/x.ts", TSV]), a0);
		assert.notEqual(await f.key(["test/b.test.ts", "src/x.ts", TSV]), b0);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("a step whose test file names tests.tsv itself keys on the whole table, so another row's edit moves it", async () => {
	const f = await rowFixture();
	try {
		await writeFile(join(f.dir, "test/a.test.ts"), "const t = readFileSync('adhoc_jobs/config/tests.tsv');\n");
		const a0 = await f.key(["test/a.test.ts", "src/x.ts", TSV]);
		await f.edit("test/b.test.ts\ttest\tany", "test/b.test.ts\ttest\tlocal");
		assert.notEqual(await f.key(["test/a.test.ts", "src/x.ts", TSV]), a0);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("a data key file that names tests.tsv (tables.json) does not make the step read the whole table", async () => {
	const f = await rowFixture();
	try {
		await writeFile(join(f.dir, "adhoc_jobs/config/tables.json"), '{"t": "adhoc_jobs/config/tests.tsv"}\n');
		const files = ["adhoc_jobs/config/tables.json", "test/a.test.ts", "src/x.ts", TSV];
		const a0 = await f.key(files);
		await f.edit("test/b.test.ts\ttest\tany", "test/b.test.ts\ttest\tlocal");
		assert.equal(await f.key(files), a0);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("a src file that names tests.tsv keys the step on the blob and another row's edit moves it", async () => {
	const f = await rowFixture();
	try {
		await writeFile(join(f.dir, "src/x.ts"), "export const t = 'adhoc_jobs/config/tests.tsv';\n");
		const files = ["test/a.test.ts", "src/x.ts", TSV];
		const a0 = await f.key(files);
		await f.edit("test/b.test.ts\ttest\tany", "test/b.test.ts\ttest\tlocal");
		assert.notEqual(await f.key(files), a0);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

test("an exempt src file does not make the step read the whole table", () => {
	const f = "src/core/rule_source.ts";
	assert.equal(
		tableRows(TSV, "# h\nx\ty\n", [f, TSV], () => "// tests.tsv\n"),
		"# h",
	);
});

test("a frozen table never keys a step on rows of a tests.tsv that moved on disk mid-run", async () => {
	const f = await rowFixture();
	const env = { ...process.env, GIT_DIR: join(f.dir, ".git"), GIT_WORK_TREE: f.dir };
	try {
		execFileSync("git", ["init", "-q", f.dir]);
		execFileSync("git", ["-C", f.dir, "add", "-A"]);
		execFileSync("git", ["-C", f.dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
		await new Promise((r) => setTimeout(r, 5));
		const table = await keyTable(f.dir, { env, frozen: true });
		const files = ["test/a.test.ts", "src/x.ts", TSV];
		const a0 = await stepKey(f.dir, files, { table });
		await f.edit("test/a.test.ts\ttest\tany", "test/a.test.ts\ttest\tlocal");
		const first = await stepKey(f.dir, files, { table });
		await f.edit("test/a.test.ts\ttest\tlocal", "test/a.test.ts\ttest\tremote");
		assert.notEqual(first, a0);
		assert.equal(await stepKey(f.dir, files, { table }), first);
	} finally {
		await rm(f.dir, { recursive: true, force: true });
	}
});

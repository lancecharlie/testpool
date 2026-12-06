import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toolCall } from "./helpers/tool_call.ts";

const sample =
	"import { test } from 'node:test'; import assert from 'node:assert/strict'; test('fixture', () => assert.equal(2, 2));\n";

async function fixture() {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "context-suite-tool-")));
	await mkdir(join(directory, "test"));
	await writeFile(join(directory, "test/a.test.ts"), sample);
	return directory;
}

test("testpool_suite discovers and runs a scratch test without Python or real ledger writes", async () => {
	const directory = await fixture();
	try {
		const result = toolCall(
			"testpool_suite",
			{ root: directory, jobs: 1, full: true },
			{ env: { ...process.env, CHECK_LEDGER_DIR: join(directory, "ledger") } },
		);
		assert.equal(result.status, 0, result.stderr + result.stdout);
		assert.deepEqual(result.body?.result.passed_labels, ["test/a.test.ts"]);
		assert.deepEqual([result.body?.result.ran, result.body?.result.skipped, result.body?.result.total], [1, 0, 1]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("list mode does not execute the discovered tests", async () => {
	const directory = await fixture();
	try {
		await writeFile(join(directory, "test/a.test.ts"), "throw new Error('must not run in list mode');");
		const result = toolCall("testpool_list", { root: directory });
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.body?.result.tests, ["test/a.test.ts"]);
		assert.deepEqual(result.body?.result.runners, ["node"]);
		assert.doesNotMatch(result.stdout + result.stderr, /must not run/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("empty discovery and invalid worker counts are loud failures, not successful empty suites", async () => {
	const directory = await fixture();
	try {
		const empty = toolCall("testpool_suite", { root: directory, globs: ["*.missing"] });
		assert.equal(empty.status, 1);
		assert.match(empty.stderr, /no node tests matched/);
		const invalid = toolCall("testpool_suite", { root: directory, jobs: 0 });
		assert.equal(invalid.status, 2);
		assert.match(invalid.stderr, /jobs/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("failing native test files produce a nonzero suite exit status", async () => {
	const directory = await fixture();
	try {
		await writeFile(
			join(directory, "test/a.test.ts"),
			"import { test } from 'node:test'; test('fixture failure', () => { throw new Error('expected failure'); });",
		);
		const result = toolCall("testpool_suite", { root: directory });
		assert.equal(result.status, 1);
		assert.deepEqual(result.body?.result.failed, ["test/a.test.ts"]);
		assert.match(result.body?.result.failures[0].line, /FAILED rc 1/);
		assert.match(JSON.stringify(result.body?.result.failures), /fixture failure/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("an explicit ledger directory persists green steps across runs; changed sources rerun", async () => {
	const directory = await fixture();
	try {
		// Skip trust needs a resolvable compiler project and a Git work tree for blob keys.
		await writeFile(
			join(directory, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: { module: "NodeNext", allowImportingTsExtensions: true, noEmit: true },
				include: ["test/**/*.ts"],
			}),
		);
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: directory }).status, 0);
		const run = () => toolCall("testpool_suite", { root: directory, jobs: 1, ledger: "ledger" });
		const counts = (r: ReturnType<typeof run>) => [r.body?.result.ran, r.body?.result.skipped, r.body?.result.total];
		const first = run();
		assert.equal(first.status, 0, first.stderr + first.stdout);
		assert.deepEqual(counts(first), [1, 0, 1]);
		const second = run();
		assert.equal(second.status, 0, second.stderr + second.stdout);
		assert.deepEqual(counts(second), [0, 1, 1]);
		await writeFile(join(directory, "test/a.test.ts"), `${sample}// changed\n`);
		const third = run();
		assert.deepEqual(counts(third), [1, 0, 1]);
		const rows = (await readFile(join(directory, "ledger/checks.jsonl"), "utf8")).trim().split("\n");
		assert.deepEqual(
			rows.map((line) => JSON.parse(line).result),
			["clean", "skipped", "clean"],
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("with cache: false a run neither reads nor writes a ledger; by default it writes one", async () => {
	const directory = await fixture();
	try {
		const env = { ...process.env, CHECK_LEDGER_DIR: join(directory, "ledger") };
		for (let index = 0; index < 2; index++) {
			const result = toolCall("testpool_suite", { root: directory, jobs: 1, cache: false }, { env });
			assert.deepEqual([result.body?.result.ran, result.body?.result.skipped], [1, 0]);
		}
		await assert.rejects(readFile(join(directory, "ledger/checks.jsonl")), { code: "ENOENT" });
		const contradictory = toolCall("testpool_suite", { root: directory, cache: false, ledger: "l" }, { env });
		assert.equal(contradictory.status, 2);
		const cached = toolCall("testpool_suite", { root: directory, jobs: 1 }, { env });
		assert.equal(cached.status, 0, cached.stderr);
		assert.match(await readFile(join(directory, "ledger/checks.jsonl"), "utf8"), /"result": "clean"/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli/suite.ts", import.meta.url));
const sample =
	"import { test } from 'node:test'; import assert from 'node:assert/strict'; test('fixture', () => assert.equal(2, 2));\n";

async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "context-suite-cli-"));
	await mkdir(join(directory, "test"));
	await writeFile(join(directory, "test/a.test.ts"), sample);
	return directory;
}

test("native suite CLI discovers and runs a scratch test without Python or real ledger writes", async () => {
	const directory = await fixture();
	try {
		const result = spawnSync(process.execPath, [cli, "--root", directory, "--jobs", "1", "--full"], {
			encoding: "utf8",
			env: { ...process.env, CHECK_LEDGER_DIR: join(directory, "ledger") },
		});
		assert.equal(result.status, 0, result.stderr + result.stdout);
		assert.match(result.stdout, /test\/a.test.ts: ok/);
		assert.match(result.stdout, /ran 1 skipped 0 of 1/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("list mode does not execute the discovered tests", async () => {
	const directory = await fixture();
	try {
		await writeFile(join(directory, "test/a.test.ts"), "throw new Error('must not run in list mode');");
		const result = spawnSync(process.execPath, [cli, "--root", directory, "--list"], { encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /discovered 1 test file\(s\) or package\(s\) for node/);
		assert.doesNotMatch(result.stdout, /must not run/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("empty discovery and invalid worker counts are loud failures, not successful empty suites", async () => {
	const directory = await fixture();
	try {
		const empty = spawnSync(process.execPath, [cli, "--root", directory, "*.missing"], { encoding: "utf8" });
		assert.equal(empty.status, 1);
		assert.match(empty.stderr, /no node tests matched/);
		const invalid = spawnSync(process.execPath, [cli, "--root", directory, "--jobs", "zero"], { encoding: "utf8" });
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
		const result = spawnSync(process.execPath, [cli, "--root", directory], { encoding: "utf8" });
		assert.equal(result.status, 1);
		assert.match(result.stdout, /FAILED rc 1/);
		assert.match(result.stdout, /fixture failure/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("an explicit ledger directory persists green steps across CLI runs; changed sources rerun", async () => {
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
		const run = () =>
			spawnSync(process.execPath, [cli, "--root", directory, "--jobs", "1", "--ledger", "ledger"], {
				encoding: "utf8",
			});
		const first = run();
		assert.equal(first.status, 0, first.stderr + first.stdout);
		assert.match(first.stdout, /ran 1 skipped 0 of 1/);
		const second = run();
		assert.equal(second.status, 0, second.stderr + second.stdout);
		assert.match(second.stdout, /ran 0 skipped 1 of 1/);
		await writeFile(join(directory, "test/a.test.ts"), `${sample}// changed\n`);
		const third = run();
		assert.match(third.stdout, /ran 1 skipped 0 of 1/);
		const rows = (await readFile(join(directory, "ledger/checks.jsonl"), "utf8")).trim().split("\n");
		assert.deepEqual(
			rows.map((line) => JSON.parse(line).result),
			["clean", "skipped", "clean"],
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("with --no-cache the CLI neither reads nor writes a ledger; by default it writes one", async () => {
	const directory = await fixture();
	try {
		const env = { ...process.env, CHECK_LEDGER_DIR: join(directory, "ledger") };
		for (let index = 0; index < 2; index++) {
			const result = spawnSync(process.execPath, [cli, "--root", directory, "--jobs", "1", "--no-cache"], {
				encoding: "utf8",
				env,
			});
			assert.match(result.stdout, /ran 1 skipped 0 of 1/);
		}
		await assert.rejects(readFile(join(directory, "ledger/checks.jsonl")), { code: "ENOENT" });
		const contradictory = spawnSync(process.execPath, [cli, "--root", directory, "--no-cache", "--ledger", "l"], {
			encoding: "utf8",
			env,
		});
		assert.equal(contradictory.status, 2);
		const cached = spawnSync(process.execPath, [cli, "--root", directory, "--jobs", "1"], { encoding: "utf8", env });
		assert.equal(cached.status, 0, cached.stderr);
		assert.match(await readFile(join(directory, "ledger/checks.jsonl"), "utf8"), /"result": "clean"/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

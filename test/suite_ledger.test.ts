import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { recordCheck } from "../src/ledger/record.ts";
import { createSuiteLedger } from "../src/testpool/ledger.ts";
import { runLocalSuite } from "../src/testpool/local_suite.ts";
import type { SuiteStep } from "../src/testpool/policy.ts";

const nodeTest = fileURLToPath(new URL("./fixtures/sample_node_test.ts", import.meta.url));

test("a new suite instance can reuse persisted green records, while changed dependencies rerun", async () => {
	const root = await mkdtemp(join(tmpdir(), "context-suite-ledger-"));
	const directory = join(root, "ledger");
	try {
		await writeFile(join(root, "source.ts"), "first");
		const steps: SuiteStep[] = [
			{
				label: "fixture.test.ts",
				argv: [process.execPath, "--test", nodeTest],
				requiredFile: null,
				keyFiles: ["source.ts"],
				kind: "test",
			},
		];
		const initial = await runLocalSuite(root, steps, {
			ledger: createSuiteLedger({ root, directory }),
			say: () => {},
		});
		assert.deepEqual(initial.failed, []);
		assert.equal(initial.skipped, 0);
		const restarted = await runLocalSuite(root, steps, {
			ledger: createSuiteLedger({ root, directory }),
			say: () => {},
		});
		assert.equal(restarted.skipped, 1);
		await writeFile(join(root, "source.ts"), "second");
		const changed = await runLocalSuite(root, steps, {
			ledger: createSuiteLedger({ root, directory }),
			say: () => {},
		});
		assert.equal(changed.skipped, 0);
		assert.deepEqual(changed.failed, []);
		const rows = (await readFile(join(directory, "checks.jsonl"), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(
			rows.map((row) => row.result),
			["clean", "skipped", "clean"],
		);
		assert.equal(rows[1].blob, undefined);
		assert.equal(rows[1].elapsed, undefined);
		assert.equal(rows[0].runner, "native-suite");
		assert.equal(typeof rows[0].elapsed, "number");
		assert.match(rows[0].run_ts, /^\d{4}-\d{2}-\d{2}T/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("recording preserves complete timing, retry and run identity fields in the original file format", async () => {
	const root = await mkdtemp(join(tmpdir(), "context-suite-ledger-"));
	try {
		const row = await recordCheck(
			{
				check: "suite_step",
				scanned: 1,
				hits: 0,
				result: "clean",
				note: "fixture",
				runner: "unit",
				blob: "blob",
				elapsed: 1.25,
				arms: ["failing arm"],
				retry: true,
				ts: "2000-01-01T00:00:00Z",
				runTs: "2000-01-01T00:00:00Z",
				run: "fixture-run",
				toolSha: "tool",
				tsStart: "2000-01-01T00:00:00Z",
			},
			{ cwd: root, env: { CHECK_LEDGER_DIR: root } },
		);
		assert.equal(row.elapsed, 1.2);
		assert.deepEqual(row.arms, ["failing arm"]);
		assert.equal(row.retry, true);
		assert.equal(row.ts, "2000-01-01T00:00:00Z");
		assert.equal(row.run_ts, "2000-01-01T00:00:00Z");
		assert.equal(row.run, "fixture-run");
		assert.equal(row.tool_sha, "tool");
		assert.equal(row.ts_start, "2000-01-01T00:00:00Z");
		assert.deepEqual(JSON.parse((await readFile(join(root, "checks.jsonl"), "utf8")).trim()), row);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

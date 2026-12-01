import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runLocalSuite, type SuiteLedgerRow } from "../src/testpool/local_suite.ts";
import type { SuiteStep } from "../src/testpool/policy.ts";

const child = fileURLToPath(new URL("./fixtures/process_child.ts", import.meta.url));
const nodeTest = fileURLToPath(new URL("./fixtures/sample_node_test.ts", import.meta.url));
function nativeStep(label: string): SuiteStep {
	return { label, argv: [process.execPath, "--test", nodeTest], requiredFile: null, keyFiles: null, kind: "test" };
}

test("local suite executes real tests, reports every step in input order and emits counted totals", async () => {
	const lines: string[] = [];
	const result = await runLocalSuite(process.cwd(), [nativeStep("test/a.ts"), nativeStep("test/b.ts")], {
		jobs: 2,
		say: (line) => lines.push(line),
	});
	assert.deepEqual(result.failed, []);
	assert.equal(result.total, 2);
	assert.equal(result.ran, 2);
	assert.equal(result.skipped, 0);
	assert.ok(
		lines.findIndex((line) => line.startsWith("suite: test/a.ts:")) <
			lines.findIndex((line) => line.startsWith("suite: test/b.ts:")),
	);
	assert.match(lines.at(-1) ?? "", /ran 2 skipped 0 of 2/);
});

test("missing requirements fail, unrelated quick steps omit, and mandatory files still run", async () => {
	const input = [
		{ ...nativeStep("missing.ts"), requiredFile: "nonexistent-suite-fixture.ts" },
		{ ...nativeStep("unchanged.ts"), keyFiles: [] },
		{ ...nativeStep("mandatory.ts"), keyFiles: [] },
	];
	const result = await runLocalSuite(process.cwd(), input, { quick: true, mustRun: ["mandatory.ts"], say: () => {} });
	assert.deepEqual(result.failed, ["missing.ts"]);
	assert.equal(result.quick, 1);
	assert.equal(result.ran, 2); // The source suite's summary includes missing requirements in its non-skipped count.
});

test("cache-green skips are recorded without a blob or elapsed value, and full forces execution", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-local-suite-"));
	const rows: SuiteLedgerRow[] = [];
	try {
		await writeFile(join(directory, "source.ts"), "fixture");
		const input = [{ ...nativeStep("test/a.ts"), keyFiles: ["source.ts"] }];
		const ledger = {
			lastRow: async () => ({ result: "clean", ts: new Date().toISOString() }),
			record: async (row: SuiteLedgerRow) => {
				rows.push(row);
			},
		};
		const cached = await runLocalSuite(directory, input, { ledger, say: () => {} });
		assert.equal(cached.skipped, 1);
		assert.equal(rows[0]?.result, "skipped");
		assert.equal(rows[0]?.blob, undefined);
		assert.equal(rows[0]?.elapsed, undefined);
		const full = await runLocalSuite(directory, input, { ledger, full: true, say: () => {} });
		assert.equal(full.skipped, 0);
		assert.deepEqual(full.failed, []);
		assert.equal(rows[1]?.result, "clean");
		assert.match(rows[1]?.blob ?? "", /^[a-f0-9]{40}$/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("configured red steps retry exactly once and keep the deciding failure's arm names", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-local-suite-"));
	const rows: SuiteLedgerRow[] = [];
	try {
		const input: SuiteStep[] = [
			{
				label: "flaky.ts",
				argv: [process.execPath, child, "flaky"],
				requiredFile: null,
				keyFiles: null,
				kind: "test",
			},
		];
		const result = await runLocalSuite(directory, input, {
			retryOnce: ["flaky.ts"],
			ledger: {
				lastRow: async () => null,
				record: async (row) => {
					rows.push(row);
				},
			},
			say: () => {},
		});
		assert.deepEqual(result.failed, []);
		assert.equal(await readFile(join(directory, "attempts.txt"), "utf8"), "2");
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.retry, true);
		assert.deepEqual(rows[0]?.arms, ["flaky fixture"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("mandatory, full and quick-unaffected steps do not depend on a readable cache", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-local-suite-"));
	try {
		await writeFile(join(directory, "source.ts"), "fixture");
		const input = [{ ...nativeStep("test/a.ts"), keyFiles: ["source.ts"] }];
		const ledger = {
			lastRow: async (): Promise<null> => {
				throw new Error("cache must not be read in this mode");
			},
			record: async () => {},
		};
		for (const mode of [{ mustRun: ["test/a.ts"] }, { full: true }, { quick: true, changed: [] }]) {
			const result = await runLocalSuite(directory, input, { ...mode, ledger, say: () => {} });
			assert.deepEqual(result.failed, []);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a failing ledger cannot turn a verified test into a failed suite", async () => {
	const result = await runLocalSuite(process.cwd(), [nativeStep("test/a.ts")], {
		ledger: {
			lastRow: async () => null,
			record: async () => {
				throw new Error("fixture disk failure");
			},
		},
		say: () => {},
	});
	assert.deepEqual(result.failed, []);
});

test("local suite refuses silent successes and never silently drops unported special checks", async () => {
	const input: SuiteStep[] = [
		{ ...nativeStep("silent.ts"), argv: [process.execPath, child, "echo", "no test runner"] },
		{ ...nativeStep("registry"), kind: "drift", argv: null },
	];
	const result = await runLocalSuite(process.cwd(), input, { say: () => {} });
	assert.deepEqual(result.failed, ["silent.ts", "registry"]);
	assert.match(result.steps[1]?.line ?? "", /native handler/);
});

test("local suite caps concurrent step execution at the configured number of jobs", async () => {
	let active = 0;
	let maximum = 0;
	const input: SuiteStep[] = Array.from({ length: 6 }, (_, index) => ({
		...nativeStep(`special-${index}`),
		kind: "drift",
		argv: null,
	}));
	const result = await runLocalSuite(process.cwd(), input, {
		jobs: 2,
		say: () => {},
		special: async (step) => {
			active++;
			maximum = Math.max(maximum, active);
			await new Promise((resolve) => setTimeout(resolve, 10));
			active--;
			return { ok: true, line: `${step.label}: ok`, elapsedSeconds: 0 };
		},
	});
	assert.deepEqual(result.failed, []);
	assert.equal(maximum, 2);
});

test("suite-provided Git template is isolated and removed only after child steps finish", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-local-suite-"));
	try {
		const step: SuiteStep = {
			label: "environment",
			argv: [process.execPath, child, "template"],
			requiredFile: null,
			keyFiles: null,
			kind: "self",
		};
		const result = await runLocalSuite(directory, [step], { say: () => {} });
		assert.deepEqual(result.failed, []);
		const template = await readFile(join(directory, "template.txt"), "utf8");
		assert.ok(template.includes("suite_empty_git_template_"));
		await assert.rejects(readFile(join(template, "hooks")), { code: "ENOENT" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

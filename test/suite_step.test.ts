import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runLocalSuite } from "../src/testpool/local_suite.ts";
import { nativeTestSteps } from "../src/testpool/native.ts";
import { armsOf, counted, countedNode, failureDetail, timedStep } from "../src/testpool/step.ts";

// Contract: counted/failure_detail/arms_of/timed_step in tools/testpool/suite.py.
const child = fileURLToPath(new URL("./fixtures/process_child.ts", import.meta.url));
const nodeTest = fileURLToPath(new URL("./fixtures/sample_node_test.ts", import.meta.url));

test("test counts accept original unittest/pytest and native Node summaries but reject zero and silence", () => {
	for (const output of ["Ran 6 tests in 0.1s", "Ran 1 test", "2 passed in 0.1s", "# tests 3", "ℹ tests 4"])
		assert.equal(counted(output), true, output);
	for (const output of ["", "OK", "Ran 0 tests", "0 passed", "# tests 0", "ℹ tests 0", "pretend Ran 3 tests"])
		assert.equal(counted(output), false, output);
});

test("a node:test file with no tests is not counted: node reports the file itself as the one test", () => {
	const file = "test/zero.test.ts";
	const summary = "\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\n";
	// spec, the default reporter, and TAP: what node 24 and 26 print for a file with no test() call
	assert.equal(countedNode(file)(`✔ test/zero.test.ts (101.2ms)${summary}`), false);
	assert.equal(
		countedNode(file)("TAP version 13\nok 1 - test/zero.test.ts\n  ---\n  ...\n1..1\n# tests 1\n# pass 1\n"),
		false,
	);
	assert.equal(
		countedNode(file)(`✔ /repo/test/zero.test.ts (101.2ms)${summary}`),
		false,
		"an absolute path names the same file",
	);
	// one real test, top level or inside a describe, still counts
	assert.equal(countedNode(file)(`✔ adds (0.4ms)${summary}`), true);
	assert.equal(countedNode(file)("TAP version 13\n# Subtest: adds\nok 1 - adds\n1..1\n# tests 1\n# pass 1\n"), true);
	assert.equal(countedNode(file)(`▶ math\n  ✔ adds (0.4ms)\n✔ math (1.1ms)${summary}`), true);
	assert.equal(countedNode(file)("ℹ tests 0\n"), false, "the plain count rule still applies");
});

test("a real node:test file with no tests fails the suite, one with a test passes", async () => {
	const root = await mkdtemp(join(tmpdir(), "testpool-zero-"));
	try {
		await mkdir(join(root, "test"));
		await writeFile(join(root, "test", "zero.test.ts"), 'import test from "node:test";\n');
		await writeFile(join(root, "test", "one.test.ts"), 'import test from "node:test";\ntest("adds", () => {});\n');
		const steps = await nativeTestSteps(root, ["test/*.test.ts"]);
		const result = await runLocalSuite(root, steps, { jobs: 2, say: () => {} });
		assert.deepEqual(result.failed, ["test/zero.test.ts"]);
		assert.equal(result.total, 2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("failure detail retains names and bounded tails, and ledger arm extraction deduplicates", () => {
	const detail = failureDetail([
		"header",
		"FAIL: test_first (suite.Case)",
		"ERROR: test_second (suite.Other)",
		"FAILED (errors=1)",
	]);
	assert.match(detail, /\n {4}FAIL: test_first/);
	assert.match(detail, /--- last lines ---/);
	assert.deepEqual(armsOf(detail), ["test_first (suite.Case)", "test_second (suite.Other)"]);
	const many = failureDetail(Array.from({ length: 40 }, (_, i) => `FAIL: test_${i}`));
	assert.match(many, /10 more FAIL\/ERROR lines/);
	assert.equal(armsOf(many).length, 30);
});

test("native Node failure names are retained from spec and TAP reporters", () => {
	assert.deepEqual(armsOf(failureDetail(["✖ tests catch the bug (1.25ms)", "✖ failing tests:"])), [
		"tests catch the bug",
	]);
	assert.deepEqual(armsOf(failureDetail(["not ok 2 - rejects invalid state"])), ["rejects invalid state"]);
});

test("timed step reports the last line and respects permitted exit codes", async () => {
	const failure = await timedStep(process.cwd(), "fixture", [process.execPath, child, "fail"]);
	assert.equal(failure.ok, false);
	assert.match(failure.line, /fixture: FAILED rc 7 {2}failure/);
	const permitted = await timedStep(process.cwd(), "fixture", [process.execPath, child, "fail"], { okCodes: [7] });
	assert.equal(permitted.ok, true);
	assert.match(permitted.line, /fixture: ok {2}failure/);
});

test("a successful command without a test count fails when counting is required", async () => {
	const result = await timedStep(process.cwd(), "silent-test", [process.execPath, child, "echo", "not a test"], {
		needCount: true,
	});
	assert.equal(result.ok, false);
	assert.match(result.line, /reported no test count/);
});

test("real native Node tests satisfy the count guard", async () => {
	const result = await timedStep(process.cwd(), "native-test", [process.execPath, "--test", nodeTest], {
		needCount: true,
	});
	assert.equal(result.ok, true, JSON.stringify(result.process));
	assert.match(result.process.stdout, /tests 1/);
});

test("step timeout is a failed result with a measured duration", async () => {
	const result = await timedStep(process.cwd(), "slow", [process.execPath, child, "hold"], {
		timeoutSeconds: 0.1,
		killGraceMs: 10,
	});
	assert.equal(result.ok, false);
	assert.equal(result.process.timedOut, true);
	assert.match(result.line, /timed out after 0.1s/);
	assert.ok(result.elapsedSeconds >= 0);
});

test("step cancellation is not reported as a normal exit or timeout", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await timedStep(process.cwd(), "cancelled", [process.execPath, child, "hold"], {
		signal: controller.signal,
	});
	assert.equal(result.ok, false);
	assert.match(result.line, /aborted/);
});

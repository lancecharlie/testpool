import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { armsOf, counted, failureDetail, timedStep } from "../src/testpool/step.ts";

// Contract: counted/failure_detail/arms_of/timed_step in tools/testpool/suite.py.
const child = fileURLToPath(new URL("./fixtures/process_child.ts", import.meta.url));
const nodeTest = fileURLToPath(new URL("./fixtures/sample_node_test.ts", import.meta.url));

test("test counts accept original unittest/pytest and native Node summaries but reject zero and silence", () => {
	for (const output of ["Ran 6 tests in 0.1s", "Ran 1 test", "2 passed in 0.1s", "# tests 3", "ℹ tests 4"])
		assert.equal(counted(output), true, output);
	for (const output of ["", "OK", "Ran 0 tests", "0 passed", "# tests 0", "ℹ tests 0", "pretend Ran 3 tests"])
		assert.equal(counted(output), false, output);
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

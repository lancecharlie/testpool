import assert from "node:assert/strict";
import { test } from "node:test";
import { decideStep, type SuiteStep, selectSteps } from "../src/testpool/policy.ts";

// Contracts: _run_suite.decide and opts.only filtering in tools/testpool/suite.py.
const step: SuiteStep = {
	label: "test/a.ts",
	argv: ["node", "--test", "test/a.ts"],
	requiredFile: "test/a.ts",
	keyFiles: ["test/a.ts", "src/a.ts"],
	kind: "test",
};

test("missing required files fail even if the step is mandatory", () => {
	assert.deepEqual(decideStep(step, { requiredExists: false, key: "key", mustRun: [step.label] }), {
		verdict: "missing",
		info: "test/a.ts: FAILED, test/a.ts is absent from the previewed tree",
	});
});

test("must-run steps override both quick filtering and cached green", () => {
	const cached = { result: "clean", ts: "2000-01-01T00:00:00Z" };
	assert.deepEqual(
		decideStep(step, { requiredExists: true, key: "key", mustRun: [step.label], quick: true, changed: [], cached }),
		{ verdict: "run", info: "key" },
	);
	const classStep = { ...step, label: `${step.label}::Case` };
	assert.equal(
		decideStep(classStep, { requiredExists: true, key: "key", mustRun: [step.label], quick: true, changed: [] })
			.verdict,
		"run",
	);
});

test("quick mode omits unaffected tests but runs changed or unparseable closures", () => {
	assert.equal(
		decideStep(step, { requiredExists: true, key: "key", quick: true, changed: ["unrelated.ts"] }).verdict,
		"quick",
	);
	assert.equal(
		decideStep(step, { requiredExists: true, key: "key", quick: true, changed: ["src/a.ts"] }).verdict,
		"run",
	);
	assert.equal(
		decideStep({ ...step, keyFiles: null }, { requiredExists: true, key: null, quick: true, changed: [] }).verdict,
		"run",
	);
});

test("quick floor protects a step from quick filtering, but not from valid cached green", () => {
	assert.equal(
		decideStep(step, { requiredExists: true, key: "key", quick: true, changed: [], quickFloor: [step.label] })
			.verdict,
		"run",
	);
	assert.equal(
		decideStep(step, {
			requiredExists: true,
			key: "key",
			quick: true,
			changed: [],
			quickFloor: [step.label],
			cached: { result: "clean", ts: "t" },
		}).verdict,
		"skip",
	);
});

test("only the latest matching green result skips a keyed step, and full mode overrides it", () => {
	const options = { requiredExists: true, key: "key", cached: { result: "clean", ts: "time" } };
	assert.deepEqual(decideStep(step, options), { verdict: "skip", info: "cached green test/a.ts time" });
	assert.equal(decideStep(step, { ...options, full: true }).verdict, "run");
	assert.equal(decideStep(step, { ...options, key: null }).verdict, "run");
	assert.equal(decideStep(step, { ...options, cached: { result: "findings" } }).verdict, "run");
});

test("fixed, drift and table checks are never removed by quick selection", () => {
	for (const kind of ["fixed", "drift", "tables"] as const) {
		assert.equal(
			decideStep({ ...step, kind }, { requiredExists: true, key: null, quick: true, changed: [] }).verdict,
			"run",
		);
	}
});

test("the quick log suffix preserves the mandatory bare label", () => {
	const log = { ...step, kind: "fixed" as const, label: "log.py --self-test (core arms, LOG_NO_LOCAL=1)" };
	assert.equal(
		decideStep(log, {
			requiredExists: true,
			key: "key",
			mustRun: ["log.py --self-test"],
			cached: { result: "clean" },
		}).verdict,
		"run",
	);
});

test("catch-up selection keeps non-test steps and mandatory files while filtering other classes by their file", () => {
	const input = [
		step,
		{ ...step, label: "test/b.ts::Case" },
		{ ...step, label: "tool --self-test", kind: "self" as const },
	];
	assert.deepEqual(selectSteps(input, new Set(["test/b.ts"]), []), input.slice(1));
	assert.deepEqual(selectSteps(input, new Set(), ["test/a.ts"]), [input[0], input[2]]);
	assert.deepEqual(selectSteps(input, null, []), input);
});

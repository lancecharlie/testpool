import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	type ChangedLines,
	changedLinesOf,
	coverageOf,
	coverageSettings,
	coverageVerdict,
	measuredFiles,
	parseLcov,
} from "../src/testpool/coverage.ts";

// Scratch root: src/half.ts has 8 lines, the test calls only a(), so the runner reports 4 of 8 hit (50.00%).
const root = mkdtempSync(join(tmpdir(), "coverage-fx-"));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, "src/cli"), { recursive: true });
mkdirSync(join(root, "test"));
writeFileSync(
	join(root, "src/half.ts"),
	"export function a(x: number): number {\n\treturn x + 1;\n}\nexport function b(x: number): number {\n\tconst y = x - 1;\n\tconst z = y * 2;\n\treturn z;\n}\n",
);
writeFileSync(join(root, "src/cli/shell.ts"), "export const s = 1;\n");
writeFileSync(
	join(root, "test/half.test.ts"),
	'import { test } from "node:test";\nimport { a } from "../src/half.ts";\ntest("a", () => { a(1); });\n',
);
const S = { min: 80, exclude: ["src/cli/**"] };
const ALL: ChangedLines = new Map([["src/half.ts", new Set([1, 2, 3, 4, 5, 6, 7, 8])]]);

test("real runner on a half-covered file reports 50.00 and refuses under 80", () => {
	const m = coverageOf(["src/half.ts"], ["test/half.test.ts"], root, ALL);
	assert.ok("files" in m);
	assert.equal(m.files[0]?.whole?.toFixed(2), "50.00");
	assert.equal(m.files[0]?.changed?.toFixed(2), "50.00");
	const v = coverageVerdict(["src/half.ts"], ["test/half.test.ts"], root, S, ALL);
	assert.deepEqual(v.problems, ["src/half.ts changed lines 50.00% whole file 50.00% < 80"]);
	assert.equal(v.lowest, "src/half.ts changed lines 50.00% whole file 50.00%");
});

test("the same file passes at a threshold of 50", () => {
	const v = coverageVerdict(["src/half.ts"], ["test/half.test.ts"], root, { ...S, min: 50 }, ALL);
	assert.deepEqual(v.problems, []);
	assert.equal(v.lowest, "src/half.ts changed lines 50.00% whole file 50.00%");
});

test("exclude glob, test files and non-src paths are not measured", () => {
	assert.deepEqual(
		measuredFiles(["src/cli/shell.ts", "src/half.ts", "test/x.test.ts", "docs/a.md", "src/y.test.ts"], S.exclude),
		["src/half.ts"],
	);
	const v = coverageVerdict(["src/cli/shell.ts"], ["test/half.test.ts"], root, S, ALL);
	assert.deepEqual(v.problems, []);
	assert.equal(v.note, "no changed src file to measure");
});

test("threshold 0 skips the whole step", () => {
	let ran = false;
	const v = coverageVerdict(["src/half.ts"], ["test/half.test.ts"], root, { ...S, min: 0 }, ALL, () => {
		ran = true;
		return { files: [] };
	});
	assert.match(v.skipped ?? "", /coverage_min is 0/);
	assert.equal(ran, false);
});

test("a file the tests never load counts as 0.00; no test file refuses", () => {
	const lc = "SF:src/a.ts\nDA:1,1\nDA:2,0\nLH:1\nLF:2\nend_of_record\n";
	assert.deepEqual(parseLcov(lc, ["src/a.ts", "src/b.ts"], new Map([["src/a.ts", new Set([2])]])), [
		{ file: "src/a.ts", whole: 50, changed: 0 },
		{ file: "src/b.ts", whole: null, changed: null },
	]);
	const v = coverageVerdict(["src/half.ts"], [], root, S, ALL);
	assert.match(v.problems[0] ?? "", /^src\/half\.ts changed lines 0\.00% whole file 0\.00% < 80/);
});

test("a runner that writes no report is a problem, not green", () => {
	const v = coverageVerdict(["src/half.ts"], ["t"], root, S, ALL, () => ({ error: "boom" }));
	assert.deepEqual(v.problems, ["coverage: boom"]);
});

test("settings come from tests.json and reject a non-percentage", () => {
	assert.deepEqual(coverageSettings(), { min: 80, exclude: ["src/cli/**"] });
	assert.throws(() => coverageSettings((r) => (r.endsWith("min") ? 120 : [])), /not a percentage/);
});

// ticket 36b: the threshold is on the changed lines (lcov DA ∩ the diff's added/modified lines), whole-file % is shown.
// Numbers are written by hand from the fixture lcov, not computed the way coverage.ts computes them.
const LCOV_30 =
	"SF:src/old.ts\n" +
	Array.from({ length: 10 }, (_, i) => `DA:${i + 1},${i < 3 ? 1 : 0}`).join("\n") +
	"\nLH:3\nLF:10\nend_of_record\n";
const LCOV_95 =
	"SF:src/hot.ts\n" +
	Array.from({ length: 20 }, (_, i) => `DA:${i + 1},${i === 19 ? 0 : 1}`).join("\n") +
	"\nLH:19\nLF:20\nend_of_record\n";
const fromLcov =
	(text: string) => (files: readonly string[], _t: readonly string[], _r: string, lines: ChangedLines) => ({
		files: parseLcov(text, files, lines),
	});

test("whole file 30% and changed lines 100% passes with both numbers in the note", () => {
	const lines: ChangedLines = new Map([["src/old.ts", new Set([1, 2, 3])]]);
	const v = coverageVerdict(["src/old.ts"], ["t"], root, S, lines, fromLcov(LCOV_30));
	assert.deepEqual(v.problems, []);
	assert.equal(v.lowest, "src/old.ts changed lines 100.00% whole file 30.00%");
});

test("whole file 95% and changed lines 50% is refused and the reason says changed lines 50.00%", () => {
	const lines: ChangedLines = new Map([["src/hot.ts", new Set([19, 20])]]);
	const v = coverageVerdict(["src/hot.ts"], ["t"], root, S, lines, fromLcov(LCOV_95));
	assert.deepEqual(v.problems, ["src/hot.ts changed lines 50.00% whole file 95.00% < 80"]);
});

test("changed lines that are all non-executable (comments) are null and not compared", () => {
	const lines: ChangedLines = new Map([["src/old.ts", new Set([40, 41])]]);
	const [c] = parseLcov(LCOV_30, ["src/old.ts"], lines);
	assert.equal(c?.changed, null);
	assert.equal(c?.whole, 30);
	const v = coverageVerdict(["src/old.ts"], ["t"], root, S, lines, fromLcov(LCOV_30));
	assert.deepEqual(v.problems, []);
});

test("changedLinesOf: deleted lines are not in the set while modified and added lines are (new-side numbers)", () => {
	const d = mkdtempSync(join(tmpdir(), "coverage-diff-"));
	after(() => rmSync(d, { recursive: true, force: true }));
	const g = (...a: string[]) => {
		const p = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: d, encoding: "utf8" });
		assert.equal(p.status, 0, p.stderr);
	};
	mkdirSync(join(d, "src"));
	writeFileSync(join(d, "src/f.ts"), "a\nb\nc\nd\ne\n");
	writeFileSync(join(d, "src/gone.ts"), "x\ny\n");
	writeFileSync(join(d, "src/keep.ts"), "export const k = 1;\n");
	g("init", "-q", "-b", "main");
	g("add", "-A");
	g("commit", "-q", "-m", "init");
	g("checkout", "-q", "-b", "w");
	// delete b, modify d, append f; gone.ts loses a line only
	writeFileSync(join(d, "src/f.ts"), "a\nc\nD\ne\nf\n++ x\n"); // the added `++ x` reads `+++ x` in the diff
	writeFileSync(join(d, "src/gone.ts"), "x\n");
	g("mv", "src/keep.ts", "src/renamed.ts"); // a pure rename: the -U0 diff has no +++ line for it
	g("commit", "-q", "-am", "w");
	const m = changedLinesOf(d, "main...w");
	assert.ok(!("error" in m));
	assert.deepEqual([...(m.get("src/f.ts") ?? [])].sort(), [3, 5, 6]);
	assert.deepEqual([...m.keys()].sort(), ["src/f.ts", "src/gone.ts", "src/renamed.ts"]);
	assert.deepEqual([...(m.get("src/renamed.ts") ?? [0])], []);
	assert.deepEqual([...(m.get("src/gone.ts") ?? [])], []);
});

test("a measured file missing from the changed-line map is a named problem, not a silent pass", () => {
	const v = coverageVerdict(["src/old.ts"], ["t"], root, S, new Map(), fromLcov(LCOV_30));
	assert.deepEqual(v.problems, ["coverage: src/old.ts has no entry in the changed-line diff"]);
});

test("a file with no executable changed line is named in the note", () => {
	const lines: ChangedLines = new Map([["src/old.ts", new Set([40])]]);
	const v = coverageVerdict(["src/old.ts"], ["t"], root, S, lines, fromLcov(LCOV_30));
	assert.equal(v.note, "no executable changed line: src/old.ts");
});

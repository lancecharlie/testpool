import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { getConfig } from "../config/loader.ts";

// Line coverage of the src files a branch changes (ticket 36, plan review_loop_matt E3/E11: ECC asks for 80% each
// round). The numbers are the runner's own: node --test --experimental-test-coverage writes an lcov record per file
// (DA per executable line, LH/LF totals). Ticket 36b: the threshold applies to the changed lines only (the DA lines
// that the merge-base diff adds or modifies); the whole-file % is shown beside it, not compared. One verdict, called
// by `peer.ts --deliver` (the order's worktree) and land preflight (the merged tree), so the two cannot judge
// differently.

export type CoverageSettings = { min: number; exclude: string[] };
// ChangedLines: per file, the new-side line numbers a `git diff -U0` adds or modifies (deletions add none).
export type ChangedLines = Map<string, Set<number>>;
// whole: LH/LF of the file, null when it has no lcov record (never loaded); changed: hit/executable among the
// changed lines, null when the file has no record or none of its changed lines is executable.
export type FileCoverage = { file: string; whole: number | null; changed: number | null };
export type CoverageVerdict = { skipped?: string; problems: string[]; lowest?: string; note?: string };

const SRC_TS_RX = /^src\/.+\.ts$/;
export const COVERAGE_TEST_RX = /^test\/.+\.test\.ts$/;

// coverageSettings(): tests.json coverage_min and coverage_exclude through the config loader (source required there).
export function coverageSettings(read: (ref: string) => unknown = getConfig): CoverageSettings {
	const min = Number(read("tests.coverage_min"));
	const ex = read("tests.coverage_exclude");
	if (!Number.isFinite(min) || min < 0 || min > 100)
		throw new Error(`tests.json coverage_min is not a percentage: ${String(min)}`);
	return { min, exclude: Array.isArray(ex) ? ex.map(String) : [] };
}

// measuredFiles(): the changed paths that are measured: src/**/*.ts, not a test file, not under an exclude glob.
export function measuredFiles(changed: readonly string[], exclude: readonly string[]): string[] {
	return changed.filter(
		(p) => SRC_TS_RX.test(p) && !p.endsWith(".test.ts") && !exclude.some((g) => matchesGlob(p, g)),
	);
}

// changedLinesOf(): per file the added/modified line numbers of `git diff -U0 <range>` in root (hunk +c,d gives c..c+d-1).
export function changedLinesOf(root: string, range: string): ChangedLines | { error: string } {
	const r = spawnSync("git", ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", range], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (r.status !== 0) return { error: `git diff -U0 ${range} failed in ${root}: ${(r.stderr || "").trim()}` };
	const out: ChangedLines = new Map();
	let cur: Set<number> | null = null;
	let inHeader = false; // between `diff --git` and the file's first `@@`: only there is `+++ ` a path line
	for (const line of r.stdout.split("\n")) {
		if (line.startsWith("diff --git ")) {
			// every file in the diff gets an entry, even with no +++ line (pure rename, mode change, empty new file);
			// the b/ side names it, and a later +++ line, when there is one, replaces it with the same path
			const b = line.lastIndexOf(" b/");
			cur = b < 0 ? null : new Set();
			if (cur) out.set(line.slice(b + 3), cur);
			inHeader = true;
		} else if (inHeader && line.startsWith("+++ ")) {
			const path = line.slice(4).replace(/\t$/, ""); // git appends a TAB after a path that has a space
			cur = path === "/dev/null" ? null : new Set();
			if (cur) out.set(path.replace(/^b\//, ""), cur);
		} else if (line.startsWith("@@") && cur) {
			inHeader = false;
			const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
			if (!m) return { error: `unreadable hunk header in git diff ${range}: ${line}` };
			const start = Number(m[1]);
			const n = m[2] === undefined ? 1 : Number(m[2]);
			for (let k = 0; k < n; k++) cur.add(start + k);
		}
	}
	return out;
}

// parseLcov(): per file the whole-file % (LH/LF) and the changed-line % (DA lines ∩ `lines`) from lcov text.
export function parseLcov(text: string, files: readonly string[], lines: ChangedLines): FileCoverage[] {
	type Rec = { lh: number; lf: number; da: Map<number, number> };
	const seen = new Map<string, Rec>();
	let cur: Rec = { lh: 0, lf: 0, da: new Map() };
	let sf = "";
	for (const line of text.split("\n")) {
		if (line.startsWith("SF:")) [sf, cur] = [line.slice(3), { lh: 0, lf: 0, da: new Map() }];
		else if (line.startsWith("DA:")) {
			const [n, hits] = line.slice(3).split(",").map(Number);
			if (n !== undefined && hits !== undefined) cur.da.set(n, hits);
		} else if (line.startsWith("LH:")) cur.lh = Number(line.slice(3));
		else if (line.startsWith("LF:")) cur.lf = Number(line.slice(3));
		else if (line === "end_of_record" && sf) seen.set(sf, cur);
	}
	return files.map((file) => {
		const rec = seen.get(file);
		if (!rec) return { file, whole: null, changed: null };
		const exec = [...(lines.get(file) ?? [])].filter((n) => rec.da.has(n));
		const hit = exec.filter((n) => (rec.da.get(n) ?? 0) > 0).length;
		return {
			file,
			whole: rec.lf === 0 ? 100 : (rec.lh / rec.lf) * 100,
			changed: exec.length ? (hit / exec.length) * 100 : null,
		};
	});
}

// coverageOf(): run `tests` in `root` with coverage limited to `files`; each file's line %, or why it could not be read.
export function coverageOf(
	files: readonly string[],
	tests: readonly string[],
	root: string,
	changedLines: ChangedLines,
): { files: FileCoverage[] } | { error: string } {
	const td = mkdtempSync(join(tmpdir(), "coverage-"));
	const lcov = join(td, "c.lcov");
	try {
		const r = spawnSync(
			process.execPath,
			[
				"--test",
				"--experimental-test-coverage",
				...files.map((f) => `--test-coverage-include=${f}`),
				"--test-reporter=lcov",
				`--test-reporter-destination=${lcov}`,
				"--test-reporter=dot",
				"--test-reporter-destination=stdout",
				...tests,
			],
			// NODE_TEST_CONTEXT (set when the caller is itself under node --test) makes the child report to the parent
			// and skip its own reporters, so no lcov file would be written
			{ cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: withoutTestContext(process.env) },
		);
		let text: string;
		try {
			text = readFileSync(lcov, "utf8");
		} catch {
			return {
				error: `the runner wrote no lcov report (rc=${r.status}): ${(r.stderr || "").trim().split("\n")[0] ?? ""}`,
			};
		}
		return { files: parseLcov(text, files, changedLines) };
	} finally {
		rmSync(td, { recursive: true, force: true });
	}
}

function withoutTestContext(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out = { ...env };
	delete out.NODE_TEST_CONTEXT;
	return out;
}

const pctText = (pct: number | null) => (pct === null ? "0.00" : pct.toFixed(2));
// two(): `file changed lines xx.xx% whole file yy.yy%`; a file with no lcov record (never loaded) reads 0.00 for both.
const two = (c: FileCoverage) => `${c.file} changed lines ${pctText(c.changed)}% whole file ${pctText(c.whole)}%`;
// judged(): the % compared with min: a never-loaded file is 0, a loaded file with no executable changed line is null.
const judged = (c: FileCoverage) => (c.whole === null ? 0 : c.changed);

// coverageVerdict(): the shared judgement. min 0 skips; no measured file is green with a note; otherwise each file
// whose changed-line % (judged) is under min is one problem `two(c) < min`; files judged null are named in the note
// and not compared. `lowest` is two() of the lowest compared file.
export function coverageVerdict(
	changed: readonly string[],
	tests: readonly string[],
	root: string,
	settings: CoverageSettings,
	changedLines: ChangedLines,
	measure: typeof coverageOf = coverageOf,
): CoverageVerdict {
	if (settings.min === 0) return { skipped: "tests.json coverage_min is 0; coverage not measured", problems: [] };
	const files = measuredFiles(changed, settings.exclude);
	if (!files.length) return { problems: [], note: "no changed src file to measure" };
	if (!tests.length)
		return {
			problems: files.map(
				(f) => `${f} changed lines 0.00% whole file 0.00% < ${settings.min} (no test file to run)`,
			),
		};
	const noDiff = files.filter((f) => !changedLines.has(f));
	if (noDiff.length) return { problems: noDiff.map((f) => `coverage: ${f} has no entry in the changed-line diff`) };
	const m = measure(files, tests, root, changedLines);
	if ("error" in m) return { problems: [`coverage: ${m.error}`] };
	const compared = m.files.filter((c) => judged(c) !== null).sort((a, b) => (judged(a) ?? 0) - (judged(b) ?? 0));
	const problems = compared.filter((c) => (judged(c) ?? 0) < settings.min).map((c) => `${two(c)} < ${settings.min}`);
	const low = compared[0];
	const lowest = low ? two(low) : undefined;
	const nulls = m.files.filter((c) => judged(c) === null).map((c) => c.file);
	const notes = [
		lowest ? `lowest ${lowest}` : "",
		nulls.length ? `no executable changed line: ${nulls.join(", ")}` : "",
	];
	return { problems, lowest, note: notes.filter(Boolean).join("; ") || undefined };
}

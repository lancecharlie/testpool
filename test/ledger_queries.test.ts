import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { roundDecimal } from "../src/core/statistics.ts";
import { checkRows, lastElapsed, lastRow, medianElapsed } from "../src/ledger/queries.ts";

// Contracts: ledger.py check_rows/last_row/last_elapsed/median_elapsed, and Python round(float, digits).
test("ledger queries skip malformed lines, preserve order and select the latest matching check/note/blob", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-query-"));
	const path = join(directory, "checks.jsonl");
	try {
		await writeFile(
			path,
			[
				"not-json",
				"[]",
				"null",
				JSON.stringify({ check_id: "other", note: "x", blob: "b" }),
				JSON.stringify({ check_id: "suite_step", note: "x", blob: "b", result: "clean", elapsed: 10 }),
				JSON.stringify({ check_id: "suite_step", note: "x", blob: "different", result: "clean", elapsed: 20 }),
				JSON.stringify({ check_id: "suite_step", note: "x", blob: "b", result: "findings" }),
			].join("\n"),
		);
		assert.equal((await checkRows("suite_step", path)).length, 3);
		assert.equal((await lastRow("suite_step", "x", "b", path))?.result, "findings");
		assert.equal(await lastRow("suite_step", "x", "missing", path), null);
		assert.equal(await lastElapsed("suite_step", "x", path), 20);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("missing ledgers and absent elapsed values do not fabricate green results or timing data", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-query-"));
	try {
		const path = join(directory, "missing.jsonl");
		assert.deepEqual(await checkRows("x", path), []);
		assert.equal(await lastElapsed("x", "y", path), null);
		assert.equal(await medianElapsed("x", "y", path), null);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("class estimates require three readings and use the latest five elapsed values", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-query-"));
	try {
		const path = join(directory, "checks.jsonl");
		const row = (elapsed: number) => JSON.stringify({ check_id: "suite_step", note: "test.ts::Case", elapsed });
		await writeFile(path, [row(1), row(2)].join("\n"));
		assert.equal(await medianElapsed("suite_step", "test.ts::Case", path), null);
		await writeFile(path, [1, 2, 10, 20, 30, 40, 50].map(row).join("\n"));
		assert.equal(await medianElapsed("suite_step", "test.ts::Case", path), 30);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("numeric rounding follows Python's exact binary midpoint behavior", () => {
	assert.equal(roundDecimal(1.25, 1), 1.2);
	assert.equal(roundDecimal(1.35, 1), 1.4);
	assert.equal(roundDecimal(0.05, 1), 0.1);
	assert.equal(roundDecimal(2.675, 2), 2.67);
	assert.equal(roundDecimal(-1.25, 1), -1.2);
	assert.equal(roundDecimal(9.95, 1), 9.9);
	assert.equal(roundDecimal(2.5, 0), 2);
});

// Intentional difference: Python json.loads accepts NaN/Infinity tokens; JSON.parse rejects them, so such rows are skipped.
test("rows with non-standard NaN or Infinity tokens are skipped rather than parsed", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-query-"));
	try {
		const path = join(directory, "checks.jsonl");
		const row = (elapsed: string) => `{"check_id": "suite_step", "note": "n", "elapsed": ${elapsed}}`;
		await writeFile(path, [row("1"), row("NaN"), row("2"), row("Infinity"), row("3")].join("\n"));
		assert.equal((await checkRows("suite_step", path)).length, 3);
		assert.equal(await medianElapsed("suite_step", "n", path), 2);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

interface QueryFixture {
	queries: {
		fn: string;
		check: string;
		note?: string;
		blob?: string;
		min?: number;
		window?: number;
		value: unknown;
	}[];
}

// Expected values were computed once by ledger.py on fixtures/ledger_queries_input.jsonl (bad lines, U+2028 notes, missing blobs).
test("ledger queries over the fixture ledger equal the recorded Python results", async () => {
	const path = fileURLToPath(new URL("./fixtures/ledger_queries_input.jsonl", import.meta.url));
	const fixture = JSON.parse(
		await readFile(new URL("./fixtures/ledger_queries_python.json", import.meta.url), "utf8"),
	) as QueryFixture;
	for (const query of fixture.queries) {
		const note = query.note ?? "";
		let value: unknown;
		if (query.fn === "checkRows") value = (await checkRows(query.check, path)).length;
		else if (query.fn === "lastRow") value = (await lastRow(query.check, note, query.blob ?? "", path))?.i ?? null;
		else if (query.fn === "lastElapsed") value = await lastElapsed(query.check, note, path);
		else value = await medianElapsed(query.check, note, path, query.min, query.window);
		assert.deepEqual(value, query.value, JSON.stringify(query));
	}
	assert.equal(fixture.queries.length, 99);
});

// The substring prefilter in checkRows (ticket: faster empty land run, 3) skips a line unparsed only when it cannot match: a check_id
// written with a JSON escape still holds a backslash, and a check name JSON itself escapes falls back to parsing all.
test("checkRows finds rows whose check_id is escaped in the JSON text and checks with characters JSON escapes", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-query-"));
	const path = join(directory, "checks.jsonl");
	try {
		await writeFile(
			path,
			[
				'{"check_id": "\\u0073uite_step", "note": "escaped", "blob": "b"}',
				JSON.stringify({ check_id: "suite_step", note: "plain", blob: "b" }),
				JSON.stringify({ check_id: "other", note: "suite_step", blob: "b" }),
				'{"check_id": "quo\\"te", "note": "q", "blob": "b"}',
				'{"check_id": "caf\\u00e9", "note": "accent", "blob": "b"}',
			].join("\n"),
		);
		assert.deepEqual(
			(await checkRows("suite_step", path)).map((row) => row.note),
			["escaped", "plain"],
		);
		assert.deepEqual(
			(await checkRows('quo"te', path)).map((row) => row.note),
			["q"],
		);
		assert.deepEqual(
			(await checkRows("café", path)).map((row) => row.note),
			["accent"],
		);
		assert.deepEqual(await checkRows("", path), []);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

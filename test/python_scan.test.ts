import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { casScan, dataReaders, scanPython } from "../src/testpool/python_scan.ts";

// src/testpool/python_scan.ts asks tools/pyscan.py (standard library only) through one python3 process. The tools/*.py
// tests these arms used to read left with the Python face (ci ticket 13-17, an internal ruling), so each
// arm builds a scratch tree and runs the real scanner on it: no stub, the same python3 the suite uses.

const root = mkdtempSync(join(tmpdir(), "python-scan-"));
after(() => rmSync(root, { recursive: true, force: true }));
const put = (rel: string, text: string) => {
	mkdirSync(dirname(join(root, rel)), { recursive: true });
	writeFileSync(join(root, rel), text);
};
put("adhoc_jobs/config/landing.json", JSON.stringify({ tests: { value: ["pkg/test_*.py"] } }));
put("pkg/gates.py", "X = 1\n");
put(
	"pkg/test_land.py",
	"import unittest\nimport gates\nCFG = 'adhoc_jobs/config/landing.json'\nclass L(unittest.TestCase):\n    def test_a(self): pass\n",
);
put(
	"pkg/test_probe.py",
	[
		"import unittest",
		"class Lock(unittest.TestCase):",
		"    def test_l(self): pass",
		"class Slot(unittest.TestCase):",
		"    def test_s(self): pass",
		"class Pure(unittest.TestCase):",
		"    def test_one(self): pass",
		"    def test_two(self): pass",
		"    def helper(self): pass",
		"",
	].join("\n"),
);
put("docs/code_index.txt", "pkg/test_probe.py: F:x | R:pkg/notes.md | A:- | S:- @abc123 L9\n");
put("pkg/notes.md", "n\n");
put("pkg/broken.py", "def (\n");
process.env.DEP_GRAPH_CACHE_DIR = join(root, ".cache");

test("casScan: a changed module reaches the test that imports it and no data path is asked", () => {
	const s = casScan(root, ["pkg/gates.py"], []);
	assert.deepEqual(s.reached, ["pkg/test_land.py"]);
	assert.deepEqual(s.readers, []);
	assert.equal(s.blind, null);
	assert.deepEqual(s.orphans, []);
});

test("casScan: a data path that a test closure names has readers and is no orphan", () => {
	const s = casScan(root, ["adhoc_jobs/config/landing.json"], ["adhoc_jobs/config/landing.json"]);
	assert.deepEqual(s.readers, ["pkg/test_land.py"]);
	assert.deepEqual(s.orphans, []);
	for (const r of s.readers) assert.ok(s.reached.includes(r), r);
});

test("casScan: a data path no test names is an orphan", () => {
	const path = "pkg/no_such_data_file_8d1e.tsv";
	const s = casScan(root, [path], [path]);
	assert.deepEqual(s.orphans, [path]);
});

test("scanPython: closures (with the code_index R: row), the TestCase classes and the test methods", () => {
	const f = "pkg/test_probe.py";
	const s = scanPython(root, { closures: [f, "pkg/test_land.py"], classes: [f], methods: [f] });
	assert.deepEqual(s.closures[f], ["pkg/notes.md", f]);
	assert.deepEqual(s.closures["pkg/test_land.py"], ["pkg/gates.py", "pkg/test_land.py"]);
	assert.deepEqual(s.classes[f]?.classes, ["Lock", "Slot", "Pure"]);
	assert.deepEqual(s.methods[f]?.Pure?.[0], ["test_one", "test_two"]);
});

test("scanPython: a closure with a file that does not parse is null", () => {
	put("pkg/test_bad.py", "import broken\n");
	const s = scanPython(root, { closures: ["pkg/test_bad.py"], classes: [], methods: [] });
	assert.equal(s.closures["pkg/test_bad.py"], null);
});

test("dataReaders: the readers of a data path, given closures", () => {
	const s = dataReaders(root, { "pkg/test_land.py": ["pkg/test_land.py"] }, ["adhoc_jobs/config/landing.json"]);
	assert.deepEqual(s.readers, ["pkg/test_land.py"]);
	assert.equal(s.why, null);
});

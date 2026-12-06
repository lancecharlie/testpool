import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { functionsPart, type PyBlocks } from "../src/testpool/py_blocks.ts";

const HELPER = fileURLToPath(new URL("../src/testpool/pytest_plugin/testpool_blocks.py", import.meta.url));
const python = spawnSync("python3", ["--version"]).status === 0 ? "python3" : null;

// What the helper says about each source, in one process.
function fingerprints(sources: string[]): ((PyBlocks & { blob: string }) | null)[] {
	const dir = mkdtempSync(join(tmpdir(), "testpool-blocks-"));
	const files = sources.map((source, index) => {
		const file = join(dir, `m${index}.py`);
		writeFileSync(file, source);
		return file;
	});
	writeFileSync(join(dir, "request.json"), JSON.stringify({ files }));
	const p = spawnSync(python ?? "python3", [HELPER, join(dir, "request.json")], { encoding: "utf8" });
	assert.equal(p.status, 0, p.stderr);
	const out = JSON.parse(p.stdout) as { files: Record<string, (PyBlocks & { blob: string }) | null> };
	return files.map((file) => out.files[file] ?? null);
}

const BASE = `"""mod"""
X = 1
def f(a, b=2):
    """doc f"""
    def g():
        return 1
    return g() + a
class C:
    y = 3
    @property
    def x(self):
        return 1
    @x.setter
    def x(self, v):
        pass
if X:
    def h():
        return 0
else:
    def h():
        return 1
`;

describe("testpool_blocks.py fingerprints", { skip: !python }, () => {
	// which parts changed between BASE and each edit: "skeleton" and the qualnames whose body hash moved
	const changes = (edits: string[]) => {
		const [base, ...rest] = fingerprints([BASE, ...edits]);
		assert.ok(base);
		return rest.map((other) => {
			assert.ok(other);
			const names = new Set([...Object.keys(base.defs), ...Object.keys(other.defs)]);
			return [
				...(other.skeleton !== base.skeleton ? ["skeleton"] : []),
				...[...names].filter((n) => base.defs[n] !== other.defs[n]).sort(),
			];
		});
	};

	it("names functions as co_qualname does, with one block for defs that share a name", () => {
		const [base] = fingerprints([BASE]);
		assert.deepEqual(Object.keys(base?.defs ?? {}).sort(), ["C.x", "f", "f.<locals>.g", "h"]);
		assert.deepEqual(base?.classes, ["C"]);
	});

	it("a body edit moves only that function's block; headers, docstrings and class bodies are the skeleton", () => {
		assert.deepEqual(
			changes([
				BASE.replace("return g() + a", "return g() - a"),
				BASE.replace("return 1\n    return", "return 2\n    return"),
				BASE.replace("def x(self, v):\n        pass", "def x(self, v):\n        v"),
				BASE.replace("def h():\n        return 1", "def h():\n        return 2"),
				BASE.replace("b=2", "b=3"),
				BASE.replace("doc f", "doc F"),
				BASE.replace("y = 3", "y = 4"),
				BASE.replace("def g():", "async def g():"),
			]),
			[["f"], ["f.<locals>.g"], ["C.x"], ["h"], ["skeleton"], ["skeleton"], ["skeleton"], ["f"]],
		);
	});

	it("comments, blank lines and code moving down change nothing", () => {
		assert.deepEqual(changes([BASE.replace("X = 1", "X = 1  # note\n\n\n")]), [[]]);
	});

	it("a file that does not parse is null; the blob sha is git's", () => {
		const [broken, ok] = fingerprints(["def (:\n", "x = 1\n"]);
		assert.equal(broken, null);
		const git = spawnSync("git", ["hash-object", "--stdin"], { input: "x = 1\n", encoding: "utf8" });
		assert.equal(ok?.blob, git.stdout.trim());
	});
});

describe("functionsPart", () => {
	const blocks: PyBlocks = { skeleton: "s", defs: { f: "1", g: "2" }, classes: ["C"] };
	it("depends on the skeleton and the bodies that ran, not on others", () => {
		const part = functionsPart(blocks, ["f"]);
		assert.equal(functionsPart({ ...blocks, defs: { f: "1", g: "changed" } }, ["f"]), part);
		assert.notEqual(functionsPart({ ...blocks, defs: { f: "changed", g: "2" } }, ["f"]), part);
		assert.notEqual(functionsPart({ ...blocks, skeleton: "t" }, ["f"]), part);
		assert.equal(functionsPart(blocks, ["f", "f"]), part, "order and repeats do not matter");
	});
	it("a function that ran and is gone, or a class body, is part of the key", () => {
		assert.notEqual(functionsPart(blocks, ["f", "gone"]), functionsPart(blocks, ["f"]));
		assert.notEqual(functionsPart(blocks, ["C"]), functionsPart(blocks, []));
		assert.notEqual(functionsPart(blocks, ["gone"]), functionsPart({ ...blocks, defs: { gone: "1" } }, ["gone"]));
	});
});

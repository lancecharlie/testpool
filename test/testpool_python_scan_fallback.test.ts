import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPython } from "../src/core/tree_process.ts";
import { scanPython } from "../src/testpool/python_scan.ts";

// Ticket t01: the local fallback crashed with `spawnSync python3 ENOENT`, which Node also says when only the cwd is
// missing. The scan must run on a tree that exists, and a failure must say which of the two was missing.

const EMPTY = { closures: [], classes: [], methods: [] };

test("scanPython runs on an existing tree with python3 from PATH", () => {
	const wt = mkdtempSync(join(tmpdir(), "scan-fallback-"));
	try {
		assert.deepEqual(scanPython(wt, EMPTY), { closures: {}, classes: {}, methods: {} });
	} finally {
		rmSync(wt, { recursive: true, force: true });
	}
});

test("a missing tree is reported as a missing working directory, not a missing python3", () => {
	const wt = join(tmpdir(), "scan-fallback-gone-does-not-exist");
	assert.throws(
		() => scanPython(wt, EMPTY),
		(e: unknown) => e instanceof Error && e.message.includes(`the working directory ${wt} does not exist`),
	);
});

test("a missing executable is reported as not found on PATH", () => {
	const r = runPython(["-c", "1"], { env: { PATH: join(tmpdir(), "no-python-here") } });
	assert.ok(r.error);
	assert.match(r.error.message, /spawn python3: the executable python3 was not found on PATH/);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Expected file: suite_slot_scenarios.mjs against Python's suite_slot.py (record_fixtures.py suite_slot): status with
// held, free and missing slots and live, dead and junk waiter files; exit codes passed through (a signal as 256 - N);
// SUITE_SLOT_HELD and nesting; argument errors; waiting behind a held slot with --slot-name; grandchildren reaped;
// SIGTERM while running and while waiting; an unreadable landing.nice and a missing landing.suite_slots.
test(
	"suite_slot run and status equal Python's suite_slot.py scenario by scenario",
	{ skip: process.platform !== "darwin" },
	async () => {
		const expected = JSON.parse(
			await readFile(new URL("./fixtures/suite_slot_python.json", import.meta.url), "utf8"),
		) as Record<string, unknown>;
		const base = await realpath(await mkdtemp(join(tmpdir(), "context-suite-slot-")));
		try {
			await mkdir(join(base, "adhoc_jobs/config"), { recursive: true });
			const entry = fileURLToPath(new URL("./fixtures/suite_slot_entry.ts", import.meta.url));
			const driver = fileURLToPath(new URL("./fixtures/suite_slot_scenarios.mjs", import.meta.url));
			const done = spawnSync(process.execPath, [driver, base, "--", process.execPath, entry, base], {
				encoding: "utf8",
				timeout: 120_000,
			});
			assert.equal(done.status, 0, done.stderr);
			const actual = JSON.parse(done.stdout) as Record<string, unknown>;
			assert.deepEqual(Object.keys(actual), Object.keys(expected));
			for (const key of Object.keys(expected)) assert.deepEqual(actual[key], expected[key], key);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	},
);

// The recorded scenarios above were taken on macOS, so this is what other systems get.
test("slot run passes on a command's exit code, and status reads the slots", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "context-suite-slot-")));
	try {
		const cli = fileURLToPath(new URL("../src/cli/testpool.ts", import.meta.url));
		const env = { ...process.env, SUITE_SLOTS_DIR: base };
		const ran = spawnSync(process.execPath, [cli, "slot", "run", "--slot-name", "t", "--", "sh", "-c", "exit 7"], {
			encoding: "utf8",
			env,
		});
		assert.equal(ran.status, 7, ran.stderr);
		const status = spawnSync(process.execPath, [cli, "slot", "status"], { encoding: "utf8", env });
		assert.equal(status.status, 0, status.stderr);
		assert.match(status.stdout, /free|slot/i);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

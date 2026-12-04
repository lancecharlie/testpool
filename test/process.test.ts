import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runProcess } from "../src/core/process.ts";

const fixture = fileURLToPath(new URL("./fixtures/process_child.ts", import.meta.url));

const errorCode = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined);

// A pid is gone once kill -0 says ESRCH, once Linux reports it a zombie, or once its /proc entry vanished between the
// kill -0 and the read (reaped in that window: t65, ENOENT on /proc/<pid>/stat on the remote). Seams for the race arm.
async function descendantGone(
	pid: number,
	seams: { kill?: (pid: number) => void; readStat?: (pid: number) => Promise<string>; linux?: boolean } = {},
): Promise<boolean> {
	const kill = seams.kill ?? ((p: number) => process.kill(p, 0));
	const readStat = seams.readStat ?? ((p: number) => readFile(`/proc/${p}/stat`, "utf8"));
	try {
		kill(pid);
	} catch (error) {
		if (errorCode(error) === "ESRCH") return true;
		throw error;
	}
	if (!(seams.linux ?? process.platform === "linux")) return false;
	try {
		return /\) Z /.test(await readStat(pid));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return true;
		throw error;
	}
}

test("a descendant whose /proc entry vanishes between kill -0 and the read counts as gone", async () => {
	const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/proc/21886/stat'"), {
		code: "ENOENT",
	});
	const seams = {
		kill: () => {},
		readStat: async () => {
			throw enoent;
		},
		linux: true,
	};
	assert.equal(await descendantGone(21886, seams), true);
	assert.equal(await descendantGone(21886, { ...seams, readStat: async () => "21886 (node) S 1" }), false);
	assert.equal(await descendantGone(21886, { ...seams, readStat: async () => "21886 (node) Z 1" }), true);
	const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" });
	await assert.rejects(
		descendantGone(21886, {
			...seams,
			readStat: async () => {
				throw eacces;
			},
		}),
		{ code: "EACCES" },
	);
});

test("process runner captures each stream, exit status and literal argv without a shell", async () => {
	const result = await runProcess([process.execPath, fixture, "echo", "literal space; $(not-a-command)"]);
	assert.equal(result.exitCode, 0);
	assert.equal(result.stdout, "literal space; $(not-a-command)\n");
	assert.equal(result.stderr, "diagnostic\n");
	assert.equal(result.timedOut, false);
	assert.equal(result.aborted, false);
	assert.ok(result.elapsedSeconds >= 0);
});

test("process runner preserves nonzero exit codes", async () => {
	const result = await runProcess([process.execPath, fixture, "fail"]);
	assert.equal(result.exitCode, 7);
	assert.match(result.stderr, /failure/);
});

test("missing executables reject rather than looking like successful empty commands", async () => {
	await assert.rejects(runProcess(["context-infra-nonexistent-executable-fixture"]), { code: "ENOENT" });
});

test("timeout stops a long-running process and reports the timeout separately from exit status", async () => {
	const result = await runProcess([process.execPath, fixture, "hold"], { timeoutMs: 200, killGraceMs: 50 });
	assert.equal(result.timedOut, true);
	assert.equal(result.aborted, false);
	assert.notEqual(result.exitCode, 0);
});

test("a pre-aborted context starts no command", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await runProcess(["context-infra-nonexistent-executable-fixture"], { signal: controller.signal });
	assert.equal(result.aborted, true);
	assert.equal(result.exitCode, null);
});

test("process environment and working directory are scoped to the child", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-process-"));
	try {
		const result = await runProcess([process.execPath, fixture, "environment"], {
			cwd: directory,
			env: { ...process.env, MIGRATION_PROCESS_FIXTURE: "isolated" },
		});
		assert.equal(result.exitCode, 0);
		assert.equal(await readFile(join(directory, "environment.txt"), "utf8"), "isolated");
		assert.equal(process.env.MIGRATION_PROCESS_FIXTURE, undefined);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test(
	"abort terminates the process group even when a descendant ignores SIGTERM",
	{ skip: process.platform === "win32", timeout: 10_000 },
	async () => {
		const controller = new AbortController();
		let output = "";
		const result = await runProcess([process.execPath, fixture, "tree"], {
			signal: controller.signal,
			timeoutMs: 5_000,
			killGraceMs: 100,
			onStdout: (chunk) => {
				output += chunk;
				if (/descendant:\d+/.test(output)) controller.abort();
			},
		});
		assert.equal(result.aborted, true);
		assert.equal(result.timedOut, false);
		const pid = Number(/descendant:(\d+)/.exec(output)?.[1]);
		assert.ok(pid > 0, "the descendant must exist before cancellation is tested");
		let running = true;
		for (let attempt = 0; attempt < 100; attempt++) {
			if (await descendantGone(pid)) {
				running = false;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(running, false, "cancelled descendants must not continue running or keep captured pipes open");
	},
);

test(
	"a SIGKILLed owner takes its child's whole group with it (no orphans with ppid 1)",
	{ skip: process.platform === "win32", timeout: 15_000 },
	async () => {
		// 2026-12-04: two node --test children lived 240 h after the runner above them was gone. SIGKILL runs no
		// handler of the owner's, so only something outside the owner can end the group: the sentinel.
		const owner = spawn(process.execPath, [fixture, "owner"], { stdio: ["ignore", "pipe", "inherit"] });
		let output = "";
		const pid = await new Promise<number>((resolve, reject) => {
			owner.stdout.on("data", (chunk: Buffer) => {
				output += chunk.toString();
				const m = /descendant:(\d+)/.exec(output);
				if (m) resolve(Number(m[1]));
			});
			owner.on("exit", () => reject(new Error(`owner exited before the tree started: ${output}`)));
		});
		owner.kill("SIGKILL");
		let running = true;
		for (let attempt = 0; attempt < 250; attempt++) {
			if (await descendantGone(pid)) {
				running = false;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		if (running) process.kill(pid, "SIGKILL");
		assert.equal(running, false, "the descendant outlived its SIGKILLed owner by 5,000 ms");
	},
);

// testpool_slot_status and testpool_slot_run below the server: src/tools/slot.ts with a throwaway checkout for its
// config (landing.suite_slots, landing.nice), in this process, with a cancelled call standing for a cancelled request.
// Slots are held by a helper process that opens the slot files with O_EXLOCK, the lock flock(2) takes (macOS).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type Call, currentCall, runInCall } from "../src/core/call_context.ts";
import type { Outcome } from "../src/tools/outcome.ts";
import { slotRun, slotStatus } from "../src/tools/slot.ts";

const tree = realpathSync(mkdtempSync(join(tmpdir(), "testpool-slot-")));
after(() => rmSync(tree, { recursive: true, force: true }));
mkdirSync(join(tree, "adhoc_jobs/config"), { recursive: true });
const config = (landing: Record<string, unknown>) =>
	writeFileSync(
		join(tree, "adhoc_jobs/config/landing.json"),
		JSON.stringify(Object.fromEntries(Object.entries(landing).map(([k, v]) => [k, { value: v, source: "fixture" }]))),
	);
const BASE = { suite_slots: 2, nice: 5 };
config(BASE);
const { SUITE_SLOT_HELD: _, ...inherited } = process.env;
let n = 0;
const fresh = () => {
	const dir = join(tree, `slots${n++}`);
	mkdirSync(join(dir, "waiters"), { recursive: true });
	return dir;
};
const envOf = (dir: string, extra: NodeJS.ProcessEnv = {}) => ({ ...inherited, SUITE_SLOTS_DIR: dir, ...extra });
const sleepMs = (ms: number) => new Promise((done) => setTimeout(done, ms));
const aliveText = (pid: string) => {
	try {
		process.kill(Number(pid), 0);
		return "alive";
	} catch (error) {
		return (error as { code?: string }).code === "EPERM" ? "alive" : "dead";
	}
};
const deadPid = () => spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
// The niceness a command reports, as the increment over this process's own.
const PS_NICE = 'echo held=$SUITE_SLOT_HELD nice=$(ps -o nice= -p $$ | tr -d " ")';
const niceOf = (line: string | undefined) => Number(/nice=(-?\d+)/.exec(line ?? "")?.[1]) - getPriority();

// One call: what it printed, line by line, and a way to cancel it.
function call(body: () => Promise<Outcome>) {
	const controller = new AbortController();
	const lines: string[] = [];
	const c: Call = { signal: controller.signal, line: (_s, text) => lines.push(text), log: null };
	// the tools print through process.stdout and stderr; collect this call's lines as the server's routing would, and
	// pass everything else (the test reporter's own output above all) straight through
	const out = process.stdout.write;
	const err = process.stderr.write;
	const route = (stream: NodeJS.WriteStream, real: typeof process.stdout.write) =>
		((chunk: string | Uint8Array, ...rest: unknown[]) => {
			// biome-ignore lint/suspicious/noExplicitAny: forwarding the overloads as they came
			if (currentCall() !== c) return (real as any).call(stream, chunk, ...rest);
			lines.push(...String(chunk).split("\n").filter(Boolean));
			return true;
		}) as typeof process.stdout.write;
	process.stdout.write = route(process.stdout, out);
	process.stderr.write = route(process.stderr, err);
	const done = runInCall(c, body).finally(() => {
		process.stdout.write = out;
		process.stderr.write = err;
	});
	return { done, lines, cancel: () => controller.abort() };
}
const run = (dir: string, command: string[], extra: { env?: NodeJS.ProcessEnv; name?: string } = {}) =>
	call(() =>
		slotRun(command, {
			cwd: tree,
			repo: tree,
			env: envOf(dir, extra.env),
			...(extra.name ? { name: extra.name } : {}),
		}),
	);
// biome-ignore lint/suspicious/noExplicitAny: tests read loosely shaped values
const status = (dir: string) => slotStatus(envOf(dir), tree).value as Record<string, any>;

// A process holding the given slot files (its pid written as a holder writes it) until killed.
async function holder(dir: string, slots: string[]) {
	const code = `const fs=require("fs");const fds=${JSON.stringify(slots)}.map((s)=>{const fd=fs.openSync(require("path").join(${JSON.stringify(dir)},s),fs.constants.O_RDWR|fs.constants.O_CREAT|0x20|0x4,0o644);fs.ftruncateSync(fd,0);fs.writeSync(fd,String(process.pid));return fd;});process.stdout.write("ready\\n");setInterval(()=>{},1000);`;
	const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
	await new Promise((resolve) => child.stdout.once("data", resolve));
	return child;
}
const macOnly = { skip: process.platform !== "darwin" };

describe("suite slots", () => {
	it("status: every slot free", () => {
		assert.deepEqual(status(fresh()), {
			directory: join(tree, `slots${n - 1}`),
			slots: 2,
			in_use: 0,
			holders: [null, null],
			waiting: [],
		});
	});

	it("status: a held slot, a stale slot file, and live, dead and junk waiter files", macOnly, async () => {
		const dir = fresh();
		const h = await holder(dir, ["slot0"]);
		try {
			writeFileSync(join(dir, "slot1"), "123");
			const gone = deadPid();
			for (const name of [String(h.pid), gone, "abc", "77.tmp"]) writeFileSync(join(dir, "waiters", name), "1");
			config({ ...BASE, suite_slots: 3 });
			const got = status(dir);
			config(BASE);
			assert.deepEqual(
				[got.slots, got.in_use, got.holders, got.waiting],
				[3, 1, [String(h.pid), null, null], [h.pid]],
			);
			// the dead pid's file is removed, files not named by a pid are left alone
			assert.deepEqual(readdirSync(join(dir, "waiters")).sort(), ["77.tmp", String(h.pid), "abc"].sort());
		} finally {
			h.kill("SIGKILL");
		}
	});

	it("run: passes the exit code, sets SUITE_SLOT_HELD, runs under landing.nice, frees the slot", async () => {
		const dir = fresh();
		const r = run(dir, ["sh", "-c", `${PS_NICE}; exit 7`]);
		const got = await r.done;
		assert.equal(got.code, 7);
		const line = r.lines.find((l) => l.startsWith("held="));
		assert.match(line ?? "", /^held=1 /);
		assert.equal(niceOf(line), 5);
		assert.equal(status(dir).in_use, 0);
	});

	it("run: a command killed by signal N exits 256 - N", async () => {
		assert.equal((await run(fresh(), ["sh", "-c", "kill -9 $$"]).done).code, 247);
	});

	it("run: under a held slot it does not queue, even with every slot taken", macOnly, async () => {
		const dir = fresh();
		const h = await holder(dir, ["slot0", "slot1"]);
		try {
			const r = run(dir, ["sh", "-c", PS_NICE], { env: { SUITE_SLOT_HELD: "1" } });
			assert.equal((await r.done).code, 0);
			assert.equal(niceOf(r.lines.find((l) => l.startsWith("held="))), 5);
			assert.deepEqual(readdirSync(join(dir, "waiters")), []);
		} finally {
			h.kill("SIGKILL");
		}
	});

	it("run: waits for a slot, says so with its name, and leaves no waiter file", macOnly, async () => {
		const dir = fresh();
		const h = await holder(dir, ["slot0", "slot1"]);
		writeFileSync(join(dir, "waiters", String(h.pid)), "1");
		const r = run(dir, ["sh", "-c", "echo ran"], { name: "nm" });
		await sleepMs(1500);
		const during = readdirSync(join(dir, "waiters")).length;
		h.kill("SIGKILL");
		const got = await r.done;
		assert.equal(got.code, 0);
		assert.equal(during, 2);
		assert.ok(r.lines.includes("ran"));
		assert.ok(
			r.lines.some((l) => /^waiting for a slot: nm 0 s, 3 ahead$/.test(l)),
			r.lines.join("\n"),
		);
		assert.deepEqual(readdirSync(join(dir, "waiters")), [String(h.pid)]);
	});

	it("run: reaps what the command left running in the background", async () => {
		const file = join(tree, "grandchild.pid");
		const r = run(fresh(), ["sh", "-c", `sleep 30 >/dev/null 2>&1 & echo $! > ${file}`]);
		assert.equal((await r.done).code, 0);
		await sleepMs(200);
		assert.equal(aliveText(readFileSync(file, "utf8").trim()), "dead");
	});

	it("run: cancelled while running, it stops the command and its children and frees the slot (143)", async () => {
		const dir = fresh();
		const file = join(tree, "child.pid");
		rmSync(file, { force: true });
		// a longer pid left in the slot file: the taker truncates before writing its own
		writeFileSync(join(dir, "slot0"), "99999999999999");
		const r = run(dir, ["sh", "-c", `echo $$ > ${file}; sleep 30 >/dev/null 2>&1 & echo $! >> ${file}; sleep 30`]);
		while (!existsSync(file) || readFileSync(file, "utf8").trim().split("\n").length < 2) await sleepMs(50);
		const holding = status(dir);
		assert.deepEqual([holding.in_use, holding.holders[0]], [1, String(process.pid)]);
		r.cancel();
		assert.equal((await r.done).code, 143);
		await sleepMs(200);
		assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map(aliveText), ["dead", "dead"]);
		assert.equal(status(dir).in_use, 0);
	});

	it("run: cancelled while waiting, it runs nothing and leaves no waiter file (143)", macOnly, async () => {
		const dir = fresh();
		const h = await holder(dir, ["slot0", "slot1"]);
		try {
			const mark = join(tree, "never-ran");
			const r = run(dir, ["touch", mark]);
			await sleepMs(1500);
			r.cancel();
			assert.equal((await r.done).code, 143);
			assert.ok(
				r.lines.some((l) => /^waiting for a slot: touch 0 s, 2 ahead$/.test(l)),
				r.lines.join("\n"),
			);
			assert.equal(existsSync(mark), false);
			assert.deepEqual(readdirSync(join(dir, "waiters")), []);
		} finally {
			h.kill("SIGKILL");
		}
	});

	it("an unreadable landing.nice runs without nice and says so; missing landing.suite_slots is exit 1", async () => {
		config({ ...BASE, nice: "x" });
		try {
			const r = run(fresh(), ["sh", "-c", PS_NICE]);
			assert.equal((await r.done).code, 0);
			assert.equal(niceOf(r.lines.find((l) => l.startsWith("held="))), 0);
			assert.ok(
				r.lines.some((l) => /landing\.nice unreadable/.test(l)),
				r.lines.join("\n"),
			);
			config({ nice: 5 });
			const missing = call(async () => slotStatus(envOf(fresh()), tree));
			assert.equal((await missing.done).code, 1);
			assert.ok(
				missing.lines.some((l) => /no key 'suite_slots'/.test(l)),
				missing.lines.join("\n"),
			);
			const ran = run(fresh(), ["true"]);
			const got = await ran.done;
			assert.equal(got.code, 1);
			assert.ok(
				ran.lines.some((l) => /suite_slots/.test(l)),
				ran.lines.join("\n"),
			);
		} finally {
			config(BASE);
		}
	});
});

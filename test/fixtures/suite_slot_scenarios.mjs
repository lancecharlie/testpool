// The suite_slot fixture: the same scenarios against `<prefix…> <args>`, where the prefix is Python's suite_slot.py or
// the port's entry. argv: <tree> -- <prefix…>; <tree> holds adhoc_jobs/config/landing.json (rewritten per scenario).
// Slots are held by a helper process that opens the slot files with O_EXLOCK (macOS), the lock flock(2) takes, so the
// same helper blocks Python and the port. Prints one JSON object: per scenario, status, stdout and what it checks.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
import { join } from "node:path";

const [tree, dash, ...prefix] = process.argv.slice(2);
if (!tree || dash !== "--" || !prefix.length) throw new Error("usage: suite_slot_scenarios.mjs <tree> -- <prefix…>");
const sleepMs = (ms) => new Promise((done) => setTimeout(done, ms));
const config = (landing) =>
	writeFileSync(
		join(tree, "adhoc_jobs/config/landing.json"),
		JSON.stringify(Object.fromEntries(Object.entries(landing).map(([k, v]) => [k, { value: v, source: "fixture" }]))),
	);
const { SUITE_SLOT_HELD: _, ...inherited } = process.env;
let n = 0;
const fresh = () => {
	const dir = join(tree, `slots${n++}`);
	mkdirSync(join(dir, "waiters"), { recursive: true });
	return dir;
};
// Niceness as the increment over this driver's own (the session running the fixture may itself run under nice).
const baseNice = getPriority();
const norm = (text, extra = {}) => {
	let out = text.replaceAll(tree, "<base>").replace(/nice=(-?\d+)/g, (_, v) => `nice=+${Number(v) - baseNice}`);
	for (const [from, to] of Object.entries(extra)) out = out.replaceAll(from, to);
	return out;
};
const run = (args, dir, env = {}) =>
	spawnSync(prefix[0], [...prefix.slice(1), ...args], {
		env: { ...inherited, SUITE_SLOTS_DIR: dir, ...env },
		encoding: "utf8",
		cwd: tree,
	});
const start = (args, dir) => {
	const child = spawn(prefix[0], [...prefix.slice(1), ...args], {
		env: { ...inherited, SUITE_SLOTS_DIR: dir },
		cwd: tree,
	});
	let stdout = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	const done = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
	return { child, done, stdout: () => stdout };
};
// A process holding the given slot files (pid written as Python's holder writes it) until killed.
async function holder(dir, slots) {
	const code = `const fs=require("fs");const fds=${JSON.stringify(slots)}.map((s)=>{const fd=fs.openSync(require("path").join(${JSON.stringify(dir)},s),fs.constants.O_RDWR|fs.constants.O_CREAT|0x20|0x4,0o644);fs.ftruncateSync(fd,0);fs.writeSync(fd,String(process.pid));return fd;});process.stdout.write("ready\\n");setInterval(()=>{},1000);`;
	const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
	await new Promise((resolve) => child.stdout.once("data", resolve));
	return child;
}
const dead = () => {
	const p = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" });
	return p.stdout.trim();
};
const aliveText = (pid) => {
	try {
		process.kill(Number(pid), 0);
		return "alive";
	} catch (error) {
		return error.code === "EPERM" ? "alive" : "dead";
	}
};
const PS_NICE = 'echo held=$SUITE_SLOT_HELD nice=$(ps -o nice= -p $$ | tr -d " ")';
const out = {};
const base = { suite_slots: 2, nice: 5 };
config(base);

{
	const dir = fresh();
	const r = run(["status"], dir);
	out.status_empty = { status: r.status, stdout: r.stdout };
}
{
	const dir = fresh();
	const h = await holder(dir, ["slot0"]);
	writeFileSync(join(dir, "slot1"), "123");
	const gone = dead();
	for (const name of [String(h.pid), gone, "abc", "77.tmp"]) writeFileSync(join(dir, "waiters", name), "1");
	config({ ...base, suite_slots: 3 });
	const r = run(["status"], dir);
	config(base);
	out.status_held = {
		status: r.status,
		stdout: norm(r.stdout, { [String(h.pid)]: "<holder>" }),
		waiters_left: readdirSync(join(dir, "waiters"))
			.map((name) => (name === String(h.pid) ? "<holder>" : name === gone ? "<dead>" : name))
			.sort(),
	};
	h.kill("SIGKILL");
}
{
	const dir = fresh();
	const r = run(["run", "--", "sh", "-c", `${PS_NICE}; exit 7`], dir);
	const s = run(["status"], dir);
	out.run_exit_code = { status: r.status, stdout: norm(r.stdout), after: s.stdout };
}
{
	const r = run(["run", "sh", "-c", "kill -9 $$"], fresh());
	out.run_killed_by_signal = { status: r.status, stdout: r.stdout };
}
{
	const dir = fresh();
	const h = await holder(dir, ["slot0", "slot1"]);
	const r = run(["run", "--", "sh", "-c", PS_NICE], dir, { SUITE_SLOT_HELD: "1" });
	out.run_held_skips_the_slot = {
		status: r.status,
		stdout: norm(r.stdout),
		waiters: readdirSync(join(dir, "waiters")),
	};
	h.kill("SIGKILL");
}
{
	const r = run(["run", "--", ...prefix, "run", "--", "sh", "-c", PS_NICE], fresh());
	out.run_nested = { status: r.status, stdout: norm(r.stdout) };
}
for (const [name, args] of [
	["no_subcommand", []],
	["run_without_command", ["run"]],
	["run_dash_only", ["run", "--"]],
	["bad_subcommand", ["bogus"]],
	["slot_name_without_value", ["run", "--slot-name"]],
]) {
	const r = run(args, fresh());
	out[name] = { status: r.status, stdout: r.stdout };
}
{
	const dir = fresh();
	const h = await holder(dir, ["slot0", "slot1"]);
	writeFileSync(join(dir, "waiters", String(h.pid)), "1");
	const waiting = start(["run", "--slot-name", "nm", "--", "sh", "-c", "echo ran"], dir);
	await sleepMs(1500);
	const during = readdirSync(join(dir, "waiters")).length;
	h.kill("SIGKILL");
	const { code } = await waiting.done;
	out.run_waits_for_a_slot = {
		status: code,
		// sorted: Python's stdout is block-buffered into a pipe, so its waiting line lands after the child's output
		stdout: waiting.stdout().split("\n").sort().join("\n"),
		waiter_files_while_waiting: during,
		waiters_after: readdirSync(join(dir, "waiters")).map((name) => (name === String(h.pid) ? "<holder>" : name)),
	};
}
{
	const dir = fresh();
	const file = join(tree, "grandchild.pid");
	const r = run(["run", "--", "sh", "-c", `sleep 30 >/dev/null 2>&1 & echo $! > ${file}`], dir);
	await sleepMs(200);
	out.run_reaps_grandchildren = { status: r.status, grandchild: aliveText(readFileSync(file, "utf8").trim()) };
}
{
	const dir = fresh();
	const file = join(tree, "child.pid");
	rmSync(file, { force: true });
	// A longer pid left in the slot file: the taker truncates before writing its own (review 35 S2).
	writeFileSync(join(dir, "slot0"), "99999999999999");
	const running = start(
		["run", "--", "sh", "-c", `echo $$ > ${file}; sleep 30 >/dev/null 2>&1 & echo $! >> ${file}; sleep 30`],
		dir,
	);
	while (!existsSync(file) || readFileSync(file, "utf8").trim().split("\n").length < 2) await sleepMs(50);
	const holding = run(["status"], dir);
	await sleepMs(300);
	running.child.kill("SIGTERM");
	const { code, signal } = await running.done;
	await sleepMs(200);
	const s = run(["status"], dir);
	out.sigterm_while_running = {
		status: code,
		signal,
		children: readFileSync(file, "utf8").trim().split("\n").map(aliveText),
		after: s.stdout,
		while_running: norm(holding.stdout, { [String(running.child.pid)]: "<runner>" }),
	};
}
{
	const dir = fresh();
	const h = await holder(dir, ["slot0", "slot1"]);
	const waiting = start(["run", "--", "true"], dir);
	await sleepMs(1500);
	waiting.child.kill("SIGTERM");
	const { code, signal } = await waiting.done;
	h.kill("SIGKILL");
	out.sigterm_while_waiting = {
		status: code,
		signal,
		stdout: waiting.stdout(),
		waiters_after: readdirSync(join(dir, "waiters")),
	};
}
{
	config({ ...base, nice: "x" });
	const r = run(["run", "--", "sh", "-c", PS_NICE], fresh());
	out.nice_unreadable = { status: r.status, stdout: norm(r.stdout), stderr: r.stderr };
	config({ nice: 5 });
	const s = run(["status"], fresh());
	out.slots_missing = { status: s.status, stdout: s.stdout, stderr: norm(s.stderr) };
	config(base);
}
process.stdout.write(`${JSON.stringify(out)}\n`);

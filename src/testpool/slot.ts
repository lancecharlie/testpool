import { spawnSync } from "node:child_process";
import {
	closeSync,
	constants,
	existsSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { configDirectoriesOf, getConfig } from "../config/loader.ts";
import { pathJoinLikePython } from "../core/python_path.ts";
import { pythonError, pythonInt, pythonRepr, pythonStrip, pythonTypeName } from "../core/python_text.ts";

// tools/suite_slot.py: a machine-wide semaphore on how many test suites run at once (an internal ruling).
// Slots are files under ~/.local/share/testpool/suite_slots/ (or $SUITE_SLOTS_DIR), `landing.suite_slots` of them,
// each guarded by an exclusive lock that dies with its process. Python takes it with flock(2); the port opens the file
// with O_EXLOCK|O_NONBLOCK, which on macOS takes the same flock lock atomically with the open, so Python and port holders
// exclude each other. Linux has no O_EXLOCK: there openLocked() hands the fd to flock(1), the same flock lock.

export const WAIT_SAY_S = 30;
export const POLL_S = 1.0;
export const HELD_ENV = "SUITE_SLOT_HELD";
// <sys/fcntl.h> on Darwin.
const O_EXLOCK = 0x20;

export class SlotConfigExit extends Error {}

// The exclusive-lock open shared by the slot files, land.lock and the remote `up` lock (one implementation, T10).
// Every holder takes flock(2) on the lock file's open file description, so Python's fcntl.flock and TS exclude each other
// on both platforms; the lock dies with the fd (closed, or the process gone).
// darwin: O_EXLOCK on the open itself takes that flock atomically with the open.
// elsewhere (the Linux remote suite runner, Ubuntu 24.04, util-linux /usr/bin/flock): Node has no flock(2), so the fd is
// opened here and handed to `flock -n 3` (`flock 3` when waiting) as fd 3. The lock sits on the shared open file description,
// so it stays with this process's fd after the child exits. flock exit 1 is "busy"; a missing flock binary is an infra error.
// A busy lock throws an EWOULDBLOCK-coded error (as O_NONBLOCK does).
export type FlockRun = (argv: readonly string[], fd: number) => { status: number | null; error?: Error };

export const lockSeams: { platform: () => NodeJS.Platform; runFlock: FlockRun } = {
	platform: () => process.platform,
	runFlock: (argv, fd) => {
		const r = spawnSync(argv[0] ?? "flock", argv.slice(1), { stdio: ["ignore", "ignore", "pipe", fd] });
		return r.error ? { status: r.status, error: r.error } : { status: r.status };
	},
};

function wouldBlock(path: string): Error {
	return Object.assign(new Error(`EWOULDBLOCK: lock held: ${path}`), { code: "EWOULDBLOCK" });
}

// flock(1)'s argv for fd 3: -n fails at once with exit 1 when another holder has it.
export const flockArgv = (wait: boolean): string[] => (wait ? ["flock", "3"] : ["flock", "-n", "3"]);

function flockFd(path: string, fd: number, wait: boolean): void {
	const r = lockSeams.runFlock(flockArgv(wait), fd);
	if (r.error && errorCode(r.error) === "ENOENT")
		throw new Error(
			`lock ${path}: flock(1) not found; this platform needs util-linux flock to take the lock (infra)`,
		);
	if (r.error) throw r.error;
	if (r.status === 0) return;
	if (r.status === 1 && !wait) throw wouldBlock(path);
	throw new Error(`lock ${path}: flock(1) exited ${r.status} (infra)`);
}

export function openLocked(path: string, flags: number, mode = 0o644, opts: { wait?: boolean } = {}): number {
	if (lockSeams.platform() === "darwin")
		return openSync(path, flags | O_EXLOCK | (opts.wait ? 0 : constants.O_NONBLOCK), mode);
	const fd = openSync(path, flags, mode);
	try {
		flockFd(path, fd, opts.wait ?? false);
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	return fd;
}

export const errorCode = (error: unknown) =>
	error !== null && typeof error === "object" && "code" in error ? String(error.code) : "";

// _cfg(): a value from the checkout's adhoc_jobs/config; a ConfigError exits with its message.
export function slotConfig(repo: string, reference: string): unknown {
	try {
		return getConfig(reference, configDirectoriesOf(repo));
	} catch (error) {
		throw new SlotConfigExit(error instanceof Error ? error.message : String(error));
	}
}

// int(value) as Python: ValueError for a non-numeric string, TypeError for other non-numbers.
export function pythonIntOf(value: unknown): number {
	if (typeof value === "boolean") return Number(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value))
			throw pythonError(Number.isNaN(value) ? "ValueError" : "OverflowError", "cannot convert float to integer");
		return Math.trunc(value);
	}
	if (typeof value === "string") {
		const n = pythonInt(value);
		if (n === null) throw pythonError("ValueError", `invalid literal for int() with base 10: ${pythonRepr(value)}`);
		return Number(n);
	}
	throw new TypeError(
		`int() argument must be a string, a bytes-like object or a real number, not '${pythonTypeName(value)}'`,
	);
}

export const slotsConfig = (repo: string) => pythonIntOf(slotConfig(repo, "landing.suite_slots"));

export function slotsDir(env: NodeJS.ProcessEnv): string {
	const directory =
		env.SUITE_SLOTS_DIR || pathJoinLikePython(env.HOME ?? homedir(), ".local/share/testpool/suite_slots");
	mkdirSync(pathJoinLikePython(directory, "waiters"), { recursive: true });
	return directory;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

function holderPid(file: string): string {
	try {
		return pythonStrip(readFileSync(file, "utf8")) || "?";
	} catch {
		return "?";
	}
}

// _try_take(): the open fd holding slot file `file`, or null when another process holds it.
function tryTake(file: string): number | null {
	let fd: number;
	try {
		fd = openLocked(file, constants.O_RDWR | constants.O_CREAT, 0o644);
	} catch (error) {
		if (errorCode(error) === "EAGAIN" || errorCode(error) === "EWOULDBLOCK") return null;
		throw error;
	}
	ftruncateSync(fd, 0);
	writeSync(fd, String(process.pid));
	return fd;
}

// _live_waiter_files(): waiter files named by a live pid; stale ones are removed.
function liveWaiterFiles(directory: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(pathJoinLikePython(directory, "waiters"))) {
		if (!/^\d+$/.test(name)) continue;
		const file = pathJoinLikePython(directory, "waiters", name);
		if (alive(Number(name))) out.push(file);
		else rmSync(file, { force: true });
	}
	return out;
}

export const waiters = (directory: string): number[] =>
	liveWaiterFiles(directory)
		.map((file) => Number(file.slice(file.lastIndexOf("/") + 1)))
		.sort((a, b) => a - b);

// holders(): per slot, the holder's pid as written in its file, or null when free.
export function holders(directory: string, n: number): (string | null)[] {
	const out: (string | null)[] = [];
	for (let i = 0; i < n; i++) {
		const file = pathJoinLikePython(directory, `slot${i}`);
		if (!existsSync(file)) {
			out.push(null);
			continue;
		}
		try {
			closeSync(openLocked(file, constants.O_RDWR));
			out.push(null);
		} catch (error) {
			if (errorCode(error) !== "EAGAIN" && errorCode(error) !== "EWOULDBLOCK") throw error;
			out.push(holderPid(file));
		}
	}
	return out;
}

function writeWaiter(me: string, began: number): void {
	const tmp = `${me}.tmp`;
	writeFileSync(tmp, String(began));
	renameSync(tmp, me);
}

function earlierWaiters(directory: string, began: number, me: string): number {
	let n = 0;
	for (const file of liveWaiterFiles(directory)) {
		if (file === me) continue;
		try {
			const text = readFileSync(file, "utf8");
			const at = text ? Number(pythonStrip(text)) : 0;
			if (!Number.isNaN(at) && at < began) n++;
		} catch {
			/* OSError: not counted */
		}
	}
	return n;
}

export interface SlotOptions {
	repo: string;
	env: NodeJS.ProcessEnv;
	n?: number;
	say?: (line: string) => void;
	pollS?: number;
	sayEveryS?: number;
	name?: string;
	signal?: AbortSignal;
}

// slot(): hold one of n machine-wide suite slots while `body` runs; wait (saying so every sayEveryS) until one is
// free. A process started under a held slot ($SUITE_SLOT_HELD) does not queue behind its own parent. Aborting the
// signal while waiting stops the wait; the waiter file and the slot are released either way.
export async function withSlot<T>(options: SlotOptions, body: () => Promise<T>): Promise<T> {
	if (options.env[HELD_ENV]) return body();
	const n = options.n ?? slotsConfig(options.repo);
	const directory = slotsDir(options.env);
	const me = pathJoinLikePython(directory, "waiters", String(process.pid));
	const say = options.say ?? ((line: string) => process.stdout.write(`${line}\n`));
	const pollMs = (options.pollS ?? POLL_S) * 1000;
	const sayEvery = (options.sayEveryS ?? WAIT_SAY_S) * 1000;
	const began = Date.now() / 1000;
	let fd: number | null = null;
	let lastSaid = Number.NEGATIVE_INFINITY;
	try {
		while (fd === null) {
			for (let i = 0; i < n && fd === null; i++) fd = tryTake(pathJoinLikePython(directory, `slot${i}`));
			if (fd !== null) break;
			if (!existsSync(me)) writeWaiter(me, began);
			if (performance.now() - lastSaid >= sayEvery) {
				const ahead =
					holders(directory, n).filter((holder) => holder !== null).length + earlierWaiters(directory, began, me);
				say(
					`waiting for a slot: ${options.name ?? "suite"} ${Math.trunc(Date.now() / 1000 - began)} s, ${ahead} ahead`,
				);
				lastSaid = performance.now();
			}
			await sleep(pollMs, undefined, options.signal ? { signal: options.signal } : {});
		}
		rmSync(me, { force: true });
		return await body();
	} finally {
		rmSync(me, { force: true });
		if (fd !== null) closeSync(fd);
	}
}

export function slotStatus(repo: string, env: NodeJS.ProcessEnv): string {
	const n = slotsConfig(repo);
	const directory = slotsDir(env);
	const held = holders(directory, n);
	const waiting = waiters(directory);
	return [
		`suite slots ${held.filter((holder) => holder !== null).length}/${n} in use, ${waiting.length} waiting`,
		...held.map((holder, i) => `  slot${i}: ${holder === null ? "free" : `held by ${holder}`}`),
		...waiting.map((pid) => `  waiting ${pid}`),
	].join("\n");
}

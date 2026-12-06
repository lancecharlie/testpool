// testpool_slot_status and testpool_slot_run: a machine-wide limit on how many test suites run at once
// (landing.suite_slots). Slots are lock files under $SUITE_SLOTS_DIR, else ~/.local/share/testpool/suite_slots; point
// it at another project's directory to share that project's limit.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { currentCall } from "../core/call_context.ts";
import { CHECKOUT_ROOT } from "../core/root.ts";
import {
	errorCode,
	HELD_ENV,
	holders,
	pythonIntOf,
	SlotConfigExit,
	slotConfig,
	slotsConfig,
	slotsDir,
	waiters,
	withSlot,
} from "../testpool/slot.ts";
import { done, failed, type Outcome } from "./outcome.ts";

// The checkout whose config (landing.suite_slots, landing.nice) is read: this one; tests pass another.
const SLOT_REPO = CHECKOUT_ROOT;

export function slotStatus(env: NodeJS.ProcessEnv = process.env, repo = SLOT_REPO): Outcome {
	try {
		const n = slotsConfig(repo);
		const directory = slotsDir(env);
		const held = holders(directory, n);
		return done({
			directory,
			slots: n,
			in_use: held.filter((holder) => holder !== null).length,
			holders: held,
			waiting: waiters(directory),
		});
	} catch (error) {
		if (!(error instanceof SlotConfigExit)) throw error;
		return failed(1, error.message);
	}
}

function groupEmpty(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		// macOS: EPERM when only zombies are left
		if (errorCode(error) === "ESRCH" || errorCode(error) === "EPERM") return true;
		throw error;
	}
	return false;
}

// SIGTERM to the child's whole process group (it leads its own), wait for the group to empty, then SIGKILL after the
// grace period, so a `sh -c` grandchild cannot outlive the slot.
async function reap(pid: number, exited: () => boolean, graceS = 5): Promise<void> {
	try {
		process.kill(-pid, "SIGTERM");
	} catch (error) {
		if (errorCode(error) === "ESRCH" || errorCode(error) === "EPERM") return;
		throw error;
	}
	const end = performance.now() + graceS * 1000;
	while (performance.now() < end) {
		if (exited() && groupEmpty(pid)) return;
		await sleep(50);
	}
	if (!exited() || !groupEmpty(pid)) {
		process.stderr.write(`slot: process group ignored SIGTERM for ${graceS} s; sending SIGKILL\n`);
		try {
			process.kill(-pid, "SIGKILL");
		} catch (error) {
			if (errorCode(error) !== "ESRCH") throw error;
		}
	}
}

function nicePrefix(repo: string): string[] {
	try {
		return ["nice", "-n", String(pythonIntOf(slotConfig(repo, "landing.nice")))];
	} catch (error) {
		const caught = error instanceof SlotConfigExit || (error instanceof Error && error.name === "ValueError");
		if (!caught) throw error;
		process.stderr.write(`slot: landing.nice unreadable (${error.message}); running without nice\n`);
		return [];
	}
}

const SIGTERM_STATUS = 128 + constants.signals.SIGTERM;

/**
 * Hold a slot while `body` runs, waiting for one first. Cancelling the call while waiting or running releases it. A
 * call made under a held slot ($SUITE_SLOT_HELD) does not queue behind its own holder.
 */
export function inSlot<T>(
	name: string,
	body: () => Promise<T>,
	env: NodeJS.ProcessEnv = process.env,
	repo = SLOT_REPO,
): Promise<T> {
	const signal = currentCall()?.signal;
	return withSlot(
		{ repo, env, name, say: (line) => process.stdout.write(`${line}\n`), ...(signal ? { signal } : {}) },
		body,
	);
}

/**
 * Run `command` in `cwd` once a slot is free, at lower priority (landing.nice). Its output streams as progress and the
 * last `tail` lines come back; exit_code is the command's (a signal N as 256 - N, cancelling as 143).
 */
export async function slotRun(
	command: readonly string[],
	options: { cwd: string; name?: string; tail?: number; env?: NodeJS.ProcessEnv; repo?: string },
): Promise<Outcome> {
	const env = options.env ?? process.env;
	const repo = options.repo ?? SLOT_REPO;
	const [program = ""] = command;
	const signal = currentCall()?.signal;
	const tail: string[] = [];
	const keep = options.tail ?? 40;
	const started = performance.now();
	try {
		const rc = await inSlot(
			options.name || program.slice(program.lastIndexOf("/") + 1),
			async () => {
				const argv = [...nicePrefix(repo), ...command];
				const child = spawn(argv[0] ?? "", argv.slice(1), {
					cwd: options.cwd,
					env: { ...env, [HELD_ENV]: "1" },
					detached: true,
					stdio: ["ignore", "pipe", "pipe"],
				});
				const lines = (stream: "stdout" | "stderr") => {
					let partial = "";
					return (chunk: string) => {
						const parts = (partial + chunk).split("\n");
						partial = parts.pop() ?? "";
						for (const line of parts) {
							process[stream].write(`${line}\n`);
							tail.push(line);
							if (tail.length > keep) tail.shift();
						}
					};
				};
				child.stdout.setEncoding("utf8").on("data", lines("stdout"));
				child.stderr.setEncoding("utf8").on("data", lines("stderr"));
				let status: number | null = null;
				const exited = new Promise<number>((resolve, reject) => {
					child.once("error", (error) =>
						reject(errorCode(error) === "ENOENT" ? new Error(`no such command: ${argv[0]}`) : error),
					);
					child.once("close", (code, sig) => {
						status = code ?? 256 - (sig ? constants.signals[sig] : 0);
						resolve(status);
					});
				});
				const aborted = new Promise<number>((resolve) => {
					if (signal?.aborted) resolve(SIGTERM_STATUS);
					signal?.addEventListener("abort", () => resolve(SIGTERM_STATUS), { once: true });
				});
				try {
					return await Promise.race([exited, aborted]);
				} finally {
					if (child.pid !== undefined) await reap(child.pid, () => status !== null);
				}
			},
			env,
			repo,
		);
		return done({ rc, tail, seconds: Math.round((performance.now() - started) / 10) / 100 }, rc & 0xff);
	} catch (error) {
		if (signal?.aborted && error instanceof Error && error.name === "AbortError") return { code: SIGTERM_STATUS };
		if (error instanceof SlotConfigExit) return failed(1, error.message);
		if (error instanceof Error && error.message.startsWith("no such command")) return failed(1, error.message);
		throw error;
	}
}

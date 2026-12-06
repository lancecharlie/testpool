import { spawn } from "node:child_process";
import { currentCall } from "./call_context.ts";

export interface ProcessOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	killGraceMs?: number;
	signal?: AbortSignal;
	onStdout?: (text: string) => void;
	onStderr?: (text: string) => void;
}
export interface ProcessResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	elapsedSeconds: number;
}

// The sentinel ends a child's group when its owner dies (POSIX only). SIGKILL runs no handler of the owner's, and
// macOS has no "die with your parent" flag, so without it the group lives on with ppid 1: two node --test children
// did, for 240 h (2026-12-04). It polls every second while both the owner and the group live; when the owner goes
// first it sends TERM to the group, waits the grace period, then KILL. It runs in its own session and exits on its
// own within a second of the group ending. The same snippet is BCS10.2 in context-infra's bestpractice_code_shape.md.
const SENTINEL =
	'o=$1 g=$2 grace=$3; while kill -0 "$o" 2>/dev/null && kill -0 -"$g" 2>/dev/null; do sleep 1; done; ' +
	'kill -0 -"$g" 2>/dev/null || exit 0; kill -TERM -"$g" 2>/dev/null; sleep "$grace"; kill -KILL -"$g" 2>/dev/null';

function startSentinel(group: number, graceMs: number): void {
	const sentinel = spawn(
		"/bin/sh",
		["-c", SENTINEL, "owned-sentinel", String(process.pid), String(group), String(graceMs / 1_000)],
		{
			detached: true,
			stdio: "ignore",
		},
	);
	sentinel.on("error", () => {}); // no sentinel leaves the old behaviour; the run itself is unaffected
	sentinel.unref();
}

const running = new Set<() => void>();
let stoppingAll = false;

/**
 * Stop every running child and refuse new ones, for the server's own shutdown; a single call is stopped by aborting its
 * signal, which every process it starts listens to. Callers then unwind normally, so a
 * rented machine's teardown still runs: every remaining step comes back aborted at once.
 */
export function stopAllProcesses(): void {
	stoppingAll = true;
	for (const abort of running) abort();
}

export async function runProcess(argv: readonly string[], given: ProcessOptions = {}): Promise<ProcessResult> {
	// A process started for a tool call stops when that call is cancelled.
	const callSignal = currentCall()?.signal;
	const signal =
		given.signal && callSignal ? AbortSignal.any([given.signal, callSignal]) : (given.signal ?? callSignal);
	const options: ProcessOptions = signal ? { ...given, signal } : given;
	const executable = argv[0];
	if (!executable) throw new TypeError("process argv must contain an executable");
	const grace = options.killGraceMs ?? 250;
	for (const delay of [options.timeoutMs, grace]) {
		if (delay !== undefined && (!Number.isFinite(delay) || delay < 0 || delay > 2_147_483_647)) {
			throw new RangeError("process timeouts must be finite nonnegative timer durations");
		}
	}
	const start = performance.now();
	if (options.signal?.aborted || stoppingAll) {
		return {
			exitCode: null,
			signal: null,
			stdout: "",
			stderr: "",
			timedOut: false,
			aborted: true,
			elapsedSeconds: 0,
		};
	}
	return new Promise<ProcessResult>((resolve, reject) => {
		const child = spawn(executable, argv.slice(1), {
			cwd: options.cwd,
			env: options.env,
			shell: false,
			detached: process.platform !== "win32",
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (process.platform !== "win32" && child.pid !== undefined) startSentinel(child.pid, grace);
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let aborted = false;
		let stopped = false;
		let closed = false;
		let settled = false;
		let exitCode: number | null = null;
		let exitSignal: NodeJS.Signals | null = null;
		let callbackError: unknown;
		let callbackFailed = false;
		let deadline: ReturnType<typeof setTimeout> | undefined;
		let escalation: ReturnType<typeof setTimeout> | undefined;

		function cleanup(): void {
			clearTimeout(deadline);
			clearTimeout(escalation);
			options.signal?.removeEventListener("abort", abort);
			running.delete(abort);
		}
		function finish(): void {
			if (settled || !closed || escalation !== undefined) return;
			settled = true;
			cleanup();
			if (callbackFailed) reject(callbackError);
			else
				resolve({
					exitCode,
					signal: exitSignal,
					stdout,
					stderr,
					timedOut,
					aborted,
					elapsedSeconds: (performance.now() - start) / 1_000,
				});
		}
		function terminate(signal: NodeJS.Signals): void {
			if (child.pid === undefined) return;
			if (process.platform === "win32") {
				// Windows has no POSIX groups; taskkill is the platform's process-tree termination boundary.
				const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
					stdio: "ignore",
					windowsHide: true,
				});
				killer.on("error", () => child.kill(signal));
			} else {
				try {
					process.kill(-child.pid, signal);
				} catch (error) {
					if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) child.kill(signal);
				}
			}
		}
		function stop(): void {
			if (stopped || settled) return;
			stopped = true;
			clearTimeout(deadline);
			terminate("SIGTERM");
			escalation = setTimeout(() => {
				escalation = undefined;
				terminate("SIGKILL");
				// Someone outside the group can still hold the pipes, so "close" would never come: an ssh client hands its
				// stdio to the multiplexing master, which keeps it for as long as the remote command runs.
				child.stdout.destroy();
				child.stderr.destroy();
				finish();
			}, grace);
		}
		function abort(): void {
			if (stopped || settled) return;
			aborted = true;
			stop();
		}
		running.add(abort);
		function deliver(text: string, callback: ProcessOptions["onStdout"]): void {
			try {
				callback?.(text);
			} catch (error) {
				callbackError = error;
				callbackFailed = true;
				stop();
			}
		}
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (text: string) => {
			stdout += text;
			deliver(text, options.onStdout);
		});
		child.stderr.on("data", (text: string) => {
			stderr += text;
			deliver(text, options.onStderr);
		});
		child.on("error", (error) => {
			settled = true;
			cleanup();
			reject(error);
		});
		child.on("close", (code, signal) => {
			closed = true;
			exitCode = code;
			exitSignal = signal;
			finish();
		});
		options.signal?.addEventListener("abort", abort, { once: true });
		if (options.signal?.aborted) abort();
		if (options.timeoutMs !== undefined && !stopped)
			deadline = setTimeout(() => {
				if (stopped || settled) return;
				timedOut = true;
				stop();
			}, options.timeoutMs);
	});
}

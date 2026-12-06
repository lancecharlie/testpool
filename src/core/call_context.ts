// One tool call of the MCP server, as the code below it sees it: the signal that cancels it, where its printed lines go,
// and its run log. Many calls share one process, so what used to be per process (stdout, the run log, "stop my
// children") is per call, carried by AsyncLocalStorage through every await.
import { AsyncLocalStorage } from "node:async_hooks";

export type Stream = "stdout" | "stderr";

export interface RunLog {
	file: string;
	written: number;
	limit: number;
	full: boolean;
	started: number;
	warn: (text: string) => void;
}

export interface Call {
	signal: AbortSignal;
	/** One printed line (no newline), from whatever layer printed it. */
	line: (stream: Stream, text: string) => void;
	log: RunLog | null;
}

const storage = new AsyncLocalStorage<Call>();

export const currentCall = (): Call | undefined => storage.getStore();

export function runInCall<T>(call: Call, body: () => Promise<T>): Promise<T> {
	return storage.run(call, body);
}

type Write = (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;

// What a call printed after its last newline, per stream.
const pending = new WeakMap<Call, Record<Stream, string>>();

/** Deliver what a call printed without a final newline. Call when the call ends. */
export function flushCall(call: Call): void {
	const parts = pending.get(call);
	if (!parts) return;
	pending.delete(call);
	for (const stream of ["stdout", "stderr"] as const) if (parts[stream]) call.line(stream, parts[stream]);
}

/**
 * Route everything this process prints: inside a call, line by line to that call; outside one, to stderr, so that
 * stdout carries nothing but what `protocol` writes. Returns the writer for the protocol channel. Call once.
 */
export function routeOutput(): { protocol: Write; stderr: Write } {
	const realOut = process.stdout.write.bind(process.stdout) as Write;
	const realErr = process.stderr.write.bind(process.stderr) as Write;
	const route = (stream: Stream): Write =>
		((chunk: string | Uint8Array, ...rest: unknown[]) => {
			const call = storage.getStore();
			if (!call) return realErr(chunk, ...rest);
			const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			const parts = pending.get(call) ?? { stdout: "", stderr: "" };
			const lines = (parts[stream] + text).split("\n");
			parts[stream] = lines.pop() ?? "";
			pending.set(call, parts);
			for (const line of lines) call.line(stream, line);
			const done = rest.find((value) => typeof value === "function") as (() => void) | undefined;
			done?.();
			return true;
		}) as Write;
	process.stdout.write = route("stdout") as typeof process.stdout.write;
	process.stderr.write = route("stderr") as typeof process.stderr.write;
	return { protocol: realOut, stderr: realErr };
}

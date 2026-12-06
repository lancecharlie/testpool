// The worker thread the MCP server runs remote tools in. Their code waits synchronously (aws and ssh through spawnSync,
// sleeps while a machine boots), which in the server's own thread would stop every other call, progress and
// cancellation. Same process, no child: the server posts one call at a time and this answers with the outcome; every
// printed line goes back as it is printed, and an "abort" message cancels the call like a cancelled request.
import { parentPort, workerData } from "node:worker_threads";
import { type Call, flushCall, routeOutput, runInCall } from "../core/call_context.ts";
import { endRunLog, logLine, openRunLog } from "../core/run_log.ts";
import type { Outcome } from "../tools/outcome.ts";
import { remoteDoctor, remoteDown, remoteRun, remoteSuite, remoteUp, remoteVerify } from "../tools/remote.ts";
import { sharedSuite } from "../tools/suite.ts";

// biome-ignore lint/suspicious/noExplicitAny: each tool checks its own arguments; the server validated them
type Tool = (args: any) => Promise<Outcome>;
export const REMOTE_TOOLS: Record<string, Tool> = {
	remote_doctor: remoteDoctor,
	remote_up: remoteUp,
	remote_down: remoteDown,
	remote_run: remoteRun,
	remote_suite: remoteSuite,
	remote_verify: remoteVerify,
	remote_shared: sharedSuite,
};

export type ToWorker =
	| { type: "call"; id: number; tool: string; args: unknown; log: { tool: string; argv: string[]; root: string } }
	| { type: "abort"; id: number };
export type FromWorker =
	| { type: "line"; id: number; stream: "stdout" | "stderr"; text: string }
	| { type: "done"; id: number; outcome: Outcome; logFile: string | null }
	| { type: "error"; id: number; message: string; logFile: string | null };

if (parentPort && workerData === "testpool-remote") {
	const port = parentPort;
	routeOutput();
	// Set when the server runs under node --test; passed on, it makes the steps' own node --test report ok without
	// running. This thread's environment is its own copy, so the server's is left as it is.
	delete process.env.NODE_TEST_CONTEXT;
	const running = new Map<number, AbortController>();
	port.on("message", async (message: ToWorker) => {
		if (message.type === "abort") {
			running.get(message.id)?.abort();
			return;
		}
		const { id } = message;
		const controller = new AbortController();
		running.set(id, controller);
		const call: Call = {
			signal: controller.signal,
			line: (stream, text) => {
				logLine(stream, text);
				port.postMessage({ type: "line", id, stream, text } satisfies FromWorker);
			},
			log: null,
		};
		call.log = openRunLog(message.log.tool, message.log.argv, message.log.root);
		const logFile = call.log?.file ?? null;
		let code = 1;
		try {
			const tool = REMOTE_TOOLS[message.tool];
			if (!tool) throw new Error(`no remote tool ${message.tool}`);
			const outcome = await runInCall(call, () => tool(message.args));
			code = outcome.code;
			flushCall(call);
			port.postMessage({ type: "done", id, outcome, logFile } satisfies FromWorker);
		} catch (error) {
			flushCall(call);
			port.postMessage({
				type: "error",
				id,
				message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
				logFile,
			} satisfies FromWorker);
		} finally {
			if (call.log) endRunLog(call.log, controller.signal.aborted && code === 0 ? 130 : code);
			running.delete(id);
		}
	});
}

// One tool function from src/tools in a fresh process, below the MCP server: argv <tool> <json arguments>. For tests
// that read a tool's whole value (every step of a suite, not the reply's summary) with their own environment. What the
// tool prints goes to stderr, line by line; stdout gets the value's JSON, and the exit code is the outcome's.
import { type Call, flushCall, routeOutput, runInCall } from "../../src/core/call_context.ts";
import { endRunLog, logLine, openRunLog } from "../../src/core/run_log.ts";
import { cacheClear, cacheGc, cacheStatus } from "../../src/tools/cache.ts";
import { logsGc, logsList, logsShow } from "../../src/tools/logs.ts";
import type { Outcome } from "../../src/tools/outcome.ts";
import { slotRun, slotStatus } from "../../src/tools/slot.ts";
import { listTests, runSuite, sharedSuite } from "../../src/tools/suite.ts";

// biome-ignore lint/suspicious/noExplicitAny: each tool checks its own arguments
type Tool = (args: any) => Promise<Outcome> | Outcome;
const TOOLS: Record<string, Tool> = {
	suite: runSuite,
	list: listTests,
	shared: sharedSuite,
	cache_status: () => cacheStatus(),
	cache_gc: (a) => cacheGc(a.dry_run ?? false),
	cache_clear: (a) => cacheClear(a),
	logs_list: (a) => logsList(a.root, a.limit),
	logs_show: (a) => logsShow(a.root, a.run, a),
	logs_gc: (a) => logsGc(a.dry_run ?? false),
	slot_status: () => slotStatus(),
	slot_run: (a) => slotRun(a.command, a),
};
const REMOTE = ["remote_doctor", "remote_up", "remote_down", "remote_run", "remote_suite", "remote_verify"];

const [name = "", json = "{}"] = process.argv.slice(2);
const args = JSON.parse(json);
const { protocol, stderr } = routeOutput();
delete process.env.NODE_TEST_CONTEXT;
let tool = TOOLS[name];
if (!tool && REMOTE.includes(name)) {
	const remote = await import("../../src/mcp/remote_worker.ts");
	tool = remote.REMOTE_TOOLS[name];
}
if (!tool) throw new Error(`no tool ${name}`);
const controller = new AbortController();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => controller.abort());
const call: Call = {
	signal: controller.signal,
	line: (stream, text) => {
		logLine(stream, text);
		stderr(`${text}\n`);
	},
	log: null,
};
// suite, shared and the remote tools keep a run log, as the server does
const logged = ["suite", "shared", ...REMOTE].includes(name);
if (logged)
	call.log = openRunLog(
		name === "shared" ? "suite" : name.startsWith("remote") ? "remote_suite" : name,
		[json],
		args.root ?? process.cwd(),
	);
const outcome = await runInCall(call, async () => tool(args));
flushCall(call);
if (call.log) endRunLog(call.log, outcome.code);
protocol(`${JSON.stringify(outcome.value ?? null)}\n`);
process.exitCode = outcome.code & 0xff;

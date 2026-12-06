#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
// The testpool MCP server, over stdio: testpool's only interface. Tools run in this process: each call has its own
// signal, printed lines and run log (core/call_context.ts), and stdout carries nothing but the protocol. Remote tools,
// whose code waits synchronously, run in one worker thread (remote_worker.ts). A pinned `version` is that release's
// own server, started for the call.
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type Call, flushCall, routeOutput, runInCall } from "../core/call_context.ts";
import { callPinned, installedVersion, PinError } from "../core/pin.ts";
import { stopAllProcesses } from "../core/process.ts";
import { endRunLog, logLine, openRunLog } from "../core/run_log.ts";
import { VERSION } from "../core/version.ts";
import { RUNNERS } from "../testpool/runners.ts";
import { cacheClear, cacheGc, cacheStatus } from "../tools/cache.ts";
import { logsGc, logsList, logsShow } from "../tools/logs.ts";
import type { Outcome } from "../tools/outcome.ts";
import { slotRun, slotStatus } from "../tools/slot.ts";
import { listTests, runSuite } from "../tools/suite.ts";
import type { FromWorker, ToWorker } from "./remote_worker.ts";

const KEEP_BYTES = 32 * 1024 * 1024; // what one call keeps of what it printed to stdout
const LINE_CHARS = 4000; // of one failing step's text
const STDERR_LINES = 40; // of a call's printed lines in a failed reply
const SHOW_OUTPUT_LINES = 200; // default of testpool_logs_show
const GRACE_MS = 60_000; // from shutdown to exit: long enough for a rented machine's teardown

if (process.argv.slice(2).some((word) => word === "--help" || word === "-h" || word === "help")) {
	process.stdout.write(`usage: testpool-mcp

Serve testpool to an agent over MCP, on stdio; a client starts this, you do not talk to it directly. To register it:
  claude mcp add --scope user testpool -- node ${fileURLToPath(import.meta.url)}
`);
	process.exit(0);
}

const { protocol } = routeOutput();

const INSTRUCTIONS = `testpool runs a repository's tests in parallel with node:test, pytest, Jest, Vitest, go test or cargo test, and can skip tests whose inputs have not changed.
Start with testpool_suite with root set to the repository. A red run returns isError with ok: false, the failed labels and each failure's text; testpool_logs_show has the rest.
Every tool takes an optional version to run that exact release.
testpool_suite runs on this machine only. Only testpool_remote_* tools can rent AWS machines; they cost money and refuse to run unless confirm_cost is true. Set it only when the user has asked for a remote run. The remote tools' local_shim or dry_run tries the same path at no cost.
To limit how many suites run at once on this machine, give testpool_suite a slot, or wrap any command with testpool_slot_run; testpool_slot_status shows who holds the slots.`;

// ---- calls ----

const active = new Map<Promise<unknown>, AbortController>();

interface Context {
	signal: AbortSignal;
	_meta?: { progressToken?: string | number };
	sendNotification: (notification: {
		method: "notifications/progress";
		params: { progressToken: string | number; progress: number; message: string };
	}) => Promise<void>;
}

interface Ran {
	outcome: Outcome;
	stdout: string;
	lines: string[];
	/** what run_log said about the run's own log ("testpool log: ..."), kept even when the call succeeds */
	warnings: string[];
	logFile: string | null;
}

// What a call's run log names: the tool, the arguments it was given, the project it ran for.
interface LogAs {
	tool: string;
	argv: string[];
	root: string;
}

function sink(context: Context) {
	let stdout = "";
	const lines: string[] = [];
	const warnings: string[] = [];
	let progress = 0;
	const token = context._meta?.progressToken;
	const line = (stream: "stdout" | "stderr", text: string) => {
		lines.push(text);
		if (lines.length > STDERR_LINES) lines.shift();
		if (text.startsWith("testpool log:") && warnings.length < 5) warnings.push(text);
		if (stream === "stdout") {
			stdout += `${text}\n`;
			if (stdout.length > KEEP_BYTES) stdout = stdout.slice(-KEEP_BYTES);
		}
		if (token !== undefined) {
			progress += 1;
			void context
				.sendNotification({
					method: "notifications/progress",
					params: { progressToken: token, progress, message: text.slice(0, 300) },
				})
				.catch(() => {});
		}
	};
	return { line, result: () => ({ stdout, lines, warnings }) };
}

async function inProcess(context: Context, logAs: LogAs | null, body: () => Promise<Outcome> | Outcome): Promise<Ran> {
	const controller = new AbortController();
	const stop = () => controller.abort();
	context.signal.addEventListener("abort", stop, { once: true });
	const out = sink(context);
	const call: Call = {
		signal: controller.signal,
		line: (stream, text) => {
			logLine(stream, text);
			out.line(stream, text);
		},
		log: null,
	};
	const running = runInCall(call, async () => {
		call.log = logAs ? openRunLog(logAs.tool, logAs.argv, logAs.root) : null;
		const logFile = call.log?.file ?? null;
		let outcome: Outcome;
		try {
			outcome = await body();
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`);
			outcome = { code: 1 };
		}
		flushCall(call);
		if (controller.signal.aborted && outcome.code === 0) outcome = { ...outcome, code: 130 };
		if (call.log) endRunLog(call.log, outcome.code);
		return { outcome, ...out.result(), logFile };
	});
	active.set(running, controller);
	try {
		return await running;
	} finally {
		active.delete(running);
		context.signal.removeEventListener("abort", stop);
	}
}

// ---- the remote worker: one thread, one call at a time ----

let worker: Worker | null = null;
let queue: Promise<unknown> = Promise.resolve();
let nextId = 0;
const waiting = new Map<
	number,
	{ line: (stream: "stdout" | "stderr", text: string) => void; settle: (m: FromWorker) => void }
>();

function remoteWorker(): Worker {
	if (worker) return worker;
	const started = new Worker(new URL("./remote_worker.ts", import.meta.url), {
		workerData: "testpool-remote",
		stdout: true,
		stderr: true,
	});
	started.stdout.on("data", (chunk) => process.stderr.write(chunk));
	started.stderr.on("data", (chunk) => process.stderr.write(chunk));
	started.on("message", (message: FromWorker) => {
		const entry = waiting.get(message.id);
		if (!entry) return;
		if (message.type === "line") entry.line(message.stream, message.text);
		else entry.settle(message);
	});
	started.on("error", (error) => {
		for (const [id, entry] of waiting)
			entry.settle({ type: "error", id, message: `remote worker failed: ${error.message}`, logFile: null });
		worker = null;
	});
	started.unref();
	worker = started;
	return started;
}

function inWorker(context: Context, tool: string, args: unknown, logAs: LogAs): Promise<Ran> {
	const turn = queue.then(async (): Promise<Ran> => {
		const id = ++nextId;
		const controller = new AbortController();
		const out = sink(context);
		const w = remoteWorker();
		const stop = () => {
			controller.abort();
			w.postMessage({ type: "abort", id } satisfies ToWorker);
		};
		if (context.signal.aborted) stop();
		else context.signal.addEventListener("abort", stop, { once: true });
		const settled = new Promise<FromWorker>((settle) => waiting.set(id, { line: out.line, settle }));
		w.ref();
		w.postMessage({ type: "call", id, tool, args, log: logAs } satisfies ToWorker);
		const tracked = settled.then(() => undefined);
		active.set(tracked, { abort: stop } as unknown as AbortController);
		try {
			const message = await settled;
			if (message.type === "error") {
				out.line("stderr", message.message);
				return { outcome: { code: 1 }, ...out.result(), logFile: message.logFile };
			}
			if (message.type !== "done") throw new Error("remote worker: unexpected message");
			const code = controller.signal.aborted && message.outcome.code === 0 ? 130 : message.outcome.code;
			return { outcome: { ...message.outcome, code }, ...out.result(), logFile: message.logFile };
		} finally {
			waiting.delete(id);
			active.delete(tracked);
			context.signal.removeEventListener("abort", stop);
			w.unref();
		}
	});
	queue = turn.catch(() => undefined);
	return turn;
}

// ---- replies ----

const reply = (payload: Record<string, unknown>, isError: boolean): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify({ testpool_version: VERSION, ...payload }, null, 1) }],
	...(isError ? { isError: true } : {}),
});

// What a tool reported (or printed, when it reports no value), its exit code, and the log to read for the rest.
function finished(ran: Ran, shape: (value: unknown) => unknown = (value) => value): CallToolResult {
	const { outcome } = ran;
	const ok = outcome.code === 0;
	return reply(
		{
			ok,
			exit_code: outcome.code,
			...(outcome.value === undefined
				? { output: ran.stdout.trimEnd().slice(-LINE_CHARS * 4) }
				: { result: shape(outcome.value) }),
			...(ok ? {} : { stderr: ran.lines }),
			...(ok && ran.warnings.length ? { warnings: ran.warnings } : {}),
			...(ran.logFile ? { log_file: ran.logFile } : {}),
		},
		!ok,
	);
}

const refuse = (message: string): CallToolResult => reply({ ok: false, refused: message }, true);
const COST_REFUSAL =
	"this rents AWS machines and costs money, so it needs confirm_cost: true. Set that only when the user has asked for a remote run. To try the path free, testpool_remote_up has dry_run, and testpool_remote_run and testpool_remote_suite have local_shim";

// Passing steps are counted, not listed; a failing step keeps the end of its text.
function suiteShape(value: unknown): unknown {
	const { steps, ...rest } = value as { steps?: { ok?: boolean; label?: string; line?: string; verdict?: string }[] };
	const list = steps ?? [];
	return {
		...rest,
		failures: list
			.filter((s) => s.ok === false)
			.map((s) => ({ ...s, line: typeof s.line === "string" ? s.line.slice(-LINE_CHARS) : s.line })),
		passed: list.filter((s) => s.ok === true && s.verdict === "run").length,
		passed_labels: list.filter((s) => s.ok === true && s.verdict === "run").map((s) => s.label),
		skipped_labels: list.filter((s) => s.ok === true && s.verdict !== "run").map((s) => s.label),
	};
}

// ---- argument schemas ----

const directory = z
	.string()
	.refine(
		(p) => isAbsolute(p) && existsSync(p) && statSync(p).isDirectory(),
		"must be an absolute path to a directory",
	);
const root = directory.describe("Absolute path of the repository");
const task = z
	.string()
	.optional()
	.describe("Machine name, when one project keeps several machines (default: one machine)");
const confirmCost = z
	.boolean()
	.optional()
	.describe("Must be true to spend money. Set it only when the user has asked for a remote run");
const localShim = z
	.string()
	.optional()
	.describe('Free trial: a local directory to use instead of a rented machine; "" makes a temporary one');
const positive = z.number().int().positive();
const has = <T>(value: T | undefined): value is T => value !== undefined;

const versionArg = z
	.string()
	.regex(/^\d+\.\d+\.\d+$/, "must be an exact version such as 1.2.3")
	.optional()
	.describe("Run this exact released version instead of the installed one; the first use installs it");

const runnerName = z.enum(RUNNERS);
const runnerArg = z
	.union([runnerName, z.array(runnerName)])
	.optional()
	.describe("Test tool or tools to use (default: every one this repository shows signs of using, or node)");
const runnersOf = (value: string | readonly string[] | undefined) =>
	[value ?? []].flat() as z.output<typeof runnerName>[];

// The arguments as the run log records them: key=value, version left out.
const argvOf = (args: Record<string, unknown>): string[] =>
	Object.entries(args)
		.filter(([key, value]) => key !== "version" && value !== undefined)
		.map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);

const server = new McpServer({ name: "testpool", version: VERSION }, { instructions: INSTRUCTIONS });

// Every tool takes `version`: the call then goes to that release's own server, and its reply comes back as it is. A
// tool's gate (the money check, contradicting arguments) is applied here first, whichever release runs it.
function tool<T extends z.ZodRawShape>(
	name: string,
	definition: { title: string; description: string; inputSchema: z.ZodObject<T>; annotations: ToolAnnotations },
	handler: (args: z.output<z.ZodObject<T>>, context: Context) => Promise<CallToolResult>,
	gate: (args: z.output<z.ZodObject<T>>) => string | null = () => null,
): void {
	server.registerTool(
		name,
		{ ...definition, inputSchema: definition.inputSchema.extend({ version: versionArg }) },
		async (args: Record<string, unknown>, extra: unknown) => {
			const context = extra as Context;
			const refused = gate(args as z.output<z.ZodObject<T>>);
			if (refused) return refuse(refused);
			if (typeof args.version !== "string") return handler(args as z.output<z.ZodObject<T>>, context);
			const { version, ...rest } = args;
			const progress = sink(context);
			try {
				const pinned = await callPinned(installedVersion(version), name, rest, {
					signal: context.signal,
					onProgress: (message) => progress.line("stderr", message),
				});
				return pinned;
			} catch (error) {
				if (!(error instanceof PinError)) throw error;
				return reply({ ok: false, exit_code: 2, stderr: [`testpool: ${error.message}`] }, true);
			}
		},
	);
}

// ---- tools ----

tool(
	"testpool_suite",
	{
		title: "Run a repository's tests",
		description:
			"Run a repository's tests in parallel with node:test, pytest, Jest, Vitest, go test or cargo test, detecting which it uses; one process per file, or per package for go and cargo. Returns ok, total, skipped, failed labels, each failure's text and the log file. With cache (the default) a test whose inputs are unchanged since it passed, under 14 days ago, is skipped: node:test, Jest and Vitest by their import closure (needs a tsconfig.json at root) and what their last run read, pytest by what its last run read, go by go's own test cache, cargo by its local packages' files. not_cacheable counts the tests that cannot be skipped next time either. With slot it first waits for one of the machine-wide suite slots (see testpool_slot_status). Runs on this machine only and never rents; to share a node:test run with rented AWS machines, use testpool_remote_shared. exit_code 0 all passed, 1 a test failed or nothing matched, 2 contradicting arguments, 130 cancelled.",
		inputSchema: z.strictObject({
			root,
			runner: runnerArg,
			globs: z
				.array(z.string())
				.optional()
				.describe("Narrow to these files, relative to root; for go and cargo, exact packages"),
			jobs: positive.optional().describe("Test files run at once"),
			timeout_seconds: positive.optional().describe("Limit for each test file"),
			cache: z.boolean().optional().describe("Reuse this project's green results (default true)"),
			full: z.boolean().optional().describe("Run everything, skipping nothing; results are still recorded"),
			ledger: z
				.string()
				.optional()
				.describe("Keep results in this directory instead; projects sharing it share results"),
			slot: z
				.string()
				.optional()
				.describe('Hold a machine-wide suite slot under this name while the tests run ("" names it suite)'),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	},
	async (a, context) =>
		finished(
			await inProcess(context, { tool: "suite", argv: argvOf(a), root: a.root }, () =>
				runSuite({
					root: a.root,
					runners: runnersOf(a.runner),
					...(a.globs ? { globs: a.globs } : {}),
					...(has(a.jobs) ? { jobs: a.jobs } : {}),
					...(has(a.timeout_seconds) ? { timeoutSeconds: a.timeout_seconds } : {}),
					...(has(a.cache) ? { cache: a.cache } : {}),
					...(has(a.full) ? { full: a.full } : {}),
					...(has(a.ledger) ? { ledger: a.ledger } : {}),
					...(has(a.slot) ? { slot: a.slot } : {}),
				}),
			),
			suiteShape,
		),
);

tool(
	"testpool_list",
	{
		title: "List a repository's tests",
		description: "List the test files testpool_suite would run, and with which tools. Runs nothing.",
		inputSchema: z.strictObject({
			root,
			runner: runnerArg,
			globs: z
				.array(z.string())
				.optional()
				.describe("Narrow to these files, relative to root; for go and cargo, exact packages"),
		}),
		annotations: { readOnlyHint: true },
	},
	async (a, context) =>
		finished(
			await inProcess(context, null, () =>
				listTests({ root: a.root, runners: runnersOf(a.runner), ...(a.globs ? { globs: a.globs } : {}) }),
			),
		),
);

tool(
	"testpool_logs_list",
	{
		title: "List past runs",
		description:
			"This project's past runs, newest first: tool, arguments, exit code, duration, steps, red steps, log file; directory is where its logs live. Every call that runs tests or touches a machine, and the machine expiry watcher, writes one.",
		inputSchema: z.strictObject({ root, limit: positive.optional().describe("How many runs (default 20)") }),
		annotations: { readOnlyHint: true },
	},
	async (a, context) => finished(await inProcess(context, null, () => logsList(a.root, a.limit))),
);

tool(
	"testpool_logs_show",
	{
		title: "Show one past run",
		description:
			"One run's log: arguments, steps, aws commands and exit code in full, plus the last lines of what it printed. A run with no run_end row was killed or is still going. raw returns the file as written instead.",
		inputSchema: z.strictObject({
			root,
			run: z.string().optional().describe("Run name from testpool_logs_list (default: the latest)"),
			output_lines: positive.optional().describe(`How many printed lines to keep (default ${SHOW_OUTPUT_LINES})`),
			raw: z.boolean().optional().describe("The log file's text as written, every line"),
		}),
		annotations: { readOnlyHint: true },
	},
	async (a, context) =>
		finished(
			await inProcess(context, null, () =>
				logsShow(a.root, a.run ?? "latest", {
					...(a.raw ? { raw: true } : {}),
					keep: a.output_lines ?? SHOW_OUTPUT_LINES,
				}),
			),
		),
);

tool(
	"testpool_logs_gc",
	{
		title: "Apply log retention",
		description:
			"Remove run logs past the retention period or past the per-project count (adhoc_jobs/config/log.json). It also runs by itself at most once a day.",
		inputSchema: z.strictObject({ dry_run: z.boolean().optional().describe("Only report what would go") }),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
	},
	async (a, context) => finished(await inProcess(context, null, () => logsGc(a.dry_run ?? false))),
);

tool(
	"testpool_cache_status",
	{
		title: "See the caches",
		description: "Each project's cache with its size, last use and source directory, and the lifecycle settings.",
		inputSchema: z.strictObject({}),
		annotations: { readOnlyHint: true },
	},
	async (_a, context) => finished(await inProcess(context, null, () => cacheStatus())),
);

tool(
	"testpool_cache_gc",
	{
		title: "Apply the cache lifecycle",
		description: "Remove what the cache lifecycle says should go. It also runs by itself at most once a day.",
		inputSchema: z.strictObject({ dry_run: z.boolean().optional().describe("Only report what would go") }),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
	},
	async (a, context) => finished(await inProcess(context, null, () => cacheGc(a.dry_run ?? false))),
);

tool(
	"testpool_cache_clear",
	{
		title: "Clear caches",
		description:
			"Remove one project's cache (root) or every project's (all). Costs later reruns and rebuilds, nothing else; run logs stay.",
		inputSchema: z.strictObject({
			root: root.optional(),
			all: z.boolean().optional().describe("Every project's cache"),
		}),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
	},
	async (a, context) =>
		finished(await inProcess(context, null, () => cacheClear(a.all ? { all: true } : { root: a.root ?? "" }))),
	(a) => (!a.root === !a.all ? "give exactly one of root or all: true" : null),
);

tool(
	"testpool_slot_status",
	{
		title: "See the suite slots",
		description:
			"The machine-wide suite slots (landing.suite_slots of them, under $SUITE_SLOTS_DIR or ~/.local/share/testpool/suite_slots): how many are in use, the pid holding each, and the pids waiting.",
		inputSchema: z.strictObject({}),
		annotations: { readOnlyHint: true },
	},
	async (_a, context) => finished(await inProcess(context, null, () => slotStatus())),
);

tool(
	"testpool_slot_run",
	{
		title: "Run a command in a suite slot",
		description:
			"Run one command in root once a machine-wide suite slot is free, at lower priority (landing.nice), holding the slot until it ends; its output streams as progress and the last tail lines come back. Cancelling stops its whole process group. exit_code is the command's (a signal N as 256 - N). To run testpool's own suite in a slot, give testpool_suite a slot instead.",
		inputSchema: z.strictObject({
			root: directory.describe("Absolute path of the directory to run the command in"),
			command: z.array(z.string()).min(1).describe("The command and its arguments"),
			slot_name: z.string().optional().describe("How this holder is labelled (default: the program's name)"),
			tail: positive.optional().describe("Output lines to return (default 40)"),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inProcess(context, { tool: "suite_slot", argv: argvOf(a), root: a.root }, () =>
				slotRun(a.command, {
					cwd: a.root,
					...(has(a.slot_name) ? { name: a.slot_name } : {}),
					...(has(a.tail) ? { tail: a.tail } : {}),
				}),
			),
		),
);

const remoteLog = (args: Record<string, unknown>, root?: string): LogAs => ({
	tool: "remote_suite",
	argv: argvOf(args),
	root: root ?? process.cwd(),
});

tool(
	"testpool_remote_doctor",
	{
		title: "Check the rented machine",
		description:
			"The machine, ssh rule, reachability, python, disk, last sync and this month's estimated use. Rents nothing, but a machine past its deadline is destroyed. Exit code 3 means it did not answer.",
		inputSchema: z.strictObject({ task, local_shim: localShim }),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inWorker(
				context,
				"remote_doctor",
				{ task: a.task, shim: a.local_shim },
				remoteLog({ doctor: true, ...a }),
			),
		),
);

tool(
	"testpool_remote_up",
	{
		title: "Rent a machine",
		description:
			"COSTS MONEY. Rent a machine, or reuse the running one, and open ssh to this machine's address. It is destroyed at its deadline. dry_run returns the aws commands and rents nothing.",
		inputSchema: z.strictObject({
			task,
			keep_minutes: z
				.number()
				.positive()
				.optional()
				.describe("Minutes until it is destroyed (default from settings)"),
			dry_run: z.boolean().optional().describe("Only print the aws commands"),
			confirm_cost: confirmCost,
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inWorker(
				context,
				"remote_up",
				{ task: a.task, keepMinutes: a.keep_minutes, dryRun: a.dry_run },
				remoteLog({ up: true, ...a }),
			),
		),
	(a) => (!a.dry_run && !a.confirm_cost ? COST_REFUSAL : null),
);

tool(
	"testpool_remote_down",
	{
		title: "Destroy a machine",
		description:
			"Destroy a machine, even one another run is using, and revoke the ssh rule this project added. dry_run returns the aws commands and destroys nothing.",
		inputSchema: z.strictObject({ task, dry_run: z.boolean().optional().describe("Only print the aws commands") }),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inWorker(context, "remote_down", { task: a.task, dryRun: a.dry_run }, remoteLog({ down: true, ...a })),
		),
);

tool(
	"testpool_remote_run",
	{
		title: "Run a command on a machine",
		description:
			"COSTS MONEY unless local_shim is given. With task it rents a machine if none is up; without task it uses the one from testpool_remote_up, and exit code 3 means there is none. Copies root (tracked and untracked files, no ignored files, no .git, no keys or .env) there and runs one command. exit_code is the command's.",
		inputSchema: z.strictObject({
			root,
			command: z.array(z.string()).min(1).describe("The command and its arguments"),
			task,
			tail: positive.optional().describe("Output lines to return (default 40)"),
			local_shim: localShim,
			confirm_cost: confirmCost,
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inWorker(
				context,
				"remote_run",
				{ root: a.root, command: a.command, task: a.task, tail: a.tail, shim: a.local_shim },
				remoteLog({ run: true, ...a }, a.root),
			),
		),
	(a) => (!has(a.local_shim) && !a.confirm_cost ? COST_REFUSAL : null),
);

tool(
	"testpool_remote_suite",
	{
		title: "Run a repository's tests on a machine",
		description:
			"COSTS MONEY unless local_shim is given. With task it rents a machine if none is up; without task it uses the one from testpool_remote_up, and exit code 3 means there is none. Copies root there and runs its node:test suite, or only the labels in only; a repository that also uses another test tool is refused unless only names its test files. To share a run with this machine, use testpool_remote_shared.",
		inputSchema: z.strictObject({
			root,
			only: z.array(z.string()).optional().describe("Step labels to run (default: all)"),
			task,
			local_shim: localShim,
			confirm_cost: confirmCost,
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inWorker(
				context,
				"remote_suite",
				{ root: a.root, only: a.only, task: a.task, shim: a.local_shim },
				remoteLog({ suite: true, ...a }, a.root),
			),
		),
	(a) => (!has(a.local_shim) && !a.confirm_cost ? COST_REFUSAL : null),
);

tool(
	"testpool_remote_shared",
	{
		title: "Share a repository's tests with rented machines",
		description:
			"COSTS MONEY. Runs a repository's node:test suite shared between this machine and rented AWS machines, renting up to the configured number. Needs remote.enabled in testpool's config; a repository that also uses another test tool is refused unless runner is node. The reply has the same fields as testpool_suite. To run on one machine only, use testpool_remote_suite.",
		inputSchema: z.strictObject({
			root,
			runner: runnerArg,
			jobs: positive.optional().describe("Test files run at once"),
			cache: z
				.boolean()
				.optional()
				.describe(
					"Reuse this project's green results (default false: rented machines cannot trace what a test reads, so a skip there would rest on imports alone)",
				),
			full: z.boolean().optional().describe("Run everything, skipping nothing; results are still recorded"),
			ledger: z
				.string()
				.optional()
				.describe("Keep results in this directory instead; projects sharing it share results"),
			confirm_cost: confirmCost,
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inWorker(
				context,
				"remote_shared",
				{
					root: a.root,
					runners: runnersOf(a.runner),
					jobs: a.jobs,
					...(has(a.ledger) ? { ledger: a.ledger } : {}),
					...(has(a.cache) ? { cache: a.cache } : {}),
					full: a.full,
				},
				{ tool: "suite", argv: argvOf(a), root: a.root },
			),
			suiteShape,
		),
	(a) => (a.confirm_cost ? null : COST_REFUSAL),
);

tool(
	"testpool_remote_verify",
	{
		title: "Check a commit on a new machine",
		description:
			"COSTS MONEY unless local_shim is given. For before merging: checks the commit at root, the top of a repository, on a new AWS machine, from that commit and its lockfile, then destroys the machine. root must have no uncommitted or untracked files. result.verified is true only when every test it can find ran and passed on that machine. result.local_steps names steps that ran on this machine instead, for now every tool other than node:test; result.unreached_tests and result.not_covered name what did not run. exit_code 0 verified, 1 a step failed, 2 not clean or nothing to run on a machine, 3 AWS refused or a machine is left behind, 4 passed but not verified, with result.reasons saying why. For quick checks while working, use testpool_suite.",
		inputSchema: z.strictObject({
			root,
			local_shim: localShim,
			globs: z.array(z.string()).optional().describe("node:test files beyond the defaults, relative to root"),
			keep_minutes: positive
				.optional()
				.describe("The machine shuts itself down this long after booting, if not destroyed first"),
			confirm_cost: confirmCost,
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	},
	async (a, context) =>
		finished(
			await inWorker(
				context,
				"remote_verify",
				{ root: a.root, shim: a.local_shim, keepMinutes: a.keep_minutes, globs: a.globs },
				remoteLog({ verify: true, ...a }, a.root),
			),
		),
	(a) => (!has(a.local_shim) && !a.confirm_cost ? COST_REFUSAL : null),
);

// ---- lifetime ----

// A client that goes away cancels its calls; they unwind (a rented machine is destroyed) before this exits, for at most
// GRACE_MS. A machine that is kept stays until its deadline.
let stopping = false;
async function shutdown(): Promise<void> {
	if (stopping) return;
	stopping = true;
	for (const controller of active.values()) controller.abort();
	const grace = new Promise((resolve) => setTimeout(resolve, GRACE_MS).unref());
	await Promise.race([Promise.allSettled([...active.keys()]), grace]);
	stopAllProcesses();
	process.exit(0);
}

const transport = new StdioServerTransport(
	process.stdin,
	new Writable({
		write(chunk, _encoding, callback) {
			protocol(chunk, callback);
		},
	}),
);
transport.onclose = () => void shutdown();
for (const name of ["SIGTERM", "SIGINT"] as const) process.on(name, () => void shutdown());
process.stdin.on("end", () => void shutdown());
await server.connect(transport);

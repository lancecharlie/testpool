#!/usr/bin/env node
// The testpool MCP server, over stdio. stdout is the protocol channel, and the CLIs print to stdout, call process.exit and
// take over the output streams, so every tool runs its CLI as a child process and this file never prints to stdout.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { VERSION } from "../core/version.ts";

const KEEP_BYTES = 32 * 1024 * 1024; // what one tool call holds of a child's stdout
const LINE_CHARS = 4000; // of one failing step's text
const STDERR_LINES = 40; // of a child's stderr in a result
const SHOW_OUTPUT_LINES = 200; // default of testpool_logs_show
const GRACE_MS = 60_000; // from SIGTERM to SIGKILL: long enough for a rented machine's teardown

if (process.argv.slice(2).some((word) => word === "--help" || word === "-h" || word === "help")) {
	process.stdout.write(`usage: testpool mcp

Serve testpool to an agent over MCP, on stdio; a client starts this, you do not talk to it directly. To register it:
  claude mcp add --scope user testpool -- node ${fileURLToPath(import.meta.url)}

Tools: suite, list, logs_list, logs_show, cache_status, cache_gc, cache_clear, remote_doctor, remote_up, remote_down,
remote_run, remote_suite, remote_shared, remote_verify, each named testpool_<tool>. Only testpool_remote_* tools can rent AWS machines, and
those refuse without confirm_cost: true.
`);
	process.exit(0);
}

// The CLI command each script is, for running it under `testpool --use`.
const COMMANDS: Record<string, string> = {
	"suite.ts": "suite",
	"remote_suite.ts": "remote",
	"cache.ts": "cache",
	"logs.ts": "logs",
};

const script = (name: string) => fileURLToPath(new URL(`../cli/${name}`, import.meta.url));

const INSTRUCTIONS = `testpool runs a repository's tests in parallel with node:test, pytest, Jest, Vitest, go test or cargo test, and can skip node:test files whose imports have not changed.
Start with testpool_suite with root set to the repository. A red run returns isError with ok: false, the failed labels and each failure's text; testpool_logs_show has the rest.
Every tool takes an optional version to run that exact release.
testpool_suite runs on this machine only. Only testpool_remote_* tools can rent AWS machines; they cost money and refuse to run unless confirm_cost is true. Set it only when the user has asked for a remote run. The remote tools' local_shim or dry_run tries the same path at no cost.
For what these tools do not cover, such as limiting how many suites run at once on this machine, use the CLI: run testpool --help in a shell, or node ${script("testpool.ts")} --help if testpool is not on PATH.`;

const active = new Set<ChildProcess>();

interface Finished {
	code: number;
	stdout: string;
	stderr: string[];
	logFile?: string;
	version?: string;
}

interface Context {
	version?: string;
	signal: AbortSignal;
	_meta?: { progressToken?: string | number };
	sendNotification: (notification: {
		method: "notifications/progress";
		params: { progressToken: string | number; progress: number; message: string };
	}) => Promise<void>;
}

function runCli(name: string, args: readonly string[], cwd: string | undefined, context: Context): Promise<Finished> {
	return new Promise((resolve, reject) => {
		const argv = context.version
			? [script("testpool.ts"), "--use", context.version, COMMANDS[name] ?? name, ...args]
			: [script(name), ...args];
		const child = spawn(process.execPath, argv, {
			...(cwd ? { cwd } : {}),
			stdio: ["ignore", "pipe", "pipe"],
		});
		active.add(child);
		let stdout = "";
		let partial = "";
		let progress = 0;
		const stderr: string[] = [];
		let logFile: string | undefined;
		const token = context._meta?.progressToken;
		const onLine = (line: string) => {
			const log = /^[a-z_]+: log: (.+)$/.exec(line)?.[1];
			if (log) logFile = log;
			else {
				stderr.push(line);
				if (stderr.length > STDERR_LINES) stderr.shift();
			}
			if (token !== undefined) {
				progress += 1;
				void context
					.sendNotification({
						method: "notifications/progress",
						params: { progressToken: token, progress, message: line.slice(0, 300) },
					})
					.catch(() => {});
			}
		};
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
			if (stdout.length > KEEP_BYTES) stdout = stdout.slice(-KEEP_BYTES);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			const lines = (partial + chunk).split("\n");
			partial = lines.pop() ?? "";
			for (const line of lines) if (line) onLine(line);
		});
		let killer: NodeJS.Timeout | undefined;
		const stop = () => {
			child.kill("SIGTERM");
			killer = setTimeout(() => child.kill("SIGKILL"), GRACE_MS);
			killer.unref();
		};
		if (context.signal.aborted) stop();
		else context.signal.addEventListener("abort", stop, { once: true });
		child.on("error", reject);
		child.on("close", (code, signal) => {
			active.delete(child);
			clearTimeout(killer);
			context.signal.removeEventListener("abort", stop);
			if (partial) onLine(partial);
			resolve({
				code: code ?? (signal ? 130 : 1),
				stdout,
				stderr,
				...(logFile ? { logFile } : {}),
				...(context.version ? { version: context.version } : {}),
			});
		});
	});
}

const reply = (payload: Record<string, unknown>, isError: boolean): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify({ testpool_version: VERSION, ...payload }, null, 1) }],
	...(isError ? { isError: true } : {}),
});

function parsed(stdout: string): unknown {
	const lines = stdout.trim().split("\n");
	try {
		return JSON.parse(lines[lines.length - 1] ?? "");
	} catch {
		return undefined;
	}
}

// A result from a CLI that printed JSON (or not): exit code, what it reported, and the log to read for the rest.
function finished(run: Finished, shape: (value: unknown) => unknown = (value) => value): CallToolResult {
	const value = parsed(run.stdout);
	const ok = run.code === 0;
	return reply(
		{
			...(run.version ? { testpool_version: run.version } : {}),
			ok,
			exit_code: run.code,
			...(value === undefined ? { output: run.stdout.trimEnd().slice(-LINE_CHARS * 4) } : { result: shape(value) }),
			...(ok ? {} : { stderr: run.stderr }),
			...(run.logFile ? { log_file: run.logFile } : {}),
		},
		!ok,
	);
}

const refuse = (message: string): CallToolResult => reply({ ok: false, refused: message }, true);
const COST_REFUSAL =
	"this rents AWS machines and costs money, so it needs confirm_cost: true. Set that only when the user has asked for a remote run. To try the path free, testpool_remote_up has dry_run, and testpool_remote_run and testpool_remote_suite have local_shim";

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
const flag = (name: string, value: string | number | boolean | undefined): string[] =>
	!has(value) || value === false ? [] : value === true ? [name] : [name, String(value)];
const shimArgs = (value: string | undefined): string[] => (!has(value) ? [] : [`--local-shim=${value}`]);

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

const versionArg = z
	.string()
	.regex(/^\d+\.\d+\.\d+$/, "must be an exact version such as 1.2.3")
	.optional()
	.describe("Run this exact released version instead of the installed one; the first use installs it");

const runnerName = z.enum(["node", "pytest", "jest", "vitest", "go", "cargo"]);
const runnerArg = z
	.union([runnerName, z.array(runnerName)])
	.optional()
	.describe("Test tool or tools to use (default: every one this repository shows signs of using, or node)");
const runnerFlags = (value: string | readonly string[] | undefined): string[] =>
	[value ?? []].flat().flatMap((name) => ["--runner", name]);

const server = new McpServer({ name: "testpool", version: VERSION }, { instructions: INSTRUCTIONS });

// Every tool takes `version`, and the CLI it runs is then that release.
function tool<T extends z.ZodRawShape>(
	name: string,
	definition: {
		title: string;
		description: string;
		inputSchema: z.ZodObject<T>;
		annotations: ToolAnnotations;
	},
	handler: (args: z.output<z.ZodObject<T>>, context: Context) => Promise<CallToolResult>,
): void {
	server.registerTool(
		name,
		{ ...definition, inputSchema: definition.inputSchema.extend({ version: versionArg }) },
		(args: Record<string, unknown>, extra: unknown) =>
			handler(args as z.output<z.ZodObject<T>>, {
				...(extra as Context),
				...(typeof args.version === "string" ? { version: args.version } : {}),
			}),
	);
}

tool(
	"testpool_suite",
	{
		title: "Run a repository's tests",
		description:
			"Run a repository's tests in parallel with node:test, pytest, Jest, Vitest, go test or cargo test, detecting which it uses; one process per file, or per package for go and cargo. Returns ok, total, skipped, failed labels, each failure's text and the log file. With cache (the default) a test whose inputs are unchanged since it passed, under 14 days ago, is skipped: node:test, Jest and Vitest by their import closure (needs a tsconfig.json at root) and what their last run read, pytest by what its last run read, go by go's own test cache, cargo by its local packages' files. not_cacheable counts the tests that cannot be skipped next time either. Runs on this machine only and never rents; to share a node:test run with rented AWS machines, use testpool_remote_shared.",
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
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	},
	async (a, context) => {
		const args = [
			"--json",
			"--root",
			a.root,
			...runnerFlags(a.runner),
			...flag("--jobs", a.jobs),
			...flag("--timeout", a.timeout_seconds),
			...flag("--full", a.full),
			// both passed through, so that the CLI refuses cache: false with a ledger as a contradiction
			...(a.ledger ? ["--ledger", a.ledger] : []),
			...(a.cache === false ? ["--no-cache"] : []),
			...(a.globs?.length ? ["--", ...a.globs] : []),
		];
		return finished(await runCli("suite.ts", args, a.root, context), suiteShape);
	},
);

tool(
	"testpool_list",
	{
		title: "List a repository's tests",
		description: "List the test files testpool_suite would run. Runs nothing.",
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
			await runCli(
				"suite.ts",
				[
					"--json",
					"--list",
					"--root",
					a.root,
					...runnerFlags(a.runner),
					...(a.globs?.length ? ["--", ...a.globs] : []),
				],
				a.root,
				context,
			),
		),
);

tool(
	"testpool_logs_list",
	{
		title: "List past runs",
		description:
			"This project's past runs, newest first: tool, arguments, exit code, duration, steps, red steps, log file.",
		inputSchema: z.strictObject({ root, limit: positive.optional().describe("How many runs (default 20)") }),
		annotations: { readOnlyHint: true },
	},
	async (a, context) =>
		finished(
			await runCli("logs.ts", ["list", "--json", "--root", a.root, ...flag("--limit", a.limit)], a.root, context),
		),
);

tool(
	"testpool_logs_show",
	{
		title: "Show one past run",
		description:
			"One run's log: arguments, steps, aws commands and exit code in full, plus the last lines of what it printed. A run with no run_end row was killed or is still going.",
		inputSchema: z.strictObject({
			root,
			run: z.string().optional().describe("Run name from testpool_logs_list (default: the latest)"),
			output_lines: positive.optional().describe(`How many printed lines to keep (default ${SHOW_OUTPUT_LINES})`),
		}),
		annotations: { readOnlyHint: true },
	},
	async (a, context) => {
		const run = await runCli(
			"logs.ts",
			["show", "--json", "--root", a.root, "--", a.run ?? "latest"],
			a.root,
			context,
		);
		const keep = a.output_lines ?? SHOW_OUTPUT_LINES;
		return finished(run, (value) => {
			const { rows, ...rest } = value as { rows: { kind?: string }[] };
			let printed = rows.filter((r) => r.kind === "out").length;
			const omitted = Math.max(0, printed - keep);
			return {
				...rest,
				output_lines_omitted: omitted,
				rows: rows.filter((r) => r.kind !== "out" || printed-- <= keep),
			};
		});
	},
);

tool(
	"testpool_cache_status",
	{
		title: "See the caches",
		description: "Each project's cache with its size, last use and source directory, and the lifecycle settings.",
		inputSchema: z.strictObject({}),
		annotations: { readOnlyHint: true },
	},
	async (_a, context) => finished(await runCli("cache.ts", ["status", "--json"], undefined, context)),
);

tool(
	"testpool_cache_gc",
	{
		title: "Apply the cache lifecycle",
		description: "Remove what the cache lifecycle says should go. It also runs by itself at most once a day.",
		inputSchema: z.strictObject({ dry_run: z.boolean().optional().describe("Only report what would go") }),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
	},
	async (a, context) =>
		finished(await runCli("cache.ts", ["gc", "--json", ...flag("--dry-run", a.dry_run)], undefined, context)),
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
	async (a, context) => {
		if (!a.root === !a.all) return refuse("give exactly one of root or all: true");
		const target = a.all ? ["--all"] : ["--root", a.root ?? ""];
		return finished(await runCli("cache.ts", ["clear", "--json", ...target], undefined, context));
	},
);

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
			await runCli(
				"remote_suite.ts",
				["doctor", "--json", ...flag("--task", a.task), ...shimArgs(a.local_shim)],
				undefined,
				context,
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
	async (a, context) => {
		if (!a.dry_run && !a.confirm_cost) return refuse(COST_REFUSAL);
		const args = [
			"up",
			...(a.dry_run ? ["--dry-run"] : ["--yes"]),
			...flag("--task", a.task),
			...(has(a.keep_minutes) ? ["--keep-minutes", String(a.keep_minutes)] : []),
		];
		return finished(await runCli("remote_suite.ts", args, undefined, context));
	},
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
			await runCli(
				"remote_suite.ts",
				["down", ...flag("--dry-run", a.dry_run), ...flag("--task", a.task)],
				undefined,
				context,
			),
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
	async (a, context) => {
		if (!has(a.local_shim) && !a.confirm_cost) return refuse(COST_REFUSAL);
		const args = [
			"run",
			"--json",
			"--tree",
			a.root,
			...(has(a.local_shim) ? shimArgs(a.local_shim) : ["--yes"]),
			...flag("--task", a.task),
			...flag("--tail", a.tail),
			"--",
			...a.command,
		];
		return finished(await runCli("remote_suite.ts", args, a.root, context));
	},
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
	async (a, context) => {
		if (!has(a.local_shim) && !a.confirm_cost) return refuse(COST_REFUSAL);
		const args = [
			"suite",
			"--json",
			"--tree",
			a.root,
			...(has(a.local_shim) ? shimArgs(a.local_shim) : ["--yes"]),
			...flag("--task", a.task),
			...(a.only ?? []).flatMap((label) => ["--only", label]),
		];
		return finished(await runCli("remote_suite.ts", args, a.root, context));
	},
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
	async (a, context) => {
		if (!a.confirm_cost) return refuse(COST_REFUSAL);
		const args = [
			"--json",
			"--root",
			a.root,
			...runnerFlags(a.runner),
			...flag("--jobs", a.jobs),
			...flag("--full", a.full),
			...(a.ledger ? ["--ledger", a.ledger] : a.cache === true ? ["--cache"] : []),
			"--remote",
			"--yes",
		];
		return finished(await runCli("suite.ts", args, a.root, context), suiteShape);
	},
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
	async (a, context) => {
		if (!has(a.local_shim) && !a.confirm_cost) return refuse(COST_REFUSAL);
		const args = [
			"verify",
			"--json",
			"--tree",
			a.root,
			...(has(a.local_shim) ? shimArgs(a.local_shim) : ["--yes"]),
			...flag("--keep-minutes", a.keep_minutes),
			...(a.globs?.length ? ["--", ...a.globs] : []),
		];
		return finished(await runCli("remote_suite.ts", args, a.root, context));
	},
);

// A client that goes away takes its running children with it. Rented machines stay until their deadline.
function stopChildren(): void {
	for (const child of active) {
		child.kill("SIGTERM");
		setTimeout(() => child.kill("SIGKILL"), GRACE_MS).unref();
	}
}

const transport = new StdioServerTransport();
transport.onclose = stopChildren;
for (const name of ["SIGTERM", "SIGINT"] as const)
	process.on(name, () => {
		stopChildren();
		process.exit(0);
	});
process.stdin.on("end", stopChildren);
await server.connect(transport);

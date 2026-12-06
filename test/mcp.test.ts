// The MCP server end to end, through the SDK's own client over stdio: fixture repositories in temp directories, a fake
// `aws` on PATH that records any call, and never a real machine.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { VERSION } from "../src/core/version.ts";

const SERVER = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "testpool-mcp-")));
const AWS_MARK = join(sandbox, "aws-called");
const bin = join(sandbox, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "aws"), `#!/bin/sh\necho "$*" >> "${AWS_MARK}"\necho refused >&2\nexit 1\n`);
chmodSync(join(bin, "aws"), 0o755);

const ENV: Record<string, string> = {
	...(process.env as Record<string, string>),
	PATH: `${bin}${delimiter}${process.env.PATH}`,
	TESTPOOL_CACHE_DIR: join(sandbox, "cache"),
	TESTPOOL_STATE_DIR: join(sandbox, "state"),
	REMOTE_SUITE_STATE_DIR: join(sandbox, "remote"),
	SUITE_SLOTS_DIR: join(sandbox, "slots"),
};

let repos = 0;
function repo(tests: Record<string, string>, options: { tsconfig?: boolean } = {}): string {
	repos += 1;
	const dir = join(sandbox, `repo${repos}`);
	mkdirSync(join(dir, "test"), { recursive: true });
	for (const [name, body] of Object.entries(tests)) writeFileSync(join(dir, "test", name), body);
	writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
	if (options.tsconfig !== false)
		writeFileSync(
			join(dir, "tsconfig.json"),
			'{"compilerOptions":{"allowImportingTsExtensions":true,"noEmit":true}}\n',
		);
	const git = (...args: string[]) =>
		assert.equal(
			spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir }).status,
			0,
		);
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "fixture");
	return dir;
}
const GREEN = `import { test } from "node:test";\ntest("green", () => {});\n`;
const RED = `import { test } from "node:test";\ntest("red", () => { throw new Error("the failure text"); });\n`;

const open: Client[] = [];
async function connect(env: Record<string, string> = ENV): Promise<Client> {
	const client = new Client({ name: "test", version: "0" });
	await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "ignore" }));
	open.push(client);
	return client;
}
after(async () => {
	await Promise.all(open.map((c) => c.close()));
});

// biome-ignore lint/suspicious/noExplicitAny: these tests read loosely shaped JSON replies
type Loose = Record<string, any>;
interface Reply {
	isError: boolean;
	body: Loose;
}
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Reply> {
	const result = (await client.callTool({ name, arguments: args })) as {
		isError?: boolean;
		content: { text: string }[];
	};
	const text = result.content[0]?.text ?? "";
	let body: Loose;
	try {
		body = JSON.parse(text);
	} catch {
		body = { text };
	}
	return { isError: result.isError === true, body };
}
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
async function until(what: string, check: () => boolean, ms = 30_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

describe("testpool MCP server", () => {
	it("tells an agent where everything is, with no command line to fall back on", async () => {
		const instructions = (await connect()).getInstructions() ?? "";
		assert.match(instructions, /testpool_slot_run/);
		assert.match(instructions, /slot/);
		assert.doesNotMatch(instructions, /--help|CLI|shell/);
	});

	// Every capability the command line had (0.6.x), by the tool and argument that now carries it.
	it("covers everything the command line did", async () => {
		const { tools } = await (await connect()).listTools();
		const args = (name: string) => Object.keys(tools.find((t) => t.name === name)?.inputSchema.properties ?? {});
		const covered: [string, string, string | null][] = [
			["suite", "testpool_suite", null],
			["suite --list", "testpool_list", null],
			["suite --runner", "testpool_suite", "runner"],
			["suite --jobs", "testpool_suite", "jobs"],
			["suite --timeout", "testpool_suite", "timeout_seconds"],
			["suite --no-cache", "testpool_suite", "cache"],
			["suite --full", "testpool_suite", "full"],
			["suite --ledger", "testpool_suite", "ledger"],
			["suite globs", "testpool_suite", "globs"],
			["suite --remote --yes", "testpool_remote_shared", "confirm_cost"],
			["slot run -- testpool suite", "testpool_suite", "slot"],
			["slot run -- COMMAND", "testpool_slot_run", "command"],
			["slot run --slot-name", "testpool_slot_run", "slot_name"],
			["slot status", "testpool_slot_status", null],
			["remote doctor", "testpool_remote_doctor", "local_shim"],
			["remote up --dry-run", "testpool_remote_up", "dry_run"],
			["remote up --keep-minutes", "testpool_remote_up", "keep_minutes"],
			["remote down --dry-run", "testpool_remote_down", "dry_run"],
			["remote run --tail", "testpool_remote_run", "tail"],
			["remote suite --only", "testpool_remote_suite", "only"],
			["remote verify PATTERN", "testpool_remote_verify", "globs"],
			["remote verify --keep-minutes", "testpool_remote_verify", "keep_minutes"],
			["remote --task", "testpool_remote_run", "task"],
			["cache status", "testpool_cache_status", null],
			["cache gc --dry-run", "testpool_cache_gc", "dry_run"],
			["cache clear --all", "testpool_cache_clear", "all"],
			["logs list --limit", "testpool_logs_list", "limit"],
			["logs show RUN", "testpool_logs_show", "run"],
			["logs show --raw", "testpool_logs_show", "raw"],
			["logs gc --dry-run", "testpool_logs_gc", "dry_run"],
			["--use VERSION", "testpool_suite", "version"],
		];
		for (const [was, name, arg] of covered) {
			assert.ok(
				tools.some((t) => t.name === name),
				`${was}: no ${name}`,
			);
			if (arg) assert.ok(args(name).includes(arg), `${was}: ${name} has no ${arg}`);
		}
		// logs path: the directory comes with every list
		const root = repo({ "a.test.ts": GREEN });
		const client = await connect();
		const listed = await call(client, "testpool_logs_list", { root });
		assert.match(listed.body.result.directory, /runs$/);
	});

	it("lists every tool with a description, and marks what destroys", async () => {
		const { tools } = await (await connect()).listTools();
		assert.deepEqual(tools.map((t) => t.name).sort(), [
			"testpool_cache_clear",
			"testpool_cache_gc",
			"testpool_cache_status",
			"testpool_list",
			"testpool_logs_gc",
			"testpool_logs_list",
			"testpool_logs_show",
			"testpool_remote_doctor",
			"testpool_remote_down",
			"testpool_remote_run",
			"testpool_remote_shared",
			"testpool_remote_suite",
			"testpool_remote_up",
			"testpool_remote_verify",
			"testpool_slot_run",
			"testpool_slot_status",
			"testpool_suite",
		]);
		for (const tool of tools) assert.ok((tool.description ?? "").length > 20, tool.name);
		const hint = (name: string) => tools.find((t) => t.name === name)?.annotations;
		assert.equal(hint("testpool_cache_clear")?.destructiveHint, true);
		assert.equal(hint("testpool_remote_down")?.destructiveHint, true);
		assert.equal(hint("testpool_list")?.readOnlyHint, true);
		assert.equal(hint("testpool_remote_doctor")?.readOnlyHint, false);
		assert.equal(hint("testpool_suite")?.openWorldHint, false);
		assert.equal(hint("testpool_remote_shared")?.openWorldHint, true);
		const suiteInput = tools.find((t) => t.name === "testpool_suite")?.inputSchema.properties ?? {};
		assert.deepEqual(
			Object.keys(suiteInput).filter((name) => /remote|cost|task|shim/.test(name)),
			[],
		);
	});

	it("runs a green suite, then skips it from this project's cache", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN, "b.test.ts": GREEN });
		const first = await call(client, "testpool_suite", { root });
		assert.equal(first.isError, false);
		assert.equal(first.body.ok, true);
		assert.equal(first.body.result.total, 2);
		assert.equal(first.body.result.skipped, 0);
		assert.equal(first.body.result.passed, 2);
		assert.deepEqual(first.body.result.passed_labels, ["test/a.test.ts", "test/b.test.ts"]);
		assert.deepEqual(first.body.result.skipped_labels, []);
		assert.equal(first.body.testpool_version, VERSION);
		assert.ok(existsSync(first.body.result.log_file), "the log file it names exists");
		const second = await call(client, "testpool_suite", { root });
		assert.equal(second.body.result.skipped, 2);
		assert.deepEqual(second.body.result.skipped_labels, ["test/a.test.ts", "test/b.test.ts"]);
		assert.deepEqual(second.body.result.passed_labels, []);
		const uncached = await call(client, "testpool_suite", { root, cache: false });
		assert.equal(uncached.body.result.skipped, 0);
		// cache: false with a ledger contradicts itself, as on the CLI, rather than reusing the ledger's greens
		const both = await call(client, "testpool_suite", { root, cache: false, ledger: "ledger" });
		assert.equal(both.isError, true);
		assert.equal(both.body.exit_code, 2, JSON.stringify(both.body));
	});

	it("says so when nothing can be skipped for want of a tsconfig.json", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN }, { tsconfig: false });
		await call(client, "testpool_suite", { root });
		const second = await call(client, "testpool_suite", { root });
		assert.equal(second.body.result.skipped, 0);
		assert.equal(second.body.result.not_cacheable, 1);
		const uncached = await call(client, "testpool_suite", { root, cache: false });
		assert.equal(uncached.body.result.not_cacheable, undefined);
	});

	it("reports a red suite as an error, with the label and the failure's text", async () => {
		const root = repo({ "ok.test.ts": GREEN, "bad.test.ts": RED });
		const { isError, body } = await call(await connect(), "testpool_suite", { root });
		assert.equal(isError, true);
		assert.equal(body.ok, false);
		assert.equal(body.exit_code, 1);
		assert.equal(body.result.failed.length, 1);
		assert.match(body.result.failed[0], /bad/);
		assert.equal(body.result.failures.length, 1);
		assert.match(JSON.stringify(body.result.failures[0]), /the failure text/);
	});

	it("reports nothing matched as an error, not a pass", async () => {
		const root = repo({ "a.test.ts": GREEN });
		const { isError, body } = await call(await connect(), "testpool_suite", { root, globs: ["test/none*.test.ts"] });
		assert.equal(isError, true);
		assert.match(body.result.error, /no node tests matched/);
	});

	it("lists tests without running them", async () => {
		const root = repo({ "a.test.ts": RED });
		const { isError, body } = await call(await connect(), "testpool_list", { root });
		assert.equal(isError, false);
		assert.deepEqual(body.result.tests.length, 1);
	});

	it("refuses every paid action without confirm_cost, and never reaches aws", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const cases: [string, Record<string, unknown>][] = [
			["testpool_remote_shared", { root }],
			["testpool_remote_shared", { root, confirm_cost: false }],
			["testpool_remote_up", {}],
			["testpool_remote_run", { root, command: ["true"] }],
			["testpool_remote_suite", { root }],
			["testpool_remote_verify", { root }],
		];
		for (const [name, args] of cases) {
			const { isError, body } = await call(client, name, args);
			assert.equal(isError, true, name);
			assert.match(body.refused, /confirm_cost/, name);
		}
		assert.equal(existsSync(AWS_MARK), false, "aws was never called");
	});

	it("testpool_suite cannot rent, even with the remote on", async () => {
		const client = await connect({
			...ENV,
			REMOTE_SUITE_SHIM: join(sandbox, "shim-local-only"),
			REMOTE_SUITE_CFG: JSON.stringify({ enabled: true, host: "shim", instances: 1, user: "suite" }),
		});
		const root = repo({ "a.test.ts": GREEN });
		for (const extra of [{ remote: true }, { remote: true, confirm_cost: true }, { confirm_cost: true }]) {
			const refused = await call(client, "testpool_suite", { root, ...extra });
			assert.equal(refused.isError, true, JSON.stringify(extra));
			assert.match(refused.body.text, /Unrecognized key/, JSON.stringify(extra));
		}
		assert.equal(existsSync(join(sandbox, "shim-local-only")), false, "the machine was never touched");
		const local = await call(client, "testpool_suite", { root, full: true });
		assert.equal(local.isError, false);
		assert.deepEqual(local.body.result.passed_labels, ["test/a.test.ts"]);
		assert.equal(existsSync(join(sandbox, "shim-local-only")), false, "the local run stayed local");
		assert.equal(existsSync(AWS_MARK), false, "aws was never called");
	});

	it("testpool_remote_shared shares a run with the machine, after its gate", async () => {
		const shim = join(sandbox, "shim-shared");
		const client = await connect({
			...ENV,
			REMOTE_SUITE_SHIM: shim,
			REMOTE_SUITE_CFG: JSON.stringify({ enabled: true, host: "shim", instances: 1, user: "suite" }),
		});
		const root = repo({ "a.test.ts": GREEN });
		assert.match((await call(client, "testpool_remote_shared", { root })).body.refused, /confirm_cost/);
		assert.equal(existsSync(shim), false, "the gate stopped it before the machine");
		const ran = await call(client, "testpool_remote_shared", { root, confirm_cost: true, full: true });
		assert.equal(ran.isError, false, JSON.stringify(ran.body));
		assert.deepEqual(ran.body.result.passed_labels, ["test/a.test.ts"]);
		assert.equal(existsSync(shim), true, "the run went through the machine");
		// rented machines trace nothing, so a shared run reuses an earlier green only when asked to
		const again = await call(client, "testpool_remote_shared", { root, confirm_cost: true });
		assert.equal(again.body.result.skipped, 0, JSON.stringify(again.body));
		const reused = await call(client, "testpool_remote_shared", { root, confirm_cost: true, cache: true });
		assert.equal(reused.body.result.skipped, 1, JSON.stringify(reused.body));
		const off = await connect();
		const disabled = await call(off, "testpool_remote_shared", { root, confirm_cost: true });
		assert.equal(disabled.isError, true);
		assert.equal(disabled.body.exit_code, 2);
	});

	it("testpool_remote_verify reports through a shim as not verified, and reaches aws only with confirm_cost", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const shim = join(sandbox, "shim-verify");
		const free = await call(client, "testpool_remote_verify", { root, local_shim: shim });
		assert.equal(free.isError, true);
		assert.equal(free.body.exit_code, 4);
		assert.equal(free.body.result.verified, false);
		assert.equal(free.body.result.ok, true);
		assert.match(free.body.result.reasons.join(), /local directory/);
		assert.equal(existsSync(AWS_MARK), false, "aws was never called");
		const paid = await call(client, "testpool_remote_verify", { root, confirm_cost: true });
		assert.equal(paid.body.exit_code, 3, JSON.stringify(paid.body));
		assert.ok(existsSync(AWS_MARK), "aws was called");
		rmSync(AWS_MARK, { force: true });
	});

	it("does not take a glob, a run name or a shim directory for a flag", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		for (const globs of [["--remote", "--yes"], ["--help"], ["--list"], ["--root", "/tmp"]]) {
			assert.equal((await call(client, "testpool_list", { root, globs })).isError, true, globs.join(" "));
			const ran = await call(client, "testpool_suite", { root, globs });
			assert.equal(ran.isError, true, globs.join(" "));
			assert.match(ran.body.result.error, /no node tests matched/, globs.join(" "));
		}
		for (const run of ["--help", "--raw"]) {
			assert.equal((await call(client, "testpool_logs_show", { root, run })).isError, true, run);
		}
		const asTask = await call(client, "testpool_remote_run", {
			root,
			command: ["false"],
			task: "-h",
			local_shim: "",
		});
		assert.equal(asTask.isError, true);
		assert.doesNotMatch(JSON.stringify(asTask.body), /usage:/);
		const shimDash = await call(client, "testpool_remote_run", { root, command: ["false"], local_shim: "-h" });
		assert.equal(shimDash.isError, true);
		assert.doesNotMatch(JSON.stringify(shimDash.body), /usage:/);
		assert.equal(
			(await call(client, "testpool_remote_suite", { root, only: ["--help"], local_shim: "" })).isError,
			true,
		);
		assert.equal(existsSync(AWS_MARK), false, "aws was never called");
	});

	it("refuses what remote would ignore, and a keep_minutes that would start no watcher", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		for (const extra of [{ globs: ["test/a.test.ts"] }, { timeout_seconds: 5 }]) {
			const { isError, body } = await call(client, "testpool_remote_shared", { root, confirm_cost: true, ...extra });
			assert.equal(isError, true, JSON.stringify(extra));
			assert.match(body.text, /Unrecognized key/, JSON.stringify(extra));
		}
		assert.equal((await call(client, "testpool_remote_up", { keep_minutes: 0, confirm_cost: true })).isError, true);
		assert.equal(existsSync(AWS_MARK), false, "aws was never called");
	});

	it("with confirm_cost, up does reach aws", async () => {
		const { isError, body } = await call(await connect(), "testpool_remote_up", { confirm_cost: true, task: "gate" });
		assert.equal(isError, true); // the fake aws refuses
		assert.equal(body.exit_code, 3);
		assert.ok(existsSync(AWS_MARK), "aws was called");
	});

	it("runs a command through local_shim at no cost and passes its exit code", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const shim = join(sandbox, "shim");
		const before = existsSync(AWS_MARK) ? readFileSync(AWS_MARK, "utf8") : "";
		const good = await call(client, "testpool_remote_run", {
			root,
			command: ["sh", "-c", "echo hello"],
			local_shim: shim,
		});
		assert.equal(good.isError, false);
		assert.deepEqual(good.body.result.tail, ["hello"]);
		assert.ok(existsSync(good.body.log_file));
		const bad = await call(client, "testpool_remote_run", {
			root,
			command: ["sh", "-c", "exit 7"],
			local_shim: shim,
		});
		assert.equal(bad.isError, true);
		assert.equal(bad.body.exit_code, 7);
		assert.equal(existsSync(AWS_MARK) ? readFileSync(AWS_MARK, "utf8") : "", before, "aws was not called");
	});

	it("rejects arguments the schema does not know, and a relative root", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		assert.equal((await call(client, "testpool_suite", { root, ful: true })).isError, true);
		assert.equal((await call(client, "testpool_suite", { root: "." })).isError, true);
		assert.equal((await call(client, "testpool_suite", { root: join(root, "missing") })).isError, true);
	});

	it("reads back runs through the log tools, keeping steps while trimming printed lines", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		await call(client, "testpool_suite", { root });
		const list = await call(client, "testpool_logs_list", { root });
		assert.equal(list.body.result.total, 1);
		assert.equal(list.body.result.runs[0].exit_code, 0);
		const show = await call(client, "testpool_logs_show", { root, output_lines: 1 });
		const rows: { kind: string }[] = show.body.result.rows;
		assert.equal(rows.filter((r) => r.kind === "out").length, 1);
		assert.ok(show.body.result.output_lines_omitted > 0);
		assert.ok(rows.some((r) => r.kind === "step"));
		assert.ok(rows.some((r) => r.kind === "run_end"));
		const none = await call(client, "testpool_logs_show", { root, run: "no-such-run" });
		assert.equal(none.isError, true);
	});

	it("returns a log file as written, and applies log retention", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		await call(client, "testpool_suite", { root });
		const raw = await call(client, "testpool_logs_show", { root, raw: true });
		const lines = String(raw.body.result.raw)
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		assert.equal(lines[0].kind, "run_start");
		assert.equal(lines.at(-1).kind, "run_end");
		const gc = await call(client, "testpool_logs_gc", { dry_run: true });
		assert.equal(gc.isError, false);
		assert.equal(gc.body.result.dry_run, true);
		assert.ok(Array.isArray(gc.body.result.removed));
		assert.equal(typeof gc.body.result.retain_days, "number");
	});

	it("runs a command in a suite slot, passing its exit code and its last lines", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const ran = await call(client, "testpool_slot_run", {
			root,
			command: ["sh", "-c", "echo one; echo two; echo three; exit 7"],
			tail: 2,
		});
		assert.equal(ran.isError, true);
		assert.equal(ran.body.exit_code, 7);
		assert.deepEqual(ran.body.result.tail, ["two", "three"]);
		const green = await call(client, "testpool_slot_run", { root, command: ["true"] });
		assert.equal(green.body.exit_code, 0);
		const status = await call(client, "testpool_slot_status", {});
		assert.equal(status.body.result.in_use, 0);
		assert.ok(status.body.result.slots >= 1);
	});

	it("shows a slot held by a running command, and frees it after", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const flag = join(sandbox, "slot-held");
		const go = join(sandbox, "slot-go");
		const running = call(client, "testpool_slot_run", {
			root,
			command: ["sh", "-c", `touch "${flag}"; while [ ! -e "${go}" ]; do sleep 0.05; done`],
			slot_name: "held",
		});
		await until("the command to start", () => existsSync(flag));
		const held = await call(client, "testpool_slot_status", {});
		assert.equal(held.body.result.in_use, 1);
		writeFileSync(go, "");
		assert.equal((await running).body.exit_code, 0);
		assert.equal((await call(client, "testpool_slot_status", {})).body.result.in_use, 0);
	});

	it("runs a suite inside a slot", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const run = await call(client, "testpool_suite", { root, slot: "suite" });
		assert.equal(run.isError, false);
		assert.equal(run.body.result.total, 1);
	});

	it("sees and clears caches, needing exactly one target", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		await call(client, "testpool_suite", { root });
		const status = await call(client, "testpool_cache_status", {});
		assert.ok(status.body.result.projects.some((p: { source?: string }) => p.source === join(root, ".git")));
		assert.equal((await call(client, "testpool_cache_clear", {})).isError, true);
		assert.equal((await call(client, "testpool_cache_clear", { root, all: true })).isError, true);
		const cleared = await call(client, "testpool_cache_clear", { root });
		assert.equal(cleared.body.result.removed.length, 1);
		const again = await call(client, "testpool_suite", { root });
		assert.equal(again.body.result.skipped, 0);
	});

	it("sends progress while a suite runs", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const seen: string[] = [];
		await client.callTool({ name: "testpool_suite", arguments: { root } }, undefined, {
			onprogress: (p) => seen.push(p.message ?? ""),
		});
		assert.ok(seen.length > 0);
	});

	const SLEEPER = (mark: string) =>
		`import { writeFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("sleeps", async () => {\n\twriteFileSync(${JSON.stringify(mark)}, String(process.pid));\n\tawait new Promise((r) => setTimeout(r, 600000));\n});\n`;

	it("stops the running tests when the request is cancelled", async () => {
		const client = await connect();
		const mark = join(sandbox, "cancel-pid");
		const root = repo({ "a.test.ts": SLEEPER(mark) });
		const controller = new AbortController();
		const pending = client.callTool({ name: "testpool_suite", arguments: { root } }, undefined, {
			signal: controller.signal,
		});
		await until("the test to start", () => existsSync(mark));
		const pid = Number(readFileSync(mark, "utf8"));
		assert.equal(alive(pid), true);
		controller.abort();
		await assert.rejects(pending);
		await until("the test to stop", () => !alive(pid));
	});

	it("stops the running tests when the client goes away", async () => {
		const client = await connect();
		const mark = join(sandbox, "gone-pid");
		const root = repo({ "a.test.ts": SLEEPER(mark) });
		const pending = client.callTool({ name: "testpool_suite", arguments: { root } }).catch(() => {});
		await until("the test to start", () => existsSync(mark));
		const pid = Number(readFileSync(mark, "utf8"));
		await client.close();
		await pending;
		await until("the test to stop", () => !alive(pid));
	});

	it("stops a remote_run command when the request is cancelled", async () => {
		const client = await connect();
		const mark = join(sandbox, "run-pid");
		const root = repo({ "a.test.ts": GREEN });
		const controller = new AbortController();
		const pending = client.callTool(
			{
				name: "testpool_remote_run",
				arguments: {
					root,
					command: ["sh", "-c", `echo $$ > ${mark}; exec sleep 600`],
					local_shim: join(sandbox, "shim-cancel"),
				},
			},
			undefined,
			{ signal: controller.signal },
		);
		await until("the command to start", () => existsSync(mark) && readFileSync(mark, "utf8").trim() !== "");
		const pid = Number(readFileSync(mark, "utf8"));
		assert.equal(alive(pid), true);
		controller.abort();
		await assert.rejects(pending);
		await until("the command to stop", () => !alive(pid));
	});

	it("stops a routed suite when the request is cancelled, and when the client goes away", async () => {
		for (const how of ["cancel", "gone"]) {
			const client = await connect({
				...ENV,
				REMOTE_SUITE_SHIM: join(sandbox, "shim-routed"),
				REMOTE_SUITE_CFG: JSON.stringify({ enabled: true, host: "shim", instances: 1, user: "suite" }),
			});
			const mark = join(sandbox, `routed-${how}`);
			const root = repo({ "a.test.ts": SLEEPER(mark) });
			const controller = new AbortController();
			const pending = client
				.callTool(
					{ name: "testpool_remote_shared", arguments: { root, confirm_cost: true, full: true } },
					undefined,
					{
						signal: controller.signal,
					},
				)
				.catch(() => {});
			await until("the test to start", () => existsSync(mark));
			const pid = Number(readFileSync(mark, "utf8"));
			if (how === "cancel") controller.abort();
			else await client.close();
			await pending;
			await until("the test to stop", () => !alive(pid));
		}
	});

	it("takes a runner, and reports which ran", async () => {
		const client = await connect();
		const root = repo({ "a.test.ts": GREEN });
		const ran = await call(client, "testpool_suite", { root, runner: "node" });
		assert.deepEqual(ran.body.result.runners, ["node"]);
		const listed = await call(client, "testpool_list", { root, runner: "node" });
		assert.deepEqual(listed.body.result.runners, ["node"]);
		assert.equal((await call(client, "testpool_suite", { root, runner: "mocha" })).isError, true);
		const paid = await call(client, "testpool_remote_shared", { root, runner: "pytest" });
		assert.match(paid.body.refused, /confirm_cost/);
	});

	it("runs the release a call names, and keeps its gates", async () => {
		// A release whose server answers every call with what it was asked.
		const source = join(sandbox, "releases");
		mkdirSync(join(source, "src/mcp"), { recursive: true });
		writeFileSync(
			join(source, "src/mcp/server.ts"),
			`import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
	const m = JSON.parse(line);
	if (m.method === "initialize")
		send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "r", version: "1.0.0" } } });
	else if (m.method === "tools/call")
		send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ testpool_version: "1.0.0", tool: m.params.name, args: m.params.arguments }) }] } });
	else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
}
`,
		);
		writeFileSync(join(source, "package.json"), '{"name":"f","version":"0.0.0","type":"module"}\n');
		writeFileSync(
			join(source, "package-lock.json"),
			'{"name":"f","version":"0.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"f","version":"0.0.0"}}}\n',
		);
		const git = (...args: string[]) =>
			assert.equal(
				spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: source })
					.status,
				0,
			);
		git("init", "-q");
		git("add", "-A");
		git("commit", "-qm", "r");
		git("tag", "v1.0.0");
		const client = await connect({
			...ENV,
			TESTPOOL_SOURCE_REPO: source,
			TESTPOOL_VERSIONS_DIR: join(sandbox, "versions"),
		});
		const root = repo({ "a.test.ts": GREEN });
		const pinned = await call(client, "testpool_suite", { root, version: "1.0.0" });
		assert.equal(pinned.body.testpool_version, "1.0.0");
		assert.equal(pinned.body.tool, "testpool_suite");
		assert.deepEqual(pinned.body.args, { root });
		const uncached = await call(client, "testpool_suite", { root, version: "1.0.0", cache: false });
		assert.deepEqual(uncached.body.args, { root, cache: false });
		const cache = await call(client, "testpool_cache_status", { version: "1.0.0" });
		assert.equal(cache.body.tool, "testpool_cache_status");
		const unknown = await call(client, "testpool_suite", { root, version: "9.9.9" });
		assert.equal(unknown.isError, true);
		assert.match(JSON.stringify(unknown.body.stderr), /no release 9\.9\.9/);
		assert.equal((await call(client, "testpool_suite", { root, version: "latest" })).isError, true);
		const paid = await call(client, "testpool_remote_up", { version: "1.0.0" });
		assert.match(paid.body.refused, /confirm_cost/);
		const both = await call(client, "testpool_cache_clear", { version: "1.0.0" });
		assert.match(both.body.refused, /exactly one/);
		const current = await call(client, "testpool_cache_status", {});
		assert.equal(current.body.testpool_version, VERSION);
		assert.ok(Array.isArray(current.body.result.projects));
	});

	it("keeps stdout to protocol messages while tests print", async () => {
		const root = repo({
			"a.test.ts": `import { test } from "node:test";\ntest("loud", () => { console.log("noise"); });\n`,
			"b.test.ts": RED,
		});
		const child = spawn(process.execPath, [SERVER], { env: ENV, stdio: ["pipe", "pipe", "ignore"] });
		let stdout = "";
		child.stdout.setEncoding("utf8").on("data", (c: string) => {
			stdout += c;
		});
		const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);
		send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
		});
		send({ jsonrpc: "2.0", method: "notifications/initialized" });
		send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "testpool_suite", arguments: { root }, _meta: { progressToken: "p" } },
		});
		await until("the result", () => stdout.includes('"id":2'));
		child.kill();
		const lines = stdout.trim().split("\n");
		assert.ok(lines.length >= 3);
		for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, "2.0", line.slice(0, 80));
	});
});

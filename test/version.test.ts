// version, the argument every tool takes, against a throwaway repository of releases, so no test depends on this
// repository's own tags. Each release's MCP server answers every call with its version, the tool and the arguments.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { VERSION } from "../src/core/version.ts";
import { toolCall } from "./helpers/tool_call.ts";

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "testpool-version-")));
const source = join(sandbox, "source");
const versions = join(sandbox, "versions");
const ENV = {
	...process.env,
	TESTPOOL_SOURCE_REPO: source,
	TESTPOOL_VERSIONS_DIR: versions,
	TESTPOOL_STATE_DIR: join(sandbox, "state"),
	TESTPOOL_CACHE_DIR: join(sandbox, "cache"),
};
const call = (name: string, args: Record<string, unknown>) => toolCall(name, args, { env: ENV });
const git = (...args: string[]) =>
	assert.equal(
		spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: source }).status,
		0,
	);

// A raw JSON-RPC server over stdio, so a release needs no installed dependency.
function release(version: string, exitCode: number): void {
	writeFileSync(
		join(source, "src/mcp/server.ts"),
		`import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
	const m = JSON.parse(line);
	if (m.method === "initialize")
		send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "r", version: "${version}" } } });
	else if (m.method === "tools/call") {
		const body = { ok: ${exitCode} === 0, exit_code: ${exitCode}, testpool_version: "${version}", tool: m.params.name, args: m.params.arguments };
		send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(body) }], isError: ${exitCode} !== 0 } });
	} else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
}
`,
	);
	git("add", "-A");
	git("commit", "-qm", version);
	git("tag", `v${version}`);
}

mkdirSync(join(source, "src/mcp"), { recursive: true });
writeFileSync(join(source, "package.json"), '{"name":"fixture","version":"0.0.0","type":"module"}\n');
writeFileSync(
	join(source, "package-lock.json"),
	'{"name":"fixture","version":"0.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture","version":"0.0.0"}}}\n',
);
git("init", "-q");
release("1.0.0", 5);
release("2.0.0", 0);

const root = join(sandbox, "logged");
mkdirSync(join(root, "test"), { recursive: true });
writeFileSync(join(root, "test/a.test.ts"), 'import { test } from "node:test";\ntest("a", () => {});\n');
writeFileSync(join(root, "package.json"), '{"type":"module"}\n');

describe("versions", () => {
	it("every reply names package.json's version", () => {
		const expected = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
		assert.equal(VERSION, expected);
		const p = call("testpool_list", { root });
		assert.equal(p.status, 0, p.stderr);
		assert.equal(p.body?.result.testpool_version, expected);
	});

	it("package.json, its lock and the changelog's newest section name one version", () => {
		const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
		assert.equal(JSON.parse(read("package-lock.json")).version, VERSION);
		assert.equal(JSON.parse(read("package-lock.json")).packages[""].version, VERSION);
		assert.equal(/^## (\S+)/m.exec(read("CHANGELOG.md"))?.[1], VERSION);
	});

	it("version sends the call to that release, without version, and passes its exit code", () => {
		const old = call("testpool_suite", { root, version: "1.0.0", jobs: 2 });
		assert.equal(old.status, 5, old.stderr);
		assert.deepEqual(old.body, {
			ok: false,
			exit_code: 5,
			testpool_version: "1.0.0",
			tool: "testpool_suite",
			args: { root, jobs: 2 },
		});
		const newer = call("testpool_logs_list", { root, version: "2.0.0" });
		assert.equal(newer.status, 0, newer.stderr);
		assert.equal(newer.body?.testpool_version, "2.0.0");
		assert.equal(newer.body?.tool, "testpool_logs_list");
	});

	it("a pinned release does not move when the source does, and leaves no install directory behind", () => {
		assert.equal(call("testpool_cache_status", { version: "1.0.0" }).status, 5);
		release("3.0.0", 0);
		git("tag", "-f", "v1.0.0", "v3.0.0");
		assert.equal(call("testpool_cache_status", { version: "1.0.0" }).body?.testpool_version, "1.0.0");
		assert.deepEqual(
			readdirSync(versions).filter((name) => name.startsWith(".")),
			[],
		);
	});

	it("refuses an unknown or inexact version, and installs nothing", () => {
		for (const version of ["9.9.9", "1.0", "latest", "../../etc", "HEAD"]) {
			const p = call("testpool_cache_status", { version });
			assert.equal(p.status, 2, version);
			// refused by the schema (no reply body) or by this release, never forwarded
			assert.ok(p.body === null || p.body.testpool_version === VERSION, version);
			assert.equal(existsSync(join(versions, version)), false, version);
		}
		assert.match(call("testpool_cache_status", { version: "9.9.9" }).stderr, /released: v1\.0\.0 v2\.0\.0/);
		assert.match(call("testpool_cache_status", { version: "" }).stderr, /exact version/);
	});

	it("a failed install reports it and leaves nothing behind", () => {
		writeFileSync(join(source, "package-lock.json"), "not json\n");
		git("add", "-A");
		git("commit", "-qm", "broken");
		git("tag", "v4.0.0");
		const p = call("testpool_cache_status", { version: "4.0.0" });
		assert.equal(p.status, 2);
		assert.match(p.stderr, /npm ci failed/);
		assert.deepEqual(
			readdirSync(versions).filter((name) => name.includes("4.0.0")),
			[],
		);
	});

	it("names its version in a run's log", () => {
		const suite = call("testpool_suite", { root });
		assert.equal(suite.body?.result.testpool_version, VERSION);
		const rows = call("testpool_logs_show", { root }).body?.result.rows;
		assert.equal(rows[0].version, VERSION);
	});
});

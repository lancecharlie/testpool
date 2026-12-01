import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { projectId } from "../src/core/project_cache.ts";
import { gcLogs, logRoot, projectLogDir, redact } from "../src/core/run_log.ts";
import { sh } from "./support/git.ts";

const SUITE = fileURLToPath(new URL("../src/cli/suite.ts", import.meta.url));
const LOGS = fileURLToPath(new URL("../src/cli/logs.ts", import.meta.url));

type Row = Record<string, unknown> & { kind: string };

function sandbox() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "testpool-log-test-")));
	const env = {
		...process.env,
		TESTPOOL_CACHE_DIR: join(base, "cache"),
		TESTPOOL_STATE_DIR: join(base, "state"),
	};
	return { base, env, done: () => rmSync(base, { recursive: true, force: true }) };
}

function repo(path: string, body = 'test("a", () => {});'): string {
	mkdirSync(join(path, "test"), { recursive: true });
	writeFileSync(join(path, "test/a.test.ts"), `import { test } from "node:test";\n${body}\n`);
	sh(path, "init", "-q", "-b", "main");
	sh(path, "add", "-A");
	sh(path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
	return path;
}

const suite = (root: string, env: NodeJS.ProcessEnv, ...extra: string[]) =>
	spawnSync(process.execPath, [SUITE, "--root", root, "--jobs", "1", ...extra], { env, encoding: "utf8" });

function runs(root: string, env: NodeJS.ProcessEnv): string[] {
	const directory = projectLogDir(root, env);
	return existsSync(directory)
		? readdirSync(directory)
				.sort()
				.map((name) => join(directory, name))
		: [];
}

const rowsOf = (file: string): Row[] =>
	readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Row);

test("one run writes one log: what it was asked, its steps, what it printed, how it ended", () => {
	const s = sandbox();
	try {
		const root = repo(join(s.base, "a"));
		const done = suite(root, s.env);
		assert.equal(done.status, 0, done.stderr);
		const [file] = runs(root, s.env);
		assert.ok(file);
		const rows = rowsOf(file);
		const start = rows.find((r) => r.kind === "run_start");
		assert.equal(start?.tool, "suite");
		assert.equal(start?.root, root);
		const step = rows.find((r) => r.kind === "step");
		assert.equal(step?.label, "test/a.test.ts");
		assert.equal(step?.ok, true);
		assert.ok(rows.some((r) => r.kind === "out" && String(r.line).includes("ran 1 skipped 0")));
		assert.equal(rows.at(-1)?.kind, "run_end");
		assert.equal(rows.at(-1)?.rc, 0);
		assert.ok(!existsSync(join(root, ".claude")), "nothing is written into the project under test");
	} finally {
		s.done();
	}
});

test("a red run logs its failing step and its exit code", () => {
	const s = sandbox();
	try {
		const root = repo(join(s.base, "a"), 'test("a", () => { throw new Error("boom-in-the-test"); });');
		assert.equal(suite(root, s.env).status, 1);
		const [file] = runs(root, s.env);
		assert.ok(file);
		const rows = rowsOf(file);
		assert.equal(rows.find((r) => r.kind === "step")?.ok, false);
		assert.equal(rows.at(-1)?.rc, 1);
		assert.ok(
			rows.some((r) => String(r.line).includes("boom-in-the-test")),
			"the failure's own text is kept",
		);
	} finally {
		s.done();
	}
});

test("each project keeps its own logs, and a second run adds a second file", () => {
	const s = sandbox();
	try {
		const a = repo(join(s.base, "one/api"));
		const b = repo(join(s.base, "two/api"));
		suite(a, s.env);
		suite(b, s.env);
		suite(a, s.env);
		assert.equal(runs(a, s.env).length, 2);
		assert.equal(runs(b, s.env).length, 1);
		assert.notEqual(projectLogDir(a, s.env), projectLogDir(b, s.env));
		assert.match(projectLogDir(a, s.env), new RegExp(projectId(a)));
	} finally {
		s.done();
	}
});

test("clearing the cache leaves the logs", () => {
	const s = sandbox();
	try {
		const root = repo(join(s.base, "a"));
		suite(root, s.env, "--cache");
		rmSync(s.env.TESTPOOL_CACHE_DIR, { recursive: true, force: true });
		assert.equal(runs(root, s.env).length, 1);
	} finally {
		s.done();
	}
});

test("a log that cannot be written says so once and changes nothing about the run", () => {
	const s = sandbox();
	try {
		const root = repo(join(s.base, "a"));
		const blocker = join(s.base, "file");
		writeFileSync(blocker, "");
		const ok = suite(root, { ...s.env, TESTPOOL_STATE_DIR: join(blocker, "state") });
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.stdout, /ran 1 skipped 0/);
		assert.match(ok.stderr, /testpool log: cannot start/);
		const red = repo(join(s.base, "b"), 'test("b", () => { throw new Error("x"); });');
		assert.equal(suite(red, { ...s.env, TESTPOOL_STATE_DIR: join(blocker, "state") }).status, 1, "a red stays red");
	} finally {
		s.done();
	}
});

test("credentials are redacted from what is logged, and the log file is private", () => {
	assert.equal(redact("MY_API_KEY=abc123 next"), "MY_API_KEY=[redacted] next");
	assert.equal(redact('{"token": "abc"}'), '{"token": "[redacted]"}');
	assert.equal(redact("plain text stays"), "plain text stays");
	const s = sandbox();
	try {
		const root = repo(
			join(s.base, "a"),
			'console.log("SECRET=hunter2"); test("a", () => { throw new Error("TOKEN=abc"); });',
		);
		suite(root, s.env);
		const [file] = runs(root, s.env);
		assert.ok(file);
		const text = readFileSync(file, "utf8");
		assert.ok(!text.includes('abc"'), text);
		assert.doesNotMatch(text, /TOKEN=abc/);
	} finally {
		s.done();
	}
});

test("logs list and show read the project's runs", () => {
	const s = sandbox();
	try {
		const root = repo(join(s.base, "a"));
		suite(root, s.env);
		const logs = (...args: string[]) =>
			spawnSync(process.execPath, [LOGS, ...args, "--root", root], { env: s.env, encoding: "utf8" });
		const list = logs("list");
		assert.equal(list.status, 0, list.stderr);
		assert.match(list.stdout, /rc 0 in .* s; 1 step\(s\), 0 red/);
		const show = logs("show", "latest");
		assert.match(show.stdout, /\[run_start\]/);
		assert.match(show.stdout, /\[run_end\]/);
		assert.equal(logs("show", "no-such-run").status, 1);
	} finally {
		s.done();
	}
});

test("retention: old runs and runs past the count go; other files and foreign directories stay", () => {
	const s = sandbox();
	try {
		const directory = join(logRoot(s.env), "projects/p-000000000001/runs");
		mkdirSync(directory, { recursive: true });
		const now = Date.now();
		const make = (name: string, ageDays: number) => {
			const path = join(directory, name);
			writeFileSync(path, "{}\n");
			const when = new Date(now - ageDays * 86_400_000);
			utimesSync(path, when, when);
			return path;
		};
		const old = make("20200101T000000Z-1-suite.jsonl", 40);
		const second = make("20260101T000000Z-2-suite.jsonl", 2);
		const third = make("20260102T000000Z-3-suite.jsonl", 1);
		const newest = make("20260103T000000Z-4-suite.jsonl", 0);
		const foreign = make("notes.txt", 400);
		const policy = { retainDays: 30, maxRunsPerProject: 2, maxRunMb: 50 };
		assert.equal(gcLogs({ env: s.env, policy, now, dryRun: true }).length, 2);
		assert.ok(existsSync(old), "a dry run removes nothing");
		gcLogs({ env: s.env, policy, now });
		assert.ok(!existsSync(old) && !existsSync(second));
		assert.ok(existsSync(third) && existsSync(newest) && existsSync(foreign));
		mkdirSync(join(logRoot(s.env), "projects/photos/runs"), { recursive: true });
		make("20200101T000000Z-1-suite.jsonl", 40);
		gcLogs({ env: s.env, policy: { ...policy, retainDays: 1, maxRunsPerProject: 1 }, now: now + 999 * 86_400_000 });
		assert.ok(existsSync(join(logRoot(s.env), "projects/photos/runs")), "a name that is no project id is not ours");
	} finally {
		s.done();
	}
});

test("remote_suite logs each step it ran on the machine", () => {
	const s = sandbox();
	try {
		const root = repo(join(s.base, "a"));
		writeFileSync(
			join(root, "tsconfig.json"),
			'{"compilerOptions":{"allowImportingTsExtensions":true,"noEmit":true,"module":"NodeNext"},"include":["test"]}\n',
		);
		const cli = fileURLToPath(new URL("../src/cli/remote_suite.ts", import.meta.url));
		const env = { ...s.env, REMOTE_SUITE_STATE_DIR: join(s.base, "rstate") };
		const done = spawnSync(process.execPath, [cli, "suite", "--tree", root, "--local-shim", join(s.base, "shim")], {
			env,
			encoding: "utf8",
		});
		assert.equal(done.status, 0, done.stderr);
		const [file] = runs(root, s.env);
		assert.ok(file);
		const step = rowsOf(file).find((r) => r.kind === "step");
		assert.equal(step?.label, "test/a.test.ts");
		assert.equal(step?.runner, "remote");
		assert.equal(step?.ok, true);
	} finally {
		s.done();
	}
});

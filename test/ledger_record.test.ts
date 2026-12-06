import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { repoRoot } from "../src/core/git.ts";
import { type CheckRecordInput, checkoutOf, plainToplevel, recordCheck } from "../src/ledger/record.ts";

// Contract: adhoc_jobs/check_ledger/ledger.py record(), restricted to CheckRecordInput fields.
test("ledger appends readable records and keeps known IDs registered", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-"));
	try {
		const options = {
			cwd: directory,
			env: { CHECK_LEDGER_DIR: directory, CLAUDE_CODE_SESSION_ID: "test" },
			knownChecks: new Set(["known"]),
			now: () => new Date("2000-01-01T00:00:00.999Z"),
		};
		await recordCheck(
			{ check: "known", scanned: 5, hits: 0, result: "clean", checkout: "/fixture", note: "first" },
			options,
		);
		await recordCheck(
			{ check: "unknown", scanned: 2, hits: 1, result: "findings", checkout: "/fixture", runner: "unit" },
			options,
		);
		const rows = (await readFile(join(directory, "checks.jsonl"), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(rows, [
			{
				ts: "2000-01-01T00:00:00Z",
				check_id: "known",
				scanned: 5,
				hits: 0,
				result: "clean",
				runner: "manual",
				checkout: "/fixture",
				session: "test",
				note: "first",
			},
			{
				ts: "2000-01-01T00:00:00Z",
				check_id: "unknown",
				scanned: 2,
				hits: 1,
				result: "findings",
				runner: "unit",
				checkout: "/fixture",
				session: "test",
				unregistered: true,
			},
		]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("knownChecks marks a row outside the set as unregistered; unset marks nothing", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-"));
	try {
		const input = { check: "other", scanned: 0, hits: 0, result: "clean" };
		const env = { CHECK_LEDGER_DIR: directory };
		assert.equal((await recordCheck(input, { cwd: directory, env })).unregistered, undefined);
		const marked = await recordCheck(input, { cwd: directory, env, knownChecks: new Set(["known"]) });
		assert.equal(marked.unregistered, true);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("ledger rejects noninteger counts and propagates storage errors to its caller", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-"));
	try {
		const options = {
			cwd: directory,
			env: { CHECK_LEDGER_DIR: join(directory, "file") },
		};
		await assert.rejects(recordCheck({ check: "x", scanned: 1.5, hits: 0, result: "clean" }, options), TypeError);
		await writeFile(join(directory, "file"), "not a directory");
		await assert.rejects(recordCheck({ check: "x", scanned: 1, hits: 0, result: "clean" }, options));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

// Fixture bytes were written once by ledger.py record() from test/fixtures/ledger_record_cases.json.
test("recorded lines are byte-identical to rows written by Python ledger.record()", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-ledger-bytes-"));
	try {
		const cases = JSON.parse(
			await readFile(new URL("./fixtures/ledger_record_cases.json", import.meta.url), "utf8"),
		) as CheckRecordInput[];
		for (const input of cases) {
			await recordCheck(
				{ ...input, ts: "2000-01-01T00:00:00Z", checkout: "/fixture" },
				{ cwd: directory, env: { CHECK_LEDGER_DIR: directory }, knownChecks: new Set(["known"]) },
			);
		}
		assert.equal(
			await readFile(join(directory, "checks.jsonl"), "utf8"),
			await readFile(new URL("./fixtures/ledger_record_python.jsonl", import.meta.url), "utf8"),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

// order "asynchronous check ledger" (an internal ruling): checkoutOf reads the top level off the file system
// instead of spawning git. Parity arm: for every cwd shape it takes, the answer equals `git rev-parse --show-toplevel`
// (repoRoot), so a ledger row's checkout field is byte-identical before and after.
test("plainToplevel answers what git rev-parse --show-toplevel answers, or hands the case to git", async () => {
	const base = realpathSync(await mkdtemp(join(tmpdir(), "context-ledger-top-")));
	const env = { PATH: process.env.PATH ?? "", HOME: base };
	const git = (cwd: string, ...args: string[]): void => {
		const p = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
		assert.equal(p.status, 0, p.stderr);
	};
	try {
		const main = join(base, "main");
		await mkdir(join(main, "a/b"), { recursive: true });
		git(main, "init", "-q");
		git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
		git(main, "worktree", "add", "-q", join(base, "linked"));
		await mkdir(join(base, "linked/c"), { recursive: true });
		await mkdir(join(base, "plain/d"), { recursive: true });
		await symlink(join(main, "a"), join(base, "alias"));
		await mkdir(join(base, "broken"), { recursive: true });
		await writeFile(join(base, "broken/.git"), "not a gitdir\n");
		await mkdir(join(base, "dangling"), { recursive: true });
		await writeFile(join(base, "dangling/.git"), "gitdir: ../nowhere\n");
		// review F1: a bare repository nested in a work tree; git stops at it and fails, it does not answer the parent.
		git(main, "init", "-q", "--bare", join(main, "a/bare.git"));
		await mkdir(join(main, "a/bare.git/refs/sub"), { recursive: true });
		const cases = [main, join(main, "a/b"), join(base, "linked"), join(base, "linked/c"), join(base, "alias")];
		for (const cwd of cases) {
			assert.equal(plainToplevel(cwd, env), repoRoot(cwd, env), cwd);
			assert.equal(checkoutOf(cwd, env), repoRoot(cwd, env), cwd);
		}
		// Not answered off the file system: git decides, and checkoutOf still matches the git-only answer.
		for (const [cwd, e] of [
			[join(main, ".git"), env],
			[join(base, "broken"), env],
			[join(base, "dangling"), env],
			[join(main, "a/bare.git"), env],
			[join(main, "a/bare.git/refs/sub"), env],
			[main, { ...env, GIT_DIR: join(main, ".git") }],
		] as const) {
			assert.equal(plainToplevel(cwd, e), null, cwd);
			assert.equal(checkoutOf(cwd, e), repoRoot(cwd, e) || resolve(cwd), cwd);
		}
		assert.equal(
			checkoutOf(join(base, "plain/d"), env),
			repoRoot(join(base, "plain/d"), env) || join(base, "plain/d"),
		);
		// The row itself: same checkout field as the git answer, appended once.
		const ledgerDir = join(base, "ledger");
		const row = await recordCheck(
			{ check: "log_check", scanned: 0, hits: 0, result: "clean", runner: "unit" },
			{
				cwd: join(main, "a/b"),
				env: { ...env, CHECK_LEDGER_DIR: ledgerDir },
			},
		);
		assert.equal(row.checkout, main);
		assert.equal(JSON.parse((await readFile(join(ledgerDir, "checks.jsonl"), "utf8")).trim()).checkout, main);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

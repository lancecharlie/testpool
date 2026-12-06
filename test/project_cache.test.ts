import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type CachePolicy,
	cacheRoot,
	clearCaches,
	gcCaches,
	greenStillValid,
	listProjects,
	projectCacheDir,
	projectId,
} from "../src/core/project_cache.ts";
import { libraryOf } from "../src/remote/suite.ts";
import { createSuiteLedger } from "../src/testpool/ledger.ts";
import { toolCall } from "./helpers/tool_call.ts";
import { sh } from "./support/git.ts";

const DAY = 86_400_000;
const POLICY: CachePolicy = { ttlDays: 30, greenTtlDays: 14, maxTotalMb: 1024, gcIntervalHours: 24 };

function sandbox() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "testpool-cache-test-")));
	const env = { ...process.env, TESTPOOL_CACHE_DIR: join(base, "cache") };
	return { base, env, done: () => rmSync(base, { recursive: true, force: true }) };
}

// The same test and sources in a git repository at `path`, so only the location tells two of them apart.
function repo(path: string): string {
	mkdirSync(join(path, "test"), { recursive: true });
	mkdirSync(join(path, "src"), { recursive: true });
	writeFileSync(join(path, "src/a.ts"), "export const a = 1;\n");
	writeFileSync(
		join(path, "test/a.test.ts"),
		'import { test } from "node:test";\nimport { a } from "../src/a.ts";\ntest("a", () => void a);\n',
	);
	writeFileSync(
		join(path, "tsconfig.json"),
		'{"compilerOptions":{"allowImportingTsExtensions":true,"noEmit":true,"module":"NodeNext"},"include":["src","test"]}\n',
	);
	sh(path, "init", "-q", "-b", "main");
	sh(path, "add", "-A");
	sh(path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
	return path;
}

// The reply's counts, as "ran N skipped M".
const run = (root: string, env: NodeJS.ProcessEnv) => {
	const p = toolCall("testpool_suite", { root, jobs: 1, cache: true }, { env });
	return { ...p, summary: `ran ${p.body?.result?.ran} skipped ${p.body?.result?.skipped}` };
};

test("two repositories with the same name and the same tests never share a green result", () => {
	const s = sandbox();
	try {
		const a = repo(join(s.base, "one/api"));
		const b = repo(join(s.base, "two/api"));
		const first = run(a, s.env);
		assert.equal(first.status, 0, first.stderr);
		assert.match(first.summary, /ran 1 skipped 0/);
		const other = run(b, s.env);
		assert.match(other.summary, /ran 1 skipped 0/, "b holds a's test and sources and still runs it");
		assert.match(run(a, s.env).summary, /ran 0 skipped 1/, "a's own green still skips");
		assert.match(run(b, s.env).summary, /ran 0 skipped 1/);
		assert.notEqual(projectId(a), projectId(b));
		assert.notEqual(libraryOf(a), libraryOf(b), "and they get separate directories on a rented machine");
		assert.ok(!existsSync(join(a, ".claude")), "nothing is written into the project under test");
	} finally {
		s.done();
	}
});

test("the worktrees of one repository are one project; a directory outside git is its own", () => {
	const s = sandbox();
	try {
		const a = repo(join(s.base, "a"));
		const linked = join(s.base, "linked");
		sh(a, "worktree", "add", "-q", "--detach", linked, "HEAD");
		assert.equal(projectId(linked), projectId(a));
		const plain = join(s.base, "plain");
		mkdirSync(plain);
		assert.notEqual(projectId(plain), projectId(a));
		assert.match(projectId(a), /^a-[0-9a-f]{12}$/);
	} finally {
		s.done();
	}
});

test("a project's default ledger is its own, and an explicit CHECK_LEDGER_DIR still wins", async () => {
	const s = sandbox();
	const saved = process.env.TESTPOOL_CACHE_DIR;
	process.env.TESTPOOL_CACHE_DIR = s.env.TESTPOOL_CACHE_DIR;
	try {
		const a = repo(join(s.base, "a"));
		const b = repo(join(s.base, "b"));
		const row = { label: "t", result: "clean", blob: "k", runTs: new Date().toISOString() } as const;
		await createSuiteLedger({ root: a }).record(row);
		assert.equal((await createSuiteLedger({ root: a }).lastRow("t", "k"))?.result, "clean");
		assert.equal(await createSuiteLedger({ root: b }).lastRow("t", "k"), null);
		assert.ok(existsSync(join(projectCacheDir(a), "ledger/checks.jsonl")));
	} finally {
		if (saved === undefined) delete process.env.TESTPOOL_CACHE_DIR;
		else process.env.TESTPOOL_CACHE_DIR = saved;
		s.done();
	}
});

test("a green result expires: fresh skips, old and unreadable ages do not", () => {
	const now = Date.parse("2026-11-05T00:00:00Z");
	assert.ok(greenStillValid(new Date(now - 13 * DAY).toISOString(), POLICY, now));
	assert.ok(!greenStillValid(new Date(now - 15 * DAY).toISOString(), POLICY, now));
	assert.ok(!greenStillValid(undefined, POLICY, now));
	assert.ok(!greenStillValid("not a date", POLICY, now));
});

test("an expired green reruns its test through the real suite", () => {
	const s = sandbox();
	try {
		const a = repo(join(s.base, "a"));
		assert.equal(run(a, s.env).status, 0);
		const file = join(s.env.TESTPOOL_CACHE_DIR, "projects", projectId(a), "ledger/checks.jsonl");
		const old = new Date(Date.now() - 20 * DAY).toISOString().replace(/\.\d{3}Z$/, "Z");
		writeFileSync(file, readFileSync(file, "utf8").replace(/"ts": "[^"]+"/g, `"ts": "${old}"`));
		assert.match(run(a, s.env).summary, /ran 1 skipped 0/);
		assert.match(run(a, s.env).summary, /ran 0 skipped 1/, "the rerun's green counts again");
	} finally {
		s.done();
	}
});

// A project entry as gc sees it: meta.json with the given source and last use.
function entry(env: NodeJS.ProcessEnv, id: string, source: string, lastUsed: number, bytes = 10): string {
	const directory = join(cacheRoot(env), "projects", id);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(cacheRoot(env), ".testpool-cache"), "");
	writeFileSync(join(directory, "meta.json"), JSON.stringify({ source, last_used: new Date(lastUsed).toISOString() }));
	writeFileSync(join(directory, "data"), "x".repeat(bytes));
	return directory;
}

test("gc removes a project whose source is gone or that went unused, and keeps the rest", () => {
	const s = sandbox();
	try {
		const now = Date.now();
		const live = join(s.base, "live");
		mkdirSync(live);
		const kept = entry(s.env, "kept-000000000001", live, now - DAY);
		const gone = entry(s.env, "gone-000000000002", join(s.base, "deleted"), now - DAY);
		const stale = entry(s.env, "stale-000000000003", live, now - 31 * DAY);
		const current = entry(s.env, "cur-000000000004", join(s.base, "deleted-too"), now - 99 * DAY);
		const dry = gcCaches({ env: s.env, policy: POLICY, now, keep: "cur-000000000004", dryRun: true });
		assert.equal(dry.removed.length, 2);
		assert.ok(existsSync(gone) && existsSync(stale), "a dry run removes nothing");
		const report = gcCaches({ env: s.env, policy: POLICY, now, keep: "cur-000000000004" });
		assert.deepEqual(report.removed.map((r) => r.why).sort(), ["source gone", "unused for over 30 days"]);
		assert.ok(existsSync(kept) && existsSync(current) && !existsSync(gone) && !existsSync(stale));
	} finally {
		s.done();
	}
});

test("gc over the size limit evicts the least recently used first and never the current project", () => {
	const s = sandbox();
	try {
		const now = Date.now();
		const live = join(s.base, "live");
		mkdirSync(live);
		const mb = 1024 * 1024;
		// the current project is the least recently used of the three, so only its protection keeps it
		const current = entry(s.env, "cur-000000000001", live, now - 3 * DAY, mb);
		const older = entry(s.env, "old-000000000002", live, now - 2 * DAY, mb);
		const newest = entry(s.env, "new-000000000003", live, now - DAY, mb);
		gcCaches({ env: s.env, policy: { ...POLICY, maxTotalMb: 2.5 }, now, keep: "cur-000000000001" });
		assert.ok(existsSync(current), "the current project stays though it is the oldest");
		assert.ok(!existsSync(older) && existsSync(newest), "the next oldest goes instead");
	} finally {
		s.done();
	}
});

test("gc trims old ledger rows and stale checkouts inside a live project", () => {
	const s = sandbox();
	try {
		const now = Date.now();
		const live = join(s.base, "live");
		mkdirSync(live);
		const directory = entry(s.env, "p-000000000001", live, now);
		mkdirSync(join(directory, "ledger"));
		const fresh = JSON.stringify({ ts: new Date(now - DAY).toISOString(), note: "fresh" });
		const old = JSON.stringify({ ts: new Date(now - 40 * DAY).toISOString(), note: "old" });
		writeFileSync(join(directory, "ledger/checks.jsonl"), `${old}\n${fresh}\nnot json\n`);
		const stale = join(directory, "checkouts/aaa");
		const recent = join(directory, "checkouts/bbb");
		mkdirSync(stale, { recursive: true });
		mkdirSync(recent, { recursive: true });
		const then = new Date(now - 40 * DAY);
		utimesSync(stale, then, then);
		const report = gcCaches({ env: s.env, policy: POLICY, now });
		assert.equal(report.trimmedRows, 2);
		assert.equal(report.removedCheckouts, 1);
		assert.equal(readFileSync(join(directory, "ledger/checks.jsonl"), "utf8"), `${fresh}\n`);
		assert.ok(!existsSync(stale) && existsSync(recent));
	} finally {
		s.done();
	}
});

test("gc refuses a root it did not create and leaves foreign directories alone", () => {
	const s = sandbox();
	try {
		const home = join(s.base, "cache");
		mkdirSync(join(home, "projects/photos"), { recursive: true });
		writeFileSync(join(home, "projects/photos/keep.jpg"), "x");
		const refused = gcCaches({ env: s.env, policy: POLICY, now: Date.now() + 999 * DAY });
		assert.match(refused.refused ?? "", /not a testpool cache root/);
		writeFileSync(join(home, ".testpool-cache"), "");
		gcCaches({ env: s.env, policy: POLICY, now: Date.now() + 999 * DAY });
		assert.ok(existsSync(join(home, "projects/photos/keep.jpg")), "a name that is no id is not ours");
	} finally {
		s.done();
	}
});

test("clear removes only the named project", () => {
	const s = sandbox();
	try {
		const a = repo(join(s.base, "a"));
		const b = repo(join(s.base, "b"));
		projectCacheDir(a, s.env);
		projectCacheDir(b, s.env);
		assert.deepEqual(clearCaches({ root: a }, s.env), [projectId(a)]);
		assert.deepEqual(
			listProjects(s.env).map((p) => p.id),
			[projectId(b)],
		);
	} finally {
		s.done();
	}
});

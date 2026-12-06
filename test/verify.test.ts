import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { exitCodeOf, judge, type VerifyRow } from "../src/remote/verify.ts";
import { toolCall } from "./helpers/tool_call.ts";

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "verify-test-")));
after(() => rmSync(sandbox, { recursive: true, force: true }));
const ENV = {
	...process.env,
	REMOTE_SUITE_STATE_DIR: join(sandbox, "state"),
	XDG_STATE_HOME: join(sandbox, "xdg"),
	NODE_TEST_CONTEXT: undefined,
};
const GREEN = 'import test from "node:test";\ntest("a", () => {});\n';
const RED = 'import test from "node:test";\ntest("a", () => { throw new Error("boom"); });\n';

const row = (over: Partial<VerifyRow> = {}): VerifyRow => ({
	label: "test/a.test.ts",
	ok: true,
	rc: 0,
	seconds: 1,
	ran_on: "remote",
	...over,
});
const clean = { shim: false, treeChanged: false, destroyed: true };

let serial = 0;
function repo(files: Record<string, string>, commit = true): string {
	const root = join(sandbox, `repo-${serial++}`);
	mkdirSync(join(root, "test"), { recursive: true });
	for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
	if (commit) {
		const git = (...args: string[]) => assert.equal(spawnSync("git", args, { cwd: root }).status, 0, args.join(" "));
		git("init", "-q");
		git("add", "-A");
		git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x");
	}
	return root;
}
function run(root: string, env: NodeJS.ProcessEnv = ENV) {
	const shim = join(sandbox, `shim-${serial++}`);
	const p = toolCall("testpool_remote_verify", { root, local_shim: shim }, { env });
	return { status: p.status, stderr: p.stderr, body: p.body?.result ?? null };
}

describe("what counts as verified", () => {
	it("only every step passing on the machine, with nothing changed and the machine gone", () => {
		const good = judge([row(), row({ label: "b" })], clean);
		assert.deepEqual(good, { ok: true, verified: true, reasons: [] });
		assert.equal(exitCodeOf(good, true), 0);
	});

	it("nothing run is not a pass", () => {
		assert.equal(judge([], clean).ok, false);
		assert.equal(judge([], clean).verified, false);
	});

	it("a step on this machine passes but does not verify, and says so", () => {
		const got = judge([row(), row({ label: "b", ran_on: "local" })], clean);
		assert.equal(got.ok, true);
		assert.equal(got.verified, false);
		assert.match(got.reasons.join(), /1 step\(s\) ran on this machine/);
		assert.equal(exitCodeOf(got, true), 4);
	});

	for (const [name, facts, words] of [
		["a stand-in machine", { ...clean, shim: true }, /local directory/],
		["a changed tree", { ...clean, treeChanged: true }, /changed while steps ran/],
		["a surviving machine", { ...clean, destroyed: false }, /not destroyed/],
		["unrecorded versions", { ...clean, environmentRecorded: false }, /versions could not be recorded/],
	] as const)
		it(`${name} does not verify`, () => {
			const got = judge([row()], facts);
			assert.equal(got.verified, false);
			assert.match(got.reasons.join(), words);
		});

	it("a failure is 1, and a machine left behind outranks it", () => {
		const red = judge([row({ ok: false, rc: 1 })], clean);
		assert.equal(red.verified, false);
		assert.equal(exitCodeOf(red, true), 1);
		assert.equal(exitCodeOf(red, false), 3);
		assert.equal(exitCodeOf(judge([row()], { ...clean, destroyed: false }), false), 3);
	});
});

describe("remote verify, with a local directory for the machine", () => {
	it("refuses what is not a commit: no repository, a modified file, an untracked file", () => {
		assert.equal(run(repo({ "test/a.test.ts": GREEN }, false)).status, 2);
		const modified = repo({ "test/a.test.ts": GREEN });
		writeFileSync(join(modified, "test/a.test.ts"), RED);
		const changed = run(modified);
		assert.equal(changed.status, 2);
		assert.match(changed.stderr, /uncommitted or untracked/);
		const untracked = repo({ "test/a.test.ts": GREEN });
		writeFileSync(join(untracked, "extra.ts"), "");
		assert.equal(run(untracked).status, 2);
	});

	it("needs confirm_cost without a shim, before touching anything", () => {
		const root = repo({ "test/a.test.ts": GREEN });
		const p = toolCall("testpool_remote_verify", { root }, { env: ENV });
		assert.equal(p.status, 2);
		assert.match(p.stderr, /costs money/);
	});

	it("a pass through a shim is exit 4, never verified, and names the commit", () => {
		const root = repo({ "test/a.test.ts": GREEN });
		const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
		const { status, body } = run(root);
		assert.equal(status, 4);
		assert.equal(body.ok, true);
		assert.equal(body.verified, false);
		assert.equal(body.commit, head);
		assert.deepEqual(body.failed, []);
		assert.equal(body.total, 1);
		assert.deepEqual(body.steps[0].ran_on, "remote");
		assert.ok(body.environment.length > 0);
		assert.ok(body.log_file);
	});

	it("a red test is exit 1 with its text", () => {
		const { status, body } = run(repo({ "test/a.test.ts": RED }));
		assert.equal(status, 1);
		assert.deepEqual(body.failed, ["test/a.test.ts"]);
		assert.match(body.steps[0].failure.join("\n"), /boom/);
	});

	it("no tests is a refusal, not a pass", () => {
		const { status, body } = run(repo({ "README.md": "x\n" }));
		assert.equal(status, 2);
		assert.equal(body, null);
	});

	it("exit 0 with no test count is a failure", () => {
		// A glob character in the name means the file runs on its own, so a file with no tests prints no summary.
		const { status, body } = run(repo({ "test/a[1].test.ts": "" }));
		assert.equal(status, 1, JSON.stringify(body));
		assert.equal(body.steps[0].rc, 0);
		assert.match(body.steps[0].failure.join(), /no test passed/);
	});

	it("a file that defines no test is a failure, though node reports it as one passing test", () => {
		const { status, body } = run(repo({ "test/a.test.ts": 'import test from "node:test";\n' }));
		assert.equal(status, 1, JSON.stringify(body));
		assert.deepEqual(body.failed, ["test/a.test.ts"]);
	});

	it("finds the count however much a test prints to stderr", () => {
		// Run on its own, the file writes straight to stderr, which comes after the summary in the kept output.
		const noisy =
			'import test from "node:test";\ntest("a", () => { for (let i = 0; i < 500; i++) console.error(i); });\n';
		const { status, body } = run(repo({ "test/a[2].test.ts": noisy }));
		assert.equal(status, 4, JSON.stringify(body.steps));
		assert.deepEqual(body.failed, []);
	});

	it("a step the machine cannot run comes back here, marked, and does not verify", () => {
		const cfg = JSON.stringify({ enabled: true, host: "shim", node: "/nonexistent/node", user: "suite" });
		const { status, body } = run(repo({ "test/a.test.ts": GREEN }), { ...ENV, REMOTE_SUITE_CFG: cfg });
		assert.equal(status, 4);
		assert.deepEqual(body.local_steps, ["test/a.test.ts"]);
		assert.equal(body.steps[0].ran_on, "local");
		assert.match(body.steps[0].why_local, /node/);
		assert.match(body.reasons.join(), /ran on this machine/);
	});
});

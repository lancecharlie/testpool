import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { toolCall } from "./helpers/tool_call.ts";

// A fake aws, ssh and rsync: the whole rented path, with the machine a directory that cannot see the repository's path.
const RUN_TOOL = fileURLToPath(new URL("./fixtures/run_tool.ts", import.meta.url));
const FAKES = fileURLToPath(new URL("fake_machine", import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), "verify-machine-"));
after(() => rmSync(sandbox, { recursive: true, force: true }));

const GREEN = 'import test from "node:test";\ntest("a", () => {});\n';
const RED = 'import test from "node:test";\ntest("a", () => { throw new Error("boom"); });\n';
const SKIPPED = 'import test from "node:test";\ntest("a", { skip: true }, () => { throw new Error("boom"); });\n';
const TS = { "tsconfig.json": "{}\n" };
const CFG = JSON.stringify({
	enabled: true,
	host: "auto",
	user: "suite",
	python: "python3",
	node: "node",
	nice: 0,
	local_only: [],
	connect_timeout: 5,
	aws: {
		profile: "fake",
		region: "eu-north-1",
		instance_type: "c7i-flex.large",
		on_demand: true,
		security_group: "sg-fake",
		key_name: "suite",
		tag: "purpose=testpool-suite",
		usd_per_hour: 0.09,
		ssh_wait_s: 2,
	},
});

let worlds = 0;
function world(): { fake: string; env: NodeJS.ProcessEnv } {
	const fake = join(sandbox, `w${worlds++}`);
	mkdirSync(join(fake, "home/.ssh"), { recursive: true });
	writeFileSync(join(fake, "home/.ssh/id_ed25519.pub"), "ssh-ed25519 AAAAfake x\n");
	mkdirSync(join(fake, "tmp"));
	const real = process.env.PATH ?? "";
	return {
		fake,
		env: {
			...process.env,
			FAKE: fake,
			REAL_PATH: real,
			PATH: `${FAKES}${delimiter}${real}`,
			REMOTE_SUITE_AWS: join(FAKES, "aws"),
			HOME: join(fake, "home"),
			TMPDIR: join(fake, "tmp"),
			REMOTE_SUITE_STATE_DIR: join(fake, "state"),
			TESTPOOL_STATE_DIR: join(fake, "xdg"),
			TESTPOOL_CACHE_DIR: join(fake, "cache"),
			REMOTE_SUITE_PUBLIC_IP: "203.0.113.7",
			REMOTE_SUITE_CFG: CFG,
			NODE_TEST_CONTEXT: undefined,
		},
	};
}
const git = (root: string, ...args: string[]) =>
	assert.equal(
		spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root }).status,
		0,
		args.join(" "),
	);
function repo(fake: string, files: Record<string, string>): string {
	const root = join(fake, "repos", String(readdirSync(fake).length));
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), body);
	}
	mkdirSync(root, { recursive: true });
	git(root, "init", "-q");
	git(root, "add", "-A");
	git(root, "commit", "-qm", "x");
	return root;
}
// Through the MCP server, as an agent calls it; `body` is the reply's result.
function verify(env: NodeJS.ProcessEnv, root: string, extra: { keep_minutes?: number; globs?: string[] } = {}) {
	const p = toolCall("testpool_remote_verify", { root, confirm_cost: true, ...extra }, { env });
	return { status: p.status, stderr: p.stderr, body: p.body?.result ?? null };
}
// The tool function in a process of its own, for the tests that signal or kill it.
const verifyProcess = (env: NodeJS.ProcessEnv, root: string, extra: { keepMinutes?: number } = {}) =>
	spawn(process.execPath, [RUN_TOOL, "remote_verify", JSON.stringify({ root, ...extra })], {
		env,
		stdio: "ignore",
		detached: true,
	});
const calls = (fake: string) =>
	existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8") : "";
const machines = (fake: string): { id: string; State: { Name: string } }[] =>
	existsSync(join(fake, "inst"))
		? readdirSync(join(fake, "inst")).map((f) => JSON.parse(readFileSync(join(fake, "inst", f), "utf8")))
		: [];
const allGone = (fake: string) => machines(fake).every((m) => m.State.Name === "terminated");

describe("remote verify on a rented machine", () => {
	it("verifies a green commit, records the machine, and destroys it", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		const { status, body, stderr } = verify(env, root);
		assert.equal(status, 0, `${stderr}${JSON.stringify(body)}`);
		assert.equal(body.verified, true);
		assert.deepEqual(body.reasons, []);
		assert.deepEqual(body.local_steps, []);
		assert.equal(body.machine.destroyed, true);
		assert.equal(body.machine.image_id, "ami-fake");
		assert.ok(body.machine.id);
		assert.ok(body.environment.length >= 3, JSON.stringify(body.environment));
		assert.equal(machines(fake).length, 1);
		assert.ok(allGone(fake));
	});

	it("a machine whose versions cannot be read does not verify", () => {
		const { fake, env } = world();
		const { status, body } = verify(
			{ ...env, FAKE_NO_VERSIONS: "1" },
			repo(fake, { ...TS, "test/a.test.ts": GREEN }),
		);
		assert.equal(status, 4, JSON.stringify(body));
		assert.match(body.reasons.join(), /versions could not be recorded/);
	});

	it("each verify gets its own machine", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		assert.equal(verify(env, root).status, 0);
		assert.equal(verify(env, root).status, 0);
		assert.equal(machines(fake).length, 2);
	});

	it("runs the copy on the machine without a tsconfig.json too", () => {
		const { fake, env } = world();
		const { status, body, stderr } = verify(env, repo(fake, { "test/a.test.ts": GREEN }));
		assert.equal(status, 0, `${stderr}${JSON.stringify(body)}`);
	});

	it("the machine terminates itself if this never gets to", () => {
		const { fake, env } = world();
		verify(env, repo(fake, { ...TS, "test/a.test.ts": GREEN }), { keep_minutes: 30 });
		assert.match(calls(fake), /--instance-initiated-shutdown-behavior terminate/);
		const script = readFileSync(join(fake, "userdata"), "utf8");
		assert.match(script, /^shutdown -h \+30$/m);
		assert.ok(script.indexOf("shutdown -h") < script.indexOf("apt"), "before anything that can fail");
	});

	it("a red test is exit 1, and the machine still goes", () => {
		const { fake, env } = world();
		const { status, body } = verify(env, repo(fake, { ...TS, "test/a.test.ts": RED }));
		assert.equal(status, 1);
		assert.deepEqual(body.failed, ["test/a.test.ts"]);
		assert.match(body.steps[0].failure.join("\n"), /boom/);
		assert.ok(allGone(fake));
	});

	it("tests it did not reach are named, and do not verify", () => {
		const { fake, env } = world();
		const root = repo(fake, {
			...TS,
			"test/a.test.ts": GREEN,
			"test/sub/b.test.ts": RED,
			"test/c.test.mjs": RED,
			"tests/test_x.py": "raise SystemExit(1)\n",
			"src/f.spec.ts": RED,
		});
		const { status, body } = verify(env, root);
		assert.equal(status, 4, JSON.stringify(body));
		assert.equal(body.verified, false);
		assert.deepEqual(body.unreached_tests.sort(), [
			"src/f.spec.ts",
			"test/c.test.mjs",
			"test/sub/b.test.ts",
			"tests/test_x.py",
		]);
		const named = verify(env, root, { globs: ["test/**/*.test.ts"] });
		assert.equal(named.status, 1, JSON.stringify(named.body));
		assert.ok(named.body.failed.includes("test/sub/b.test.ts"));
	});

	it("a test the repository declares for itself runs", () => {
		const { fake, env } = world();
		const root = repo(fake, {
			...TS,
			"test/a.test.ts": GREEN,
			"test/sub/b.test.ts": RED,
			"adhoc_jobs/config/landing.json":
				'{"tests":{"value":["test/**/*.test.ts"],"source":"x"},"selftests":{"value":[],"source":"x"},"fixed_steps":{"value":[],"source":"x"}}',
		});
		const { status, body } = verify(env, root);
		assert.equal(status, 1, JSON.stringify(body));
		assert.deepEqual(body.failed, ["test/sub/b.test.ts"]);
	});

	it("a nested project does not verify", { skip: spawnSync("go", ["version"]).status !== 0 }, () => {
		const { fake, env } = world();
		const root = repo(fake, {
			...TS,
			"test/a.test.ts": GREEN,
			"sub/go.mod": "module sub\n\ngo 1.22\n",
			"sub/a_test.go": 'package sub\nimport "testing"\nfunc TestA(t *testing.T) { t.Fatal("x") }\n',
		});
		const { status, body } = verify(env, root);
		assert.equal(status, 4, JSON.stringify(body));
		assert.deepEqual(body.not_covered, ["sub"]);
		assert.match(body.reasons.join(), /nested projects/);
	});

	it("checks the commit even when the working tree hides a difference", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": RED });
		git(root, "update-index", "--skip-worktree", "test/a.test.ts");
		writeFileSync(join(root, "test/a.test.ts"), GREEN);
		assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout, "");
		const { status, body } = verify(env, root);
		assert.equal(status, 1, JSON.stringify(body));
	});

	it("an untracked file git is told to hide still refuses", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		git(root, "config", "status.showUntrackedFiles", "no");
		writeFileSync(join(root, "helper.ts"), "");
		assert.equal(verify(env, root).status, 2);
		assert.equal(calls(fake), "");
	});

	it("a subdirectory is refused, not passed off as the repository", () => {
		const { fake, env } = world();
		const root = repo(fake, {
			...TS,
			"test/a.test.ts": RED,
			"pkg/test/b.test.ts": GREEN,
			"pkg/tsconfig.json": "{}\n",
		});
		const { status, stderr } = verify(env, join(root, "pkg"));
		assert.equal(status, 2);
		assert.match(stderr, /whole repository/);
		assert.equal(calls(fake), "");
	});

	it("a file of only skipped tests fails; a partly skipped one passes and is counted", () => {
		const { fake, env } = world();
		const all = verify(env, repo(fake, { ...TS, "test/a.test.ts": SKIPPED }));
		assert.equal(all.status, 1, JSON.stringify(all.body));
		const some = `${GREEN}${SKIPPED.split("\n").slice(1).join("\n")}`;
		const part = verify(env, repo(fake, { ...TS, "test/a.test.ts": some }));
		assert.equal(part.status, 0, JSON.stringify(part.body));
		assert.equal(part.body.skipped_tests, 1);
	});

	it(
		"rents nothing when no test could run on the machine",
		{ skip: spawnSync("go", ["version"]).status !== 0 },
		() => {
			const { fake, env } = world();
			const root = repo(fake, {
				"go.mod": "module m\n\ngo 1.22\n",
				"a_test.go": 'package m\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
			});
			const { status, stderr } = verify(env, root);
			assert.equal(status, 2, stderr);
			assert.match(stderr, /would add nothing/);
			assert.doesNotMatch(calls(fake), /run-instances/);
		},
	);

	it("a failure on this machine costs no machine", { skip: spawnSync("go", ["version"]).status !== 0 }, () => {
		const { fake, env } = world();
		const root = repo(fake, {
			...TS,
			"test/a.test.ts": GREEN,
			"go.mod": "module m\n\ngo 1.22\n",
			"a_test.go": 'package m\nimport "testing"\nfunc TestA(t *testing.T) { t.Fatal("x") }\n',
		});
		const { status, body } = verify(env, root);
		assert.equal(status, 1, JSON.stringify(body));
		assert.equal(body.machine.destroyed, null);
		assert.doesNotMatch(calls(fake), /run-instances/);
	});

	it(
		"a passing other tool is marked, and does not verify",
		{ skip: spawnSync("go", ["version"]).status !== 0 },
		() => {
			const { fake, env } = world();
			const root = repo(fake, {
				...TS,
				"test/a.test.ts": GREEN,
				"go.mod": "module m\n\ngo 1.22\n",
				"a_test.go": 'package m\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
			});
			const { status, body } = verify(env, root);
			assert.equal(status, 4, JSON.stringify(body));
			assert.equal(body.steps.find((s: { label: string }) => s.label === "test/a.test.ts").ran_on, "remote");
			assert.equal(body.local_steps.length, 1);
			assert.ok(allGone(fake));
		},
	);

	it("a git hook's GIT_DIR cannot touch the repository", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		const before = spawnSync("git", ["symbolic-ref", "HEAD"], { cwd: root, encoding: "utf8" }).stdout;
		const hooked = {
			...env,
			GIT_DIR: join(root, ".git"),
			GIT_INDEX_FILE: join(root, ".git/index"),
			GIT_WORK_TREE: root,
		};
		const { status, body } = verify(hooked, root);
		assert.equal(status, 0, JSON.stringify(body));
		assert.equal(spawnSync("git", ["symbolic-ref", "HEAD"], { cwd: root, encoding: "utf8" }).stdout, before);
		assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout, "");
	});

	it(
		"patterns add to what runs: they do not narrow another tool to nothing",
		{ skip: spawnSync("go", ["version"]).status !== 0 },
		() => {
			const { fake, env } = world();
			const root = repo(fake, {
				...TS,
				"test/a.test.ts": GREEN,
				"go.mod": "module m\n\ngo 1.22\n",
				"x_test.go": 'package m\nimport "testing"\nfunc TestX(t *testing.T) { t.Fatal("x") }\n',
			});
			const { status, body } = verify(env, root, { globs: ["test/a.test.ts"] });
			assert.equal(status, 1, JSON.stringify(body));
		},
	);

	it("names outside plain ASCII are still counted as not reached", () => {
		const { fake, env } = world();
		const { status, body } = verify(env, repo(fake, { ...TS, "test/a.test.ts": GREEN, "tests/中文.test.ts": RED }));
		assert.equal(status, 4, JSON.stringify(body));
		assert.deepEqual(body.unreached_tests, ["tests/中文.test.ts"]);
	});

	it("a fixture named like a test is not one", () => {
		const { fake, env } = world();
		const { status, body } = verify(
			env,
			repo(fake, { ...TS, "test/a.test.ts": GREEN, "test/fixtures/b_test.ts": RED, "x/testdata/c.test.js": RED }),
		);
		assert.equal(status, 0, JSON.stringify(body));
	});

	it("more common test names are counted as not reached", () => {
		const { fake, env } = world();
		const { body } = verify(
			env,
			repo(fake, {
				...TS,
				"test/a.test.ts": GREEN,
				"__tests__/x.js": RED,
				"spec/y_spec.js": RED,
				"test/z.tests.ts": RED,
			}),
		);
		assert.deepEqual(body.unreached_tests.sort(), ["__tests__/x.js", "spec/y_spec.js", "test/z.tests.ts"]);
	});

	it("only the tool's own summary counts: a test printing one cannot pass a skipped file", () => {
		const { fake, env } = world();
		const printed = `console.log("\\u2139 pass 3");\n${SKIPPED}`;
		const { status, body } = verify(env, repo(fake, { ...TS, "test/a.test.ts": printed }));
		assert.equal(status, 1, JSON.stringify(body));
	});

	it("a submodule did not run, and says so", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
		git(root, "update-index", "--add", "--cacheinfo", `160000,${head},vendored`);
		git(root, "commit", "-qm", "sub");
		git(root, "update-index", "--skip-worktree", "vendored");
		const { status, body } = verify(env, root);
		assert.equal(status, 4, JSON.stringify(body));
		assert.deepEqual(body.not_covered, ["vendored"]);
	});

	it("a test ignored here is not part of the commit", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN, ".gitignore": "test/gen.test.ts\nthird/\n" });
		writeFileSync(join(root, "test/gen.test.ts"), RED);
		mkdirSync(join(root, "third"));
		writeFileSync(join(root, "third/go.mod"), "module t\n");
		const { status, body } = verify(env, root);
		assert.equal(status, 0, JSON.stringify(body));
		assert.equal(body.total, 1);
	});

	it("dependencies with no lockfile are refused before renting", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN, "package.json": '{"dependencies":{"x":"1"}}\n' });
		const { status, stderr } = verify(env, root);
		assert.equal(status, 2);
		assert.match(stderr, /no package-lock\.json/);
		assert.equal(calls(fake), "");
	});

	it("bad settings are a refusal, and leave no copy behind", () => {
		const { fake, env } = world();
		const tmp = join(fake, "tmp");
		const { status } = verify(
			{ ...env, REMOTE_SUITE_CFG: "{", TMPDIR: tmp },
			repo(fake, { ...TS, "test/a.test.ts": GREEN }),
		);
		assert.equal(status, 2);
		assert.deepEqual(readdirSync(tmp), []);
	});

	it("leaves no copy and no cache project behind", () => {
		const { fake, env } = world();
		const tmp = join(fake, "tmp");
		assert.equal(verify({ ...env, TMPDIR: tmp }, repo(fake, { ...TS, "test/a.test.ts": GREEN })).status, 0);
		assert.deepEqual(
			readdirSync(tmp).filter((name) => name.startsWith("testpool-verify-")),
			[],
		);
		const projects = join(fake, "cache/projects");
		assert.deepEqual(
			existsSync(projects) ? readdirSync(projects).filter((name) => name.startsWith("tree-")) : [],
			[],
		);
	});

	it("a machine AWS has forgotten blocks nothing, and is not called still running", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		const task = join(fake, "state/verify-gone");
		mkdirSync(task, { recursive: true });
		writeFileSync(
			join(task, "instance.json"),
			JSON.stringify({
				id: "i-forgotten",
				ip: "10.0.0.9",
				started_at: "2026-01-01T00:00:00Z",
				deadline: "2026-01-01T01:00:00Z",
			}),
		);
		const { status, body, stderr } = verify(env, root);
		assert.equal(status, 0, `${stderr}${JSON.stringify(body)}`);
		assert.equal(existsSync(join(task, "instance.json")), false, "its state was cleared");
	});

	it("a very short keep_minutes is refused", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		const short = verify(env, root, { keep_minutes: 5 });
		assert.equal(short.status, 2);
		assert.match(short.stderr, /keep_minutes must be at least/);
		assert.equal(calls(fake), "");
	});

	it("AWS refusing is exit 3 and leaves nothing", () => {
		const { fake, env } = world();
		writeFileSync(join(fake, "run_fail"), "");
		const { status, stderr } = verify(env, repo(fake, { ...TS, "test/a.test.ts": GREEN }));
		assert.equal(status, 3, stderr);
		assert.ok(allGone(fake));
	});

	it("a machine that cannot be destroyed is exit 3, whatever the tests said", () => {
		const { fake, env } = world();
		writeFileSync(join(fake, "terminate_fail"), "");
		const { status, body, stderr } = verify(env, repo(fake, { ...TS, "test/a.test.ts": GREEN }));
		assert.equal(status, 3, stderr);
		assert.equal(body.verified, false);
		assert.equal(body.machine.destroyed, false);
		assert.match(stderr, /may still be costing money/);
	});

	it("a failed boot holds off the next verify, though each has its own task", () => {
		const { fake, env } = world();
		const root = repo(fake, { ...TS, "test/a.test.ts": GREEN });
		const down = { ...env, FAKE_SSH_NEVER: "1" };
		assert.equal(verify(down, root).status, 3);
		const rented = calls(fake).match(/run-instances/g)?.length;
		assert.equal(rented, 1);
		const again = verify(env, root);
		assert.equal(again.status, 3, again.stderr);
		assert.equal(calls(fake).match(/run-instances/g)?.length, 1, "no second machine");
	});

	it("killed outright, the machine's recorded deadline is its own timer, and a later verify is not blocked", async () => {
		const { fake, env } = world();
		const mark = join(fake, "started");
		const slow = `import test from "node:test";\nimport { writeFileSync } from "node:fs";\ntest("s", async () => { writeFileSync(${JSON.stringify(mark)}, ""); await new Promise((r) => setTimeout(r, 60000)); });\n`;
		const root = repo(fake, { ...TS, "test/a.test.ts": slow });
		const child = verifyProcess(env, root, { keepMinutes: 600 });
		const end = Date.now() + 30_000;
		while (!existsSync(mark)) {
			assert.ok(Date.now() < end, "the test did not start");
			await new Promise((r) => setTimeout(r, 50));
		}
		process.kill(-(child.pid ?? 0), "SIGKILL");
		const task = readdirSync(join(fake, "state")).find(
			(name) => name.startsWith("verify-") && name !== "verify-boot",
		);
		const state = JSON.parse(readFileSync(join(fake, "state", String(task), "instance.json"), "utf8"));
		const minutes = (Date.parse(state.deadline) - Date.now()) / 60_000;
		assert.ok(minutes > 590 && minutes <= 600, String(minutes));
	});

	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
		it(`${signal} during the tests destroys the machine`, async () => {
			const { fake, env } = world();
			const mark = join(fake, "started");
			const slow = `import test from "node:test";\nimport { writeFileSync } from "node:fs";\ntest("s", async () => { writeFileSync(${JSON.stringify(mark)}, ""); await new Promise((r) => setTimeout(r, 60000)); });\n`;
			const root = repo(fake, { ...TS, "test/a.test.ts": slow });
			const child = verifyProcess(env, root);
			const end = Date.now() + 30_000;
			while (!existsSync(mark)) {
				assert.ok(Date.now() < end, "the test did not start");
				await new Promise((r) => setTimeout(r, 50));
			}
			const exit = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
			child.kill(signal);
			const code = await exit;
			try {
				process.kill(-(child.pid ?? 0), "SIGKILL");
			} catch {}
			assert.equal(code, 130);
			assert.ok(allGone(fake), JSON.stringify(machines(fake)));
		});
});

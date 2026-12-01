// Every command answers --help on stdout with exit code 0, a command's own `--help` argument is left to it, the paid
// verbs need --yes, and --json leaves one object on stdout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runProcess } from "../src/core/process.ts";

const cli = (name: string) => fileURLToPath(new URL(`../src/cli/${name}.ts`, import.meta.url));
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "testpool-help-")));
const AWS_MARK = join(sandbox, "aws-called");
const bin = join(sandbox, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "aws"), `#!/bin/sh\necho "$*" >> "${AWS_MARK}"\nexit 1\n`);
chmodSync(join(bin, "aws"), 0o755);
const ENV = {
	...process.env,
	PATH: `${bin}${delimiter}${process.env.PATH}`,
	TESTPOOL_CACHE_DIR: join(sandbox, "cache"),
	TESTPOOL_STATE_DIR: join(sandbox, "state"),
	REMOTE_SUITE_STATE_DIR: join(sandbox, "remote"),
	SUITE_SLOTS_DIR: join(sandbox, "slots"),
};
const run = (file: string, args: string[], env: NodeJS.ProcessEnv = ENV) =>
	spawnSync(process.execPath, [file, ...args], { encoding: "utf8", env });

function repo(name: string, body: string): string {
	const dir = join(sandbox, name);
	mkdirSync(join(dir, "test"), { recursive: true });
	writeFileSync(join(dir, "test", "a.test.ts"), body);
	writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
	return dir;
}
const GREEN = `import { test } from "node:test";\ntest("green", () => {});\n`;
const RED = `import { test } from "node:test";\ntest("red", () => { throw new Error("boom"); });\n`;

describe("help", () => {
	const cases: [string, string[], RegExp][] = [
		["testpool", ["--help"], /mcp +serve/],
		["testpool", ["help"], /usage: testpool/],
		["testpool", ["help", "remote"], /remote_suite COMMAND/],
		["testpool", ["remote", "up", "--help"], /COSTS MONEY/],
		["testpool", ["cache", "--help"], /cache status/],
		["suite", ["--help"], /exit codes/],
		["suite", ["-h"], /--remote/],
		["suite_slot", ["--help"], /exit codes/],
		["suite_slot", ["-h"], /SUITE_SLOTS_DIR/],
		["suite_slot", ["run", "--help"], /--slot-name/],
		["suite_slot", ["help"], /usage: suite_slot/],
		["remote_suite", ["--help"], /COSTS MONEY/],
		["remote_suite", ["help"], /exit codes/],
		["remote_suite", ["help", "suite"], /--only/],
		["remote_suite", ["up", "--help"], /--keep-minutes/],
		["remote_suite", ["down", "-h"], /destroys task/i],
		["remote_suite", ["run", "--help"], /--tail/],
		["remote_suite", ["suite", "--help"], /--only/],
		["remote_suite", ["doctor", "--help"], /Rents nothing/],
		["remote_instance", ["--help"], /Internal/],
		["cache", ["--help"], /exit codes/],
		["cache", ["gc", "--help"], /--dry-run/],
		["cache", ["help"], /usage: cache/],
		["logs", ["--help"], /exit codes/],
		["logs", ["show", "-h"], /--raw/],
		["logs", ["help"], /usage: logs/],
	];
	for (const [name, args, expected] of cases) {
		it(`${name} ${args.join(" ")}`, () => {
			const p = run(cli(name), args);
			assert.equal(p.status, 0, p.stderr);
			assert.match(p.stdout, expected);
		});
	}

	it("no command is a usage error, on stderr", () => {
		for (const name of ["testpool", "remote_suite", "cache", "logs"]) {
			const p = run(cli(name), []);
			assert.equal(p.status, 2, name);
			assert.match(p.stderr, /usage/, name);
		}
	});

	it("an unknown testpool command is a usage error", () => {
		assert.equal(run(cli("testpool"), ["nope"]).status, 2);
	});

	it("--help after -- belongs to the command", () => {
		const slot = run(cli("suite_slot"), ["run", "--", "sh", "-c", 'echo "$1"; exit 4', "x", "--help"]);
		assert.equal(slot.status, 4);
		assert.equal(slot.stdout.trim(), "--help");
		const shim = join(sandbox, "shim");
		const tree = repo("tree", GREEN);
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: tree }).status, 0);
		assert.equal(spawnSync("git", ["add", "-A"], { cwd: tree }).status, 0);
		const remote = run(cli("remote_suite"), [
			"run",
			"--tree",
			tree,
			"--local-shim",
			shim,
			"--",
			"sh",
			"-c",
			'echo "$*"',
			"sh",
			"--help",
		]);
		assert.equal(remote.status, 0, remote.stderr);
		assert.match(remote.stdout, /^--help$/m);
	});

	it("-h as a word of the command runs the command, and help is not read from values", () => {
		assert.equal(run(cli("suite_slot"), ["run", "sh", "-c", "exit 7", "-h"]).status, 7);
		const selfTest = run(cli("suite_slot"), ["run", "--", "sh", "-c", "echo ran", "--self-test"]);
		assert.equal(selfTest.status, 0, selfTest.stderr);
		assert.match(selfTest.stdout, /ran/);
		assert.notEqual(run(cli("remote_suite"), ["up", "--dry-run", "--task", "-h"]).status, 0);
		assert.notEqual(run(cli("logs"), ["list", "--limit", "-h"]).status, 0);
		const root = repo("named-help", GREEN);
		assert.equal(run(cli("logs"), ["show", "--root", root, "--", "--help"]).status, 1);
	});

	it("testpool mcp --help prints help and does not serve", () => {
		const p = run(cli("testpool"), ["mcp", "--help"]);
		assert.equal(p.status, 0);
		assert.match(p.stdout, /usage: testpool mcp/);
		assert.match(run(cli("testpool"), ["help", "mcp"]).stdout, /usage: testpool mcp/);
	});

	it("a command's own --local-shim and --help reach it, and its log is still named", () => {
		const tree = repo("own-words", GREEN);
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: tree }).status, 0);
		assert.equal(spawnSync("git", ["add", "-A"], { cwd: tree }).status, 0);
		const shim = join(sandbox, "shim-own");
		const p = run(cli("remote_suite"), [
			"run",
			"--tree",
			tree,
			"--local-shim",
			shim,
			"--",
			"sh",
			"-c",
			'echo "$*"',
			"sh",
			"--local-shim",
			"--help",
		]);
		assert.equal(p.status, 0, p.stderr);
		assert.match(p.stdout, /^--local-shim --help$/m);
		assert.match(p.stderr, /remote_suite: log: /);
	});

	it("testpool passes exit codes through, also when started through a symlink", () => {
		const link = join(sandbox, "testpool");
		symlinkSync(cli("testpool"), link);
		const green = repo("via-green", GREEN);
		const red = repo("via-red", RED);
		assert.equal(run(link, ["suite", "--root", green]).status, 0);
		assert.equal(run(link, ["suite", "--root", red]).status, 1);
		assert.equal(run(link, ["remote", "up"]).status, 2);
	});
});

describe("stopAllProcesses", () => {
	it("refuses new processes afterwards, so a stopped run's remaining steps do not start", () => {
		const mark = join(sandbox, "started-after-stop");
		const module = new URL("../src/core/process.ts", import.meta.url).href;
		const script = `import { runProcess, stopAllProcesses } from ${JSON.stringify(module)};
stopAllProcesses();
const r = await runProcess(["sh", "-c", ${JSON.stringify(`touch ${mark}`)}]);
process.stdout.write(String(r.aborted));`;
		const p = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
		assert.equal(p.stdout, "true", p.stderr);
		assert.equal(existsSync(mark), false);
	});
});

describe("runProcess", () => {
	it("a stopped child returns even while a process outside its group holds its pipes", async () => {
		const holder = `require("node:child_process").spawn("sleep", ["20"], { detached: true, stdio: "inherit" }).unref(); setTimeout(() => {}, 20000);`;
		const controller = new AbortController();
		const started = Date.now();
		const pending = runProcess([process.execPath, "-e", holder], { signal: controller.signal });
		setTimeout(() => controller.abort(), 500);
		const result = await pending;
		assert.equal(result.aborted, true);
		assert.ok(Date.now() - started < 10_000, "it did not wait for the holder");
	});
});

describe("--yes", () => {
	it("the verbs that can rent refuse without it and never reach aws", () => {
		const tree = repo("paid", GREEN);
		for (const args of [["up"], ["run", "--tree", tree, "--", "true"], ["suite", "--tree", tree]]) {
			const p = run(cli("remote_suite"), args);
			assert.equal(p.status, 2, args.join(" "));
			assert.match(p.stderr, /--yes/, args.join(" "));
		}
		const cfg = { ...ENV, REMOTE_SUITE_CFG: JSON.stringify({ enabled: true }) };
		const routed = run(cli("suite"), ["--root", tree, "--remote"], cfg);
		assert.equal(routed.status, 2, routed.stdout);
		assert.match(routed.stderr, /--yes/);
		assert.equal(existsSync(AWS_MARK), false, "aws was not called");
	});

	it("a flag the verb ignores does not stand in for --yes", () => {
		const tree = repo("ignored-flags", GREEN);
		for (const args of [
			["up", "--local-shim", "--task", "g"],
			["run", "--dry-run", "--task", "g", "--tree", tree, "--", "true"],
			["suite", "--dry-run", "--task", "g", "--tree", tree],
		]) {
			const p = run(cli("remote_suite"), args);
			assert.equal(p.status, 2, args.join(" "));
			assert.match(p.stderr, /--yes/, args.join(" "));
		}
		assert.equal(existsSync(AWS_MARK), false, "aws was not called");
	});

	it("--list wins over --remote: nothing runs and aws is not called", () => {
		const root = repo("list-remote", RED);
		const cfg = { ...ENV, REMOTE_SUITE_CFG: JSON.stringify({ enabled: true }) };
		const p = run(cli("suite"), ["--root", root, "--list", "--remote", "--yes"], cfg);
		assert.equal(p.status, 0, p.stderr); // a red test that ran would exit 1
		assert.match(p.stdout, /discovered 1 test file\(s\) or package\(s\) for node/);
		assert.equal(existsSync(AWS_MARK), false, "aws was not called");
	});

	it("--keep-minutes must be a number", () => {
		const p = run(cli("remote_suite"), ["up", "--dry-run", "--keep-minutes", "abc"]);
		assert.equal(p.status, 2);
		assert.match(p.stderr, /--keep-minutes/);
	});

	it("up --yes goes on to aws, and --dry-run needs no --yes", () => {
		const dry = run(cli("remote_suite"), ["up", "--dry-run"]);
		assert.equal(dry.status, 0, dry.stderr);
		assert.equal(existsSync(AWS_MARK), false);
		run(cli("remote_suite"), ["up", "--yes", "--task", "gate"]);
		assert.ok(existsSync(AWS_MARK), "aws was called");
	});
});

describe("--json", () => {
	const only = (stdout: string) => {
		const lines = stdout.trim().split("\n");
		assert.equal(lines.length, 1, stdout.slice(0, 200));
		return JSON.parse(lines[0] ?? "");
	};

	it("suite prints one object on stdout, green and red", () => {
		const green = run(cli("suite"), ["--json", "--root", repo("json-green", GREEN)]);
		assert.equal(green.status, 0, green.stderr);
		const a = only(green.stdout);
		assert.equal(a.ok, true);
		assert.ok(existsSync(a.log_file));
		const red = run(cli("suite"), ["--json", "--root", repo("json-red", RED)]);
		assert.equal(red.status, 1);
		const b = only(red.stdout);
		assert.equal(b.ok, false);
		assert.equal(b.failed.length, 1);
		assert.match(JSON.stringify(b.steps), /boom/);
	});

	it("a suite with nothing to run is one object too", () => {
		const p = run(cli("suite"), ["--json", "--root", repo("json-none", GREEN), "test/none*.ts"]);
		assert.equal(p.status, 1);
		assert.match(only(p.stdout).error, /no node tests matched/);
	});

	it("suite --remote prints one object, with the machine replaced by a local directory", () => {
		const root = repo("json-routed", GREEN);
		const env = { ...ENV, REMOTE_SUITE_SHIM: join(sandbox, "routed-shim") };
		const p = run(cli("suite"), ["--json", "--remote", "--root", root], {
			...env,
			REMOTE_SUITE_CFG: JSON.stringify({ enabled: true, host: "shim", instances: 1, user: "suite" }),
		});
		assert.equal(only(p.stdout).exit_code, p.status, p.stderr);
	});

	it("remote run and suite print one object, through the local directory", () => {
		const tree = repo("json-remote", GREEN);
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: tree }).status, 0);
		assert.equal(spawnSync("git", ["add", "-A"], { cwd: tree }).status, 0);
		const shim = join(sandbox, "shim-json");
		const cmd = run(cli("remote_suite"), ["run", "--json", "--tree", tree, "--local-shim", shim, "--", "echo", "hi"]);
		assert.deepEqual(only(cmd.stdout).tail, ["hi"]);
		const suite = run(cli("remote_suite"), ["suite", "--json", "--tree", tree, "--local-shim", shim]);
		assert.equal(suite.status, 0, suite.stderr);
		assert.ok(Array.isArray(only(suite.stdout)));
	});

	it("running nothing is not a pass: unknown --only, and --remote with no tests", () => {
		const tree = repo("json-nothing", GREEN);
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: tree }).status, 0);
		assert.equal(spawnSync("git", ["add", "-A"], { cwd: tree }).status, 0);
		const shim = join(sandbox, "shim-none");
		const unknown = run(cli("remote_suite"), ["suite", "--tree", tree, "--local-shim", shim, "--only", "no/such"]);
		assert.equal(unknown.status, 2);
		assert.match(unknown.stderr, /no step no\/such/);
		const empty = join(sandbox, "empty");
		mkdirSync(empty);
		writeFileSync(join(empty, "package.json"), '{"type":"module"}\n');
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: empty }).status, 0);
		const routed = run(cli("suite"), ["--json", "--remote", "--root", empty], {
			...ENV,
			REMOTE_SUITE_SHIM: join(sandbox, "routed-empty"),
			REMOTE_SUITE_CFG: JSON.stringify({ enabled: true, host: "shim", instances: 1, user: "suite" }),
		});
		assert.equal(routed.status, 1, routed.stderr);
		assert.match(only(routed.stdout).error, /nothing ran/);
	});

	it("--remote reuses no result unless --cache is given", () => {
		const root = repo("routed-nocache", GREEN);
		writeFileSync(join(root, "tsconfig.json"), "{}\n");
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
		assert.equal(spawnSync("git", ["add", "-A"], { cwd: root }).status, 0);
		assert.equal(
			spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "f"], {
				cwd: root,
			}).status,
			0,
		);
		const env = {
			...ENV,
			REMOTE_SUITE_SHIM: join(sandbox, "routed-nocache-shim"),
			REMOTE_SUITE_CFG: JSON.stringify({ enabled: true, host: "shim", instances: 1, user: "suite" }),
		};
		assert.equal(run(cli("suite"), ["--remote", "--no-cache", "--root", root], env).status, 0);
		assert.equal(
			only(run(cli("suite"), ["--json", "--remote", "--no-cache", "--root", root], env).stdout).skipped,
			0,
		);
		assert.equal(only(run(cli("suite"), ["--json", "--remote", "--root", root], env).stdout).skipped, 0);
		assert.equal(only(run(cli("suite"), ["--json", "--remote", "--cache", "--root", root], env).stdout).skipped, 1);
	});

	const GLOBBY = ["{a,b}", "[a]", "x(1)", "*star", "q?", "!neg"];
	const globRepo = (name: string, body: string) => {
		const root = repo(name, GREEN);
		writeFileSync(join(root, "test", "b.test.ts"), GREEN);
		for (const stem of GLOBBY) writeFileSync(join(root, "test", `${stem}.test.ts`), body);
		return root;
	};

	it("a file name with glob characters runs that file, not what the name matches", () => {
		const red = run(cli("suite"), ["--json", "--full", "--root", globRepo("glob-red", RED)]);
		assert.equal(red.status, 1, red.stderr);
		const result = only(red.stdout);
		assert.deepEqual([...result.failed].sort(), GLOBBY.map((stem) => `test/${stem}.test.ts`).sort());
		assert.equal(result.total, GLOBBY.length + 2);
		const green = run(cli("suite"), ["--json", "--full", "--root", globRepo("glob-green", GREEN)]);
		assert.equal(green.status, 0, green.stdout);
	});

	it("the same holds when the suite is routed", () => {
		const root = globRepo("glob-routed", RED);
		assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
		assert.equal(spawnSync("git", ["add", "-A"], { cwd: root }).status, 0);
		const env = {
			...ENV,
			REMOTE_SUITE_SHIM: join(sandbox, "glob-routed-shim"),
			REMOTE_SUITE_CFG: JSON.stringify({ enabled: true, host: "shim", instances: 1, user: "suite" }),
		};
		const p = run(cli("suite"), ["--json", "--remote", "--full", "--root", root], env);
		assert.equal(p.status, 1, p.stderr);
		assert.deepEqual([...only(p.stdout).failed].sort(), GLOBBY.map((stem) => `test/${stem}.test.ts`).sort());
	});

	it("FORCE_COLOR changes no verdict", () => {
		const env = { ...ENV, FORCE_COLOR: "1" };
		const green = run(cli("suite"), ["--json", "--full", "--root", repo("color-green", GREEN)], env);
		assert.equal(green.status, 0, green.stdout);
		const red = run(cli("suite"), ["--json", "--full", "--root", repo("color-red", RED)], env);
		assert.equal(red.status, 1);
		assert.match(JSON.stringify(only(red.stdout).steps), /boom/);
		assert.doesNotMatch(red.stdout, /\\u001b/);
	});

	it("cache and logs print one object", () => {
		assert.ok(Array.isArray(only(run(cli("cache"), ["status", "--json"]).stdout).projects));
		assert.equal(only(run(cli("cache"), ["gc", "--dry-run", "--json"]).stdout).dry_run, true);
		const root = repo("json-logs", GREEN);
		run(cli("suite"), ["--root", root]);
		const list = only(run(cli("logs"), ["list", "--json", "--root", root]).stdout);
		assert.equal(list.total, 1);
		assert.equal(list.runs[0].tool, "suite");
		assert.equal(only(run(cli("logs"), ["show", "--json", "--root", root]).stdout).rows[0].kind, "run_start");
		assert.equal(only(run(cli("logs"), ["gc", "--dry-run", "--json"]).stdout).dry_run, true);
	});

	it("a plain run names its log on stderr and keeps it off stdout", () => {
		const p = run(cli("suite"), ["--root", repo("plain-log", GREEN)]);
		assert.match(p.stderr, /^suite: log: /m);
		assert.doesNotMatch(p.stdout, /: log: /);
	});
});

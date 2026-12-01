// The other test tools. Fake tools stand in for pytest, Jest and Vitest, printing what the real ones printed; go and cargo
// run for real when present. The point of most of these: a tool that exits 0 without running anything is not a pass.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	countedCargo,
	countedCargoMember,
	countedGo,
	countedJest,
	countedPytest,
	countedVitest,
	detectRunners,
	pytestFiles,
	tracerNodeOptions,
} from "../src/testpool/runners.ts";

const CLI = fileURLToPath(new URL("../src/cli/suite.ts", import.meta.url));
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "testpool-runners-")));
const ENV = {
	...process.env,
	TESTPOOL_CACHE_DIR: join(sandbox, "cache"),
	TESTPOOL_STATE_DIR: join(sandbox, "state"),
};
let made = 0;
function repo(files: Record<string, string>): string {
	made += 1;
	const root = join(sandbox, `r${made}`);
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), body);
		if (body.startsWith("#!")) chmodSync(join(root, name), 0o755);
	}
	mkdirSync(root, { recursive: true });
	return root;
}
function suite(root: string, ...args: string[]) {
	const p = spawnSync(process.execPath, [CLI, "--json", "--root", root, ...args], { encoding: "utf8", env: ENV });
	return { status: p.status, result: JSON.parse(p.stdout || "{}"), stderr: p.stderr };
}

const NODE_GREEN = 'import { test } from "node:test";\ntest("g", () => {});\n';
const fakePytest = (collect: string, output: string, code = 0) =>
	`#!/bin/sh\ncase "$*" in *--collect-only*) printf '${collect}\\n'; exit 0 ;; esac\nprintf '${output}\\n'; exit ${code}\n`;
const fakeJest = (output: string, code = 0) =>
	`#!/bin/sh\ncase "$*" in *--listTests*) echo '["'"$PWD"'/test/a.test.js"]'; exit 0 ;; esac\nprintf '${output}\\n' >&2; exit ${code}\n`;
const fakeVitest = (output: string, code = 0) =>
	`#!/bin/sh\nif [ "$1" = list ]; then echo '[{"file":"'"$PWD"'/test/a.test.js"}]'; exit 0; fi\nprintf '${output}\\n'; exit ${code}\n`;

describe("detecting the tool", () => {
	const cases: [Record<string, string>, string[]][] = [
		[{ "package.json": "{}" }, ["node"]],
		[{ "package.json": '{"devDependencies":{"jest":"1"}}' }, ["jest"]],
		[{ "package.json": '{"scripts":{"test":"jest --ci"}}' }, ["jest"]],
		[{ "jest.config.ts": "" }, ["jest"]],
		[{ "package.json": '{"devDependencies":{"vitest":"1"}}' }, ["vitest"]],
		[{ "vitest.config.mts": "" }, ["vitest"]],
		[{ "pytest.ini": "" }, ["pytest"]],
		[{ "tests/conftest.py": "" }, ["pytest"]],
		[{ "pyproject.toml": "[tool.pytest.ini_options]\n" }, ["pytest"]],
		[{ "pyproject.toml": '[project]\ndependencies = ["pytest>=8"]\n' }, ["pytest"]],
		[{ "setup.cfg": "[tool:pytest]\n" }, ["pytest"]],
		[{ "requirements-dev.txt": "pytest==8\n" }, ["pytest"]],
		[{ "go.mod": "" }, ["go"]],
		[{ "Cargo.toml": "" }, ["cargo"]],
		[{ "go.mod": "", "Cargo.toml": "", "pytest.ini": "" }, ["pytest", "go", "cargo"]],
		[{ "go.mod": "", "test/a.test.ts": 'import { test } from "node:test";' }, ["node", "go"]],
		[{ "go.mod": "", "test/a.test.ts": 'import { test } from "vitest";' }, ["vitest", "go"]],
		[{ "test/a.test.ts": 'import { test } from "@jest/globals";' }, ["jest"]],
		[{ "pyproject.toml": '[tool.hatch.envs.test]\ndependencies = ["pytest"]\n' }, ["pytest"]],
		[{ "tox.ini": "[testenv]\ndeps = pytest\ncommands = pytest\n" }, ["pytest"]],
		[{ "tox.ini": "[testenv]\ndeps =\n    pytest\n" }, ["pytest"]],
		[{ "go.mod": "", "package.json": '{"scripts":{"test":"node --test test/"}}' }, ["node", "go"]],
		[{ "pyproject.toml": '[tool.isort]\nknown = ["pytest"]\n' }, ["node"]],
		[{ "pyproject.toml": '[project]\ndependencies = ["requests"]\n[tool.x]\ny = ["pytest"]\n' }, ["node"]],
		[{ "pyproject.toml": '[project.optional-dependencies]\ndev = [\n  "pytest[cov]",\n]\n' }, ["pytest"]],
		[{ "pyproject.toml": '[dependency-groups]\ndev = ["pytest>=8"]\n' }, ["pytest"]],
		[{ "package.json": '{"scripts":{"test":"node --test test/no-vitest-here.test.ts"}}' }, ["node"]],
		[{ "package.json": '{"scripts":{"test":"npx vitest run"}}' }, ["vitest"]],
		[{ "pyproject.toml": '[project]\nname = "pytest-free"\n' }, ["node"]],
		[{ "pyproject.toml": '[project]\ndescription = "works with pytest users"\n' }, ["node"]],
		[{ "pyproject.toml": '[tool.poetry.group.dev.dependencies]\npytest = "^8"\n' }, ["pytest"]],
	];
	for (const [files, expected] of cases) {
		it(`${Object.keys(files).join(" ")} -> ${expected.join(" ")}`, () => {
			assert.deepEqual(detectRunners(repo(files)), expected);
		});
	}
});

describe("what counts as an import", () => {
	it("this repository names other tools in strings and is still node:test", () => {
		assert.deepEqual(detectRunners(fileURLToPath(new URL("..", import.meta.url))), ["node"]);
	});

	it("reads real imports of any form", () => {
		for (const line of [
			'import { test } from "vitest";',
			"import {\n\ttest,\n} from 'vitest';",
			'const { test } = require("vitest");',
			'const { test } = await import("vitest");',
		]) {
			assert.ok(detectRunners(repo({ "test/a.test.ts": line })).includes("vitest"), line);
		}
		assert.deepEqual(detectRunners(repo({ "test/a.test.ts": "const s = 'import { test } from \"vitest\"';" })), [
			"node",
		]);
	});
});

describe("what counts as having run", () => {
	it("recognises what each real tool printed", () => {
		assert.ok(countedPytest("1 passed in 0.01s"));
		assert.ok(!countedPytest("1 failed, 2 passed in 0.02s"), "exit 0 despite a failure");
		assert.ok(!countedPytest("1 xfailed in 0.02s"), "xfail(run=False) ran nothing");
		assert.ok(!countedPytest("!!! _pytest.outcomes.Exit: stop !!!\n1 passed in 0.02s"));
		assert.ok(countedPytest("==== 3 passed in 0.1s ===="));
		assert.ok(!countedPytest("no tests ran in 0.00s"));
		assert.ok(countedJest("Test Suites: 1 passed, 1 total\nTests:       2 passed, 2 total\n"));
		assert.ok(!countedJest("Test Suites: 2 passed, 2 total\nTests:       2 passed, 2 total\n"));
		assert.ok(!countedJest("Test Suites: 1 passed, 1 total\nTests:       0 total\n"));
		assert.ok(countedVitest(" Test Files  1 passed (1)\n      Tests  1 passed (1)\n"));
		assert.ok(!countedVitest(" Test Files  2 passed (2)\n      Tests  2 passed (2)\n"));
		assert.ok(!countedVitest(" Test Files  1 passed (1)\n      Tests  0 passed (0)\n"));
		assert.ok(countedGo("--- PASS: TestG (0.00s)\nPASS\nok  \tf/ok\t0.605s\n"));
		assert.ok(!countedGo("ok  \tf/ok\t0.605s\n"), "TestMain exiting 0");
		assert.ok(!countedGo("--- SKIP: TestG (0.00s)\nPASS\nok  \tf/ok\t0.605s\n"));
		assert.ok(!countedGo("--- FAIL: TestG (0.00s)\nok  \tf/ok\t0.605s\n"), "TestMain exiting 0 after a failure");
		assert.ok(
			!countedGo("--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.00s)\nok  \tf/ok\t0.6s\n"),
			"one passed, one failed, exit 0",
		);
		assert.ok(!countedGo("--- PASS: setup done\nok  \tf/ok\t0.605s\n"), "printed, not a result");
		assert.ok(!countedGo("    x_test.go:1: --- PASS: x\nok  \tf/ok\t0.6s\n"), "logged, not a result");
		assert.ok(
			!countedGo("--- PASS: TestP (0.00s)\n    --- SKIP: TestP/a (0.00s)\nok  \tf/ok\t0.6s\n"),
			"all subtests skipped",
		);
		assert.ok(countedGo("--- PASS: TestP (0.00s)\n    --- PASS: TestP/a (0.00s)\nok  \tf/ok\t0.6s\n"));
		assert.ok(
			countedGo(
				"--- PASS: TestP (0.00s)\n    --- SKIP: TestP/a (0.00s)\n--- PASS: TestQ (0.00s)\nok  \tf/ok\t0.6s\n",
			),
		);
		assert.ok(
			!countedCargo("running 2 tests\nrunning 1 test\ntest result: ok. 1 passed; 0 failed; 0 ignored\n"),
			"a binary exited early",
		);
		assert.ok(!countedCargoMember("running 2 tests\n"));
		assert.ok(countedCargoMember("running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored\n"));
		assert.ok(!countedCargoMember("running 1 test\ntest result: ok. 0 passed; 0 failed; 1 ignored\n"));
		assert.ok(!countedCargoMember(""));
		assert.ok(!countedGo("ok  \tf/ok\t0.605s [no tests to run]\n"));
		assert.ok(!countedPytest("1 skipped in 0.01s"));
		assert.ok(!countedPytest("0 passed: nothing here\n1 skipped in 0.01s"));
		assert.ok(!countedPytest("5 passed in 1s\n1 skipped in 0.01s"), "printed text, then the real summary");
		assert.ok(countedPytest("=== 1 passed, 1 warning in 61.00s (0:01:01) ==="));
		assert.ok(!countedJest("Test Suites: 1 skipped, 0 of 1 total\nTests:       1 skipped, 1 todo, 2 total\n"));
		assert.ok(!countedJest("Test Suites: 1 passed, 1 total\nTests:       1 skipped, 1 todo, 2 total\n"));
		assert.ok(!countedJest("Test Suites: 1 failed, 1 total\nTests:       1 failed, 1 passed, 2 total\n"));
		assert.ok(
			!countedJest(
				"Tests:       5 passed, 5 total\nTest Suites: 1 passed, 1 total\nTests:       1 skipped, 1 total\n",
			),
		);
		assert.ok(!countedVitest(" Test Files  1 skipped (1)\n      Tests  1 skipped | 1 todo (2)\n"));
		assert.ok(!countedVitest(" Test Files  1 failed (1)\n      Tests  1 failed | 1 passed (2)\n"));
		assert.ok(!countedVitest("Tests  5 passed (5)\n Test Files  1 skipped (1)\n      Tests  1 skipped (1)\n"));
		assert.ok(
			countedCargo(
				"test result: ok. 0 passed; 0 failed; 0 ignored\ntest result: ok. 2 passed; 0 failed; 0 ignored\n",
			),
		);
		assert.ok(!countedCargo("test result: ok. 0 passed; 0 failed; 0 ignored\n"));
	});
});

describe("running through a fake tool", () => {
	const venv = (script: string) => ({ "pytest.ini": "", ".venv/bin/python": script, "tests/test_a.py": "" });
	const COLLECT = "tests/test_a.py::test_g";
	const nodeBin = (tool: string, script: string) => ({
		"package.json": `{"devDependencies":{"${tool}":"1"}}`,
		[`node_modules/.bin/${tool}`]: script,
		"test/a.test.js": "",
	});

	it("a pass is a pass, labelled by file", () => {
		for (const root of [
			repo(venv(fakePytest(COLLECT, "1 passed in 0.01s"))),
			repo(nodeBin("jest", fakeJest("Test Suites: 1 passed, 1 total\\nTests:       1 passed, 1 total"))),
			repo(nodeBin("vitest", fakeVitest(" Test Files  1 passed (1)\\n      Tests  1 passed (1)"))),
		]) {
			const { status, result } = suite(root);
			assert.equal(status, 0, JSON.stringify(result));
			assert.equal(result.total, 1);
			assert.equal(result.failed.length, 0);
			assert.equal(result.runners.length, 1);
		}
	});

	it("exit 0 with nothing run is red", () => {
		for (const root of [
			repo(venv(fakePytest(COLLECT, "no tests ran in 0.00s"))),
			repo(nodeBin("jest", fakeJest("Test Suites: 1 passed, 1 total\\nTests:       0 total"))),
			repo(nodeBin("vitest", fakeVitest(" Test Files  2 passed (2)\\n      Tests  2 passed (2)"))),
		]) {
			const { status, result } = suite(root);
			assert.equal(status, 1, JSON.stringify(result));
			assert.equal(result.failed.length, 1);
		}
	});

	it("a failing tool is red, with its text", () => {
		const { status, result } = suite(repo(venv(fakePytest(COLLECT, "1 failed in 0.01s REDFILE", 1))));
		assert.equal(status, 1);
		assert.deepEqual(result.failed, ["tests/test_a.py"]);
		assert.match(JSON.stringify(result.steps), /REDFILE/);
	});

	it("a listing that fails or a missing tool is red, never an empty pass", () => {
		const collectionError = "#!/bin/sh\necho 'ERROR collecting tests/test_a.py'; exit 2\n";
		const broken = suite(repo(venv(collectionError)));
		assert.equal(broken.status, 1);
		assert.match(broken.result.error, /ERROR collecting/);
		const noBin = suite(repo({ "package.json": '{"devDependencies":{"jest":"1"}}' }));
		assert.equal(noBin.status, 1);
		assert.match(noBin.result.error, /install this repository's dependencies/);
		const nothing = suite(repo(venv("#!/bin/sh\nexit 5\n")));
		assert.equal(nothing.status, 1);
		assert.match(nothing.result.error, /nothing ran/);
	});

	it("a listed file that does not exist here is red", () => {
		const { status, result } = suite(repo(venv(fakePytest("tests/gone.py::test_g", "1 passed in 0.01s"))));
		assert.equal(status, 1);
		assert.deepEqual(result.failed, ["tests/gone.py"]);
	});

	it("takes only test ids from pytest's listing, not its warnings", () => {
		const noisy = `${COLLECT}\\n\\nconfig/x.ini:3: PytestWarning: see a::b\\n1 test collected`;
		const { status, result } = suite(repo(venv(fakePytest(noisy, "1 passed in 0.01s"))));
		assert.equal(status, 0, JSON.stringify(result));
		assert.equal(result.total, 1);
	});

	it("globs narrow a tool's list, and --runner overrides detection", () => {
		const root = repo({
			...venv(fakePytest("tests/test_a.py::test_g\\ntests/test_b.py::test_g", "1 passed in 0.01s")),
			"tests/test_b.py": "",
			"test/n.test.ts": 'import { test } from "node:test";\ntest("n", () => {});\n',
		});
		assert.deepEqual(suite(root, "--list").result.tests, ["test/n.test.ts", "tests/test_a.py", "tests/test_b.py"]);
		assert.deepEqual(suite(root, "--list", "tests/test_b.py").result.tests, ["tests/test_b.py"]);
		assert.deepEqual(suite(root, "--list", "--runner", "node").result.tests, ["test/n.test.ts"]);
	});

	it("skipping is refused plainly, not silently: not_cacheable counts them", () => {
		const { result, stderr } = suite(repo(venv(fakePytest(COLLECT, "1 passed in 0.01s"))));
		assert.equal(result.not_cacheable, 1);
		assert.deepEqual(result.not_cacheable_tests, ["tests/test_a.py"]);
		assert.match(stderr, /cannot be skipped next time either/);
		assert.match(stderr, /tests\/test_a.py: cannot be skipped next time: no trace was written/);
	});

	it("reads pytest's list whatever the file is called and however quiet addopts made it", () => {
		const root = repo({ "pytest.ini": "", "tests/a b.py": "", "tests/doc.txt": "", "tests/x.py": "" });
		const ids =
			"tests/a b.py::test_a\ntests/doc.txt::doc.txt\ntests/x.py::test[a::b c]\n\n3 tests collected in 0.01s\n";
		assert.deepEqual(pytestFiles(root, ids).sort(), ["tests/a b.py", "tests/doc.txt", "tests/x.py"]);
		assert.deepEqual(pytestFiles(root, "tests/a b.py: 2\ntests/x.py: 1\n").sort(), ["tests/a b.py", "tests/x.py"]);
		assert.throws(() => pytestFiles(root, "<Module tests/x.py>\n\n1 test collected in 0s\n"), /could be read/);
		assert.throws(
			() => pytestFiles(root, "<Module tests/x.py>\n\n==== 1 test collected in 0s ====\n"),
			/could be read/,
		);
		assert.deepEqual(
			pytestFiles(root, "tests/x.py::t\n  tests/w.py::warned\n1/2 tests collected (1 deselected) in 0s\n"),
			["tests/x.py"],
		);
	});

	it("asks again when addopts = -v turned pytest's list into a tree", () => {
		const python = `#!/bin/sh\ncase "$*" in *-qq*) echo tests/test_a.py::g; exit 0 ;; *--collect-only*) echo '<Module tests/test_a.py>'; echo '== 1 test collected in 0s =='; exit 0 ;; esac\necho '1 passed in 0.01s'\n`;
		const { status, result } = suite(repo({ "pytest.ini": "", ".venv/bin/python": python, "tests/test_a.py": "" }));
		assert.equal(status, 0, JSON.stringify(result));
		assert.equal(result.total, 1);
	});

	it("places pytest's ids when its rootdir is above the root", () => {
		const top = repo({ "pytest.ini": "", "sub/tests/t.py": "" });
		assert.deepEqual(pytestFiles(join(top, "sub"), "sub/tests/t.py::test\n"), ["tests/t.py"]);
	});

	it("reads a tool's list past what its configuration printed", () => {
		const script = `#!/bin/sh\ncase "$*" in *--listTests*) echo '[dotenv] loaded'; echo '["'"$PWD"'/test/a.test.js"]'; exit 0 ;; esac\nprintf 'Test Suites: 1 passed, 1 total\\nTests: 1 passed, 1 total\\n'\n`;
		const { status, result } = suite(repo(nodeBin("jest", script)));
		assert.equal(status, 0, JSON.stringify(result));
		const garbled = "#!/bin/sh\necho '[not json'\n";
		assert.match(suite(repo(nodeBin("jest", garbled))).result.error, /jest: could not read/);
	});

	it("leaves another tool's files out of node's default list", () => {
		const root = repo({
			...venv(fakePytest(COLLECT, "1 passed in 0.01s")),
			"test/n.test.ts": NODE_GREEN,
			"test/v.test.ts": 'import { test } from "mocha";\n',
		});
		assert.deepEqual(suite(root, "--list").result.tests, ["test/n.test.ts", "tests/test_a.py"]);
	});

	it("exits 130 when interrupted while a tool lists its tests", async () => {
		const root = repo({ "pytest.ini": "", ".venv/bin/python": "#!/bin/sh\nexec sleep 30\n" });
		const child = spawn(process.execPath, [CLI, "--json", "--root", root], { env: ENV, stdio: "ignore" });
		await new Promise((done) => setTimeout(done, 1500));
		child.kill("SIGTERM");
		const code = await new Promise((done) => child.on("exit", done));
		assert.equal(code, 130);
	});

	it("does not let one tool hide another that ran nothing", () => {
		const root = repo({ ...venv("#!/bin/sh\nexit 5\n"), "test/n.test.ts": NODE_GREEN });
		const { status, result } = suite(root);
		assert.equal(status, 1);
		assert.match(result.error, /pytest listed no tests/);
		assert.equal(suite(root, "--runner", "node").status, 0);
	});

	it("runs node:test files beside another tool, and neither hides the other", () => {
		const root = repo({
			...venv(fakePytest(COLLECT, "1 passed in 0.01s")),
			"test/n.test.ts": 'import { test } from "node:test";\ntest("r", () => { throw new Error("RED"); });\n',
		});
		const { status, result } = suite(root);
		assert.equal(status, 1);
		assert.deepEqual(result.failed, ["test/n.test.ts"]);
		assert.deepEqual(result.runners, ["node", "pytest"]);
		assert.deepEqual(suite(root, "--list", "--runner", "pytest", "--runner", "node").result.runners, [
			"node",
			"pytest",
		]);
	});

	it("runs node tests beside another tool however they reach node:test", () => {
		const helper = 'import { test } from "node:test";\nexport { test };\n';
		const root = repo({
			...venv(fakePytest(COLLECT, "1 passed in 0.01s")),
			"test/a.test.ts": NODE_GREEN,
			"test/helper.ts": helper,
			"test/b.test.ts": 'import { test } from "./helper.ts";\ntest("r", () => { throw new Error("RED"); });\n',
		});
		assert.deepEqual(suite(root).result.failed, ["test/b.test.ts"]);
		assert.equal(suite(root, "test/b.test.ts").status, 1);
		const onlyHelper = repo({
			...venv(fakePytest(COLLECT, "1 passed in 0.01s")),
			"test/helper.ts": helper,
			"test/b.test.ts": 'import { test } from "./helper.ts";\ntest("g", () => {});\n',
		});
		assert.deepEqual(suite(onlyHelper, "--list").result.runners, ["node", "pytest"]);
		assert.deepEqual(suite(onlyHelper, "--list", "--runner", "pytest").result.tests, ["tests/test_a.py"]);
	});

	it("leaves a file Jest's configuration excluded to Jest", () => {
		const root = repo({
			"package.json": '{"devDependencies":{"jest":"1"}}',
			"node_modules/.bin/jest": fakeJest("Test Suites: 1 passed, 1 total\\nTests:       1 passed, 1 total"),
			"test/a.test.js": "",
			"test/legacy.test.ts": 'test("uses globals", () => {});\n',
		});
		assert.deepEqual(suite(root, "--list").result.tests, ["test/a.test.js"]);
		assert.deepEqual(suite(root, "--list", "--runner", "jest", "--runner", "node").result.tests, [
			"test/legacy.test.ts",
			"test/a.test.js",
		]);
	});

	it("does not run through node a file another tool listed", () => {
		const script = `#!/bin/sh\ncase "$*" in *--listTests*) echo '["'"$PWD"'/test/a.test.ts"]'; exit 0 ;; esac\nprintf 'Test Suites: 1 passed, 1 total\\nTests: 1 passed, 1 total\\n'\n`;
		const root = repo({
			"package.json": '{"devDependencies":{"jest":"1"}}',
			"node_modules/.bin/jest": script,
			"test/a.test.ts": NODE_GREEN,
		});
		const listed = suite(root, "--list").result;
		assert.deepEqual(listed.tests, ["test/a.test.ts"]);
		assert.deepEqual(listed.runners, ["jest"]);
	});

	it("names nested projects whichever tools ran", () => {
		const root = repo({ "test/n.test.ts": NODE_GREEN, "svc/go.mod": "module s\n", "crate/Cargo.toml": "" });
		assert.deepEqual(suite(root, "--list").result.not_covered, ["crate", "svc"]);
	});

	it("a pattern that matches nothing fails, even when another pattern matched", () => {
		const root = repo({ ...venv(fakePytest(COLLECT, "1 passed in 0.01s")), "test/n.test.ts": NODE_GREEN });
		assert.equal(suite(root, "tests/test_a.py").status, 0);
		const mistyped = suite(root, "tests/test_a.py", "tests/typo.py");
		assert.equal(mistyped.status, 1);
		assert.match(mistyped.result.error, /tests\/typo.py matched no test/);
	});

	it("labels a file two tools both run by tool", () => {
		const root = repo({
			"package.json": '{"devDependencies":{"jest":"1","vitest":"1"}}',
			"node_modules/.bin/jest": fakeJest("Test Suites: 1 passed, 1 total\\nTests:       1 passed, 1 total"),
			"node_modules/.bin/vitest": fakeVitest(" Test Files  1 failed (1)\\n      Tests  1 failed (1)", 1),
			"test/a.test.js": "",
		});
		const { status, result } = suite(root);
		assert.equal(status, 1);
		assert.deepEqual(result.failed, ["test/a.test.js [vitest]"]);
		assert.equal(result.total, 2);
	});

	it("gives the same labels through a symlinked root", () => {
		const root = repo(nodeBin("jest", fakeJest("Test Suites: 1 passed, 1 total\\nTests:       1 passed, 1 total")));
		const link = join(sandbox, `link${made}`);
		symlinkSync(root, link);
		assert.deepEqual(suite(link, "--list").result.tests, ["test/a.test.js"]);
		assert.equal(suite(link, "test/a.test.js").status, 0);
	});

	it("rejects an unknown --runner, and --remote on another tool", () => {
		const root = repo(venv(fakePytest(COLLECT, "1 passed in 0.01s")));
		const bad = suite(root, "--runner", "mocha");
		assert.equal(bad.status, 2);
		assert.match(bad.result.error, /--runner must be one of/);
		const remote = spawnSync(process.execPath, [CLI, "--json", "--root", root, "--remote", "--yes"], {
			encoding: "utf8",
			env: { ...ENV, REMOTE_SUITE_SHIM: join(sandbox, "shim"), REMOTE_SUITE_CFG: '{"enabled":true,"host":"shim"}' },
		});
		assert.equal(remote.status, 2);
		assert.match(JSON.parse(remote.stdout).error, /--remote runs node:test only/);
	});

	it("does not rent when the only step is a lint", () => {
		const root = repo({ "package.json": '{"scripts":{"check":"true"}}', "biome.json": "{}" });
		const aws = repo({ aws: `#!/bin/sh\ntouch "${sandbox}/aws-lint"\nexit 1\n` });
		const env = {
			...ENV,
			PATH: `${aws}:${process.env.PATH}`,
			REMOTE_SUITE_STATE_DIR: join(sandbox, "remote"),
			SUITE_SLOTS_DIR: join(sandbox, "slots"),
			REMOTE_SUITE_CFG: '{"enabled":true,"host":"auto"}',
		};
		const remote = fileURLToPath(new URL("../src/cli/remote_suite.ts", import.meta.url));
		for (const argv of [
			[CLI, "--json", "--root", root, "--remote", "--yes"],
			[remote, "suite", "--tree", root, "--yes", "--task", "t"],
		]) {
			const p = spawnSync(process.execPath, argv, { encoding: "utf8", env });
			assert.equal(p.status, 1, p.stderr);
			assert.equal(existsSync(join(sandbox, "aws-lint")), false, argv.join(" "));
		}
		const both = repo({
			"package.json": '{"scripts":{"check":"true"}}',
			"biome.json": "{}",
			"pytest.ini": "",
			"test/n.test.ts": NODE_GREEN,
		});
		const listed = spawnSync(
			process.execPath,
			[remote, "suite", "--tree", both, "--yes", "--task", "t", "--only", "biome check (npm run -s check)"],
			{ encoding: "utf8", env },
		);
		assert.equal(listed.status, 2, listed.stderr);
		assert.equal(existsSync(join(sandbox, "aws-lint")), false);
	});

	it("remote suite refuses a repository with other tools before reaching a machine", () => {
		const root = repo({ ...venv(fakePytest(COLLECT, "1 passed in 0.01s")), "test/n.test.ts": NODE_GREEN });
		const remote = fileURLToPath(new URL("../src/cli/remote_suite.ts", import.meta.url));
		const refused = spawnSync(process.execPath, [remote, "suite", "--tree", root, "--local-shim"], {
			encoding: "utf8",
			env: ENV,
		});
		assert.equal(refused.status, 2, refused.stderr);
		spawnSync("git", ["init", "-q"], { cwd: root });
		spawnSync("git", ["add", "-A"], { cwd: root });
		assert.match(refused.stderr, /also uses pytest/);
		const named = spawnSync(
			process.execPath,
			[remote, "suite", "--tree", root, "--local-shim", "--only", "test/n.test.ts"],
			{ encoding: "utf8", env: ENV },
		);
		assert.equal(named.status, 0, named.stderr);
	});

	it("suite --remote with nothing to run does not rent", () => {
		const root = repo({ "package.json": "{}" });
		const aws = repo({ aws: `#!/bin/sh\ntouch "${sandbox}/aws-called"\nexit 1\n` });
		const p = spawnSync(process.execPath, [CLI, "--json", "--root", root, "--remote", "--yes"], {
			encoding: "utf8",
			env: {
				...ENV,
				PATH: `${aws}:${process.env.PATH}`,
				REMOTE_SUITE_STATE_DIR: join(sandbox, "remote"),
				SUITE_SLOTS_DIR: join(sandbox, "slots"),
				REMOTE_SUITE_CFG: '{"enabled":true,"host":"auto"}',
			},
		});
		assert.notEqual(p.status, 0);
		assert.equal(existsSync(join(sandbox, "aws-called")), false);
		assert.equal(JSON.parse(p.stdout).steps, undefined, "stopped before the routed suite started");
	});
});

const has = (tool: string) => spawnSync(tool, ["version"], { encoding: "utf8" }).error === undefined;

describe("real tools", () => {
	it("go test: a red package, a green one, and one with no tests", { skip: !has("go") }, () => {
		const root = repo({
			"go.mod": "module f\n\ngo 1.22\n",
			"ok/o_test.go": 'package ok\nimport "testing"\nfunc TestG(t *testing.T){}\n',
			"bad/b_test.go": 'package bad\nimport "testing"\nfunc TestR(t *testing.T){t.Fatal("REDFILE")}\n',
			"none/n.go": "package none\nfunc F(){}\n",
			"empty/e_test.go": "package empty\n",
			"skips/s_test.go": 'package skips\nimport "testing"\nfunc TestS(t *testing.T){t.Skip()}\n',
			"main/m_test.go":
				'package main\nimport ("os";"testing")\nfunc TestMain(m *testing.M){os.Exit(0)}\nfunc TestA(t *testing.T){t.Fatal("x")}\n',
			"nested/go.mod": "module n\n\ngo 1.22\n",
			"nested/n_test.go": 'package n\nimport "testing"\nfunc TestR(t *testing.T){t.Fatal("x")}\n',
		});
		const { status, result } = suite(root);
		assert.equal(status, 1);
		assert.deepEqual([...result.failed].sort(), ["./bad", "./empty", "./main", "./skips"]);
		assert.equal(result.total, 5);
		assert.deepEqual(result.not_covered, ["nested"]);
		assert.match(JSON.stringify(result.steps), /REDFILE/);
		assert.equal(suite(root, "./ok").status, 0);
		// with --no-cache, go's own cache must not answer the second run either
		const again = suite(root, "./ok", "--no-cache");
		assert.equal(again.status, 0);
		assert.equal(again.result.skipped, 0);
		assert.doesNotMatch(JSON.stringify(again.result.steps), /\(cached\)|reused/);
	});

	it("cargo test: a red package and a green one", { skip: !has("cargo") }, () => {
		const root = repo({
			"Cargo.toml": '[workspace]\nmembers=["green","red","empty"]\nexclude=["out"]\nresolver="2"\n',
			"out/Cargo.toml": '[package]\nname="out"\nversion="0.1.0"\nedition="2021"\n[workspace]\n',
			"out/src/lib.rs": '#[test]\nfn r(){panic!("x")}\n',
			"green/Cargo.toml": '[package]\nname="green"\nversion="0.1.0"\nedition="2021"\n',
			"green/src/lib.rs": "#[test]\nfn g(){}\n",
			"red/Cargo.toml": '[package]\nname="red"\nversion="0.1.0"\nedition="2021"\n',
			"red/src/lib.rs": '#[test]\nfn r(){panic!("REDFILE")}\n',
			"empty/Cargo.toml": '[package]\nname="empty"\nversion="0.1.0"\nedition="2021"\n',
			"empty/src/lib.rs": "pub fn f(){}\n",
		});
		const { status, result } = suite(root);
		assert.equal(status, 1);
		assert.deepEqual(result.failed, ["red"], "a crate with no tests has nothing to run, as in go");
		assert.equal(result.total, 3);
		assert.deepEqual(suite(join(root, "green"), "--list").result.tests, ["green"]);
		assert.match(JSON.stringify(result.steps), /REDFILE/);
		assert.equal(suite(root, "green").status, 0);
		assert.deepEqual(suite(root, "--list").result.not_covered, ["out"]);
		const none = repo({
			"Cargo.toml": '[package]\nname="x"\nversion="0.1.0"\nedition="2021"\n',
			"src/lib.rs": "pub fn f(){}\n",
		});
		assert.deepEqual(suite(none).result.failed, ["x"], "a whole repository with no tests ran nothing");
	});
});

// 0.6.3. The tracer is loaded into every node process of a traced step, so node's coverage report counted it as a file
// of the project and moved the project's totals. Failure cases: the tracer still in the report; a project file taken out
// with it; the program's own NODE_OPTIONS lost or put before the tracer; a path NODE_OPTIONS cannot carry unquoted
// written there anyway, which would split into options node does not know.
describe("the tracer and node's coverage report", () => {
	it("names the tracer as an --import and keeps it out of the coverage report, ahead of the program's own options", () => {
		assert.equal(
			tracerNodeOptions(undefined, "/opt/tp/trace.mjs"),
			"--import=file:///opt/tp/trace.mjs --test-coverage-exclude=/opt/tp/trace.mjs",
		);
		assert.equal(
			tracerNodeOptions("--no-warnings", "/opt/tp/trace.mjs"),
			"--import=file:///opt/tp/trace.mjs --test-coverage-exclude=/opt/tp/trace.mjs --no-warnings",
		);
		// a space would split the option, and a glob character would make it match other files: the tracer stays listed
		assert.equal(tracerNodeOptions("", "/opt/t p/trace.mjs"), "--import=file:///opt/t%20p/trace.mjs");
		assert.equal(tracerNodeOptions("", "/opt/t[1]/trace.mjs"), "--import=file:///opt/t%5B1%5D/trace.mjs");
	});

	it("a traced coverage run reports the project's files and not the tracer", () => {
		const dir = repo({
			"lib.mjs": "export const f = (x) => x + 1;\n",
			"test/a.test.mjs":
				'import { test } from "node:test";\nimport assert from "node:assert";\nimport { f } from "../lib.mjs";\ntest("f", () => assert.equal(f(1), 2));\n',
		});
		const ran = spawnSync(process.execPath, ["--test", "--experimental-test-coverage", "test/a.test.mjs"], {
			cwd: dir,
			encoding: "utf8",
			// without NODE_TEST_CONTEXT: with it, the inner node --test reports to this run instead of printing its report
			env: {
				...Object.fromEntries(Object.entries(ENV).filter(([name]) => name !== "NODE_TEST_CONTEXT")),
				NODE_OPTIONS: tracerNodeOptions(undefined),
				TESTPOOL_TRACE_FILE: join(dir, "trace.jsonl"),
				TESTPOOL_TRACE_ROOT: dir,
			},
		});
		assert.equal(ran.status, 0, ran.stdout + ran.stderr);
		assert.match(ran.stdout, /lib\.mjs\s+\|\s+100\.00/);
		assert.doesNotMatch(ran.stdout, /trace\.mjs/);
		assert.match(ran.stdout, /all files\s+\|\s+100\.00/);
	});
});

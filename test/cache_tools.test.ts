// Skipping unchanged greens for every tool, not only node:test. Each tool is checked the same way: a second run skips,
// an edit to something the test read reruns it, an edit to something it did not read does not, and what cannot be
// keyed says so. go and cargo run for real when present; pytest runs for real when a python with pytest is found
// (TESTPOOL_TEST_PYTHON, else python3); Jest and Vitest are fakes, since only their keys are testpool's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { keyTable, stepKey } from "../src/testpool/cache.ts";
import { createSuiteLedger, traceStore } from "../src/testpool/ledger.ts";
import { runLocalSuite } from "../src/testpool/local_suite.ts";
import { pytestStaticFiles, tracerNodeOptions } from "../src/testpool/runners.ts";
import { toolRun } from "./helpers/tool_call.ts";

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "testpool-cache-tools-")));
const ENV = {
	...process.env,
	TESTPOOL_CACHE_DIR: join(sandbox, "cache"),
	TESTPOOL_STATE_DIR: join(sandbox, "state"),
	GOCACHE: join(sandbox, "gocache"),
	CARGO_TARGET_DIR: join(sandbox, "target"),
};
after(() => rmSync(sandbox, { recursive: true, force: true }));
let made = 0;
function repo(files: Record<string, string>): string {
	made += 1;
	const root = join(sandbox, `r${made}`);
	mkdirSync(root, { recursive: true });
	write(root, files);
	return root;
}
// Written files are dated a minute back, so that no fixture reads as edited while a run was going (local_suite's
// touchedSince); the MCP suite's fresh repositories cover files written just before a run.
function write(root: string, files: Record<string, string>): void {
	const past = new Date(Date.now() - 60_000);
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), body);
		if (body.startsWith("#!")) chmodSync(join(root, name), 0o755);
		utimesSync(join(root, name), past, past);
	}
}
function suite(root: string, args: Record<string, unknown> = {}) {
	const p = toolRun("suite", { root, ...args }, { env: ENV });
	assert.ok(p.stdout, p.stderr);
	return { status: p.status, result: p.result, stderr: p.stderr };
}
const ran = (r: { result: { steps: { label: string; verdict: string }[] } }) =>
	r.result.steps
		.filter((s) => s.verdict === "run")
		.map((s) => s.label)
		.sort();
// The closure cache is used only in a git work tree with a commit (dep_graph_cache.ts closureKey).
function commit(root: string): void {
	for (const args of [
		["init", "-q"],
		["add", "-A"],
		["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "c"],
	])
		assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
}
const has = (tool: string) => spawnSync(tool, ["version"], { encoding: "utf8" }).error === undefined;

describe("go: go's own test cache decides", () => {
	it("a second run is skipped; an edit, --full and --no-cache run it", { skip: !has("go") }, () => {
		const root = repo({
			"go.mod": "module f\n\ngo 1.22\n",
			"a/a.go": "package a\nfunc F() int { return 1 }\n",
			"a/a_test.go": 'package a\nimport "testing"\nfunc TestF(t *testing.T){ if F() != 1 { t.Fatal("x") } }\n',
			"b/b_test.go": 'package b\nimport "testing"\nfunc TestG(t *testing.T){}\n',
		});
		assert.deepEqual(ran(suite(root)), ["./a", "./b"]);
		const second = suite(root);
		assert.equal(second.status, 0);
		assert.deepEqual(ran(second), []);
		assert.equal(second.result.skipped, 2);
		assert.match(JSON.stringify(second.result.steps), /its tool reused an earlier green/);
		assert.deepEqual(ran(suite(root, { full: true })), ["./a", "./b"]);
		assert.deepEqual(ran(suite(root, { cache: false })), ["./a", "./b"]);
		write(root, { "a/a.go": "package a\nfunc F() int { return 2 }\n" });
		const edited = suite(root);
		assert.equal(edited.status, 1, "go reran ./a and saw it fail");
		assert.deepEqual(ran(edited), ["./a"]);
	});
});

describe("cargo: the files of the local packages a member depends on", () => {
	it(
		"an edit anywhere in the repository reruns every member; nothing changed skips them all",
		{ skip: !has("cargo") },
		() => {
			const pkg = (name: string, deps = "") =>
				`[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n[dependencies]\n${deps}`;
			const root = repo({
				"Cargo.toml": '[workspace]\nmembers=["app","core","other"]\nresolver="2"\n',
				"app/Cargo.toml": pkg("app", 'core = { path = "../core" }\n'),
				"app/src/lib.rs": "#[test]\nfn a(){ assert_eq!(core::f(), 1) }\n",
				"core/Cargo.toml": pkg("core"),
				"core/src/lib.rs": "pub fn f() -> i32 { 1 }\n#[test]\nfn c(){}\n",
				"other/Cargo.toml": pkg("other"),
				"other/src/lib.rs": "#[test]\nfn o(){}\n",
			});
			assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
			const first = suite(root);
			assert.equal(first.status, 0, first.stderr);
			assert.deepEqual(ran(first), ["app", "core", "other"]);
			assert.equal(first.result.not_cacheable, undefined);
			assert.deepEqual(ran(suite(root)), []);
			// any member can read any file of the repository (a sibling's data, a workspace root found from current_dir()),
			// so every file counts for every member
			write(root, { "core/src/lib.rs": "pub fn f() -> i32 { 1 }\n#[test]\nfn c(){}\n// edited\n" });
			assert.deepEqual(ran(suite(root)), ["app", "core", "other"]);
			write(root, { "other/data.txt": "new file beside the crate\n" });
			assert.deepEqual(ran(suite(root)), ["app", "core", "other"], "an untracked file counts");
			write(root, { "shared/data.txt": "outside every crate\n" });
			assert.deepEqual(ran(suite(root)), ["app", "core", "other"]);
			assert.deepEqual(ran(suite(root)), []);
			assert.deepEqual(ran(suite(root, { full: true })), ["app", "core", "other"]);
		},
	);
});

// A fake bin that lists one test file and prints a green summary, recording each run. A node script, as the real ones
// are, so that the tracer testpool loads through NODE_OPTIONS runs in it.
const fakeJsTool = (tool: "jest" | "vitest", file = "test/a.test.ts") =>
	`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--listTests")) { console.log(JSON.stringify([process.cwd() + "/${file}"])); process.exit(0); }
if (args[0] === "list") { console.log(JSON.stringify([{ file: process.cwd() + "/${file}" }])); process.exit(0); }
fs.appendFileSync("runs.log", "run\\n");
fs.readFileSync("${file}");
${
	tool === "jest"
		? 'process.stderr.write("Test Suites: 1 passed, 1 total\\nTests:       1 passed, 1 total\\n");'
		: 'process.stdout.write(" Test Files  1 passed (1)\\n      Tests  1 passed (1)\\n");'
}
`;
const TSCONFIG = JSON.stringify({
	compilerOptions: { module: "NodeNext", allowImportingTsExtensions: true, noEmit: true, allowJs: true },
	include: ["src/**/*.ts", "test/**/*.ts"],
});

for (const tool of ["jest", "vitest"] as const) {
	describe(`${tool}: the TypeScript import closure, configuration and snapshots`, () => {
		const make = (extra: Record<string, string> = {}) =>
			repo({
				"package.json": `{"devDependencies":{"${tool}":"1"}}`,
				"tsconfig.json": TSCONFIG,
				[`node_modules/.bin/${tool}`]: fakeJsTool(tool),
				"src/m.ts": "export const m = 1;\n",
				"src/unused.ts": "export const u = 1;\n",
				"test/a.test.ts": 'import { m } from "../src/m.ts";\nexport const t = m;\n',
				[`${tool}.config.js`]: 'export default { setupFiles: ["./test/setup.js"] };\n',
				"test/setup.js": "globalThis.x = 1;\n",
				...extra,
			});
		if (tool === "vitest")
			it("is never skipped, and says so", () => {
				const root = make();
				const first = suite(root);
				assert.equal(first.status, 0, first.stderr);
				assert.deepEqual(first.result.not_cacheable_tests, ["test/a.test.ts"]);
				assert.deepEqual(ran(suite(root)), ["test/a.test.ts"]);
			});
		it("skips an unchanged file and reruns it after an edit it can see", { skip: tool === "vitest" }, () => {
			const root = make();
			assert.deepEqual(ran(suite(root)), ["test/a.test.ts"]);
			assert.equal(suite(root).result.skipped, 1);
			write(root, { "src/unused.ts": "export const u = 2;\n" });
			assert.equal(suite(root).result.skipped, 1, "a file the test does not import");
			for (const [file, body] of [
				["src/m.ts", "export const m = 2;\n"],
				[`${tool}.config.js`, 'export default { setupFiles: ["./test/setup.js"], x: 1 };\n'],
				["test/setup.js", "globalThis.x = 2;\n"],
				["test/__snapshots__/a.test.ts.snap", "exports[`a`] = `1`;\n"],
				["package-lock.json", "{}\n"],
			]) {
				write(root, { [file as string]: body as string });
				assert.deepEqual(ran(suite(root)), ["test/a.test.ts"], `after editing ${file}`);
			}
			assert.equal(readFileSync(join(root, "runs.log"), "utf8").split("\n").filter(Boolean).length, 6);
		});
		it("an import the compiler cannot resolve, or no tsconfig.json, leaves it unkeyed and says so", () => {
			for (const root of [
				make({ "test/a.test.ts": 'import { m } from "@/m";\nexport const t = m;\n' }),
				make({ "tsconfig.json": "" }),
			]) {
				const first = suite(root);
				assert.equal(first.status, 0, first.stderr);
				assert.equal(first.result.not_cacheable, 1);
				assert.deepEqual(ran(suite(root)), ["test/a.test.ts"]);
			}
		});
	});
}

// A python that answers pytest's collection and, when run, writes the trace testpool asked for.
const fakeTracingPython = (trace: string) =>
	`#!/bin/sh\ncase "$*" in *--collect-only*) echo tests/test_a.py::test_g; exit 0 ;; esac\necho "$* PYTHONPATH=$PYTHONPATH" >> "$PWD/runs.log"\n[ -n "$TESTPOOL_TRACE_FILE" ] && printf '%s' '${trace}' > "$TESTPOOL_TRACE_FILE"\necho '1 passed in 0.01s'\n`;

describe("pytest: what the last run read", () => {
	it("passes the plugin, keys on the traced files and conftest.py files, and reruns after an edit", () => {
		const root = repo({
			"pytest.ini": "",
			".venv/bin/python": fakeTracingPython('{"complete":true,"why":null,"files":["tests/test_a.py","pkg/m.py"]}'),
			"tests/test_a.py": "",
			"pkg/m.py": "",
			"pkg/unused.py": "",
		});
		assert.deepEqual(ran(suite(root)), ["tests/test_a.py"]);
		const log = readFileSync(join(root, "runs.log"), "utf8");
		assert.match(log, /-p testpool_trace tests\/test_a.py/);
		assert.match(log, /PYTHONPATH=\S*src\/testpool\/pytest_plugin/);
		assert.equal(suite(root).result.skipped, 1);
		write(root, { "pkg/unused.py": "x = 1\n" });
		assert.equal(suite(root).result.skipped, 1, "a file the run did not read");
		for (const file of ["pkg/m.py", "tests/conftest.py", "pyproject.toml", "requirements-dev.txt"]) {
			write(root, { [file]: "# edited\n" });
			assert.deepEqual(ran(suite(root)), ["tests/test_a.py"], `after editing ${file}`);
		}
		assert.deepEqual(ran(suite(root, { full: true })), ["tests/test_a.py"]);
		assert.match(
			readFileSync(join(root, "runs.log"), "utf8"),
			/-p testpool_trace/,
			"--full still traces, so later runs can skip",
		);
		assert.equal(suite(root).result.skipped, 1);
		const off = suite(root, { cache: false });
		assert.deepEqual(ran(off), ["tests/test_a.py"]);
		assert.doesNotMatch(
			readFileSync(join(root, "runs.log"), "utf8").trim().split("\n").at(-1) ?? "",
			/testpool_trace/,
		);
	});
	it("a trace that turns incomplete drops the earlier one, even when the files return to a green state", () => {
		// the fake's trace depends on mode.txt, a file it does not report reading: the kind of input a trace misses
		const python = `#!/bin/sh\ncase "$*" in *--collect-only*) echo tests/test_a.py::test_g; exit 0 ;; esac\nif [ "$(cat mode.txt)" = full ]; then printf '{"complete":true,"why":null,"files":["tests/test_a.py","pkg/m.py"]}' > "$TESTPOOL_TRACE_FILE"; else printf '{"complete":false,"why":"os.listdir tests","files":[]}' > "$TESTPOOL_TRACE_FILE"; fi\necho '1 passed in 0.01s'\n`;
		const root = repo({ "pytest.ini": "", ".venv/bin/python": python, "tests/test_a.py": "", "pkg/m.py": "v1\n" });
		write(root, { "mode.txt": "full" });
		assert.deepEqual(ran(suite(root)), ["tests/test_a.py"]);
		assert.equal(suite(root).result.skipped, 1);
		write(root, { "mode.txt": "partial", "pkg/m.py": "v2\n" });
		assert.equal(suite(root).result.not_cacheable, 1);
		write(root, { "pkg/m.py": "v1\n" });
		assert.deepEqual(ran(suite(root)), ["tests/test_a.py"], "the green from v1 is not trusted any more");
	});
	it("a run the trace cannot see into, or no trace, always runs and is counted", () => {
		for (const trace of ['{"complete":false,"why":"subprocess.Popen","files":[]}', "not json"]) {
			const root = repo({
				"pytest.ini": "",
				".venv/bin/python": fakeTracingPython(trace),
				"tests/test_a.py": "",
			});
			const first = suite(root);
			assert.equal(first.result.not_cacheable, 1);
			assert.match(first.stderr, trace.startsWith("{") ? /subprocess\.Popen/ : /no trace was written/);
			assert.deepEqual(ran(suite(root)), ["tests/test_a.py"]);
		}
	});
	it("lists every conftest.py pytest would load, and the configuration", () => {
		const root = repo({ "requirements.txt": "", "dev-requirements.txt": "", "notes.txt": "" });
		const files = pytestStaticFiles(root, "tests/unit/test_a.py");
		for (const f of [
			"conftest.py",
			"tests/conftest.py",
			"tests/unit/conftest.py",
			"pyproject.toml",
			"uv.lock",
			"requirements.txt",
			"dev-requirements.txt",
			"tests/unit/test_a.py",
			"tests/pytest.ini",
			"tests/unit/pyproject.toml",
			"tests/unit/setup.cfg",
		])
			assert.ok(files.includes(f), f);
		assert.ok(!files.includes("notes.txt"));
	});
});

const realPython = (() => {
	for (const python of [process.env.TESTPOOL_TEST_PYTHON, "python3"]) {
		if (python && spawnSync(python, ["-c", "import pytest"]).status === 0) return python;
	}
	return null;
})();

describe("pytest for real, with the trace plugin", () => {
	it(
		"records imports and opened files; a subprocess or a directory listing makes a file unkeyable",
		{ skip: !realPython },
		() => {
			const root = repo({
				"pytest.ini": "",
				"pkg/__init__.py": "",
				"pkg/mod.py": "def f():\n    return 1\n",
				"pkg/other.py": "def g():\n    return 2\n",
				"tests/data.json": '{"a": 1}\n',
				"tests/test_a.py":
					'import json, pathlib\nfrom pkg.mod import f\ndef test_a():\n    data = json.loads((pathlib.Path(__file__).parent / "data.json").read_text())\n    assert f() == data["a"]\n',
				"tests/test_b.py":
					'import subprocess, sys\ndef test_b():\n    subprocess.run([sys.executable, "-c", "pass"])\n',
				"tests/test_c.py":
					'import os, pathlib\ndef test_c():\n    assert "data.json" in os.listdir(pathlib.Path(__file__).parent)\n',
			});
			// a wrapper, not a symlink: a venv's python finds its packages from where it really is
			write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n` });
			const first = suite(root);
			assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
			assert.deepEqual([...first.result.not_cacheable_tests].sort(), ["tests/test_b.py", "tests/test_c.py"]);
			assert.match(first.stderr, /tests\/test_c.py: cannot be skipped next time: it os\.(listdir|scandir)/);
			assert.deepEqual(ran(suite(root)), ["tests/test_b.py", "tests/test_c.py"]);
			write(root, { "pkg/other.py": "def g():\n    return 3\n" });
			assert.deepEqual(ran(suite(root)), ["tests/test_b.py", "tests/test_c.py"]);
			write(root, { "tests/data.json": '{"a": 2}\n' });
			const edited = suite(root);
			assert.deepEqual(ran(edited), ["tests/test_a.py", "tests/test_b.py", "tests/test_c.py"]);
			assert.equal(edited.status, 1, "the edited data made test_a fail, so it really ran");
		},
	);
});

describe("pytest keyed by the functions that ran", () => {
	const mod = (body: { f?: string; g?: string; doc?: string; tail?: string } = {}) =>
		`"""${body.doc ?? "mod"}"""\nLIMIT = 3\ndef f(x):\n    pick = lambda v: v ${body.f ?? "+ 1"}\n    return pick(x)\ndef g(x):\n    return x ${body.g ?? "* 2"}\n${body.tail ?? ""}`;
	const tracingRepo = () => {
		const root = repo({
			"pytest.ini": "",
			"pkg/__init__.py": "",
			"pkg/mod.py": mod(),
			"tests/test_f.py": "from pkg.mod import f\ndef test_f():\n    assert f(1) == 2\n",
			"tests/test_g.py": "from pkg.mod import g\ndef test_g():\n    assert g(2) == 4\n",
			"tests/test_none.py": "import pkg.mod\ndef test_none():\n    assert pkg.mod.LIMIT == 3\n",
			"tests/test_src.py":
				'import inspect, pkg.mod\ndef test_src():\n    assert "def g" in inspect.getsource(pkg.mod)\n',
		});
		write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n` });
		return root;
	};
	const monitored =
		realPython !== null &&
		spawnSync(realPython, ["-c", "import sys; sys.exit(0 if hasattr(sys, 'monitoring') else 1)"]).status === 0;
	it(
		"an edit to a function reruns only the tests that ran it, and the tests that read the source",
		{ skip: !monitored },
		() => {
			const root = tracingRepo();
			assert.equal(suite(root).status, 0);
			assert.deepEqual(ran(suite(root)), []);
			write(root, { "pkg/mod.py": mod({ g: "* 2  # same code" }) });
			assert.deepEqual(ran(suite(root)), ["tests/test_src.py"], "a comment: only the test that read the bytes");
			write(root, { "pkg/mod.py": mod({ g: "+ x" }) });
			assert.deepEqual(ran(suite(root)), ["tests/test_g.py", "tests/test_src.py"]);
			write(root, { "pkg/mod.py": mod({ g: "+ x", f: "+ 2" }) });
			const lambda = suite(root);
			assert.deepEqual(ran(lambda), ["tests/test_f.py", "tests/test_src.py"], "a lambda runs as part of f");
			assert.equal(lambda.status, 1, "the edit made test_f fail, so it really ran");
		},
	);
	it(
		"module-level code, a docstring or a new function reruns every test that imported the module",
		{ skip: !monitored },
		() => {
			const root = tracingRepo();
			assert.equal(suite(root).status, 0);
			const all = ["tests/test_f.py", "tests/test_g.py", "tests/test_none.py", "tests/test_src.py"];
			write(root, { "pkg/mod.py": mod({ doc: "changed" }) });
			assert.deepEqual(ran(suite(root)), all);
			write(root, { "pkg/mod.py": mod({ doc: "changed", tail: "def h():\n    return 0\n" }) });
			assert.deepEqual(ran(suite(root)), all);
		},
	);
});

// Each case below was a stale green in review: a skip after an edit that would have made the test fail.
describe("keys that must see more than imports", () => {
	const jsRepo = (tool: "jest" | "vitest", file: string, files: Record<string, string>) =>
		repo({
			"package.json": `{"devDependencies":{"${tool}":"1"}}`,
			"tsconfig.json": JSON.stringify({
				compilerOptions: { module: "NodeNext", allowImportingTsExtensions: true, noEmit: true, jsx: "react-jsx" },
			}),
			[`node_modules/.bin/${tool}`]: fakeJsTool(tool, file),
			...files,
		});
	it("a .tsx test follows its imports into .tsx components", () => {
		const root = jsRepo("jest", "src/a.test.tsx", {
			"src/a.test.tsx": 'import { B } from "./B.tsx";\nexport const t = () => <B />;\n',
			"src/B.tsx": "export const B = () => <div>1</div>;\n",
		});
		assert.deepEqual(ran(suite(root)), ["src/a.test.tsx"]);
		assert.deepEqual(ran(suite(root)), []);
		write(root, { "src/B.tsx": "export const B = () => <div>2</div>;\n" });
		assert.deepEqual(ran(suite(root)), ["src/a.test.tsx"]);
	});
	it("a test outside src/ and test/ gets a fresh closure when an import is added", () => {
		const root = jsRepo("jest", "lib/a.test.ts", {
			"lib/a.test.ts": 'import { m } from "./m.ts";\nexport const t = m;\n',
			"lib/m.ts": "export const m = 1;\n",
			"lib/n.ts": "export const n = 1;\n",
		});
		commit(root);
		assert.deepEqual(ran(suite(root)), ["lib/a.test.ts"]);
		write(root, { "lib/m.ts": 'import { n } from "./n.ts";\nexport const m = n;\n' });
		assert.deepEqual(ran(suite(root)), ["lib/a.test.ts"]);
		write(root, { "lib/n.ts": "export const n = 2;\n" });
		assert.deepEqual(ran(suite(root)), ["lib/a.test.ts"], "n.ts is in the closure now");
	});
	it("Jest's <rootDir> paths and __mocks__ are keyed", () => {
		const jest = jsRepo("jest", "test/a.test.ts", {
			"test/a.test.ts": "export const t = 1;\n",
			"jest.config.json": '{"setupFiles":["<rootDir>/test/setup.js"]}\n',
			"test/setup.js": "globalThis.x = 1;\n",
		});
		assert.deepEqual(ran(suite(jest)), ["test/a.test.ts"]);
		write(jest, { "test/setup.js": "globalThis.x = 2;\n" });
		assert.deepEqual(ran(suite(jest)), ["test/a.test.ts"], "after editing a <rootDir> setup file");
		write(jest, { "__mocks__/fs.js": "export default {};\n" });
		assert.deepEqual(ran(suite(jest)), ["test/a.test.ts"], "after adding a manual mock");
		assert.deepEqual(ran(suite(jest)), []);
	});
	it("a green from one tool does not skip the same file under another", () => {
		const root = repo({
			"package.json": '{"devDependencies":{"jest":"1","vitest":"1"}}',
			"tsconfig.json": TSCONFIG,
			"node_modules/.bin/jest": fakeJsTool("jest"),
			"node_modules/.bin/vitest": fakeJsTool("vitest"),
			"test/a.test.ts": "export const t = 1;\n",
		});
		assert.deepEqual(ran(suite(root, { runners: ["jest"] })), ["test/a.test.ts"]);
		assert.deepEqual(ran(suite(root, { runners: ["vitest"] })), ["test/a.test.ts"]);
		assert.deepEqual(ran(suite(root, { runners: ["jest"] })), []);
	});
	it("a node:test file outside src/ and test/ gets a fresh closure too", () => {
		const root = repo({
			"package.json": '{"type":"module"}',
			"tsconfig.json": TSCONFIG,
			"lib/a.test.ts":
				'import { test } from "node:test";\nimport { m } from "./m.ts";\ntest("a", () => {});\nexport const t = m;\n',
			"lib/m.ts": "export const m = 1;\n",
			"lib/n.ts": "export const n = 1;\n",
		});
		commit(root);
		assert.deepEqual(ran(suite(root, { globs: ["lib/a.test.ts"] })), ["lib/a.test.ts"]);
		write(root, { "lib/m.ts": 'import { n } from "./n.ts";\nexport const m = n;\n' });
		assert.deepEqual(ran(suite(root, { globs: ["lib/a.test.ts"] })), ["lib/a.test.ts"]);
		write(root, { "lib/n.ts": "export const n = 2;\n" });
		assert.deepEqual(ran(suite(root, { globs: ["lib/a.test.ts"] })), ["lib/a.test.ts"]);
	});
	it(
		"cargo gives no key when a path dependency or the workspace root is outside --root",
		{ skip: !has("cargo") },
		() => {
			const pkg = (name: string, deps = "") =>
				`[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n[dependencies]\n${deps}`;
			const top = repo({
				"outside/core/Cargo.toml": `${pkg("core")}[workspace]\n`,
				"outside/core/src/lib.rs": "pub fn f() -> i32 { 1 }\n",
				"ws/Cargo.toml": '[workspace]\nmembers=["app"]\nresolver="2"\n',
				"ws/app/Cargo.toml": pkg("app", 'core = { path = "../../outside/core" }\n'),
				"ws/app/src/lib.rs": "#[test]\nfn a(){ assert_eq!(core::f(), 1) }\n",
				"big/Cargo.toml": '[workspace]\nmembers=["m"]\nresolver="2"\n',
				"big/m/Cargo.toml": pkg("m"),
				"big/m/src/lib.rs": "#[test]\nfn m(){}\n",
			});
			for (const root of [join(top, "ws"), join(top, "big/m")]) {
				assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
				const first = suite(root);
				assert.equal(first.status, 0, first.stderr);
				assert.equal(first.result.not_cacheable, 1, root);
				assert.equal(ran(suite(root)).length, 1);
			}
		},
	);
	it("cache: false with a ledger is refused on the shared path too", () => {
		const root = repo({ "test/a.test.ts": 'import { test } from "node:test";\ntest("a", () => {});\n' });
		const p = toolRun("shared", { root, cache: false, ledger: "l" }, { env: ENV });
		assert.equal(p.status, 2, p.stderr);
		assert.match(p.stderr, /contradict/);
	});
});

describe("pytest traces that must see more than what was read", () => {
	const tracingRepo = (files: Record<string, string>) => {
		const root = repo({ "pytest.ini": "", ...files });
		write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n` });
		return root;
	};
	it("an optional file or an optional import that appears later reruns the test", { skip: !realPython }, () => {
		const root = tracingRepo({
			"pkg/__init__.py": "",
			"pkg/slow.py": "def f():\n    return 1\n",
			"tests/test_opt.py": 'import os\ndef test_o():\n    assert not os.path.exists("tests/override.json")\n',
			"tests/test_imp.py":
				"try:\n    from pkg.fast import f\nexcept ImportError:\n    from pkg.slow import f\ndef test_i():\n    assert f() == 1\n",
		});
		assert.equal(suite(root).status, 0);
		assert.deepEqual(ran(suite(root)), []);
		write(root, { "tests/override.json": "{}\n", "pkg/fast.py": "def f():\n    return 2\n" });
		const after = suite(root);
		assert.deepEqual(ran(after), ["tests/test_imp.py", "tests/test_opt.py"]);
		assert.equal(after.status, 1);
	});
	it(
		"a glob over cases, or a process started by multiprocessing, leaves the file unkeyed",
		{ skip: !realPython },
		() => {
			const root = tracingRepo({
				"tests/cases/a.json": "1\n",
				"tests/test_glob.py":
					'import pathlib, pytest\n@pytest.mark.parametrize("c", sorted(pathlib.Path("tests/cases").glob("*.json")))\ndef test_g(c):\n    assert c.read_text()\n',
				"tests/test_mp.py":
					'import multiprocessing as mp\ndef r(q):\n    q.put(1)\ndef test_m():\n    ctx = mp.get_context("spawn")\n    q = ctx.Queue()\n    p = ctx.Process(target=r, args=(q,))\n    p.start()\n    assert q.get() == 1\n    p.join()\n',
			});
			const first = suite(root);
			assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
			assert.deepEqual([...first.result.not_cacheable_tests].sort(), ["tests/test_glob.py", "tests/test_mp.py"]);
			assert.match(first.stderr, /test_glob.py: cannot be skipped next time: it os\.scandir/);
			assert.match(first.stderr, /test_mp.py: cannot be skipped next time: it _posixsubprocess\.fork_exec/);
		},
	);
	it(
		"a file read through an in-root symlink to outside the root is keyed by its in-root name",
		{ skip: !realPython },
		() => {
			const outside = repo({ "x.txt": "1\n" });
			const root = tracingRepo({
				"tests/test_s.py": 'def test_s():\n    assert open("tests/data/x.txt").read() == "1\\n"\n',
			});
			symlinkSync(outside, join(root, "tests/data"));
			assert.equal(suite(root).status, 0);
			assert.deepEqual(ran(suite(root)), []);
			write(outside, { "x.txt": "2\n" });
			assert.deepEqual(ran(suite(root)), ["tests/test_s.py"]);
		},
	);
	it("a traced file edited while the test ran is not recorded as green", () => {
		// the fake edits pkg/m.py during its run, as an editor saving mid-run would
		const python = `#!/bin/sh\ncase "$*" in *--collect-only*) echo tests/test_a.py::test_g; exit 0 ;; esac\necho edit >> pkg/m.py\nprintf '{"complete":true,"why":null,"files":["tests/test_a.py","pkg/m.py"]}' > "$TESTPOOL_TRACE_FILE"\necho '1 passed in 0.01s'\n`;
		const root = repo({ "pytest.ini": "", ".venv/bin/python": python, "tests/test_a.py": "", "pkg/m.py": "" });
		const first = suite(root);
		assert.match(
			first.stderr,
			/tests\/test_a.py: not recorded as green for later runs: pkg\/m.py changed while it ran/,
		);
		assert.deepEqual(first.result.not_cacheable_tests, ["tests/test_a.py"], "it writes what it reads: every run");
		assert.deepEqual(ran(suite(root)), ["tests/test_a.py"]);
	});
});

// Second review: each was a stale green, or a plugin that changed what a test sees.
describe("what a run reads without importing it", () => {
	const nodeRepo = (files: Record<string, string>) =>
		repo({ "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, ...files });
	it("node:test: promisify(execFile) and promisify(fs.exists) keep their own promise shape under the tracer", () => {
		const root = nodeRepo({
			"test/promisify.test.ts":
				'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { execFile } from "node:child_process";\nimport { exists } from "node:fs";\nimport { promisify } from "node:util";\ntest("p", async () => {\n\tconst r = await promisify(execFile)(process.execPath, ["-e", "process.stdout.write(String(40 + 2))"]);\n\tassert.deepEqual(r, { stdout: "42", stderr: "" });\n\tassert.equal(await promisify(exists)(import.meta.filename), true);\n});\n',
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(first.result.not_cacheable, undefined);
	});
	it("node:test: a fixture read by computed path is keyed; a listing or a non-node process is not keyable", () => {
		const root = nodeRepo({
			"src/m.ts": "export const m = 1;\n",
			"test/cases/one.json": '{"a":1}\n',
			"test/read.test.ts":
				'import { test } from "node:test";\nimport { readFileSync } from "node:fs";\nimport { m } from "../src/m.ts";\nconst name = ["one", "json"].join(".");\ntest("r", () => { if (JSON.parse(readFileSync(new URL("./cases/" + name, import.meta.url), "utf8")).a !== m) throw new Error("x"); });\n',
			"test/list.test.ts":
				'import { test } from "node:test";\nimport { readdirSync } from "node:fs";\nfor (const f of readdirSync(new URL("./cases/", import.meta.url))) test(f, () => {});\n',
			"test/git.test.ts":
				'import { test } from "node:test";\nimport { execFileSync } from "node:child_process";\ntest("g", () => { execFileSync("git", ["--version"]); });\n',
			"test/bare.test.ts":
				'import { test } from "node:test";\nimport { execFileSync } from "node:child_process";\ntest("b", () => { execFileSync(process.execPath, ["-e", "1"], { env: { PATH: process.env.PATH } }); });\n',
			"test/child.test.ts":
				'import { test } from "node:test";\nimport { execFileSync } from "node:child_process";\ntest("n", () => { if (execFileSync(process.execPath, ["-e", "process.stdout.write(require(\'fs\').readFileSync(\'test/cases/one.json\', \'utf8\'))"], { encoding: "utf8" }).includes("2")) throw new Error("x"); });\n',
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		// a node child given an environment without the tracer reports nothing, so it counts as unseen
		assert.deepEqual([...first.result.not_cacheable_tests].sort(), [
			"test/bare.test.ts",
			"test/git.test.ts",
			"test/list.test.ts",
		]);
		assert.match(first.stderr, /test\/git.test.ts: cannot be skipped next time: it started git/);
		assert.deepEqual(ran(suite(root)), ["test/bare.test.ts", "test/git.test.ts", "test/list.test.ts"]);
		write(root, { "test/cases/one.json": '{"a":2}\n' });
		const after = suite(root);
		assert.deepEqual(ran(after), [
			"test/bare.test.ts",
			"test/child.test.ts",
			"test/git.test.ts",
			"test/list.test.ts",
			"test/read.test.ts",
		]);
		assert.equal(after.status, 1);
	});
	it("an alias or a workspace package the compiler does not resolve leaves no key; one it resolves is followed", () => {
		const root = repo({
			"package.json": '{"workspaces":["packages/*"],"devDependencies":{"jest":"1"}}',
			"tsconfig.json": JSON.stringify({
				compilerOptions: {
					module: "NodeNext",
					moduleResolution: "NodeNext",
					noEmit: true,
					paths: { "@/*": ["./src/*"] },
				},
				include: ["src", "packages/*/src"],
			}),
			"node_modules/.bin/jest": fakeJsTool("jest", "tests/price.test.ts"),
			"tests/price.test.ts": 'import { p } from "@/lib/price";\nexport const t = p;\n',
			"src/lib/price.ts": "export const p = 1;\n",
		});
		assert.equal(suite(root).result.not_cacheable, 1, "an alias from a file outside the program");
		const ws = repo({
			"package.json": '{"workspaces":["packages/*"],"devDependencies":{"jest":"1"}}',
			"tsconfig.json": JSON.stringify({
				compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", noEmit: true },
				include: ["packages/*/src"],
			}),
			"node_modules/.bin/jest": fakeJsTool("jest", "packages/lib/src/x.test.ts"),
			"packages/lib/package.json": '{"name":"@org/lib","main":"src/index.ts","types":"src/index.ts"}',
			"packages/lib/src/index.ts": "export const l = 1;\n",
			"packages/util/package.json": '{"name":"@org/util","main":"index.js"}',
			"packages/util/index.js": "module.exports = 1;\n",
			"packages/lib/src/x.test.ts": 'import { l } from "@org/lib";\nexport const t = l;\n',
			"packages/app/test/b.test.js": 'const u = require("@org/util");\n',
		});
		mkdirSync(join(ws, "node_modules/@org"), { recursive: true });
		symlinkSync("../../packages/lib", join(ws, "node_modules/@org/lib"));
		symlinkSync("../../packages/util", join(ws, "node_modules/@org/util"));
		assert.deepEqual(ran(suite(ws)), ["packages/lib/src/x.test.ts"]);
		assert.deepEqual(ran(suite(ws)), []);
		write(ws, { "packages/lib/src/index.ts": "export const l = 2;\n" });
		assert.deepEqual(ran(suite(ws)), ["packages/lib/src/x.test.ts"], "through node_modules/@org/lib");
		write(ws, { "node_modules/.bin/jest": fakeJsTool("jest", "packages/app/test/b.test.js") });
		assert.equal(suite(ws).result.not_cacheable, 1, "a require of a workspace package from outside the program");
	});
	it("Jest's package.json paths and every package's own config are keyed", () => {
		const root = repo({
			"package.json": '{"devDependencies":{"jest":"1"},"jest":{"setupFiles":["./jest.setup.js"]}}',
			"tsconfig.json": TSCONFIG,
			"node_modules/.bin/jest": fakeJsTool("jest", "test/a.test.ts"),
			"test/a.test.ts": "export const t = 1;\n",
			"jest.setup.js": "globalThis.x = 1;\n",
			"vitest.workspace.ts": 'export default ["packages/*"];\n',
			"packages/a/vitest.config.ts":
				'export default { test: { environment: "node", setupFiles: ["./test/setup.ts"] } };\n',
			"packages/a/test/setup.ts": "export {};\n",
		});
		assert.deepEqual(ran(suite(root)), ["test/a.test.ts"]);
		for (const [file, body] of [
			["jest.setup.js", "globalThis.x = 2;\n"],
			["packages/a/vitest.config.ts", 'export default { test: { environment: "jsdom" } };\n'],
		]) {
			write(root, { [file as string]: body as string });
			assert.deepEqual(ran(suite(root)), ["test/a.test.ts"], `after editing ${file}`);
		}
	});
	it("go: a package whose test starts a process is never left to go's cache", { skip: !has("go") }, () => {
		const root = repo({
			"go.mod": "module f\n\ngo 1.22\n",
			"cmd/tool/main.go": 'package main\nimport "fmt"\nfunc main(){ fmt.Print("1") }\n',
			"e2e/cli_test.go":
				'package e2e\nimport ("os/exec";"testing")\nfunc TestCLI(t *testing.T){ out, err := exec.Command("go", "run", "../cmd/tool").Output(); if err != nil || string(out) != "1" { t.Fatal(string(out), err) } }\n',
			"plain/p_test.go": 'package plain\nimport "testing"\nfunc TestP(t *testing.T){}\n',
		});
		const first = suite(root);
		assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
		assert.deepEqual(first.result.not_cacheable_tests, ["./e2e"]);
		assert.deepEqual(ran(suite(root)), ["./e2e"]);
		write(root, { "cmd/tool/main.go": 'package main\nimport "fmt"\nfunc main(){ fmt.Print("2") }\n' });
		const after = suite(root);
		assert.equal(after.status, 1);
		assert.equal(
			suite(root, { full: true }).result.not_cacheable,
			undefined,
			"--full does not report go as unkeyable",
		);
	});
	it(
		"cargo: a build script, a path leaving the crate, or a submodule leaves no key; ignored fixtures count",
		{
			skip: !has("cargo"),
		},
		() => {
			const pkg = (name: string, deps = "") =>
				`[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n[dependencies]\n${deps}`;
			const root = repo({
				"Cargo.toml": '[workspace]\nmembers=["built","computed","escapes","fixtures","sub"]\nresolver="2"\n',
				"built/Cargo.toml": pkg("built"),
				"built/build.rs": "fn main(){}\n",
				"built/src/lib.rs": "#[test]\nfn b(){}\n",
				"computed/Cargo.toml": pkg("computed"),
				"computed/src/lib.rs":
					'#[test]\nfn c(){ let _ = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/data.txt")); }\n',
				"computed/data.txt": "x\n",
				"escapes/Cargo.toml": pkg("escapes"),
				"escapes/src/lib.rs": '#[test]\nfn e(){ let _ = include_str!("../../shared.txt"); }\n',
				"shared.txt": "x\n",
				"fixtures/Cargo.toml": pkg("fixtures"),
				"fixtures/src/lib.rs":
					'#[test]\nfn f(){ assert_eq!(std::fs::read_to_string("gen/data.txt").unwrap(), "1\\n"); }\n',
				"fixtures/gen/data.txt": "1\n",
				".gitignore": "fixtures/gen/\n",
				"sub/Cargo.toml": pkg("sub", 'dep = { path = "vendor/dep" }\n'),
				"sub/src/lib.rs": "#[test]\nfn s(){ assert_eq!(dep::f(), 1) }\n",
			});
			const dep = repo({ "Cargo.toml": pkg("dep"), "src/lib.rs": "pub fn f() -> i32 { 1 }\n" });
			commit(dep);
			commit(root);
			const add = spawnSync(
				"git",
				["-c", "protocol.file.allow=always", "submodule", "add", "-q", dep, "sub/vendor/dep"],
				{ cwd: root, encoding: "utf8" },
			);
			assert.equal(add.status, 0, add.stderr);
			const first = suite(root);
			assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
			// dep sits in the workspace's directory, so cargo makes it a member too, and it is in the submodule
			assert.deepEqual([...first.result.not_cacheable_tests].sort(), ["built", "computed", "dep", "escapes", "sub"]);
			assert.deepEqual(ran(suite(root)), ["built", "computed", "dep", "escapes", "sub"]);
			write(root, { "fixtures/gen/data.txt": "2\n" });
			const after = suite(root);
			assert.ok(ran(after).includes("fixtures"), "an ignored fixture is keyed");
			assert.equal(after.status, 1);
		},
	);
});

describe("pytest, a second time for real", () => {
	const tracingRepo = (files: Record<string, string>) => {
		const root = repo({ "pytest.ini": "", ...files });
		write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n` });
		return root;
	};
	it(
		"a module mock.patch.dict removed, a path that became a directory, a new namespace package",
		{
			skip: !realPython,
		},
		() => {
			const root = tracingRepo({
				"app/__init__.py": "",
				"app/report.py": "import heavy_dep\ndef total(xs):\n    return sum(xs)\n",
				"tests/test_mock.py":
					'from unittest import mock\nimport sys\ndef test_r():\n    with mock.patch.dict(sys.modules, {"heavy_dep": mock.MagicMock()}):\n        from app import report\n        assert report.total([1, 2]) == 3\n',
				"tests/test_dir.py": 'from pathlib import Path\ndef test_d():\n    assert not Path("overrides").is_dir()\n',
				"tests/test_ns.py":
					"try:\n    import contrib\nexcept ImportError:\n    contrib = None\ndef test_n():\n    assert contrib is None\n",
			});
			assert.equal(suite(root).status, 0);
			write(root, {
				"tests/test_mock.py": `${readFileSync(join(root, "tests/test_mock.py"), "utf8")}# rerun with a .pyc\n`,
			});
			assert.deepEqual(ran(suite(root)), ["tests/test_mock.py"]);
			assert.deepEqual(ran(suite(root)), []);
			write(root, { "app/report.py": "import heavy_dep\ndef total(xs):\n    return sum(xs) + 1\n" });
			assert.deepEqual(ran(suite(root)), ["tests/test_mock.py"]);
			mkdirSync(join(root, "overrides"));
			mkdirSync(join(root, "contrib"));
			write(root, { "contrib/extra.py": "" });
			const after = suite(root);
			assert.deepEqual(ran(after), ["tests/test_dir.py", "tests/test_mock.py", "tests/test_ns.py"]);
		},
	);
	it("the plugin leaves os.stat as it was", { skip: !realPython }, () => {
		const root = tracingRepo({
			"tests/test_p.py":
				"import os, pickle\ndef test_p():\n    pickle.dumps(os.stat)\n    assert os.stat in os.supports_follow_symlinks and os.stat in os.supports_fd\n",
		});
		const r = suite(root);
		assert.equal(r.status, 0, JSON.stringify(r.result.steps));
	});
});

describe("the git key table", () => {
	it("reads from disk a same-size edit made within a second of the index, with an mtime kept from before", async () => {
		for (let attempt = 0; attempt < 5; attempt++) {
			const root = repo({ "n.ts": "export const n = 1;\n" });
			commit(root);
			const before = await stepKey(root, ["n.ts"], { table: await keyTable(root) });
			// same size, and the old times kept, as cp -p or rsync -t would
			const { atime, mtime } = statSync(join(root, "n.ts"));
			writeFileSync(join(root, "n.ts"), "export const n = 2;\n");
			utimesSync(join(root, "n.ts"), atime, mtime);
			// later than the edit by more than the key table's own "touched since I was built" check would see
			await new Promise((done) => setTimeout(done, 50));
			const after = await stepKey(root, ["n.ts"], { table: await keyTable(root) });
			assert.notEqual(after, before, `attempt ${attempt}`);
		}
	});
});

// Third review: each was a stale green, reproduced.
describe("what the third review found", () => {
	const nodeRepo = (files: Record<string, string>) =>
		repo({ "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, ...files });
	const head = 'import { test } from "node:test";\n';
	it("node:test: a worker thread, or a listing or process an installed package starts later, is not keyable", () => {
		const root = nodeRepo({
			"test/cases/ok1.txt": "",
			"test/state.txt": "good\n",
			"node_modules/lister/package.json": '{"name":"lister","main":"index.js"}',
			"node_modules/lister/index.js":
				'const fs = require("fs");\nexports.list = (dir) => new Promise((ok) => setImmediate(() => fs.readdir(dir, (e, names) => ok(names))));\n',
			"node_modules/runner/package.json": '{"name":"runner","main":"index.js"}',
			"node_modules/runner/index.js":
				'const cp = require("child_process");\nexports.cat = (f) => new Promise((ok) => setImmediate(() => ok(cp.execFileSync("/bin/cat", [f], { encoding: "utf8" }))));\n',
			"test/worker.test.ts": `${head}import { Worker } from "node:worker_threads";\ntest("w", async () => { await new Promise((ok, no) => new Worker("require('fs').readFileSync('test/state.txt')", { eval: true }).on("exit", ok).on("error", no)); });\n`,
			"test/later_list.test.ts": `${head}import { createRequire } from "node:module";\nconst { list } = createRequire(import.meta.url)("lister");\ntest("l", async () => { for (const n of await list("test/cases")) if (!n.startsWith("ok")) throw new Error(n); });\n`,
			"test/later_spawn.test.ts": `${head}import { createRequire } from "node:module";\nconst { cat } = createRequire(import.meta.url)("runner");\ntest("s", async () => { if ((await cat("test/state.txt")) !== "good\\n") throw new Error("bad"); });\n`,
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.deepEqual([...first.result.not_cacheable_tests].sort(), [
			"test/later_list.test.ts",
			"test/later_spawn.test.ts",
			"test/worker.test.ts",
		]);
		assert.match(first.stderr, /worker.test.ts: cannot be skipped next time: it started a worker thread/);
		assert.equal(suite(root).result.skipped, 0);
	});
	it("a listing whose stack shows only the test runner is the runner's, and does not count", () => {
		const root = nodeRepo({
			"test/cases/ok1.txt": "",
			"node_modules/vitest/package.json": '{"name":"vitest","main":"index.js"}',
			"node_modules/vitest/index.js":
				'const fs = require("fs");\nexports.crawl = (dir) => new Promise((ok) => setImmediate(() => fs.readdir(dir, () => ok())));\n',
			"test/crawl.test.ts": `${head}import { createRequire } from "node:module";\nconst { crawl } = createRequire(import.meta.url)("vitest");\ntest("c", async () => { await crawl(["test", "cases"].join("/")); });\n`,
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(first.result.not_cacheable, undefined, first.stderr);
		assert.equal(suite(root).result.skipped, 1);
	});
	it("node:test: openAsBlob, realpath and process.loadEnvFile are traced", () => {
		const root = nodeRepo({
			"test/blob.txt": "1",
			"test/cfg.env": "MODE=good\n",
			// paths are computed, so that no string literal in the test names the file and only the trace can key it
			"test/blob.test.ts": `${head}import { openAsBlob } from "node:fs";\nconst f = ["test/bl", "ob.txt"].join("");\ntest("b", async () => { if ((await (await openAsBlob(f)).text()) !== "1") throw new Error("x"); });\n`,
			"test/real.test.ts": `${head}import { realpathSync } from "node:fs";\nconst f = ["test/over", "ride.txt"].join("");\ntest("r", () => { let found = true; try { realpathSync(f); } catch { found = false; } if (found) throw new Error("x"); });\n`,
			"test/env.test.ts": `${head}const f = ["test/cf", "g.env"].join("");\ntest("e", () => { process.loadEnvFile(f); if (process.env.MODE !== "good") throw new Error("x"); });\n`,
		});
		assert.equal(suite(root).status, 0);
		assert.equal(suite(root).result.skipped, 3);
		write(root, { "test/blob.txt": "2", "test/override.txt": "", "test/cfg.env": "MODE=bad\n" });
		const after = suite(root);
		assert.deepEqual(ran(after), ["test/blob.test.ts", "test/env.test.ts", "test/real.test.ts"]);
		assert.equal(after.status, 1);
	});
	it("pytest: a configuration file below the root, and a sqlite database, are keyed", { skip: !realPython }, () => {
		const db = join(sandbox, "seed.db");
		rmSync(db, { force: true });
		assert.equal(
			spawnSync(realPython as string, [
				"-c",
				`import sqlite3; c = sqlite3.connect(${JSON.stringify(db)}); c.execute("create table t(v)"); c.execute("insert into t values (1)"); c.commit()`,
			]).status,
			0,
		);
		const root = repo({
			"pytest.ini": "",
			"backend/pytest.ini": "[pytest]\n",
			"backend/tests/test_w.py": "import warnings\ndef test_w():\n    warnings.warn('old', DeprecationWarning)\n",
			"tests/test_db.py":
				"import sqlite3\ndef test_db():\n    assert sqlite3.connect('tests/data.db').execute('select v from t').fetchone() == (1,)\n",
		});
		write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n`, "tests/data.db": "" });
		writeFileSync(join(root, "tests/data.db"), readFileSync(db));
		utimesSync(join(root, "tests/data.db"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
		const first = suite(root, { runners: ["pytest"] });
		assert.equal(first.status, 0, first.stderr);
		assert.equal(suite(root, { runners: ["pytest"] }).result.skipped, 2);
		write(root, { "backend/pytest.ini": "[pytest]\nfilterwarnings = error\n" });
		const edited = Buffer.from(readFileSync(join(root, "tests/data.db")));
		edited.writeUInt8(edited.readUInt8(edited.length - 1) ^ 1, edited.length - 1); // a changed page: the test may now read anything
		writeFileSync(join(root, "tests/data.db"), edited);
		utimesSync(join(root, "tests/data.db"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
		assert.deepEqual(ran(suite(root, { runners: ["pytest"] })), ["backend/tests/test_w.py", "tests/test_db.py"]);
	});
	it(
		"go: a test that starts a process through os.StartProcess is never left to go's cache",
		{ skip: !has("go") },
		() => {
			const root = repo({
				"go.mod": "module f\n\ngo 1.22\n",
				"a/testdata/check.sh": "exit 0\n",
				"a/a_test.go":
					'package a\nimport ("os";"testing")\nfunc TestA(t *testing.T){ p, err := os.StartProcess("/bin/sh", []string{"sh", "testdata/check.sh"}, &os.ProcAttr{}); if err != nil { t.Fatal(err) }; s, _ := p.Wait(); if !s.Success() { t.Fatal("check.sh failed") } }\n',
			});
			const first = suite(root);
			assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
			assert.deepEqual(first.result.not_cacheable_tests, ["./a"]);
			write(root, { "a/testdata/check.sh": "exit 1\n" });
			assert.equal(suite(root).status, 1);
		},
	);
	it(
		"cargo: a .. segment anywhere, a step up from the crate, or a target outside it leaves no key",
		{ skip: !has("cargo") },
		() => {
			const pkg = (name: string, extra = "") =>
				`[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n${extra}`;
			const root = repo({
				"Cargo.toml": '[workspace]\nmembers=["dotted","parent","target","plain"]\nresolver="2"\n',
				"shared/x.txt": "x\n",
				"dotted/Cargo.toml": pkg("dotted"),
				"dotted/src/lib.rs": '#[test]\nfn d(){ let _ = include_str!("./../../shared/x.txt"); }\n',
				"parent/Cargo.toml": pkg("parent"),
				"parent/src/lib.rs":
					'#[test]\nfn p(){ let _ = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("shared/x.txt")).unwrap(); }\n',
				"target/Cargo.toml": pkg("target", '[lib]\npath = "../shared/lib.rs"\n'),
				"shared/lib.rs": "#[test]\nfn t(){}\n",
				"plain/Cargo.toml": pkg("plain"),
				"plain/src/lib.rs": '#[test]\nfn q(){ let _ = "loading..."; }\n',
			});
			commit(root);
			const first = suite(root);
			assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
			assert.deepEqual([...first.result.not_cacheable_tests].sort(), ["dotted", "parent", "target"]);
		},
	);
});

// Fourth review: each was a stale green, reproduced, or a runner that could never skip.
describe("what the fourth review found", () => {
	const nodeRepo = (files: Record<string, string>) =>
		repo({ "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, ...files });
	const head = 'import { test } from "node:test";\n';
	it("node:test: a node child after the test dropped NODE_OPTIONS is unseen, so not keyable", () => {
		const root = nodeRepo({
			"test/cli.test.ts": `${head}import { execFileSync } from "node:child_process";\ntest("c", () => { delete process.env.NODE_OPTIONS; execFileSync(process.execPath, ["-e", "1"]); });\n`,
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.deepEqual(first.result.not_cacheable_tests, ["test/cli.test.ts"]);
	});
	it("node:test: an optional module that was not found, by import or require, reruns the test once added", () => {
		const root = nodeRepo({
			"test/opt.test.ts": `${head}const name = ["local", "config", "mjs"].join(".");\ntest("o", async () => { let level = 1; try { level = (await import(new URL("../" + name, import.meta.url).href)).level; } catch {} if (level !== 1) throw new Error("x"); });\n`,
			"test/optcjs.test.ts": `${head}import { createRequire } from "node:module";\nconst name = ["local", "config"].join(".");\ntest("r", () => { let level = 1; try { level = createRequire(import.meta.url)("../" + name).level; } catch {} if (level !== 1) throw new Error("x"); });\n`,
		});
		assert.equal(suite(root).status, 0);
		assert.equal(suite(root).result.skipped, 2);
		write(root, { "local.config.mjs": "export const level = 9;\n", "local.config.cjs": "exports.level = 9;\n" });
		const after = suite(root);
		assert.deepEqual(ran(after), ["test/opt.test.ts", "test/optcjs.test.ts"]);
		assert.equal(after.status, 1);
	});
	it("a runner's listing deep in its own stack is still the runner's", () => {
		const root = nodeRepo({
			"test/cases/ok1.txt": "",
			"node_modules/vitest/package.json": '{"name":"vitest","main":"index.js"}',
			// the runner calls a walker 30 frames deep: past the default 10, only the walker's frames would show
			"node_modules/walker/package.json": '{"name":"walker","main":"index.js"}',
			"node_modules/walker/index.js":
				'const fs = require("fs");\nconst deep = (n, dir) => (n ? deep(n - 1, dir) + 0 : fs.readdirSync(dir).length);\nexports.walk = (dir) => deep(30, dir);\n',
			"node_modules/vitest/index.js":
				'const { walk } = require("walker");\nexports.crawl = (dir) => new Promise((ok) => setImmediate(() => ok(walk(dir))));\n',
			"test/crawl.test.ts": `${head}import { createRequire } from "node:module";\nconst { crawl } = createRequire(import.meta.url)("vitest");\ntest("c", async () => { await crawl(["test", "cases"].join("/")); });\n`,
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(first.result.not_cacheable, undefined, first.stderr);
	});
	it(
		"pytest: an os.access check is traced, and os.access stays in the os.supports_* sets",
		{ skip: !realPython },
		() => {
			const root = repo({
				"pytest.ini": "",
				"tests/test_access.py":
					"import os\ndef test_a():\n    assert os.access in os.supports_effective_ids or os.access in os.supports_fd or os.access in os.supports_follow_symlinks\n    assert not os.access(os.path.join('tests', 'over' + 'ride.cfg'), os.F_OK)\n",
			});
			write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n` });
			assert.equal(suite(root, { runners: ["pytest"] }).status, 0);
			assert.equal(suite(root, { runners: ["pytest"] }).result.skipped, 1);
			write(root, { "tests/override.cfg": "" });
			assert.deepEqual(ran(suite(root, { runners: ["pytest"] })), ["tests/test_access.py"]);
		},
	);
	it("cargo: an [env] table in the cargo configuration leaves no key", { skip: !has("cargo") }, () => {
		const root = repo({
			"Cargo.toml": '[package]\nname="a"\nversion="0.1.0"\nedition="2021"\n',
			".cargo/config.toml": '[env]\nWORKSPACE_DIR = { value = "", relative = true }\n',
			"src/lib.rs": "#[test]\nfn a(){}\n",
		});
		commit(root);
		const first = suite(root);
		assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
		assert.deepEqual(first.result.not_cacheable_tests, ["a"]);
	});
});

// Fifth review: each was a stale green, reproduced.
describe("what the fifth review found", () => {
	const nodeRepo = (files: Record<string, string>) =>
		repo({ "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, ...files });
	const head = 'import { test } from "node:test";\n';
	it("node:test: node:sqlite, module.register and a link into the root are not keyable", () => {
		const root = nodeRepo({
			"loader/hooks.mjs": "export async function resolve(s, c, next) { return next(s, c); }\n",
			"fix/a.txt": "a\n",
			"test/sqlite.test.ts": `${head}test("s", () => { process.getBuiltinModule("node:sqlite"); });\n`,
			"test/sqlite_import.test.ts": `${head}import "node:sqlite";\ntest("i", () => {});\n`,
			"test/loader.test.ts": `${head}import { register } from "node:module";\ntest("l", () => { register(["..", "loader", "hooks.mjs"].join("/"), import.meta.url); });\n`,
			"test/link.test.ts": `${head}import { symlinkSync, mkdtempSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join, resolve } from "node:path";\ntest("k", () => { symlinkSync(resolve("fix"), join(mkdtempSync(join(tmpdir(), "tp-")), "fx")); });\n`,
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.deepEqual([...first.result.not_cacheable_tests].sort(), [
			"test/link.test.ts",
			"test/loader.test.ts",
			"test/sqlite.test.ts",
			"test/sqlite_import.test.ts",
		]);
	});
	it("node:test: the package.json that decides how an imported file loads is keyed", () => {
		const root = nodeRepo({
			"lib/package.json": '{"type":"module"}',
			"lib/y.ts": "export const f = 1;\n",
			"test/pkgtype.test.ts": `${head}import { f } from "../lib/y.ts";\ntest("p", () => { if (f !== 1) throw new Error("x"); });\n`,
		});
		assert.equal(suite(root).status, 0);
		assert.equal(suite(root).result.skipped, 1);
		write(root, { "lib/package.json": '{"type":"commonjs"}' });
		assert.deepEqual(ran(suite(root)), ["test/pkgtype.test.ts"]);
	});
	it("a keyed step whose files change while it runs is not recorded as green", async () => {
		const root = repo({ "source.ts": "broken" });
		const directory = join(root, "ledger");
		// the step fixes its own key file mid-run, as an editor would while a long suite runs, then passes
		const steps = [
			{
				label: "s",
				argv: ["sh", "-c", "printf fixed > source.ts"],
				requiredFile: null,
				keyFiles: ["source.ts"],
				kind: "test" as const,
			},
		];
		const lines: string[] = [];
		const run = () =>
			runLocalSuite(root, steps, { ledger: createSuiteLedger({ root, directory }), say: (l) => lines.push(l) });
		assert.equal((await run()).skipped, 0);
		assert.ok(
			lines.some((l) => /s: not recorded as green for later runs: source.ts changed while it ran/.test(l)),
			lines.join("\n"),
		);
		write(root, { "source.ts": "broken" });
		assert.equal((await run()).skipped, 0, "the broken content was never green");
	});
	it(
		"cargo: a symlink within the repository is followed; one leading out of it leaves no key",
		{ skip: !has("cargo") },
		() => {
			const root = repo({
				"Cargo.toml": '[package]\nname="a"\nversion="0.1.0"\nedition="2021"\n',
				"shared/x.txt": "x\n",
				"src/lib.rs": '#[test]\nfn a(){ assert_eq!(include_str!("fx/x.txt"), "x\\n"); }\n',
			});
			symlinkSync("../shared", join(root, "src/fx"));
			commit(root);
			assert.equal(suite(root).status, 0);
			assert.equal(suite(root).result.skipped, 1);
			// whether cargo then recompiles the include_str! is cargo's own call (by mtime, in a target directory these
			// tests share); testpool's part is that the member runs
			write(root, { "shared/x.txt": "y\n" });
			assert.deepEqual(ran(suite(root)), ["a"], "the edit through the link changed the key");
			const out = repo({ "x.txt": "x\n" });
			symlinkSync(out, join(root, "outside"));
			write(root, { "shared/x.txt": "x\n" });
			assert.deepEqual(suite(root).result.not_cacheable_tests, ["a"]);
		},
	);
	it("go: a cgo package is never left to go's cache", { skip: !has("go") || !has("cc") }, () => {
		const root = repo({
			"go.mod": "module g\n\ngo 1.22\n",
			"c/c.go": 'package c\n// int one(void) { return 1; }\nimport "C"\nfunc One() int { return int(C.one()) }\n',
			"c/c_test.go": 'package c\nimport "testing"\nfunc TestOne(t *testing.T){ if One() != 1 { t.Fatal("x") } }\n',
		});
		const first = suite(root);
		assert.equal(first.status, 0, JSON.stringify(first.result.steps ?? first.result.error));
		assert.deepEqual(first.result.not_cacheable_tests, ["./c"]);
	});
	it("pytest: a conftest.py or configuration above the root leaves no key", { skip: !realPython }, () => {
		const outer = repo({ "conftest.py": "", "proj/tests/test_a.py": "def test_a():\n    pass\n" });
		const root = join(outer, "proj");
		write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n`, "requirements.txt": "pytest\n" });
		const first = suite(root, { runners: ["pytest"] });
		assert.equal(first.status, 0, first.stderr);
		assert.deepEqual(first.result.not_cacheable_tests, ["tests/test_a.py"]);
		write(root, { "pytest.ini": "" });
		assert.equal(
			suite(root, { runners: ["pytest"] }).result.not_cacheable,
			undefined,
			"its own pytest.ini ends the search",
		);
	});
});

// Sixth review: each was a stale green, reproduced.
describe("what the sixth review found", () => {
	const nodeRepo = (files: Record<string, string>) =>
		repo({ "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, ...files });
	const head = 'import { test } from "node:test";\n';
	it("node:test: copying a directory under the root to read the copies is not keyable", () => {
		const root = nodeRepo({
			"fix/cases/a.txt": "hello\n",
			"test/cp.test.ts": `${head}import { cpSync, mkdtempSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\ntest("c", () => { cpSync(["fi", "x"].join(""), join(mkdtempSync(join(tmpdir(), "tp-")), "f"), { recursive: true }); });\n`,
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.deepEqual(first.result.not_cacheable_tests, ["test/cp.test.ts"]);
		assert.match(first.stderr, /it copied the directory fix/);
	});
	it("node:test: a file read through a node_modules symlink to a workspace package is keyed under its own name", () => {
		const root = nodeRepo({
			"packages/ws/package.json": '{"name":"ws"}',
			"packages/ws/data.txt": "one\n",
			"test/nm.test.ts": `${head}import { readFileSync } from "node:fs";\nimport { join } from "node:path";\ntest("n", () => { if (readFileSync(join(process.cwd(), "node_" + "modules", "w" + "s", "da" + "ta.txt"), "utf8") !== "one\\n") throw new Error("x"); });\n`,
		});
		mkdirSync(join(root, "node_modules"), { recursive: true });
		symlinkSync("../packages/ws", join(root, "node_modules/ws"));
		assert.equal(suite(root).status, 0);
		assert.equal(suite(root).result.skipped, 1);
		write(root, { "packages/ws/data.txt": "two\n" });
		const after = suite(root);
		assert.deepEqual(ran(after), ["test/nm.test.ts"]);
		assert.equal(after.status, 1);
	});
	it(
		"cargo: a member reading a file in no package from the workspace root reruns when it changes",
		{ skip: !has("cargo") },
		() => {
			const root = repo({
				"Cargo.toml": '[workspace]\nmembers=["crates/a"]\nresolver="2"\n',
				"crates/a/Cargo.toml": '[package]\nname="a"\nversion="0.1.0"\nedition="2021"\n',
				"crates/a/src/lib.rs":
					'#[test]\nfn t(){ let mut d = std::env::current_dir().unwrap(); while !d.join("Cargo.lock").exists() { d.pop(); } assert_eq!(std::fs::read_to_string(d.join("shared").join("x.txt")).unwrap(), "one\\n"); }\n',
				"shared/x.txt": "one\n",
			});
			commit(root);
			assert.equal(suite(root).status, 0);
			assert.equal(suite(root).result.skipped, 1);
			write(root, { "shared/x.txt": "two\n" });
			const after = suite(root);
			assert.deepEqual(ran(after), ["a"]);
			assert.equal(after.status, 1);
		},
	);
});

// Seventh review: each was a stale green, reproduced.
describe("what the seventh review found", () => {
	const nodeRepo = (files: Record<string, string>) =>
		repo({ "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, ...files });
	const head = 'import { test } from "node:test";\n';
	it("cargo: a dotted or inline env key in the cargo configuration leaves no key", { skip: !has("cargo") }, () => {
		for (const config of ['env.FIX = { value = "x", relative = true }\n', 'env = { FIX = "x" }\n']) {
			const root = repo({
				"Cargo.toml": '[package]\nname="a"\nversion="0.1.0"\nedition="2021"\n',
				".cargo/config.toml": config,
				"src/lib.rs": "#[test]\nfn a(){}\n",
			});
			commit(root);
			assert.deepEqual(suite(root).result.not_cacheable_tests, ["a"], config);
		}
	});
	it("the executable bit is keyed", () => {
		const root = nodeRepo({
			"bin/tool": "#!/bin/sh\n",
			"test/x.test.ts": `${head}import { accessSync, constants } from "node:fs";\ntest("x", () => { accessSync(["bin", "to" + "ol"].join("/"), constants.X_OK); });\n`,
		});
		assert.equal(suite(root).status, 0);
		assert.equal(suite(root).result.skipped, 1);
		chmodSync(join(root, "bin/tool"), 0o644);
		assert.equal(suite(root).status, 1);
	});
	it("node:test: a committed fixture under a node_modules path is keyed", () => {
		const root = nodeRepo({
			"test/fixtures/proj/node_modules/dep/package.json": '{"name":"dep","main":"index.js"}',
			"test/fixtures/proj/node_modules/dep/index.js": "module.exports = 1;\n",
			"test/res.test.ts": `${head}import { createRequire } from "node:module";\ntest("r", () => { if (createRequire(new URL("./fixtures/proj/x.js", import.meta.url))("de" + "p") !== 1) throw new Error("x"); });\n`,
		});
		commit(root);
		assert.equal(suite(root).status, 0);
		assert.equal(suite(root).result.skipped, 1);
		write(root, { "test/fixtures/proj/node_modules/dep/index.js": "module.exports = 2;\n" });
		assert.equal(suite(root).status, 1);
	});
	it("node:test: an #imports specifier, or a Uint8Array path, is seen", () => {
		const root = nodeRepo({
			"package.json": '{"type":"module","imports":{"#opt/*":"./fx/*"}}',
			"fx/data.txt": "ok",
			"test/imp.test.ts": `${head}test("i", async () => { try { await import("#opt/" + ["over", "ride.js"].join("")); throw new Error("found"); } catch (e) { if (e.message === "found") throw e; } });\n`,
			"test/u8.test.ts": `${head}import { readFileSync } from "node:fs";\ntest("u", () => { if (readFileSync(new TextEncoder().encode(["fx/da", "ta.txt"].join("")), "utf8") !== "ok") throw new Error("x"); });\n`,
		});
		const first = suite(root);
		assert.equal(first.status, 0, first.stderr);
		assert.deepEqual(first.result.not_cacheable_tests, ["test/imp.test.ts"]);
		write(root, { "fx/data.txt": "bad" });
		assert.deepEqual(ran(suite(root)).sort(), ["test/imp.test.ts", "test/u8.test.ts"]);
	});
	it("a symlink is keyed by where it points, not only by what it holds", () => {
		const root = nodeRepo({
			"fx/target_a": "same",
			"fx/target_b": "same",
			"test/l.test.ts": `${head}import { readlinkSync } from "node:fs";\ntest("l", () => { if (readlinkSync(["fx", "ln" + "k"].join("/")) !== "target_a") throw new Error("x"); });\n`,
		});
		symlinkSync("target_a", join(root, "fx/lnk"));
		assert.equal(suite(root).status, 0);
		assert.equal(suite(root).result.skipped, 1);
		rmSync(join(root, "fx/lnk"));
		symlinkSync("target_b", join(root, "fx/lnk"));
		assert.equal(suite(root).status, 1);
	});
	it("pytest: a sqlite database opened by URI is keyed", { skip: !realPython }, () => {
		const root = repo({
			"pytest.ini": "",
			"tests/test_uri.py":
				"import sqlite3, os\ndef test_u():\n    p = os.path.abspath(os.path.join('fx', 'd' + 'b.sqlite'))\n    assert sqlite3.connect('file:' + p + '?mode=ro', uri=True).execute('select v from t').fetchone() == ('ok',)\n",
		});
		write(root, { ".venv/bin/python": `#!/bin/sh\nexec '${realPython}' "$@"\n` });
		const make = (v: string) =>
			assert.equal(
				spawnSync(
					realPython as string,
					[
						"-c",
						`import sqlite3; c = sqlite3.connect('fx/db.sqlite'); c.execute('create table if not exists t(v)'); c.execute('delete from t'); c.execute("insert into t values ('${v}')"); c.commit()`,
					],
					{ cwd: root },
				).status,
				0,
			);
		mkdirSync(join(root, "fx"));
		make("ok");
		const past = new Date(Date.now() - 60_000);
		utimesSync(join(root, "fx/db.sqlite"), past, past);
		assert.equal(suite(root, { runners: ["pytest"] }).status, 0);
		assert.equal(suite(root, { runners: ["pytest"] }).result.skipped, 1);
		make("bad");
		utimesSync(join(root, "fx/db.sqlite"), past, past);
		assert.equal(suite(root, { runners: ["pytest"] }).status, 1);
	});
	it("an edit during the run that restores the old mtime is still seen", async () => {
		const root = repo({ "source.ts": "broken" });
		const directory = join(root, "ledger");
		// cp -p style: the content changes, the mtime is put back
		const steps = [
			{
				label: "s",
				argv: [
					"sh",
					"-c",
					"touch -r source.ts ref && printf fixed > source.ts && touch -r ref source.ts && rm ref",
				],
				requiredFile: null,
				keyFiles: ["source.ts"],
				kind: "test" as const,
			},
		];
		const run = () => runLocalSuite(root, steps, { ledger: createSuiteLedger({ root, directory }), say: () => {} });
		await run();
		write(root, { "source.ts": "broken" });
		assert.equal((await run()).skipped, 0, "the broken content was never green");
	});
	it("with core.trustctime=false a same-size edit with its mtime kept is hashed from disk", async () => {
		const root = repo({ "fx/d.txt": "ok", "other.txt": "1" });
		commit(root);
		assert.equal(spawnSync("git", ["config", "core.trustctime", "false"], { cwd: root }).status, 0);
		const before = await stepKey(root, ["fx/d.txt"], { table: await keyTable(root, { frozen: true }) });
		const s = statSync(join(root, "fx/d.txt"));
		writeFileSync(join(root, "fx/d.txt"), "no");
		utimesSync(join(root, "fx/d.txt"), s.atime, s.mtime);
		await new Promise((done) => setTimeout(done, 1_100));
		writeFileSync(join(root, "other.txt"), "2");
		assert.equal(spawnSync("git", ["add", "other.txt"], { cwd: root }).status, 0);
		const after = await stepKey(root, ["fx/d.txt"], { table: await keyTable(root, { frozen: true }) });
		assert.notEqual(after, before);
	});
});

// 0.6.2. Any --import sends a program's entry file through node's ES module loader, which refuses an extension it does
// not know; node alone runs such a file as CommonJS (a script started by its "#!" line under a name such as
// powershell.exe). The tracer is an --import, so it hands that one file back to the CommonJS loader, and only where
// node alone would have run it: every other case here is one where node alone refuses the file, or where the tracer
// cannot be sure, and there the refusal stands as it did in 0.6.1.
describe("an entry file whose extension node does not know", () => {
	const TRACER = pathToFileURL(fileURLToPath(new URL("../src/testpool/node_trace/trace.mjs", import.meta.url))).href;
	const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
	// the tracer hands the file back on the node versions it was measured to work on; on any other the refusal stands
	const handsBack = major === 26 || (major === 24 && minor >= 12);
	type Outcome = { status: number | null; stdout: string; code: string | null };
	// ahead and behind are the program's own NODE_OPTIONS, on either side of the tracer's; variables says what a child
	// whose environment the test wrote by hand got of testpool's two trace variables: false for neither, "unwritable
	// file" for a trace file in a directory that does not exist and no root
	type Start = { args: string[]; ahead?: string; behind?: string; variables?: false | "unwritable file" };
	const RAN: Outcome = { status: 0, stdout: "function true dep", code: null };
	const REFUSED: Outcome = { status: 1, stdout: "", code: "ERR_UNKNOWN_FILE_EXTENSION" };
	// node's test runner reports on stdout, with durations: of a --test run only the status and an error's code count
	const TESTS_PASS: Outcome = { status: 0, stdout: "", code: null };
	// without NODE_TEST_CONTEXT too: with it, a node --test started here takes itself for a file of this run
	const untraced = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => name !== "NODE_OPTIONS" && name !== "NODE_TEST_CONTEXT" && !name.startsWith("TESTPOOL_TRACE_"),
		),
	);
	// Stands where the tracer would, and says what a preload loaded there finds: the fixture's own proof that a file
	// which hides an option has hidden it by then
	const PROBE = pathToFileURL(join(sandbox, "sees.mjs")).href;
	writeFileSync(
		join(sandbox, "sees.mjs"),
		'process.stderr.write("SEES " + JSON.stringify([process.execArgv, process.env.NODE_OPTIONS ?? null]) + "\\n");\n',
	);
	let started = 0;
	const run = (dir: string, preload: string | null, { args, ahead, behind, variables }: Start) => {
		started += 1;
		// the tracer as testpool's runner writes it (runners.ts); any other preload as a bare --import
		const loaded = preload === TRACER ? tracerNodeOptions(undefined) : preload ? `--import=${preload}` : "";
		const options = [ahead, loaded, behind].filter(Boolean).join(" ");
		return spawnSync(process.execPath, args, {
			cwd: dir,
			encoding: "utf8",
			// a child left waiting on a debugger never ends by itself
			timeout: 60_000,
			killSignal: "SIGKILL",
			env: {
				...untraced,
				// an empty NODE_OPTIONS is not the same as none: with the variable set, node leaves out the NODE_OPTIONS of an
				// --env-file and what its configuration file says to preload
				...(options ? { NODE_OPTIONS: options } : {}),
				...(preload === TRACER && variables === undefined
					? { TESTPOOL_TRACE_FILE: join(sandbox, `entry-trace-${started}.jsonl`), TESTPOOL_TRACE_ROOT: dir }
					: {}),
				...(preload === TRACER && variables === "unwritable file"
					? { TESTPOOL_TRACE_FILE: join(sandbox, "no-such-directory", `entry-trace-${started}.jsonl`) }
					: {}),
			},
		});
	};
	const start = (dir: string, traced: boolean, how: Start): { outcome: Outcome; stderr: string } => {
		const p = run(dir, traced ? TRACER : null, how);
		const tests = how.args.includes("--test");
		return {
			outcome: {
				status: p.status,
				stdout: tests ? "" : p.stdout,
				code: /\bERR_[A-Z_]+/.exec(tests ? p.stdout : p.stderr)?.[0] ?? null,
			},
			stderr: p.stderr,
		};
	};
	const sees = (dir: string, how: Start): unknown =>
		JSON.parse(
			(/^SEES (.*)$/m.exec(run(dir, PROBE, how).stderr)?.[1] ?? "null").replaceAll(`--import=${PROBE}`, "<tracer>"),
		);
	const TOOL =
		'#!/usr/bin/env node\nprocess.stdout.write([typeof require, require.main === module, require("./dep.cjs")].join(" "));\n';
	const base = { "dep.cjs": 'module.exports = "dep";\n', "tool.said": TOOL, "pre.mjs": "export {};\n" };
	// the four ways a script asks whether it is the main module
	const WAYS =
		'process.stdout.write([require.main === module, !module.parent, module.parent === null, module.id === "."].join(" "));\n';
	const WORKS = 'new (require("node:worker_threads").Worker)(require("node:path").join(__dirname, "tool.said"));\n';
	// a --require file that empties the command line, as the two hiding cases below start
	const hides = (file: string) => ({
		args: ["--no-warnings", "--require", file, "--experimental-loader", "./pre.mjs", "tool.said"],
	});
	// a node:test file that starts tool.said the way its name says, and fails with what the child wrote
	const testFile = (body: string) =>
		`const { test } = require("node:test");\nconst path = require("node:path");\ntest("t", (t, done) => {\n${body}\n});\n`;
	const FORKS = testFile(
		'\tconst child = require("node:child_process").fork("tool.said", { silent: true });\n\tlet said = "";\n\tchild.stdout.on("data", (d) => { said += d; });\n\tchild.stderr.on("data", (d) => { said += d; });\n\tchild.on("close", (code) => done(code === 0 && said === "function true dep" ? undefined : new Error(said)));',
	);
	const THREADS = testFile(
		'\tconst worker = new (require("node:worker_threads").Worker)(path.join(__dirname, "tool.said"));\n\tlet failed;\n\tworker.on("error", (error) => { failed = error; });\n\tworker.on("exit", (code) => done(failed ?? (code === 0 ? undefined : new Error("exit " + code))));',
	);
	// alone: what node does with no tracer, written out by hand. traced: what it does under the tracer where that is
	// not the same; left out, it is the same on a node the tracer hands the file back on, and the refusal elsewhere.
	// sees: what a preload standing where the tracer stands finds on the command line and in NODE_OPTIONS.
	const cases: {
		name: string;
		files: Record<string, string>;
		link?: [string, string];
		start: Start;
		alone: Outcome;
		traced?: Outcome;
		sees?: [string[], string | null];
		// the refusal under the tracer is node's own: no hook of the tracer's is on its stack
		unhooked?: true;
		said?: RegExp; // matched against the traced process's stderr where the tracer hands files back
		// the node major that added an option the case starts with: on an older node the case is skipped, and says so
		since?: number;
	}[] = [
		{ name: "a script with a #! line runs as CommonJS", files: base, start: { args: ["tool.said"] }, alone: RAN },
		{
			name: "a link to such a script runs it",
			files: { "real/dep.cjs": base["dep.cjs"], "real/tool.said": TOOL },
			link: ["real/tool.said", "powershell.exe"],
			start: { args: ["powershell.exe"] },
			alone: RAN,
		},
		{
			// node alone runs it. A thread has its own copy of the environment and V8 lists what ran in that thread only,
			// so the tracer cannot tell there what the program did before it started the thread: the refusal stands
			name: "as the file of a worker thread, it is still refused under the tracer",
			files: { ...base, "w.cjs": WORKS },
			start: { args: ["w.cjs"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			// the thread keeps the options node read when the process started, the loader among them, and gets the
			// program's copy of the environment, from which the loader is gone
			name: "as the file of a worker thread, with a loader in NODE_OPTIONS that the program deleted before it started the thread, node refuses it",
			files: { ...base, "main.cjs": `delete process.env.NODE_OPTIONS;\n${WORKS}` },
			start: { args: ["main.cjs"], behind: "--no-warnings --experimental-loader ./pre.mjs" },
			alone: REFUSED,
		},
		{
			name: "started with fork from a test file, it runs",
			files: { ...base, "t.test.cjs": FORKS },
			start: { args: ["--test", "t.test.cjs"] },
			alone: TESTS_PASS,
		},
		{
			name: "as the file of a worker thread a test file starts, it is still refused under the tracer",
			files: { ...base, "t.test.cjs": THREADS },
			start: { args: ["--test", "t.test.cjs"] },
			alone: TESTS_PASS,
			traced: REFUSED,
		},
		{
			name: "as a test file node's test runner starts in a process of its own, it runs",
			files: { "t.said": 'require("node:test").test("t", () => {});\n' },
			start: { args: ["--test", "t.said"] },
			alone: TESTS_PASS,
		},
		{
			// node alone runs it. A process handed back says so in the trace file before its file runs; one given no trace
			// file has nowhere to say it, and would rest on the process that started it, which may leave no last line.
			// For such a process the tracer registers no hook, so the refusal is node's own, as under 0.6.1
			name: "with the tracer in NODE_OPTIONS and none of testpool's trace variables, it is still refused under the tracer",
			files: base,
			start: { args: ["tool.said"], variables: false },
			alone: RAN,
			traced: REFUSED,
			unhooked: true,
		},
		{
			// the tracer's own hooks must leave node's CommonJS loader in charge of every file it was in charge of
			name: "an entry file of a known extension keeps node's CommonJS loader, on every node",
			files: {
				"plain.cjs":
					'process.stdout.write([typeof require.cache, typeof require.extensions, require.main === module].join(" "));\n',
			},
			start: { args: ["plain.cjs"] },
			alone: { status: 0, stdout: "object object true", code: null },
			traced: { status: 0, stdout: "object object true", code: null },
		},
		{
			name: 'inside a package of "type": "module" node refuses it',
			files: { ...base, "package.json": '{"type":"module"}\n' },
			start: { args: ["tool.said"] },
			alone: REFUSED,
		},
		{
			name: "with an --import of the program's own on the command line node refuses it",
			files: base,
			start: { args: ["--import", "./pre.mjs", "tool.said"] },
			alone: REFUSED,
		},
		{
			name: "with an --import of the program's own behind the tracer in NODE_OPTIONS node refuses it",
			files: base,
			start: { args: ["tool.said"], behind: "--import ./pre.mjs" },
			alone: REFUSED,
		},
		{
			name: "with an --import of the program's own ahead of the tracer in NODE_OPTIONS node refuses it",
			files: base,
			start: { args: ["tool.said"], ahead: "--import=./pre.mjs" },
			alone: REFUSED,
		},
		{
			name: "with a loader of the program's own node refuses it",
			files: base,
			start: { args: ["--no-warnings", "--experimental-loader", "./pre.mjs", "tool.said"] },
			alone: REFUSED,
		},
		{
			name: "with a loader of the program's own, spelled with an underscore in NODE_OPTIONS, node refuses it",
			files: base,
			start: { args: ["tool.said"], behind: "--no-warnings --experimental_loader ./pre.mjs" },
			alone: REFUSED,
		},
		{
			name: "with a loader of the program's own, its option name written with quotes in NODE_OPTIONS, node refuses it",
			files: base,
			start: { args: ["tool.said"], behind: '--no-warnings --experimental-lo"ad"er ./pre.mjs' },
			alone: REFUSED,
		},
		{
			name: "named by --entry-url node refuses it",
			files: base,
			start: { args: ["--entry-url", "./tool.said"] },
			alone: REFUSED,
		},
		{
			// under the tracer NODE_OPTIONS is set, so node leaves the file's out and its preload never loads
			name: "with an --env-file whose NODE_OPTIONS names a preload node refuses it",
			files: { ...base, ".env": "NODE_OPTIONS=--import ./pre.mjs\n" },
			start: { args: ["--env-file=.env", "tool.said"] },
			alone: REFUSED,
		},
		{
			name: "with a preload named in node's configuration file node refuses it",
			files: { ...base, "node.config.json": '{"nodeOptions":{"import":["./pre.mjs"]}}\n' },
			start: { args: ["--no-warnings", "--experimental-default-config-file", "tool.said"] },
			alone: REFUSED,
			since: 24,
		},
		{
			name: "with an --import the command line no longer shows, because a --require file emptied process.execArgv, node refuses it",
			files: { ...base, "hide.cjs": "process.execArgv.length = 0;\n" },
			start: { args: ["--require", "./hide.cjs", "--import", "./pre.mjs", "tool.said"] },
			alone: REFUSED,
			sees: [[], "<tracer>"],
		},
		{
			name: "with a loader the command line no longer shows, because a --require file emptied process.execArgv, node refuses it",
			files: { ...base, "hide.cjs": "process.execArgv.length = 0;\n" },
			start: {
				args: ["--no-warnings", "--require", "./hide.cjs", "--experimental-loader", "./pre.mjs", "tool.said"],
			},
			alone: REFUSED,
			sees: [[], "<tracer>"],
		},
		{
			name: "with an --import NODE_OPTIONS no longer shows, because a --require file deleted the variable, node refuses it",
			files: { ...base, "drop.cjs": "delete process.env.NODE_OPTIONS;\n" },
			start: { args: ["tool.said"], ahead: "--require ./drop.cjs --import ./pre.mjs" },
			alone: REFUSED,
			sees: [[], null],
		},
		{
			name: "with a loader NODE_OPTIONS no longer shows, because a --require file behind the tracer took it out, node refuses it",
			files: {
				...base,
				"strip.cjs": 'process.env.NODE_OPTIONS = process.env.NODE_OPTIONS.split(" ")[0];\n',
			},
			start: { args: ["tool.said"], behind: "--no-warnings --require ./strip.cjs --experimental-loader ./pre.mjs" },
			alone: REFUSED,
			sees: [[], "<tracer>"],
		},
		{
			name: "with an --import ahead of the tracer that takes itself out of NODE_OPTIONS, node refuses it",
			files: {
				...base,
				"gone.mjs": 'process.env.NODE_OPTIONS = process.env.NODE_OPTIONS.split(" ").slice(1).join(" ");\n',
			},
			start: { args: ["tool.said"], ahead: "--import=./gone.mjs" },
			alone: REFUSED,
			sees: [[], "<tracer>"],
		},
		{
			// node alone runs these two; the tracer cannot tell an option that changes nothing from one that does
			name: "with any other option of its own on the command line, it is still refused under the tracer",
			files: base,
			start: { args: ["--no-warnings", "tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			name: "with any other option of its own in NODE_OPTIONS, it is still refused under the tracer",
			files: base,
			start: { args: ["tool.said"], behind: "--no-warnings" },
			alone: RAN,
			traced: REFUSED,
		},
		{
			name: "the nearest package.json decides, not one above it",
			files: {
				"package.json": '{"type":"module"}\n',
				"tools/package.json": "{}\n",
				"tools/dep.cjs": base["dep.cjs"],
				"tools/tool.said": TOOL,
			},
			start: { args: ["tools/tool.said"] },
			alone: RAN,
		},
		{
			name: "right under node_modules it is in no package",
			files: {
				"package.json": '{"type":"module"}\n',
				"node_modules/dep.cjs": base["dep.cjs"],
				"node_modules/tool.said": TOOL,
			},
			start: { args: ["node_modules/tool.said"] },
			alone: RAN,
		},
		{
			name: "required by itself it comes from the CommonJS cache",
			files: {
				"dep.cjs": base["dep.cjs"],
				"again.said":
					'process.stdout.write([typeof require, require(__filename) === module.exports, require("./dep.cjs")].join(" "));\n',
			},
			start: { args: ["again.said"] },
			alone: RAN,
		},
		{
			name: "as a test file node's test runner loads into its own process, node refuses it",
			files: { "t.said": 'require("node:test").test("t", () => {});\n' },
			start: { args: ["--test", "--test-isolation=none", "t.said"] },
			alone: REFUSED,
			since: 24,
		},
		{
			name: "imported from an ES module node refuses it",
			files: { ...base, "main.mjs": 'import "./tool.said";\n' },
			start: { args: ["main.mjs"] },
			alone: REFUSED,
		},
		{
			name: "holding ES module syntax node refuses it",
			files: { "esm.said": 'import { readFileSync } from "node:fs";\nprocess.stdout.write(typeof readFileSync);\n' },
			start: { args: ["esm.said"] },
			alone: REFUSED,
		},
		{
			name: "run as CommonJS and then imported by itself, node refuses the import",
			files: {
				"self.said":
					'import(require("node:url").pathToFileURL(__filename).href).then(\n\t() => process.stdout.write("imported"),\n\t(error) => process.stdout.write("refused " + error.code),\n);\n',
			},
			start: { args: ["self.said"] },
			alone: { status: 0, stdout: "refused ERR_UNKNOWN_FILE_EXTENSION", code: null },
		},
		{
			name: "with a loader hidden by a --require file that also silences the debugger the tracer asks, node refuses it",
			files: {
				...base,
				"mute.cjs":
					'process.execArgv.length = 0;\nrequire("node:inspector").Session.prototype.post = function () {};\n',
			},
			start: {
				args: ["--no-warnings", "--require", "./mute.cjs", "--experimental-loader", "./pre.mjs", "tool.said"],
			},
			alone: REFUSED,
			sees: [[], "<tracer>"],
		},
		{
			// node alone takes a package.json it cannot read for none; the tracer leaves the refusal standing
			name: "under a directory named package.json, it is still refused under the tracer",
			files: { ...base, "package.json/keep": "" },
			start: { args: ["tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			// node alone reads the file the link names. module.findPackageJSON, which the tracer asks whether node's own
			// reader takes the file, follows the link before it looks and answers the other directory's file
			name: "beside a package.json that is a link to the package.json of another directory, it is still refused under the tracer",
			files: { "store/package.json": "{}\n", "tools/dep.cjs": base["dep.cjs"], "tools/tool.said": TOOL },
			link: ["store/package.json", "tools/package.json"],
			start: { args: ["tools/tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			// the program counts the debugger sessions opened while it runs: the tracer asks V8 about an entry point only
			name: "an import of such a file that the program handles opens no debugger session",
			files: {
				"a.said": "",
				"count.mjs":
					'import inspector from "node:inspector";\nlet sessions = 0;\nconst connect = inspector.Session.prototype.connect;\ninspector.Session.prototype.connect = function (...args) {\n\tsessions += 1;\n\treturn connect.apply(this, args);\n};\nfor (let i = 0; i < 3; i++) await import("./a.said?" + i).catch(() => {});\nprocess.stdout.write(String(sessions));\n',
			},
			start: { args: ["count.mjs"] },
			alone: { status: 0, stdout: "0", code: null },
			traced: { status: 0, stdout: "0", code: null },
		},
		// node's own reader refuses each of these before it runs anything, and JSON.parse reads every one of them
		...(
			[
				["an array", "[]"],
				["null", "null"],
				['a "name" that is no string', '{"name":5}'],
			] as const
		).map(([what, text]) => ({
			name: `beside a package.json that holds ${what} node refuses it, and under the tracer node's first refusal stands`,
			files: { ...base, "package.json": `${text}\n` },
			start: { args: ["tool.said"] },
			alone: { status: 1, stdout: "", code: "ERR_INVALID_PACKAGE_CONFIG" },
			traced: REFUSED,
		})),
		{
			// node takes the last "type" that is "module" or "commonjs"; JSON.parse gives the last, whatever it is
			name: 'beside a package.json whose "type" is "module" and then something else, node refuses it',
			files: { ...base, "package.json": '{"type":"module","type":"other"}\n' },
			start: { args: ["tool.said"] },
			alone: REFUSED,
		},
		{
			name: 'beside a package.json whose "type" is "module" and then "commonjs", it runs',
			files: { ...base, "package.json": '{"type":"module","type":"commonjs"}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
		},
		{
			// node takes a key for "type" only as it is written; JSON.parse also takes one written with an escape, and
			// gives the last of the two
			name: 'beside a package.json whose "type" is "module" and then, under a key written with an escape, "commonjs", node refuses it',
			files: { ...base, "package.json": '{"type":"module","t\\u0079pe":"commonjs"}\n' },
			start: { args: ["tool.said"] },
			alone: REFUSED,
		},
		{
			// node alone runs these two: once the text holds such an escape the tracer cannot tell which "type" node took
			name: 'beside a package.json whose only "type" is "commonjs" under a key written with an escape, it is still refused under the tracer',
			files: { ...base, "package.json": '{"t\\u0079pe":"commonjs"}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			name: 'beside a package.json of "type": "commonjs" with such an escape in another field, it is still refused under the tracer',
			files: { ...base, "package.json": '{"type":"commonjs","description":"caf\\u00e9"}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			name: 'beside a package.json with such an escape in another field and no "type", it runs',
			files: { ...base, "package.json": '{"name":"x","description":"caf\\u00e9"}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
		},
		{
			name: 'beside a package.json of "type": "commonjs" with a backslash and no u after it, it runs',
			files: { ...base, "package.json": '{"type":"commonjs","scripts":{"build":"tools\\\\build"}}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
		},
		{
			// node alone runs it: the text holds no escape. The tracer takes any backslash before a u for one, and this
			// is an escaped backslash before the u of "update"
			name: 'beside a package.json of "type": "commonjs" with an escaped backslash before a u, it is still refused under the tracer',
			files: { ...base, "package.json": '{"type":"commonjs","scripts":{"build":"tools\\\\update"}}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			// node alone runs these two: it reads past a byte order mark, and takes a "type" it does not know for none
			name: "beside a package.json that begins with a byte order mark, it is still refused under the tracer",
			files: { ...base, "package.json": '\uFEFF{"name":"x"}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			name: 'beside a package.json whose "type" is neither "module" nor "commonjs", it is still refused under the tracer',
			files: { ...base, "package.json": '{"type":"Module"}\n' },
			start: { args: ["tool.said"] },
			alone: RAN,
			traced: REFUSED,
		},
		{
			name: "started under the name of a directory whose package.json names it, it runs",
			files: { "pkg/dep.cjs": base["dep.cjs"], "pkg/tool.said": TOOL, "pkg/package.json": '{"main":"tool.said"}\n' },
			start: { args: ["pkg"] },
			alone: RAN,
		},
		{
			// the file comes back through node's ES module loader, as every CommonJS entry does under an --import: it is
			// the main module by the two usual tests and not by the two old ones
			name: "handed back, it is the main module by require.main and by !module.parent, not by module.parent === null or module.id",
			files: { "ways.said": WAYS },
			start: { args: ["ways.said"] },
			alone: { status: 0, stdout: "true true true true", code: null },
			traced: handsBack ? { status: 0, stdout: "true true false false", code: null } : REFUSED,
		},
		{
			name: "an entry file of a known extension is the main module in the same two ways under the tracer, on every node",
			files: { "ways.cjs": WAYS },
			start: { args: ["ways.cjs"] },
			alone: { status: 0, stdout: "true true true true", code: null },
			traced: { status: 0, stdout: "true true false false", code: null },
		},
		{
			name: "handed back, a file with a debugger statement runs to its end",
			files: { "stop.said": 'debugger;\nprocess.stdout.write("after");\n' },
			start: { args: ["stop.said"] },
			alone: { status: 0, stdout: "after", code: null },
		},
		{
			name: "with a loader hidden by a --require file that also keeps V8's list from the tracer, node refuses it",
			files: {
				...base,
				"deaf.cjs":
					'process.execArgv.length = 0;\nconst { Session } = require("node:inspector");\nconst on = Session.prototype.on;\nSession.prototype.on = function (name, listener) {\n\treturn name === "Debugger.scriptParsed" ? this : on.call(this, name, listener);\n};\n',
			},
			start: hides("./deaf.cjs"),
			alone: REFUSED,
			sees: [[], "<tracer>"],
		},
		{
			name: "with a loader hidden by a --require file that gives itself the name of one of node's own scripts, node refuses it",
			files: { ...base, "named.cjs": "process.execArgv.length = 0;\n//# sourceURL=node:internal/hidden\n" },
			start: hides("./named.cjs"),
			alone: REFUSED,
			sees: [[], "<tracer>"],
		},
		{
			// an option of the program's own decides before V8 is asked: the program counts the debugger sessions opened
			name: "with a --require file of the program's own it is still refused under the tracer, and V8 is not asked",
			files: {
				...base,
				"count.cjs":
					'const { Session } = require("node:inspector");\nlet sessions = 0;\nconst connect = Session.prototype.connect;\nSession.prototype.connect = function (...args) {\n\tsessions += 1;\n\treturn connect.apply(this, args);\n};\nprocess.on("exit", () => process.stdout.write(" sessions " + sessions));\n',
			},
			start: { args: ["--require", "./count.cjs", "tool.said"] },
			alone: { status: 0, stdout: "function true dep sessions 0", code: null },
			traced: { status: 1, stdout: " sessions 0", code: "ERR_UNKNOWN_FILE_EXTENSION" },
		},
		{
			// what a program throws is the program's: the tracer looks at it for node's refusal and must not fail on it
			name: "a program that throws a value whose code cannot be read ends as it does alone, on every node",
			files: { "odd.cjs": 'throw { get code() { throw new Error("getter"); }, message: "odd" };\n' },
			start: { args: ["odd.cjs"] },
			alone: { status: 1, stdout: "", code: null },
			traced: { status: 1, stdout: "", code: null },
		},
		{
			// the tracer says in the trace that it handed the file back before the file runs, and where it cannot say so
			// it hands nothing back
			name: "with a trace file that cannot be written, it is still refused under the tracer",
			files: base,
			start: { args: ["tool.said"], variables: "unwritable file" },
			alone: RAN,
			traced: REFUSED,
			// the write's own error is not dropped: it is the cause of the refusal the process ends at
			said: /\bcause: Error: ENOENT: no such file or directory, open '[^']*no-such-directory/,
		},
		{
			// node alone reports the syntax error; the tracer cannot tell this from ES module syntax, so it stays as 0.6.1
			name: "one that does not compile is refused under the tracer",
			files: { "broken.said": "function (\n" },
			start: { args: ["broken.said"] },
			alone: { status: 1, stdout: "", code: null },
			traced: REFUSED,
		},
	];
	for (const c of cases) {
		const traced = c.traced ?? (handsBack || c.alone.status !== 0 ? c.alone : REFUSED);
		// the title says what is asserted: the same end, another end the case writes out, or, on a node the tracer hands
		// nothing back on, the refusal where the case's name says "runs"
		const title =
			JSON.stringify(traced) === JSON.stringify(c.alone)
				? "a traced process ends as an untraced one"
				: c.traced
					? "a traced process does not end as an untraced one"
					: `on node ${major}.${minor} the tracer hands nothing back, and a traced process ends at node's refusal`;
		it(
			`${title}: ${c.name}`,
			{ skip: (c.since ?? 0) > major ? `starts with an option node ${c.since} added` : false },
			() => {
				const dir = repo(c.files);
				if (c.link) symlinkSync(join(dir, c.link[0]), join(dir, c.link[1]));
				const alone = start(dir, false, c.start);
				assert.deepEqual(alone.outcome, c.alone, "what node does alone");
				if (c.sees) assert.deepEqual(sees(dir, c.start), c.sees, "what a preload in the tracer's place finds");
				const under = start(dir, true, c.start);
				assert.deepEqual(under.outcome, traced, "under the tracer");
				if (c.unhooked) assert.doesNotMatch(under.stderr, /node_trace\/trace\.mjs/, "the refusal's stack");
				if (c.said && handsBack) assert.match(under.stderr, c.said, "what the traced process says on stderr");
				// a process that ran both times wrote the same to stderr: the tracer adds no warning of its own
				if (traced.status === 0 && c.alone.status === 0)
					assert.equal(under.stderr, alone.stderr, "stderr under the tracer");
			},
		);
	}

	// The suite as testpool starts it, without the tracer of an outer run: to a child of these fixtures the outer
	// --import would be an option of the program's own
	const alone = (root: string, args: Record<string, unknown> = {}) => {
		const p = toolRun(
			"suite",
			{ root, ...args },
			{
				env: {
					...untraced,
					TESTPOOL_CACHE_DIR: ENV.TESTPOOL_CACHE_DIR,
					TESTPOOL_STATE_DIR: ENV.TESTPOOL_STATE_DIR,
				},
			},
		);
		assert.ok(p.stdout, p.stderr);
		return { status: p.status, result: p.result, stderr: p.stderr };
	};
	const head =
		'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { execFileSync, fork, spawn } from "node:child_process";\n';
	const project = { "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, "tools/package.json": "{}\n" };
	// the title says what is asserted: on a node the tracer hands nothing back on, the child ends at the refusal and
	// the test that needs it to run is red
	const gated = (title: string) =>
		handsBack ? title : `on node ${major}.${minor} the tracer hands nothing back, and the test is red: ${title}`;
	const RUNS = "node:test: a node child with such an entry file runs, and a test with one cannot be skipped next time";
	it(gated(RUNS), () => {
		const read = 'process.stdout.write(require("node:fs").readFileSync("test/cases/one.json", "utf8"));\n';
		const all = ["test/forked.test.ts", "test/named.test.ts", "test/shebang.test.ts"];
		const root = repo({
			...project,
			"tools/read.said": read,
			"tools/tool.exe": `#!${process.execPath}\nprocess.stdout.write(typeof require);\n`,
			"test/cases/one.json": '{"a":1}\n',
			"test/named.test.ts": `${head}const script = ["tools", "read"].join("/") + ".said";\ntest("n", () => { assert.equal(execFileSync(process.execPath, [script], { encoding: "utf8" }), '{"a":1}\\n'); });\n`,
			"test/shebang.test.ts": `${head}const tool = ["tools", "tool"].join("/") + ".exe";\ntest("s", () => { assert.equal(execFileSync(tool, { encoding: "utf8" }), "function"); });\n`,
			// fork hands the child this process's own command line, on which node's test runner wrote the tracer's --import
			"test/forked.test.ts": `${head}const script = ["tools", "read"].join("/") + ".said";\ntest("f", (t, done) => { fork(script, { stdio: "ignore" }).on("exit", (code) => done(code === 0 ? undefined : new Error("exit " + code))); });\n`,
		});
		assert.equal(alone(root, { cache: false }).status, 0, "the fixture is green with no tracer loaded");
		const first = alone(root);
		if (!handsBack) {
			assert.deepEqual([...first.result.failed].sort(), all);
			return;
		}
		assert.equal(first.status, 0, first.stderr);
		// Whether the tracer hands a file back is in no key (node's version, how the process was started), so no test
		// with such a process is skipped. The child run by its #! line is a program the tracer cannot tell is node.
		assert.deepEqual([...first.result.not_cacheable_tests].sort(), all);
		assert.match(
			first.stderr,
			/named.test.ts: cannot be skipped next time: it ran an entry file whose extension node does not know/,
		);
		assert.match(
			first.stderr,
			/forked.test.ts: cannot be skipped next time: it ran an entry file whose extension node does not know/,
		);
		assert.deepEqual(ran(alone(root)), all, "nothing changed, and all three run again");
	});
	it("node:test: a test whose node child ended at the refusal cannot be skipped next time", () => {
		// the test passes whether or not the child ran, and the child has an option of its own, so that the refusal
		// stands under the tracer on every node; with no tracer the child runs and reads what no trace of it holds
		const root = repo({
			...project,
			"tools/tool.said": 'process.stdout.write(require("node:fs").readFileSync("tools/data.txt", "utf8"));\n',
			"tools/data.txt": "1\n",
			"test/tolerant.test.ts": `${head}const script = ["tools", "tool"].join("/") + ".said";\ntest("t", () => { let said = "1\\n"; try { said = execFileSync(process.execPath, ["--no-warnings", script], { encoding: "utf8", stdio: "pipe" }); } catch {} assert.equal(said, "1\\n"); });\n`,
		});
		assert.equal(alone(root, { cache: false }).status, 0, "the fixture is green with no tracer loaded");
		const first = alone(root);
		assert.equal(first.status, 0, first.stderr);
		assert.deepEqual(first.result.not_cacheable_tests, ["test/tolerant.test.ts"]);
		assert.match(first.stderr, /tolerant.test.ts: cannot be skipped next time: it ended at node's refusal of a file/);
		// the line names the condition that left the refusal standing, so the user need not try each documented one
		assert.match(
			first.stderr,
			handsBack
				? /the refusal stood because the process was asked for something besides the tracer: --no-warnings/
				: new RegExp(
						`the refusal stood because node ${major}\\.${minor}\\.\\d+ is not a version the tracer hands files back on`,
					),
		);
		assert.deepEqual(ran(alone(root)), ["test/tolerant.test.ts"]);
	});
	// Three ways a process whose entry file was handed back writes no last line that says so: its exit listener never
	// runs, or it was given no root to record under. Under the tracer of 0.6.1 each of these tests was red on every
	// run; what the child read is in no key, so the test runs every time and is red once that file says something else.
	const unheard: { name: string; test: string; files: Record<string, string>; change: Record<string, string> }[] = [
		{
			// the thread's own last line carries the process's pid, and the reader takes the process for ended
			name: "is killed after a thread it started has ended",
			test: "test/server.test.ts",
			files: {
				"tools/config.json": '{"greeting":"a"}\n',
				"tools/warm.cjs": "1;\n",
				"tools/server.said":
					'const greeting = JSON.parse(require("node:fs").readFileSync(__dirname + "/config.json", "utf8")).greeting;\nnew (require("node:worker_threads").Worker)(__dirname + "/warm.cjs").on("exit", () => { console.log("ready " + greeting); });\nsetInterval(() => {}, 1000);\n',
				"test/server.test.ts": `${head}const server = ["tools", "server"].join("/") + ".said";\ntest("t", (t, done) => {\n\tconst child = spawn(process.execPath, [server]);\n\tlet said = "";\n\tchild.stdout.on("data", (d) => { said += d; if (said.includes("\\n")) child.kill(); });\n\tchild.on("close", () => { try { assert.equal(said, "ready a\\n"); done(); } catch (error) { done(error); } });\n});\n`,
			},
			change: { "tools/config.json": '{"greeting":"b"}\n' },
		},
		{
			// the program that takes its place keeps the pid, and that program's last line stands for both
			name: "replaces itself with another program",
			test: "test/launcher.test.ts",
			files: {
				"tools/launch.json": '{"mode":"a"}\n',
				"tools/real.cjs": 'process.stdout.write("mode " + process.argv[2] + "\\n");\n',
				"tools/launcher.said":
					'const mode = JSON.parse(require("node:fs").readFileSync(__dirname + "/launch.json", "utf8")).mode;\nprocess.execve(process.execPath, [process.execPath, __dirname + "/real.cjs", mode], process.env);\n',
				"test/launcher.test.ts": `${head}const script = ["tools", "launcher"].join("/") + ".said";\ntest("t", () => { assert.equal(execFileSync(process.execPath, [script], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), "mode a\\n"); });\n`,
			},
			change: { "tools/launch.json": '{"mode":"b"}\n' },
		},
		{
			// the child loads the tracer and records nothing; the test's own process takes it for traced by its trace file
			name: "was given the trace file and no root",
			test: "test/tool.test.ts",
			files: {
				"tools/data.txt": "a\n",
				"tools/tool.said":
					'process.stdout.write(require("node:fs").readFileSync(__dirname + "/data.txt", "utf8"));\n',
				"test/tool.test.ts": `${head}const script = ["tools", "tool"].join("/") + ".said";\ntest("t", () => {\n\tconst { TESTPOOL_TRACE_ROOT, ...env } = process.env;\n\tassert.equal(execFileSync(process.execPath, [script], { encoding: "utf8", env }), "a\\n");\n});\n`,
			},
			change: { "tools/data.txt": "b\n" },
		},
	];
	const unheardTitle = (name: string) =>
		gated(`node:test: a test whose node child with such an entry file ${name} cannot be skipped next time`);
	for (const c of unheard)
		it(unheardTitle(c.name), () => {
			const root = repo({ ...project, ...c.files });
			assert.equal(alone(root, { cache: false }).status, 0, "the fixture is green with no tracer loaded");
			const first = alone(root);
			if (!handsBack) {
				assert.deepEqual(first.result.failed, [c.test]);
				return;
			}
			assert.equal(first.status, 0, first.stderr);
			assert.deepEqual(first.result.not_cacheable_tests, [c.test]);
			assert.match(
				first.stderr,
				/cannot be skipped next time: it ran an entry file whose extension node does not know/,
			);
			assert.deepEqual(ran(alone(root)), [c.test], "nothing changed, and it runs again");
			write(root, c.change);
			assert.deepEqual(alone(root).result.failed, [c.test], "what the child read changed, and the test is red");
		});
	it("node:test: a test whose node child with such an entry file was given the tracer and no trace file is red, as under 0.6.1", () => {
		// The child is started by a process that records nothing itself (it was given the trace file and no root) and
		// gets the tracer without the trace file. Handed back, nothing in the trace would say that it ran, and the test
		// would stay skipped after the file it reads changed: so it is refused, on every node.
		const root = repo({
			...project,
			"tools/data.txt": "a\n",
			"tools/tool.said": 'process.stdout.write(require("node:fs").readFileSync(__dirname + "/data.txt", "utf8"));\n',
			"tools/mid.cjs":
				'const { TESTPOOL_TRACE_FILE, ...env } = process.env;\nprocess.stdout.write(require("node:child_process").execFileSync(process.execPath, [__dirname + "/tool" + ".said"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }));\n',
			"test/mid.test.ts": `${head}const mid = ["tools", "mid"].join("/") + ".cjs";\ntest("t", () => {\n\tconst { TESTPOOL_TRACE_ROOT, ...env } = process.env;\n\tassert.equal(execFileSync(process.execPath, [mid], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }), "a\\n");\n});\n`,
		});
		assert.equal(alone(root, { cache: false }).status, 0, "the fixture is green with no tracer loaded");
		assert.deepEqual(alone(root).result.failed, ["test/mid.test.ts"]);
	});
	it("a trace store written under version 1, as 0.6.1 wrote it, is not trusted: a child that ended at the refusal then may run now", async () => {
		const dir = join(sandbox, "old-traces");
		const store = traceStore(dir);
		store.set("test/a.test.ts", ["src/a.ts"]);
		await store.save();
		assert.deepEqual(traceStore(dir).get("test/a.test.ts"), ["src/a.ts"], "what this version stored is read back");
		const stored = JSON.parse(readFileSync(join(dir, "traces.json"), "utf8"));
		writeFileSync(join(dir, "traces.json"), JSON.stringify({ ...stored, version: 1 }));
		assert.equal(traceStore(dir).get("test/a.test.ts"), undefined);
	});
	it("a trace store keeps which functions ran per label, and drops them when the label is reset", async () => {
		const dir = join(sandbox, "function-traces");
		const store = traceStore(dir);
		store.set("pytest:tests/test_a.py", ["pkg/m.py", "tests/test_a.py"], { "pkg/m.py": ["f"] });
		store.set("pytest:tests/test_b.py", ["pkg/m.py"]);
		await store.save();
		const read = traceStore(dir);
		assert.deepEqual(read.functions("pytest:tests/test_a.py"), { "pkg/m.py": ["f"] });
		assert.equal(read.functions("pytest:tests/test_b.py"), undefined, "no functions: keyed by bytes");
		read.set("pytest:tests/test_a.py", ["pkg/m.py"]);
		await read.save();
		assert.equal(traceStore(dir).functions("pytest:tests/test_a.py"), undefined);
		const stored = JSON.parse(readFileSync(join(dir, "traces.json"), "utf8"));
		delete stored.functions;
		writeFileSync(join(dir, "traces.json"), JSON.stringify(stored));
		assert.deepEqual(
			traceStore(dir).get("pytest:tests/test_b.py"),
			["pkg/m.py"],
			"a store from before functions reads",
		);
	});
});

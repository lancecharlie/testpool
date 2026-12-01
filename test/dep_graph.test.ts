import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { NativeGraph } from "../src/testpool/dep_graph.ts";
import { nativeTestSteps } from "../src/testpool/native.ts";

// Native counterpart of tools/dep_graph.py: transitive imports, literal script paths, cycles,
// code-index R neighbors and conservative treatment of unparseable closures.
async function withGraph(
	files: Record<string, string>,
	run: (graph: NativeGraph, root: string) => Promise<void> | void,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "context-native-graph-"));
	try {
		await writeFile(
			join(root, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: { module: "NodeNext", target: "ESNext", noEmit: true },
				include: ["**/*.ts"],
			}),
		);
		for (const [path, content] of Object.entries(files)) {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), content);
		}
		const graph = new NativeGraph(root);
		try {
			await run(graph, root);
		} finally {
			graph.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("native closure includes the test, transitive imports and compiler configuration", async () => {
	await withGraph(
		{ "test/x.ts": "import '../src/a.ts';", "src/a.ts": "import './b.ts';", "src/b.ts": "export const value = 1;" },
		(graph) => {
			assert.deepEqual(graph.closure("test/x.ts"), ["src/a.ts", "src/b.ts", "test/x.ts", "tsconfig.json"]);
			assert.deepEqual(graph.closureFiles("test/x.ts"), graph.closure("test/x.ts"));
		},
	);
});

test("re-exports and .js-to-.ts resolution use the compiler, not import regexes", async () => {
	await withGraph(
		{
			"test/x.ts": "import {value} from '../src/index.js';",
			"src/index.ts": "export {value} from './b.js';",
			"src/b.ts": "export const value = 1;",
		},
		(graph) => {
			assert.deepEqual(graph.closure("test/x.ts"), ["src/b.ts", "src/index.ts", "test/x.ts", "tsconfig.json"]);
		},
	);
});

test("compiler path aliases resolve to local dependencies", async () => {
	await withGraph(
		{
			"tsconfig.json": JSON.stringify({
				compilerOptions: { module: "NodeNext", target: "ESNext", paths: { "@app/*": ["./src/*"] } },
				include: ["test", "src"],
			}),
			"test/x.ts": "import {value} from '@app/a';",
			"src/a.ts": "export const value = 1;",
		},
		(graph) => {
			assert.deepEqual(graph.closureFiles("test/x.ts"), ["src/a.ts", "test/x.ts", "tsconfig.json"]);
		},
	);
});

test("external compiler config inputs disable trust until their files are indexed", async () => {
	await withGraph(
		{
			"tsconfig.json": JSON.stringify({ extends: "./config/base.json", include: ["test"] }),
			"config/base.json": JSON.stringify({ compilerOptions: { module: "NodeNext", target: "ESNext" } }),
			"test/x.ts": "export {};",
		},
		(graph) => {
			assert.ok(graph.closure("test/x.ts").includes("test/x.ts"));
			assert.equal(graph.closureFiles("test/x.ts"), null);
		},
	);
});

test("literal script paths and joined call arguments add real helper dependencies", async () => {
	await withGraph(
		{
			"test/x.ts":
				"const fixture = new URL('./fixture.ts', import.meta.url); const path = join('helpers','child.ts');",
			"test/fixture.ts": "export {};",
			"test/helpers/child.ts": "export {};",
		},
		(graph) => {
			assert.deepEqual(graph.closure("test/x.ts"), [
				"test/fixture.ts",
				"test/helpers/child.ts",
				"test/x.ts",
				"tsconfig.json",
			]);
		},
	);
});

test("the stream named from src stays out of the closure while test/ literals and sibling paths stay in", async () => {
	// t83: 27 src files name logs/log.jsonl as join(<caller root>, "logs/log.jsonl"), which put it in 188/245 step
	// closures; test/session_brief_lib.ts copies the repo's real stream, so a literal under test/ keeps its edge.
	const files = {
		"src/reader.ts": "import {join} from 'node:path'; export const at = (r: string) => join(r, 'logs/log.jsonl');",
		"src/other.ts":
			"import {join} from 'node:path'; export const at = (r: string) => join(r, 'logs', 'other.jsonl');",
		"test/x.ts": "import '../src/reader.ts'; import '../src/other.ts';",
		"test/lib.ts":
			"import {join} from 'node:path'; export const real = (repo: string) => join(repo, 'logs/log.jsonl');",
		"test/y.ts": "import './lib.ts';",
		"logs/log.jsonl": '{"id": "a-20261102-0001"}\n',
		"logs/other.jsonl": "{}\n",
	};
	await withGraph(files, (graph) => {
		assert.deepEqual(graph.closure("test/x.ts"), [
			"logs/other.jsonl",
			"src/other.ts",
			"src/reader.ts",
			"test/x.ts",
			"tsconfig.json",
		]);
		assert.deepEqual(graph.closure("test/y.ts"), ["logs/log.jsonl", "test/lib.ts", "test/y.ts", "tsconfig.json"]);
	});
});

test("import cycles terminate and node builtins stay outside the local closure", async () => {
	await withGraph(
		{
			"test/x.ts": "import 'node:fs'; import '../src/a.ts';",
			"src/a.ts": "import './b.ts';",
			"src/b.ts": "import './a.ts';",
		},
		(graph) => {
			assert.deepEqual(graph.closureFiles("test/x.ts"), ["src/a.ts", "src/b.ts", "test/x.ts", "tsconfig.json"]);
		},
	);
});

test("a syntax error or an unresolved import disables cache and quick-filter trust", async () => {
	await withGraph({ "test/x.ts": "import '../src/a.ts';", "src/a.ts": "function ( {" }, (graph) => {
		assert.equal(graph.closureFiles("test/x.ts"), null);
	});
	await withGraph({ "test/x.ts": "import './missing.ts';" }, (graph) => {
		assert.equal(graph.closureFiles("test/x.ts"), null);
	});
});

test("a .mjs fixture named by path is scanned for imports, so its src dependency selects the test", async () => {
	await withGraph(
		{
			"test/x.test.ts": 'const fixture = new URL("./fixtures/drive.mjs", import.meta.url);',
			"test/y.test.ts": "import '../src/other.ts';",
			"test/fixtures/drive.mjs":
				'import { spawn } from "node:child_process";\nimport { a } from "../../src/a.ts";\nconst b = await import("../../src/b.ts");\n',
			"src/a.ts": "export const a = 1;",
			"src/b.ts": "export {};",
			"src/other.ts": "export {};",
		},
		(graph) => {
			const closure = graph.closureFiles("test/x.test.ts");
			assert.ok(closure, "the closure through the .mjs fixture is trusted");
			for (const path of ["test/fixtures/drive.mjs", "src/a.ts", "src/b.ts"])
				assert.ok(closure.includes(path), path);
			const tests = ["test/x.test.ts", "test/y.test.ts"];
			assert.deepEqual([...graph.affected(tests, ["src/a.ts"])], ["test/x.test.ts"]);
			assert.deepEqual([...graph.affected(tests, ["docs/note.md"])], []);
		},
	);
	// review F1: a `${}` template or a regex with a quote must not hide the imports after it
	// (affected() alone cannot see this: a null closure is selected too, so the arm reads the closure itself)
	const late = '\nconst m = await import("../src/late.ts");\nconst n = require("../src/later.ts");\n';
	for (const hazard of [
		// biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source text under test
		"const x = 1;\nconst t = `a ${x} b`;",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source text under test
		"const x = 1;\nconst t = `a ${x} b ${ { k: `${x}` }.k } c`;",
		"const r = /[`]/g;",
	])
		await withGraph(
			{
				"test/x.test.ts": 'new URL("./f.mjs", import.meta.url);',
				"test/f.mjs": hazard + late,
				"src/late.ts": "export {};",
				"src/later.ts": "export {};",
			},
			(graph) => {
				const closure = graph.closureFiles("test/x.test.ts");
				assert.ok(closure?.includes("src/late.ts") && closure.includes("src/later.ts"), `${hazard}: ${closure}`);
			},
		);
	// a template left open hides what follows it, so the closure is untrusted
	await withGraph(
		{
			"test/x.test.ts": 'new URL("./f.mjs", import.meta.url);',
			"test/f.mjs": ["const t = `a $", "{1", late].join(""),
		},
		(graph) => assert.equal(graph.closureFiles("test/x.test.ts"), null),
	);
	// a relative import that names no file, or a computed import(), keeps the closure untrusted
	for (const body of ['import "./missing.mjs";', "const m = await import(name);"])
		await withGraph({ "test/x.test.ts": 'new URL("./f.mjs", import.meta.url);', "test/f.mjs": body }, (graph) =>
			assert.equal(graph.closureFiles("test/x.test.ts"), null, body),
		);
});

test("code-index R files join the closure but their own imports are not followed", async () => {
	await withGraph(
		{
			"test/x.ts": "import '../src/a.ts';",
			"src/a.ts": "export {};",
			"extra.ts": "import './not-followed.ts';",
			"not-followed.ts": "export {};",
			"docs/code_index.txt": "src/a.ts: F:fixture | R:extra.ts | A:- | S:- @000000000000 L1\n",
		},
		(graph) => {
			assert.ok(graph.closure("test/x.ts").includes("extra.ts"));
			assert.ok(!graph.closure("test/x.ts").includes("not-followed.ts"));
		},
	);
});

test("changed dependencies reach only tests whose closures contain them", async () => {
	await withGraph(
		{
			"test/x.ts": "import '../src/a.ts';",
			"test/y.ts": "import '../src/b.ts';",
			"src/a.ts": "export {};",
			"src/b.ts": "export {};",
		},
		(graph) => {
			assert.deepEqual([...graph.affected(["test/x.ts", "test/y.ts"], ["src/a.ts"])], ["test/x.ts"]);
			assert.deepEqual(
				[...graph.affected(["test/x.ts", "test/y.ts"], ["tsconfig.json"])],
				["test/x.ts", "test/y.ts"],
			);
		},
	);
});

test("lockfiles and runtime configuration are conservative shared dependencies", async () => {
	await withGraph(
		{ "test/x.ts": "export {};", "package-lock.json": "{}", "adhoc_jobs/config/fixture.json": "{}" },
		(graph) => {
			assert.ok(graph.closure("test/x.ts").includes("package-lock.json"));
			assert.ok(graph.closure("test/x.ts").includes("adhoc_jobs/config/fixture.json"));
		},
	);
});

test("native discovery carries verified closures into suite cache and selection boundaries", async () => {
	await withGraph({ "test/x.ts": "import '../src/a.ts';", "src/a.ts": "export {};" }, async (_graph, root) => {
		const steps = await nativeTestSteps(root, ["test/*.ts"], { dependencies: true });
		assert.deepEqual(steps[0]?.keyFiles, ["src/a.ts", "test/x.ts", "tsconfig.json"]);
		const plain = await nativeTestSteps(root, ["test/*.ts"]);
		assert.equal(plain[0]?.keyFiles, null);
	});
});

test("missing entries produce no closure and closed graphs reject further requests", async () => {
	await withGraph({ "test/x.ts": "export {};" }, (graph) => {
		assert.deepEqual(graph.closure("missing.ts"), []);
		graph.close();
		assert.throws(() => graph.closure("test/x.ts"), /closed/);
	});
});

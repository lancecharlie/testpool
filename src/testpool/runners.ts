// Which test tool a repository uses, what it would run, and how to tell it really ran. Each tool lists its own tests,
// because guessing from file names misses a project's configuration. A step is a file where the tool can run one file
// literally, and a package for go and cargo.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runProcess } from "../core/process.ts";
import { testsAndClosures } from "./dep_graph_cache.ts";
import { nativeTestSteps } from "./native.ts";
import type { SuiteStep } from "./policy.ts";
import { allTestFiles } from "./profile.ts";

export const RUNNERS = ["node", "pytest", "jest", "vitest", "go", "cargo"] as const;
export type RunnerName = (typeof RUNNERS)[number];

export class RunnerError extends Error {}

const LIST_TIMEOUT_MS = 300_000;
const read = (path: string): string => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
};
const anyExists = (root: string, names: readonly string[]) => names.some((name) => existsSync(join(root, name)));
const configNames = (stem: string) =>
	["js", "mjs", "cjs", "ts", "mts", "cts", "json"].map((e) => `${stem}.config.${e}`);

function usesPackage(root: string, name: string): boolean {
	try {
		const pkg = JSON.parse(read(join(root, "package.json")));
		return (
			name in (pkg.dependencies ?? {}) ||
			name in (pkg.devDependencies ?? {}) ||
			new RegExp(`(?:^|[\\s;&|/])${name}(?:$|[\\s;&|])`).test(pkg.scripts?.test ?? "")
		);
	} catch {
		return false;
	}
}

// Only the tables that name dependencies: "pytest" in a linter's list says nothing about what runs the tests.
function pyprojectUsesPytest(text: string): boolean {
	for (const block of text.split(/^(?=\[)/m)) {
		const header = /^\[+([^\]]+)\]/.exec(block)?.[1] ?? "";
		if (header.startsWith("tool.pytest")) return true;
		const names =
			header === "project"
				? (/^dependencies\s*=\s*\[[^\]]*\]/m.exec(block)?.[0] ?? "")
				: /depend|^tool\.(?:uv|hatch)\b/i.test(header)
					? block
					: "";
		if (/^pytest\s*=|["']pytest(?![\w-])/m.test(names)) return true;
	}
	return false;
}

// A real import, not one quoted in a string: no quote may come before it on its line.
const imports = (path: string, tools: string) =>
	new RegExp(`^[^'"\`]*(?:from\\s+|import\\s+|import\\(\\s*|require\\(\\s*)["'](?:${tools})["']`, "m").test(
		read(path),
	);
const importsNodeTest = (path: string) => imports(path, "node:test");

function defaultNodeFiles(root: string): string[] {
	try {
		return readdirSync(join(root, "test"))
			.filter((name) => name.endsWith(".test.ts"))
			.map((name) => join(root, "test", name));
	} catch {
		return [];
	}
}
// A package in a workspace can use a tool its own package.json does not name.
const testsImport = (root: string, tool: string) => defaultNodeFiles(root).some((path) => imports(path, tool));

function usesNodeTest(root: string): boolean {
	try {
		const script = JSON.parse(read(join(root, "package.json"))).scripts?.test ?? "";
		if (/(?:^|[\s;&|/])node\s+(?:\S+\s+)*--test\b/.test(script)) return true;
	} catch {
		/* An unreadable package.json says nothing either way. */
	}
	return defaultNodeFiles(root).some(importsNodeTest);
}

function usesPytest(root: string): boolean {
	if (anyExists(root, ["pytest.ini", ".pytest.ini", "conftest.py", "tests/conftest.py", "test/conftest.py"]))
		return true;
	if (pyprojectUsesPytest(read(join(root, "pyproject.toml")))) return true;
	if (/^\[(tool:)?pytest\]/m.test(read(join(root, "setup.cfg")) + read(join(root, "tox.ini")))) return true;
	if (/^\s*(?:deps\s*=\s*)?pytest\b/m.test(read(join(root, "tox.ini")))) return true;
	return ["requirements.txt", "requirements-dev.txt", "dev-requirements.txt"].some((name) =>
		/^pytest\b/m.test(read(join(root, name))),
	);
}

// Every tool this repository shows signs of using. A repository with none is treated as node:test. node:test files
// count as a sign too, or a go.mod beside them would quietly stop them running.
export function detectRunners(root: string): RunnerName[] {
	const found: RunnerName[] = [];
	if (usesNodeTest(root)) found.push("node");
	if (anyExists(root, configNames("vitest")) || usesPackage(root, "vitest") || testsImport(root, "vitest"))
		found.push("vitest");
	if (anyExists(root, configNames("jest")) || usesPackage(root, "jest") || testsImport(root, "@jest/globals"))
		found.push("jest");
	if (usesPytest(root)) found.push("pytest");
	if (existsSync(join(root, "go.mod"))) found.push("go");
	if (existsSync(join(root, "Cargo.toml"))) found.push("cargo");
	return found.length ? found : ["node"];
}

function pythonCommand(root: string): string[] {
	if (existsSync(join(root, ".venv/bin/python"))) return [join(root, ".venv/bin/python")];
	if (existsSync(join(root, "uv.lock"))) return ["uv", "run", "--quiet", "python"];
	if (existsSync(join(root, "poetry.lock"))) return ["poetry", "run", "python"];
	return ["python3"];
}

const notThisTool = (tool: string) => `If this repository does not use ${tool}, choose its tools with runner.`;

async function listing(root: string, tool: string, argv: readonly string[], okCodes = [0]): Promise<string> {
	let result: Awaited<ReturnType<typeof runProcess>>;
	try {
		result = await runProcess(argv, { cwd: root, timeoutMs: LIST_TIMEOUT_MS });
	} catch (error) {
		throw new RunnerError(
			`${tool}: could not run ${argv[0]}: ${error instanceof Error ? error.message : String(error)}. ${notThisTool(tool)}`,
		);
	}
	if (result.exitCode === null || !okCodes.includes(result.exitCode)) {
		const tail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-8).join("\n");
		throw new RunnerError(
			`${tool}: listing its tests failed with exit code ${result.exitCode}:\n${tail}\n${notThisTool(tool)}`,
		);
	}
	return result.stdout;
}

function localBin(root: string, tool: string): string {
	const bin = join(root, "node_modules/.bin", tool);
	if (!existsSync(bin))
		throw new RunnerError(
			`${tool}: ${bin} is missing; install this repository's dependencies first. ${notThisTool(tool)}`,
		);
	return bin;
}

// Patterns narrow a tool's own list: paths for file tools, exact labels for go and cargo.
async function narrowed(root: string, files: readonly string[], patterns: readonly string[]): Promise<string[]> {
	if (!patterns.length) return [...files];
	const matching = new Set(await allTestFiles(root, patterns));
	return files.filter((file) => matching.has(file));
}
const exactly = (labels: readonly string[], patterns: readonly string[]) =>
	patterns.length ? labels.filter((label) => patterns.includes(label)) : [...labels];

const rel = (root: string, path: string) => (isAbsolute(path) ? relative(root, path) : path);
const step = (
	label: string,
	argv: readonly string[],
	counted: (output: string) => boolean,
	file = true,
): SuiteStep => ({
	label,
	argv,
	requiredFile: file ? label : null,
	keyFiles: null,
	kind: "test",
	counted,
});
const number = (text: string | undefined) => Number(text ?? 0);

// counted* decide whether an exit code of 0 can be believed. It cannot if nothing ran (a test that was only skipped did
// not run) or if the tool's own summary reports a failure (a TestMain or a config can exit 0 regardless). They read
// printed text, so a test that prints a convincing summary can still fool them; the last summary line is used to make
// that take intent rather than accident.
const lastLine = (output: string, line: RegExp) => [...output.matchAll(line)].at(-1)?.[0] ?? "";
const cleanRun = (summary: string) => {
	const count = (word: string) =>
		[...summary.matchAll(new RegExp(`(\\d+) (?:${word})\\b`, "g"))].reduce((sum, m) => sum + number(m[1]), 0);
	return count("failed|errors?") === 0 && count("passed|xpassed") >= 1;
};

export const countedPytest = (output: string) =>
	!/^!+ .*\bExit: /m.test(output) &&
	cleanRun(
		lastLine(output, /^.*\b\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected)\b.* in [\d.]+s\b.*$/gm),
	);
export const countedJest = (output: string) =>
	/\b1 total/.test(lastLine(output, /^Test Suites:.*$/gm)) && cleanRun(lastLine(output, /^Tests:.*$/gm));
// vitest filters by substring, so a name inside another name runs both: exactly one file must have run.
export const countedVitest = (output: string) =>
	number(/\((\d+)\)/.exec(lastLine(output, /^\s*Test Files\s.*\(\d+\)/gm))?.[1]) === 1 &&
	cleanRun(lastLine(output, /^\s*Tests\s.*\(\d+\)/gm));
// go's "ok" says only that the binary exited 0. A parent test passes even when all its subtests skip, so a pass counts
// only on a test with no subtests under it.
export const countedGo = (output: string) => {
	if (!/^ok\s+\S+\s+\S+/m.test(output) || /\[no tests to run\]/.test(output)) return false;
	const rows = [...output.matchAll(/^( *)--- (PASS|FAIL|SKIP): \S+ \(\d+\.\d+s\)$/gm)];
	if (rows.some((row) => row[2] === "FAIL")) return false;
	return rows.some((row, index) => row[2] === "PASS" && (rows[index + 1]?.[1]?.length ?? 0) <= (row[1]?.length ?? 0));
};
const cargoResults = (output: string) => [
	...output.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/gm),
];
// Every binary that started has to finish: a test calling process::exit leaves no result line, and exit code 0.
const cargoFinished = (output: string) => {
	const results = cargoResults(output);
	return (
		(output.match(/^running \d+ tests?$/gm)?.length ?? 0) <= results.length &&
		results.every((m) => number(m[2]) === 0)
	);
};
export const countedCargo = (output: string) =>
	cargoFinished(output) && cargoResults(output).some((m) => number(m[1]) >= 1);
// In a workspace with tests elsewhere, a member that cargo says has no tests has nothing to run. All ignored still fails.
export const countedCargoMember = (output: string) =>
	countedCargo(output) ||
	(cargoFinished(output) && cargoResults(output).length > 0 && cargoResults(output).every((m) => number(m[3]) === 0));

// pytest names files from its rootdir, which can sit above the root being tested.
function fromRoot(root: string, path: string): string {
	for (let base = root; ; base = dirname(base)) {
		if (existsSync(join(base, path))) {
			const placed = relative(root, join(base, path));
			return placed.startsWith("..") ? path : placed;
		}
		if (dirname(base) === base) return path;
	}
}

// Test ids at -q; "file: count" when addopts adds another -q. A warning can hold "::" too, but is indented or has ": ".
export function pytestFiles(root: string, out: string): string[] {
	const files = new Set<string>();
	const ids = new Set<string>();
	let counts = 0;
	for (const line of out.split("\n")) {
		if (/^\s/.test(line)) continue;
		const at = line.indexOf("::");
		if (at > 0 && !line.slice(0, at).includes(": ")) {
			files.add(fromRoot(root, line.slice(0, at)));
			ids.add(line);
			continue;
		}
		const short = /^(.+): (\d+)$/.exec(line);
		if (short?.[1] && existsSync(join(root, fromRoot(root, short[1])))) {
			files.add(fromRoot(root, short[1]));
			counts += number(short[2]);
		}
	}
	const claimed = /^=*\s*(\d+)(?:\/\d+)? tests? collected/m.exec(out)?.[1];
	if (claimed !== undefined && number(claimed) !== ids.size + counts) {
		throw new RunnerError(
			`pytest: it collected ${claimed} test(s) but ${ids.size + counts} could be read from its list; addopts may change the list's format`,
		);
	}
	return [...files];
}

const NODE_TRACER = join(dirname(fileURLToPath(import.meta.url)), "node_trace", "trace.mjs");
/**
 * NODE_OPTIONS for a traced step: the tracer as an --import, kept out of node's coverage report (it is no file of the
 * project, and would move its totals), then the program's own options. NODE_OPTIONS splits on spaces and the exclusion
 * is a glob, so a tracer path with a space or a glob character is not written there and the report lists the tracer.
 * The tracer counts both of these options as its own (OWN in node_trace/trace.mjs).
 */
export function tracerNodeOptions(given: string | undefined, tracer: string = NODE_TRACER): string {
	const own = [`--import=${pathToFileURL(tracer).href}`];
	if (!/[\s*?[\]{}!]/.test(tracer)) own.push(`--test-coverage-exclude=${tracer}`);
	return [...own, given].filter(Boolean).join(" ");
}

// node:test, Jest and Vitest steps load the tracer in every node process of the run (node_trace/trace.mjs), and are
// keyed by their static closure plus what the trace saw. A step without a closure has no key and no trace.
function traced(step: SuiteStep, closure: readonly string[] | null | undefined): SuiteStep {
	if (!closure) return { ...step, keyFiles: null };
	const options = tracerNodeOptions(process.env.NODE_OPTIONS);
	return { ...step, keyFiles: null, trace: { staticFiles: closure }, env: { ...step.env, NODE_OPTIONS: options } };
}

const PYTEST_PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "pytest_plugin");
const PYTHON_KEY_FILES = [
	"pytest.ini",
	".pytest.ini",
	"pyproject.toml",
	"setup.cfg",
	"setup.py",
	"tox.ini",
	"uv.lock",
	"poetry.lock",
	"Pipfile.lock",
	"pdm.lock",
	".python-version",
];
const PYTEST_CONFIG_FILES = ["pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"];
// What a pytest file's result depends on besides what its run read: the configuration and locked dependencies, and
// every conftest.py pytest would load for it, listed even when absent, so one added later changes the key.
export function pytestStaticFiles(root: string, file: string): string[] {
	const requirements = readdirSafe(root).filter((name) => /^(?:.*-)?requirements(?:-.*)?\.txt$/.test(name));
	const conftests = ["conftest.py"];
	const parts = dirname(file)
		.split("/")
		.filter((part) => part && part !== ".");
	// pytest takes its configuration from the nearest pytest.ini, pyproject.toml, tox.ini or setup.cfg above the file,
	// read before the trace plugin loads, so each directory's are listed, as the conftest.py files are
	for (let i = 1; i <= parts.length; i++) {
		const dir = parts.slice(0, i).join("/");
		conftests.push(`${dir}/conftest.py`, ...PYTEST_CONFIG_FILES.map((name) => `${dir}/${name}`));
	}
	return [...PYTHON_KEY_FILES, ...requirements.sort(), ...conftests, file];
}
// Whether pytest may take configuration or a conftest.py from above root: root has no pytest.ini of its own (which
// would end pytest's search) and a directory above it has a file pytest reads. Those files are not keyed, so then
// nothing is.
function pytestConfigAbove(root: string): boolean {
	if (["pytest.ini", ".pytest.ini"].some((name) => existsSync(join(root, name)))) return false;
	for (let dir = dirname(resolve(root)); ; dir = dirname(dir)) {
		if ([...PYTEST_CONFIG_FILES, "conftest.py"].some((name) => existsSync(join(dir, name)))) return true;
		if (dirname(dir) === dir) return false;
	}
}
function readdirSafe(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

async function pytestSteps(root: string, patterns: readonly string[], cache: boolean): Promise<SuiteStep[]> {
	const python = pythonCommand(root);
	// Exit code 5 is pytest's "collected nothing".
	const list = (quiet: string) =>
		listing(root, "pytest", [...python, "-m", "pytest", "--collect-only", quiet, "--no-header"], [0, 5]);
	let out = await list("-q");
	// addopts = -v cancels one -q and leaves a tree of <Module> lines.
	if (/^\s*<\w+ /m.test(out)) out = await list("-qq");
	const files = pytestFiles(root, out);
	const pythonPath = [PYTEST_PLUGIN_DIR, process.env.PYTHONPATH].filter(Boolean).join(":");
	const keyable = cache && !pytestConfigAbove(root);
	return (await narrowed(root, files, patterns)).map((file) =>
		keyable
			? {
					...step(file, [...python, "-m", "pytest", "--no-header", "-p", "testpool_trace", file], countedPytest),
					keySalt: "pytest",
					env: { PYTHONPATH: pythonPath },
					trace: { staticFiles: pytestStaticFiles(root, file), python },
				}
			: step(file, [...python, "-m", "pytest", "--no-header", file], countedPytest),
	);
}

// Configuration can print before the list, so the first thing that parses wins, not the first bracket.
function listedJson<T>(tool: string, out: string): T[] {
	for (const start of out.matchAll(/^\s*\[/gm)) {
		try {
			const value = JSON.parse(out.slice(start.index, out.lastIndexOf("]") + 1));
			if (Array.isArray(value)) return value;
		} catch {
			/* Not the list; try the next line that opens a bracket. */
		}
	}
	throw new RunnerError(`${tool}: could not read its list of tests:\n${out.trim().split("\n").slice(-8).join("\n")}`);
}

const JS_KEY_FILES = [
	"package.json",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lock",
	"bun.lockb",
	".babelrc",
	".babelrc.json",
	".swcrc",
	".env",
	".env.test",
	".env.local",
	".env.test.local",
];
const JS_CONFIG_STEMS = ["jest", "vitest", "vite", "babel"];
const JS_CONFIG_FILES = [
	...JS_CONFIG_STEMS.flatMap(configNames),
	...["ts", "mts", "cts", "js", "mjs", "cjs", "json"].map((e) => `vitest.workspace.${e}`),
];

// What configures Jest and Vitest anywhere in the tree, not only at the root: a workspace or `projects` entry points
// at per-package configuration. Every config file (by name), every package.json, every file under a __mocks__
// directory (Jest applies them without an import naming them), and the paths a config or a package.json "jest" block
// names as strings: `<rootDir>/x`, or a relative path to an existing file, resolved from that file's directory.
function jsConfiguration(root: string): { configs: string[]; named: string[]; mocks: string[] } {
	const names = new Set(JS_CONFIG_FILES);
	const configs: string[] = [];
	const manifests: string[] = [];
	const mocks: string[] = [];
	walkFiles(root, (path) => {
		const rel = relative(root, path).split(sep).join("/");
		const base = rel.slice(rel.lastIndexOf("/") + 1);
		if (rel.split("/").includes("__mocks__")) mocks.push(rel);
		if (names.has(base)) configs.push(rel);
		if (base === "package.json") manifests.push(rel);
	});
	const named = new Set<string>();
	for (const file of [...configs, ...manifests]) {
		let text = read(join(root, file));
		if (file.endsWith("package.json")) {
			try {
				text = JSON.stringify(JSON.parse(text).jest ?? "");
			} catch {
				text = "";
			}
		}
		const dir = dirname(file) === "." ? "" : `${dirname(file)}/`;
		for (const m of text.matchAll(/<rootDir>\/([^"'`\s,)\]]+)/g)) named.add(`${dir}${m[1]}`);
		for (const m of text.matchAll(/["'`](\.{1,2}\/[^"'`\s]+)["'`]/g)) {
			const rel = relative(root, join(root, dir, m[1] as string))
				.split(sep)
				.join("/");
			if (!rel.startsWith("..")) named.add(rel);
		}
	}
	return { configs: configs.sort(), named: [...named].sort(), mocks: [...new Set([...mocks, ...manifests])].sort() };
}

const isJsCode = (file: string) => /\.[cm]?[jt]sx?$/.test(file);

// Jest and Vitest files keyed like node:test files: the TypeScript graph's import closure, which needs a tsconfig.json
// and is null when an import does not resolve (a moduleNameMapper alias the compiler does not know), plus the closure
// of each configuration file, the lock files and the file's snapshots. With no closure for the configuration, no key.
async function jsKeyFiles(root: string, files: readonly string[]): Promise<Map<string, string[] | null>> {
	const none = new Map(files.map((file) => [file, null]));
	if (!existsSync(join(root, "tsconfig.json"))) return none;
	const { configs, named, mocks } = jsConfiguration(root);
	const { closures } = await testsAndClosures(
		root,
		[...files, ...configs, ...named.filter((f) => isJsCode(f) && existsSync(join(root, f)))],
		async (_root, listed) => [...listed],
	);
	const shared: string[] = [...JS_KEY_FILES, ...JS_CONFIG_FILES, ...configs, ...named, ...mocks];
	for (const config of [...configs, ...named.filter((f) => isJsCode(f) && existsSync(join(root, f)))]) {
		const closure = closures.get(config);
		if (!closure) return none;
		shared.push(...closure);
	}
	return new Map(
		files.map((file) => {
			const closure = closures.get(file);
			const dir = dirname(file);
			const base = file.slice(dir.length + 1);
			const snapshot = `${dir === "." ? "" : `${dir}/`}__snapshots__/${base}.snap`;
			return [file, closure ? [...new Set([...closure, ...shared, snapshot])] : null];
		}),
	);
}

async function jestSteps(root: string, patterns: readonly string[], cache: boolean): Promise<SuiteStep[]> {
	const bin = localBin(root, "jest");
	const out = await listing(root, "jest", [bin, "--listTests", "--json"]);
	const files = listedJson<string>("jest", out).map((path) => rel(root, path));
	// --runTestsByPath takes the name literally; one worker, since testpool already runs files in parallel.
	const chosen = await narrowed(root, files, patterns);
	const keys = cache ? await jsKeyFiles(root, chosen) : null;
	return chosen.map((file) =>
		traced(
			{ ...step(file, [bin, "--ci", "--runInBand", "--runTestsByPath", file], countedJest), keySalt: "jest" },
			keys?.get(file),
		),
	);
}

async function vitestSteps(root: string, patterns: readonly string[], cache: boolean): Promise<SuiteStep[]> {
	const bin = localBin(root, "vitest");
	const out = await listing(root, "vitest", [bin, "list", "--filesOnly", "--json"]);
	const entries = listedJson<string | { file: string }>("vitest", out);
	const files = [...new Set(entries.map((entry) => rel(root, typeof entry === "string" ? entry : entry.file)))];
	const chosen = await narrowed(root, files, patterns);
	// Vitest is not keyed: its main process globs (import.meta.glob among them) in code a trace cannot tell from the
	// runner's own, and its pool processes are killed before they report what they read
	void cache;
	return chosen.map((file) => ({ ...step(file, [bin, "run", join(root, file)], countedVitest), keySalt: "vitest" }));
}

// go's own test cache keys a result on the test binary, its flags, and the files and environment variables the test
// read, so testpool lets it decide: a package it reports as "(cached)" counts as skipped. -count=1 turns it off.
export const cachedGo = (output: string) => /^ok\s+\S+\s+\(cached\)/m.test(output);

interface GoPackage {
	ImportPath: string;
	Dir?: string;
	Standard?: boolean;
	Imports?: string[];
	Deps?: string[];
	GoFiles?: string[];
	TestGoFiles?: string[];
	XTestGoFiles?: string[];
	Module?: { Main?: boolean };
}

// go's cache does not see what a process the test starts reads (`go run ../cmd/tool` in an end-to-end test). The
// labels whose test binary includes a non-standard package that imports os/exec, syscall or golang.org/x/sys, or
// calls os.StartProcess, run with -count=1 every time. All labels, when go cannot list them.
async function goStartsProcesses(root: string, labels: readonly string[]): Promise<Set<string>> {
	const all = new Set(labels);
	let out: string;
	try {
		const r = await runProcess(
			[
				"go",
				"list",
				"-test",
				"-deps",
				"-json=ImportPath,Dir,Standard,Imports,Deps,GoFiles,TestGoFiles,XTestGoFiles,Module",
				...labels,
			],
			{
				cwd: root,
				timeoutMs: LIST_TIMEOUT_MS,
			},
		);
		if (r.exitCode !== 0) return all;
		out = r.stdout;
	} catch {
		return all;
	}
	const packages: GoPackage[] = [];
	for (const chunk of out.split(/\n(?=\{)/)) {
		try {
			packages.push(JSON.parse(chunk));
		} catch {
			return all;
		}
	}
	const byPath = new Map(packages.map((p) => [p.ImportPath, p]));
	const spawns = (p: GoPackage | undefined) => {
		if (!p || p.Standard) return false;
		// cgo: C code opens files go's test cache does not log (a sqlite driver opening a fixture database)
		if ((p.Imports ?? []).some((i) => i === "os/exec" || i === "C")) return true;
		// syscall and x/sys are imported by many libraries that start nothing (go-isatty); only the project's own count
		if (p.Module?.Main !== true) return false;
		if ((p.Imports ?? []).some((i) => i === "syscall" || i.startsWith("golang.org/x/sys/"))) return true;
		const sources = [...(p.GoFiles ?? []), ...(p.TestGoFiles ?? []), ...(p.XTestGoFiles ?? [])];
		return sources.some((f) => /\bStartProcess\b/.test(read(join(p.Dir ?? "", f))));
	};
	const out2 = new Set<string>();
	for (const label of labels) {
		const dir = join(root, label);
		const pkg = packages.find((p) => p.Dir === dir && !p.ImportPath.includes(" ") && !p.ImportPath.endsWith(".test"));
		const main = pkg ? byPath.get(`${pkg.ImportPath}.test`) : undefined;
		if (!main || [main.ImportPath, ...(main.Deps ?? [])].some((d) => spawns(byPath.get(d)))) out2.add(label);
	}
	return out2;
}

async function goSteps(root: string, patterns: readonly string[], cache: boolean): Promise<SuiteStep[]> {
	const out = await listing(root, "go", [
		"go",
		"list",
		"-f",
		"{{if or .TestGoFiles .XTestGoFiles}}{{.Dir}}{{end}}",
		"./...",
	]);
	const labels = out
		.split("\n")
		.filter(Boolean)
		.map((dir) => (relative(root, dir) ? `./${relative(root, dir)}` : "."));
	const chosen = exactly(labels, patterns);
	const spawning = cache ? await goStartsProcesses(root, chosen) : new Set<string>();
	return chosen.map((label) =>
		cache && !spawning.has(label)
			? { ...step(label, ["go", "test", "-v", label], countedGo, false), cachedBy: cachedGo }
			: { ...step(label, ["go", "test", "-count=1", "-v", label], countedGo, false), unkeyed: cache },
	);
}

interface CargoPackage {
	name: string;
	manifest_path: string;
	targets: { kind: string[] }[];
}
const SKIPPED_DIRS = new Set(["node_modules", "vendor", "target", "testdata", "__pycache__"]);

const CARGO_KEY_FILES = [
	"Cargo.toml",
	"Cargo.lock",
	".cargo/config.toml",
	".cargo/config",
	"rust-toolchain",
	"rust-toolchain.toml",
];
interface CargoResolve {
	workspace_root: string;
	packages: {
		id: string;
		manifest_path: string;
		source: string | null;
		name: string;
		targets?: { src_path: string }[];
	}[];
	resolve: { nodes: { id: string; deps: { pkg: string }[] }[] } | null;
}

// Each workspace member's key: every file git sees (tracked, or untracked and not ignored) under the directories of the
// local packages it depends on, with dev and build dependencies, plus the workspace's lock and configuration files.
// Registry and git dependencies are pinned by Cargo.lock. Null for all when cargo cannot resolve offline or git cannot list.
async function cargoKeyFiles(root: string, names: readonly string[]): Promise<Map<string, string[] | null>> {
	const none = new Map(names.map((name) => [name, null]));
	let meta: CargoResolve;
	try {
		const out = await runProcess(["cargo", "metadata", "--format-version", "1", "--offline"], {
			cwd: root,
			timeoutMs: LIST_TIMEOUT_MS,
		});
		if (out.exitCode !== 0) return none;
		meta = JSON.parse(out.stdout) as CargoResolve;
	} catch {
		return none;
	}
	// a workspace whose root, and so its Cargo.lock, sits above --root: the lock this run would read is not keyed
	if (!meta.resolve || realpathSync(meta.workspace_root) !== realpathSync(root)) return none;
	// an [env] table in any cargo configuration this run reads can hand a test a path to anything
	// written as a table, a dotted key (env.X = ...) or an inline table (env = { ... })
	if (cargoConfigs(root).some((file) => /^\s*(?:\[\s*env\s*[\].]|env\s*[.=])/m.test(read(file)))) return none;
	const byId = new Map(meta.packages.map((pkg) => [pkg.id, pkg]));
	const deps = new Map(meta.resolve.nodes.map((node) => [node.id, node.deps.map((dep) => dep.pkg)]));
	const git = (...args: string[]) => runProcess(["git", "-C", root, ...args], { timeoutMs: LIST_TIMEOUT_MS });
	// tracked, untracked, and ignored too (generated fixtures), except build output
	const [listed, ignored, staged] = await Promise.all([
		git("ls-files", "-z", "-co", "--exclude-standard"),
		git("ls-files", "-z", "-o", "-i", "--exclude-standard"),
		git("ls-files", "-z", "-s"),
	]);
	if (listed.exitCode !== 0 || ignored.exitCode !== 0 || staged.exitCode !== 0) return none;
	const built = (file: string) => file.split("/").some((part) => part === "target" || part === "node_modules");
	const files = [
		...listed.stdout.split("\0").filter(Boolean),
		...ignored.stdout
			.split("\0")
			.filter(Boolean)
			.filter((f) => !built(f)),
	];
	// git lists a submodule as one entry, none of its files
	const submodules = staged.stdout
		.split("\0")
		.filter((entry) => entry.startsWith("160000 "))
		.map((entry) => entry.slice(entry.indexOf("\t") + 1));
	const keys = new Map<string, string[] | null>();
	for (const name of names) {
		const start = meta.packages.find((pkg) => pkg.name === name && pkg.source === null);
		if (!start) {
			keys.set(name, null);
			continue;
		}
		const dirs = new Set<string>();
		const seen = new Set([start.id]);
		const todo = [start.id];
		while (todo.length) {
			const id = todo.pop() as string;
			const pkg = byId.get(id);
			if (!pkg || pkg.source !== null) continue;
			dirs.add(
				relative(realpathSync(root), realpathSync(dirname(pkg.manifest_path)))
					.split(sep)
					.join("/"),
			);
			for (const next of deps.get(id) ?? []) {
				if (seen.has(next)) continue;
				seen.add(next);
				todo.push(next);
			}
		}
		// a path dependency outside --root: git here cannot list its files
		if ([...dirs].some((dir) => dir === ".." || dir.startsWith("../") || isAbsolute(dir))) {
			keys.set(name, null);
			continue;
		}
		// every file in the repository counts for every member: a test can reach any of them (a sibling member's data,
		// shared fixtures) from current_dir() or a located workspace root without any path that looks like it leaves its
		// crate. An edit anywhere reruns every member
		const mine = files;
		// what this member compiles: its own packages' files, which the checks below read for paths leaving the crate
		const own = files.filter((file) =>
			[...dirs].some((dir) => dir === "" || file === dir || file.startsWith(`${dir}/`)),
		);
		// a symlink is keyed by where it points and, inside the repository, its target's files are keyed too; one that
		// leads out of the repository (or nowhere) is not
		const realRoot = realpathSync(root);
		const leavesRoot = (f: string) => {
			if (!lstatSync(join(root, f), { throwIfNoEntry: false })?.isSymbolicLink()) return false;
			try {
				const to = relative(realRoot, realpathSync(join(root, f)));
				return to === ".." || to.startsWith(`..${sep}`) || isAbsolute(to);
			} catch {
				return true;
			}
		};
		const link = mine.find(leavesRoot);
		if (link) {
			keys.set(name, null);
			continue;
		}
		const outside = [...seen]
			.map((id) => byId.get(id))
			.filter((pkg) => pkg?.source === null)
			.flatMap((pkg) =>
				(pkg?.targets ?? []).map((t) => ({ dir: dirname(pkg?.manifest_path ?? ""), src: t.src_path })),
			)
			.find(({ dir, src }) => relative(dir, src).startsWith(".."));
		const why = outside
			? `${outside.src} is a target outside its package`
			: cargoUnkeyable(root, [...dirs], own, submodules);
		keys.set(name, why ? null : [...CARGO_KEY_FILES, ...mine]);
	}
	return keys;
}

// The configuration files cargo reads when run in root: .cargo/config(.toml) in root and every directory above it,
// and in CARGO_HOME.
function cargoConfigs(root: string): string[] {
	const dirs: string[] = [];
	for (let dir = resolve(root); ; dir = dirname(dir)) {
		dirs.push(join(dir, ".cargo"));
		if (dirname(dir) === dir) break;
	}
	dirs.push(process.env.CARGO_HOME ?? join(homedir(), ".cargo"));
	return dirs.flatMap((dir) => [join(dir, "config"), join(dir, "config.toml")]);
}

// What a crate can read that its files do not show: a build script (it may read anything), an include_str!,
// include_bytes! or include! whose argument is not a plain literal, a string literal leaving the crate ("../"), as an
// include or a test reading a fixture elsewhere would, and a crate inside a git submodule. Any of these: no key.
function cargoUnkeyable(
	root: string,
	dirs: readonly string[],
	files: readonly string[],
	submodules: readonly string[],
): string | null {
	for (const dir of dirs) {
		if (submodules.some((sub) => dir === sub || dir.startsWith(`${sub}/`))) return `${dir} is in a submodule`;
		const manifest = read(join(root, dir, "Cargo.toml"));
		if (existsSync(join(root, dir, "build.rs")) || /^\s*build\s*=/m.test(manifest))
			return `${dir} has a build script`;
	}
	for (const file of files) {
		if (!file.endsWith(".rs")) continue;
		const text = read(join(root, file));
		if (/\binclude(?:_str|_bytes)?!\s*\(\s*[^"\s]/.test(text)) return `${file} includes a computed path`;
		// a ".." path segment anywhere in a literal ("../x", "./../x", "/../x", ".."), or a step up from the crate's own
		// directory, may leave the crate
		if (/(?:"|[/\\])\.\.(?:[/\\]|")/.test(text)) return `${file} names a path outside its directory`;
		if (/CARGO_MANIFEST_DIR/.test(text) && /\.(?:parent|ancestors)\s*\(|\.pop\s*\(/.test(text))
			return `${file} steps up from its crate's directory`;
	}
	return null;
}

async function cargoSteps(
	root: string,
	patterns: readonly string[],
	covered: string[],
	cache: boolean,
): Promise<SuiteStep[]> {
	const out = await listing(root, "cargo", ["cargo", "metadata", "--no-deps", "--format-version", "1"]);
	const packages = (JSON.parse(out) as { packages: CargoPackage[] }).packages.filter((pkg) =>
		`${dirname(pkg.manifest_path)}${sep}`.startsWith(`${root}${sep}`),
	);
	covered.push(...packages.map((pkg) => dirname(pkg.manifest_path)));
	// Reading the source only decides whether "no tests" can be believed; every package still runs.
	const counted = packages.length > 1 && packages.some(cargoPackageHasTests) ? countedCargoMember : countedCargo;
	const names = packages.map((pkg) => pkg.name);
	const chosen = exactly(names, patterns);
	const keys = cache ? await cargoKeyFiles(root, chosen) : null;
	return chosen.map((name) => ({
		...step(name, ["cargo", "test", "-p", name], counted, false),
		keyFiles: keys?.get(name) ?? null,
		keySalt: "cargo",
	}));
}

function walkFiles(dir: string, visit: (path: string) => void): void {
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isFile()) visit(path);
		else if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED_DIRS.has(entry.name))
			walkFiles(path, visit);
	}
}

function cargoPackageHasTests(pkg: CargoPackage): boolean {
	if (pkg.targets.some((target) => target.kind.includes("test"))) return true;
	let found = false;
	walkFiles(dirname(pkg.manifest_path), (path) => {
		if (!found && path.endsWith(".rs")) found = /#\[\s*[\w:]*\s*test|cfg\(test\)/.test(read(path));
	});
	return found;
}

// go ./... stops at a nested module and cargo's list leaves out excluded crates, so say what was not reached. Named
// whichever tools ran: a Go service under a node repository is not reached either.
function uncovered(root: string, cargoDirs: readonly string[]): string[] {
	const names = new Set<string>();
	walkFiles(root, (path) => {
		const dir = dirname(path);
		if (dir === root) return;
		if (path.endsWith(`${sep}go.mod`) || (path.endsWith(`${sep}Cargo.toml`) && !cargoDirs.includes(dir)))
			names.add(relative(root, dir));
	});
	return [...names].sort();
}

export interface Discovered {
	runners: RunnerName[];
	steps: SuiteStep[];
	// Directories holding a go module or cargo package that this run does not reach.
	notCovered: string[];
}

const DEFAULT_NODE_GLOB = "test/*.test.ts";
const importsOtherTool = (path: string) => imports(path, "vitest|@jest/globals|mocha|ava");

// Beside another tool, which files are node's. Not one that tool listed, nor one written for another tool. With Jest or
// Vitest present a file that merely imports nothing may be left out by their configuration, so it has to say node:test;
// beside pytest, go or cargo nobody else would run it, so it is node's. Naming node asks for all that nobody else took.
async function nodeSteps(
	root: string,
	patterns: readonly string[],
	dependencies: boolean,
	beside?: { claimed: ReadonlySet<string>; named: boolean; configured: boolean },
): Promise<SuiteStep[]> {
	const wanted = patterns.length ? patterns : [DEFAULT_NODE_GLOB];
	if (!beside) return nativeTestSteps(root, wanted, { dependencies });
	const files = (await allTestFiles(root, wanted)).filter((file) => {
		if (!/\.[cm]?[jt]sx?$/.test(file) || beside.claimed.has(file)) return false;
		const path = join(root, file);
		return beside.named || importsNodeTest(path) || (!beside.configured && !importsOtherTool(path));
	});
	if (!files.length) return [];
	const steps = await nativeTestSteps(root, files, { dependencies });
	if (steps.length !== files.length)
		throw new RunnerError(`suite: could not select ${files.join(", ")} as node tests`);
	return steps;
}

export async function discoverSteps(
	root: string,
	patterns: readonly string[],
	// cache: give every tool's steps what lets a later run skip them (keys, traces, go's own cache); off by default,
	// so a caller that must run everything (remote verify) gets exactly what would run. full: still record, but go's
	// cache stays off, since it is go that would skip.
	options: { runners?: readonly RunnerName[]; dependencies?: boolean; cache?: boolean; full?: boolean } = {},
): Promise<Discovered> {
	const named = Boolean(options.runners?.length);
	const chosen = named ? [...new Set(options.runners)] : detectRunners(root);
	// The tools report real paths, so a symlinked root has to be compared as one.
	const real = realpathSync(root);
	const cargoDirs: string[] = [];
	const others = chosen.filter((runner) => runner !== "node");
	const otherLists = await Promise.all(
		others.map((runner) => {
			const cache = options.cache === true;
			if (runner === "pytest") return pytestSteps(real, patterns, cache);
			if (runner === "jest") return jestSteps(real, patterns, cache);
			if (runner === "vitest") return vitestSteps(real, patterns, cache);
			if (runner === "go") return goSteps(real, patterns, cache && options.full !== true);
			return cargoSteps(real, patterns, cargoDirs, cache);
		}),
	);
	const hasNode = chosen.includes("node");
	const nodeList =
		hasNode || (!named && others.length)
			? await nodeSteps(
					root,
					patterns,
					options.dependencies ?? false,
					others.length
						? {
								claimed: new Set(otherLists.flat().flatMap((step) => step.requiredFile ?? [])),
								named: hasNode && named,
								configured: others.includes("jest") || others.includes("vitest"),
							}
						: undefined,
				)
			: [];
	if (options.cache) for (const [i, s] of nodeList.entries()) nodeList[i] = traced(s, s.keyFiles);
	// node detected but every file taken by another tool: those files ran, so it is not a tool that listed nothing.
	const withNode = nodeList.length > 0 || (hasNode && (named || !others.length));
	const runners: RunnerName[] = withNode ? ["node", ...others] : others;
	const lists = withNode ? [nodeList, ...otherLists] : otherLists;
	const counts = new Map<string, number>();
	for (const step of lists.flat()) counts.set(step.label, (counts.get(step.label) ?? 0) + 1);
	const steps = lists.flatMap((list, index) =>
		list.map((step) =>
			(counts.get(step.label) ?? 0) > 1 && runners[index] !== "node"
				? { ...step, label: `${step.label} [${runners[index]}]` }
				: step,
		),
	);
	if (steps.length) {
		if (!patterns.length) {
			const silent = runners.filter((_, index) => !lists[index]?.length);
			if (silent.length)
				throw new RunnerError(
					`suite: ${silent.join(", ")} listed no tests, so part of this repository would not run; choose its tools with runner`,
				);
		}
		for (const pattern of patterns) {
			const files = new Set(await allTestFiles(real, [pattern]));
			if (!steps.some((step) => step.label === pattern || files.has(step.requiredFile ?? step.label)))
				throw new RunnerError(`suite: ${pattern} matched no test of ${runners.join(", ")}; nothing ran`);
		}
	}
	return { runners, steps, notCovered: uncovered(real, cargoDirs) };
}

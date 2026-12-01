import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createScanner, isCallExpression, isStringLiteral, type Node, SyntaxKind } from "typescript/unstable/ast";
import { API, type Project, type Snapshot } from "typescript/unstable/sync";
import { isFileSync } from "../core/fs.ts";
import { parseJsonText } from "../core/python_text.ts";

// What the graph reads besides compiler sources and existence probes; dep_graph_cache.ts keys on these too.
export const METADATA_FILES = ["tsconfig.json", "package.json", "package-lock.json", "docs/code_index.txt"];
export const DEP_GRAPH_CONFIG_DIRECTORIES = ["rules/config", "adhoc_jobs/config"];

export const CODE = /\.[cm]?[jt]sx?$/;
// `path` relative to `base`, with forward slashes; null when it is outside base.
function within(base: string, path: string): string | null {
	const local = relative(base, path).replaceAll("\\", "/");
	return isAbsolute(local) || local === ".." || local.startsWith("../") ? null : local;
}

const PATH_LITERAL = /\.[a-z0-9]{1,12}$/i;
const SLICE_CAP = 12;

// Tokens that can end an expression: a `/` after one divides, anywhere else it opens a regular expression.
const EXPRESSION_END = new Set([
	SyntaxKind.Identifier,
	SyntaxKind.StringLiteral,
	SyntaxKind.NumericLiteral,
	SyntaxKind.BigIntLiteral,
	SyntaxKind.NoSubstitutionTemplateLiteral,
	SyntaxKind.TemplateTail,
	SyntaxKind.RegularExpressionLiteral,
	SyntaxKind.CloseParenToken,
	SyntaxKind.CloseBracketToken,
	SyntaxKind.CloseBraceToken,
	SyntaxKind.ThisKeyword,
	SyntaxKind.TrueKeyword,
	SyntaxKind.FalseKeyword,
	SyntaxKind.NullKeyword,
]);

// The token stream of a JS file, rescanned where only the parser would know: a `}` that closes a `${` resumes the
// template, and a `/` in operand position is a regular expression. Null when a template is left open, since the
// tokens after it cannot be trusted.
function scriptTokens(text: string): [SyntaxKind, string][] | null {
	const scanner = createScanner(true, undefined, text);
	const tokens: [SyntaxKind, string][] = [];
	const braces: boolean[] = []; // true: the brace is a template substitution
	let previous = SyntaxKind.Unknown;
	for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
		if (kind === SyntaxKind.OpenBraceToken) braces.push(false);
		else if (kind === SyntaxKind.TemplateHead) braces.push(true);
		else if (kind === SyntaxKind.CloseBraceToken && braces.pop()) {
			kind = scanner.reScanTemplateToken(false);
			if (kind === SyntaxKind.TemplateMiddle) braces.push(true);
		} else if (
			(kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
			!EXPRESSION_END.has(previous)
		)
			kind = scanner.reScanSlashToken();
		tokens.push([kind, scanner.getTokenValue()]);
		previous = kind;
	}
	return braces.includes(true) ? null : tokens;
}

function stringConstants(node: Node): string[] {
	if (isStringLiteral(node)) return [node.text];
	const values: string[] = [];
	node.forEachChild((child) => {
		values.push(...stringConstants(child));
	});
	return values;
}

// The pinned TypeScript compiler resolves native imports (including aliases and .js -> .ts).
// No regex-based parsing, Python process, remote service or persistent compiler daemon survives close().
export class NativeGraph {
	readonly root: string;
	private readonly realRoot: string;
	private readonly realPaths = new Map<string, string | null>();
	private readonly api: API;
	private readonly snapshot: Snapshot;
	private readonly project: Project;
	private readonly configurationComplete: boolean;
	private readonly metadata = new Set<string>();
	private readonly edgeCache = new Map<string, Set<string>>();
	private readonly parsed = new Map<string, boolean>();
	private readonly neighbors = new Map<string, string[]>();
	// Every file-existence answer the closures used; a persisted closure is valid only while all still hold.
	private readonly probes = new Map<string, boolean>();
	private closed = false;

	constructor(root: string) {
		this.root = realpathSync(root);
		this.realRoot = this.root;
		const config = join(this.root, "tsconfig.json");
		if (!isFileSync(config)) throw new Error("native dependency graph requires tsconfig.json");
		let configData: unknown;
		try {
			configData = parseJsonText(readFileSync(config, "utf8"));
		} catch {
			/* Compiler can read JSONC, but dependency-key provenance is not complete yet. */
		}
		// Extended and referenced project configs need additional key inputs. Until those are enumerated,
		// keep import inspection available but disable cache and quick-filter trust for this graph.
		this.configurationComplete =
			configData !== null &&
			typeof configData === "object" &&
			!Array.isArray(configData) &&
			!Object.hasOwn(configData, "extends") &&
			!Object.hasOwn(configData, "references");
		this.api = new API({ cwd: this.root });
		try {
			this.snapshot = this.api.updateSnapshot({ openProjects: [config] });
			const project = this.snapshot.getProject(config);
			if (!project) throw new Error("native dependency graph could not load the TypeScript project");
			this.project = project;
		} catch (error) {
			this.api.close();
			throw error;
		}
		for (const path of METADATA_FILES) {
			if (isFileSync(join(this.root, path))) this.metadata.add(path);
		}
		for (const directory of DEP_GRAPH_CONFIG_DIRECTORIES) {
			try {
				for (const file of readdirSync(join(this.root, directory))) {
					const path = `${directory}/${file}`;
					if (/\.(json|tsv)$/.test(file) && isFileSync(join(this.root, path))) this.metadata.add(path);
				}
			} catch {
				/* A checkout without runtime config contributes no shared config files. */
			}
		}
		try {
			for (const line of readFileSync(join(this.root, "docs/code_index.txt"), "utf8").split(/\r?\n/)) {
				const separator = line.indexOf(": ");
				if (separator < 0 || !/ @[0-9a-f]+ L\d+$/.test(line)) continue;
				const fields = line.slice(separator + 2).split(" | ");
				if (
					!fields[0]?.startsWith("F:") ||
					!fields[1]?.startsWith("R:") ||
					!fields[2]?.startsWith("A:") ||
					!fields[3]?.startsWith("S:")
				)
					continue;
				this.neighbors.set(
					line.slice(0, separator),
					fields[1]
						.slice(2)
						.split(",")
						.map((path) => path.trim())
						.filter((path) => path && path !== "-"),
				);
			}
		} catch {
			/* Index annotations are optional; source imports are not. */
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		try {
			this.snapshot.dispose();
		} finally {
			this.api.close();
		}
	}

	private localPath(path: string): string | null {
		const local = within(this.root, resolve(path));
		if (local !== null && !local.split("/").includes("node_modules")) return local;
		// A workspace package reached through node_modules/ (a symlink) is local code under another name.
		let real = this.realPaths.get(path);
		if (real === undefined) {
			try {
				real = realpathSync(path);
			} catch {
				real = null;
			}
			this.realPaths.set(path, real);
		}
		const resolved = real === null ? null : within(this.realRoot, real);
		return resolved !== null && !resolved.split("/").includes("node_modules") ? resolved : null;
	}

	// A bare specifier from a file the compiler does not resolve for us: a node builtin or an installed package is
	// outside the closure; a workspace package is local code; anything else (a path alias, a package not installed)
	// is unknown, and the file's closure untrusted.
	private bareEdge(absolute: string, specifier: string): string | null | "external" {
		if (specifier.startsWith("node:") || isBuiltin(specifier)) return "external";
		const parts = specifier.split("/");
		const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
		for (let dir = dirname(absolute); ; dir = dirname(dir)) {
			const candidate = join(dir, "node_modules", name);
			if (existsSync(candidate)) {
				let real: string;
				try {
					real = realpathSync(candidate);
				} catch {
					return null;
				}
				const local = within(this.realRoot, real);
				if (local === null || local.split("/").includes("node_modules")) return "external";
				return null; // a workspace package: its files are not followed here, so the closure is not trusted
			}
			if (dirname(dir) === dir) return null;
		}
	}

	private exists(path: string): boolean {
		const previous = this.probes.get(path);
		if (previous !== undefined) return previous;
		const found = isFileSync(join(this.root, path));
		this.probes.set(path, found);
		return found;
	}

	probed(): [string, boolean][] {
		return [...this.probes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("native dependency graph is closed");
	}

	edges(file: string): ReadonlySet<string> {
		this.assertOpen();
		const previous = this.edgeCache.get(file);
		if (previous) return previous;
		const edges = new Set<string>();
		this.edgeCache.set(file, edges);
		const absolute = resolve(this.root, file);
		const source = this.project.program.getSourceFile(absolute);
		if (!source) {
			this.parsed.set(file, this.scriptEdges(file, absolute, edges));
			return edges;
		}
		let valid =
			this.project.program.getSyntacticDiagnostics(absolute).length === 0 &&
			this.project.program.getConfigFileParsingDiagnostics().length === 0;
		for (const specifier of source.imports) {
			if (!isStringLiteral(specifier) || specifier.text.startsWith("node:")) continue;
			const symbol = this.project.checker.getSymbolAtLocation(specifier);
			if (!symbol?.declarations.length) {
				valid = false;
				continue;
			}
			for (const declaration of symbol.declarations) {
				const node = declaration.resolve();
				if (!node) {
					valid = false;
					continue;
				}
				const path = this.localPath(node.getSourceFile().fileName);
				if (path && path !== file) edges.add(path);
			}
		}
		const candidates = new Set<string>();
		function scan(node: Node): void {
			if (isStringLiteral(node)) candidates.add(node.text);
			if (isCallExpression(node)) {
				const constants = stringConstants(node);
				if (constants.length <= SLICE_CAP) {
					for (let start = 0; start < constants.length; start++) {
						for (let end = start + 1; end <= constants.length; end++)
							candidates.add(constants.slice(start, end).join("/"));
					}
				}
			}
			node.forEachChild(scan);
		}
		scan(source);
		this.literalEdges(file, absolute, candidates, edges);
		this.parsed.set(file, valid);
		return edges;
	}

	// String literals naming an existing local file, relative to the file or to the root, are dependencies. The event
	// stream named from outside test/ is not: those literals join a caller's root (t83: 27 src files, 188/245 steps),
	// and every export appends to it. Under test/ the edge stays, since test/session_brief_lib.ts copies the real one.
	private literalEdges(file: string, absolute: string, candidates: Iterable<string>, edges: Set<string>): void {
		const dropStream = !file.startsWith("test/");
		for (const candidate of candidates) {
			if (!PATH_LITERAL.test(candidate) || /[\r\n]/.test(candidate)) continue;
			for (const base of [dirname(absolute), this.root]) {
				const path = this.localPath(resolve(base, candidate));
				if (dropStream && path === "logs/log.jsonl") continue;
				if (path && path !== file && this.exists(path)) edges.add(path);
			}
		}
	}

	// A JS file outside the TypeScript program (a .mjs fixture a test names by path): the compiler's scanner reads its
	// import specifiers, as preProcessFile did before TypeScript 7. A relative specifier naming no local file, or an
	// import()/require() of a computed specifier, leaves the file unparsed, so the closure stays untrusted.
	private scriptEdges(file: string, absolute: string, edges: Set<string>): boolean {
		let text: string;
		try {
			text = readFileSync(absolute, "utf8");
		} catch {
			return false;
		}
		const tokens = scriptTokens(text);
		const specifiers: string[] = [];
		const strings: string[] = [];
		let valid = tokens !== null;
		let previous = SyntaxKind.Unknown;
		let previousText = "";
		let callArgument = false;
		for (const [kind, value] of tokens ?? []) {
			const literal = kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral;
			if (literal) {
				strings.push(value);
				if (callArgument || previous === SyntaxKind.FromKeyword || previous === SyntaxKind.ImportKeyword)
					specifiers.push(value);
			} else if (callArgument) valid = false;
			callArgument =
				kind === SyntaxKind.OpenParenToken &&
				(previous === SyntaxKind.ImportKeyword ||
					previous === SyntaxKind.RequireKeyword || // the scanner's kind for `require`
					(previous === SyntaxKind.Identifier && previousText === "require"));
			previous = kind;
			previousText = kind === SyntaxKind.Identifier ? value : "";
		}
		for (const specifier of specifiers) {
			if (!/^\.{0,2}\//.test(specifier)) {
				if (this.bareEdge(absolute, specifier) !== "external") valid = false;
				continue;
			}
			const path = this.localPath(resolve(dirname(absolute), specifier));
			if (path && this.exists(path)) {
				if (path !== file) edges.add(path);
			} else valid = false;
		}
		this.literalEdges(file, absolute, strings, edges);
		return valid;
	}

	closure(file: string): string[] {
		this.assertOpen();
		if (!this.exists(file)) return [];
		const seen = new Set([file]);
		const pending = [file];
		while (pending.length) {
			const current = pending.pop();
			if (current === undefined || !CODE.test(current)) continue;
			for (const edge of this.edges(current))
				if (!seen.has(edge)) {
					seen.add(edge);
					pending.push(edge);
				}
		}
		for (const member of [...seen]) {
			for (const neighbor of this.neighbors.get(member) ?? []) {
				const path = this.localPath(resolve(this.root, neighbor));
				if (path && this.exists(path)) seen.add(path);
			}
		}
		return [...new Set([...seen, ...this.metadata])].sort();
	}

	closureFiles(file: string): string[] | null {
		const files = this.closure(file);
		if (!files.length || !this.configurationComplete) return null;
		for (const path of files)
			if (CODE.test(path)) {
				this.edges(path);
				if (!this.parsed.get(path)) return null;
			}
		return files;
	}

	affected(tests: readonly string[], changed: readonly string[]): Set<string> {
		const changes = new Set(changed);
		return new Set(
			tests.filter((test) => {
				const closure = this.closureFiles(test);
				return closure === null || closure.some((path) => changes.has(path));
			}),
		);
	}
}

// ---------------------------------------------------------------- tests that read the whole tree (t36)

// The declaration of tests whose reads the import closure misses (they walk a directory or a whole program).
export const TREE_KEY_TESTS_FILE = "adhoc_jobs/config/tree_key_tests.json";
export const TREE_KEY_ROOTS = ["src", "test", ...DEP_GRAPH_CONFIG_DIRECTORIES];

// The test paths root's tree_key_tests.json declares; a tree without the file declares none, an unreadable one throws.
export function treeKeyTests(root: string): Set<string> {
	const file = join(root, TREE_KEY_TESTS_FILE);
	if (!isFileSync(file)) return new Set();
	const doc = parseJsonText(readFileSync(file, "utf8")) as { tests?: { value?: { path?: unknown }[] } };
	const rows = doc.tests?.value;
	if (!Array.isArray(rows)) throw new Error(`${TREE_KEY_TESTS_FILE}: tests.value is not a list`);
	return new Set(rows.map((r) => r.path).filter((p): p is string => typeof p === "string"));
}

// The declared paths that are not files under root: a typo there silently keys nothing, so the landing says them.
export function missingTreeKeyTests(root: string, declared: ReadonlySet<string>): string[] {
	return [...declared].filter((p) => !isFileSync(join(root, p))).sort();
}

// The whole-tree key of root: every tracked file under TREE_KEY_ROOTS plus the metadata files present, sorted;
// null when git cannot list them (then the step has no key and runs).
export function treeKeyFiles(root: string): string[] | null {
	const r = spawnSync("git", ["-C", root, "ls-files", "-z", "--", ...TREE_KEY_ROOTS], { encoding: "utf8" });
	if (r.status !== 0) return null;
	const listed = r.stdout.split("\0").filter(Boolean);
	const meta = [...METADATA_FILES, TREE_KEY_TESTS_FILE].filter((f) => isFileSync(join(root, f)));
	return [...new Set([...listed, ...meta])].sort();
}

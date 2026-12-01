import { basename, dirname, join, relative, sep } from "node:path";
import { lstatSync, readlinkSync, realpath } from "./recorded_fs.ts";

// Ports of the POSIX path and shell-word helpers registry.py relies on: shlex.split(),
// os.path.expandvars(), os.path.expanduser(), os.path.normpath() and os.path.join().

export class ShlexError extends Error {}

const SHLEX_SPACE = " \t\r\n";

// shlex.split(text) in POSIX mode with comments disabled. Throws ShlexError where Python raises ValueError.
export function shlexSplit(text: string): string[] {
	const tokens: string[] = [];
	let token = "";
	let quoted = false;
	let state: "space" | "word" | "'" | '"' | "escape" = "space";
	let escaped: "word" | '"' = "word";
	for (const character of text) {
		if (state === "space" || state === "word") {
			if (SHLEX_SPACE.includes(character)) {
				if (state === "word") {
					tokens.push(token);
					token = "";
					quoted = false;
				}
				state = "space";
			} else if (character === "\\") {
				escaped = "word";
				state = "escape";
			} else if (character === "'" || character === '"') {
				quoted = true;
				state = character;
			} else {
				token += character;
				state = "word";
			}
		} else if (state === "'" || state === '"') {
			if (character === state) state = "word";
			else if (state === '"' && character === "\\") {
				escaped = '"';
				state = "escape";
			} else token += character;
		} else {
			if (escaped === '"' && character !== '"' && character !== "\\") token += "\\";
			token += character;
			state = escaped;
		}
	}
	if (state === "'" || state === '"') throw new ShlexError("No closing quotation");
	if (state === "escape") throw new ShlexError("No escaped character");
	if (token || quoted) tokens.push(token);
	return tokens;
}

export type Environment = Readonly<Record<string, string | undefined>>;

// os.path.expandvars: $name and ${name} with ASCII word names; unknown variables are left unchanged.
export function expandVars(path: string, env: Environment): string {
	if (!path.includes("$")) return path;
	return path.replace(/\$([A-Za-z0-9_]+|\{[^}]*\})/g, (whole, name: string) => {
		const key = name.startsWith("{") ? name.slice(1, -1) : name;
		const value = Object.hasOwn(env, key) ? env[key] : undefined;
		return value === undefined ? whole : value;
	});
}

// os.path.expanduser for "~" and "~/...": uses HOME, falling back to the given account home.
// "~user" forms are left unchanged; Python would consult the password database.
export function expandUser(path: string, home: string, env: Environment): string {
	if (!path.startsWith("~")) return path;
	const slash = path.indexOf("/", 1);
	const end = slash < 0 ? path.length : slash;
	if (end !== 1) return path;
	const userHome = (env.HOME ?? home).replace(/\/+$/, "");
	return userHome + path.slice(end) || "/";
}

export function normPath(path: string): string {
	if (!path) return ".";
	const initial = path.startsWith("/") ? (path.startsWith("//") && !path.startsWith("///") ? 2 : 1) : 0;
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (!part || part === ".") continue;
		if (part !== ".." || (!initial && !parts.length) || parts.at(-1) === "..") parts.push(part);
		else if (parts.length) parts.pop();
	}
	return "/".repeat(initial) + parts.join("/") || ".";
}

// os.path.join(base, *parts): a part that starts with "/" discards everything before it, nothing is normalized. Node's
// join keeps an absolute part under the base (join("/r", "/abs") is "/r/abs"), which is why the check path may not
// call it with anything but relative literals (a test lists the calls with the compiler).
export function pathJoinLikePython(base: string, ...parts: string[]): string {
	let out = base;
	for (const path of parts) {
		if (path.startsWith("/")) out = path;
		else out = !out || out.endsWith("/") ? out + path : `${out}/${path}`;
	}
	return out;
}

// registry.py tilde(): a plain string prefix test, without a path-boundary check.
export function tildePath(path: string, home: string): string {
	return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

// Path.resolve(strict=False): resolve the longest existing prefix, append the rest lexically.
export async function resolvePath(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(await resolvePath(parent), basename(path));
	}
}

// PurePath.relative_to(): lexical, part-wise; null where Python raises ValueError.
export function relativeTo(path: string, base: string): string | null {
	if (path === base) return ".";
	const prefix = base.endsWith(sep) ? base : base + sep;
	return path.startsWith(prefix) ? relative(base, path) : null;
}

// pathlib `root / path`: an absolute path replaces the root.
export function underRoot(root: string, path: string): string {
	return path.startsWith("/") ? path : join(root, path);
}

// os.path.realpath(filename) (strict=False), CPython 3.14's posixpath algorithm: components are resolved one at a
// time, a symlink's text is pushed back and resolved in turn, and a component that cannot be lstat'ed is kept as
// written, so a link through a missing directory and back with ".." still resolves where Python's does.
export function pythonRealpath(filename: string, cwd: string = process.cwd()): string {
	const rest: (string | null)[] = filename.split("/").reverse();
	let partCount = rest.length;
	let path = filename.startsWith("/") ? "/" : cwd;
	const seen = new Map<string, string | null>();
	while (partCount) {
		const name = rest.pop();
		if (name === null) {
			seen.set(rest.pop() ?? "", path);
			continue;
		}
		partCount--;
		if (!name || name === ".") continue;
		if (name === "..") {
			path = path.slice(0, path.lastIndexOf("/")) || "/";
			continue;
		}
		const newpath = path === "/" ? path + name : `${path}/${name}`;
		let target: string;
		try {
			if (!lstatSync(newpath).isSymbolicLink()) {
				path = newpath;
				continue;
			}
			if (seen.has(newpath)) {
				const known = seen.get(newpath);
				path = known ?? newpath; // a link still unresolved here is a loop: kept as written
				continue;
			}
			target = readlinkSync(newpath);
		} catch {
			path = newpath;
			continue;
		}
		if (target.startsWith("/")) path = "/";
		seen.set(newpath, null);
		rest.push(newpath, null);
		const parts = target.split("/").reverse();
		rest.push(...parts);
		partCount += parts.length;
	}
	return path;
}

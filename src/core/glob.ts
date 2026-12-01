import { isAbsolute, parse, resolve } from "node:path";
import { lstat, readdir, stat } from "./recorded_fs.ts";

// Python glob.glob() without recursive=True: ** is one component, not a tree walk.
function componentPattern(pattern: string): RegExp {
	let source = "";
	for (let i = 0; i < pattern.length; i++) {
		const character = pattern[i] ?? "";
		if (character === "*") source += ".*";
		else if (character === "?") source += ".";
		else if (character === "[") {
			let end = i + 1;
			if (pattern[end] === "!") end++;
			if (pattern[end] === "]") end++;
			while (end < pattern.length && pattern[end] !== "]") end++;
			if (end === pattern.length) source += "\\[";
			else {
				const negated = pattern[i + 1] === "!";
				const characters = Array.from(pattern.slice(i + (negated ? 2 : 1), end));
				let contents = "";
				for (let at = 0; at < characters.length; at++) {
					const first = characters[at] ?? "";
					const escaped = `\\u{${first.codePointAt(0)?.toString(16)}}`;
					const last = characters[at + 2];
					if (characters[at + 1] === "-" && last !== undefined) {
						if ((first.codePointAt(0) ?? 0) <= (last.codePointAt(0) ?? 0)) {
							contents += `${escaped}-\\u{${last.codePointAt(0)?.toString(16)}}`;
						}
						at += 2;
					} else contents += escaped;
				}
				source += contents ? `[${negated ? "^" : ""}${contents}]` : negated ? "." : "(?!)";
				i = end;
			}
		} else source += character.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
	}
	return new RegExp(`^${source}$`, "su");
}

export interface GlobOptions {
	recursive?: boolean;
	includeHidden?: boolean;
}

async function descendantDirectories(prefix: string, cwd: string, includeHidden: boolean): Promise<string[]> {
	const found = [prefix];
	for (let index = 0; index < found.length; index++) {
		const current = found[index] ?? "";
		try {
			for (const entry of await readdir(resolve(cwd, current), { withFileTypes: true })) {
				if (!entry.isDirectory() || (!includeHidden && entry.name.startsWith("."))) continue;
				found.push(current ? `${current}${current.endsWith("/") ? "" : "/"}${entry.name}` : entry.name);
			}
		} catch {
			/* Unreadable directories contribute no descendants. */
		}
	}
	return found;
}

export async function globPaths(pattern: string, cwd: string, options: GlobOptions = {}): Promise<string[]> {
	if (!pattern) return [];
	const root = isAbsolute(pattern) ? parse(pattern).root : "";
	const components = pattern.slice(root.length).split("/");
	const directoryOnly = components.at(-1) === "";
	if (directoryOnly) components.pop();
	let candidates = [root];
	for (const component of components) {
		const next: string[] = [];
		for (const prefix of candidates) {
			if (component === "**" && options.recursive) {
				next.push(...(await descendantDirectories(prefix, cwd, options.includeHidden ?? false)));
			} else if (/[*?[]/.test(component)) {
				let names: string[];
				try {
					names = await readdir(resolve(cwd, prefix));
				} catch {
					continue;
				}
				const matcher = componentPattern(component);
				for (const name of names) {
					if (!options.includeHidden && name.startsWith(".") && !component.startsWith(".")) continue;
					if (matcher.test(name)) next.push(prefix ? `${prefix}${prefix.endsWith("/") ? "" : "/"}${name}` : name);
				}
			} else {
				const path = prefix ? `${prefix}${prefix.endsWith("/") ? "" : "/"}${component}` : component;
				try {
					await lstat(resolve(cwd, path));
					next.push(path);
				} catch {
					/* Python glob ignores unreadable paths. */
				}
			}
		}
		candidates = next;
	}
	if (directoryOnly) {
		const directories: string[] = [];
		for (const candidate of candidates) {
			try {
				if ((await stat(resolve(cwd, candidate))).isDirectory()) {
					directories.push(candidate.endsWith("/") ? candidate : `${candidate}/`);
				}
			} catch {
				/* Missing paths do not match. */
			}
		}
		return directories;
	}
	return candidates;
}

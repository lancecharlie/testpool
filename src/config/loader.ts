import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pathJoinLikePython } from "../core/python_path.ts";
import { isJsonObject, parseJsonText, pythonDict, pythonEntries } from "../core/python_text.ts";
import { readFileSync, statSync } from "../core/recorded_fs.ts";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
// load.py's DIRS for the repository at `root`: rules/config, adhoc_jobs/config, and load.py's own directory, which is
// adhoc_jobs/config again in a repository (it differs only in the template tree), so it is listed once.
export function configDirectoriesOf(root: string): string[] {
	return [join(root, "rules/config"), join(root, "adhoc_jobs/config")];
}

export const CONFIG_DIRECTORIES = [
	fileURLToPath(new URL("../../rules/config", import.meta.url)),
	fileURLToPath(new URL("../../adhoc_jobs/config", import.meta.url)),
	fileURLToPath(new URL(".", import.meta.url)),
];

// CONFIG_DIR_OVERRIDE (one directory) is searched before the defaults: a test points a run at a fixture dispatch.json
// instead of the operator's live values. Unset, the search is CONFIG_DIRECTORIES unchanged and nothing is printed.
// It is meant for tests only, yet it sits on the production read path, so a set override is never silent (T10 rule
// 4): the first read in a process announces it on stderr, once per process.
let overrideAnnounced = false;
export function defaultConfigDirectories(
	env: NodeJS.ProcessEnv = process.env,
	announce: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): readonly string[] {
	const override = env.CONFIG_DIR_OVERRIDE;
	if (!override) return CONFIG_DIRECTORIES;
	if (!overrideAnnounced) {
		overrideAnnounced = true;
		announce(`config: CONFIG_DIR_OVERRIDE=${override}`);
	}
	return [override, ...CONFIG_DIRECTORIES];
}

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

// The top-level key a pool store writes into a JSON file it renders (tickets 06/07); it carries the marker string, not a
// {value, source} entry, so every reader of a config file goes through parseConfigText, which drops it.
export const RENDERED_KEY = "_rendered";

/** Parse a config JSON file's text; a top-level object loses its `_rendered` marker key, everything else is as parsed. */
export function parseConfigText(text: string): unknown {
	const data = parseJsonText(text);
	if (!isJsonObject(data) || !Reflect.has(data, RENDERED_KEY)) return data;
	return pythonDict(withoutRenderedKey(pythonEntries(data)));
}

/** The one place the marker key is dropped: a config file's top-level [key, value] entries without `_rendered`. */
export function withoutRenderedKey<V>(entries: readonly (readonly [string, V])[]): [string, V][] {
	return entries.filter(([key]) => key !== RENDERED_KEY).map(([key, value]) => [key, value]);
}

/** The `_rendered` marker string of the JSON file at `path`, or null when it has none (or is not a JSON object). */
export function renderedMarkerOf(path: string): string | null {
	const data = parseJsonText(readFileSync(path, "utf8"));
	if (!isJsonObject(data)) return null;
	const marker = pythonEntries(data).find(([key]) => key === RENDERED_KEY)?.[1];
	return typeof marker === "string" ? marker : null;
}

function resolveValue(value: JsonValue, base: string): JsonValue {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		if ("$pool" in value) {
			// context-infra resolves these against its tests.tsv pool store, which did not come along in this project.
			throw new ConfigError(
				`${base}: pool pointer ${JSON.stringify(value)} is not supported; write the value inline`,
			);
		}
		return pythonDict(pythonEntries(value).map(([key, nested]) => [key, resolveValue(nested, base)] as const));
	}
	// Preserve load.py's contract: pointer resolution traverses objects, not arrays.
	return value;
}

export function getConfig(reference: string, directories: readonly string[] = defaultConfigDirectories()): JsonValue {
	const separator = reference.indexOf(".");
	if (separator < 0 || separator === reference.length - 1) {
		throw new ConfigError(`config ref '${reference}' is not <file>.<key>`);
	}
	const name = reference.slice(0, separator);
	const key = reference.slice(separator + 1);
	let path: string | undefined;
	for (const directory of directories) {
		const candidate = pathJoinLikePython(directory, `${name}.json`);
		try {
			if (statSync(candidate).isFile()) {
				path = candidate;
				break;
			}
		} catch {
			/* Continue looking in the next configured directory. */
		}
	}
	if (path === undefined) throw new ConfigError(`config file ${name}.json not found in ${directories.join(", ")}`);
	let data: unknown;
	try {
		data = parseConfigText(readFileSync(path, "utf8"));
	} catch (error) {
		throw new ConfigError(`${path}: unreadable: ${String(error)}`);
	}
	if (data === null || typeof data !== "object" || Array.isArray(data) || !Object.hasOwn(data, key)) {
		throw new ConfigError(`${path}: no key '${key}'`);
	}
	const entry: unknown = Reflect.get(data, key);
	if (
		entry === null ||
		typeof entry !== "object" ||
		Array.isArray(entry) ||
		!Object.hasOwn(entry, "value") ||
		!Reflect.get(entry, "source")
	) {
		throw new ConfigError(`${path}: key '${key}' needs value and source`);
	}
	// JSON.parse guarantees that the stored value contains only JSON types.
	return resolveValue(Reflect.get(entry, "value") as JsonValue, dirname(path));
}

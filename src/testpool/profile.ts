import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { ConfigError, getConfig } from "../config/loader.ts";
import { globPaths } from "../core/glob.ts";
import { CHECKOUT_ROOT } from "../core/root.ts";

export interface SuiteProfile {
	tests: string[];
	selftests: string[];
	fixed_steps: string[];
}
const PROFILE_KEYS = ["tests", "selftests", "fixed_steps"] as const;
const DEFAULT_ROOT = CHECKOUT_ROOT;

export function profile(root: string, options: { ownOnly?: boolean; fallbackRoot?: string } = {}): SuiteProfile | null {
	let directory: string | undefined;
	for (const path of ["adhoc_jobs/config", ".claude/adhoc_jobs/config"]) {
		const candidate = join(root, path);
		try {
			if (statSync(join(candidate, "landing.json")).isFile()) {
				directory = candidate;
				break;
			}
		} catch {
			/* Try the other layout before falling back. */
		}
	}
	if (directory === undefined) {
		if (options.ownOnly) return null;
		directory = join(options.fallbackRoot ?? DEFAULT_ROOT, "adhoc_jobs/config");
	}
	const got: SuiteProfile = { tests: [], selftests: [], fixed_steps: [] };
	const errors: string[] = [];
	for (const key of PROFILE_KEYS) {
		try {
			const value = getConfig(`landing.${key}`, [directory]);
			if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string")) {
				throw new ConfigError(`${directory}: landing.${key} must be an array of strings`);
			}
			got[key] = value;
		} catch (error) {
			if (!(error instanceof ConfigError)) throw error;
			errors.push(error.message);
		}
	}
	if (options.ownOnly && errors.length === PROFILE_KEYS.length && errors.every((error) => error.includes("no key")))
		return null;
	if (errors.length)
		throw new ConfigError(
			`${errors[0]} (the suite of a library is declared in its landing.json: ${PROFILE_KEYS.join(", ")})`,
		);
	const bad = got.fixed_steps.filter((step) => !["log", "tools_index", "registry"].includes(step));
	if (bad.length)
		throw new ConfigError(
			`landing.fixed_steps in ${directory}: ${bad.join(", ")} is not one of log, tools_index, registry`,
		);
	return got;
}

export function suiteProfile(main: string, preview: string, options: { fallbackRoot?: string } = {}): SuiteProfile {
	const next = profile(preview, options);
	if (next === null) throw new ConfigError("preview suite profile unavailable");
	const previous = profile(main, { ownOnly: true });
	if (previous === null) return next;
	return {
		tests: [...new Set([...previous.tests, ...next.tests])],
		selftests: [...new Set([...previous.selftests, ...next.selftests])],
		fixed_steps: [...new Set([...previous.fixed_steps, ...next.fixed_steps])],
	};
}

export async function allTestFiles(root: string, patterns: readonly string[]): Promise<string[]> {
	const files = new Set<string>();
	for (const pattern of patterns) {
		for (const match of await globPaths(pattern, root, { recursive: true, includeHidden: true })) {
			try {
				if ((await stat(resolve(root, match))).isFile())
					files.add(relative(root, resolve(root, match)).replaceAll("\\", "/"));
			} catch {
				/* A file removed during discovery no longer contributes a test. */
			}
		}
	}
	return [...files].sort();
}

export function fileOf(label: string): string {
	return label.split("::", 1)[0] ?? label;
}

export function subjectOf(test: string): string {
	const slash = test.lastIndexOf("/");
	if (slash < 0) throw new TypeError("test subject lookup requires a directory-qualified path");
	return `${test.slice(0, slash)}/${test.slice(slash + 1 + "test_".length)}`;
}

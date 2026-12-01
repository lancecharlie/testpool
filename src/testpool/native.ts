import { existsSync } from "node:fs";
import { join } from "node:path";
import { testsAndClosures } from "./dep_graph_cache.ts";
import type { SuiteStep } from "./policy.ts";
import { allTestFiles } from "./profile.ts";

// `node --test` expands its arguments as globs, so test/[a].test.ts would run test/a.test.ts and report that file's
// result under this name; `{`  is expanded even inside a bracket, so escaping is not enough. Run such a file directly.
export function nodeTestArgv(file: string): string[] {
	return /[*?[\]{}()!+@|\\]/.test(file) ? [process.execPath, file] : [process.execPath, "--test", file];
}

async function nativeFiles(root: string, patterns: readonly string[]): Promise<string[]> {
	const files = await allTestFiles(root, patterns);
	for (const file of files)
		if (!/\.(?:[cm]?[jt]s)$/.test(file))
			throw new Error(`native suite cannot run ${file}: expected a Node.js test file`);
	return files;
}

// An explicitly native suite for migrated tests. This does not reinterpret the old Python landing profile.
export async function nativeTestSteps(
	root: string,
	patterns: readonly string[],
	options: { dependencies?: boolean } = {},
): Promise<SuiteStep[]> {
	// With dependencies, an unchanged tree reuses the stored match list (only lists nativeFiles accepted are stored).
	const { tests, closures } =
		options.dependencies && existsSync(join(root, "tsconfig.json"))
			? await testsAndClosures(root, patterns, nativeFiles)
			: { tests: await nativeFiles(root, patterns), closures: null };
	return tests.map((file) => ({
		label: file,
		argv: nodeTestArgv(file),
		requiredFile: file,
		// Missing project information or an unreadable dependency always disables skip/cache trust.
		keyFiles: closures?.get(file) ?? null,
		kind: "test",
	}));
}

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDirectorySync } from "./fs.ts";
import { pathJoinLikePython, pythonRealpath } from "./python_path.ts";

/**
 * The root of the checkout `cwd` stands in: in a linked worktree that worktree's root, not the main tree's
 * (ticket 24's semantics). Empty when `cwd` is not inside a git checkout or git cannot run; the caller picks
 * its own fallback. `env` lets a caller strip git's per-invocation variables first (rules/common.ts cleanGitEnv).
 */
/** The argv repoRoot runs; a caller that must reproduce git's own failure re-runs exactly this. */
export const TOPLEVEL_ARGV = ["git", "rev-parse", "--show-toplevel"] as const;

export function repoRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
	const p = spawnSync(TOPLEVEL_ARGV[0], ["-C", cwd, ...TOPLEVEL_ARGV.slice(1)], {
		env,
		encoding: "utf8",
		timeout: 10_000,
	});
	return p.status === 0 ? (p.stdout ?? "").trim() : "";
}

/** A `.git` file that is not a gitdir file, or one whose gitdir does not point back: a caller says what that refuses. */
export class GitDirError extends Error {}

// [gitdir or null, is the main worktree]. A .git file whose gitdir does not point back here is a cp -R copy: refused.
export function gitDirOfTree(root: string): [string | null, boolean] {
	const g = join(root, ".git");
	if (isDirectorySync(g)) return [g, true];
	if (!existsSync(g)) return [null, true];
	const txt = readFileSync(g, "utf8").trim();
	if (!txt.startsWith("gitdir:")) throw new GitDirError(`log.py: ${g} is not a gitdir file`);
	const raw = txt.slice("gitdir:".length).trim();
	const gd = isAbsolute(raw) ? raw : pythonRealpath(join(root, raw));
	const back = join(gd, "gitdir");
	const backTo = existsSync(back) ? pythonRealpath(readFileSync(back, "utf8").trim()) : null;
	if (backTo !== pythonRealpath(g))
		throw new GitDirError(
			`log.py: the .git of ${root} points to ${gd}, whose gitdir points back to ${backTo === null ? "None" : backTo}, not to this directory: this is a copy of a worktree, so its repository is not opened (to try it on the copy, set LOG_ROOT)`,
		);
	return [gd, false];
}

export function mainWorktreeOfTree(root: string): string {
	const [gd, isMain] = gitDirOfTree(root);
	if (isMain || gd === null) return root;
	const common = readFileSync(join(gd, "commondir"), "utf8").trim();
	return dirname(pythonRealpath(pathJoinLikePython(gd, common)));
}

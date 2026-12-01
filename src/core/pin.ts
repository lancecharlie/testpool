// `testpool --use VERSION ...`: run a released version, whatever this checkout has become. A release is the git tag
// vVERSION, unpacked once into its own directory, so what a caller pinned cannot move under it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export class PinError extends Error {}

const SELF_REPO = fileURLToPath(new URL("../..", import.meta.url));

export function versionsDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.TESTPOOL_VERSIONS_DIR || join(env.HOME || homedir(), ".local/share/testpool/versions");
}

function releases(repo: string): string[] {
	const tags = spawnSync("git", ["-C", repo, "tag", "--list", "v*", "--sort=version:refname"], { encoding: "utf8" });
	return tags.status === 0 ? tags.stdout.trim().split("\n").filter(Boolean) : [];
}

// The directory of a release, unpacking it the first time. Install output goes to stderr: stdout may be a protocol.
export function installedVersion(version: string, env: NodeJS.ProcessEnv = process.env): string {
	if (!/^\d+\.\d+\.\d+$/.test(version))
		throw new PinError(`--use takes an exact version such as 1.2.3, not ${version}`);
	const target = join(versionsDir(env), version);
	if (existsSync(target)) return target;
	const repo = env.TESTPOOL_SOURCE_REPO || SELF_REPO;
	const tag = `v${version}`;
	const known = releases(repo);
	if (!known.includes(tag)) throw new PinError(`no release ${version}; released: ${known.join(" ") || "none"}`);
	mkdirSync(versionsDir(env), { recursive: true });
	const work = mkdtempSync(join(versionsDir(env), `.installing-${version}-`));
	try {
		const archive = spawnSync("git", ["-C", repo, "archive", tag], { maxBuffer: 1 << 30 });
		const unpack = spawnSync("tar", ["-x", "-C", work], { input: archive.stdout });
		if (archive.status !== 0 || unpack.status !== 0) throw new PinError(`could not unpack ${tag}`);
		const npm = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: work, stdio: ["ignore", 2, 2], env });
		if (npm.status !== 0) throw new PinError(`npm ci failed for ${tag}`);
		try {
			renameSync(work, target);
		} catch (error) {
			// Another caller installed the same release first.
			if (!existsSync(target)) throw error;
		}
		return target;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

// Run the release with this process's stdio, and resolve to its exit code.
export function runVersion(directory: string, args: readonly string[]): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [join(directory, "src/cli/testpool.ts"), ...args], { stdio: "inherit" });
		for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, () => child.kill(name));
		child.on("error", reject);
		child.on("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 143)));
	});
}

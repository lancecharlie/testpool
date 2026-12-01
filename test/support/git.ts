import { spawnSync } from "node:child_process";

// git in a fixture repository; a failure throws with git's stderr (carved out of context-infra's land_fixtures.ts).
export function sh(directory: string, ...args: string[]): string {
	const done = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
	if (done.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr}`);
	return done.stdout.trim();
}

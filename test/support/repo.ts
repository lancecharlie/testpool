import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sh } from "./git.ts";
import { withHooks } from "./hooks.ts";

export { sh };

export interface RepoFixture {
	root: string;
	d: string;
	ledgerDir: string;
	env: Record<string, string>;
	put: (rel: string, text: string) => void;
	branch: (name: string, files: Record<string, string>) => void;
	cleanup: () => void;
}

// A temporary git repository on main with its own landing.json, a private ledger and private slots; the suite's config
// is read from it for as long as the fixture lives. Carved from context-infra's land_fixtures.ts.
export function setupRepo(): RepoFixture {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "suite-repo-")));
	const d = join(root, "repo");
	mkdirSync(d);
	const ledgerDir = join(root, "ledger");
	const env = {
		CHECK_LEDGER_DIR: ledgerDir,
		REMOTE_SUITE_CFG: '{"enabled": false}',
		SUITE_SLOTS_DIR: join(root, "slots"),
	};
	const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	const held = process.env.SUITE_SLOT_HELD;
	Object.assign(process.env, env);
	delete process.env.SUITE_SLOT_HELD;
	const restore = withHooks({ ruleSource: () => d });
	const put = (rel: string, text: string) => {
		const file = join(d, rel);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text, "utf8");
	};
	const ent = { source: "test fixture" };
	put(
		"adhoc_jobs/config/landing.json",
		JSON.stringify({
			tests: { value: ["tools/test_*.py"], ...ent },
			selftests: { value: [], ...ent },
			fixed_steps: { value: [], ...ent },
		}),
	);
	spawnSync("git", ["init", "-q", "-b", "main", d]);
	sh(d, "config", "user.name", "t");
	sh(d, "config", "user.email", "t@t");
	sh(d, "add", "-A");
	sh(d, "commit", "-qm", "fixture");
	return {
		root,
		d,
		ledgerDir,
		env,
		put,
		branch(name, files) {
			sh(d, "checkout", "-q", "-b", name);
			for (const [rel, text] of Object.entries(files)) put(rel, text);
			sh(d, "add", "-A");
			sh(d, "commit", "-qm", `work on ${name}`);
			sh(d, "checkout", "-q", "main");
		},
		cleanup() {
			restore();
			for (const [k, v] of Object.entries(before))
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			if (held !== undefined) process.env.SUITE_SLOT_HELD = held;
			rmSync(root, { recursive: true, force: true });
		},
	};
}

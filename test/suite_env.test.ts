import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stepEnv } from "../src/testpool/suite.ts";

// tools/test_suite_env.py: the suite's steps run without the machine's global git template. Added by the switch
// (pi survey 2026-10-28): a step tests.tsv marks hermetic=yes runs hermetic; unknown and no inherit, as in Python.

const PROBE =
	"import subprocess,tempfile,os;d=tempfile.mkdtemp();subprocess.run(['git','init','-q',d],check=True);h=os.path.join(d,'.git','hooks');print(sorted(os.listdir(h)) if os.path.isdir(h) else [])";

function globalTemplate<T>(body: (cfg: string) => T): T {
	const td = realpathSync(mkdtempSync(join(tmpdir(), "suite-env-")));
	try {
		mkdirSync(join(td, "tpl/hooks"), { recursive: true });
		writeFileSync(join(td, "tpl/hooks/pre-commit"), "#!/bin/sh\nexit 0\n");
		writeFileSync(join(td, "gitconfig"), `[init]\n\ttemplatedir = ${join(td, "tpl")}\n`);
		return body(join(td, "gitconfig"));
	} finally {
		rmSync(td, { recursive: true, force: true });
	}
}

test("StepEnv: a suite step's git init copies no hook from the global template, hermetic or not", () =>
	globalTemplate((gitconfig) => {
		for (const hermetic of [true, false]) {
			const env = stepEnv({}, hermetic);
			if (!hermetic) env.GIT_CONFIG_GLOBAL = gitconfig;
			const r = spawnSync("python3", ["-c", PROBE], { env, encoding: "utf8" });
			assert.equal(r.stdout.trim(), "[]", `hermetic=${hermetic}: ${r.stdout}${r.stderr}`);
		}
	}));

test("StepEnv: a step run outside the suite keeps the global template", () =>
	globalTemplate(async (gitconfig) => {
		const { GIT_TEMPLATE_DIR: _, ...rest } = process.env;
		const r = spawnSync("python3", ["-c", PROBE], {
			env: { ...rest, GIT_CONFIG_GLOBAL: gitconfig },
			encoding: "utf8",
		});
		assert.match(r.stdout, /pre-commit/);
	}));

test("StepEnv: hermetic drops git configuration passed through the environment as a whole set", () => {
	const names = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_PARAMETERS"];
	const saved = names.map((n) => process.env[n]);
	try {
		Object.assign(process.env, {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "user.name",
			GIT_CONFIG_VALUE_0: "ambient",
			GIT_CONFIG_PARAMETERS: "'user.email=a@b'",
		});
		const env = stepEnv();
		assert.deepEqual(
			names.filter((n) => n in env),
			[],
		);
		const r = spawnSync("git", ["config", "user.name"], { env, encoding: "utf8" });
		assert.equal(r.stderr, "");
		assert.equal(r.stdout, "");
		const kept = stepEnv({}, false);
		assert.deepEqual(
			names.map((n) => kept[n]),
			["1", "user.name", "ambient", "'user.email=a@b'"],
		);
	} finally {
		names.forEach((n, i) => {
			if (saved[i] === undefined) delete process.env[n];
			else process.env[n] = saved[i];
		});
	}
});

test("StepEnv: the suite template gives git init an empty hooks directory", () => {
	const td = realpathSync(mkdtempSync(join(tmpdir(), "suite-env-")));
	try {
		const r = spawnSync("git", ["init", "-q", td], { env: stepEnv() });
		assert.equal(r.status, 0);
		const hooks = join(td, ".git", "hooks");
		assert.ok(existsSync(hooks));
		assert.deepEqual(
			readdirSync(hooks).filter((n) => !n.endsWith(".sample")),
			[],
		);
	} finally {
		rmSync(td, { recursive: true, force: true });
	}
});

test("Hermetic: HOME, TMPDIR, XDG and git config in a fresh directory, no keys, no prompt; hermetic=no inherits", () => {
	const keep = { ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "s", MY_PATH_NOTE: "x" };
	const env = stepEnv(keep, true);
	const box = env.HOME?.replace(/\/home$/, "") ?? "";
	assert.ok(box && box !== process.env.HOME && existsSync(env.HOME ?? ""));
	for (const name of [
		"TMPDIR",
		"XDG_CONFIG_HOME",
		"XDG_CACHE_HOME",
		"XDG_DATA_HOME",
		"XDG_STATE_HOME",
		"GIT_CONFIG_GLOBAL",
	])
		assert.ok(env[name]?.startsWith(box), name);
	assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
	assert.equal(env.GIT_TERMINAL_PROMPT, "0");
	assert.equal(env.PATH, process.env.PATH);
	// the extra env of a step (its own LOG_NO_LOCAL and the like) is applied after the strip
	assert.equal(env.ANTHROPIC_API_KEY, "k");
	const stripped = stepEnv({}, true);
	for (const name of Object.keys(process.env).filter((n) =>
		/(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$)/i.test(n),
	))
		assert.equal(stripped[name], undefined, name);
	const open = stepEnv({}, false);
	assert.equal(open.HOME, process.env.HOME);
	assert.equal(open.GIT_TERMINAL_PROMPT, process.env.GIT_TERMINAL_PROMPT);
});

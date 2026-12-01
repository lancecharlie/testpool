// --version and --use against a throwaway repository of releases, so no test depends on this repository's own tags.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/core/version.ts";

const CLI = fileURLToPath(new URL("../src/cli/testpool.ts", import.meta.url));
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "testpool-version-")));
const source = join(sandbox, "source");
const versions = join(sandbox, "versions");
const ENV = {
	...process.env,
	TESTPOOL_SOURCE_REPO: source,
	TESTPOOL_VERSIONS_DIR: versions,
	TESTPOOL_STATE_DIR: join(sandbox, "state"),
	TESTPOOL_CACHE_DIR: join(sandbox, "cache"),
};
const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: ENV });
const git = (...args: string[]) =>
	assert.equal(
		spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: source }).status,
		0,
	);

function release(version: string, exitCode: number): void {
	writeFileSync(
		join(source, "src/cli/testpool.ts"),
		`process.stdout.write("release ${version} " + process.argv.slice(2).join(" ") + "\\n"); process.exitCode = ${exitCode};\n`,
	);
	git("add", "-A");
	git("commit", "-qm", version);
	git("tag", `v${version}`);
}

mkdirSync(join(source, "src/cli"), { recursive: true });
writeFileSync(join(source, "package.json"), '{"name":"fixture","version":"0.0.0","type":"module"}\n');
writeFileSync(
	join(source, "package-lock.json"),
	'{"name":"fixture","version":"0.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture","version":"0.0.0"}}}\n',
);
git("init", "-q");
release("1.0.0", 5);
release("2.0.0", 0);

describe("versions", () => {
	it("--version prints package.json's version", () => {
		const expected = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
		assert.equal(VERSION, expected);
		const p = run("--version");
		assert.equal(p.status, 0);
		assert.equal(p.stdout, `testpool ${expected}\n`);
	});

	it("package.json, its lock and the changelog's newest section name one version", () => {
		const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
		assert.equal(JSON.parse(read("package-lock.json")).version, VERSION);
		assert.equal(JSON.parse(read("package-lock.json")).packages[""].version, VERSION);
		assert.equal(/^## (\S+)/m.exec(read("CHANGELOG.md"))?.[1], VERSION);
	});

	it("--use runs that release with the arguments that follow, and passes its exit code", () => {
		const old = run("--use", "1.0.0", "suite", "--root", "x");
		assert.equal(old.status, 5, old.stderr);
		assert.equal(old.stdout, "release 1.0.0 suite --root x\n");
		const newer = run("--use=2.0.0", "logs");
		assert.equal(newer.status, 0, newer.stderr);
		assert.equal(newer.stdout, "release 2.0.0 logs\n");
	});

	it("a pinned release does not move when the source does, and leaves no install directory behind", () => {
		assert.equal(run("--use", "1.0.0").status, 5);
		release("3.0.0", 0);
		git("tag", "-f", "v1.0.0", "v3.0.0");
		assert.match(run("--use", "1.0.0").stdout, /release 1\.0\.0/);
		assert.deepEqual(
			readdirSync(versions).filter((name) => name.startsWith(".")),
			[],
		);
	});

	it("refuses an unknown or inexact version, and installs nothing", () => {
		for (const version of ["9.9.9", "1.0", "latest", "../../etc", "HEAD"]) {
			const p = run("--use", version);
			assert.equal(p.status, 2, version);
			assert.equal(p.stdout, "", version);
			assert.equal(existsSync(join(versions, version)), false, version);
		}
		assert.match(run("--use", "9.9.9").stderr, /released: v1\.0\.0 v2\.0\.0/);
		assert.match(run("--use").stderr, /needs a version/);
	});

	it("a failed install reports it and leaves nothing behind", () => {
		writeFileSync(join(source, "package-lock.json"), "not json\n");
		git("add", "-A");
		git("commit", "-qm", "broken");
		git("tag", "v4.0.0");
		const p = run("--use", "4.0.0");
		assert.equal(p.status, 2);
		assert.match(p.stderr, /npm ci failed/);
		assert.deepEqual(
			readdirSync(versions).filter((name) => name.includes("4.0.0")),
			[],
		);
	});

	it("names its version in a run's log", () => {
		const root = join(sandbox, "logged");
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(join(root, "test/a.test.ts"), 'import { test } from "node:test";\ntest("a", () => {});\n');
		writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
		const suite = JSON.parse(run("suite", "--json", "--root", root).stdout);
		assert.equal(suite.testpool_version, VERSION);
		const rows = JSON.parse(run("logs", "show", "--json", "--root", root).stdout).rows;
		assert.equal(rows[0].version, VERSION);
	});
});

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { allTestFiles, fileOf, profile, subjectOf, suiteProfile } from "../src/testpool/profile.ts";

async function writeProfile(root: string, value: Record<string, unknown>, layout = "root"): Promise<void> {
	const directory = join(root, layout === "root" ? "adhoc_jobs/config" : ".claude/adhoc_jobs/config");
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, "landing.json"),
		JSON.stringify(
			Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, { value: entry, source: "fixture-1" }])),
		),
	);
}

// Contracts: profile/suite_profile/all_test_files/subject_of/file_of in tools/testpool/suite.py.
test("suite profile reads root and claude layouts from the requested checkout", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-profile-"));
	try {
		await writeProfile(directory, { tests: ["test/*.ts"], selftests: [], fixed_steps: ["registry"] }, "claude");
		assert.deepEqual(profile(directory), { tests: ["test/*.ts"], selftests: [], fixed_steps: ["registry"] });
		await writeProfile(directory, { tests: ["other/*.ts"], selftests: [], fixed_steps: [] });
		assert.deepEqual(profile(directory)?.tests, ["other/*.ts"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("own-only profiles distinguish unadopted profiles from malformed partial profiles", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-profile-"));
	try {
		assert.equal(profile(directory, { ownOnly: true }), null);
		await writeProfile(directory, { unrelated: true });
		assert.equal(profile(directory, { ownOnly: true }), null);
		await writeProfile(directory, { tests: [] });
		assert.throws(() => profile(directory, { ownOnly: true }), /no key/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a branch may extend but cannot shrink the main tree's suite", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-profile-"));
	try {
		const main = join(directory, "main");
		const preview = join(directory, "preview");
		await writeProfile(main, {
			tests: ["test/old.ts"],
			selftests: ["tool/old.ts"],
			fixed_steps: ["log", "registry"],
		});
		await writeProfile(preview, {
			tests: ["test/new.ts", "test/old.ts"],
			selftests: [],
			fixed_steps: ["tools_index"],
		});
		assert.deepEqual(suiteProfile(main, preview), {
			tests: ["test/old.ts", "test/new.ts"],
			selftests: ["tool/old.ts"],
			fixed_steps: ["log", "registry", "tools_index"],
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("missing profiles can use an explicit fallback but invalid fixed steps cannot", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-profile-"));
	try {
		const fallback = join(directory, "fallback");
		await writeProfile(fallback, { tests: ["fixture/*.ts"], selftests: [], fixed_steps: [] });
		assert.deepEqual(profile(join(directory, "missing"), { fallbackRoot: fallback })?.tests, ["fixture/*.ts"]);
		await writeProfile(directory, { tests: [], selftests: [], fixed_steps: ["unregistered"] });
		assert.throws(() => profile(directory), /not one of log, tools_index, registry/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("test discovery includes hidden files, deduplicates overlapping globs, and supports recursive patterns without symlink cycles", async () => {
	const directory = await mkdtemp(join(tmpdir(), "context-profile-"));
	try {
		await mkdir(join(directory, "test/deep"), { recursive: true });
		await writeFile(join(directory, "test/a.ts"), "");
		await writeFile(join(directory, "test/.hidden.ts"), "");
		await writeFile(join(directory, "test/deep/b.ts"), "");
		await mkdir(join(directory, "test/fake.ts"));
		await symlink(join(directory, "test"), join(directory, "test/deep/cycle"));
		assert.deepEqual(await allTestFiles(directory, ["test/**/*.ts", "test/*.ts"]), [
			"test/.hidden.ts",
			"test/a.ts",
			"test/deep/b.ts",
		]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("labels retain their file identity across class sharding and subject lookup", () => {
	assert.equal(fileOf("test/a.ts::Case"), "test/a.ts");
	assert.equal(fileOf("test/a.ts"), "test/a.ts");
	assert.equal(subjectOf("tools/test_a.py"), "tools/a.py");
});

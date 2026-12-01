import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { logEvent } from "../core/run_log.ts";
import { errorMessage } from "../core/sync.ts";
import { pythonRound } from "../ledger/queries.ts";
import { runLocalSuite } from "../testpool/local_suite.ts";
import type { SuiteStep } from "../testpool/policy.ts";
import { discoverSteps } from "../testpool/runners.ts";
import { counted } from "../testpool/step.ts";
import { opts, suiteSteps } from "../testpool/suite.ts";
import { AwsError, down, readInstanceState, up } from "./instance.ts";
import { closeMaster, isAuto, type RemoteStep, remoteHooks, runSteps, taskCfg } from "./suite.ts";

// The machine shuts itself down this long after booting, whatever happens to this process.
export const VERIFY_KEEP_MINUTES = 240;
// Each verify has its own machine, so failed boots are remembered across them, or a retry loop would keep renting.
const COOLDOWN_TASK = "verify-boot";
const ENVIRONMENT = "__environment";
const TEST_FILE =
	/(^|\/)(__tests__\/.+\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.(py|go)|[^/]+[._](tests?|spec)\.[cm]?[jt]sx?)$/;
export const MIN_KEEP_MINUTES = 15;
// Files here are named like tests because tests use them, or belong to someone else.
const NOT_TESTS = /(^|\/)(fixtures|__fixtures__|testdata|vendor|node_modules)\//;

export class VerifyRefused extends Error {}

export interface VerifyRow {
	label: string;
	ok: boolean;
	rc: number | null;
	seconds: number;
	ran_on: "remote" | "local";
	why_local?: string;
	skipped_tests?: number;
	failure?: string[];
}

export interface VerifyFacts {
	shim: boolean;
	treeChanged: boolean;
	destroyed: boolean;
	notCovered?: readonly string[];
	unreached?: readonly string[];
	environmentRecorded?: boolean;
}

// verified means every test of the commit passed on a machine made for this run, and the machine is gone.
export function judge(
	rows: readonly VerifyRow[],
	facts: VerifyFacts,
): { ok: boolean; verified: boolean; reasons: string[] } {
	const ok = rows.length > 0 && rows.every((row) => row.ok);
	const local = rows.filter((row) => row.ran_on === "local");
	const reasons = [
		...(local.length ? [`${local.length} step(s) ran on this machine, not the clean one`] : []),
		...(facts.shim ? ["a local directory stood in for the machine"] : []),
		...(facts.treeChanged ? ["the commit or the working tree changed while steps ran on this machine"] : []),
		...(facts.destroyed ? [] : ["the machine was not destroyed"]),
		...(facts.notCovered?.length ? [`nested projects did not run: ${facts.notCovered.join(", ")}`] : []),
		...(facts.unreached?.length
			? [`${facts.unreached.length} tracked test file(s) did not run; see unreached_tests, or name them as patterns`]
			: []),
		...(facts.environmentRecorded === false ? ["the machine's versions could not be recorded"] : []),
	];
	return { ok, verified: ok && reasons.length === 0, reasons };
}

// 0 verified, 1 a step failed, 3 a machine is left behind, 4 everything passed but the result is not verified.
export function exitCodeOf(result: { ok: boolean; verified: boolean }, destroyed: boolean): number {
	if (!destroyed) return 3;
	return !result.ok ? 1 : result.verified ? 0 : 4;
}

function git(tree: string, ...args: string[]): string | null {
	const p = spawnSync("git", ["-C", tree, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
	return p.status === 0 ? p.stdout.trim() : null;
}

export function cleanCommit(tree: string): string {
	const commit = git(tree, "rev-parse", "HEAD");
	if (commit === null) throw new VerifyRefused(`remote_suite: verify needs a git repository with a commit: ${tree}`);
	const top = git(tree, "rev-parse", "--show-toplevel");
	if (top === null || realpathSync(top) !== realpathSync(tree))
		throw new VerifyRefused(`remote_suite: verify checks a whole repository, and ${tree} is inside ${top}; use that`);
	if (git(tree, "status", "--porcelain", "--untracked-files=all") !== "")
		throw new VerifyRefused(
			`remote_suite: verify checks a commit, and ${tree} has uncommitted or untracked files; commit or ignore them first`,
		);
	return commit;
}

// A file with only skipped tests ran nothing. The summary counts them as tests, so read how many passed.
// The last one: a test can print a summary of its own, and the tool's comes at the end.
const lastCount = (output: string, name: string): number | null => {
	const last = [...output.matchAll(new RegExp(`^(?:ℹ|#) ${name} (\\d+)`, "gm"))].at(-1);
	return last ? Number(last[1]) : null;
};
export function ranTests(output: string): boolean {
	const pass = lastCount(output, "pass");
	return pass === null ? counted(output) : pass >= 1;
}
const skippedIn = (output: string) => lastCount(output, "skipped") ?? 0;

// Tracked files that look like tests and belong to no step. Tools choose their files by their own rules, so anything left
// over is reported rather than assumed not to be a test.
export function unreachedTests(
	tracked: readonly string[],
	steps: readonly { label: string; requiredFile?: string | null }[],
	runners: readonly string[],
	notCovered: readonly string[],
): string[] {
	const ran = new Set(steps.flatMap((step) => [step.label, step.requiredFile ?? step.label]));
	return tracked.filter((file) => {
		if (!TEST_FILE.test(file) || NOT_TESTS.test(file) || ran.has(file)) return false;
		if (notCovered.some((dir) => file.startsWith(`${dir}/`))) return false;
		return !(file.endsWith(".go") && runners.includes("go"));
	});
}

// The commit itself, not the working tree: flags such as skip-worktree can hide a difference from git status.
function exportCommit(tree: string, commit: string): string {
	const copy = join(mkdtempSync(join(tmpdir(), "testpool-verify-")), "tree");
	const p = spawnSync("git", ["clone", "-q", "--shared", "--no-checkout", "--template=", tree, copy], {
		encoding: "utf8",
	});
	if (p.status !== 0 || git(copy, "checkout", "-q", "--detach", commit) === null) {
		rmSync(dirname(copy), { recursive: true, force: true });
		throw new VerifyRefused(`remote_suite: could not export ${commit}: ${p.stderr}`);
	}
	// For a step that falls back to this machine. Ignored by the sync, which copies files, and this is a link.
	if (existsSync(join(tree, "node_modules")) && !existsSync(join(copy, "node_modules")))
		symlinkSync(join(tree, "node_modules"), join(copy, "node_modules"));
	return copy;
}

// A git hook passes GIT_DIR and the like. Obeyed here, they would point the copy's git at the real repository.
function clearGitEnvironment(): void {
	const names = spawnSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).stdout ?? "";
	for (const name of names.split("\n")) if (name) delete process.env[name];
}

function trackedIn(copy: string): { files: string[]; submodules: string[] } {
	const p = spawnSync("git", ["-C", copy, "ls-files", "-s", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 });
	if (p.status !== 0) throw new VerifyRefused(`remote_suite: could not list the commit's files: ${p.stderr}`);
	const rows = p.stdout
		.split("\0")
		.filter(Boolean)
		.map((row) => ({ mode: row.split(" ", 1)[0], file: row.slice(row.indexOf("\t") + 1) }));
	return {
		files: rows.filter((row) => row.mode !== "160000").map((row) => row.file),
		submodules: rows.filter((row) => row.mode === "160000").map((row) => row.file),
	};
}

function dependsOnPackages(copy: string): boolean {
	const file = join(copy, "package.json");
	if (!existsSync(file) || existsSync(join(copy, "package-lock.json"))) return false;
	const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, object | undefined>;
	return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
}

const moved = (argv: readonly string[] | null, from: string, to: string): string[] =>
	(argv ?? []).map((word) => (word === from || word.startsWith(`${from}/`) ? to + word.slice(from.length) : word));

interface Planned {
	label: string;
	argv: string[];
	kind: string;
}

async function plan(tree: string, copy: string, patterns: readonly string[], tracked: ReadonlySet<string>) {
	// Patterns only add to what runs: given to every tool, they would narrow go and cargo to nothing.
	const found = await discoverSteps(tree, [], { dependencies: true });
	const extra = patterns.length
		? await discoverSteps(tree, patterns, { runners: ["node"], dependencies: true })
		: null;
	const here = found.steps.filter((step) => step.counted);
	const claimed = new Set(here.flatMap((step) => [step.label, step.requiredFile ?? step.label]));
	const real = realpathSync(tree);
	const steps = new Map<string, Planned>();
	// Its dependency cache is for this copy alone, not a project that would stay behind.
	const cacheDir = process.env.TESTPOOL_CACHE_DIR;
	process.env.TESTPOOL_CACHE_DIR = join(dirname(copy), "cache");
	const { steps: own, envs } = await suiteSteps(copy, copy, [], opts({ full: true })).finally(() => {
		if (cacheDir === undefined) delete process.env.TESTPOOL_CACHE_DIR;
		else process.env.TESTPOOL_CACHE_DIR = cacheDir;
	});
	// What the repository declares for itself joins what the tools found; either can hold a test the other does not.
	for (const step of own)
		if (!claimed.has(step.label))
			steps.set(step.label, { label: step.label, argv: step.argv ?? [], kind: step.kind });
	const nodeFound = [...found.steps, ...(extra?.steps ?? [])].filter((s) => !s.counted);
	// A test this checkout has but the commit does not is not part of what is being checked.
	for (const step of nodeFound)
		if (!steps.has(step.label) && !claimed.has(step.label) && tracked.has(step.requiredFile ?? step.label))
			steps.set(step.label, {
				label: step.label,
				argv: moved(moved(step.argv, tree, copy), real, copy),
				kind: step.kind,
			});
	return {
		runners: [...new Set([...found.runners, ...(extra?.runners ?? [])])],
		notCovered: found.notCovered,
		found: [...found.steps, ...(extra?.steps ?? [])],
		here,
		remote: [...steps.values()],
		envs,
	};
}

async function runHere(tree: string, here: SuiteStep[]): Promise<VerifyRow[]> {
	if (!here.length) return [];
	const local = await runLocalSuite(tree, here, { full: true });
	return local.steps.map((row) => ({
		label: row.label,
		ok: row.ok,
		rc: row.ok ? 0 : null,
		seconds: pythonRound(row.elapsedSeconds ?? 0, 2),
		ran_on: "local",
		why_local: "this tool does not run on rented machines yet",
		...(row.ok ? {} : { failure: row.line.split("\n").slice(-20) }),
	}));
}

export async function verify(
	tree: string,
	o: { shim: string | null; keepMinutes: number; patterns: readonly string[] },
) {
	clearGitEnvironment();
	const commit = cleanCommit(tree);
	const task = `verify-${randomBytes(4).toString("hex")}`;
	let c: ReturnType<typeof taskCfg>;
	try {
		c = { ...taskCfg(task), local_only: [] };
	} catch (error) {
		throw new VerifyRefused(`remote_suite: could not read the settings: ${errorMessage(error)}`);
	}
	const copy = exportCommit(tree, commit);
	let rented = false;
	let destroyed = true;
	let machine: { id?: string; image_id?: string; instance_type?: string; started_at?: string } = {};
	const destroy = () => {
		if (!rented || destroyed) return;
		const ip = readInstanceState(task)?.ip;
		try {
			down(c, { task });
			closeMaster(c, ip);
			destroyed = true;
		} catch (error) {
			process.stderr.write(
				`remote_suite: could not destroy ${machine.id ?? task}, which may still be costing money: ${errorMessage(error)}\n`,
			);
		}
	};
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	// Not once: a second signal must not kill this while it is still destroying the machine.
	const onSignal = () => {
		destroy();
		rmSync(dirname(copy), { recursive: true, force: true });
		process.exit(destroyed ? 130 : 3);
	};
	for (const name of signals) process.on(name, onSignal);
	const started = performance.now();
	try {
		const { files, submodules } = trackedIn(copy);
		if (dependsOnPackages(copy))
			throw new VerifyRefused(
				"remote_suite: this commit has dependencies and no package-lock.json, so a new machine cannot install them; commit one",
			);
		let planned: Awaited<ReturnType<typeof plan>>;
		try {
			planned = await plan(tree, copy, o.patterns, new Set(files));
		} catch (error) {
			throw new VerifyRefused(`remote_suite: could not list the tests: ${errorMessage(error)}`);
		}
		const { runners, found, here, remote, envs } = planned;
		// An ignored directory on this machine is not part of the commit.
		const notCovered = [
			...planned.notCovered.filter((dir) => files.some((file) => file.startsWith(`${dir}/`))),
			...submodules,
		];
		if (!remote.some((step) => step.kind === "test")) {
			throw new VerifyRefused(
				here.length
					? `remote_suite: only node:test runs on rented machines, and ${runners.join(", ")} would all run here, so a machine would add nothing; use suite`
					: "remote_suite: no tests matched; nothing ran",
			);
		}
		if (o.shim === null && (!isAuto(c) || !c.aws))
			throw new VerifyRefused(
				"remote_suite: verify needs a machine made for this run: landing.remote.host must be auto",
			);
		const unreached = unreachedTests(files, [...found, ...remote], runners, notCovered);
		const shared = {
			commit,
			runners,
			...(notCovered.length ? { not_covered: notCovered } : {}),
			...(unreached.length ? { unreached_tests: unreached } : {}),
		};
		const report = (rows: VerifyRow[], environment: string[] | null, treeChanged: boolean) => {
			for (const row of rows)
				logEvent("step", {
					label: row.label,
					verdict: "run",
					ok: row.ok,
					seconds: row.seconds,
					rc: row.rc,
					runner: row.ran_on,
				});
			const verdict = judge(rows, {
				shim: o.shim !== null,
				treeChanged,
				destroyed,
				notCovered,
				unreached,
				...(environment === null ? {} : { environmentRecorded: environment.length > 0 }),
			});
			const hours = (performance.now() - started) / 3_600_000;
			return {
				code: exitCodeOf(verdict, destroyed),
				...verdict,
				...shared,
				machine: {
					...machine,
					destroyed: rented ? destroyed : null,
					...(rented && typeof c.aws?.usd_per_hour === "number"
						? { estimated_usd: pythonRound(hours * c.aws.usd_per_hour, 4) }
						: {}),
				},
				environment: environment ?? [],
				total: rows.length,
				passed: rows.filter((row) => row.ok).length,
				failed: rows.filter((row) => !row.ok).map((row) => row.label),
				local_steps: rows.filter((row) => row.ran_on === "local").map((row) => row.label),
				skipped_tests: rows.reduce((sum, row) => sum + (row.skipped_tests ?? 0), 0),
				steps: rows,
			};
		};

		// Before renting: a failure here already means it cannot verify, so it should not cost a machine.
		const hereRows = await runHere(tree, here);
		let treeChanged = false;
		if (here.length)
			try {
				treeChanged = cleanCommit(tree) !== commit;
			} catch {
				treeChanged = true;
			}
		if (hereRows.some((row) => !row.ok)) return report(hereRows, null, treeChanged);

		if (o.shim === null) {
			rented = true;
			destroyed = false;
			let st: ReturnType<typeof up>;
			try {
				st = up(c, { keepMinutes: 0, selfDestructMinutes: o.keepMinutes, cooldownTask: COOLDOWN_TASK, task });
			} catch (error) {
				throw error instanceof AwsError ? error : new AwsError(errorMessage(error));
			}
			machine = {
				...(st?.id ? { id: st.id } : {}),
				...(st?.image_id ? { image_id: st.image_id } : {}),
				...(c.aws?.instance_type ? { instance_type: c.aws.instance_type } : {}),
				...(st?.started_at ? { started_at: st.started_at } : {}),
			};
		}
		const todo: RemoteStep[] = [
			[
				ENVIRONMENT,
				[
					"sh",
					"-c",
					`uname -srm; ${c.node} --version; ${c.python} --version; test -e /run/systemd/shutdown/scheduled && echo self-destruct set || echo self-destruct not set; true`,
				],
				undefined,
			],
			...remote.map((step): RemoteStep => [step.label, step.argv, envs.get(step.label)]),
		];
		// The test count can be anywhere in the output, so every step keeps all of it.
		const tail = remoteHooks.tail;
		remoteHooks.tail = Number.MAX_SAFE_INTEGER;
		const got = await runSteps(copy, todo, c, o.shim).finally(() => {
			remoteHooks.tail = tail;
		});
		const rows: VerifyRow[] = remote.map((step) => {
			const r = got[step.label];
			if (!r)
				return { label: step.label, ok: false, rc: null, seconds: 0, ran_on: "remote", failure: ["did not run"] };
			const text = stripVTControlCharacters(r.tail.join("\n"));
			const ok = r.ok && (step.kind !== "test" || ranTests(text));
			const skipped = step.kind === "test" ? skippedIn(text) : 0;
			return {
				label: step.label,
				ok,
				rc: r.rc,
				seconds: pythonRound(r.elapsed, 2),
				ran_on: r.here === undefined ? "remote" : "local",
				...(r.here === undefined ? {} : { why_local: r.here }),
				...(skipped ? { skipped_tests: skipped } : {}),
				...(ok
					? {}
					: {
							failure: [
								...(r.ok ? ["exit 0, but no test passed; all skipped, or none ran"] : []),
								...r.tail.slice(-20),
							],
						}),
			};
		});
		const environment = got[ENVIRONMENT];
		destroy();
		return report(
			[...rows, ...hereRows],
			environment?.ok && environment.here === undefined ? environment.tail : [],
			treeChanged,
		);
	} finally {
		destroy();
		rmSync(dirname(copy), { recursive: true, force: true });
		for (const name of signals) process.removeListener(name, onSignal);
	}
}

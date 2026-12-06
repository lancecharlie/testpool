// testpool_suite, testpool_list and testpool_remote_shared: run (or list) a repository's tests in parallel with
// node:test, pytest, Jest, Vitest, go test or cargo test, one process per file, or per package for go and cargo. By
// default a test whose inputs are unchanged since it last passed, under 14 days ago, is skipped (ARCHITECTURE.md, "One
// local suite run"). Exit codes: 0 all passed, 1 a test failed or nothing matched, 2 a contradiction in the options or
// the remote is off, 130 cancelled.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { currentCall } from "../core/call_context.ts";
import { runLogFile } from "../core/run_log.ts";
import { VERSION } from "../core/version.ts";
import { createSuiteLedger } from "../testpool/ledger.ts";
import { runLocalSuite } from "../testpool/local_suite.ts";
import { detectRunners, discoverSteps, type RunnerName } from "../testpool/runners.ts";
import { done, type Outcome } from "./outcome.ts";
import { inSlot } from "./slot.ts";

export interface SuiteArgs {
	root: string;
	runners?: readonly RunnerName[];
	globs?: readonly string[];
	jobs?: number;
	timeoutSeconds?: number;
	/** false: reuse no earlier result and record none */
	cache?: boolean;
	full?: boolean;
	/** keep results in this directory (relative to root) instead of the project's cache directory */
	ledger?: string;
	/** hold a machine-wide suite slot under this name while the tests run */
	slot?: string;
}

interface SuiteResult {
	failed: string[];
	total: number;
	skipped: number;
	steps?: readonly unknown[];
	ran?: number;
	not_cacheable?: number;
	runners?: readonly string[];
	not_covered?: readonly string[];
}

const cancelled = () => currentCall()?.signal.aborted === true;

// The one value a suite reports, as `--json` printed it.
function report(root: string, code: number, result?: object, error?: string): Outcome {
	if (error) process.stderr.write(`${error}\n`);
	return done(
		{
			testpool_version: VERSION,
			ok: code === 0,
			exit_code: code,
			root,
			...(result ?? {}),
			...(error ? { error } : {}),
			log_file: runLogFile(),
		},
		code,
	);
}

function contradiction(a: SuiteArgs): string | null {
	if (a.cache === false && a.ledger) return "suite: cache: false and a ledger contradict each other; give one";
	return null;
}

/** The test files (or packages) testpool_suite would run, and with which tools. Runs nothing. */
export async function listTests(a: Pick<SuiteArgs, "root" | "runners" | "globs">): Promise<Outcome> {
	const root = resolve(a.root);
	let found: Awaited<ReturnType<typeof discoverSteps>>;
	try {
		found = await discoverSteps(root, a.globs ?? [], {
			runners: a.runners ?? [],
			dependencies: false,
			cache: false,
			full: false,
		});
	} catch (error) {
		return report(root, 1, undefined, error instanceof Error ? error.message : String(error));
	}
	const { runners, steps, notCovered } = found;
	if (!steps.length)
		return report(
			root,
			1,
			undefined,
			`suite: no ${runners.join(", ")} tests matched; nothing ran. If they belong to another tool, choose it with runner`,
		);
	return done({
		testpool_version: VERSION,
		root,
		runners,
		...(notCovered.length ? { not_covered: notCovered } : {}),
		tests: steps.map((step) => step.label),
	});
}

/** Run a repository's tests on this machine. */
export async function runSuite(a: SuiteArgs): Promise<Outcome> {
	const root = resolve(a.root);
	const refused = contradiction(a);
	if (refused) return report(root, 2, undefined, refused);
	const run = async (): Promise<Outcome> => {
		const wantsCache = a.cache !== false;
		const { runners, steps, notCovered } = await discoverSteps(root, a.globs ?? [], {
			runners: a.runners ?? [],
			dependencies: true,
			cache: wantsCache,
			full: a.full === true,
		});
		if (notCovered.length) process.stderr.write(`suite: not covered, a separate project: ${notCovered.join(", ")}\n`);
		const reached = notCovered.length ? { not_covered: notCovered } : {};
		if (!steps.length)
			return report(
				root,
				1,
				undefined,
				`suite: no ${runners.join(", ")} tests matched; nothing ran. If they belong to another tool, choose it with runner`,
			);
		const signal = currentCall()?.signal;
		const result = await runLocalSuite(root, steps, {
			jobs: a.jobs,
			timeoutSeconds: a.timeoutSeconds,
			full: a.full === true,
			...(signal ? { signal } : {}),
			ledger: a.ledger
				? createSuiteLedger({ root, directory: a.ledger })
				: wantsCache
					? createSuiteLedger({ root })
					: undefined,
		});
		const notCacheable = wantsCache ? result.notCacheable.length : 0;
		if (notCacheable)
			process.stderr.write(
				`suite: ${notCacheable} of ${steps.length} test(s) cannot be skipped next time either${runners.some((r) => r === "node" || r === "jest" || r === "vitest") && !existsSync(join(root, "tsconfig.json")) ? ` (no tsconfig.json at ${root}, so node, Jest and Vitest imports are unknown)` : ""}: ${result.notCacheable.slice(0, 5).join(", ")}${notCacheable > 5 ? ", ..." : ""}\n`,
			);
		const { notCacheable: labels, ...rest } = result;
		const code = cancelled() ? 130 : result.failed.length ? 1 : 0;
		return report(root, code, {
			...rest,
			...(notCacheable ? { not_cacheable_tests: labels } : {}),
			runners,
			...reached,
			...(notCacheable ? { not_cacheable: notCacheable } : {}),
		});
	};
	try {
		return a.slot === undefined ? await run() : await inSlot(a.slot || "suite", run);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return report(root, cancelled() ? 130 : 1, undefined, message);
	}
}

/**
 * Share a node:test run between this machine and rented machines. COSTS MONEY; the caller has the user's consent.
 * Needs landing.remote.enabled. Rented machines load no tracer, so greens are reused only with cache or a ledger.
 */
export async function sharedSuite(a: Omit<SuiteArgs, "globs" | "timeoutSeconds" | "slot">): Promise<Outcome> {
	const root = resolve(a.root);
	const refused = contradiction(a);
	if (refused) return report(root, 2, undefined, refused);
	const named = a.runners?.length ? [...a.runners] : detectRunners(root);
	if (named.some((name) => name !== "node"))
		return report(
			root,
			2,
			undefined,
			`suite: remote runs node:test only, and this would use ${named.join(", ")}; run it here, or pass runner node`,
		);
	const [{ remoteBackend, loadRemoteCfg }, { opts, setRemote, suite, suiteSeams, suiteSteps }] = await Promise.all([
		import("../remote/suite.ts"),
		import("../testpool/suite.ts"),
	]);
	if (!loadRemoteCfg().enabled)
		return report(
			root,
			2,
			undefined,
			"suite: remote needs landing.remote.enabled: true in adhoc_jobs/config/landing.json",
		);
	const ledgerBefore = process.env.CHECK_LEDGER_DIR;
	const changedBefore = suiteSeams.changedFiles;
	// Set when this runs under node --test; passed on, it makes the steps' own node --test report ok without running.
	delete process.env.NODE_TEST_CONTEXT;
	if (a.ledger) process.env.CHECK_LEDGER_DIR = resolve(root, a.ledger);
	setRemote(remoteBackend);
	// No branch is being landed here, so nothing counts as changed; this also runs in a repository with no commit yet.
	suiteSeams.changedFiles = () => [];
	try {
		// Listed before anything can rent: a repository with nothing to run should not cost a machine.
		const { steps } = await suiteSteps(root, root, [], opts({ full: true }));
		if (!steps.some((step) => step.kind === "test"))
			return report(root, 1, undefined, "suite: no node tests matched; nothing ran");
		// a routed run keys node:test by imports alone, so it reuses earlier greens only when asked to
		const full = a.full === true || !(a.cache === true || typeof a.ledger === "string");
		const result: SuiteResult = await suite(root, root, "", "", opts({ full, ...(a.jobs ? { jobs: a.jobs } : {}) }));
		if (!result.total) return report(root, 1, result, "suite: no node tests matched; nothing ran");
		return report(root, cancelled() ? 130 : result.failed.length ? 1 : 0, result);
	} catch (error) {
		return report(root, cancelled() ? 130 : 1, undefined, error instanceof Error ? error.message : String(error));
	} finally {
		if (ledgerBefore === undefined) delete process.env.CHECK_LEDGER_DIR;
		else process.env.CHECK_LEDGER_DIR = ledgerBefore;
		suiteSeams.changedFiles = changedBefore;
	}
}

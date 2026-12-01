import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { stopAllProcesses } from "../core/process.ts";
import { runLogFile, startRunLog } from "../core/run_log.ts";
import { VERSION } from "../core/version.ts";
import { createSuiteLedger } from "../testpool/ledger.ts";
import { runLocalSuite } from "../testpool/local_suite.ts";
import { detectRunners, discoverSteps, RUNNERS, type RunnerName } from "../testpool/runners.ts";

const SUITE_HELP = `usage: suite [options] [globs ...]

Run a repository's tests in parallel with node:test, pytest, Jest, Vitest, go test or cargo test, one process per file,
or per package for go and cargo. Each tool lists its own tests; node:test defaults to test/*.test.ts.

options:
  --root PATH        the repository to test (default: the current directory)
  --jobs N           how many test files run at once (default: landing.workers)
  --timeout SECONDS  limit for each test file (default: landing.suite_timeout); not used with --remote
  --runner NAME      node, pytest, jest, vitest, go or cargo; repeat for several (default: every one this repository shows signs of using,
                     or node if none). Globs narrow a file tool's list; for go and cargo give exact packages
  --no-cache         reuse no earlier result and record none. By default a test whose inputs are unchanged since it
                     last passed, under 14 days ago, is skipped (see "what can be skipped" below)
  --cache            the default, except with --remote: there it turns reuse on, keyed by imports alone
  --ledger DIR       keep results in DIR/checks.jsonl (relative to --root) instead of this project's cache directory;
                     projects sharing DIR share results
  --full             run everything, skipping nothing; results are still recorded
  --list             print the test files that would run, and run nothing
  --json             print one JSON result on stdout; progress goes to stderr, and so do usage errors
  --remote           share the run between this machine and rented machines. COSTS MONEY: rents AWS instances. Needs
                     --yes and landing.remote.enabled: true; globs and --timeout do not apply
  --yes              agree to the cost of --remote (not needed when REMOTE_SUITE_SHIM replaces ssh with a local directory)
  -h, --help         print this help

what can be skipped:
  node:test, Jest, Vitest  their import closure from the TypeScript compiler, which needs a tsconfig.json at --root,
                     plus what the last run read through node:fs, recorded by a module loaded with NODE_OPTIONS;
                     Jest and Vitest add their configuration's closure, lock files and the file's snapshots
  pytest             what its last run read or looked for, recorded by a plugin testpool loads (-p testpool_trace),
                     with the configuration, lock files and conftest.py files
                     For both: a run that starts an untraced process (git, a shell, multiprocessing, a worker
                     thread) or lists a directory under --root cannot be traced, so that file always runs
  go                 go's own test cache decides; a package it reports as (cached) counts as skipped. A package whose
                     test binary includes project code that can start a process always runs
  cargo              every file under the local packages a member depends on, with Cargo.lock; a crate with a build
                     script, a computed include_str! path, a ".." path literal or a git submodule always runs
The key is files only: a different interpreter or toolchain version, or environment variable, is not seen (except by go).
not_cacheable counts the tests that cannot be skipped next time either, and the run says why.

--remote reuses nothing unless --cache or --ledger is given; it records results to plan later runs either way.

exit codes: 0 all passed, 1 a test failed or nothing matched, 2 usage error or the remote is off, 130 interrupted

examples:
  suite --root ~/code/api
  suite --root ~/code/api --json 'test/unit/*.test.ts'
  suite --list

environment: CHECK_LEDGER_DIR, TESTPOOL_CACHE_DIR, TESTPOOL_STATE_DIR. See also: cache --help, logs --help.
`;
// The routed suite pulls in the remote modules, so a plain local run does not load them.
async function routedSuite(
	root: string,
	o: { jobs?: number; full: boolean; ledger?: string; yes: boolean },
): Promise<{ code: number; result?: JsonResult; error?: string }> {
	const [{ remoteBackend, loadRemoteCfg }, { opts, setRemote, suite, suiteSeams, suiteSteps }] = await Promise.all([
		import("../remote/suite.ts"),
		import("../testpool/suite.ts"),
	]);
	if (!loadRemoteCfg().enabled) {
		return { code: 2, error: "suite: --remote needs landing.remote.enabled: true in adhoc_jobs/config/landing.json" };
	}
	if (!o.yes && !process.env.REMOTE_SUITE_SHIM) {
		return { code: 2, error: "suite: --remote rents AWS machines and costs money; pass --yes to agree" };
	}
	// Set when this runs under node --test; passed on, it makes the steps' own node --test report ok without running.
	delete process.env.NODE_TEST_CONTEXT;
	if (o.ledger) process.env.CHECK_LEDGER_DIR = resolve(root, o.ledger);
	setRemote(remoteBackend);
	// No branch is being landed here, so nothing counts as changed; this also runs in a repository with no commit yet.
	suiteSeams.changedFiles = () => [];
	// Listed before anything can rent: a repository with nothing to run should not cost a machine.
	const { steps } = await suiteSteps(root, root, [], opts({ full: true }));
	if (!steps.some((step) => step.kind === "test"))
		return { code: 1, error: "suite: no node tests matched; nothing ran" };
	const result = await suite(root, root, "", "", opts({ full: o.full, ...(o.jobs ? { jobs: o.jobs } : {}) }));
	if (!result.total) return { code: 1, result, error: "suite: no node tests matched; nothing ran" };
	return { code: result.failed.length ? 1 : 0, result };
}

interface JsonResult {
	failed: string[];
	total: number;
	skipped: number;
	steps?: readonly unknown[];
	ran?: number;
	not_cacheable?: number;
	runners?: readonly string[];
	not_covered?: readonly string[];
}

const withoutLabels = ({ notCacheable: _, ...rest }: Awaited<ReturnType<typeof runLocalSuite>>) => rest;

// The one object --json prints. A failed step's `line` carries the failure text.
class UsageError extends Error {}
const isRunner = (name: string): name is RunnerName => (RUNNERS as readonly string[]).includes(name);

const realStdout = process.stdout.write.bind(process.stdout);

function emitJson(root: string, code: number, result?: JsonResult, error?: string): void {
	realStdout(
		`${JSON.stringify({
			testpool_version: VERSION,
			ok: code === 0,
			exit_code: code,
			root,
			...(result ?? {}),
			...(error ? { error } : {}),
			log_file: runLogFile(),
		})}\n`,
	);
}

let suiteArgs: ReturnType<typeof parseArgs> | undefined;
try {
	suiteArgs = parseArgs({
		allowPositionals: true,
		options: {
			root: { type: "string" },
			jobs: { type: "string" },
			timeout: { type: "string" },
			full: { type: "boolean" },
			list: { type: "boolean" },
			ledger: { type: "string" },
			remote: { type: "boolean" },
			json: { type: "boolean" },
			yes: { type: "boolean" },
			runner: { type: "string", multiple: true },
			cache: { type: "boolean" },
			"no-cache": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 2;
}
if (suiteArgs) {
	if (suiteArgs.values.help) console.log(SUITE_HELP);
	else {
		const jobs = suiteArgs.values.jobs === undefined ? undefined : Number(suiteArgs.values.jobs);
		const timeout = suiteArgs.values.timeout === undefined ? undefined : Number(suiteArgs.values.timeout);
		if (jobs !== undefined && (!Number.isInteger(jobs) || jobs < 1)) {
			console.error("suite: --jobs must be a positive integer");
			process.exitCode = 2;
		} else if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
			console.error("suite: --timeout must be a finite positive number of seconds");
			process.exitCode = 2;
		} else {
			const json = suiteArgs.values.json === true;
			const runnerArgs = (suiteArgs.values.runner ?? []) as string[];
			// With --json, stdout holds the result and nothing else: whatever any layer prints goes to stderr.
			if (json) process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
			const sayLogFile = () => {
				const file = runLogFile();
				if (file) process.stderr.write(`suite: log: ${file}\n`);
			};
			const controller = new AbortController();
			const abort = () => {
				controller.abort();
				stopAllProcesses();
			};
			process.once("SIGINT", abort);
			process.once("SIGTERM", abort);
			try {
				const root = resolve(typeof suiteArgs.values.root === "string" ? suiteArgs.values.root : process.cwd());
				startRunLog("suite", process.argv.slice(2), root);
				const chosen = runnerArgs.filter(isRunner);
				const unknownRunner = runnerArgs.find((name) => !isRunner(name));
				if (unknownRunner !== undefined) {
					throw new UsageError(`suite: --runner must be one of ${RUNNERS.join(", ")}, not ${unknownRunner}`);
				}
				if (suiteArgs.values["no-cache"] && suiteArgs.values.cache === true)
					throw new UsageError("suite: --cache and --no-cache contradict each other; pass one");
				if (suiteArgs.values["no-cache"] && typeof suiteArgs.values.ledger === "string")
					throw new UsageError("suite: --no-cache and --ledger contradict each other; pass one");
				if (suiteArgs.values.remote && !suiteArgs.values.list) {
					const named = chosen.length ? chosen : detectRunners(root);
					if (named.some((name) => name !== "node")) {
						throw new UsageError(
							`suite: --remote runs node:test only, and this would use ${named.join(", ")}; run it here, or pass --runner node`,
						);
					}
				}
				if (suiteArgs.values.remote && !suiteArgs.values.list) {
					const routed = await routedSuite(root, {
						jobs,
						// a routed run keys node:test by imports alone (rented machines load no tracer), so it reuses
						// earlier greens only when asked to
						full:
							suiteArgs.values.full === true ||
							!(suiteArgs.values.cache === true || typeof suiteArgs.values.ledger === "string"),
						ledger: typeof suiteArgs.values.ledger === "string" ? suiteArgs.values.ledger : undefined,
						yes: suiteArgs.values.yes === true,
					});
					if (controller.signal.aborted) routed.code = 130;
					if (json) emitJson(root, routed.code, routed.result, routed.error);
					else {
						if (routed.error) console.error(routed.error);
						sayLogFile();
					}
					process.exitCode = routed.code;
					process.exit();
				}
				const wantsCache = suiteArgs.values["no-cache"] !== true;
				const { runners, steps, notCovered } = await discoverSteps(root, suiteArgs.positionals, {
					runners: chosen,
					dependencies: suiteArgs.values.list !== true,
					cache: wantsCache && suiteArgs.values.list !== true,
					full: suiteArgs.values.full === true,
				});
				if (notCovered.length)
					process.stderr.write(`suite: not covered, a separate project: ${notCovered.join(", ")}\n`);
				const reached = notCovered.length ? { not_covered: notCovered } : {};
				if (!steps.length) {
					const error = `suite: no ${runners.join(", ")} tests matched; nothing ran. If they belong to another tool, choose it with --runner`;
					if (json) emitJson(root, 1, undefined, error);
					else console.error(error);
					process.exitCode = 1;
				} else if (suiteArgs.values.list) {
					if (json)
						realStdout(
							`${JSON.stringify({ testpool_version: VERSION, root, runners, ...reached, tests: steps.map((step) => step.label) })}\n`,
						);
					else {
						for (const step of steps) console.log(step.label);
						console.log(`suite: discovered ${steps.length} test file(s) or package(s) for ${runners.join(", ")}`);
					}
				} else {
					const result = await runLocalSuite(root, steps, {
						jobs,
						timeoutSeconds: timeout,
						full: suiteArgs.values.full === true,
						signal: controller.signal,
						ledger:
							typeof suiteArgs.values.ledger === "string"
								? createSuiteLedger({ root, directory: suiteArgs.values.ledger })
								: wantsCache
									? createSuiteLedger({ root })
									: undefined,
					});
					const notCacheable = wantsCache ? result.notCacheable.length : 0;
					if (notCacheable)
						process.stderr.write(
							`suite: ${notCacheable} of ${steps.length} test(s) cannot be skipped next time either${runners.some((r) => r === "node" || r === "jest" || r === "vitest") && !existsSync(join(root, "tsconfig.json")) ? ` (no tsconfig.json at ${root}, so node, Jest and Vitest imports are unknown)` : ""}: ${result.notCacheable.slice(0, 5).join(", ")}${notCacheable > 5 ? ", ..." : ""}\n`,
						);
					process.exitCode = controller.signal.aborted ? 130 : result.failed.length ? 1 : 0;
					if (json)
						emitJson(root, Number(process.exitCode), {
							...withoutLabels(result),
							...(notCacheable ? { not_cacheable_tests: result.notCacheable } : {}),
							runners,
							...reached,
							...(notCacheable ? { not_cacheable: notCacheable } : {}),
						});
					else sayLogFile();
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const code = controller.signal.aborted ? 130 : error instanceof UsageError ? 2 : 1;
				if (json) emitJson(resolve(String(suiteArgs.values.root ?? process.cwd())), code, undefined, message);
				else console.error(message);
				process.exitCode = code;
			} finally {
				process.removeListener("SIGINT", abort);
				process.removeListener("SIGTERM", abort);
			}
		}
	}
}

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { getPriority, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { isFileSync } from "../core/fs.ts";
import { greenStillValid, projectCacheDir } from "../core/project_cache.ts";
import { pathJoinLikePython } from "../core/python_path.ts";
import { parseJsonText, pythonKeys, utcStamp } from "../core/python_text.ts";
import { RULE_SOURCE } from "../core/rule_source.ts";
import { logEvent } from "../core/run_log.ts";
import { errorMessage } from "../core/sync.ts";
import { pythonArgv } from "../core/tree_process.ts";
import { gitOk, landCfg, landMark, landSay, Stop } from "../landbase/base.ts";
import {
	checkRows,
	type LedgerIndex,
	type LedgerRow,
	lastElapsedIn,
	lastRowIndex,
	ledgerIndexOf,
	medianElapsedIn,
	rowKey,
} from "../ledger/queries.ts";
import { ledgerDirectory, recordCheck } from "../ledger/record.ts";
import { keyTable, stepKey } from "./cache.ts";
import { missingTreeKeyTests, TREE_KEY_TESTS_FILE, treeKeyFiles, treeKeyTests } from "./dep_graph.ts";
import { nativeTestSteps, nodeTestArgv } from "./native.ts";
import { affected } from "./policy.ts";
import { allTestFiles, fileOf, suiteProfile } from "./profile.ts";
import { scanPython } from "./python_scan.ts";
import { fleetRunners, type Runner, route, table } from "./router.ts";
import { withSlot } from "./slot.ts";
import { armsOf, counted, failureDetail, timedStep } from "./step.ts";

// Copied from context-infra's src/testpool/suite.ts without drift, tests.tsv, run log and index checks.
// tools/testpool/suite.py: the suite a landing runs on the previewed tree. Step table, ledger keys, step runner,
// keyed cache and --quick filter, ledger rows, the remote batch, the run-log row. Two requirements added by the switch
// (pi survey 2026-10-28): a step tests.tsv marks hermetic=yes runs in a hermetic environment (unknown and no inherit, as
// every step does in Python; hermetic=no is a debt that may only shrink, so it cannot be how a red step is excused), and the steps
// declared local (`landing.remote.local_only`) never go to the remote machine.

export const LEDGER_CHECK = "suite_step";
const SCRIPT_RX = /^(tools|adhoc_jobs\/[^/]+)\/[^/]+\.py$/;

const numberCfg = (reference: string): number => {
	const value = landCfg(reference);
	if (typeof value !== "number") throw new Stop(1, `${reference} must be a number`);
	return value;
};
const stringsCfg = (reference: string): string[] => {
	const value = landCfg(reference);
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
};

export type StepKind = "fixed" | "test" | "self";
export interface Step {
	label: string;
	argv: string[] | null;
	required: string | null;
	keyFiles: string[] | null;
	kind: StepKind;
}

export interface Opts {
	quick: boolean;
	full: boolean;
	jobs: number;
	// a set of test files: only those tests run (every non-test step still runs); null runs them all
	only: ReadonlySet<string> | null;
}

export const opts = (o: Partial<Opts> = {}): Opts => ({
	quick: false,
	full: false,
	jobs: numberCfg("landing.workers"),
	only: null,
	...o,
});

export interface SuiteResult {
	steps?: { label: string; verdict: string; ok: boolean; line?: string; seconds?: number; runner?: string }[];
	failed: string[];
	total: number;
	skipped: number;
	quick: number;
}

// lower_priority(): this process (and every step it starts) at `landing.nice`; never raises.
export function lowerPriority(nice = numberCfg("landing.nice")): number {
	try {
		const current = getPriority();
		if (current < nice) setPriority(nice);
		return getPriority();
	} catch {
		return -1;
	}
}

// ---------------------------------------------------------------- the ledger of this checkout

const ledgerFile = (repo: string) => pathJoinLikePython(ledgerDirectory(repo, process.env), "checks.jsonl");

// step_elapsed(): a file step by its last reading, a class or method step by the median of its last few.
export async function stepElapsed(repo: string, label: string): Promise<number | null> {
	return stepElapsedIn(await lastRowIndex(LEDGER_CHECK, ledgerFile(repo)), label);
}

// The same reading from an index already in hand: a plan reads the ledger once for all of its steps (t33).
export const stepElapsedIn = (index: LedgerIndex, label: string): number | null =>
	label.includes("::") ? medianElapsedIn(index, label) : lastElapsedIn(index, label);

// The router's two readings per step, split by the ledger row's runner (t66): rows the remote ran (runner "remote")
// cost that remote runner, every other row costs the local runner. One merged reading let a local run under six-slot
// contention (land.test.ts 318.4 s) stand for a remote step measured at 81.2 s.
export function routerTimings(
	rows: readonly LedgerRow[],
	labels: readonly string[],
	remoteName: string,
): { last: Record<string, number | null>; history: Record<string, Record<string, number | null>> } {
	const localIndex = ledgerIndexOf(rows.filter((row) => row.runner !== "remote"));
	const remoteIndex = ledgerIndexOf(rows.filter((row) => row.runner === "remote"));
	const last: Record<string, number | null> = {};
	const remote: Record<string, number | null> = {};
	for (const label of labels) {
		last[label] = stepElapsedIn(localIndex, label);
		remote[label] = stepElapsedIn(remoteIndex, label);
	}
	return { last, history: { [remoteName]: remote } };
}

async function recordStep(repo: string, input: Parameters<typeof recordCheck>[0]): Promise<void> {
	try {
		await recordCheck(input, { repo });
	} catch {
		/* a ledger write that fails must not fail a landing */
	}
}

// ---------------------------------------------------------------- step environment

let emptyTemplate: string | null = null;

// A suite step's environment. No global git template (init.templatedir's hooks cost a fixture's commit seconds).
// Hermetic (tests.tsv hermetic=yes): HOME, TMPDIR, XDG_* and git's global and system configuration in a
// fresh temporary directory, GIT_TERMINAL_PROMPT=0, and no API keys or tokens.
const KEY_RX = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$)/i;
const GIT_ENV_CONFIG_RX = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/;
export const LANDING_ENV = ["LAND_RULE_SOURCE", "CONTEXT_INFRA_TS", "CTX_RUN_ID", "LAND_TIMING"] as const;
export function stepEnv(extra: NodeJS.ProcessEnv = {}, hermetic = true): NodeJS.ProcessEnv {
	if (emptyTemplate === null) {
		emptyTemplate = mkdtempSync(join(tmpdir(), "suite_empty_git_template_"));
		mkdirSync(join(emptyTemplate, "hooks"));
	}
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TEMPLATE_DIR: emptyTemplate };
	// The enclosing landing's own controls: a test that runs a nested landing reads them as its own (rule source,
	// TS checkout, run parent, timing), and red on the outer run's paths only (t16, third line landing).
	for (const name of LANDING_ENV) delete env[name];
	if (hermetic) {
		const box = mkdtempSync(join(tmpdir(), "suite-step-"));
		for (const sub of ["home", "tmp", "config", "cache", "data", "state"]) mkdirSync(join(box, sub));
		writeFileSync(join(box, "gitconfig"), "");
		for (const name of pythonKeys(env)) if (KEY_RX.test(name)) delete env[name];
		// git configuration handed over in the environment goes as a whole set: KEY_RX alone removes GIT_CONFIG_KEY_n
		// and leaves GIT_CONFIG_COUNT, and git then refuses every command ("missing config key GIT_CONFIG_KEY_0")
		for (const name of Object.keys(env)) if (GIT_ENV_CONFIG_RX.test(name)) delete env[name];
		Object.assign(env, {
			HOME: join(box, "home"),
			TMPDIR: join(box, "tmp"),
			XDG_CONFIG_HOME: join(box, "config"),
			XDG_CACHE_HOME: join(box, "cache"),
			XDG_DATA_HOME: join(box, "data"),
			XDG_STATE_HOME: join(box, "state"),
			GIT_CONFIG_GLOBAL: join(box, "gitconfig"),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		});
	}
	return { ...env, ...extra };
}

// A step's key files without <root>/.git: in a linked worktree (every landing preview) it is a file whose gitdir line
// names the checkout's own path, new each landing, so a closure holding it (dep_graph takes the literal ".git" for a
// path) keyed on where the tree sits, not what it holds: 197 of t71's 200 steps never skipped (t75, t77).
// Null when nothing else is left: an empty key would read as "affected by nothing" under --quick.
export const isDotGit = (rel: string) => /^\.git(\/|$)/.test(rel);
export const contentKeyFiles = (files: readonly string[]) => {
	const kept = files.filter((f) => !isDotGit(f));
	return kept.length ? kept : null;
};
// A suite step's key files: a test.ts file keys on itself, a python one on its import closure (null when unscanned).
export const stepKeyFiles = (f: string, closures: Readonly<Record<string, readonly string[] | null | undefined>>) => {
	if (!f.endsWith(".py")) return [f];
	const files = closures[f];
	return files ? contentKeyFiles(files) : null;
};

// The steps of TS test files the previewed tree itself holds, keyed by their import closures there (t13c's
// nativeTestSteps, cached in dep_graph_cache), so --quick and the green cache see which src/ edits reach them.
export async function tsTreeSteps(wt: string, files: readonly string[]): Promise<Map<string, Step>> {
	if (!files.length || !isFileSync(pathJoinLikePython(wt, "tsconfig.json"))) return new Map();
	const native = await nativeTestSteps(wt, files, { dependencies: true });
	// t36: a test that walks src/ or test/ (tree_key_tests.json) reads more than its imports; its key is the whole
	// tree, so any src/test/config edit reaches it. A declared test whose tree cannot be listed has no key and runs.
	const declared = treeKeyTests(wt);
	for (const p of missingTreeKeyTests(wt, declared))
		landSay(
			`suite: ${TREE_KEY_TESTS_FILE} declares ${p}, which is not a file in the previewed tree; the row keys nothing`,
		);
	const whole = native.some((s) => declared.has(s.label)) ? treeKeyFiles(wt) : null;
	return new Map(
		native.map((s) => [
			s.label,
			{
				label: s.label,
				argv: s.argv ? [...s.argv] : null,
				required: s.label,
				keyFiles: declared.has(s.label) ? whole && [...whole] : s.keyFiles ? contentKeyFiles(s.keyFiles) : null,
				kind: "test" as const,
			},
		]),
	);
}

// The pieces runSuiteSteps reads, as one replaceable object (Python tests patched suite_steps, changed_files, remote_cfg
// and load_local.TESTS_FILE on the module).
export const suiteSeams = {
	suiteSteps: (...a: Parameters<typeof suiteSteps>) => suiteSteps(...a),
	changedFiles: (...a: Parameters<typeof changedFiles>) => changedFiles(...a),
	remoteCfg: () => remoteCfg(),
	runSuite: (...a: Parameters<typeof runSuite>) => runSuite(...a),
	// The upper bound on planning (keys and ledger lookups, before any step runs): one step's timeout.
	planCeilingSeconds: () => numberCfg("landing.suite_timeout"),
	// The planning clock in milliseconds (the tests drive it to put the overrun before or after the first ledger read).
	planNow: () => performance.now(),
};

// The steps declared to be rerun once when red (landing.retry_once).
export const retryLabels = (): string[] => stringsCfg("landing.retry_once");

// changed_files(): added, modified or renamed files of the branch since it left `base`.
export function changedFiles(repo: string, base: string, branch: string): string[] {
	return gitOk(repo, ["diff", "--name-only", "--diff-filter=AMR", "-M", `${base}...${branch}`])
		.split("\n")
		.filter(Boolean);
}

// The file a test step reads, inside the tree under test.
export const testFile = (f: string, wt: string): string => pathJoinLikePython(wt, f);

// The argv of a whole-file test step in wt: a TS test file under `node --test`, anything else under python3.
export function testArgv(py: readonly string[], f: string, wt: string): string[] {
	return f.endsWith(".ts") ? nodeTestArgv(testFile(f, wt)) : [...py, f];
}

export const BIOME_LABEL = "biome check (npm run -s check)";

// The lint-and-typecheck step of a TS tree (t36): `npm run -s check` (biome check plus tsc --noEmit) whenever wt
// holds biome.json and a package.json with a `check` script; keyed on the whole tree plus biome.json, so it runs
// on any src/test/config edit and stays cached otherwise. None for a tree without them (a Python library).
export function biomeStep(wt: string): Step | null {
	const pkg = pathJoinLikePython(wt, "package.json");
	if (!isFileSync(pathJoinLikePython(wt, "biome.json")) || !isFileSync(pkg)) return null;
	let scripts: unknown;
	try {
		scripts = (parseJsonText(readFileSync(pkg, "utf8")) as { scripts?: Record<string, unknown> }).scripts;
	} catch (error) {
		landSay(`suite: ${pkg} cannot be read (${errorMessage(error)}); the biome step runs unkeyed`);
		return {
			label: BIOME_LABEL,
			argv: ["npm", "run", "-s", "check"],
			required: "package.json",
			keyFiles: null,
			kind: "fixed",
		};
	}
	if (typeof (scripts as { check?: unknown } | undefined)?.check !== "string") return null;
	const tree = treeKeyFiles(wt);
	return {
		label: BIOME_LABEL,
		argv: ["npm", "run", "-s", "check"],
		required: "package.json",
		keyFiles: tree && [...tree, "biome.json"].sort(),
		kind: "fixed",
	};
}

// suite_steps(): the steps, the per-label env, the test files and the --self-test scripts.
export async function suiteSteps(
	repo: string,
	wt: string,
	changed: readonly string[],
	_o: Opts,
): Promise<{ steps: Step[]; envs: Map<string, NodeJS.ProcessEnv>; tests: string[]; selfs: string[] }> {
	const py = pythonArgv();
	const steps: Step[] = [];
	const envs = new Map<string, NodeJS.ProcessEnv>();
	let prof: ReturnType<typeof suiteProfile>;
	try {
		prof = suiteProfile(repo, wt, { fallbackRoot: RULE_SOURCE });
	} catch (error) {
		throw new Stop(1, errorMessage(error));
	}
	const lint = biomeStep(wt);
	if (lint) steps.push(lint);
	const tests = await allTestFiles(wt, prof.tests);
	const testSet = new Set(tests);
	const selfs = [
		...new Set([
			...changed.filter(
				(f) =>
					SCRIPT_RX.test(f) &&
					!testSet.has(f) &&
					isFileSync(pathJoinLikePython(wt, f)) &&
					readFileSync(pathJoinLikePython(wt, f), "utf8").includes("--self-test"),
			),
			...prof.selftests,
		]),
	].sort();
	const pyScripts = [...tests, ...selfs].filter((f) => f.endsWith(".py"));
	const scan = pyScripts.length ? scanPython(wt, { closures: pyScripts, classes: [], methods: [] }) : null;
	const closure = (f: string) => stepKeyFiles(f, scan?.closures ?? {});
	const inTree = await tsTreeSteps(
		wt,
		tests.filter((f) => f.endsWith(".test.ts")),
	);
	for (const f of tests)
		steps.push(
			inTree.get(f) ?? {
				label: f,
				argv: testArgv(py, f, wt),
				required: f,
				keyFiles: f.endsWith(".test.ts") ? null : closure(f),
				kind: "test",
			},
		);
	for (const f of selfs)
		steps.push({
			label: `${f} --self-test`,
			argv: [...py, f, "--self-test"],
			required: f,
			keyFiles: closure(f),
			kind: "self",
		});
	return { steps, envs, tests, selfs };
}

// ---------------------------------------------------------------- the remote machine (tools/remote_suite.py, remote_instance.py)

export interface RemoteResult {
	ok: boolean;
	line: string;
	elapsed: number;
	tail: string[];
}

export interface RemoteCfg {
	enabled: boolean;
	fallback: string;
	local_only: string[];
	speed?: unknown;
	jobs?: unknown;
	host?: string;
	aws?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export class RemoteUnreachable extends Error {
	override name = "RemoteUnreachable";
}

// What the suite needs from the remote runner: src/remote/suite.ts by default; tests replace it (setRemote).
export interface RemoteBackend {
	loadCfg(): RemoteCfg;
	runner(cfg: RemoteCfg, shim: string | null): Promise<"remote" | "local">;
	effectiveJobs(cfg: RemoteCfg, shim: string | null, jobs: number): Promise<number>;
	runSteps(
		wt: string,
		steps: readonly [string, string[], NodeJS.ProcessEnv | undefined][],
		cfg: RemoteCfg,
		shim: string | null,
		slots: number,
	): Promise<Record<string, RemoteResult>>;
	runnerName(cfg: RemoteCfg, shim: string | null): string;
	// t72: the remote machines of this landing, one cfg each (its own task); absent or [cfg]: one machine, as before
	members?(cfg: RemoteCfg, shim: string | null): RemoteCfg[];
	onRented<T>(cfg: RemoteCfg, run: () => Promise<T>): Promise<T>;
}

// The remote runner sits above this module (src/remote/suite.ts imports it), so whoever starts a suite hands it in:
// landing/merge.ts, cli/remote_suite.ts and cron/nightly_suite_run.ts do, at load. Unset, a suite runs here and says so.
let remote: RemoteBackend | null = null;
const backend = (): RemoteBackend => {
	if (!remote) throw new Stop(1, "suite: a remote step was reached with no remote backend set (setRemote)");
	return remote;
};
export function setRemote(next: RemoteBackend): () => void {
	const before = remote;
	remote = next;
	return () => {
		remote = before;
	};
}

export function remoteCfg(): RemoteCfg | null {
	if (!remote) {
		landSay("suite: no remote backend set in this process; every step runs here");
		return null;
	}
	const got = remote.loadCfg();
	return got.enabled ? got : null;
}

// ---------------------------------------------------------------- running the suite

// suite(): run_suite under a machine-wide suite slot; with the remote machine on, also under its rental. The slot
// covers this run's local share either way: the router puts local-only steps here even when the remote is on, so the
// rental alone left those steps uncounted (2026-11-01: 5 landings, 35 node --test, status read 0/2).
export async function suite(
	repo: string,
	wt: string,
	base: string,
	branch: string,
	o: Opts = opts(),
): Promise<SuiteResult> {
	const rcfg = o.quick ? null : suiteSeams.remoteCfg();
	const run = () => suiteSeams.runSuite(repo, wt, base, branch, o);
	return withSlot({ repo: RULE_SOURCE, env: process.env, say: (line) => landSay(line) }, () =>
		rcfg ? backend().onRented(rcfg, run) : run(),
	);
}

// One run of the suite; ledger rows carry $CTX_RUN_ID when the caller set one.
export const runSuite = (
	repo: string,
	wt: string,
	base: string,
	branch: string,
	o: Opts = opts(),
): Promise<SuiteResult> => runSuiteSteps(repo, wt, base, branch, o, process.env.CTX_RUN_ID || null);

type Verdict = "run" | "skip" | "quick" | "missing";

// A bounded pool: at most `n` of the started tasks run at once; results keep their order.
function stepPool(n: number) {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async <T>(task: () => Promise<T>): Promise<T> => {
		if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve));
		active++;
		try {
			return await task();
		} finally {
			active--;
			waiting.shift()?.();
		}
	};
}

export async function runSuiteSteps(
	repo: string,
	wt: string,
	base: string,
	branch: string,
	o: Opts,
	rowsRun: string | null,
): Promise<SuiteResult> {
	lowerPriority();
	const ledger = ledgerFile(repo);
	const runTs = utcStamp(Date.now());
	const changed = suiteSeams.changedFiles(repo, base, branch);
	let { steps, envs, tests, selfs } = await suiteSeams.suiteSteps(repo, wt, changed, o);
	landMark("suite: steps listed");
	const mustRun = new Set(stringsCfg("landing.must_run"));
	const quickFloor = new Set(stringsCfg("landing.quick_floor"));
	if (o.only !== null) {
		const only = o.only;
		steps = steps.filter((st) => st.kind !== "test" || only.has(fileOf(st.label)) || mustRun.has(fileOf(st.label)));
		tests = tests.filter((t) => only.has(t) || mustRun.has(t));
	}
	const rcfg = suiteSeams.remoteCfg();
	const shim = process.env.REMOTE_SUITE_SHIM || null;
	let where: "remote" | "local" = "local";
	try {
		if (rcfg && !o.quick) where = await backend().runner(rcfg, shim);
	} catch (error) {
		if (error instanceof RemoteUnreachable) throw new Stop(1, error.message);
		throw error;
	}
	const changedSet = new Set(changed);
	// The planning limit counts from here: the key table and the first ledger read (3.9 s on 2026-10-31, growing with
	// the ledger) are planning too, not only the gaps between steps (review eleven F2).
	const planCeiling = suiteSeams.planCeilingSeconds();
	const planStart = suiteSeams.planNow();
	const planSpent = () => (suiteSeams.planNow() - planStart) / 1000;
	// Planning writes nothing into the previewed tree, so one frozen table keys every step (t13d), cached across
	// landings in the repo's .claude/data/. merge.ts's renderKey stays on the default table: it writes the
	// rendered files before it keys them, and a frozen table would vouch for the bytes it saw before the write.
	const keys = steps.some((st) => st.keyFiles?.length)
		? await keyTable(wt, { frozen: true, cacheDir: join(projectCacheDir(repo), "data") })
		: null;

	// One read of the ledger for the whole plan: lastRow per step re-parsed all of checks.jsonl each time (60 MB,
	// 3.9 s a read on 2026-10-31), and a few hundred keyed steps held a landing at 100% CPU with no output (t32).
	// The same rows answer the remote router's per-step readings, split by runner (t33, t66).
	let ledgerRows: Promise<LedgerRow[]> | null = null;
	const planRows = () => {
		ledgerRows ??= checkRows(LEDGER_CHECK, ledger);
		return ledgerRows;
	};
	let ledgerIndex: Promise<LedgerIndex> | null = null;
	const planIndex = () => {
		ledgerIndex ??= planRows().then(ledgerIndexOf);
		return ledgerIndex;
	};

	const decide = async (st: Step): Promise<[Verdict, string | null]> => {
		if (st.required && !isFileSync(pathJoinLikePython(wt, st.required)))
			return ["missing", `${st.label}: FAILED, ${st.required} is absent from the previewed tree`];
		const key = st.keyFiles ? await stepKey(wt, st.keyFiles, { say: (l) => landSay(l), table: keys }) : null;
		if (mustRun.has(fileOf(st.label)) || mustRun.has(st.label.split(" (core arms")[0] ?? st.label))
			return ["run", key];
		if (o.quick && (st.kind === "test" || st.kind === "self") && !quickFloor.has(fileOf(st.label)))
			if (!affected(st.keyFiles, changedSet)) return ["quick", `${st.label}: quick: not affected`];
		if (key && !o.full) {
			const row = (await planIndex()).last.get(rowKey(st.label, key)) ?? null;
			if (row !== null && row.result === "clean" && greenStillValid(row.ts))
				return ["skip", `cached green ${st.label} ${String(row.ts)}`];
		}
		return ["run", key];
	};

	const firstRed = new Map<string, string>();
	const retry = new Set(retryLabels());
	const remoteLabels = new Set<string>();
	const fellBack = new Set<string>();
	let remoteBatch: Promise<Record<string, RemoteResult>> | null = null;

	const local = async (st: Step): Promise<[boolean, string, number]> => {
		const r = await timedStep(wt, st.label, st.argv ?? [], {
			env: stepEnv(envs.get(st.label), false),
			replaceEnv: true,
			timeoutSeconds: numberCfg("landing.suite_timeout"),
			needCount: st.kind === "test" && st.label.startsWith("tools/"),
		});
		return [r.ok, r.line, r.elapsedSeconds];
	};

	const attempt = async (st: Step): Promise<[boolean, string, number]> => {
		if (remoteLabels.has(st.label) && !fellBack.has(st.label) && remoteBatch) {
			const res = (await remoteBatch)[st.label];
			if (!res) return [false, `${st.label}: FAILED, the remote batch returned no result`, 0];
			if (res.ok && st.kind === "test" && st.label.startsWith("tools/") && !counted(res.tail.join("\n")))
				return [false, `${st.label}: FAILED, reported no test count; it may have run nothing`, res.elapsed];
			if (!res.ok) return [false, res.line + failureDetail(res.tail), res.elapsed];
			return [true, res.line, res.elapsed];
		}
		return local(st);
	};

	const execute = async (st: Step): Promise<[boolean, string, number]> => {
		const res = await attempt(st);
		if (res[0] || !retry.has(fileOf(st.label))) return res;
		const again = await local(st);
		landSay(
			`suite: ${st.label}: red on the first run, retry_once reran it here: ${again[0] ? "green, counted green" : "red again"}`,
		);
		firstRed.set(st.label, again[0] ? res[1] : again[1]);
		return again;
	};

	const plan: [Step, Verdict, string | null][] = [];
	// the first ledger read, made here rather than inside step 1's lookup, so its time is checked on its own
	if (keys && !o.full) await planIndex();
	const readSpent = planSpent();
	if (readSpent > planCeiling)
		throw new Stop(
			1,
			`suite: planning stopped after ${Math.round(readSpent)} s (landing.suite_timeout ${planCeiling} s) before step 1 of ${steps.length}: keying the tree and reading the ledger (${ledger}) took it all, nothing ran`,
		);
	for (const [i, st] of steps.entries()) {
		plan.push([st, ...(await decide(st))]);
		const spent = planSpent();
		if (spent > planCeiling && i + 1 < steps.length)
			throw new Stop(
				1,
				`suite: planning stopped after ${Math.round(spent)} s (landing.suite_timeout ${planCeiling} s) at step ${i + 1} of ${steps.length} (${st.label}); keying and the ledger lookup run before any step, nothing ran`,
			);
	}
	const leftOut = plan.filter(([, v]) => v === "quick").map(([st]) => st.label);
	landSay(
		o.quick
			? `suite: quick (left out ${leftOut.length} step(s): ${leftOut.join(", ") || "none"})`
			: o.full
				? "suite: full"
				: "suite: keyed (a step green last time with the same key is skipped)",
	);
	// the runner each step went to, by label; unset: local (t72: one name per remote machine)
	const runnerOf = new Map<string, string>();
	if (where === "remote" && rcfg) {
		const members = backend().members?.(rcfg, shim) ?? [rcfg];
		const names = members.map((m) => backend().runnerName(m, shim));
		const runnable = plan.filter(([, v]) => v === "run").map(([st]) => st);
		const localOnly = new Set(rcfg.local_only);
		const rows = await planRows();
		if (!rows.length && runnable.length)
			landSay(`router: no suite_step rows in ${ledger}; every step is costed at the 1 s default`);
		const labels = runnable.map((st) => st.label);
		// the ledger's remote rows say "remote", not which machine: every machine gets the same remote readings
		const timings = names.map((name) => routerTimings(rows, labels, name));
		const last = timings[0]?.last ?? {};
		const history: Record<string, Record<string, number | null>> = Object.assign(
			{},
			...timings.map((t) => t.history),
		);
		const sendsAny = runnable.some((st) => !localOnly.has(fileOf(st.label)));
		const slots: number[] = [];
		for (const m of members) slots.push(sendsAny ? await backend().effectiveJobs(m, shim, Math.max(1, o.jobs)) : 1);
		const speed = rcfg.speed === undefined ? 1 : Number(rcfg.speed);
		if (!(speed > 0) || speed === Number.POSITIVE_INFINITY)
			throw new Stop(1, `landing.remote.speed must be a number above 0, not ${JSON.stringify(rcfg.speed)}`);
		const runners: Runner[] = fleetRunners(
			{ name: "local", slots: Math.max(1, o.jobs), speed: 1, local: true },
			names.map((name, i) => ({ name, slots: slots[i] ?? 1, speed, local: false })),
		);
		const routed = route(
			runnable.map((st) => [st.label, localOnly.has(fileOf(st.label))] as const),
			runners,
			last,
			o.quick,
			history,
		);
		for (const line of table(routed)) landSay(line);
		const batches: Promise<void>[] = [];
		const results: Record<string, RemoteResult> = {};
		for (const [i, m] of members.entries()) {
			const name = names[i] ?? "";
			const width = slots[i] ?? 1;
			const sendable = runnable
				.filter((st) => routed.assign[st.label] === name)
				.map(
					(st) =>
						[st.label, st.argv ?? [], envs.get(st.label)] as [string, string[], NodeJS.ProcessEnv | undefined],
				);
			if (!sendable.length) continue;
			for (const [label] of sendable) {
				remoteLabels.add(label);
				runnerOf.set(label, name);
			}
			// one machine unreachable sends only its own share back here; the others keep theirs
			batches.push(
				backend()
					.runSteps(wt, sendable, { ...m, jobs: width }, shim, width)
					.then(
						(got) => {
							Object.assign(results, got);
						},
						(error: unknown) => {
							if (!(error instanceof RemoteUnreachable)) throw error;
							if (rcfg.fallback === "refuse") throw new Stop(1, error.message);
							landSay(`!!! remote unreachable, running here (${error.message})`);
							for (const [label] of sendable) fellBack.add(label);
						},
					),
			);
		}
		if (batches.length) {
			// every batch ends before a failure is raised: a machine is never torn down under a batch still running there
			remoteBatch = Promise.allSettled(batches).then((done) => {
				const failed = done.find((d): d is PromiseRejectedResult => d.status === "rejected");
				if (failed) throw failed.reason;
				return results;
			});
			remoteBatch.catch(() => {});
			await remoteBatch;
		}
	}
	const limit = stepPool(Math.max(1, o.jobs));
	const futures = plan.map(([st, verdict]) => (verdict === "run" ? limit(() => execute(st)) : null));
	for (const f of futures) f?.catch(() => {});
	const result: SuiteResult = { failed: [], total: steps.length, skipped: 0, quick: 0, steps: [] };
	for (const [i, [st, verdict, info]] of plan.entries()) {
		if (verdict !== "run") {
			landSay(`suite: ${info}`);
			logEvent("step", { label: st.label, verdict, ok: verdict !== "missing" });
			result.steps?.push({ label: st.label, verdict, ok: verdict !== "missing", line: info ?? undefined });
			if (verdict === "missing") result.failed.push(st.label);
			if (verdict === "skip") {
				result.skipped++;
				await recordStep(repo, {
					check: LEDGER_CHECK,
					scanned: 1,
					hits: 0,
					result: "skipped",
					note: st.label,
					runner: "land.py",
					runTs,
					...(rowsRun ? { run: rowsRun } : {}),
				});
			}
			if (verdict === "quick") result.quick++;
			continue;
		}
		const [ok, line, elapsed] = (await futures[i]) ?? (await execute(st));
		const onRemote = remoteLabels.has(st.label) && !fellBack.has(st.label);
		landSay(`suite: ${line}  [runner ${onRemote ? (runnerOf.get(st.label) ?? "local") : "local"}]`);
		result.steps?.push({
			label: st.label,
			verdict: "run",
			ok,
			line,
			seconds: elapsed,
			runner: onRemote ? (runnerOf.get(st.label) ?? "local") : "local",
		});
		logEvent("step", {
			label: st.label,
			verdict: "run",
			ok,
			seconds: elapsed,
			runner: onRemote ? (runnerOf.get(st.label) ?? "local") : "local",
			key: info,
		});
		if (!ok) result.failed.push(st.label);
		const arms = armsOf(firstRed.get(st.label) ?? line);
		await recordStep(repo, {
			check: LEDGER_CHECK,
			scanned: 1,
			hits: ok ? 0 : 1,
			result: ok ? "clean" : "findings",
			note: st.label,
			runner: onRemote && !firstRed.has(st.label) ? "remote" : "land.py",
			...(info && (st.kind === "test" || st.kind === "self" || st.kind === "fixed") ? { blob: info } : {}),
			elapsed,
			...(arms.length ? { arms } : {}),
			...(firstRed.has(st.label) ? { retry: true } : {}),
			runTs,
			...(rowsRun ? { run: rowsRun } : {}),
		});
	}
	const ran = result.total - result.skipped - result.quick;
	landSay(
		`suite: ran ${ran} skipped ${result.skipped} of ${result.total} step(s)` +
			(o.quick ? `, ${result.quick} left out by --quick` : "") +
			`: ${steps.filter((s) => s.kind === "fixed").length} fixed, ${tests.length} test file(s), ${selfs.length} --self-test(s)`,
	);
	return result;
}

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getConfig } from "../config/loader.ts";
import { greenStillValid } from "../core/project_cache.ts";
import { logEvent } from "../core/run_log.ts";
import { fileShas, keyTable, stepKey } from "./cache.ts";
import { functionsOrNull } from "./ledger.ts";
import { decideStep, isMandatory, type StepDecision, type SuiteStep, selectSteps } from "./policy.ts";
import { fileOf } from "./profile.ts";
import { type Functions, PyBlockCache } from "./py_blocks.ts";
import { armsOf, countedNode, timedStep } from "./step.ts";

export interface SuiteLedgerRow {
	label: string;
	result: "clean" | "findings" | "skipped";
	blob?: string;
	elapsed?: number;
	arms?: string[];
	retry?: boolean;
	runTs: string;
}
export interface SuiteLedger {
	lastRow: (label: string, key: string) => Promise<{ result?: unknown; ts?: unknown } | null>;
	record: (row: SuiteLedgerRow) => Promise<void>;
	// What each traced step's last complete run read (SuiteStep.trace); without it traced steps are never skipped.
	traces?: TraceStore;
	// Where fingerprints of Python files are kept between runs (py_blocks.ts); without it they are computed each run.
	blocksPath?: string;
}
export interface TraceStore {
	get: (label: string) => readonly string[] | undefined;
	// the python files among them keyed by the functions that ran (py_blocks.ts)
	functions: (label: string) => Functions | undefined;
	// null: the last run's inputs are unknown, so the next one runs
	set: (label: string, files: readonly string[] | null, functions?: Functions | null) => void;
	save: () => Promise<void>;
}
export interface SuiteAttempt {
	ok: boolean;
	line: string;
	elapsedSeconds: number;
}
export interface LocalSuiteOptions {
	jobs?: number;
	quick?: boolean;
	full?: boolean;
	changed?: readonly string[];
	mustRun?: readonly string[];
	quickFloor?: readonly string[];
	only?: ReadonlySet<string> | null;
	retryOnce?: readonly string[];
	env?: NodeJS.ProcessEnv;
	stepEnvironments?: Readonly<Record<string, NodeJS.ProcessEnv>>;
	timeoutSeconds?: number;
	signal?: AbortSignal;
	ledger?: SuiteLedger;
	say?: (line: string) => void;
	special?: (step: SuiteStep) => Promise<SuiteAttempt>;
}
export interface SuiteOutcome {
	label: string;
	verdict: StepDecision["verdict"];
	ok: boolean;
	line: string;
	elapsedSeconds?: number;
	arms?: string[];
	retry?: boolean;
}
export interface LocalSuiteResult {
	failed: string[];
	total: number;
	skipped: number;
	quick: number;
	ran: number;
	steps: SuiteOutcome[];
	// Labels a later run cannot skip either: no key, no tool cache, or a trace that could not see every input.
	notCacheable: string[];
}

interface Trace {
	complete: boolean;
	why: string | null;
	files: string[];
	functions?: Functions;
}

// The pytest plugin writes one JSON object; the node tracer appends a start and an end line per process, and
// between them, for a process whose entry file it handed back, a line that holds no files and says the trace is
// incomplete. Every process that started must have ended, or the trace is incomplete: one that was killed
// reported nothing it read.
export async function readTrace(path: string): Promise<Trace | null> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return null; // no trace: the session did not finish, or the plugin did not load
	}
	const started = new Set<unknown>();
	const ended = new Set<unknown>();
	const files = new Set<string>();
	let complete = true;
	let why: string | null = null;
	let ends = 0;
	let functions: Functions | undefined;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let value: {
			pid?: unknown;
			start?: unknown;
			end?: unknown;
			complete?: unknown;
			why?: unknown;
			files?: unknown;
			functions?: unknown;
		};
		try {
			value = JSON.parse(line);
		} catch {
			return null;
		}
		if (value.start === true) {
			started.add(value.pid);
			continue;
		}
		if (typeof value.complete !== "boolean" || !Array.isArray(value.files)) return null;
		ends += 1;
		if (value.end === true) ended.add(value.pid);
		if (!value.complete && complete) {
			complete = false;
			why = typeof value.why === "string" ? value.why : null;
		}
		for (const file of value.files) if (typeof file === "string") files.add(file);
		// only the pytest plugin writes functions, in its one line
		if (value.functions !== undefined) functions = functionsOrNull(value.functions) ?? undefined;
	}
	if (!ends) return null;
	const missing = [...started].filter((pid) => !ended.has(pid));
	if (missing.length && complete) {
		complete = false;
		why = `a process (pid ${String(missing[0])}) ended without reporting what it read`;
	}
	return { complete, why, files: [...files].sort(), ...(functions && ends === 1 ? { functions } : {}) };
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
const byFunctions = (functions: Functions | null | undefined, blocks: PyBlockCache | null) =>
	functions && blocks ? { functions, blocks } : {};
const salted = (step: SuiteStep, key: string | null) =>
	key && step.keySalt ? createHash("sha1").update(`${step.keySalt}\n${key}`).digest("hex") : key;

// A trace's key is computed after the run, so a file edited while it ran would be keyed by content the run did not
// see. Any traced file modified since the step started leaves it unkeyed. A time on a whole second may come from a
// file system that keeps no finer times, where an edit early in the run can read as before it, so such a time counts
// from a second earlier; a file edited just before a run still gets its green recorded everywhere else.
// One file can run under two tools (Jest and node:test), each reading something else: each keeps its own trace.
function traceId(step: SuiteStep): string {
	return step.keySalt ? `${step.keySalt}:${step.label}` : step.label;
}

function touchedSince(root: string, files: readonly string[], sinceMs: number): string | undefined {
	// ctime too: an edit that restores the old mtime (cp -p, rsync -t, touch -r) still moves it
	return files.find((file) => {
		let s: import("node:fs").BigIntStats | undefined;
		try {
			s = statSync(resolve(root, file), { bigint: true, throwIfNoEntry: false });
		} catch {
			return false; // below a file (a/b where a is a file): nothing there to have changed
		}
		// a directory's time moves when a file is created in it (__pycache__), not when what the test read changed
		if (s?.isFile() !== true) return false;
		const latest = s.mtimeNs > s.ctimeNs ? s.mtimeNs : s.ctimeNs;
		const wholeSecond = latest % 1_000_000_000n === 0n;
		return Number(latest / 1_000_000n) >= sinceMs - (wholeSecond ? 1_000 : 0);
	});
}

// Local execution boundary only: no SSH, cloud rental, production hooks or implicit global ledger.
export async function runLocalSuite(
	root: string,
	input: readonly SuiteStep[],
	options: LocalSuiteOptions = {},
): Promise<LocalSuiteResult> {
	const configured = options.jobs ?? getConfig("landing.workers");
	if (typeof configured !== "number" || !Number.isInteger(configured))
		throw new TypeError("suite jobs must be an integer");
	const jobs = Math.max(1, configured);
	const say = options.say ?? console.log;
	const steps = selectSteps(input, options.only ?? null, options.mustRun ?? []);
	const runTs = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
	const plan: { step: SuiteStep; decision: StepDecision; key: string | null }[] = [];
	// planning writes nothing, so one frozen git table serves every step's key
	const table = steps.some((step) => step.keyFiles?.length || step.trace)
		? await keyTable(root, { env: options.env, frozen: true })
		: null;
	// Python files keyed by the functions that ran need a fingerprint: one helper process per interpreter fills every
	// file the traced steps' last runs listed, before their keys are computed.
	const traces = options.ledger?.traces;
	const blocks =
		traces && steps.some((step) => step.trace?.python)
			? new PyBlockCache(options.ledger?.blocksPath ?? null, root, options.env)
			: null;
	const ranIn = (step: SuiteStep) => (step.trace?.python ? traces?.functions(traceId(step)) : undefined);
	if (blocks) {
		const byPython = new Map<string, { python: readonly string[]; files: Set<string> }>();
		for (const step of steps) {
			const python = step.trace?.python;
			const fns = ranIn(step);
			if (!python || !fns) continue;
			const id = python.join("\0");
			const entry = byPython.get(id) ?? { python, files: new Set<string>() };
			for (const file of Object.keys(fns)) entry.files.add(file);
			byPython.set(id, entry);
		}
		for (const { python, files } of byPython.values())
			await blocks.fill(python, await fileShas(root, [...files], { env: options.env, table }));
	}
	for (const step of steps) {
		let requiredExists = true;
		if (step.requiredFile) {
			try {
				requiredExists = (await stat(resolve(root, step.requiredFile))).isFile();
			} catch {
				requiredExists = false;
			}
		}
		const traced = step.trace ? options.ledger?.traces?.get(traceId(step)) : undefined;
		const keyFiles = step.trace ? (traced ? union(step.trace.staticFiles, traced) : null) : step.keyFiles;
		const key = salted(
			step,
			requiredExists && keyFiles?.length
				? await stepKey(root, keyFiles, { env: options.env, say, table, ...byFunctions(ranIn(step), blocks) })
				: null,
		);
		let decision = decideStep(step, { ...options, requiredExists, key });
		if (
			decision.verdict === "run" &&
			key &&
			options.ledger &&
			!options.full &&
			!isMandatory(step, options.mustRun ?? [])
		) {
			const row = await options.ledger.lastRow(step.label, key);
			const cached = row && greenStillValid(row.ts) ? row : null;
			decision = decideStep(step, { ...options, requiredExists, key, cached });
		}
		plan.push({ step, key, decision });
	}
	const leftOut = plan.filter(({ decision }) => decision.verdict === "quick").map(({ step }) => step.label);
	say(
		options.quick
			? `suite: quick (left out ${leftOut.length} step(s): ${leftOut.join(", ") || "none"})`
			: options.full
				? "suite: full"
				: "suite: keyed (a step green last time with the same key is skipped)",
	);
	const template = await mkdtemp(join(tmpdir(), "suite_empty_git_template_"));
	try {
		await mkdir(join(template, "hooks"));
		await mkdir(join(template, "traces"));
		const outcomes: (SuiteOutcome | undefined)[] = Array.from({ length: steps.length });
		// a traced step's key comes from what it read, so it is known only after it ran
		const keys = new Map<number, string | null>();
		const notCacheable = new Set<string>();
		let cursor = 0;
		async function worker(): Promise<void> {
			for (;;) {
				const index = cursor++;
				const planned = plan[index];
				if (!planned) return;
				const { step, decision } = planned;
				if (decision.verdict !== "run") {
					outcomes[index] = {
						label: step.label,
						verdict: decision.verdict,
						ok: decision.verdict !== "missing",
						line: decision.info,
					};
					continue;
				}
				let result: SuiteAttempt & { output?: string };
				const traceFile = join(template, "traces", `${index}.json`);
				const env = {
					...options.env,
					GIT_TEMPLATE_DIR: template,
					...step.env,
					...(step.trace ? { TESTPOOL_TRACE_FILE: traceFile, TESTPOOL_TRACE_ROOT: root } : {}),
					...options.stepEnvironments?.[step.label],
				};
				const attempt = () => {
					if (step.kind === "drift" || step.kind === "tables") {
						return options.special
							? options.special(step)
							: Promise.resolve({
									ok: false,
									line: `${step.label}: FAILED, native handler is not installed`,
									elapsedSeconds: 0,
								});
					}
					if (!step.argv)
						return Promise.resolve({
							ok: false,
							line: `${step.label}: FAILED, command is absent`,
							elapsedSeconds: 0,
						});
					return timedStep(root, step.label, step.argv, {
						env,
						timeoutSeconds: options.timeoutSeconds,
						signal: options.signal,
						needCount: step.kind === "test",
						// a step with no counting rule of its own is node:test's or unittest's; node also names a file with no
						// tests as its one passing test, which the plain count would believe
						counted: step.counted ?? (step.requiredFile ? countedNode(step.requiredFile) : undefined),
					}).then((r) => ({ ...r, output: r.process.stdout + r.process.stderr }));
				};
				const startedMs = Date.now();
				result = await attempt();
				let retry = false;
				let armLine = result.line;
				if (
					!result.ok &&
					step.argv &&
					options.retryOnce?.includes(fileOf(step.label)) &&
					!options.signal?.aborted
				) {
					retry = true;
					result = await attempt();
					if (!result.ok) armLine = result.line;
					say(
						`suite: ${step.label}: red on the first run, retry_once reran it here: ${result.ok ? "green, counted green" : "red again"}`,
					);
				}
				if (step.trace) {
					const read = await readTrace(traceFile);
					// a path under node_modules or site-packages is kept only when git tracks it (a committed fixture);
					// installed packages are keyed through the lock files
					const installed = (f: string) =>
						f
							.split("/")
							.some((part) => part === "node_modules" || part === "site-packages" || part === "dist-packages");
					const trace = read && {
						...read,
						files: read.files.filter((f) => !installed(f) || table?.blobs.has(f) === true),
					};
					const traced = trace?.complete ? union(step.trace.staticFiles, trace.files) : null;
					const touched = traced ? touchedSince(root, traced, startedMs) : undefined;
					const files = touched === undefined ? traced : null;
					const kept = new Set(trace?.files ?? []);
					const fns =
						trace?.complete && trace.functions
							? Object.fromEntries(Object.entries(trace.functions).filter(([file]) => kept.has(file)))
							: null;
					options.ledger?.traces?.set(traceId(step), trace?.complete ? trace.files : null, fns);
					if (files && fns && blocks && step.trace.python)
						await blocks.fill(step.trace.python, await fileShas(root, Object.keys(fns), { env: options.env }));
					keys.set(
						index,
						files
							? salted(step, await stepKey(root, files, { env: options.env, say, ...byFunctions(fns, blocks) }))
							: null,
					);
					if (touched !== undefined) {
						// a test that writes what it reads changes it every run, so it is not skipped next time either
						notCacheable.add(step.label);
						say(`suite: ${step.label}: not recorded as green for later runs: ${touched} changed while it ran`);
					} else if (!files) {
						notCacheable.add(step.label);
						say(
							`suite: ${step.label}: cannot be skipped next time: ${trace ? `it ${trace.why ?? "read what a trace cannot see"}` : "no trace was written"}`,
						);
					}
				}
				// an untraced step was keyed at planning: an edit to its files during the run means what ran was not what the
				// key says, so its green is not recorded
				if (!step.trace && step.keyFiles?.length && planned.key) {
					const touched = touchedSince(root, step.keyFiles, startedMs);
					const now =
						touched === undefined
							? salted(step, await stepKey(root, step.keyFiles, { env: options.env, say }))
							: null;
					if (now !== planned.key) {
						keys.set(index, null);
						say(
							`suite: ${step.label}: not recorded as green for later runs: ${touched ?? "a file it is keyed on"} changed while it ran`,
						);
					}
				}
				const toolCached = result.ok && step.cachedBy?.(result.output ?? "") === true;
				outcomes[index] = {
					label: step.label,
					verdict: toolCached ? "skip" : "run",
					ok: result.ok,
					line: toolCached ? `${step.label}: skipped, its tool reused an earlier green` : result.line,
					elapsedSeconds: result.elapsedSeconds,
					arms: armsOf(armLine),
					retry,
				};
			}
		}
		// Join every worker even when one throws, before removing its shared Git template.
		const workers = await Promise.allSettled(
			Array.from({ length: Math.min(jobs, Math.max(1, steps.length)) }, () => worker()),
		);
		for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
		try {
			await options.ledger?.traces?.save();
			await blocks?.save();
		} catch {
			/* An unwritten trace only costs the next run these steps. */
		}
		const results: SuiteOutcome[] = [];
		for (const [index, planned] of plan.entries()) {
			const outcome = outcomes[index];
			if (!outcome) throw new Error(`suite: missing result for ${planned.step.label}`);
			if (keys.has(index)) planned.key = keys.get(index) ?? null;
			else if (
				planned.step.unkeyed ||
				(!planned.key && !planned.step.cachedBy && planned.step.unkeyed !== false && planned.step.kind === "test")
			)
				notCacheable.add(planned.step.label);
			results.push(outcome);
			const special = planned.step.kind === "drift" || planned.step.kind === "tables";
			say(`suite: ${outcome.line}${outcome.verdict === "run" && !special ? "  [runner local]" : ""}`);
			logEvent("step", {
				label: outcome.label,
				verdict: outcome.verdict,
				ok: outcome.ok,
				seconds: outcome.elapsedSeconds,
				runner: "local",
				key: planned.key,
			});
			if (options.ledger && (outcome.verdict === "skip" || (outcome.verdict === "run" && !special))) {
				const row: SuiteLedgerRow = {
					label: outcome.label,
					result: outcome.verdict === "skip" ? "skipped" : outcome.ok ? "clean" : "findings",
					runTs,
				};
				if (outcome.verdict === "run") {
					if (planned.key) row.blob = planned.key;
					row.elapsed = outcome.elapsedSeconds;
					row.arms = outcome.arms;
					row.retry = outcome.retry;
				}
				try {
					await options.ledger.record(row);
				} catch {
					/* A best-effort ledger cannot invalidate completed tests. */
				}
			}
		}
		const skipped = results.filter((result) => result.verdict === "skip").length;
		const quick = results.filter((result) => result.verdict === "quick").length;
		const ran = steps.length - skipped - quick;
		const fixed = steps.filter((step) => ["fixed", "drift", "tables"].includes(step.kind)).length;
		const tests = new Set(steps.filter((step) => step.kind === "test").map((step) => fileOf(step.label))).size;
		const selfs = steps.filter((step) => step.kind === "self").length;
		say(
			`suite: ran ${ran} skipped ${skipped} of ${steps.length} step(s)${options.quick ? `, ${quick} left out by --quick` : ""}: ${fixed} fixed, ${tests} test file(s), ${selfs} --self-test(s)`,
		);
		return {
			failed: results.filter((result) => !result.ok).map((result) => result.label),
			total: steps.length,
			skipped,
			quick,
			ran,
			steps: results,
			notCacheable: [...notCacheable],
		};
	} finally {
		await rm(template, { recursive: true, force: true });
	}
}

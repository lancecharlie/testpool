import { fileOf } from "./profile.ts";

export interface SuiteStep {
	label: string;
	argv: readonly string[] | null;
	requiredFile: string | null;
	keyFiles: readonly string[] | null;
	kind: "test" | "self" | "fixed" | "drift" | "tables";
	// How this step's tool shows it really ran something; default: the node:test and unittest summaries.
	counted?: (output: string) => boolean;
	// Added to this step's environment.
	env?: Readonly<Record<string, string>>;
	// The tool records what the run read (pytest_plugin/testpool_trace.py): the key is these files plus what the last
	// complete trace listed. keyFiles stays null, so --quick treats a traced step as always affected.
	// python: the interpreter the step runs under, which fingerprints the files keyed by the functions that ran.
	trace?: { staticFiles: readonly string[]; python?: readonly string[] };
	// Mixed into the key, so that one file run by two tools keeps two results.
	keySalt?: string;
	// True when the tool itself reused a green result instead of running (go's test cache): counted as skipped.
	cachedBy?: (output: string) => boolean;
	// Caching was asked for and this step can never be skipped (a go package whose test starts processes).
	unkeyed?: boolean;
}
// Whether a change to `changed` can affect a step keyed by `keyFiles`: a step without a key always can.
export function affected(keyFiles: readonly string[] | null, changed: ReadonlySet<string>): boolean {
	return keyFiles === null || keyFiles.some((f) => changed.has(f));
}

export interface DecisionOptions {
	requiredExists: boolean;
	key: string | null;
	mustRun?: readonly string[];
	quickFloor?: readonly string[];
	changed?: readonly string[];
	quick?: boolean;
	full?: boolean;
	cached?: { result?: unknown; ts?: unknown } | null;
}
export type StepDecision =
	| { verdict: "run"; info: string | null }
	| { verdict: "missing" | "quick" | "skip"; info: string };

export function isMandatory(step: SuiteStep, mustRun: readonly string[]): boolean {
	return mustRun.includes(fileOf(step.label)) || mustRun.includes(step.label.split(" (core arms", 1)[0] ?? step.label);
}

export function decideStep(step: SuiteStep, options: DecisionOptions): StepDecision {
	if (step.requiredFile && !options.requiredExists) {
		return {
			verdict: "missing",
			info: `${step.label}: FAILED, ${step.requiredFile} is absent from the previewed tree`,
		};
	}
	const file = fileOf(step.label);
	if (isMandatory(step, options.mustRun ?? [])) {
		return { verdict: "run", info: options.key };
	}
	if (options.quick && (step.kind === "test" || step.kind === "self") && !options.quickFloor?.includes(file)) {
		if (!affected(step.keyFiles, new Set(options.changed ?? []))) {
			return { verdict: "quick", info: `${step.label}: quick: not affected` };
		}
	}
	if (options.key && !options.full && options.cached?.result === "clean") {
		return { verdict: "skip", info: `cached green ${step.label} ${String(options.cached.ts ?? "None")}` };
	}
	return { verdict: "run", info: options.key };
}

export function selectSteps(
	steps: readonly SuiteStep[],
	only: ReadonlySet<string> | null,
	mustRun: readonly string[],
): SuiteStep[] {
	return steps.filter(
		(step) =>
			only === null || step.kind !== "test" || only.has(fileOf(step.label)) || mustRun.includes(fileOf(step.label)),
	);
}

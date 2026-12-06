import { pythonDict, pythonEntries, pythonKeys } from "../core/python_text.ts";
import { formatWhole, median } from "../core/statistics.ts";

export interface Runner {
	name: string;
	slots: number;
	speed?: number;
	local?: boolean;
}
export type RoutingStep = readonly [label: string, localOnly: boolean];
export type LastTimings = Readonly<Record<string, number | null | undefined>>;
// Readings per non-local runner name, from that runner's own ledger rows (t66). The ledger marks a remote row with
// the literal runner "remote", not the instance, so with landing.remote.instances N > 1 (t72) every machine is given
// the same remote readings: they are the same instance type.
export type RunnerHistory = Readonly<Record<string, LastTimings>>;
export interface Estimates {
	est: Record<string, number>;
	missing: number;
	fill: number;
}
export interface RoutingPlan extends Estimates {
	assign: Record<string, string>;
	load: Record<string, number>;
	makespan: number;
	slots: Record<string, number>;
}

// The runners of one landing (t72): this machine, then each remote machine as its own runner with its own slots, never
// one runner of the summed slots, so each machine's share is planned against its own sync. N = 1 is [local, remote].
export function fleetRunners(local: Runner, remotes: readonly Runner[]): Runner[] {
	return [local, ...remotes];
}

export function estimates(labels: readonly string[], last: LastTimings): Estimates {
	const known = labels
		.map((label) => (Object.hasOwn(last, label) ? last[label] : undefined))
		.filter((time): time is number => Boolean(time));
	const fill = known.length ? median(known) : 1;
	let missing = 0;
	const entries: [string, number][] = [];
	for (const label of labels) {
		const time = Object.hasOwn(last, label) ? last[label] : undefined;
		if (!time) missing++;
		entries.push([label, time || fill]);
	}
	return { est: pythonDict(entries), missing, fill };
}

export function route(
	steps: readonly RoutingStep[],
	candidates: readonly Runner[],
	last: LastTimings,
	quick = false,
	history: RunnerHistory = {},
): RoutingPlan {
	const runners = candidates.filter((runner) => runner.slots > 0 && (runner.local || !quick));
	if (!runners.some((runner) => runner.local)) throw new Error("suite_router: no local runner with a slot");
	for (const runner of runners) {
		if (!Number.isInteger(runner.slots)) throw new TypeError("suite_router: runner slots must be integers");
		const speed = runner.speed ?? 1;
		if (!Number.isFinite(speed) || speed <= 0)
			throw new RangeError("suite_router: runner speed must be finite and above zero");
	}
	const labels = steps.map(([label]) => label);
	const timing = estimates(labels, localReadings(labels, runners, last, history));
	const cost = runnerCosts(runners, timing.est, last, history);
	const slots = runners.flatMap((runner) => Array.from({ length: runner.slots }, () => ({ finish: 0, runner })));
	const assignments = new Map<string, string>();
	for (const [label, localOnly] of [...steps].sort(([a], [b]) => (timing.est[b] ?? 0) - (timing.est[a] ?? 0))) {
		let best: (typeof slots)[number] | undefined;
		let finish = Number.POSITIVE_INFINITY;
		for (const slot of slots) {
			if (localOnly && !slot.runner.local) continue;
			const predicted = slot.finish + cost(slot.runner, label);
			if (predicted < finish || (predicted === finish && best?.runner.local && !slot.runner.local)) {
				best = slot;
				finish = predicted;
			}
		}
		if (!best) throw new Error(`suite_router: no eligible slot for ${label}`);
		best.finish = finish;
		assignments.set(label, best.runner.name);
	}
	const load = pythonDict(
		runners.map((runner) => [
			runner.name,
			Math.max(0, ...slots.filter((slot) => slot.runner === runner).map((slot) => slot.finish)),
		]),
	);
	return {
		...timing,
		assign: pythonDict(assignments),
		load,
		makespan: Math.max(0, ...pythonEntries(load).map(([, time]) => time)),
		slots: pythonDict(runners.map((runner) => [runner.name, runner.slots] as const)),
	};
}

const reading = (times: LastTimings | undefined, label: string): number | undefined => {
	const time = times && Object.hasOwn(times, label) ? times[label] : undefined;
	return time && Number.isFinite(time) && time > 0 ? time : undefined;
};

const ownHistory = (history: RunnerHistory, runner: Runner): LastTimings | undefined =>
	Object.hasOwn(history, runner.name) ? history[runner.name] : undefined;

// Σ remote and Σ local over the steps with a real reading on both sides (a median fill is not a reading). Both
// fallbacks use it: remote cost from a local reading (× remote/local), local estimate from a remote one (× local/remote).
function pairedSums(
	labels: readonly string[],
	last: LastTimings,
	remoteTimes: LastTimings | undefined,
): { remote: number; local: number } {
	let remote = 0;
	let local = 0;
	for (const label of labels) {
		const seen = reading(remoteTimes, label);
		const here = reading(last, label);
		if (seen === undefined || here === undefined) continue;
		remote += seen;
		local += here;
	}
	return { remote, local };
}

// The local readings route() estimates from: a step with no local reading but a remote one (only the remote has
// run it) gets that reading times Σlocal/Σremote, the reverse of the remote fallback, so contention here counts; with
// no pair to take the ratio from, the remote reading as is. Without this the step fell to the median fill and a
// 300 s step could pass for a cheap one here (t66 review F1).
function localReadings(
	labels: readonly string[],
	runners: readonly Runner[],
	last: LastTimings,
	history: RunnerHistory,
): LastTimings {
	const filled: Record<string, number | null | undefined> = { ...last };
	for (const runner of runners) {
		if (runner.local) continue;
		const remoteTimes = ownHistory(history, runner);
		const { remote, local } = pairedSums(labels, last, remoteTimes);
		for (const label of labels) {
			if (reading(filled, label) !== undefined) continue;
			const seen = reading(remoteTimes, label);
			if (seen !== undefined) filled[label] = remote > 0 ? (seen * local) / remote : seen;
		}
	}
	return filled;
}

// What a step costs on each runner. Local: the local estimate over speed. Remote: that runner's own reading when it
// has one; else the local estimate times the remote-to-local ratio over the steps read on both sides (pairedSums);
// else the local estimate over the configured speed, which is the pre-t66 behaviour.
function runnerCosts(
	runners: readonly Runner[],
	est: Readonly<Record<string, number>>,
	last: LastTimings,
	history: RunnerHistory,
): (runner: Runner, label: string) => number {
	const own = (runner: Runner) => ownHistory(history, runner);
	const ratios = new Map<string, number>();
	for (const runner of runners) {
		if (runner.local) continue;
		const { remote, local } = pairedSums(pythonKeys(est), last, own(runner));
		if (local > 0) ratios.set(runner.name, remote / local);
	}
	return (runner, label) => {
		const base = est[label] ?? 0;
		if (runner.local) return base / (runner.speed ?? 1);
		const seen = reading(own(runner), label);
		if (seen !== undefined) return seen;
		const ratio = ratios.get(runner.name);
		return ratio === undefined ? base / (runner.speed ?? 1) : base * ratio;
	};
}

export function table(plan: RoutingPlan): string[] {
	const counts = new Map<string, number>();
	for (const [, runner] of pythonEntries(plan.assign)) counts.set(runner, (counts.get(runner) ?? 0) + 1);
	const lines = pythonEntries(plan.load).map(
		([name, time]) =>
			`router: ${name}: ${counts.get(name) ?? 0} step(s), ${plan.slots[name] ?? 0} slot(s), busiest slot ${formatWhole(time)} s`,
	);
	const total = pythonKeys(plan.assign).length;
	const note =
		total && plan.missing === total
			? " (no ledger rows: steps split evenly by count)"
			: plan.missing
				? ` (${plan.missing} step(s) without ledger rows, estimated at the median ${formatWhole(plan.fill)}s)`
				: "";
	return [...lines, `router: predicted makespan ${formatWhole(plan.makespan)} s${note}`];
}

// testpool_remote_doctor, _up, _down, _run, _suite and _verify: rent AWS machines and run a repository's tests on them.
// Suites there are node:test only; run runs any command. Settings: landing.remote in adhoc_jobs/config/landing.json;
// landing.remote.enabled turns on the shared suite only, these act whenever they are called. Machines carry the tag
// purpose=testpool-suite, and one that is not kept is destroyed at its deadline by a detached watcher.
// The money check (confirm_cost) is the server's; these functions do what they are asked.
// Exit codes: 0 done, 1 a step failed, 2 refused, 3 machine unreachable or AWS refused, 4 verify passed but is not
// verified; run returns the command's code.
//
// The code below is synchronous where its Python original was (aws and ssh through spawnSync, sleeps while a machine
// boots), so the server runs these in a worker thread, one call at a time.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { logEvent, runLogFile } from "../core/run_log.ts";
import { VERSION } from "../core/version.ts";
import { pythonRound } from "../ledger/queries.ts";
import { AwsError, down, instanceHooks, isoOfEpoch, keepOf, readInstanceState, up } from "../remote/instance.ts";
import { closeMaster, doctor, ensureMachine, remoteBackend, remoteHooks, runSteps, taskCfg } from "../remote/suite.ts";
import { MIN_KEEP_MINUTES, VERIFY_KEEP_MINUTES, VerifyRefused, verify } from "../remote/verify.ts";
import { detectRunners } from "../testpool/runners.ts";
import { opts, RemoteUnreachable, setRemote, suiteSteps } from "../testpool/suite.ts";
import { done, failed, type Outcome } from "./outcome.ts";

setRemote(remoteBackend);

/** "" makes a temporary directory; undefined is a real machine. */
function shimOf(value: string | undefined): string | null {
	if (value === undefined) return null;
	return value || mkdtempSync(join(tmpdir(), "remote-shim-"));
}

// An unreachable machine or an AWS refusal is exit code 3, said once.
async function guarded(body: () => Promise<Outcome> | Outcome): Promise<Outcome> {
	try {
		return await body();
	} catch (error) {
		if (error instanceof RemoteUnreachable || error instanceof AwsError)
			return failed(3, `remote_suite: ${error.message}`);
		throw error;
	}
}

export const remoteDoctor = (a: { task?: string; shim?: string }): Promise<Outcome> =>
	guarded(async () => {
		const [rc, lines] = await doctor(taskCfg(a.task), shimOf(a.shim));
		return done(lines, rc);
	});

/** Rent a machine for the task, or reuse the running one; dry runs print the aws commands and rent nothing. */
export const remoteUp = (a: { task?: string; keepMinutes?: number; dryRun?: boolean }): Promise<Outcome> =>
	guarded(() => {
		if (a.keepMinutes !== undefined && (!Number.isFinite(a.keepMinutes) || a.keepMinutes < 0))
			return failed(2, "remote_suite: keep_minutes must be a number of minutes, 0 or more");
		const c = taskCfg(a.task);
		const keep = keepOf(c, a.keepMinutes ?? null);
		const st = up(c, { dry: a.dryRun ?? false, keepMinutes: keep, task: c.task });
		if (a.dryRun)
			process.stdout.write(
				`+ deadline ${isoOfEpoch(instanceHooks.now() + keep * 60)} (keep_minutes ${pythonRound(keep, 6)})\n`,
			);
		if (!st) return { code: 0 };
		return done({ id: st.id, ip: st.ip ?? null, started_at: st.started_at ?? null, deadline: st.deadline ?? null });
	});

/** Destroy the task's machine, even one another run uses, and revoke the ssh rule this project added. */
export const remoteDown = (a: { task?: string; dryRun?: boolean }): Promise<Outcome> =>
	guarded(() => {
		const c = taskCfg(a.task);
		const ip = readInstanceState(c.task)?.ip;
		down(c, { dry: a.dryRun ?? false, task: c.task });
		if (!a.dryRun) closeMaster(c, ip);
		return { code: 0 };
	});

/** Copy root to the machine and run one command there; the code is the command's. */
export const remoteRun = (a: {
	root: string;
	command: readonly string[];
	task?: string;
	tail?: number;
	shim?: string;
}): Promise<Outcome> =>
	guarded(async () => {
		const tailBefore = remoteHooks.tail;
		if (a.tail !== undefined) remoteHooks.tail = a.tail;
		try {
			const c = taskCfg(a.task);
			const shim = shimOf(a.shim);
			ensureMachine(c, shim);
			const res = (await runSteps(a.root, [["cmd", [...a.command], undefined]], c, shim)).cmd;
			if (!res) return failed(2, "cmd: skipped=local_only (the label `cmd` is in landing.remote.local_only)");
			logEvent("step", {
				label: "cmd",
				verdict: "run",
				ok: res.ok,
				seconds: res.elapsed,
				rc: res.rc,
				runner: "remote",
			});
			return done({ rc: res.rc, tail: res.tail, seconds: pythonRound(res.elapsed, 2) }, res.rc ?? 1);
		} finally {
			remoteHooks.tail = tailBefore;
		}
	});

/** Copy root to the machine and run its node:test suite there, all of it or only the labels named. */
export const remoteSuite = (a: {
	root: string;
	only?: readonly string[];
	task?: string;
	shim?: string;
}): Promise<Outcome> =>
	guarded(async () => {
		const tree = resolve(a.root);
		const only = a.only ?? [];
		const { steps, envs } = await suiteSteps(tree, tree, [], opts({ full: true }));
		const unknown = only.filter((label) => !steps.some((s) => s.label === label));
		if (unknown.length) return failed(2, `remote_suite: only: no step ${unknown.join(", ")}`);
		if (!steps.some((step) => step.kind === "test"))
			return failed(1, "remote_suite: no test files matched; nothing ran");
		const others = detectRunners(tree).filter((name) => name !== "node");
		const named = steps.filter((step) => only.includes(step.label));
		if (others.length && (!only.length || named.some((step) => step.kind !== "test")))
			return failed(
				2,
				`remote_suite: this runs node:test only, and this repository also uses ${others.join(", ")}; name the test files in only, or run the rest here`,
			);
		const c = taskCfg(a.task);
		const shim = shimOf(a.shim);
		ensureMachine(c, shim);
		const rows: Record<string, unknown>[] = [];
		const wanted = (label: string) => !only.length || only.includes(label);
		const todo = steps.filter((s) => wanted(s.label)).map((s) => [s.label, s.argv ?? [], envs.get(s.label)] as const);
		const got = await runSteps(tree, todo, c, shim);
		for (const [label] of todo) {
			const r = got[label];
			logEvent("step", {
				label,
				verdict: r ? "run" : "local_only",
				ok: r ? r.ok : true,
				seconds: r?.elapsed,
				rc: r?.rc,
				runner: r ? "remote" : "local",
			});
			rows.push(
				r
					? { label, rc: r.rc, ok: r.ok, seconds: pythonRound(r.elapsed, 2), tail: r.tail.slice(-3) }
					: { label, skipped: "local_only" },
			);
		}
		const order = steps.map((s) => s.label);
		rows.sort((x, y) => order.indexOf(String(x.label)) - order.indexOf(String(y.label)));
		return done(rows, rows.some((r) => r.ok === false) ? 1 : 0);
	});

/** Check the commit at root on a new machine, then destroy it. `globs` adds node:test files beyond the defaults. */
export const remoteVerify = (a: {
	root: string;
	shim?: string;
	keepMinutes?: number;
	globs?: readonly string[];
}): Promise<Outcome> =>
	guarded(async () => {
		const keep = a.keepMinutes ?? VERIFY_KEEP_MINUTES;
		if (!Number.isFinite(keep) || keep < MIN_KEEP_MINUTES)
			return failed(2, `remote_suite: keep_minutes must be at least ${MIN_KEEP_MINUTES} minutes`);
		try {
			const { code, ...report } = await verify(resolve(a.root), {
				shim: shimOf(a.shim),
				keepMinutes: keep,
				patterns: [...(a.globs ?? [])],
			});
			return done({ testpool_version: VERSION, exit_code: code, ...report, log_file: runLogFile() }, code);
		} catch (error) {
			if (!(error instanceof VerifyRefused)) throw error;
			return failed(2, error.message);
		}
	});

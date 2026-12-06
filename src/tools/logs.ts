// testpool_logs_list, testpool_logs_show and testpool_logs_gc. Every tool call that runs tests or touches a machine, and
// the machine expiry watcher, writes one JSON-lines file per project under $TESTPOOL_STATE_DIR, else
// $XDG_STATE_HOME/testpool, else ~/.local/state/testpool. A run with no run_end row was killed or is still going.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gcLogs, logPolicy, projectLogDir } from "../core/run_log.ts";
import { done, failed, type Outcome } from "./outcome.ts";

type Row = Record<string, unknown>;

function rowsOf(file: string): Row[] {
	const rows: Row[] = [];
	for (const line of readFileSync(file, "utf8").split("\n"))
		try {
			if (line) rows.push(JSON.parse(line) as Row);
		} catch {
			/* A line cut short by a killed process. */
		}
	return rows;
}

const runsOf = (directory: string): string[] => {
	try {
		return readdirSync(directory)
			.filter((name) => name.endsWith(".jsonl"))
			.sort()
			.reverse();
	} catch {
		return [];
	}
};

function record(name: string, file: string): Row {
	const rows = rowsOf(file);
	const start = rows.find((r) => r.kind === "run_start");
	const end = rows.find((r) => r.kind === "run_end");
	const steps = rows.filter((r) => r.kind === "step");
	return {
		run: name.replace(/\.jsonl$/, ""),
		file,
		tool: start?.tool ?? null,
		argv: start?.argv ?? null,
		exit_code: end?.rc ?? null,
		seconds: end?.seconds ?? null,
		steps: steps.length,
		red: steps.filter((r) => r.verdict === "run" && r.ok === false).length,
	};
}

/** This project's runs, newest first; `directory` is where its logs live. */
export function logsList(root: string, limit = 20): Outcome {
	const directory = projectLogDir(root);
	const runs = runsOf(directory);
	return done({
		directory,
		total: runs.length,
		runs: runs.slice(0, limit).map((name) => record(name, join(directory, name))),
	});
}

/**
 * One run: every row, or with `raw` the file's text as written. `keep` limits the printed lines returned (the newest
 * are kept). Exit code 1 when there is no such run or its file is empty.
 */
export function logsShow(root: string, run = "latest", options: { raw?: boolean; keep?: number } = {}): Outcome {
	const directory = projectLogDir(root);
	const runs = runsOf(directory);
	const name = run === "latest" ? runs[0] : runs.find((r) => r === run || r === `${run}.jsonl`);
	if (!name) return failed(1, `logs: no run ${run} in ${directory}`);
	const file = join(directory, name);
	const code = statSync(file).size ? 0 : 1;
	const id = name.replace(/\.jsonl$/, "");
	if (options.raw) return done({ run: id, file, raw: readFileSync(file, "utf8") }, code);
	const rows = rowsOf(file);
	const keep = options.keep ?? Number.POSITIVE_INFINITY;
	let printed = rows.filter((r) => r.kind === "out").length;
	const omitted = Math.max(0, printed - keep);
	return done(
		{
			run: id,
			file,
			output_lines_omitted: omitted,
			rows: rows.filter((r) => r.kind !== "out" || printed-- <= keep),
		},
		code,
	);
}

export function logsGc(dryRun = false): Outcome {
	const policy = logPolicy();
	return done({
		dry_run: dryRun,
		removed: gcLogs({ dryRun }),
		retain_days: policy.retainDays,
		max_runs_per_project: policy.maxRunsPerProject,
	});
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "../core/main_module.ts";
import { gcLogs, logPolicy, projectLogDir } from "../core/run_log.ts";

const USAGE = `usage: logs list [--root PATH] [--limit N] [--json]   this project's runs, newest first (default limit 20)
       logs show [latest|RUN] [--root PATH] [--raw|--json]   one run: arguments, output, steps, aws commands, exit code
       logs path [--root PATH]                          where this project's logs live
       logs gc [--dry-run] [--json]                     apply retention now
       logs --help

Every run of suite, suite_slot, remote_suite and the machine expiry watcher writes one JSON-lines file, per project, under
$TESTPOOL_STATE_DIR, else $XDG_STATE_HOME/testpool, else ~/.local/state/testpool. --root defaults to the current directory.
A run with no end recorded was killed or is still going. Retention settings: adhoc_jobs/config/log.json.

exit codes: 0 done, 1 no such run, 2 usage error
`;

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

function summary(file: string): string {
	const rows = rowsOf(file);
	const start = rows.find((r) => r.kind === "run_start");
	const end = rows.find((r) => r.kind === "run_end");
	const steps = rows.filter((r) => r.kind === "step");
	const red = steps.filter((r) => r.verdict === "run" && r.ok === false).length;
	const state = end ? `rc ${String(end.rc)} in ${String(end.seconds)} s` : "no end recorded (still running or killed)";
	const args = Array.isArray(start?.argv) ? start.argv.join(" ") : "";
	return `${state}; ${steps.length} step(s), ${red} red  ${String(start?.tool ?? "?")} ${args}`.trimEnd();
}

function render(row: Row): string {
	const { t, kind, ...rest } = row;
	const clock = String(t).slice(11, 19);
	if (kind === "out") return `${clock} ${rest.stream === "stderr" ? "! " : "  "}${String(rest.line)}`;
	return `${clock} [${String(kind)}] ${JSON.stringify(rest)}`;
}

export function logsMain(argv: readonly string[], out: (line: string) => void = console.log): number {
	const [verb, ...rest] = argv;
	if (verb === "help" || verb === "--help" || verb === "-h") {
		out(USAGE.trimEnd());
		return 0;
	}
	let values: { root?: string; limit?: string; raw?: boolean; help?: boolean; json?: boolean; "dry-run"?: boolean };
	let positionals: string[];
	try {
		({ values, positionals } = parseArgs({
			args: rest,
			allowPositionals: true,
			options: {
				root: { type: "string" },
				limit: { type: "string" },
				raw: { type: "boolean" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
				"dry-run": { type: "boolean" },
			},
		}));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	}
	if (values.help) {
		out(USAGE.trimEnd());
		return 0;
	}
	const directory = projectLogDir(resolve(values.root ?? process.cwd()));
	if (verb === "path") {
		out(directory);
		return 0;
	}
	if (verb === "list") {
		const limit = values.limit === undefined ? 20 : Number(values.limit);
		if (!Number.isInteger(limit) || limit < 1) {
			console.error("logs: --limit must be a positive integer");
			return 2;
		}
		const runs = runsOf(directory);
		if (values.json) {
			out(
				JSON.stringify({
					directory,
					total: runs.length,
					runs: runs.slice(0, limit).map((name) => record(name, join(directory, name))),
				}),
			);
			return 0;
		}
		for (const name of runs.slice(0, limit))
			out(`${name.replace(/\.jsonl$/, "")}  ${summary(join(directory, name))}`);
		out(`${Math.min(limit, runs.length)} of ${runs.length} run(s) in ${directory}`);
		return 0;
	}
	if (verb === "show") {
		const runs = runsOf(directory);
		const wanted = positionals[0] ?? "latest";
		const name = wanted === "latest" ? runs[0] : runs.find((run) => run === wanted || run === `${wanted}.jsonl`);
		if (!name) {
			console.error(`logs: no run ${wanted} in ${directory}`);
			return 1;
		}
		const file = join(directory, name);
		if (values.json) out(JSON.stringify({ run: name.replace(/\.jsonl$/, ""), file, rows: rowsOf(file) }));
		else if (values.raw) out(readFileSync(file, "utf8").trimEnd());
		else for (const row of rowsOf(file)) out(render(row));
		return statSync(file).size ? 0 : 1;
	}
	if (verb === "gc") {
		const dryRun = values["dry-run"] ?? false;
		const gone = gcLogs({ dryRun });
		const policy = logPolicy();
		if (values.json) {
			out(JSON.stringify({ dry_run: dryRun, removed: gone }));
			return 0;
		}
		out(
			`${dryRun ? "would remove" : "removed"} ${gone.length} run log(s); keeping ${policy.retainDays} d, at most ${policy.maxRunsPerProject} per project`,
		);
		return 0;
	}
	process.stderr.write(USAGE);
	return 2;
}

if (isMainModule(import.meta.url)) process.exitCode = logsMain(process.argv.slice(2));

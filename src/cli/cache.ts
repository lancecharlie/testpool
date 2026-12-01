import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "../core/main_module.ts";
import { cachePolicy, cacheRoot, clearCaches, gcCaches, listProjects } from "../core/project_cache.ts";

const USAGE = `usage: cache status [--json]              each project's cache, its size and last use
       cache gc [--dry-run] [--json]      apply the lifecycle now; --dry-run only reports
       cache clear --root PATH [--json]   remove one project's cache
       cache clear --all [--json]         remove every project's cache
       cache --help

Each project has its own cache under $TESTPOOL_CACHE_DIR, else $XDG_CACHE_HOME/testpool, else ~/.cache/testpool. Clearing
a cache costs reruns and rebuilds, nothing else; run logs are kept separately. Gc also runs by itself at most once a day.
Lifecycle settings: adhoc_jobs/config/cache.json.

exit codes: 0 done, 1 not a testpool cache root, 2 usage error
`;

const mb = (bytes: number): string => `${(bytes / 1048576).toFixed(1)} MB`;

export function cacheMain(argv: readonly string[], out: (line: string) => void = console.log): number {
	const [verb, ...rest] = argv;
	if (verb === "help" || verb === "--help" || verb === "-h") {
		out(USAGE.trimEnd());
		return 0;
	}
	let values: { "dry-run"?: boolean; root?: string; all?: boolean; help?: boolean; json?: boolean };
	try {
		({ values } = parseArgs({
			args: rest,
			options: {
				"dry-run": { type: "boolean" },
				root: { type: "string" },
				all: { type: "boolean" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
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
	if (verb === "status") {
		const policy = cachePolicy();
		const projects = listProjects();
		if (values.json) {
			out(JSON.stringify({ root: cacheRoot(), policy, projects }));
			return 0;
		}
		out(`root: ${cacheRoot()}`);
		out(
			`policy: projects ${policy.ttlDays} d, green results ${policy.greenTtlDays} d, total ${policy.maxTotalMb} MB, gc every ${policy.gcIntervalHours} h`,
		);
		for (const p of projects)
			out(`${p.id}  ${mb(p.bytes)}  used ${new Date(p.lastUsed).toISOString()}  ${p.source ?? "source unknown"}`);
		out(`${projects.length} project(s), ${mb(projects.reduce((sum, p) => sum + p.bytes, 0))}`);
		return 0;
	}
	if (verb === "gc") {
		const dryRun = values["dry-run"] ?? false;
		const report = gcCaches({ dryRun });
		if (report.refused) {
			console.error(`cache: ${report.refused}`);
			return 1;
		}
		if (values.json) {
			out(JSON.stringify({ dry_run: dryRun, ...report }));
			return 0;
		}
		const verbPast = dryRun ? "would remove" : "removed";
		for (const r of report.removed) out(`${verbPast} ${r.id} (${r.why}, ${mb(r.bytes)})`);
		out(
			`${verbPast} ${report.removed.length} project(s), ${report.removedCheckouts} checkout(s), ${report.trimmedRows} ledger row(s); ${mb(report.keptBytes)} kept`,
		);
		return 0;
	}
	if (verb === "clear") {
		if (!values.root === !values.all) {
			console.error("cache clear needs exactly one of --root PATH or --all");
			return 2;
		}
		const gone = clearCaches(values.all ? { all: true } : { root: resolve(values.root ?? ".") });
		if (values.json) {
			out(JSON.stringify({ removed: gone }));
			return 0;
		}
		for (const id of gone) out(`removed ${id}`);
		out(`removed ${gone.length} project(s)`);
		return 0;
	}
	process.stderr.write(USAGE);
	return 2;
}

if (isMainModule(import.meta.url)) process.exitCode = cacheMain(process.argv.slice(2));

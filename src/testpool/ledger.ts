import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { lastRow } from "../ledger/queries.ts";
import { ledgerDirectory, recordCheck } from "../ledger/record.ts";
import type { SuiteLedger, TraceStore } from "./local_suite.ts";
import type { Functions } from "./py_blocks.ts";

// Raised when a change to a tracer can change what a traced run does or reads, so that no green stored under the
// earlier tracer is trusted. 2: the node tracer hands an entry file with an unknown extension back to CommonJS, so a
// child that ended at node's refusal before may run now.
const TRACE_VERSION = 2;

// traces.json beside checks.jsonl: label -> the files the last complete traced run read, and under "functions",
// label -> {python file -> qualnames that ran} for the files keyed by the functions that ran (py_blocks.ts). Loaded once
// per run; saving re-reads the file and replaces only the labels this run set, so two runs of one project lose at
// most a rerun. A file written before "functions" existed has none, and its steps are keyed by bytes as before.
export function traceStore(directory: string): TraceStore {
	const path = join(directory, "traces.json");
	type Stored = { traces: Record<string, string[]>; functions: Record<string, Functions> };
	const load = (): Stored => {
		const out: Stored = { traces: {}, functions: {} };
		try {
			const value = JSON.parse(readFileSync(path, "utf8")) as {
				version?: number;
				traces?: unknown;
				functions?: unknown;
			};
			if (value.version !== TRACE_VERSION || !value.traces || typeof value.traces !== "object") return out;
			for (const [label, files] of Object.entries(value.traces))
				if (Array.isArray(files) && files.every((f) => typeof f === "string")) out.traces[label] = files;
			if (value.functions && typeof value.functions === "object")
				for (const [label, map] of Object.entries(value.functions)) {
					const fns = functionsOrNull(map);
					if (fns && out.traces[label]) out.functions[label] = fns;
				}
			return out;
		} catch {
			return out; // none yet, or unreadable: every traced step runs
		}
	};
	let known: Stored | null = null;
	const changed = new Map<string, { files: readonly string[]; functions: Functions | null } | null>();
	return {
		get: (label) => {
			if (changed.has(label)) return changed.get(label)?.files ?? undefined;
			known ??= load();
			return known.traces[label];
		},
		functions: (label) => {
			if (changed.has(label)) return changed.get(label)?.functions ?? undefined;
			known ??= load();
			return known.functions[label];
		},
		set: (label, files, functions = null) => {
			changed.set(label, files ? { files, functions } : null);
		},
		save: async () => {
			if (!changed.size) return;
			const stored = load();
			for (const [label, entry] of changed) {
				delete stored.functions[label];
				if (entry) {
					stored.traces[label] = [...entry.files];
					if (entry.functions) stored.functions[label] = entry.functions;
				} else delete stored.traces[label];
			}
			await mkdir(directory, { recursive: true });
			const tmp = `${path}.${process.pid}.tmp`;
			await writeFile(tmp, JSON.stringify({ version: TRACE_VERSION, ...stored }));
			await rename(tmp, path);
			changed.clear();
		},
	};
}

export function functionsOrNull(value: unknown): Functions | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const out: Record<string, string[]> = {};
	for (const [file, names] of Object.entries(value)) {
		if (!Array.isArray(names) || !names.every((n) => typeof n === "string")) return null;
		out[file] = names;
	}
	return out;
}

// Persistence is opt-in and directory-scoped. The local suite never discovers the user's real ledger implicitly.
export function createSuiteLedger(options: {
	root: string;
	/** Default: this project's own ledger in its cache directory. */
	directory?: string;
	env?: NodeJS.ProcessEnv;
}): SuiteLedger {
	const directory = options.directory
		? resolve(options.root, options.directory)
		: ledgerDirectory(options.root, { ...process.env, ...options.env });
	const path = join(directory, "checks.jsonl");
	return {
		traces: traceStore(directory),
		blocksPath: join(directory, "py_blocks.json"),
		lastRow: (label, blob) => lastRow("suite_step", label, blob, path),
		record: async (row) => {
			await recordCheck(
				{
					check: "suite_step",
					scanned: 1,
					hits: row.result === "findings" ? 1 : 0,
					result: row.result,
					runner: "native-suite",
					note: row.label,
					blob: row.blob,
					elapsed: row.elapsed,
					arms: row.arms,
					retry: row.retry,
					runTs: row.runTs,
				},
				{
					cwd: options.root,
					env: { ...process.env, ...options.env, CHECK_LEDGER_DIR: directory },
				},
			);
		},
	};
}

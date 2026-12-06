import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "../core/process.ts";

// Keying a pytest step by the functions it ran (pytest_plugin/testpool_trace.py writes them, testpool_blocks.py
// fingerprints the files). A file the trace lists under "functions" is keyed by its skeleton and the bodies of those
// functions, not by its bytes, so an edit to a function the step never called leaves its key as it was.

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "pytest_plugin", "testpool_blocks.py");
const HELPER_TIMEOUT_MS = 120_000;

export interface PyBlocks {
	skeleton: string;
	defs: Record<string, string>;
	classes: string[];
}
// file -> the qualnames of its functions that ran
export type Functions = Readonly<Record<string, readonly string[]>>;

function isBlocks(value: unknown): value is PyBlocks {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.skeleton === "string" &&
		!!v.defs &&
		typeof v.defs === "object" &&
		Object.values(v.defs).every((d) => typeof d === "string") &&
		Array.isArray(v.classes) &&
		v.classes.every((c) => typeof c === "string")
	);
}

// What a file contributes to a key when keyed by the functions that ran: its skeleton, and for each qualname the
// body's hash, "class" for a class body, or "missing" when the file no longer defines it (renamed or deleted: rerun).
export function functionsPart(blocks: PyBlocks, ran: readonly string[]): string {
	const classes = new Set(blocks.classes);
	const lines = [...new Set(ran)]
		.sort()
		.map((name) => `${name}=${blocks.defs[name] ?? (classes.has(name) ? "class" : "missing")}`);
	return createHash("sha1")
		.update([`skeleton=${blocks.skeleton}`, ...lines].join("\n"))
		.digest("hex");
}

// Fingerprints by blob sha, kept on disk beside the project's ledger. An entry is only ever added, so a blob keeps the
// fingerprint it first got even if the project's Python changes later; null records a file the helper could not
// parse (keyed by its bytes instead).
export class PyBlockCache {
	private readonly entries = new Map<string, PyBlocks | null>();
	private readonly path: string | null;
	private readonly root: string;
	private readonly env: NodeJS.ProcessEnv | undefined;
	private dirty = false;
	constructor(path: string | null, root: string, env?: NodeJS.ProcessEnv) {
		this.path = path;
		this.root = root;
		this.env = env;
		if (!path) return;
		try {
			const value = JSON.parse(readFileSync(path, "utf8")) as { entries?: Record<string, unknown> };
			for (const [sha, entry] of Object.entries(value.entries ?? {}))
				if (entry === null || isBlocks(entry)) this.entries.set(sha, entry);
		} catch {
			/* none yet, or unreadable: fingerprints are computed again */
		}
	}

	// undefined: not fingerprinted (yet); null: cannot be, so the file is keyed by its bytes
	get(sha: string): PyBlocks | null | undefined {
		return this.entries.get(sha);
	}

	// Fingerprints the files whose blob has none yet, in one helper process run by the step's python.
	async fill(python: readonly string[], shas: ReadonlyMap<string, string>): Promise<void> {
		const missing = [...shas].filter(([, sha]) => !this.entries.has(sha)).map(([file]) => file);
		if (!missing.length) return;
		const scratch = await mkdtemp(join(tmpdir(), "testpool_blocks_"));
		try {
			const request = join(scratch, "request.json");
			await writeFile(request, JSON.stringify({ files: missing.map((file) => resolve(this.root, file)) }));
			const result = await runProcess([...python, HELPER, request], {
				cwd: this.root,
				timeoutMs: HELPER_TIMEOUT_MS,
				...(this.env ? { env: this.env } : {}),
			});
			if (result.exitCode !== 0) return; // no fingerprints: these files are keyed by their bytes
			let out: { files?: Record<string, unknown> };
			try {
				out = JSON.parse(result.stdout);
			} catch {
				return;
			}
			for (const file of missing) {
				const entry = out.files?.[resolve(this.root, file)];
				const sha = shas.get(file);
				if (entry === null) {
					if (sha) this.entries.set(sha, null);
				} else if (isBlocks(entry)) {
					// filed under the content it was computed from; an edit since the caller hashed it files it elsewhere
					const blob = (entry as unknown as { blob?: unknown }).blob;
					if (typeof blob === "string") {
						const { skeleton, defs, classes } = entry;
						this.entries.set(blob, { skeleton, defs, classes });
					}
				}
				this.dirty = true;
			}
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	}

	async save(): Promise<void> {
		if (!this.path || !this.dirty) return;
		await mkdir(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.${process.pid}.tmp`;
		await writeFile(tmp, JSON.stringify({ entries: Object.fromEntries(this.entries) }));
		await rename(tmp, this.path);
		this.dirty = false;
	}
}

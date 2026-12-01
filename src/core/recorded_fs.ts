import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { fileURLToPath } from "node:url";

// The registry check cache's input log (option 甲: inputs recorded explicitly, not by an audit hook). Every read on the
// check path imports its filesystem functions from here instead of node:fs; each call notes the path it touches in
// the log of the run it belongs to (AsyncLocalStorage), and does nothing more outside a recorded run. A test fails
// when a module on that path imports a read function from node:fs directly.
export interface InputLog {
	files: Set<string>; // opened: keyed by stat, absent ones must stay absent; their directories are keyed too
	dirs: Set<string>; // listed: keyed by the directory's stat
	probes: Set<string>; // stat'ed, lstat'ed, tested for access or resolved: keyed by stat and lstat
	sqlite: Map<string, unknown>; // databases opened, with their content key taken before the first read
}

const store = new AsyncLocalStorage<InputLog | null>();

export const newInputLog = (): InputLog => ({
	files: new Set(),
	dirs: new Set(),
	probes: new Set(),
	sqlite: new Map(),
});

// Run fn with every read under it noted in log.
export const recordInputs = <T>(log: InputLog, fn: () => Promise<T>): Promise<T> => store.run(log, fn);

// Run fn with nothing noted: reads that belong to the cache itself or to the ledger row written after the answer.
export const unrecorded = <T>(fn: () => Promise<T>): Promise<T> => store.run(null, fn);

type Pathish = fs.PathLike | fsp.FileHandle;

function pathOf(path: Pathish): string | null {
	if (typeof path === "string") return path;
	if (path instanceof URL) return fileURLToPath(path);
	if (Buffer.isBuffer(path)) return path.toString();
	return null;
}

function note(kind: Exclude<keyof InputLog, "sqlite">, path: Pathish): void {
	const log = store.getStore();
	const shown = pathOf(path);
	if (log && shown !== null) log[kind].add(shown);
}

// The check cache installs its content key for sqlite stores (registry_fast._append_only_key); it is taken when the
// run first opens a store, so a store appended to while the run reads it is not stored as the answer's input.
let sqliteKeyer: ((path: string) => Promise<unknown>) | null = null;
export function setSqliteKeyer(keyer: (path: string) => Promise<unknown>): void {
	sqliteKeyer = keyer;
}

export async function noteSqlite(path: string): Promise<void> {
	const log = store.getStore();
	if (!log || log.sqlite.has(path)) return;
	const keyer = sqliteKeyer;
	log.sqlite.set(path, keyer ? await unrecorded(() => keyer(path)) : null);
}

// The node:fs read functions, same signatures. Each is the node function after a note of its path.
export const readFile = ((...args: Parameters<typeof fsp.readFile>) => {
	note("files", args[0]);
	return fsp.readFile(...args);
}) as typeof fsp.readFile;

export const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
	if (typeof args[0] !== "number") note("files", args[0]);
	return fs.readFileSync(...args);
}) as typeof fs.readFileSync;

export const open = ((...args: Parameters<typeof fsp.open>) => {
	note("files", args[0]);
	return fsp.open(...args);
}) as typeof fsp.open;

export const readdir = ((...args: Parameters<typeof fsp.readdir>) => {
	note("dirs", args[0]);
	return fsp.readdir(...args);
}) as typeof fsp.readdir;

export const readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
	note("dirs", args[0]);
	return fs.readdirSync(...args);
}) as typeof fs.readdirSync;

export const stat = ((...args: Parameters<typeof fsp.stat>) => {
	note("probes", args[0]);
	return fsp.stat(...args);
}) as typeof fsp.stat;

export const statSync = ((...args: Parameters<typeof fs.statSync>) => {
	note("probes", args[0]);
	return fs.statSync(...args);
}) as typeof fs.statSync;

export const lstat = ((...args: Parameters<typeof fsp.lstat>) => {
	note("probes", args[0]);
	return fsp.lstat(...args);
}) as typeof fsp.lstat;

export const lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
	note("probes", args[0]);
	return fs.lstatSync(...args);
}) as typeof fs.lstatSync;

export const access = ((...args: Parameters<typeof fsp.access>) => {
	note("probes", args[0]);
	return fsp.access(...args);
}) as typeof fsp.access;

export const accessSync = ((...args: Parameters<typeof fs.accessSync>) => {
	note("probes", args[0]);
	return fs.accessSync(...args);
}) as typeof fs.accessSync;

export const existsSync = ((path: fs.PathLike) => {
	note("probes", path);
	return fs.existsSync(path);
}) as typeof fs.existsSync;

export const realpath = ((...args: Parameters<typeof fsp.realpath>) => {
	note("probes", args[0]);
	return fsp.realpath(...args);
}) as typeof fsp.realpath;

export const realpathSync = ((...args: Parameters<typeof fs.realpathSync>) => {
	note("probes", args[0]);
	return fs.realpathSync(...args);
}) as typeof fs.realpathSync;

export const readlinkSync = ((...args: Parameters<typeof fs.readlinkSync>) => {
	note("probes", args[0]);
	return fs.readlinkSync(...args);
}) as typeof fs.readlinkSync;

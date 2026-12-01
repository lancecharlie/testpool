// Loaded with NODE_OPTIONS=--import by testpool when it may skip unchanged node:test, Jest and Vitest files, so every
// node process of a test run loads it, children included. It records the paths under TESTPOOL_TRACE_ROOT that the run
// read or checked through node:fs (found or not), and appends to TESTPOOL_TRACE_FILE one "start" line when a process
// loads it and one "end" line when that process exits: {"pid", "complete", "why", "files"}. testpool counts the trace
// only when every process that started also ended. A process whose entry file this hands back (see "the entry file"
// below) appends one line more before that file runs, with "complete" false, the reason, no files and no "end".
//
// The static import closure covers modules; this covers what the code reads at run time (fixtures by computed path).
// "complete" is false when the run depended on what this cannot see: it listed a directory under the root, started a
// process that is not node with this file loaded (git, a shell), or started a worker thread (this file loads there
// too and writes lines of its own under the process's pid; the thread's start is said in the end line of the thread
// that started it). A listing or a process is the test runner's own, and does not count, only when the stack shows
// the runner (node's test runner, Jest, Vitest) and no code of the project; one an installed package makes on a
// later tick shows neither, so it counts.
//
// Being an --import, this file changes one thing about every process it is loaded in, traced or not, and takes it
// back where it can and can say so in a trace: see "the entry file" below.
import fs from "node:fs";
import nodeModule, { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { compileFunction } from "node:vm";
import { isMainThread } from "node:worker_threads";

const OUT = process.env.TESTPOOL_TRACE_FILE;
const ROOT = process.env.TESTPOOL_TRACE_ROOT;
const SELF = fileURLToPath(import.meta.url);

// The entry file. Any --import sends a program's entry file through node's ES module loader, which refuses an
// extension it does not know (ERR_UNKNOWN_FILE_EXTENSION); node alone runs such a file as CommonJS: a script started
// by its "#!" line under a name such as powershell.exe. This file is an --import, so it hands that one file back to
// the CommonJS loader, where node alone would have run it. That is when all of this holds; when any of it is in doubt
// the refusal stands, as it did before this file handed anything back:
// - node is 24 from 24.12.0, or 26: measured on 24.12.0 to 24.22.3 and on 26.0.0 to 26.13.1, and a later minor of
//   either is let through unmeasured (NO_HAND_BACK says which of the conditions of this block fails). On any other no hook below is registered: on node 22 and on 24 up to
//   24.11.0, a load hook that does nothing but pass on already takes CommonJS files off node's CommonJS loader.
//   24.11.1 behaves as 24.12.0 does and is left out with the rest of its minor;
// - this node has what the lines below ask with: a debugger (process.features.inspector, false on a node built
//   without the inspector), module.registerHooks and module.findPackageJSON. All three hold on every node measured
//   inside the version gate, so no case goes red without them; they are asked so that a node without one leaves
//   the refusal standing and still loads this file;
// - the process was given testpool's trace file (TESTPOOL_TRACE_FILE). A process whose entry file is handed back
//   says so there before the file runs (below); one with nowhere to say it would rest on the process that started
//   it, which may leave no last line. Without the variable, or with an empty one, this file registers no hook and
//   a process ends as it did in 0.6.1 (what this file imports is loaded either way). Without this condition the
//   write below would fail for want of a file and leave the refusal standing too, but that refusal would come up
//   through this file's hook and show it on its stack;
// - this is the program's main thread. A worker thread reads a copy of the environment that the program may have
//   changed since node read it, and V8's list there holds that thread's scripts only: a worker's file is refused;
// - the file is an entry point: node resolved it for no importing module (the hook's parentURL is undefined, which
//   node documents as the entry point). node's test runner resolves the test files it loads into its own process the
//   same way and node alone refuses those; --test is not among the options below, so there the refusal stands;
// - the process asks for nothing else: every item of the command line and of NODE_OPTIONS is one of this file's own
//   options (its --import, and the exclusion that keeps it out of the coverage report), or one of the options node's
//   test runner writes on the command line of every test file (RUNNER_OPTIONS). Any other option leaves the refusal
//   standing, one that changes nothing included: this does not decide which options send an entry to the ES loader
//   (a loader, --entry-url) or bring options of their own (--env-file, a configuration file). This is asked first, so
//   a process with an option of its own opens no debugger session;
// - nothing but node's own code and this file has run in this thread, by V8's own list of the scripts it holds: this
//   file is on it, and every other script is one of node's own, which carry no name given in a sourceURL comment. A
//   file loaded by --import or --require is on that list for as long as V8 holds its script, however it was asked
//   for and whatever it changed afterwards (process.execArgv, NODE_OPTIONS, require.cache), so with this the command
//   line and NODE_OPTIONS are as node read them. V8 is asked only about an entry point: an import the program handles
//   opens no debugger session;
// - the nearest package.json, looked for as node does, is one node's own reader takes, and JSON.parse reads from it
//   no "type" or "commonjs". Any other "type" leaves the refusal standing, one node reads as none included
//   ("Module", a file that starts with a byte order mark), and so does a text JSON.parse does not read though
//   node's reader does (a second value after the first, a value JSON does not allow in a field node does not look
//   at). So does a package.json that is a link to a file for which another package.json, or none, is the nearest
//   (any file outside its own directory): module.findPackageJSON follows the link before it looks, and what it
//   answers is then not this file. node's reader takes a key for "type" only as it is written and JSON.parse also
//   one written with an escape, so the two can differ on which "type" is the last one: "commonjs" in a text that
//   holds a backslash followed by u leaves the refusal standing too. That is wider than a \u escape: an escaped
//   backslash before a u ("tools\\update") is taken for one;
// - the file compiles as CommonJS: one with ES module syntax node alone refuses for its extension too.
// A later import of the file is refused as node alone refuses it, with the error of the first refusal (the same
// object each time), and also where a hook the program registered since would have loaded the file; require gets
// it from the CommonJS cache.
// A process whose entry file is handed back says so in its trace file by a line written before the file runs: what
// decided here is in no key, and a process that is killed, replaces itself (process.execve) or was given no root to
// record under writes no last line. Where that line cannot be written, the refusal stands: for a process given the
// file and no root, since one given both wrote its first line to that file when this file loaded, or ended at that
// write's error. A file that is a FIFO nobody reads holds the process at whichever of the two writes comes first.
// The line goes to the file the process was given: a program that names another file in TESTPOOL_TRACE_FILE takes
// it out of the run's trace.
// A file handed back runs as the same file named .cjs runs under any --import, which a program can tell from how
// node alone runs it: the README names the ways measured (module.id and module.parent among them).
// Not seen: a preload written to hide that it ran, by replacing what this file calls or by leaving V8's list (a
// script V8 no longer holds). This file is then wrong about a file such a program asked node to refuse.
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map(Number);
// Why a refusal of this process stands whatever the file: said in the trace by the refusal's line (see the
// uncaughtExceptionMonitor below), null where the block below may hand a file back.
const NO_HAND_BACK =
	nodeMajor !== 26 && !(nodeMajor === 24 && nodeMinor >= 12)
		? `node ${process.versions.node} is not a version the tracer hands files back on (24 from 24.12.0, and 26)`
		: !isMainThread
			? "it was in a worker thread, where the tracer hands nothing back"
			: !process.features.inspector
				? "this node was built without the inspector, which the tracer asks before it hands a file back"
				: typeof nodeModule.registerHooks !== "function" || typeof nodeModule.findPackageJSON !== "function"
					? "this node has no module.registerHooks or module.findPackageJSON"
					: null;
// For each refusal the block below left standing, the condition that decided it: the error is node's own object,
// which reaches the monitor below unchanged.
const refusalReasons = new WeakMap();
if (NO_HAND_BACK === null && OUT) {
	// taken before the block below wraps them: what this reads to decide is not what the test read
	const readFileSync = fs.readFileSync;
	const appendFileSync = fs.appendFileSync;
	const getBuiltinModule = process.getBuiltinModule;
	const findPackageJSON = nodeModule.findPackageJSON;
	// this file's own options, as runners.ts (tracerNodeOptions) writes them: the --import, and the exclusion that keeps
	// this file out of node's coverage report
	const OWN = new Set([`--import=${import.meta.url}`, `--test-coverage-exclude=${SELF}`]);
	// The names node's test runner writes on the command line of a test file's process, which fork passes on: its
	// own defaults, most with a value (measured: 24.16.0, 24.22.3, 26.0.0, 26.5.0, 26.13.1). A name a later node adds
	// leaves the refusal standing for a file forked from a test file, and the test "started with fork from a test
	// file, it runs" goes red on that node.
	const RUNNER_OPTIONS = new Set([
		"--cpu-prof-interval",
		"--experimental-addon-modules",
		"--heap-prof-interval",
		"--heapsnapshot-near-heap-limit",
		"--inspect-port",
		"--inspect-publish-uid",
		"--max-http-header-size",
		"--network-family-autoselection-attempt-timeout",
		"--node-snapshot",
		"--report-signal",
		"--secure-heap",
		"--secure-heap-min",
		"--stack-trace-limit",
		"--test-concurrency",
		"--test-coverage-branches",
		"--test-coverage-functions",
		"--test-coverage-lines",
		"--test-isolation",
		"--test-timeout",
		"--tls-cipher-list",
		"--trace-event-file-pattern",
		"--use-largepages",
		"--v8-pool-size",
		"--watch-kill-signal",
	]);
	// V8 lists every script it holds to a debugger that has just been enabled, before post returns. Closing the
	// session ends the debugger with it, so that this leaves no session of its own in the process; no case goes red
	// without the disconnect (measured: a program with a debugger statement runs to its end with the session left
	// open). A list without this file is not V8's whole list: the debugger did not answer, or something stands between
	// it and this file. A script named node:... by a sourceURL comment is not node's.
	const nothingElseRan = () => {
		const session = new (getBuiltinModule.call(process, "node:inspector").Session)();
		const scripts = [];
		session.connect();
		try {
			session.on("Debugger.scriptParsed", (message) => scripts.push(message.params));
			session.post("Debugger.enable");
		} finally {
			session.disconnect();
		}
		const own = (script) => script.url === import.meta.url;
		const nodes = (script) => String(script.url).startsWith("node:") && script.hasSourceURL !== true;
		return scripts.some(own) && scripts.every((script) => own(script) || nodes(script));
	};
	const entries = new Set();
	let handedBack = null; // { url, refusal }: the entry file this handed back to the CommonJS loader
	// null when node alone runs the file; otherwise the condition, first met, that leaves the refusal standing
	const whyRefusalStands = (url) => {
		if (!entries.has(url)) return "the file refused was not the process's entry file";
		const asked = [
			...process.execArgv.filter((arg) => !OWN.has(arg) && !RUNNER_OPTIONS.has(arg.split("=")[0])),
			...String(process.env.NODE_OPTIONS ?? "")
				.split(/\s+/)
				.filter((option) => option && !OWN.has(option)),
		];
		if (asked.length > 0) return `the process was asked for something besides the tracer: ${asked.join(" ")}`;
		if (!nothingElseRan()) return "a script that is neither node's nor the tracer's ran before the entry file";
		const file = fileURLToPath(url);
		// From here on this reads the program's own files. Whatever they hold or lack that stops it (a package.json or
		// an entry that cannot be read, one node's reader does not take, a file that does not compile as CommonJS) leaves
		// the refusal standing; a mistake in the lines above is not caught here.
		try {
			// node tries each directory above the file but the topmost, and stops at one named node_modules
			for (
				let dir = path.dirname(file);
				path.dirname(dir) !== dir && path.basename(dir) !== "node_modules";
				dir = path.dirname(dir)
			) {
				const nearest = path.join(dir, "package.json");
				let text;
				try {
					text = readFileSync(nearest, "utf8");
				} catch (error) {
					if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
					throw error;
				}
				// node's own reader throws for a file it does not take (not an object, a "name" or "type" that is no string)
				if (findPackageJSON(pathToFileURL(nearest).href) !== nearest)
					return `${nearest} is not the package.json node finds for it, or not one node's own reader takes`;
				const type = JSON.parse(text).type;
				if (type !== undefined && type !== "commonjs") return `${nearest} gives "type" ${JSON.stringify(type)}`;
				// node's reader does not take a key written with an escape for "type", and JSON.parse does. Any backslash
				// before a u counts, an escaped one too ("tools\\update"): wider than the escape, on the side of refusing
				if (type === "commonjs" && text.includes("\\u")) return `${nearest} holds a backslash followed by u`;
				break;
			}
		} catch (error) {
			return `the tracer could not read the package.json nearest the file: ${firstLine(error)}`;
		}
		try {
			compileFunction(readFileSync(file, "utf8"), ["exports", "require", "module", "__filename", "__dirname"]);
		} catch (error) {
			return `the file does not compile as CommonJS: ${firstLine(error)}`;
		}
		return null;
	};
	nodeModule.registerHooks({
		load(url, context, nextLoad) {
			try {
				return nextLoad(url, context);
			} catch (error) {
				if (error?.code !== "ERR_UNKNOWN_FILE_EXTENSION") throw error;
				const stands = whyRefusalStands(url);
				if (stands !== null) {
					refusalReasons.set(error, stands);
					throw error;
				}
				// Said in the trace before the file runs and by this line alone: a process that is killed or replaces
				// itself never reaches its exit listener, and one given the trace file and no root has none.
				try {
					appendFileSync(
						OUT,
						`${JSON.stringify({ pid: process.pid, complete: false, why: "ran an entry file whose extension node does not know: this tracer handed it back, and on another node or started another way the process ends at node's refusal", files: [] })}\n`,
					);
				} catch (writeError) {
					// not said, so not handed back; the write's own error goes with the refusal
					refusalReasons.set(error, `the tracer could not write to its trace file: ${firstLine(writeError)}`);
					try {
						if (error.cause === undefined) error.cause = writeError;
					} catch {
						/* an error that takes no cause still ends the process at the refusal */
					}
					throw error;
				}
				handedBack = { url, refusal: error };
				return { format: "commonjs", shortCircuit: true };
			}
		},
		resolve(specifier, context, nextResolve) {
			const result = nextResolve(specifier, context);
			if (context?.parentURL === undefined) entries.add(result?.url);
			if (handedBack !== null && result?.url === handedBack.url && context?.conditions?.includes("import"))
				throw handedBack.refusal;
			return result;
		},
	});
}

if (OUT && ROOT) {
	const roots = [...new Set([path.resolve(ROOT), safeReal(ROOT)])].filter(Boolean);
	const paths = new Set();
	const state = { complete: true, why: null };
	const appendFileSync = fs.appendFileSync;
	const realpathSync = fs.realpathSync;
	const statSync = fs.statSync;
	const reals = new Map();
	// A package under node_modules that is a symlink into the root (a workspace package) is the project's code: a path
	// through it is keyed under its in-root name
	const throughNodeModules = (parts) => {
		const at = parts.lastIndexOf("node_modules");
		const end = at + (parts[at + 1]?.startsWith("@") ? 3 : 2);
		if (at < 0 || end > parts.length) return null;
		const dir = parts.slice(0, end).join(path.sep);
		if (!reals.has(dir)) {
			let real = null;
			try {
				real = realpathSync(dir);
			} catch {}
			reals.set(dir, real);
		}
		const real = reals.get(dir);
		return real ? path.join(real, ...parts.slice(end)) : null;
	};

	// The path under the root, or null. A path under node_modules is kept as it is (testpool keeps it only when git
	// tracks it: a committed fixture, not an installed package), or under its in-root name when the package is a
	// symlink into the root (a workspace package).
	const locate = (value) => {
		let text;
		if (typeof value === "string") text = value;
		else if (value instanceof URL) text = value.protocol === "file:" ? fileURLToPath(value) : null;
		else if (value instanceof Uint8Array) text = Buffer.from(value).toString();
		if (!text) return null;
		const full = path.resolve(text);
		for (const root of roots) {
			const rel = path.relative(root, full);
			if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
			const parts = rel.split(path.sep);
			if (parts.includes(".git")) return null;
			if (parts.includes("node_modules")) {
				const real = throughNodeModules(full.split(path.sep));
				if (real && real !== full && !real.split(path.sep).includes("node_modules")) return locate(real);
			}
			return parts.join("/");
		}
		return null;
	};
	// The project's own path: as locate, but nothing installed under node_modules
	const inside = (value) => {
		const rel = locate(value);
		return rel === null || rel.split("/").includes("node_modules") ? null : rel;
	};
	const record = (value) => {
		const rel = locate(value);
		if (rel !== null) paths.add(rel);
	};
	const incomplete = (why) => {
		if (state.complete) {
			state.complete = false;
			state.why = why;
		}
	};
	// Whether the call may be the test's rather than the runner's: true unless the stack shows a test runner's own code
	// and no code of the project (a frame under the root, outside node_modules and this file).
	const RUNNER =
		/(?:^node:internal\/test_runner\/|[/\\]node_modules[/\\](?:jest|jest-[^/\\]+|@jest[/\\][^/\\]+|vitest|@vitest[/\\][^/\\]+|vite|vite-node|tinypool)[/\\])/;
	const byTestCode = () => {
		// the default of 10 frames cuts the runner's own frame off a deep call
		const limit = Error.stackTraceLimit;
		Error.stackTraceLimit = Number.POSITIVE_INFINITY;
		const stack = new Error().stack ?? "";
		Error.stackTraceLimit = limit;
		let runner = false;
		for (const line of stack.split("\n").slice(1)) {
			const m = /\(?((?:file:\/\/)?\/[^():]+|node:[^():]+):\d+:\d+\)?\s*$/.exec(line);
			if (!m) continue;
			const file = m[1].startsWith("file://") ? fileURLToPath(m[1]) : m[1];
			if (file === SELF) continue;
			// node's own modules (node:internal/...) are no path, so never the project's
			if (!file.startsWith("node:") && inside(file) !== null) return true;
			if (RUNNER.test(file)) runner = true;
		}
		return !runner;
	};

	const wrap = (owner, name, before) => {
		const original = owner?.[name];
		if (typeof original !== "function") return;
		const wrapped = function (...args) {
			before(args);
			return original.apply(this, args);
		};
		Object.defineProperty(wrapped, "name", { value: original.name });
		if (typeof original.native === "function") {
			const native = original.native;
			wrapped.native = function (...args) {
				before(args);
				return native.apply(this, args);
			};
		}
		// util.promisify reads this symbol off the function it is given: without it promisify(execFile) resolves to
		// the bare stdout string instead of { stdout, stderr }, and promisify(fs.exists) rejects with `true`
		const custom = original[promisify.custom];
		if (typeof custom === "function") {
			Object.defineProperty(wrapped, promisify.custom, {
				value(...args) {
					before(args);
					return custom.apply(this, args);
				},
				configurable: true,
			});
		}
		owner[name] = wrapped;
	};
	const reads = (args) => record(args[0]);
	// a directory copied in C++ lists it unseen, and the copies are read outside the root
	const copies = (args) => {
		record(args[0]);
		const source = inside(args[0]);
		if (source === null && !roots.includes(path.resolve(String(args[0])))) return;
		let isDir = false;
		try {
			isDir = statSync(args[0]).isDirectory();
		} catch {}
		if (isDir) incomplete(`copied the directory ${String(args[0])}`);
	};
	const lists = (args) => {
		const rel = typeof args[0] === "number" ? "" : inside(args[0] ?? ".");
		const isRoot = typeof args[0] !== "number" && roots.includes(path.resolve(String(args[0] ?? ".")));
		if ((rel !== null || isRoot) && byTestCode()) incomplete(`listed ${String(args[0])}`);
	};
	const globs = (args) => {
		if (byTestCode()) incomplete(`globbed ${String(args[0])}`);
	};

	for (const name of [
		"readFileSync",
		"readFile",
		"openSync",
		"open",
		"createReadStream",
		"statSync",
		"stat",
		"lstatSync",
		"lstat",
		"existsSync",
		"exists",
		"accessSync",
		"access",
		"readlinkSync",
		"readlink",
		"copyFileSync",
		"copyFile",
		"openAsBlob",
		"realpathSync",
		"realpath",
		"statfsSync",
		"statfs",
	])
		wrap(fs, name, reads);
	for (const name of ["readFile", "open", "stat", "lstat", "access", "readlink", "copyFile", "realpath", "statfs"])
		wrap(fs.promises, name, reads);
	for (const name of ["cpSync", "cp"]) wrap(fs, name, copies);
	wrap(fs.promises, "cp", copies);
	wrap(process, "loadEnvFile", (args) => record(args[0] ?? ".env"));
	// a link to a path under the root lets the run read it under a name outside the root, unseen
	const links = (args) => {
		const target =
			typeof args[0] === "string" && typeof args[1] === "string"
				? path.resolve(path.dirname(path.resolve(args[1])), args[0])
				: args[0];
		if (inside(target) !== null || roots.includes(path.resolve(String(target))))
			incomplete(`linked to ${String(args[0])}`);
	};
	for (const name of ["symlinkSync", "symlink", "linkSync", "link"]) wrap(fs, name, links);
	for (const name of ["symlink", "link"]) wrap(fs.promises, name, links);
	for (const name of ["readdirSync", "readdir", "opendirSync", "opendir", "watch", "watchFile"]) wrap(fs, name, lists);
	for (const name of ["readdir", "opendir", "watch"]) wrap(fs.promises, name, lists);
	for (const name of ["globSync", "glob"]) wrap(fs, name, globs);
	wrap(fs.promises, "glob", globs);

	// A node child that inherits this environment loads this file and reports for itself; anything else is unseen.
	const isNode = (command) => {
		if (typeof command !== "string") return false;
		return command === process.execPath || path.basename(command) === "node";
	};
	const inherits = (spawnOptions) => {
		const env =
			spawnOptions && typeof spawnOptions === "object" && !Array.isArray(spawnOptions)
				? spawnOptions.env
				: undefined;
		// no env given: the child gets process.env as it is now, which the test may have changed
		const given = env ?? process.env;
		const nodeOptions = String(given.NODE_OPTIONS ?? "");
		return given.TESTPOOL_TRACE_FILE === OUT && (nodeOptions.includes(import.meta.url) || nodeOptions.includes(SELF));
	};
	const optionsOf = (args) => args.find((a) => a && typeof a === "object" && !Array.isArray(a));
	const spawns = (kind) => (args) => {
		const node = kind === "fork" || (kind !== "shell" && isNode(args[0]));
		if ((!node || !inherits(optionsOf(args))) && byTestCode()) incomplete(`started ${String(args[0])}`);
	};
	const childProcess = await import("node:child_process");
	const cp = childProcess.default;
	for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) wrap(cp, name, spawns("file"));
	for (const name of ["exec", "execSync"]) wrap(cp, name, spawns("shell"));
	wrap(cp, "fork", spawns("fork"));
	const workers = (await import("node:worker_threads")).default;
	const Worker = workers.Worker;
	workers.Worker = class extends Worker {
		constructor(...args) {
			incomplete("started a worker thread");
			super(...args);
		}
	};
	syncBuiltinESMExports();

	// node resolves import and require through its own bindings, not node:fs, so a module looked for and not found is
	// recorded here: the files that would have satisfied it, so that adding one (an optional local override) changes
	// the key. A module found is recorded too.
	const CANDIDATES = [".js", ".mjs", ".cjs", ".json", ".node", ".ts", ".mts", ".cts"];
	if (typeof nodeModule.registerHooks === "function") {
		nodeModule.registerHooks({
			resolve(specifier, context, nextResolve) {
				try {
					const result = nextResolve(specifier, context);
					if (typeof result?.url === "string" && result.url.startsWith("file:")) {
						const file = fileURLToPath(result.url);
						record(file);
						// the nearest package.json's "type" decides how node loads the file: every one up to the root counts,
						// found or not
						for (
							let dir = path.dirname(file);
							inside(dir) !== null || roots.includes(dir);
							dir = path.dirname(dir)
						) {
							record(path.join(dir, "package.json"));
							if (roots.includes(dir)) break;
						}
					}
					if (specifier === "node:sqlite" || specifier === "sqlite")
						incomplete("loaded node:sqlite, which reads in C++");
					return result;
				} catch (error) {
					// a bare or #imports specifier from the project's own code: what would have satisfied it is not known here
					if (
						!/^(?:\.{0,2}\/|file:|node:)/.test(specifier) &&
						context?.parentURL?.startsWith("file:") &&
						inside(new URL(context.parentURL)) !== null
					)
						incomplete(`could not find ${specifier}`);
					if (/^(?:\.{0,2}\/|file:)/.test(specifier) && context?.parentURL?.startsWith("file:")) {
						try {
							const base = fileURLToPath(new URL(specifier, context.parentURL));
							for (const p of [
								base,
								...CANDIDATES.map((s) => base + s),
								...CANDIDATES.map((s) => path.join(base, `index${s}`)),
								path.join(base, "package.json"),
							])
								record(p);
						} catch {
							incomplete(`could not tell what ${specifier} would have resolved to`);
						}
					}
					throw error;
				}
			},
		});
	} else incomplete("this node has no module.registerHooks, so a module it did not find is not seen");
	// hooks registered with module.register run on a thread this file is not loaded in
	wrap(nodeModule, "register", () => incomplete("registered module hooks, which run where this cannot see"));
	wrap(process, "getBuiltinModule", (args) => {
		if (args[0] === "node:sqlite" || args[0] === "sqlite") incomplete("loaded node:sqlite, which reads in C++");
	});
	syncBuiltinESMExports();

	// Whether an entry file of an extension node does not know is handed back depends on node's version and on how
	// the process was started, which no key holds, and the file may lie where no trace sees it (outside the root,
	// behind a link). So a test with such a process is not skipped, whichever way it went. A process whose entry file
	// was handed back has said so by the line the hand-back writes. A process that ends at node's refusal may have run
	// with no tracer loaded, when the file refused is its entry file and the refusal this file's doing: said here, and
	// for every process the refusal ends once this file is loaded, an import node alone refuses too included, since
	// which file was refused is not asked. A refusal the program caught (an import() it handles) does not come here,
	// and neither does one that ends the process before this file is loaded (an --import ahead of this one in
	// NODE_OPTIONS that names such a file): that process leaves no line at all.
	process.on("uncaughtExceptionMonitor", (error) => {
		let code;
		try {
			code = error?.code;
		} catch {
			return; // what the program threw answers for itself, and is not node's refusal
		}
		if (code !== "ERR_UNKNOWN_FILE_EXTENSION") return;
		const stood = refusalReasons.get(error) ?? NO_HAND_BACK;
		incomplete(
			`ended at node's refusal of a file whose extension it does not know: ${stood === null ? "the tracer does not tell whether node alone refuses it too" : `the refusal stood because ${stood}`}`,
		);
	});

	appendFileSync(OUT, `${JSON.stringify({ pid: process.pid, start: true })}\n`);
	process.on("exit", () => {
		try {
			appendFileSync(
				OUT,
				`${JSON.stringify({ pid: process.pid, end: true, complete: state.complete, why: state.why, files: [...paths].sort() })}\n`,
			);
		} catch {
			/* an unwritten end line leaves the trace incomplete, which is safe */
		}
	});
}

// The first line of what was thrown, for a reason written into one line of the trace
function firstLine(error) {
	try {
		return String(error?.message ?? error).split("\n")[0];
	} catch {
		return "an error whose message cannot be read";
	}
}

function safeReal(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
}

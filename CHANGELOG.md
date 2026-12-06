# Changelog

Versions follow semantic versioning, and each release is the git tag `vX.Y.Z`. The public interface is the MCP tools, their parameters, exit codes and reply fields (up to 0.6.x it also held the CLI's commands, options and `--json` fields). Removing or changing any of these is a major release, adding one is a minor release, and a fix is a patch.

While the version is 0.x, a breaking change bumps the minor number instead.

## 0.8.0 - 2026-12-06

Changed:
- On Python 3.12 and later, a pytest file is keyed by the functions it ran, not by every byte of every module it imported. A source file the run only imported is keyed by its skeleton (module-level code, class bodies, function headers and docstrings) and the bodies of the functions that ran in it, so an edit inside a function the file never called, or to a comment, no longer reruns it. In networkx, where every test imports the whole package, an edit to the body of `find_cycle` reran all 225 test files; it now reruns 4. Files a test opens or checks as data are keyed by their bytes as before. A file skipped under an earlier key keeps that key until it next runs.

Added:
- `ledger/py_blocks.json` in each project's cache: fingerprints of Python source files by blob sha.

## 0.7.2 - 2026-12-06

Fixed:
- A node:test file that defines no test passed: node reports such a file as one passing test named after the file (`tests 1`, `pass 1`), and the count alone believed it. It now fails like any step that ran nothing, on this machine and in `testpool_remote_verify`. A test literally named after its own file is misread the same way and fails.

## 0.7.1 - 2026-12-06

Fixed:
- The lock file pins `cross-spawn` 7.1.2 (was 7.0.6), which the MCP SDK uses to start a pinned release's server. 7.0.x allowed command and argument injection on Windows (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f). No other change.

## 0.7.0 - 2026-12-06

testpool is an MCP server only. The `testpool` command and every CLI under `src/cli/` are gone; each capability they had is an MCP tool or argument, and the tools run inside the server's process instead of starting a CLI child per call.

Removed:
- The `testpool` command (`package.json` `bin` has `testpool-mcp` only), `testpool --use`, `testpool --version` and the npm scripts `suite`, `suite-slot`, `cache`, `logs` and `remote`. Register the server with `claude mcp add --scope user testpool -- node <clone>/src/mcp/server.ts`; a pinned release is `version` on any call. Where each command went: `suite` → `testpool_suite` (`--list` → `testpool_list`, `--remote --yes` → `testpool_remote_shared` with `confirm_cost`), `slot run -- testpool suite` → `slot` on `testpool_suite`, `slot run -- CMD` → `testpool_slot_run`, `slot status` → `testpool_slot_status`, `remote <verb>` → `testpool_remote_<verb>`, `cache <verb>` → `testpool_cache_<verb>`, `logs list|show|gc` → `testpool_logs_list|show|gc` (`--raw` → `raw`, `logs path` → `directory` in `testpool_logs_list`).

Added:
- `testpool_slot_status`, `testpool_slot_run` and `testpool_logs_gc`; `slot` on `testpool_suite`; `raw` on `testpool_logs_show`; `directory` in `testpool_logs_list`'s result.
- A successful reply carries `warnings` when the call's run log could not be written.

Changed:
- Calls run in the server's process: `testpool_list` answers in about 1 ms where 0.6.5 took 153 ms, `testpool_logs_list` 0.3 ms (104), `testpool_cache_status` 5 ms (92), a cached `testpool_suite` 47 ms (207); medians of 10 calls on a repository with one node:test file. The remote tools run in one worker thread of the server, one call at a time.
- `version` forwards the call, without `version`, to that release's own MCP server, and returns its reply as it is. The server answers nothing else while a release named for the first time installs.
- Run log files are named to the millisecond (`20261206T072229123Z-<pid>-<tool>.jsonl`), since one process writes many; one log is one tool call. Older names are still read and pruned.
- `testpool_remote_shared` refuses `cache: false` together with a `ledger`, as `suite --remote` did; 0.6.5's server dropped `cache: false` there.

## 0.6.5 - 2026-12-06

Changed:
- Every message testpool prints is in English. Lines that were in Chinese (the keyed, quick and cached-green lines of `suite`, `slot status` and slot waits, coverage verdicts, the remote fallback and machine lines, the router's estimate) now say the same in English, and the run summary drops its Chinese duplicate. The text of a step's `line` in `--json` changes accordingly; no field is added or removed.
- The README's notes on where the code came from are replaced by a section on configuration and `ARCHITECTURE.md`.

## 0.6.4 - 2026-12-04

Fixed:
- A step whose owner died by SIGKILL (testpool, its MCP server, or the shell around them killed from outside) left the step's whole process group running with ppid 1 until reboot: two `node --test` children lived 240 h. Every step now starts a sentinel outside its group (`/bin/sh`, POSIX only) that ends the group when the owner is gone: TERM, then KILL after the step's grace period. The sentinel exits by itself within a second of the group ending. Timeouts and aborts stop the group as in 0.6.3.

## 0.6.3 - 2026-11-30

Fixed:
- node's own coverage report of a traced process listed the tracer file as a file of the project, so totals taken with `--experimental-test-coverage` under testpool were not the project's own (with one 100 % file, "all files" read 65 %). testpool now writes `--test-coverage-exclude=<the tracer's path>` into `NODE_OPTIONS` next to the tracer's `--import`, and the tracer counts both as its own, so a process given them is handed back as before. Where the tracer's path holds a space or a glob character, `NODE_OPTIONS` cannot carry it and the report lists the tracer as in 0.6.2.

Changed:
- A test that cannot be skipped because a node process ended at node's refusal of a file whose extension it does not know now says which condition left the refusal standing, in the line the run prints for it: for example `the refusal stood because the process was asked for something besides the tracer: --no-warnings`, `<dir>/package.json gives "type" "module"`, `the file does not compile as CommonJS: ...`, or `node 22.19.0 is not a version the tracer hands files back on`. Where the tracer cannot say (a refusal that did not pass its load hook), the line reads as in 0.6.2.
- When the tracer could hand an entry file back but cannot write the line that says so to its trace file, the refusal the process ends at carries the write's error as its `cause`, which node prints with it. 0.6.2 dropped that error.

## 0.6.2 - 2026-11-24

Under the tracer a node process can still end with `ERR_UNKNOWN_FILE_EXTENSION` where node alone runs its entry file: on a node version other than 24 from 24.12.0 and 26, and on a node built without the inspector; in a worker thread; when the process has an option of its own in `NODE_OPTIONS`, or one on its command line that is not among the 24 node's test runner writes there itself (`--no-warnings` is not among them), or a `--require` file (one that gives the extension a handler in `require.extensions` too); when a script of the program starts the file itself with `Module.runMain()`; when the file does not compile as plain CommonJS; when the nearest `package.json` cannot be read, is a symbolic link to a file for which another `package.json`, or none, is the nearest (any file outside its own directory, as in a sandbox that links every file), begins with a byte order mark, is one node reads and `JSON.parse` does not (a second value after the first, or a value JSON does not allow in a field node does not look at), gives a `"type"` other than `"commonjs"` that node itself takes for none (`"Module"`, or the key written with an escape), or gives `"commonjs"` and holds a backslash followed by `u` anywhere (a `\u` escape, or an escaped backslash before a `u`, as in `"tools\\update"`); when the process was not given `TESTPOOL_TRACE_FILE`, or was given it empty (a test that hands a child the tracer in `NODE_OPTIONS` and leaves testpool's own variables out), or was given it without `TESTPOOL_TRACE_ROOT` and the file it names cannot be written. A process given both whose trace file cannot be written ends at the tracer's own error before its entry file is reached, whatever that file is, as in 0.6.1. A trace file that is a FIFO nobody reads holds the process: one given both at the tracer's first line, as in 0.6.1, and one given the file and no root at the line the hand-back writes, where 0.6.1 ended at the refusal. `import.meta.resolve` of a file the tracer handed back throws.

A file handed back runs as the same file named `.cjs` runs under any `--import`, which a program can tell from how node alone runs it. Among the ways: `module.id` is the file's path and not `.`; `module.parent` is `undefined` and not `null`; a promise callback the file queues while it loads runs before a `process.nextTick` callback it queues then; an error it throws while it loads reaches an `uncaughtException` listener with the origin `unhandledRejection`; `async_hooks.executionAsyncId()` while it loads is 0 and not 1; the stack below the file is the ES module loader's (`ModuleJob.run`) and not `Module.executeUserEntryPoint`. `require.main === module` and `!module.parent` hold either way.

The hand-back was measured on node 24.12.0 to 24.22.3 and 26.0.0 to 26.13.1; a later minor of 24 or 26 is let through unmeasured. No tracer is loaded, so nothing here applies, with `--no-cache`, with `--remote`, and for a test that has no import closure, which is one whose imports the TypeScript graph does not follow to the end. Among the ways a test has none: no `tsconfig.json` at the root, or one that is not plain JSON (a comment, a trailing comma, a byte order mark), extends another or has `references`; an import the compiler finds no declarations for (a package that is neither built in nor installed, or installed without types the compiler finds; a relative file that is not there); a script outside the compiler's program that the test names by path and that has an `import()` or `require()` of a computed specifier, or imports a workspace package, a package that is not installed or a relative file that is not there. node's own coverage report of a traced process lists the tracer file when testpool is not installed under a `node_modules` directory, as it did in 0.6.1; the file is longer now, so coverage totals taken under the tracer move with this release. The tracer errs the other way, running a file node alone refuses, for a program whose preload is written to hide that it ran: by replacing what the tracer calls, or by leaving V8's list of scripts.

Fixed:
- Under the node trace, a node process whose entry file has an extension node does not know ended with `ERR_UNKNOWN_FILE_EXTENSION`: a script started by its `#!` line under a name such as `powershell.exe`, or `node script.said`. node alone runs such a file as CommonJS. The tracer is loaded with `NODE_OPTIONS=--import`, and any `--import` sends a process's entry file through node's ES module loader, which refuses the extension, so a test that started such a script was red under testpool and green under `node --test`. On node 24 from 24.12.0 and on node 26 the tracer now hands that one file back to the CommonJS loader, where node alone would have run it: the entry file of a process that was given testpool's trace file (`TESTPOOL_TRACE_FILE`, which every process of a traced test inherits), however the process was started (`spawn`, `fork`, node's test runner). To decide, it opens one debugger session inside that process and closes it before the file runs, which loads `node:inspector` there. It costs that process about 20 ms (38 ms against 18 ms on node 24.16.0, 44 ms against 23 ms on 26.5.0, medians of 15 runs on one idle machine); a process whose entry file node accepts opens no debugger session and pays 2 to 3 ms for the tracer. On any other node version the file is refused as before.
- Where node alone refuses the file too, the refusal stands, as in 0.6.1: inside a package of `"type": "module"`; beside a `package.json` node itself does not take (not an object, or with a `"name"` or `"type"` that is no string); when the file is imported instead of being the entry, or is a test file `node --test --test-isolation=none` loads into its own process; when it holds ES module syntax. Where the tracer cannot tell, the refusal stands as well, and there node alone may run the file: when the process was asked for anything besides the tracer, which is an option of its own (`--import`, a loader, `--entry-url`, `--env-file`, a configuration file, and one that changes nothing, such as `--no-warnings`) and any `--require` or `--import` file. For the files the tracer asks V8 which scripts it holds when the entry file is reached, so a preload that rewrote `process.execArgv` or `NODE_OPTIONS` afterwards is seen. A later `import()` of the file is refused as node alone refuses it, with the error object of the first refusal, also where a load hook the program registered since would have loaded it.

Changed:
- Traces stored by 0.6.1 and earlier are not trusted, so every traced test runs once after the upgrade: a child that ended at node's refusal before may run now and read what its stored trace does not hold.
- A test with a node process whose entry file the tracer handed back cannot be skipped next time. Whether the tracer hands a file back depends on node's version and on how the process was started, which no key holds, and the file may lie where no trace sees it (outside the root, behind a link). The process says so in the trace file it was given, before the file runs, so this holds for a process that is killed, replaces itself with `process.execve`, or was given the trace file and no root; a program that names another file in `TESTPOOL_TRACE_FILE` takes that line out of the run's trace. Under 0.6.1 a test that needed such a script to run was red, so it was never skipped either.
- A test with a node process that ended at node's refusal of a file whose extension it does not know cannot be skipped next time, on every node version, when that process was given both of testpool's trace variables and had loaded the tracer by then (one given the trace file and no root records nothing, as in 0.6.1, and one that node refuses before the tracer is loaded leaves no line at all: an `--import` ahead of the tracer in `NODE_OPTIONS` that names such a file): with no tracer loaded node may run an entry file the tracer left refused. The tracer does not ask which file was refused, so an import node alone refuses too counts, and a test that expects its child to end that way, which 0.6.1 skipped, now runs every time. For this a traced process has one `uncaughtExceptionMonitor` listener that is the tracer's.

## 0.6.1 - 2026-11-10

Fixed:
- Under the node trace, `util.promisify(execFile)` resolved to the bare stdout string instead of `{ stdout, stderr }`, and `util.promisify(fs.exists)` rejected: the wrapper dropped the function's `util.promisify.custom`. A test that awaited `promisify(execFile)` and read `.stdout` was red under testpool and green under `node --test`.
- A hermetic step removed `GIT_CONFIG_KEY_n` (the name matches the secret filter) and left `GIT_CONFIG_COUNT`, so every git command in the step failed with "missing config key". Git configuration passed through the environment (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n`, `GIT_CONFIG_PARAMETERS`) is now removed as a whole set.

## 0.6.0 - 2026-11-09

A skip is a speedup, not proof: seven review rounds each found stale greens, the last still some. Use `--full` before a merge or a release.

Changed:
- `suite` skips unchanged green tests by default, as `testpool_suite` already did. `--no-cache` turns it off; `--no-cache` with `--ledger` is a usage error. Scripts that relied on the CLI running everything should pass `--full` or `--no-cache`.
- `suite --remote` and `testpool_remote_shared` reuse no earlier result unless `--cache` (`cache: true`) or a ledger is given, since rented machines cannot trace what a test reads. Before, the MCP tool reused by default.
- Skipping covers every tool, not only node:test: Jest and Vitest by their import closure, pytest by what its last run read, go by go's own test cache, cargo by the files of the local packages a member depends on. README "What a skip needs" says what each key covers and misses.
- node:test, Jest and Vitest keys also cover what the last run read through `node:fs`, recorded by a module loaded with `NODE_OPTIONS=--import`. A run that lists a directory under the root or starts a process that is not traced node cannot be skipped next time.
- A test whose traced files changed while it ran is not recorded as green, and counts in `not_cacheable`. A cargo member whose files changed while it ran is not recorded either.
- node:test, Jest and Vitest key every `package.json` from an imported file up to the root; a run that calls `module.register`, loads `node:sqlite` or links to a path under the root cannot be skipped next time.
- pytest gives no key when a `conftest.py` or configuration above the root may apply. go runs cgo packages with `-count=1`. A cargo package holding a symlink is not keyed.
- A worker thread, or a listing or process an installed package starts outside the test runner's own stack, leaves a node:test, Jest or Vitest file unkeyed. `openAsBlob`, `realpath`, `statfs` and `process.loadEnvFile` are traced, and so is a module that `import` or `require` did not find. A node child started after the test changed `process.env` is checked against the environment it actually gets.
- pytest keys the configuration files of every directory down to the test, sqlite databases it opens, and `os.access` checks.
- Jest 30 is never skipped yet: its tree walk looks like the test listing a directory. Jest 29 is. Vitest is never keyed.
- A node trace follows a path through a `node_modules` symlink into a workspace package, and a run that copies a directory under the root cannot be skipped next time.
- A cargo member's key is every file of the repository (except `target/` and `node_modules/`), since a test can read a sibling member's data or anything else from `current_dir()`. An edit anywhere reruns every member. A cargo configuration setting `env` in any form leaves no key, and a symlink is followed unless it leads out of the repository.
- Keys cover the executable bit and where a symlink points. Committed files under `node_modules` or `site-packages` are keyed; a mid-run edit is detected by change time as well as modification time; with `core.trustctime=false` or `core.checkStat=minimal` files are hashed from disk.
- A node trace sees `Uint8Array` paths, and a bare or `#imports` specifier the project could not resolve leaves the test unkeyed. pytest keys a sqlite database opened by URI, and records `os.readlink` and `os.path.realpath`.
- `testpool_suite` with `cache: false` and a ledger is refused, as on the CLI, instead of reusing the ledger's greens.
- go runs without `-count=1` unless `--full` or `--no-cache` is given, or the package's test binary includes a package that imports `os/exec`, or one of the project's own that imports `syscall` or `golang.org/x/sys` or calls `os.StartProcess`.
- cargo crates with a build script, a computed `include_*!` path, a literal with a `..` path segment, a step up from `CARGO_MANIFEST_DIR`, a target outside the crate or a home in a git submodule are not keyed, nor is any crate when a cargo configuration has an `[env]` table.
- `--cache` with `--no-cache` is a usage error. Git-ignored files under a crate count.

Fixed:
- A node:test file outside `src/` and `test/`, or importing code outside them, could reuse a stored import closure after an import was added there, and then skip after an edit to the newly imported file. Such closures are now rebuilt every run.
- node:test closures follow `.tsx` and `.jsx` files, `require()` calls (none were seen before), and workspace packages reached through `node_modules` symlinks. An import of a package that is not installed leaves the file unkeyed instead of ignored.
- A file edited in the same second git last wrote its index could keep its old hash in the key, so a test skipped after the edit. Such files are hashed from disk.
- A path that is a directory now keys as a directory, not as absent.

Added:
- `not_cacheable_tests` in `suite --json`, naming the tests that `not_cacheable` counts. `not_cacheable` now counts the tests that cannot be skipped next time, of every tool.

## 0.5.0 - 2026-11-05

Added:
- `remote verify` and `testpool_remote_verify`, which check a clean commit on a new machine and destroy it. A new exit code 4 means every step passed but the result is not verified.
- `aws.ami`, to fix the machine image, and `image_id` in a machine's state.

## 0.4.0 - 2026-11-05

Added:
- `testpool_remote_shared`, which shares a node:test run between this machine and rented ones. It takes `confirm_cost`.

Changed:
- `testpool_suite` no longer takes `remote` or `confirm_cost`, and passing either is now an error. It runs on this machine only, so it can be pre-approved without allowing spending. Move such calls to `testpool_remote_shared`. The CLI's `suite --remote` is unchanged.

## 0.3.0 - 2026-11-05

Added:
- pytest, Jest, Vitest, go test and cargo test, detected from the repository or chosen with `--runner` or the `runner` tool argument, which can name several. Each tool lists its own tests.
- `runners` and `not_covered` in `suite --json` results and in `testpool_suite` replies. `not_covered` names nested go modules and cargo crates the run did not reach, whichever tools ran.

Changed:
- A repository showing signs of another tool now runs it as well. node:test runs beside it when `test/*.test.ts` imports `node:test` or the test script uses `node --test`, and beside pytest, go or cargo for any `test/*.test.ts` not written for another tool. Otherwise pass `--runner node`.
- A run fails if a detected tool lists no tests while another does, or if any pattern matches nothing, even when another pattern matched.
- `suite --remote` and `remote suite` refuse a repository that also uses another tool. `suite --remote --runner node` and `remote suite --only` with test files still go ahead.
- `suite --remote` and `remote suite` list tests before anything can rent, and stop if there are none, counting only tests and not a lint step.
- "No native test files matched" now reads "no node tests matched".

Skipping unchanged tests and rented machines remain node:test only. Java, Ruby and .NET are not covered.

## 0.2.0 - 2026-11-05

Added:
- `testpool --version`, and `testpool --use VERSION COMMAND ...` to run a released version.
- An optional `version` on every MCP tool, to run that release for one call.
- `testpool_version` in every MCP reply and in `suite --json`, and `version` on a run log's `run_start` row.
- `passed_labels` and `skipped_labels` in `testpool_suite` replies, so a caller can check which files ran.
- MCP instructions now point at the CLI's help.

Fixed:
- A red test file with glob characters in its name, such as `test/{a,b}.test.ts`, ran the files its name matched and came back green. Such a file now runs directly.
- `FORCE_COLOR` turned every green test red.

## 0.1.0 - 2026-11-05

First release. Do not pin this version: it has the false green fixed in 0.2.0.

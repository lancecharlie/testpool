# Architecture

How testpool is put together: what happens during one run, which module owns which part, and what it keeps on disk between runs. What each tool does for a user is in [docs/tools.md](docs/tools.md); this file is for reading or changing the code.

## The shape in one paragraph

testpool is an MCP server, a TypeScript program that Node runs from source (no build step; Node ≥ 22.19 strips the types). `src/mcp/server.ts` serves 17 tools over stdio and runs each call inside the server's own process, as a function from `src/tools/`; there is no command line. A local `testpool_suite` run asks each test tool to list its own tests, turns every file (or go/cargo package) into a *step*, computes a content key per step, skips steps whose key matches a recent green in the project's ledger, runs the rest as separate processes in parallel, decides from each tool's printed summary whether a step really ran and passed, and appends the results to the ledger. The remote modules add rented AWS machines on top of the same steps; their tools run in one worker thread of the server, because they wait synchronously on aws and ssh.

## Layers

Arrows point from importer to imported. Checked against all 173 relative imports in `src/`: no module imports one in a layer above it, except one type-only import (`testpool/ledger.ts` takes the `SuiteLedger` and `TraceStore` interfaces it implements from `local_suite.ts`; nothing is loaded at run time).

```mermaid
flowchart TD
  entry["entry<br/>mcp/server.ts"]
  worker["remote worker thread<br/>mcp/remote_worker.ts"]
  tools["tools<br/>tools/suite.ts · remote.ts · slot.ts · cache.ts · logs.ts · outcome.ts"]
  remote["remote machines<br/>remote/instance.ts · suite.ts · verify.ts · expire_watcher.ts"]
  routed["routed suite<br/>testpool/suite.ts · router.ts"]
  local["local run<br/>testpool/local_suite.ts · step.ts"]
  discover["discovery and keys<br/>testpool/policy.ts · profile.ts · runners.ts · native.ts · dep_graph.ts · dep_graph_cache.ts · python_scan.ts · cache.ts"]
  records["records<br/>testpool/ledger.ts · ledger/record.ts · ledger/queries.ts · testpool/slot.ts · coverage.ts"]
  base["base<br/>core/* · config/loader.ts · landbase/base.ts"]
  tracers["tracers, loaded into test processes<br/>testpool/node_trace/trace.mjs · pytest_plugin/testpool_trace.py"]

  entry --> tools
  entry -. worker_threads .-> worker
  worker --> tools
  tools --> remote
  tools --> routed
  tools --> local
  tools --> discover
  tools --> records
  remote --> routed
  remote --> local
  remote --> records
  routed --> local
  routed --> discover
  routed --> records
  local --> discover
  local --> records
  discover --> base
  records --> base
  local --> base
  discover -. NODE_OPTIONS / -p .-> tracers
```

- **entry.** `mcp/server.ts` declares the tools and their argument schemas, applies each tool's gate (`confirm_cost`, arguments that contradict), and runs the call. Many calls share the process, so what used to be per process is per call, carried by `AsyncLocalStorage` (`core/call_context.ts`): the `AbortSignal` that cancels it, where its printed lines go, and its run log. The server routes `process.stdout` and `process.stderr` to the current call (progress notifications, the tail a failed reply returns, the run log's `out` rows); outside a call both go to stderr, so stdout carries only the protocol. `runProcess` (`core/process.ts`) takes the call's signal, so cancelling one call stops its processes and no other's. A call with `version` goes to that release's own MCP server (`core/pin.ts`), started from the tag unpacked under `~/.local/share/testpool/versions`, and its reply comes back as it is.
- **remote worker.** `mcp/remote_worker.ts` runs the `testpool_remote_*` tools in one `worker_threads` thread, one call at a time: their code is synchronous where its Python original was (aws and ssh through `spawnSync`, sleeps while a machine boots), and in the server's own thread it would stop every other call. Machine claims are keyed by pid, so remote calls are serialized. The thread posts each printed line back as it is printed; an `abort` message cancels the call.
- **tools** are one function per tool returning an `Outcome` (`{code, value}`): the exit code the reply carries as `exit_code`, and the value it carries as `result`. Messages for a person are printed. `tools/suite.ts` loads the remote modules with a dynamic `import()` only for `testpool_remote_shared`, so a local run never loads them.
- **base.** `core/` holds helpers with no testpool policy (processes, git, globs, paths, the run log, the cache directory). `config/loader.ts` reads `adhoc_jobs/config/*.json`. `core` and `config` import each other (the cache and log policies are configurable), and together they import nothing above them. `landbase/base.ts` holds the seams tests replace for the routed and remote paths.
- **tracers** import nothing from `src/`. testpool loads them into the processes it starts and reads the files they write.

## One local `suite` run

```mermaid
sequenceDiagram
  participant T as tools/suite.ts
  participant R as runners.ts
  participant L as local_suite.ts
  participant K as cache.ts
  participant D as ledger (checks.jsonl, traces.json)
  participant P as test process
  T->>R: discoverSteps(root, globs)
  R->>R: detect tools, ask each to list its tests
  R-->>T: steps (argv, key inputs, trace or tool cache)
  T->>L: runLocalSuite(steps, ledger)
  loop plan, for every step
    L->>K: stepKey(key files)
    L->>D: lastRow(label, key)
    D-->>L: green under 14 days old?
  end
  par up to jobs workers
    L->>P: spawn argv, tracer env, timeout
    P-->>L: exit code, output, trace file
  end
  L->>K: key from what the trace read
  L->>D: append one row per step, save traces
  L-->>T: failed, ran, skipped, not_cacheable
```

1. **Discover** (`testpool/runners.ts`, `discoverSteps`). `detectRunners` looks for signs of each tool (config files, dependencies, test scripts); none means node:test. Each tool lists its own tests (`pytest --collect-only`, `jest --listTests`, `vitest list`, `go list`, `cargo metadata`), and node:test uses `landing.tests` globs (`test/*.test.ts` by default, `testpool/profile.ts`). The output is a list of `SuiteStep` (`testpool/policy.ts`): a label, an argv, a `counted` check, and what can key it.
2. **Attach key inputs**, per tool:
   - node:test, Jest, Vitest: the static import closure from the TypeScript compiler (`dep_graph.ts`, cached by `dep_graph_cache.ts`), plus a *trace*. `traced()` adds `NODE_OPTIONS=--import=…/node_trace/trace.mjs`, so every node process of the test records the files it reads under the root.
   - pytest: configuration, lock files and every `conftest.py` that could apply, plus the trace from the plugin loaded with `-p testpool_trace`. A source file the run only imported is keyed by its skeleton and the bodies of the functions that ran (`testpool/py_blocks.ts`, `pytest_plugin/testpool_blocks.py`), so an edit to a function the file never called does not rerun it.
   - go: no key; go's own test cache decides, and a `(cached)` result counts as skipped (`cachedGo`).
   - cargo: every file under the local packages a member depends on, plus `Cargo.lock` and cargo configuration.
3. **Plan** (`local_suite.ts`). For each step, the key is `stepKey(files)` (`testpool/cache.ts`): a SHA-1 over `path:blob-sha` lines, where blob shas come from one frozen read of the git index (`keyTable`), and dirty or untracked files are hashed from disk. Symlink targets and the executable bit are part of the key. A traced step's files are its static closure plus what its last complete trace read. `decideStep` then gives `run`, `skip` (a ledger row with the same label and key, green, younger than `cache.green_ttl_days`) or `missing`.
4. **Run.** `jobs` workers take steps in order. `step.ts` (`timedStep`) spawns each argv with its own timeout and process group, and decides `ok` from the exit code *and* the tool's summary (`countedPytest`, `countedGo`, …): a step that ran no test is not green.
5. **Re-key after the run.** For a traced step, `readTrace` merges the per-process lines. The trace counts only if every process that started also ended and none reported something it could not see (a directory listing, an untraced child process, a worker thread). The key is then recomputed over static closure ∪ traced files. Any keyed file modified during the run leaves the step unkeyed, so its green is not stored.
6. **Record.** One `suite_step` row per step is appended to the ledger, and `traces.json` is saved (read again and merged, so two concurrent runs of one project lose at most a rerun). Steps that cannot be keyed next time are returned as `notCacheable` and printed with the reason.

The suite slots (`testpool/slot.ts`, behind `slot` on `testpool_suite` and `testpool_slot_run`) are separate: a call holds one of N `flock`ed slot files so several suites on one machine queue instead of oversubscribing it. Waiter files are named by pid, and `pid.N` for a process's later waits, since one server can wait for several slots at once.

## Remote runs

- `remote/instance.ts` rents, tracks and destroys EC2 instances through the `aws` CLI. A machine can be started with `shutdown -h +N` in its user data, so it stops itself even if testpool dies, and a detached watcher (`remote/expire_watcher.ts`, its own process in its own session, so it outlives the server) destroys it at the deadline.
- `remote/suite.ts` syncs the tree (tracked plus untracked-not-ignored files, rsync over one ssh master connection) and runs steps there. A shim directory can replace ssh for tests.
- `testpool/suite.ts` is the routed suite behind `testpool_remote_shared`: it plans steps across this machine and the rented ones, using past durations from the ledger (`router.ts`). Steps a machine cannot run fall back to this machine. Rented machines load no tracer, so routed runs key node:test by imports alone, and reuse greens only with `cache` or `ledger`.
- `remote/verify.ts` checks one clean commit on a machine made for that run, then destroys it. `result.verified` is true only when every test it can find ran and passed there.

Nothing in `testpool/` imports `remote/`, so the local path can be read and tested without AWS.

## What persists between runs

| what | where | written by | format |
|---|---|---|---|
| results ledger | `<cache root>/projects/<name>-<hash>/ledger/checks.jsonl`, or `$CHECK_LEDGER_DIR`, or `ledger` | `ledger/record.ts` | one JSON line per step: `check_id: "suite_step"`, `note` (the label), `blob` (the key), `result` (`clean`, `findings`, `skipped`), `elapsed` (seconds), `ts`, `run_ts` |
| last traces | `traces.json` beside `checks.jsonl` | `testpool/ledger.ts` | `{version, traces: {label: [files]}, functions: {label: {file: [qualnames]}}}`; a new `TRACE_VERSION` drops every earlier trace |
| Python fingerprints | `py_blocks.json` beside `checks.jsonl` | `testpool/py_blocks.ts` | `{entries: {blob sha: {skeleton, defs, classes} or null}}`; only added to |
| key table and import closures | the same project directory | `testpool/cache.ts`, `dep_graph_cache.ts` | JSON, rebuilt on any mismatch |
| run logs | `<state root>/projects/<name>-<hash>/runs/<time to the ms>-<pid>-<tool>.jsonl` | `core/run_log.ts` | every printed line, step and AWS call of one tool call (or one expiry watcher), credentials redacted |
| remote state | `~/.local/share/testpool/remote_suite` | `remote/instance.ts` | instance records; machines tagged `purpose=testpool-suite` |
| suite slots | `~/.local/share/testpool/suite_slots` or `$SUITE_SLOTS_DIR` | `testpool/slot.ts` | lock files |

The cache root is `$TESTPOOL_CACHE_DIR`, else `$XDG_CACHE_HOME/testpool`, else `~/.cache/testpool`. The state root is `$TESTPOOL_STATE_DIR`, else `$XDG_STATE_HOME/testpool`, else `~/.local/state/testpool`. A project is identified by its git common directory (`core/project_cache.ts`), so worktrees of one repository share results and two clones do not. `projectCacheDir()` is the only way to reach a cache directory, and it also triggers the throttled gc (defaults: projects unused for 30 days, greens older than 14 days, 1024 MB in total; `adhoc_jobs/config/cache.json`).

## Invariants the code relies on

- **A skip needs a key, and a key covers every input the run could see.** When an input cannot be seen (no `tsconfig.json`, an unresolved import, an incomplete trace, a file edited during the run), the step is unkeyed and runs next time. The code errs towards running.
- **An exit code of 0 is not a pass on its own.** Each tool's `counted*` check must see a test that ran.
- **The key is files only.** Interpreter and toolchain versions and environment variables are not part of it; go's own cache is the exception.
- **Reads on the keyed path go through `core/recorded_fs.ts`**, not `node:fs` directly, so the inputs a cached check depends on are recorded. A test fails when a module on that path imports a read function from `node:fs`.
- **Only `testpool_remote_*` tools spend money.** The server refuses them without `confirm_cost: true` (the free `local_shim` and `dry_run` aside), before any release runs them; `testpool_remote_shared` also needs `landing.remote.enabled: true`.
- **The version lives only in `package.json`** (`core/version.ts` reads it), and each release is tagged `vX.Y.Z`.

## Tests

`test/*.test.ts` run under `node --test` (`npm test`), with throwaway cache and state directories. Most tests build their repositories in temporary directories (`test/support/repo.ts`); static fixtures are in `test/fixtures/`. Tests that need a process of their own call a tool through `test/helpers/tool_call.ts`: `toolCall` makes one MCP call to a fresh server, `toolRun` runs one `src/tools` function in its own process and returns its whole value; `test/mcp.test.ts` drives the server through the SDK's client. `test/fake_machine/` stands in for ssh and the `aws` CLI, so the remote paths are tested without AWS. The real-AWS arm runs only with `REMOTE_SUITE_REAL_AWS=1`. `npm run check` runs biome and `tsc --noEmit`.

# Architecture

How testpool is put together: what happens during one run, which module owns which part, and what it keeps on disk between runs. What each command does for a user is in `README.md`; this file is for reading or changing the code.

## The shape in one paragraph

testpool is a TypeScript program that Node runs from source (no build step; Node ≥ 22.19 strips the types). One command, `testpool`, dispatches to a CLI per tool (`suite`, `slot`, `remote`, `cache`, `logs`, `mcp`). A local `suite` run asks each test tool to list its own tests, turns every file (or go/cargo package) into a *step*, computes a content key per step, skips steps whose key matches a recent green in the project's ledger, runs the rest as separate processes in parallel, decides from each tool's printed summary whether a step really ran and passed, and appends the results to the ledger. The remote modules add rented AWS machines on top of the same steps; the MCP server exposes all of it to agents by running the CLIs as child processes.

## Layers

Arrows point from importer to imported. Checked against all 157 relative imports in `src/`: no module imports one in a layer above it, except one type-only import (`testpool/ledger.ts` takes the `SuiteLedger` and `TraceStore` interfaces it implements from `local_suite.ts`; nothing is loaded at run time).

```mermaid
flowchart TD
  entry["entry<br/>cli/testpool.ts · mcp/server.ts"]
  cli["CLIs<br/>cli/suite.ts · remote_suite.ts · remote_instance.ts · suite_slot.ts · cache.ts · logs.ts"]
  remote["remote machines<br/>remote/instance.ts · suite.ts · verify.ts"]
  routed["routed suite<br/>testpool/suite.ts · router.ts"]
  local["local run<br/>testpool/local_suite.ts · step.ts · policy.ts · profile.ts"]
  discover["discovery and keys<br/>testpool/runners.ts · native.ts · dep_graph.ts · dep_graph_cache.ts · python_scan.ts · cache.ts"]
  records["records<br/>testpool/ledger.ts · ledger/record.ts · ledger/queries.ts · testpool/slot.ts · coverage.ts"]
  base["base<br/>core/* · config/loader.ts · landbase/base.ts"]
  tracers["tracers, loaded into test processes<br/>testpool/node_trace/trace.mjs · pytest_plugin/testpool_trace.py"]

  entry -. runs as main script or child process .-> cli
  cli --> remote
  cli --> routed
  cli --> local
  cli --> discover
  cli --> records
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

- **entry.** `cli/testpool.ts` imports only `core/version.ts` and `core/pin.ts`; it sets `process.argv` and `import()`s the chosen CLI, so a tool behaves exactly as when started directly. `--use VERSION` runs a released tag unpacked under `~/.local/share/testpool/versions`. `mcp/server.ts` imports only `core/version.ts`: each MCP tool spawns the matching CLI with `--json` and returns its result, because the CLIs own stdout and call `process.exit`.
- **CLIs** parse flags, start the run log, install signal handlers and print. `cli/suite.ts` loads the remote modules with a dynamic `import()` only for `--remote`, so a local run never loads them.
- **base.** `core/` holds helpers with no testpool policy (processes, git, globs, paths, the run log, the cache directory). `config/loader.ts` reads `adhoc_jobs/config/*.json`. `core` and `config` import each other (the cache and log policies are configurable), and together they import nothing above them. `landbase/base.ts` holds the seams tests replace for the routed and remote paths.
- **tracers** import nothing from `src/`. testpool loads them into the processes it starts and reads the files they write.

## One local `suite` run

```mermaid
sequenceDiagram
  participant CLI as cli/suite.ts
  participant R as runners.ts
  participant L as local_suite.ts
  participant K as cache.ts
  participant D as ledger (checks.jsonl, traces.json)
  participant P as test process
  CLI->>R: discoverSteps(root, globs)
  R->>R: detect tools, ask each to list its tests
  R-->>CLI: steps (argv, key inputs, trace or tool cache)
  CLI->>L: runLocalSuite(steps, ledger)
  loop plan, for every step
    L->>K: stepKey(key files)
    L->>D: lastRow(label, key)
    D-->>L: green under 14 days old?
  end
  par up to --jobs workers
    L->>P: spawn argv, tracer env, timeout
    P-->>L: exit code, output, trace file
  end
  L->>K: key from what the trace read
  L->>D: append one row per step, save traces
  L-->>CLI: failed, ran, skipped, not_cacheable
```

1. **Discover** (`testpool/runners.ts`, `discoverSteps`). `detectRunners` looks for signs of each tool (config files, dependencies, test scripts); none means node:test. Each tool lists its own tests (`pytest --collect-only`, `jest --listTests`, `vitest list`, `go list`, `cargo metadata`), and node:test uses `landing.tests` globs (`test/*.test.ts` by default, `testpool/profile.ts`). The output is a list of `SuiteStep` (`testpool/policy.ts`): a label, an argv, a `counted` check, and what can key it.
2. **Attach key inputs**, per tool:
   - node:test, Jest, Vitest: the static import closure from the TypeScript compiler (`dep_graph.ts`, cached by `dep_graph_cache.ts`), plus a *trace*. `traced()` adds `NODE_OPTIONS=--import=…/node_trace/trace.mjs`, so every node process of the test records the files it reads under the root.
   - pytest: configuration, lock files and every `conftest.py` that could apply, plus the trace from the plugin loaded with `-p testpool_trace`.
   - go: no key; go's own test cache decides, and a `(cached)` result counts as skipped (`cachedGo`).
   - cargo: every file under the local packages a member depends on, plus `Cargo.lock` and cargo configuration.
3. **Plan** (`local_suite.ts`). For each step, the key is `stepKey(files)` (`testpool/cache.ts`): a SHA-1 over `path:blob-sha` lines, where blob shas come from one frozen read of the git index (`keyTable`), and dirty or untracked files are hashed from disk. Symlink targets and the executable bit are part of the key. A traced step's files are its static closure plus what its last complete trace read. `decideStep` then gives `run`, `skip` (a ledger row with the same label and key, green, younger than `cache.green_ttl_days`) or `missing`.
4. **Run.** `jobs` workers take steps in order. `step.ts` (`timedStep`) spawns each argv with its own timeout and process group, and decides `ok` from the exit code *and* the tool's summary (`countedPytest`, `countedGo`, …): a step that ran no test is not green.
5. **Re-key after the run.** For a traced step, `readTrace` merges the per-process lines. The trace counts only if every process that started also ended and none reported something it could not see (a directory listing, an untraced child process, a worker thread). The key is then recomputed over static closure ∪ traced files. Any keyed file modified during the run leaves the step unkeyed, so its green is not stored.
6. **Record.** One `suite_step` row per step is appended to the ledger, and `traces.json` is saved (read again and merged, so two concurrent runs of one project lose at most a rerun). Steps that cannot be keyed next time are returned as `notCacheable` and printed with the reason.

`testpool slot` (`testpool/slot.ts`) is separate: it holds one of N `flock`ed slot files so several suites on one machine queue instead of oversubscribing it.

## Remote runs

- `remote/instance.ts` rents, tracks and destroys EC2 instances through the `aws` CLI. A machine can be started with `shutdown -h +N` in its user data, so it stops itself even if testpool dies, and a detached watcher (`cli/remote_instance.ts`) destroys it at the deadline.
- `remote/suite.ts` syncs the tree (tracked plus untracked-not-ignored files, rsync over one ssh master connection) and runs steps there. A shim directory can replace ssh for tests.
- `testpool/suite.ts` is the routed suite behind `suite --remote`: it plans steps across this machine and the rented ones, using past durations from the ledger (`router.ts`). Steps a machine cannot run fall back to this machine. Rented machines load no tracer, so routed runs key node:test by imports alone, and reuse greens only with `--cache` or `--ledger`.
- `remote/verify.ts` checks one clean commit on a machine made for that run, then destroys it. `verified` is true only when every test it can find ran and passed there.

Nothing in `testpool/` imports `remote/`, so the local path can be read and tested without AWS.

## What persists between runs

| what | where | written by | format |
|---|---|---|---|
| results ledger | `<cache root>/projects/<name>-<hash>/ledger/checks.jsonl`, or `$CHECK_LEDGER_DIR`, or `--ledger DIR` | `ledger/record.ts` | one JSON line per step: `check_id: "suite_step"`, `note` (the label), `blob` (the key), `result` (`clean`, `findings`, `skipped`), `elapsed` (seconds), `ts`, `run_ts` |
| last traces | `traces.json` beside `checks.jsonl` | `testpool/ledger.ts` | `{version, traces: {label: [files]}}`; a new `TRACE_VERSION` drops every earlier trace |
| key table and import closures | the same project directory | `testpool/cache.ts`, `dep_graph_cache.ts` | JSON, rebuilt on any mismatch |
| run logs | `<state root>/projects/<name>-<hash>/runs/<time>-<pid>-<tool>.jsonl` | `core/run_log.ts` | every printed line, step and AWS call of one invocation, credentials redacted |
| remote state | `~/.local/share/testpool/remote_suite` | `remote/instance.ts` | instance records; machines tagged `purpose=testpool-suite` |
| suite slots | `~/.local/share/testpool/suite_slots` or `$SUITE_SLOTS_DIR` | `testpool/slot.ts` | lock files |

The cache root is `$TESTPOOL_CACHE_DIR`, else `$XDG_CACHE_HOME/testpool`, else `~/.cache/testpool`. The state root is `$TESTPOOL_STATE_DIR`, else `$XDG_STATE_HOME/testpool`, else `~/.local/state/testpool`. A project is identified by its git common directory (`core/project_cache.ts`), so worktrees of one repository share results and two clones do not. `projectCacheDir()` is the only way to reach a cache directory, and it also triggers the throttled gc (defaults: projects unused for 30 days, greens older than 14 days, 1024 MB in total; `adhoc_jobs/config/cache.json`).

## Invariants the code relies on

- **A skip needs a key, and a key covers every input the run could see.** When an input cannot be seen (no `tsconfig.json`, an unresolved import, an incomplete trace, a file edited during the run), the step is unkeyed and runs next time. The code errs towards running.
- **An exit code of 0 is not a pass on its own.** Each tool's `counted*` check must see a test that ran.
- **The key is files only.** Interpreter and toolchain versions and environment variables are not part of it; go's own cache is the exception.
- **Reads on the keyed path go through `core/recorded_fs.ts`**, not `node:fs` directly, so the inputs a cached check depends on are recorded. A test fails when a module on that path imports a read function from `node:fs`.
- **Only `remote` commands spend money.** They need `--yes` (or MCP `confirm_cost: true`); `suite --remote` also needs `landing.remote.enabled: true`.
- **The version lives only in `package.json`** (`core/version.ts` reads it), and each release is tagged `vX.Y.Z`.

## Tests

`test/*.test.ts` run under `node --test` (`npm test`), with throwaway cache and state directories. Most tests build their repositories in temporary directories (`test/support/repo.ts`); static fixtures are in `test/fixtures/`. `test/fake_machine/` stands in for ssh and the `aws` CLI, so the remote paths are tested without AWS. The real-AWS arm runs only with `REMOTE_SUITE_REAL_AWS=1`. `npm run check` runs biome and `tsc --noEmit`.

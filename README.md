# testpool

A test-suite runner that runs node:test, pytest, Jest, Vitest, go test and cargo test locally, and node:test across rented AWS machines, copied out of `context-infra` (`eea17b4021`) on 2026-11-05. The copy is one-way: nothing here syncs with the source, and the source keeps its own copy.

It finds a repository's tests, runs them in parallel with per-step timeouts, and reports one result. By default it skips a test whose inputs have not changed since its last green run, for every tool it runs.

| tool | detected from | one step is | counts as having run |
|---|---|---|---|
| node:test | a `test/*.test.ts` importing `node:test`, a `node --test` test script, or nothing else detected. Beside pytest, go or cargo, any `test/*.test.ts` not written for another tool also runs | a file | `tests N`, N at least 1 |
| pytest | `pytest.ini`, `conftest.py`, a pytest table or dependency in `pyproject.toml`, `setup.cfg`, `tox.ini` or a requirements file | a file | the final summary has a test that passed, and none failed |
| Jest | `jest.config.*`, a dependency, or the test script | a file | exactly one suite, a test that passed, and none failed |
| Vitest | `vitest.config.*`, a dependency, or the test script | a file | exactly one file, a test that passed, and none failed |
| go test | `go.mod` | a package with test files | `ok`, a `--- PASS` on a test with no subtests, and no `--- FAIL` |
| cargo test | `Cargo.toml` | a workspace package | a test passed in a `test result` line, and every binary that started finished |

Exit code 0 is not believed on its own. A test that was only skipped or `xfail` did not count as run, and a reported failure stays a failure even if the tool exits 0, so these fail on every tool but node:test, which keeps its own rule. In a cargo workspace with tests elsewhere, a member that cargo says has no tests passes. A repository showing several signs runs all of them, and `--runner`, which can be repeated, chooses instead.

These fail rather than pass: a tool that is missing or whose list fails, a detected tool that lists no tests while another does, and a pattern that matches nothing. pytest uses `.venv/bin/python`, then `uv run`, then `poetry run`, then `python3`; Jest and Vitest use `node_modules/.bin`. go runs with `-v`, and with `-count=1` under `--full` or `--no-cache`, so that its own cache cannot answer.

What a run does not reach:

- A nested go module or a crate outside the cargo workspace, whichever tools ran: named in `not_covered` and on stderr, and the run can still pass. Test it with its own `--root`.
- A tool with no sign in the repository, such as `tests/test_x.py` with no pytest configuration or dependency. `--list` shows what will run; `--runner` adds it.
- A test file left out by `addopts`, as plain pytest leaves it out.
- What a tool's own configuration leaves out, such as a go build tag or a Vitest `include`.

Limits that fail loudly rather than pass: a cargo package whose only tests use `harness = false`, a file in two Jest or Vitest projects, and pytest with `-vv` or `-qq` in `addopts`. Vitest filters by substring, so a file whose path contains another's runs both and fails the check. With a path in pytest's `addopts`, every file's step runs that path too. Parallel cargo steps wait on cargo's lock, and the wait counts against the step's timeout.

These checks read the text each tool prints. A test that deliberately prints a convincing summary can fool them, and `pytest.exit` is caught only by its banner.

Only node:test runs on rented machines.

### What a skip needs

A skip makes a run faster; it is not proof that the test still passes. Seven independent reviews of the keys below each found new ways a changed dependency could go unseen, and each was fixed, but the last still found some, so more surely remain. Run with `--full` before a merge or a release; `remote verify` always runs everything.

A test is skipped when it passed under 14 days ago and nothing it depends on has changed since. What "depends on" means differs by tool, and when testpool cannot tell, the test runs:

| tool | the key | cannot be keyed when |
|---|---|---|
| node:test | its import closure, from the TypeScript compiler (`.ts`, `.tsx`, `.js`, `.jsx` and their module variants; `require()` included), plus string literals naming files, plus what its last run read or checked through `node:fs`, found or not, recorded by a module testpool loads into every node process of the run with `NODE_OPTIONS=--import` (`src/testpool/node_trace/`). For a module that `import` or `require` looked for and did not find, the files that would have satisfied it count too (a bare or `#imports` specifier the project's own code could not resolve leaves the test unkeyed), and for a module found, every `package.json` from its directory up to the root (its `"type"` decides how it loads). A workspace package reached through a `node_modules` symlink counts as the project's code | no `tsconfig.json` at the root, or one that is not plain JSON, extends another or has `references`; an import the compiler finds no declarations for, such as a package that is neither built in nor installed (the other ways a test is left without an import closure are below the table); or the run listed a directory under the root, started a process that is not node with the tracer loaded (git, a shell), or started a worker thread (so Vitest's `threads` pools are never skipped), registered module hooks with `module.register`, loaded `node:sqlite`, made a link to a path under the root, copied a directory under the root (`fs.cp`), or had a node process whose entry file the tracer handed back (an extension node does not know), or one given both of testpool's trace variables that ended, with the tracer loaded, at node's refusal of a file with such an extension, whichever file that was (an import node alone refuses too counts). A listing or process counts unless the stack shows only the test runner (node's, Jest, Vitest); one an installed package makes on a later tick counts |
| Jest, Vitest | the same closure and run-time trace, plus the closure of every configuration file (`jest.config.*`, `vitest.config.*`, `vitest.workspace.*` and the like, anywhere in the tree), every `package.json`, paths a configuration names with `<rootDir>/` or `./`, every file under a `__mocks__/` directory, lock files, `.babelrc`, `.env` files and the file's `__snapshots__/`; the tool's name is part of the key | as node:test, or an import the compiler cannot resolve, such as a `moduleNameMapper` alias, a `.vue` or a `.svelte` file. Jest 30 walks the tree in callbacks where the stack no longer shows the runner, which reads as the test listing a directory, so its tests are never skipped today; Jest 29 can be. Vitest is never keyed: its main process globs (`import.meta.glob` among them) in code a trace cannot tell from the runner's own |
| pytest | what its last run depended on, recorded by a plugin testpool loads with `-p testpool_trace` (`src/testpool/pytest_plugin/`): imported modules (also those a `mock.patch.dict(sys.modules)` removed again), files opened, paths that test code checked with `os.access`, `os.path.exists`, `isfile`, `isdir`, `lexists`, `islink` or pathlib's `exists`, `is_file`, `is_dir`, `stat`, `lstat` (found or not, and whether a file or a directory), and for an import that failed, the files and namespace directories that would have satisfied it. Plus the configuration, lock and requirements files, every `conftest.py` that pytest would load for it, and the `pytest.ini`, `pyproject.toml`, `tox.ini` and `setup.cfg` of every directory from the root down to it. sqlite databases opened with `sqlite3.connect` count as read | the run started a process (subprocess, fork, multiprocessing), or test code listed a directory under the root (a glob over cases): a file added there would change the run. Also when the root has no `pytest.ini` of its own and a directory above it has a `conftest.py` or a file pytest takes configuration from |
| go | go's own test cache, which keys on the test binary, flags, and the files and environment variables the test read; a package it reports as `(cached)` counts as skipped, with no 14-day limit | a package in the test binary imports `os/exec`, or uses cgo, or one of the project's own packages imports `syscall` or `golang.org/x/sys` or calls `os.StartProcess`: go's cache does not see what a started process reads, so that package runs with `-count=1` |
| cargo | every file git sees in the repository, git-ignored ones included (generated fixtures), except `target/` and `node_modules/`: a test can read any of them, a sibling member's data included, so an edit anywhere reruns every member; dev and build dependencies included, plus `Cargo.lock`, `.cargo/` configuration and `rust-toolchain` files | `cargo metadata --offline` or `git ls-files` fails, a symlink leads out of the repository, a path dependency is outside the root, the root is a member of a workspace above it, a package is in a git submodule, has a build script, uses `include_str!`, `include_bytes!` or `include!` with anything but a plain literal, has a string literal with a `..` path segment, steps up from `CARGO_MANIFEST_DIR` (`parent()`, `ancestors()`, `pop()`), or has a build target outside its directory, or any cargo configuration this run reads (`.cargo/config.toml` in the root, above it, or in `CARGO_HOME`) sets `env` in any form |

Every key also covers what a test sees besides a file's bytes: the executable bit, and where a symlink points. A path under `node_modules`, `site-packages` or `dist-packages` that git tracks (a committed fixture) is keyed like any other; installed ones are not.

A test whose key files were modified while it ran (by modification or change time) is not recorded as green: what it read may be older than what the key would say. For a traced test that is any traced file; for a cargo member, any file it is keyed on.

The key is files only. A different interpreter, compiler or toolchain version, or an environment variable, does not change it (go's cache is the exception). Installed packages count through the lock files, not file by file, so a package installed without changing a lock file is not seen. A trace does not see files outside the root (a symlink in the root is followed under its in-root name). A pytest trace also misses a bare `os.stat` call, files a C extension reads, a new module that would shadow one found later on `sys.path`, and data that a plugin pytest loads before testpool's reads while it is imported; a node trace misses reads by native addons. Use `--full` when that matters, such as before a release; it runs everything and still records, except go, whose cache `-count=1` neither reads nor writes.

The node tracer is an `--import`, and any `--import` sends a process's entry file through node's ES module loader, which refuses a file extension it does not know; node alone runs such a file as CommonJS (a script started by its `#!` line under a name such as `powershell.exe`). On node 24 from 24.12.0 and on node 26 the tracer hands such an entry file back to the CommonJS loader where node alone would have run it (measured up to 24.22.3 and 26.13.1; a later minor of either is let through unmeasured). To decide, it opens one debugger session inside that process and closes it before the file runs, which loads `node:inspector` there.

Under the tracer the process still ends with `ERR_UNKNOWN_FILE_EXTENSION` where node alone runs the file: on any other node version, and on a node built without the inspector; in a worker thread; when the process has an option of its own in `NODE_OPTIONS`, or one on its command line that is not among the 24 node's test runner writes there itself (`--no-warnings` is not among them), or a `--require` file (one that gives the extension a handler in `require.extensions` too); when a script of the program starts the file itself with `Module.runMain()`; when the file does not compile as plain CommonJS; when the nearest `package.json` cannot be read, is a symbolic link to a file for which another `package.json`, or none, is the nearest (any file outside its own directory, as in a sandbox that links every file), begins with a byte order mark, is one node reads and `JSON.parse` does not (a second value after the first, or a value JSON does not allow in a field node does not look at), gives a `"type"` other than `"commonjs"` that node itself takes for none (`"Module"`, or the key written with an escape), or gives `"commonjs"` and holds a backslash followed by `u` anywhere (a `\u` escape, or an escaped backslash before a `u`, as in `"tools\\update"`); when the process was not given `TESTPOOL_TRACE_FILE`, or was given it empty (a test that hands a child the tracer in `NODE_OPTIONS` and leaves testpool's own variables out), or was given it without `TESTPOOL_TRACE_ROOT` and the file it names cannot be written. A process given both whose trace file cannot be written ends at the tracer's own error before its entry file is reached, whatever that file is, as in 0.6.1. A trace file that is a FIFO nobody reads holds the process: one given both at the tracer's first line, as in 0.6.1, and one given the file and no root at the line the hand-back writes, where 0.6.1 ended at the refusal. `import.meta.resolve` of a file handed back throws. A later `import()` of it is refused with the error object of the first refusal, also where a load hook the program registered since would have loaded it.

A file handed back runs as the same file named `.cjs` runs under any `--import`, which a program can tell from how node alone runs it. Among the ways: `module.id` is its path and not `.`; `module.parent` is `undefined` and not `null`; a promise callback it queues while it loads runs before a `process.nextTick` callback it queues then; an error it throws while it loads reaches an `uncaughtException` listener with the origin `unhandledRejection`; `async_hooks.executionAsyncId()` while it loads is 0 and not 1; the stack below the file is the ES module loader's (`ModuleJob.run`) and not `Module.executeUserEntryPoint`.

A test with a process whose entry file was handed back is not skipped next time, and neither is one with a process that ended at node's refusal of a file with such an extension, entry file or import, when that process was given both of testpool's trace variables and had loaded the tracer by then (one given the trace file and no root records nothing, this included, and one that node refuses before the tracer is loaded leaves no line at all: an `--import` ahead of the tracer in `NODE_OPTIONS` that names such a file): what decides between running and refusing is in no key, and the tracer does not ask which file was refused. The process says in the trace file it was given that its file was handed back, before the file runs, so this holds for a process that is killed or replaces itself (`process.execve`) too; a program that names another file in `TESTPOOL_TRACE_FILE` takes that line out of the run's trace.

No tracer is loaded with `--no-cache`, with `--remote`, or for a test that has no import closure, which is one whose imports the TypeScript graph does not follow to the end; `--full` loads it wherever a default run does. Among the ways a test has none: no `tsconfig.json` at the root, or one that is not plain JSON (a comment, a trailing comma, a byte order mark), extends another or has `references`; an import the compiler finds no declarations for (a package that is neither built in nor installed, or installed without types the compiler finds; a relative file that is not there); a script outside the compiler's program that the test names by path and that has an `import()` or `require()` of a computed specifier, or imports a workspace package, a package that is not installed or a relative file that is not there. node's own coverage report leaves the tracer file out: testpool writes `--test-coverage-exclude` for it next to its `--import`, except where the tracer's path holds a space or a glob character, and there the report lists it and coverage totals taken under the tracer are not the project's own. The tracer errs the other way, running a file node alone refuses, for a program whose preload is written to hide that it ran: by replacing what the tracer calls, or by leaving V8's list of scripts.

`suite --remote` reuses no earlier result unless `--cache` or `--ledger` is given: rented machines load no tracer, so a skip there would rest on the import closure alone. It records results to plan later runs either way.

`not_cacheable` in JSON counts the tests that cannot be skipped next time either, `not_cacheable_tests` names them, and the run says why for each.

## Install

Requires Node >= 22.19 and git. Python 3 is needed only for Python test scanning (`tools/pyscan.py`).

```sh
git clone https://github.com/lancecharlie/testpool.git
cd testpool
npm ci
npm link               # puts testpool and testpool-mcp on PATH, pointing at this checkout
testpool --version
```

testpool runs from its TypeScript sources, and Node does not strip types from files under `node_modules`, so it runs from a clone: `npm install -g` of a packed copy fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. To update, `git pull && npm ci` in the clone. How the code is organised is in `ARCHITECTURE.md`.

## Use

```sh
npm run check          # biome + tsc, in the clone
npm test               # this project's own tests, in the clone

testpool suite --root <repo> --list              # show what would run, and with which tool
testpool suite --root <repo> --runner pytest      # choose the tool instead of detecting it
testpool suite --root <repo> --jobs 4            # run test/*.test.ts
testpool suite --root <repo>                     # skip unchanged green tests, record results
testpool suite --root <repo> --json              # one JSON result on stdout, progress on stderr
testpool suite --root <repo> --full              # run everything, still record
testpool suite --root <repo> --no-cache          # reuse and record nothing
testpool slot run -- <command>                   # run under a machine-wide suite slot
testpool slot status

testpool suite --root <repo> --remote --yes      # route between this machine and rented machines, reusing nothing
testpool remote doctor                           # machines, reachability, estimated month's use
testpool remote up --dry-run                     # print the aws commands without running them
testpool remote up --yes                         # rent a machine (costs money)
testpool remote down                             # destroy it
testpool remote run --tree <repo> --yes -- <cmd> # one command on the machine
testpool remote suite --tree <repo> --yes        # the whole suite on the machine
```

`testpool` is `src/cli/testpool.ts`; link it onto your PATH, or run `node src/cli/testpool.ts`. Every command and subcommand takes `--help`, with options, exit codes and what costs money.

`--local-shim [DIR]` on `run`, `suite` and `doctor`, or `REMOTE_SUITE_SHIM=DIR` with `suite --remote`, replaces ssh with a local directory, so the sync and execution path can be tried at no cost, without `--yes`. See `docs/remote_suite.md`.

## Versions

The version is in `package.json`, each release is the git tag `vX.Y.Z`, and `CHANGELOG.md` says what is public and what each release changed. To depend on a release rather than on whatever this checkout has become:

```sh
testpool --version
testpool --use <version> suite --root <repo>
claude mcp add --scope user testpool -- testpool --use <version> mcp   # pin the MCP server
```

An agent can also choose per call: every MCP tool takes an optional `version`, and the reply's `testpool_version` says what ran. Pass `version` only to a release that has the arguments you use.

The first `--use` of a release unpacks that tag and runs `npm ci`, into `~/.local/share/testpool/versions/<version>` or `$TESTPOOL_VERSIONS_DIR`. Every release has its own copy of `adhoc_jobs/config/`, so a setting changed in this checkout does not reach a pinned version. Caches, logs and slots stay shared between versions. Every MCP reply and `suite --json` result names its `testpool_version`.

To release, set the version in `package.json` and `package-lock.json` and add its `CHANGELOG.md` section, all before tagging, so the tag holds them (a test keeps the three in step). Commit, then tag `vX.Y.Z`. Afterwards, tell whoever pinned an older version what changed; this repository's documents do not name a current version, so they need no edit after the tag.

## Use from an agent (MCP)

A `testpool` skill for Claude Code and Codex teaches an agent when and how to use all of this. It lives in the `claude-skills` repository, linked from `~/.claude/skills/testpool` and `~/.codex/skills/testpool`.

`src/mcp/server.ts` is an MCP server over stdio. To register it:

```sh
claude mcp add --scope user testpool -- node <this directory>/src/mcp/server.ts
codex mcp add testpool -- node <this directory>/src/mcp/server.ts
```

| tool | what it does | |
|---|---|---|
| `testpool_suite` | run a repository's tests on this machine, skipping unchanged greens by default | never rents |
| `testpool_list` | list what would run | read-only |
| `testpool_logs_list`, `testpool_logs_show` | past runs | read-only |
| `testpool_cache_status` | each project's cache | read-only |
| `testpool_cache_gc`, `testpool_cache_clear` | apply the lifecycle, or remove caches | destructive |
| `testpool_remote_doctor` | machine state; destroys one past its deadline | |
| `testpool_remote_up`, `testpool_remote_run`, `testpool_remote_suite` | rent a machine, run on it | cost money |
| `testpool_remote_shared` | share a node:test run between this machine and rented ones | costs money |
| `testpool_remote_verify` | check a commit on a new machine, then destroy it | costs money |
| `testpool_remote_down` | destroy a machine | destructive |

Each tool runs the matching CLI as a child process and returns JSON. A non-zero exit, such as a red suite, comes back with `isError` and `ok: false`, the failed labels and each failure's text. Cancelling a request stops the local processes it started, and so does the client going away, unless the server itself is killed outright. A command already started over ssh keeps running on the machine until it ends or the machine is destroyed, and a rented machine stays until its deadline or teardown. Tools that can rent refuse unless `confirm_cost` is true; `local_shim` and `dry_run` are free. This gate relies on the agent setting `confirm_cost` only when asked, so it stops accidents, not a determined caller.

Only `testpool_remote_*` tools can rent, so with no one there to approve a call, as in `claude -p` or `codex exec`, you can pre-approve `testpool_suite` alone and keep a person in front of anything that spends money. It still runs the repository's own tests, which can do whatever that code does. Up to 0.3.0 `testpool_suite` had a `remote` argument, so do not pre-approve it on a server pinned to one of those releases.

## Quick checks and verified commits

There are two levels of result. While working, `testpool suite` (`testpool_suite`) runs on this machine and skips unchanged tests. It is fast, but its result depends on this machine. Before merging, `testpool remote verify --tree R --yes` (`testpool_remote_verify`) gives a result that counts:

- The tree must have no uncommitted or untracked files, and the result names the commit.
- The tree must be the top of a repository.
- A new machine is rented for this run and destroyed at the end, so nothing carries over from an earlier run. If this is killed outright, the machine terminates itself 240 minutes after it booted, with no help from this computer, once its setup has started. It also shuts down after that long in a normal run, so it is the limit on how long a run can last, and it cannot be under 15 minutes. After a kill, the machine's ssh rule stays in the security group until a later `remote up` or `remote doctor` past that time clears it.
- The files come from the commit, not the working tree, without `.env` files or keys, and dependencies install from the lockfile. While only the machine is running, you can keep working in the tree.
- The result records the machine, its image id and the versions of the system, node and python.

`verified` is true only when every test it can find ran and passed on that machine. It is false when tracked files named like tests did not run (`unreached_tests`; add node:test files as patterns), or nested projects or submodules did not (`not_covered`). Files under `fixtures`, `__fixtures__`, `testdata`, `vendor` and `node_modules` directories are not counted as tests. A test file with an unusual name, such as `test/integration.ts`, is not found unless you name it. A test file with only skipped tests fails. Skips beside passing tests still verify, and `skipped_tests` counts them, so check that number: a test skipped because the new machine lacks something has not been checked. A commit with dependencies and no `package-lock.json` is refused, since a new machine could not install them. Git LFS files are not fetched. Anything else is reported as what it is:

| exit code | meaning |
|---|---|
| 0 | verified |
| 1 | a step failed |
| 2 | usage error, the tree is not clean, the listing failed, or nothing could run on a machine |
| 3 | AWS refused or the machine did not come up, or a machine was left behind; nothing falls back to this machine if none could be rented |
| 4 | every step passed, but `reasons` says why it does not count, for example a step ran on this machine |

A step the machine cannot run falls back to this machine and is named in `local_steps`. For now that includes every tool other than node:test. Those steps run first, so their failure costs no machine, and a repository using pytest, Jest, Vitest, go or cargo gets exit 4 at best. A repository with nothing else is refused, because a machine would add nothing. Listing tests also still happens on this machine.

This keeps results free of leftovers from this machine and from earlier runs. It is not a security boundary: tests have open network access on the machine, and fallback steps and listing run with this machine's files and credentials. It is also not byte-for-byte reproducible. The image is the current Ubuntu unless `aws.ami` fixes one, and setup installs packages at that day's versions, which is why they are recorded.

## Before using the remote

`landing.remote.enabled` is `false` here, so `suite --remote` refuses to run until you turn it on. `remote up` does not check that flag: it rents a machine whenever you run it with `--yes`. With `enabled: true`, each routed run rents up to `landing.remote.instances` machines (6, at about 0.09 USD per machine-hour) and keeps them for `keep_minutes` afterwards.

Before turning it on, set `landing.remote.aws` to your own AWS profile, security group and key pair. Machines and local state are kept apart from other tools (tag `purpose=testpool-suite`, state in `~/.local/share/testpool/remote_suite`). `down` revokes the ssh rule it added to the security group, so give testpool a group of its own if another tool uses the same one.

The real AWS and ssh tests are skipped by default. `REMOTE_SUITE_REAL_AWS=1` turns on the arm that starts a billed instance.

## Caches

Every cache belongs to one project and lives in `~/.cache/testpool/projects/<name>-<hash>/` (or `$TESTPOOL_CACHE_DIR`, or `$XDG_CACHE_HOME/testpool`). Nothing is written into the repository under test.

A project is its git common directory: the worktrees of one repository share a cache, while two clones, or two repositories with the same name and identical tests, never do. A directory outside git is its own project. On a rented machine each project has its own job and dependency directories under the same id. `--ledger DIR` and `CHECK_LEDGER_DIR` are the explicit way out: projects pointed at one directory share results.

| what | where in the project's directory | ends when |
|---|---|---|
| green results and timings | `ledger/checks.jsonl` | a green stops skipping after 14 days; rows go after 30 |
| what each pytest file last read | `ledger/traces.json` | replaced by the file's next run |
| import closures | `dep_graph/`, `checkouts/<hash>/dep_graph/` | a newer tree replaces them; 16 kept per project; a checkout unused for 30 days goes |
| git key table | `data/key_table.json` | replaced whenever the index moves |
| Python scan | `pyscan/` | with the project |
| the whole project | | its source directory is gone, it went unused for 30 days, or the total passes 1 GB (least recently used first, never the current one) |
| jobs on a rented machine | `~/suite/<id>/` | newest `keep_jobs` kept, and everything goes with the machine |

The first cache use of a run applies this at most once a day; removals are printed and logged. Settings are in `adhoc_jobs/config/cache.json`.

```sh
testpool cache status
testpool cache gc [--dry-run]
testpool cache clear --root <repo> | --all
```

## Logs

Each run of `suite`, `suite_slot`, `remote_suite` or the machine expiry watcher writes one JSON-lines file to `~/.local/state/testpool/projects/<name>-<hash>/runs/` (or `$TESTPOOL_STATE_DIR`, or `$XDG_STATE_HOME/testpool`). It holds the arguments, every line printed, each step's result, runner and key, each `aws` command, and the exit code. A run with no `run_end` row was killed or is still going.

Logs are separate from caches, so clearing a cache keeps them. Files are private to the user. Values after names like `TOKEN=` or `API_KEY:` are masked, which catches common shapes rather than every secret. A passing test's own output is not kept, and `suite_slot run` records its command's exit code but not what it printed. If a log cannot be written, the run says so once and carries on with the same result.

A log is removed after 30 days or past 200 per project, and stops at 50 MB with a `truncated` row. Settings are in `adhoc_jobs/config/log.json`.

```sh
testpool logs list [--root <repo>]
testpool logs show [latest|RUN] [--root <repo>] [--raw]
testpool logs path [--root <repo>]
testpool logs gc [--dry-run]
```

## What came along

| module | role |
|---|---|
| `src/testpool/local_suite.ts`, `step.ts`, `policy.ts`, `profile.ts`, `native.ts` | discover, select and run steps |
| `src/testpool/dep_graph.ts`, `dep_graph_cache.ts`, `cache.ts` | import closures and cache keys |
| `src/testpool/router.ts` | plan steps across runners (used by `suite --remote`) |
| `src/testpool/slot.ts`, `src/cli/suite_slot.ts` | machine-wide semaphore on concurrent suites |
| `src/testpool/coverage.ts` | changed-line coverage verdict (library only: no CLI) |
| `src/testpool/python_scan.ts`, `tools/pyscan.py` | closures for Python test files |
| `src/ledger/record.ts`, `queries.ts`, `src/testpool/ledger.ts` | results ledger (`checks.jsonl`) |
| `src/testpool/suite.ts` | the routed suite: step planning, local and remote batches, fallback to this machine |
| `src/remote/instance.ts`, `src/cli/remote_instance.ts` | rent and destroy AWS machines, expiry watcher, usage estimate |
| `src/remote/suite.ts`, `src/cli/remote_suite.ts`, `adhoc_jobs/remote_suite/setup.sh` | sync a tree, run steps over ssh, machine setup |
| `src/mcp/server.ts`, `src/cli/testpool.ts` | the MCP server and the one command (new here) |
| `src/core/`, `src/landbase/base.ts`, `src/config/loader.ts` | shared helpers, seams and the config reader |

## What stayed behind

- `src/landing/`: merging and landing branches.
- `src/cron/`: the nightly run.
- `src/registry/`, `src/store/`, `src/dispatch/`, `src/stream/`: registry checks, the sqlite stores, agent dispatch and the event stream.

## What differs from the source

1. `config/loader.ts` rejects `$pool` pointers, because the sqlite pool store did not come along. Write config values inline.
2. `ledger/record.ts` takes `knownChecks` instead of reading `registry.tsv`. Rows are marked `unregistered` only when a caller passes it.
3. `pythonError` moved from `registry/roles.ts` to `core/python_text.ts`.
4. Slots default to `~/.local/share/testpool/suite_slots`, so this project and context-infra do not share the 2-slot cap. Set `SUITE_SLOTS_DIR` to share it.
5. `testpool/suite.ts` lost the drift and table checks, fixed steps, the code index check and the sqlite run log, and now always tests the tree it is given.
6. `tests.tsv` is gone, so its per-test columns are too: `in_suite`, `shard`, `hermetic`, `runner=local` and `retry_once`. `landing.remote.local_only` and `landing.retry_once` in `landing.json` replace the last two; the others have no replacement.
7. `suite --remote` is new. It is the entry point context-infra's landing used to provide.
8. Remote state moved to `~/.local/share/testpool/remote_suite`, and the instance tag is `purpose=testpool-suite`.
9. Caches moved out of the repository under test into per-project directories with a lifecycle, the shared `~/.local/share/check-ledger` fallback is gone, and green results now expire. Run logs are new.
10. `--yes`, `--json` on `suite`, `cache` and `logs`, the `testpool` command and the MCP server are new.
11. Tests that needed removed code were removed, not rewritten. A few were adapted to this repository's paths or the new `knownChecks` option.

## Inherited names

Config still lives at `adhoc_jobs/config/` (`landing.json`, `tests.json`), and code comments cite rulings and tickets of the project it was copied from.
`npm test` needs the tree committed, because whole-tree keys read tracked files.

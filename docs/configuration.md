# Configuration, caches and logs

Where testpool reads its settings and what it keeps on disk. Back to [README](../README.md).

## Settings

Settings are JSON files in `adhoc_jobs/config/` of the testpool checkout, each key holding a `value`, its `source` and a `note`: `landing.json` (workers, timeouts, slots, the remote block), `tests.json`, `cache.json` and `log.json`. The node:test globs (`landing.tests`) come from the repository under test when it has its own `adhoc_jobs/config/landing.json`, else from testpool's. Write values inline: a `$pool` pointer is rejected.

The suite slots (`slot` on `testpool_suite`, `testpool_slot_run`) let `landing.suite_slots` suites (2 by default) run at once on one machine; the slots are lock files under `~/.local/share/testpool/suite_slots`, or `$SUITE_SLOTS_DIR`.

## Caches

Every cache belongs to one project and lives in `~/.cache/testpool/projects/<name>-<hash>/` (or `$TESTPOOL_CACHE_DIR`, or `$XDG_CACHE_HOME/testpool`). Nothing is written into the repository under test.

A project is its git common directory: the worktrees of one repository share a cache, while two clones, or two repositories with the same name and identical tests, never do. A directory outside git is its own project. On a rented machine each project has its own job and dependency directories under the same id. `ledger` and `CHECK_LEDGER_DIR` are the explicit way out: projects pointed at one directory share results.

| what | where in the project's directory | ends when |
|---|---|---|
| green results and timings | `ledger/checks.jsonl` | a green stops skipping after 14 days; rows go after 30 |
| what each pytest file last read, and which functions ran | `ledger/traces.json` | replaced by the file's next run |
| fingerprints of Python source files, by blob sha | `ledger/py_blocks.json` | only added to; cleared with the project's cache |
| import closures | `dep_graph/`, `checkouts/<hash>/dep_graph/` | a newer tree replaces them; 16 kept per project; a checkout unused for 30 days goes |
| git key table | `data/key_table.json` | replaced whenever the index moves |
| Python scan | `pyscan/` | with the project |
| the whole project | | its source directory is gone, it went unused for 30 days, or the total passes 1 GB (least recently used first, never the current one) |
| jobs on a rented machine | `~/suite/<id>/` | newest `keep_jobs` kept, and everything goes with the machine |

The first cache use of a run applies this at most once a day; removals are printed and logged. Settings are in `adhoc_jobs/config/cache.json`. `testpool_cache_status`, `testpool_cache_gc` (with `dry_run`) and `testpool_cache_clear` (`root` or `all`) see and apply it by hand.

## Logs

Each call of `testpool_suite`, `testpool_slot_run`, `testpool_remote_shared` or another remote tool, and each run of the machine expiry watcher, writes one JSON-lines file to `~/.local/state/testpool/projects/<name>-<hash>/runs/` (or `$TESTPOOL_STATE_DIR`, or `$XDG_STATE_HOME/testpool`). It holds the arguments, every line printed, each step's result, runner and key, each `aws` command, and the exit code. A run with no `run_end` row was killed or is still going.

Logs are separate from caches, so clearing a cache keeps them. Files are private to the user. Values after names like `TOKEN=` or `API_KEY:` are masked, which catches common shapes rather than every secret. A passing test's own output is not kept. If a log cannot be written, the run carries on with the same result and the reply's `warnings` say so.

A log is removed after 30 days or past 200 per project, and stops at 50 MB with a `truncated` row. Settings are in `adhoc_jobs/config/log.json`. `testpool_logs_list` gives a project's runs and their `directory`, `testpool_logs_show` one run (`raw` for the file as written), and `testpool_logs_gc` applies retention by hand.

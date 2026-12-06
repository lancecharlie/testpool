# MCP tools

The tools testpool's server exposes, what a reply holds, and how a call can be pinned to a release. Each tool's own description, which the agent's client shows, has its arguments. Back to [README](../README.md).

A `testpool` skill for Claude Code and Codex teaches an agent when and how to use these. It lives in the `claude-skills` repository, linked from `~/.claude/skills/testpool` and `~/.codex/skills/testpool`.

| tool | what it does | |
|---|---|---|
| `testpool_suite` | run a repository's tests on this machine, skipping unchanged greens by default; `slot` first waits for a suite slot | never rents |
| `testpool_list` | list what would run, and with which tool | read-only |
| `testpool_logs_list`, `testpool_logs_show` | past runs, and where their logs are; `raw` returns a log as written | read-only |
| `testpool_logs_gc` | apply log retention | destructive |
| `testpool_cache_status` | each project's cache | read-only |
| `testpool_cache_gc`, `testpool_cache_clear` | apply the lifecycle, or remove caches | destructive |
| `testpool_slot_status` | who holds the machine-wide suite slots, who waits | read-only |
| `testpool_slot_run` | run any command once a slot is free, at lower priority | runs the command |
| `testpool_remote_doctor` | machine state, reachability, estimated month's use; destroys one past its deadline | |
| `testpool_remote_up`, `testpool_remote_run`, `testpool_remote_suite` | rent a machine, run one command or the whole suite on it | cost money |
| `testpool_remote_shared` | share a node:test run between this machine and rented ones | costs money |
| `testpool_remote_verify` | check a commit on a new machine, then destroy it | costs money |
| `testpool_remote_down` | destroy a machine | destructive |

Every reply is JSON with `ok`, `exit_code`, the tool's `result` and, for a run, its `log_file`. A non-zero exit, such as a red suite, comes back with `isError` and `ok: false`, the failed labels, each failure's text and the last lines printed. Progress streams as MCP progress notifications. Each tool's description says what its arguments do and, where it has more than pass or fail, what its exit codes mean.

The tools run inside the server's process; the remote ones in one worker thread of it, one call at a time, since they wait synchronously on aws and ssh. Child processes are the tests themselves, the command of `testpool_slot_run` or `testpool_remote_run`, a pinned release's server, and the detached watcher that destroys a rented machine at its deadline. Cancelling a request stops the processes it started, and so does the client going away, unless the server itself is killed outright. A command already started over ssh keeps running on the machine until it ends or the machine is destroyed, and a rented machine stays until its deadline or teardown.

Tools that can rent refuse unless `confirm_cost` is true; `local_shim` (`testpool_remote_doctor`, `_run`, `_suite`, `_verify`) and `dry_run` (`testpool_remote_up`, `_down`) are free: a local directory stands in for the machine, so the sync and execution path can be tried at no cost ([remote.md](remote.md)). The gate relies on the agent setting `confirm_cost` only when asked, so it stops accidents, not a determined caller. Only `testpool_remote_*` tools can rent, so with no one there to approve a call, as in `claude -p` or `codex exec`, you can pre-approve `testpool_suite` alone and keep a person in front of anything that spends money. It still runs the repository's own tests, which can do whatever that code does. Up to 0.3.0 `testpool_suite` had a `remote` argument, so do not pre-approve it on a server pinned to one of those releases.

## Versions

The version is in `package.json`, each release is the git tag `vX.Y.Z`, and `CHANGELOG.md` says what is public and what each release changed. Every reply's `testpool_version` says what ran.

To depend on a release rather than on whatever this checkout has become, pass `version` to any tool: the call goes to that release's own MCP server, with its own copy of `adhoc_jobs/config/`, so a setting changed in this checkout does not reach it. Pass it only to a release that has the tool and arguments you use; releases before 0.7.0 have no `testpool_slot_*` or `testpool_logs_gc`. The first call naming a release unpacks that tag and runs `npm ci`, into `~/.local/share/testpool/versions/<version>` or `$TESTPOOL_VERSIONS_DIR`; the server answers nothing else while that install runs. Caches, logs and slots stay shared between versions.

# testpool

An MCP server that runs a repository's tests for coding agents: node:test, pytest, Jest, Vitest, go test and cargo test on this machine, and node:test across rented AWS machines.

- **Parallel.** One process per test file (per package for go and cargo), each with its own timeout, and one result for the run.
- **Skips what has not changed.** A test whose inputs are unchanged since it last passed, under 14 days ago, is skipped. node:test and pytest record what each test read; go uses its own test cache, cargo the files of its packages. When testpool cannot tell, the test runs.
- **Does not take exit code 0 on trust.** A step passes only when the tool's own summary shows a test that ran and none that failed. A pattern that matches nothing, a missing tool, or a detected tool that lists no tests beside one that does is a failure.
- **Can rent machines.** Shares a node:test run with AWS machines, or checks a clean commit on a fresh one and destroys it. Every tool that spends money refuses without an explicit `confirm_cost`.
- **Keeps a log of every run.** The arguments, each step's result, each `aws` command and the exit code, with credentials masked.

## Install

Requires Node >= 22.19 and git; Python 3 only to scan Python tests.

```sh
git clone https://github.com/lancecharlie/testpool.git
cd testpool
npm ci
claude mcp add --scope user testpool -- node "$PWD/src/mcp/server.ts"   # Claude Code
codex mcp add testpool -- node "$PWD/src/mcp/server.ts"                 # Codex
```

testpool runs from its TypeScript sources, so it runs from a clone: Node does not strip types under `node_modules`, and `npm install -g` fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. To update, `git pull && npm ci`; the client picks the change up when it next starts the server.

Then ask your agent to run the tests. It calls `testpool_suite` with the repository's path and gets back the result as JSON: what ran, what was skipped, each failure's text and the log file.

## Architecture

```mermaid
flowchart LR
  agent["agent's MCP client"] -- stdio --> server["src/mcp/server.ts"]
  server --> tools["src/tools/<br/>one function per tool"]
  server -. worker thread .-> remote["remote tools"]
  tools --> local["local run<br/>discover · key · run · record"]
  remote --> aws["AWS machines<br/>rsync + ssh"]
  local --> procs["test processes<br/>(tracer loaded)"]
  local --> ledger[("project cache<br/>results and traces")]
```

The server runs every tool call inside its own process, as a function from `src/tools/`; there is no command line. Calls are isolated from each other by an async context that carries each call's cancel signal, printed output and run log. The remote tools run in one worker thread, one call at a time, because they wait synchronously on `aws` and `ssh`.

A local run asks each test tool to list its tests and turns every file into a step. Each step gets a key: a hash of the files it depends on, from the TypeScript import graph plus what its last run read. A step whose key matches a recent green in the project's ledger is skipped. The rest run in parallel, each step is judged from its tool's own summary, and the results go back into the ledger.

The full picture (layers, one run step by step, what is kept on disk, the invariants) is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Documentation

- [MCP tools](docs/tools.md): the tools, reply fields, cancellation, the money gate, pinning a release per call
- [Test tools](docs/runners.md): how each test tool is detected, what one step is, when a step counts as run
- [What a skip needs](docs/skipping.md): the key for each tool, and where a skip can be wrong
- [Rented machines](docs/remote.md): verified commits on a fresh machine, and setting up AWS
- [Configuration, caches and logs](docs/configuration.md): settings, suite slots, what is kept on disk and for how long
- [CHANGELOG.md](CHANGELOG.md): what each release changed

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).

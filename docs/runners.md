# Test tools

How testpool finds each tool's tests, what one step is, and when a step counts as having run. Back to [README](../README.md).

It finds a repository's tests, runs them in parallel with per-step timeouts, and reports one result. By default it skips a test whose inputs have not changed since its last green run, for every tool it runs.

| tool | detected from | one step is | counts as having run |
|---|---|---|---|
| node:test | a `test/*.test.ts` importing `node:test`, a `node --test` test script, or nothing else detected. Beside pytest, go or cargo, any `test/*.test.ts` not written for another tool also runs | a file | `tests N`, N at least 1, and not only the file itself: node reports a file that defines no test as one passing test named after the file |
| pytest | `pytest.ini`, `conftest.py`, a pytest table or dependency in `pyproject.toml`, `setup.cfg`, `tox.ini` or a requirements file | a file | the final summary has a test that passed, and none failed |
| Jest | `jest.config.*`, a dependency, or the test script | a file | exactly one suite, a test that passed, and none failed |
| Vitest | `vitest.config.*`, a dependency, or the test script | a file | exactly one file, a test that passed, and none failed |
| go test | `go.mod` | a package with test files | `ok`, a `--- PASS` on a test with no subtests, and no `--- FAIL` |
| cargo test | `Cargo.toml` | a workspace package | a test passed in a `test result` line, and every binary that started finished |

Exit code 0 is not believed on its own. A test that was only skipped or `xfail` did not count as run, and a reported failure stays a failure even if the tool exits 0, so these fail on every tool but node:test, which keeps its own rule. In a cargo workspace with tests elsewhere, a member that cargo says has no tests passes. A repository showing several signs runs all of them, and `runner`, one tool or a list, chooses instead.

These fail rather than pass: a tool that is missing or whose list fails, a detected tool that lists no tests while another does, and a pattern that matches nothing. pytest uses `.venv/bin/python`, then `uv run`, then `poetry run`, then `python3`; Jest and Vitest use `node_modules/.bin`. go runs with `-v`, and with `-count=1` under `full` or `cache: false`, so that its own cache cannot answer.

What a run does not reach:

- A nested go module or a crate outside the cargo workspace, whichever tools ran: named in `not_covered` and on stderr, and the run can still pass. Test it with its own `root`.
- A tool with no sign in the repository, such as `tests/test_x.py` with no pytest configuration or dependency. `testpool_list` shows what will run; `runner` adds it.
- A test file left out by `addopts`, as plain pytest leaves it out.
- What a tool's own configuration leaves out, such as a go build tag or a Vitest `include`.

Limits that fail loudly rather than pass: a cargo package whose only tests use `harness = false`, a file in two Jest or Vitest projects, and pytest with `-vv` or `-qq` in `addopts`. Vitest filters by substring, so a file whose path contains another's runs both and fails the check. With a path in pytest's `addopts`, every file's step runs that path too. Parallel cargo steps wait on cargo's lock, and the wait counts against the step's timeout.

These checks read the text each tool prints. A test that deliberately prints a convincing summary can fool them, and `pytest.exit` is caught only by its banner.

Only node:test runs on rented machines.

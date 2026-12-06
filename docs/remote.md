# Rented machines

node:test on AWS machines: checking a commit on a fresh machine, and what to set up first. Back to [README](../README.md).

## Quick checks and verified commits

There are two levels of result. While working, `testpool_suite` runs on this machine and skips unchanged tests. It is fast, but its result depends on this machine. Before merging, `testpool_remote_verify` gives a result that counts:

- The tree must have no uncommitted or untracked files, and the result names the commit.
- The tree must be the top of a repository.
- A new machine is rented for this run and destroyed at the end, so nothing carries over from an earlier run. If this is killed outright, the machine terminates itself 240 minutes after it booted, with no help from this computer, once its setup has started. It also shuts down after that long in a normal run, so it is the limit on how long a run can last, and it cannot be under 15 minutes. After a kill, the machine's ssh rule stays in the security group until a later `testpool_remote_up` or `testpool_remote_doctor` past that time clears it.
- The files come from the commit, not the working tree, without `.env` files or keys, and dependencies install from the lockfile. While only the machine is running, you can keep working in the tree.
- The result records the machine, its image id and the versions of the system, node and python.

`result.verified` is true only when every test it can find ran and passed on that machine. It is false when tracked files named like tests did not run (`unreached_tests`; add node:test files as patterns), or nested projects or submodules did not (`not_covered`). Files under `fixtures`, `__fixtures__`, `testdata`, `vendor` and `node_modules` directories are not counted as tests. A test file with an unusual name, such as `test/integration.ts`, is not found unless you name it. A test file with only skipped tests fails. Skips beside passing tests still verify, and `skipped_tests` counts them, so check that number: a test skipped because the new machine lacks something has not been checked. A commit with dependencies and no `package-lock.json` is refused, since a new machine could not install them. Git LFS files are not fetched. Anything else is reported as what it is:

| exit code | meaning |
|---|---|
| 0 | verified |
| 1 | a step failed |
| 2 | refused: the tree is not clean, the listing failed, or nothing could run on a machine |
| 3 | AWS refused or the machine did not come up, or a machine was left behind; nothing falls back to this machine if none could be rented |
| 4 | every step passed, but `reasons` says why it does not count, for example a step ran on this machine |

A step the machine cannot run falls back to this machine and is named in `local_steps`. For now that includes every tool other than node:test. Those steps run first, so their failure costs no machine, and a repository using pytest, Jest, Vitest, go or cargo gets exit 4 at best. A repository with nothing else is refused, because a machine would add nothing. Listing tests also still happens on this machine.

This keeps results free of leftovers from this machine and from earlier runs. It is not a security boundary: tests have open network access on the machine, and fallback steps and listing run with this machine's files and credentials. It is also not byte-for-byte reproducible. The image is the current Ubuntu unless `aws.ami` fixes one, and setup installs packages at that day's versions, which is why they are recorded.

## Before using the remote

`landing.remote.enabled` is `false` here, so `testpool_remote_shared` refuses to run until you turn it on. The other remote tools do not check that flag: `testpool_remote_up` rents a machine whenever it is called with `confirm_cost`. With `enabled: true`, each routed run rents up to `landing.remote.instances` machines (6, at about 0.09 USD per machine-hour) and keeps them for `keep_minutes` afterwards.

Before turning it on, set `landing.remote.aws` to your own AWS profile, security group and key pair. Machines and local state are kept apart from other tools (tag `purpose=testpool-suite`, state in `~/.local/share/testpool/remote_suite`). `testpool_remote_down` revokes the ssh rule it added to the security group, so give testpool a group of its own if another tool uses the same one.

The real AWS and ssh tests are skipped by default. `REMOTE_SUITE_REAL_AWS=1` turns on the arm that starts a billed instance.

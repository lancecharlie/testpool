import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "../core/main_module.ts";
import { stopAllProcesses } from "../core/process.ts";
import { logEvent, runLogFile, startRunLog } from "../core/run_log.ts";
import { errorMessage } from "../core/sync.ts";
import { VERSION } from "../core/version.ts";
import { pythonRound } from "../ledger/queries.ts";
import { AwsError, down, instanceHooks, isoOfEpoch, keepOf, readInstanceState, up } from "../remote/instance.ts";
import { closeMaster, doctor, ensureMachine, remoteBackend, remoteHooks, runSteps, taskCfg } from "../remote/suite.ts";
import { MIN_KEEP_MINUTES, VERIFY_KEEP_MINUTES, VerifyRefused, verify } from "../remote/verify.ts";
import { detectRunners } from "../testpool/runners.ts";
import { opts, RemoteUnreachable, setRemote, suiteSteps } from "../testpool/suite.ts";

setRemote(remoteBackend);

// tools/remote_suite.py main(): up|down [--task] [--dry-run] [--keep-minutes N]; run --tree P [--task] [--json]
// [--local-shim [DIR]] [--tail N] -- cmd…; suite --tree P [--only L]…; doctor. Exit codes as Python's: 3 for an
// unreachable machine or an AWS refusal, 2 for usage, 1 for a red step.

let writeOut = (text: string) => process.stdout.write(text);
const out = (line: string) => writeOut(`${line}\n`);
let shownHelp = false;
const err = (line: string) => process.stderr.write(`${line}\n`);

function shimOf(value: string | boolean | undefined): string | null {
	if (value === undefined || value === false) return null;
	return typeof value === "string" && value ? value : mkdtempSync(join(tmpdir(), "remote-shim-"));
}

const REMOTE_HELP: Record<string, string> = {
	"": `usage: remote_suite COMMAND [options]

Rent AWS machines and run a repository's tests on them. Suites here are node:test only; run runs any command.

commands:
  doctor   machines, reachability, disk and an estimate of this month's use
  up       rent a machine, or reuse the running one          COSTS MONEY (needs --yes)
  down     destroy a machine and revoke its ssh rule
  run      run one command on a machine                      COSTS MONEY (needs --yes; with --task, rents one if none is up)
  suite    run a repository's node:test suite on a machine  COSTS MONEY (needs --yes; with --task, rents one if none is up)
  verify   check a commit on a new machine, then destroy it  COSTS MONEY (needs --yes)

Run remote_suite COMMAND --help for its options. Use --dry-run on up and down, or --local-shim on run, suite and doctor,
to try them at no cost.

Settings: landing.remote in adhoc_jobs/config/landing.json. landing.remote.enabled turns on suite --remote only; these
commands act whenever you run them. Machines carry the tag purpose=testpool-suite. A machine that is not kept is destroyed
at its deadline by a detached watcher; a Mac that restarts loses the watcher, so check doctor.

exit codes: 0 done, 1 a step failed, 2 usage error, 3 machine unreachable or AWS refused, 4 verify passed but is not
verified; run passes the command's code

environment: REMOTE_SUITE_STATE_DIR (default ~/.local/share/testpool/remote_suite), REMOTE_SUITE_CFG (replaces the
settings, as JSON).
`,
	doctor: `usage: remote_suite doctor [--task T] [--json] [--local-shim [DIR]]

Reports the machine, the ssh rule, reachability, python, disk and last sync. Rents nothing. A machine past its deadline
is destroyed. Exit code 3 when the machine does not answer.
`,
	up: `usage: remote_suite up --yes [--task T] [--keep-minutes N]
       remote_suite up --dry-run [--task T] [--keep-minutes N]

COSTS MONEY, so it needs --yes. Rents a machine for task T, or reuses the running one, and opens ssh to this machine's address. It is
destroyed N minutes later (default aws.keep_minutes); with 0 no watcher starts, so it stays until a later up or down. Prints the instance id, address and deadline as JSON.
--dry-run prints the aws commands and rents nothing. Runs whatever landing.remote.enabled says.
`,
	down: `usage: remote_suite down [--task T] [--dry-run]

Destroys task T's machine, even one another run is using, and revokes the ssh rule this project added.
--dry-run prints the aws commands and destroys nothing.
`,
	run: `usage: remote_suite run --tree PATH (--yes | --local-shim [DIR]) [--task T] [--tail N] [--json] -- COMMAND [ARGS ...]

COSTS MONEY, so it needs --yes, unless --local-shim is given. With --task it rents a machine if none is up; without
--task it uses the one from up, and exits 3 if there is none. Copies PATH (tracked and untracked files, no
ignored files, no .git, no keys or .env) to the machine and runs COMMAND there. Prints its last --tail lines (default 40)
and exits with its exit code.
--local-shim [DIR] runs the same sync and execution in a local directory instead of over ssh.
`,
	suite: `usage: remote_suite suite --tree PATH (--yes | --local-shim [DIR]) [--only LABEL ...] [--task T] [--json]

COSTS MONEY, so it needs --yes, unless --local-shim is given. With --task it rents a machine if none is up; without
--task it uses the one from up, and exits 3 if there is none. Copies PATH to the machine and runs its test
suite there, all of it or only the labels named by --only. Exit code 1 when a step fails.
To share a run between this machine and rented ones, use suite --remote --yes instead.
`,
	verify: `usage: remote_suite verify --tree PATH (--yes | --local-shim [DIR]) [--keep-minutes N] [--json] [-- PATTERN ...]

COSTS MONEY, so it needs --yes, unless --local-shim is given. Checks the commit at PATH, the top of a repository, before it
is merged: rents a new machine, copies that commit's files there without keys or .env files, installs from the lockfile,
runs the tests, and destroys the machine. The tree must have no uncommitted or untracked files. PATTERN adds node:test
files beyond the defaults. If this is killed, the machine shuts itself down --keep-minutes after it booted (default
${VERIFY_KEEP_MINUTES}, at least ${MIN_KEEP_MINUTES}); once setup has started on it, that needs nothing from this computer.
It is also the longest a run can last.

Steps that cannot run on the machine run on this one, before renting, and are named in local_steps: for now that is every
test tool other than node:test. verified is true only when every test it can find ran and passed on the new machine, so
also not when tracked files named like tests did not run (unreached_tests), or nested projects or submodules did not
(not_covered). A test file with an unusual name is not found. A local directory never verifies.

exit codes: 0 verified, 1 a step failed, 2 usage error, the tree is not clean, or nothing to run on a machine, 3 AWS refused
or a machine is left behind, 4 every step passed but the result is not verified (reasons says why)
`,
};

export async function remoteSuiteMain(argv: readonly string[]): Promise<number> {
	const [verb, ...rest] = argv;
	const showHelp = (topic: string) => {
		shownHelp = true;
		out(REMOTE_HELP[topic.startsWith("-") ? "" : topic] ?? REMOTE_HELP[""] ?? "");
		return 0;
	};
	if (verb === "--help" || verb === "-h") return showHelp("");
	if (verb === "help") return showHelp(rest[0] ?? "");
	const spec = {
		task: { type: "string" },
		"dry-run": { type: "boolean" },
		yes: { type: "boolean" },
		help: { type: "boolean", short: "h" },
		"keep-minutes": { type: "string" },
		"local-shim": { type: "string" },
		json: { type: "boolean" },
		tail: { type: "string" },
		tree: { type: "string" },
		only: { type: "string", multiple: true },
	} as const;
	// --local-shim takes an optional DIR: a bare flag is written as `--local-shim=` for parseArgs
	const dash = rest.indexOf("--");
	const args = rest.map((a, i) =>
		(dash < 0 || i < dash) && a === "--local-shim" && (rest[i + 1] === undefined || rest[i + 1]?.startsWith("-"))
			? "--local-shim="
			: a,
	);
	const head = dash < 0 ? args : args.slice(0, dash);
	let values: ReturnType<typeof parseArgs<{ options: typeof spec; allowPositionals: true }>>["values"];
	let positionals: string[];
	try {
		({ values, positionals } = parseArgs({ args: head, options: spec, allowPositionals: true }));
	} catch (error) {
		err(`remote_suite: error: ${errorMessage(error)}`);
		return 2;
	}
	const shimFlag = Object.hasOwn(values, "local-shim") ? (values["local-shim"] ?? "") : undefined;
	if (values.help) return showHelp(verb ?? "");
	// Each verb has one free way: up ignores a shim, and run and suite ignore --dry-run.
	const free = verb === "up" ? values["dry-run"] === true : shimFlag !== undefined;
	if ((verb === "up" || verb === "run" || verb === "suite" || verb === "verify") && !free && !values.yes) {
		err(
			`remote_suite: ${verb} can rent an AWS machine and costs money; pass --yes to agree (or try it free: see --help)`,
		);
		return 2;
	}
	try {
		if (verb === "up" || verb === "down") {
			const c = taskCfg(values.task);
			try {
				if (verb === "up") {
					const asked = values["keep-minutes"] === undefined ? null : Number(values["keep-minutes"]);
					if (asked !== null && (!Number.isFinite(asked) || asked < 0)) {
						err("remote_suite: error: argument --keep-minutes: must be a number of minutes, 0 or more");
						return 2;
					}
					const keep = keepOf(c, asked);
					const st = up(c, { dry: values["dry-run"] ?? false, keepMinutes: keep, task: c.task });
					if (values["dry-run"])
						out(
							`+ deadline ${isoOfEpoch(instanceHooks.now() + keep * 60)} (keep_minutes ${pythonRound(keep, 6)})`,
						);
					if (st)
						out(
							JSON.stringify({
								id: st.id,
								ip: st.ip ?? null,
								started_at: st.started_at ?? null,
								deadline: st.deadline ?? null,
							}),
						);
				} else {
					const ip = readInstanceState(c.task)?.ip;
					down(c, { dry: values["dry-run"] ?? false, task: c.task });
					if (!values["dry-run"]) closeMaster(c, ip);
				}
			} catch (error) {
				if (!(error instanceof AwsError)) throw error;
				err(`remote_suite: ${error.message}`);
				return 3;
			}
			return 0;
		}
		if (verb === "run") {
			if (values.tail !== undefined) {
				const n = Number(values.tail);
				if (!Number.isInteger(n) || n < 1) {
					err("remote_suite: error: argument --tail: must be a positive number of lines");
					return 2;
				}
				remoteHooks.tail = n;
			}
			if (!values.tree) {
				err("remote_suite: error: the following arguments are required: --tree");
				return 2;
			}
			const cmd = dash < 0 ? positionals : args.slice(dash + 1);
			if (!cmd.length) {
				err("run needs a command after --");
				return 2;
			}
			const c = taskCfg(values.task);
			const shim = shimOf(shimFlag);
			ensureMachine(c, shim);
			const res = (await runSteps(values.tree, [["cmd", cmd, undefined]], c, shim)).cmd;
			if (!res) {
				err("cmd: skipped=local_only (the label `cmd` is in landing.remote.local_only)");
				return 2;
			}
			logEvent("step", {
				label: "cmd",
				verdict: "run",
				ok: res.ok,
				seconds: res.elapsed,
				rc: res.rc,
				runner: "remote",
			});
			if (values.json) out(JSON.stringify({ rc: res.rc, tail: res.tail, seconds: pythonRound(res.elapsed, 2) }));
			else {
				out(res.tail.join("\n"));
				err(`remote_suite: rc ${res.rc} in ${res.elapsed.toFixed(1)} s`);
			}
			return res.rc ?? 1;
		}
		if (verb === "suite") {
			if (!values.tree) {
				err("remote_suite: error: the following arguments are required: --tree");
				return 2;
			}
			const tree = resolve(values.tree);
			const only = values.only ?? [];
			const { steps, envs } = await suiteSteps(tree, tree, [], opts({ full: true }));
			const unknown = only.filter((label) => !steps.some((s) => s.label === label));
			if (unknown.length) {
				err(`remote_suite: error: argument --only: no step ${unknown.join(", ")}`);
				return 2;
			}
			if (!steps.some((step) => step.kind === "test")) {
				err("remote_suite: no test files matched; nothing ran");
				return 1;
			}
			const others = detectRunners(tree).filter((name) => name !== "node");
			const named = steps.filter((step) => only.includes(step.label));
			if (others.length && (!only.length || named.some((step) => step.kind !== "test"))) {
				err(
					`remote_suite: this runs node:test only, and this repository also uses ${others.join(", ")}; name the test files with --only, or run the rest here`,
				);
				return 2;
			}
			const c = taskCfg(values.task);
			const shim = shimOf(shimFlag);
			ensureMachine(c, shim);
			const rows: Record<string, unknown>[] = [];
			const wanted = (label: string) => !only.length || only.includes(label);
			const todo = steps
				.filter((s) => wanted(s.label))
				.map((s) => [s.label, s.argv ?? [], envs.get(s.label)] as const);
			const got = await runSteps(tree, todo, c, shim);
			for (const [label] of todo) {
				const r = got[label];
				logEvent("step", {
					label,
					verdict: r ? "run" : "local_only",
					ok: r ? r.ok : true,
					seconds: r?.elapsed,
					rc: r?.rc,
					runner: r ? "remote" : "local",
				});
				rows.push(
					r
						? { label, rc: r.rc, ok: r.ok, seconds: pythonRound(r.elapsed, 2), tail: r.tail.slice(-3) }
						: { label, skipped: "local_only" },
				);
			}
			const order = steps.map((s) => s.label);
			rows.sort((a, b) => order.indexOf(String(a.label)) - order.indexOf(String(b.label)));
			if (values.json) out(JSON.stringify(rows));
			else
				for (const r of rows)
					out(
						`${String(r.label)}: ${"skipped" in r ? `skipped=${String(r.skipped)}` : `${r.ok ? "ok" : `FAILED rc ${String(r.rc)}`} ${String(r.seconds)} s`}`,
					);
			return rows.some((r) => r.ok === false) ? 1 : 0;
		}
		if (verb === "verify") {
			if (!values.tree) {
				err("remote_suite: error: the following arguments are required: --tree");
				return 2;
			}
			const keep = values["keep-minutes"] === undefined ? VERIFY_KEEP_MINUTES : Number(values["keep-minutes"]);
			if (!Number.isFinite(keep) || keep < MIN_KEEP_MINUTES) {
				err(`remote_suite: error: argument --keep-minutes: must be at least ${MIN_KEEP_MINUTES} minutes`);
				return 2;
			}
			let result: Awaited<ReturnType<typeof verify>>;
			try {
				result = await verify(resolve(values.tree), {
					shim: shimOf(shimFlag),
					keepMinutes: keep,
					patterns: dash < 0 ? positionals : [...positionals, ...args.slice(dash + 1)],
				});
			} catch (error) {
				if (!(error instanceof VerifyRefused)) throw error;
				err(error.message);
				return 2;
			}
			const { code, ...report } = result;
			if (values.json)
				out(JSON.stringify({ testpool_version: VERSION, exit_code: code, ...report, log_file: runLogFile() }));
			else {
				for (const row of report.steps) {
					out(
						`${row.label}: ${row.ok ? "ok" : `FAILED${row.rc === null ? "" : ` rc ${row.rc}`}`} [${row.ran_on}] ${row.seconds} s`,
					);
					for (const line of row.failure ?? []) out(`    ${line}`);
				}
				out(
					`commit ${report.commit}: ${report.verified ? "verified" : `not verified; ${report.reasons.join("; ") || "a step failed"}`}`,
				);
			}
			return code;
		}
		if (verb === "doctor") {
			const [rc, lines] = await doctor(taskCfg(values.task), shimOf(shimFlag));
			out(values.json ? JSON.stringify(lines) : lines.join("\n"));
			return rc;
		}
	} catch (error) {
		if (error instanceof RemoteUnreachable || error instanceof AwsError) {
			err(`remote_suite: ${error.message}`);
			return 3;
		}
		throw error;
	}
	err(REMOTE_HELP[""] ?? "");
	return 2;
}

if (isMainModule(import.meta.url))
	try {
		const argv = process.argv.slice(2);
		// Set when this runs under node --test; passed on, it makes the steps' own node --test report ok without running.
		delete process.env.NODE_TEST_CONTEXT;
		const treeAt = argv.indexOf("--tree");
		startRunLog("remote_suite", argv, resolve(treeAt >= 0 ? (argv[treeAt + 1] ?? ".") : process.cwd()));
		const flagged = argv.indexOf("--") < 0 ? argv : argv.slice(0, argv.indexOf("--"));
		// With --json, stdout holds the result and nothing else: whatever any layer prints goes to stderr.
		if (flagged.includes("--json")) {
			writeOut = process.stdout.write.bind(process.stdout);
			process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
		}
		let interrupted = false;
		const interrupt = () => {
			interrupted = true;
			stopAllProcesses();
		};
		process.once("SIGINT", interrupt);
		process.once("SIGTERM", interrupt);
		const code = await remoteSuiteMain(argv);
		process.exitCode = interrupted ? 130 : code;
		const file = runLogFile();
		if (file && !shownHelp) process.stderr.write(`remote_suite: log: ${file}\n`);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`);
		process.exitCode = 1;
	}

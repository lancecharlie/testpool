import { spawn } from "node:child_process";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainModule } from "../core/main_module.ts";
import { pythonError } from "../core/python_text.ts";
import { CHECKOUT_ROOT } from "../core/root.ts";
import { startRunLog } from "../core/run_log.ts";
import {
	errorCode,
	HELD_ENV,
	pythonIntOf,
	SlotConfigExit,
	slotConfig,
	slotStatus,
	withSlot,
} from "../testpool/slot.ts";

// tools/suite_slot.py main(): `run [--slot-name NAME] -- <cmd…>` takes a slot and runs <cmd> under nice at
// `landing.nice`, exiting with its exit code; `status` prints holders and waiters. The checkout is the one whose
// config is read (Python: the tree suite_slot.py sits in); by default the checkout holding this file.
const SLOT_REPO = CHECKOUT_ROOT;

const SLOT_HELP = `usage: suite_slot run [--slot-name NAME] -- COMMAND [ARGS ...]   run COMMAND once a slot is free
       suite_slot status                                         who holds a slot and who is waiting
       suite_slot --help

A machine-wide limit on how many test suites run at once (landing.suite_slots). COMMAND runs at lower priority
(landing.nice) with its output passed straight through, and is stopped with its whole process group if suite_slot is.
--slot-name labels this holder in status.

exit codes: run passes COMMAND's exit code through (a signal as 256 - N); 2 usage error

environment: SUITE_SLOTS_DIR, default ~/.local/share/testpool/suite_slots. Set it to another project's directory to share
that project's limit. COMMAND's output is not kept in the run log, only its exit code.
`;

export interface SuiteSlotOptions {
	repo?: string;
	env?: NodeJS.ProcessEnv;
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
}

function groupEmpty(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		// macOS: EPERM when only zombies are left
		if (errorCode(error) === "ESRCH" || errorCode(error) === "EPERM") return true;
		throw error;
	}
	return false;
}

// _reap(): SIGTERM to the child's whole process group (it leads its own session), wait for the group to empty, then
// SIGKILL after the grace period, so a `sh -c` grandchild cannot outlive the slot.
async function reap(pid: number, exited: () => boolean, stderr: (text: string) => void, graceS = 5): Promise<void> {
	try {
		process.kill(-pid, "SIGTERM");
	} catch (error) {
		if (errorCode(error) === "ESRCH" || errorCode(error) === "EPERM") return;
		throw error;
	}
	const end = performance.now() + graceS * 1000;
	while (performance.now() < end) {
		if (exited() && groupEmpty(pid)) return;
		await sleep(50);
	}
	if (!exited() || !groupEmpty(pid)) {
		stderr(`suite_slot: process group ignored SIGTERM for ${graceS} s; sending SIGKILL\n`);
		try {
			process.kill(-pid, "SIGKILL");
		} catch (error) {
			if (errorCode(error) !== "ESRCH") throw error;
		}
	}
}

function nicePrefix(repo: string, stderr: (text: string) => void): string[] {
	try {
		return ["nice", "-n", String(pythonIntOf(slotConfig(repo, "landing.nice")))];
	} catch (error) {
		const caught = error instanceof SlotConfigExit || (error instanceof Error && error.name === "ValueError");
		if (!caught) throw error;
		stderr(`suite_slot: landing.nice unreadable (${error.message}); running without nice\n`);
		return [];
	}
}

const SIGTERM_STATUS = 128 + constants.signals.SIGTERM;

// run(): SIGTERM while waiting or running unwinds through the slot's release, so no waiter file or child outlives
// the runner; the exit status is the child's (a child killed by signal N exits 256 - N, as Python's sys.exit(-N)).
async function runInSlot(
	command: string[],
	slotName: string | undefined,
	repo: string,
	env: NodeJS.ProcessEnv,
	stdout: (text: string) => void,
	stderr: (text: string) => void,
): Promise<number> {
	const terminated = new AbortController();
	const onTerm = () => terminated.abort();
	process.on("SIGTERM", onTerm);
	const [program = ""] = command;
	try {
		return await withSlot(
			{
				repo,
				env,
				name: slotName || program.slice(program.lastIndexOf("/") + 1),
				say: (line) => stdout(`${line}\n`),
				signal: terminated.signal,
			},
			async () => {
				const argv = [...nicePrefix(repo, stderr), ...command];
				const child = spawn(argv[0] ?? "", argv.slice(1), {
					env: { ...env, [HELD_ENV]: "1" },
					detached: true,
					stdio: "inherit",
				});
				let status: number | null = null;
				const exited = new Promise<number>((done, fail) => {
					child.once("error", (error) =>
						fail(
							errorCode(error) === "ENOENT"
								? pythonError("FileNotFoundError", `[Errno 2] No such file or directory: '${argv[0]}'`)
								: error,
						),
					);
					child.once("exit", (code, signal) => {
						status = code ?? 256 - (signal ? constants.signals[signal] : 0);
						done(status);
					});
				});
				const aborted = new Promise<number>((done) =>
					terminated.signal.addEventListener("abort", () => done(SIGTERM_STATUS), { once: true }),
				);
				try {
					return await Promise.race([exited, aborted]);
				} finally {
					if (child.pid !== undefined) await reap(child.pid, () => status !== null, stderr);
				}
			},
		);
	} catch (error) {
		if (terminated.signal.aborted && error instanceof Error && error.name === "AbortError") return SIGTERM_STATUS;
		throw error;
	} finally {
		process.off("SIGTERM", onTerm);
	}
}

export async function suiteSlotMain(argv: readonly string[], options: SuiteSlotOptions = {}): Promise<number> {
	const repo = options.repo ?? SLOT_REPO;
	const env = options.env ?? process.env;
	const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
	const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
	const usage = (message: string) => {
		stderr(`suite_slot: error: ${message}\n`);
		return 2;
	};
	const dashes = argv.indexOf("--");
	if ((dashes < 0 ? argv : argv.slice(0, dashes)).includes("--self-test")) {
		stderr("suite_slot: --self-test is Python's own suite; the port is tested by `npm run test:suite`\n");
		return 2;
	}
	const isHelp = (word: string | undefined) => word === "--help" || word === "-h";
	if (argv[0] === "help" || isHelp(argv[0]) || (argv[0] === "status" && isHelp(argv[1]))) {
		stdout(SLOT_HELP);
		return 0;
	}
	const [command, ...rest] = argv;
	try {
		if (command === undefined) return usage("the following arguments are required: cmd");
		if (command === "status") {
			if (rest.length) return usage(`unrecognized arguments: ${rest.join(" ")}`);
			stdout(`${slotStatus(repo, env)}\n`);
			return 0;
		}
		if (command !== "run") return usage(`argument cmd: invalid choice: '${command}' (choose from 'run', 'status')`);
		let slotName: string | undefined;
		let i = 0;
		while (rest[i]?.startsWith("--slot-name")) {
			const item = rest[i] ?? "";
			if (item === "--slot-name") {
				const value = rest[i + 1];
				if (value === undefined) return usage("argument --slot-name: expected one argument");
				slotName = value;
				i += 2;
			} else if (item.startsWith("--slot-name=")) {
				slotName = item.slice("--slot-name=".length);
				i++;
			} else break;
		}
		let remainder = rest.slice(i);
		// Only before the command: from there on every word is the command's.
		if (isHelp(remainder[0])) {
			stdout(SLOT_HELP);
			return 0;
		}
		if (remainder[0] === "--") remainder = remainder.slice(1);
		if (!remainder.length) return usage("run needs a command after --");
		return await runInSlot(remainder, slotName, repo, env, stdout, stderr);
	} catch (error) {
		// _cfg: SystemExit(str(e)) prints the message and exits 1.
		if (!(error instanceof SlotConfigExit)) throw error;
		stderr(`${error.message}\n`);
		return 1;
	}
}

if (isMainModule(import.meta.url)) startRunLog("suite_slot", process.argv.slice(2), process.cwd());
if (isMainModule(import.meta.url))
	try {
		startRunLog("suite_slot", process.argv.slice(2), process.cwd());
		process.exitCode = (await suiteSlotMain(process.argv.slice(2))) & 0xff;
	} catch (error) {
		const name = error instanceof Error ? error.name : "Exception";
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`Traceback (most recent call last):\n${name}: ${message}\n`);
		process.exitCode = 1;
	}

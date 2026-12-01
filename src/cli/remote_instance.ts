import { isMainModule } from "../core/main_module.ts";
import { CHECKOUT_ROOT } from "../core/root.ts";
import { startRunLog } from "../core/run_log.ts";
import { expire } from "../remote/instance.ts";
import { loadRemoteCfg } from "../remote/suite.ts";

// tools/remote_instance.py _main(): the detached `_expire --id I --deadline D [--task T]` watcher that schedule_expiry
// starts. --self-test is Python's own; the port is tested by node:test.
export function remoteInstanceMain(argv: readonly string[]): number {
	if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
		process.stdout.write(
			"usage: remote_instance _expire --id I --deadline D [--task T]\n\nInternal: the detached watcher that destroys a rented machine at its deadline. remote_suite up starts it;\nyou do not run it by hand. To manage machines use remote_suite --help.\n",
		);
		return 0;
	}
	if ((argv[0] === "_expire" && argv.length === 5) || argv.length === 7) {
		const flags = new Map<string, string>();
		for (let i = 1; i + 1 < argv.length; i += 2) flags.set(argv[i] ?? "", argv[i + 1] ?? "");
		const id = flags.get("--id");
		const deadline = Number(flags.get("--deadline"));
		if (argv[0] === "_expire" && id && Number.isFinite(deadline)) {
			expire(loadRemoteCfg(), id, deadline, undefined, undefined, flags.get("--task") ?? null);
			return 0;
		}
	}
	process.stderr.write("usage: remote_instance.ts _expire --id I --deadline D [--task T]\n");
	return 2;
}

if (isMainModule(import.meta.url)) {
	// The expiry watcher runs detached with no terminal; this log is the only record of what it did to a machine.
	startRunLog("remote_instance", process.argv.slice(2), CHECKOUT_ROOT);
	process.exitCode = remoteInstanceMain(process.argv.slice(2));
}

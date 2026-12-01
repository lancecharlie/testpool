// The port's suite_slot with the checkout given: argv <repo> <args…> (suite_slot_scenarios.mjs runs it as the prefix).
import { suiteSlotMain } from "../../src/cli/suite_slot.ts";

const [repo = "", ...args] = process.argv.slice(2);
try {
	process.exitCode = (await suiteSlotMain(args, { repo })) & 0xff;
} catch (error) {
	const name = error instanceof Error ? error.name : "Exception";
	process.stderr.write(
		`Traceback (most recent call last):\n${name}: ${error instanceof Error ? error.message : String(error)}\n`,
	);
	process.exitCode = 1;
}

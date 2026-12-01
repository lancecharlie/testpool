#!/usr/bin/env node
// `testpool COMMAND ...`: the one command for the tools in this directory. Each tool runs here as the main script, so its
// signals, exit code and run log are the same as when it is started directly.
import { fileURLToPath } from "node:url";
import { installedVersion, PinError, runVersion } from "../core/pin.ts";
import { VERSION } from "../core/version.ts";

const TOOLS: Record<string, string> = {
	suite: "suite.ts",
	slot: "suite_slot.ts",
	remote: "remote_suite.ts",
	cache: "cache.ts",
	logs: "logs.ts",
	mcp: "../mcp/server.ts",
};

const HELP = `usage: testpool COMMAND [options]

Run a repository's tests in parallel with node:test, pytest, Jest, Vitest, go test or cargo test. node:test files can
also skip what has not changed and run on rented AWS machines.

commands:
  suite    run or list a repository's tests           start with: testpool suite --root PATH
  slot     limit how many suites run at once on this machine
  remote   rent AWS machines and run tests on them    up, run and suite cost money and need --yes
  cache    see, clean or clear each project's cache
  logs     see what past runs did
  mcp      serve all of this to an agent over MCP (stdio)

options:
  --version            print this version
  --use VERSION        run an exact released version instead, for example testpool --use 1.2.3 suite --root PATH
                       It must come first. A release is unpacked once into ~/.local/share/testpool/versions, or
                       $TESTPOOL_VERSIONS_DIR; its config lives there, while caches, logs and slots stay shared.

Run testpool COMMAND --help for a command's options, exit codes and examples.
`;

const [command, ...rest] = process.argv.slice(2);
const usedVersion = command?.startsWith("--use=")
	? command.slice("--use=".length)
	: command === "--use"
		? rest[0]
		: null;
if (command === "--version" || command === "-v" || command === "version") {
	process.stdout.write(`testpool ${VERSION}\n`);
} else if (command === "--use" || command?.startsWith("--use=")) {
	try {
		if (!usedVersion) throw new PinError("--use needs a version");
		const directory = installedVersion(usedVersion);
		process.exitCode = await runVersion(directory, command === "--use" ? rest.slice(1) : rest);
	} catch (error) {
		if (!(error instanceof PinError)) throw error;
		process.stderr.write(`testpool: ${error.message}\n`);
		process.exitCode = 2;
	}
} else if (command === undefined || command === "help" || command === "--help" || command === "-h") {
	if (command === "help" && rest[0] && TOOLS[rest[0]]) {
		await start(rest[0], ["--help"]);
	} else {
		process[command === undefined ? "stderr" : "stdout"].write(HELP);
		if (command === undefined) process.exitCode = 2;
	}
} else if (TOOLS[command]) {
	await start(command, rest);
} else {
	process.stderr.write(`testpool: no command ${command}\n\n${HELP}`);
	process.exitCode = 2;
}

async function start(name: string, args: string[]): Promise<void> {
	const url = new URL(TOOLS[name] ?? "", import.meta.url);
	process.argv = [process.argv[0] ?? "node", fileURLToPath(url), ...args];
	await import(url.href);
}

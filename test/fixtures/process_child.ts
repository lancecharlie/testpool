import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mode = process.argv[2];
if (mode === "echo") {
	console.log(process.argv[3]);
	console.error("diagnostic");
} else if (mode === "fail") {
	console.error("failure");
	process.exitCode = 7;
} else if (mode === "environment") {
	writeFileSync("environment.txt", process.env.MIGRATION_PROCESS_FIXTURE ?? "missing");
} else if (mode === "template") {
	const template = process.env.GIT_TEMPLATE_DIR;
	if (!template || !existsSync(`${template}/hooks`)) throw new Error("suite Git template missing");
	writeFileSync("template.txt", template);
} else if (mode === "flaky") {
	const attempts = existsSync("attempts.txt") ? Number(readFileSync("attempts.txt", "utf8")) : 0;
	writeFileSync("attempts.txt", String(attempts + 1));
	console.log("Ran 1 test");
	if (attempts === 0) {
		console.error("FAIL: flaky fixture");
		process.exitCode = 1;
	}
} else if (mode === "tree") {
	process.on("SIGTERM", () => {});
	spawn(process.execPath, [fileURLToPath(import.meta.url), "descendant"], { stdio: "inherit" });
	setInterval(() => {}, 1_000);
} else if (mode === "descendant") {
	process.on("SIGTERM", () => {});
	console.log(`descendant:${process.pid}`);
	setInterval(() => {}, 1_000);
} else if (mode === "owner") {
	// runs a "tree" through runProcess and relays its output; the test SIGKILLs this process while the tree runs
	const { runProcess } = await import("../../src/core/process.ts");
	await runProcess([process.execPath, fileURLToPath(import.meta.url), "tree"], {
		killGraceMs: 100,
		onStdout: (text) => process.stdout.write(text),
	});
} else if (mode === "hold") {
	setInterval(() => {}, 1_000);
} else {
	throw new Error(`unknown process fixture mode: ${mode}`);
}

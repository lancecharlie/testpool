// One MCP tool call from a fresh server, for tests that drive testpool as a separate process with their own
// environment: argv <tool> <json arguments> [server]. Prints the reply's JSON on stdout and its stderr lines (or the
// refusal) on stderr, and exits with the reply's exit_code: 2 for a refusal or arguments the schema rejects.
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [name = "", json = "{}", server = fileURLToPath(new URL("../../src/mcp/server.ts", import.meta.url))] =
	process.argv.slice(2);
const client = new Client({ name: "call_tool", version: "0" });
await client.connect(
	new StdioClientTransport({
		command: process.execPath,
		args: [server],
		env: process.env as Record<string, string>,
		stderr: "inherit",
	}),
);
try {
	const result = (await client.callTool({ name, arguments: JSON.parse(json) }, undefined, {
		timeout: 600_000,
	})) as { isError?: boolean; content: { text: string }[] };
	const text = result.content[0]?.text ?? "";
	let body: Record<string, unknown>;
	try {
		body = JSON.parse(text);
	} catch {
		// the SDK's own refusal of arguments the schema rejects is plain text
		process.stderr.write(`${text}\n`);
		process.exitCode = 2;
		process.exit();
	}
	process.stdout.write(`${JSON.stringify(body)}\n`);
	const lines = Array.isArray(body.stderr) ? body.stderr : body.refused ? [body.refused] : [];
	if (lines.length) process.stderr.write(`${lines.join("\n")}\n`);
	process.exitCode = typeof body.exit_code === "number" ? body.exit_code : result.isError ? 2 : 0;
} finally {
	await client.close();
}

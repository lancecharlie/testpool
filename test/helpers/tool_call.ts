// Call one MCP tool in a separate server process with its own environment, synchronously, as the tests that once ran
// the command line do. `body` is the reply (ok, exit_code, result or output, stderr, log_file); `status` its exit_code.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CALL = fileURLToPath(new URL("../fixtures/call_tool.ts", import.meta.url));

// biome-ignore lint/suspicious/noExplicitAny: tests read loosely shaped JSON replies
export type Body = Record<string, any>;
export interface ToolRun {
	status: number | null;
	stdout: string;
	stderr: string;
	body: Body | null;
}

export function toolCall(
	name: string,
	args: Record<string, unknown>,
	options: { env?: NodeJS.ProcessEnv; cwd?: string; server?: string; timeout?: number } = {},
): ToolRun {
	const p = spawnSync(
		process.execPath,
		[CALL, name, JSON.stringify(args), ...(options.server ? [options.server] : [])],
		{
			encoding: "utf8",
			env: options.env ?? process.env,
			...(options.cwd ? { cwd: options.cwd } : {}),
			...(options.timeout ? { timeout: options.timeout } : {}),
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	return { status: p.status, stdout: p.stdout, stderr: p.stderr, body: p.stdout.trim() ? JSON.parse(p.stdout) : null };
}

const RUN = fileURLToPath(new URL("../fixtures/run_tool.ts", import.meta.url));

/**
 * Call one tool function (src/tools) in a separate process, below the server: `result` is its whole value, as the
 * reply's `result` would carry it before the server trims it; `stderr` everything it printed.
 */
export function toolRun(
	name: string,
	args: Record<string, unknown>,
	options: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number } = {},
	// biome-ignore lint/suspicious/noExplicitAny: each test reads the value as the tool it called shapes it
): { status: number | null; stdout: string; stderr: string; result: any } {
	const p = spawnSync(process.execPath, [RUN, name, JSON.stringify(args)], {
		encoding: "utf8",
		env: options.env ?? process.env,
		...(options.cwd ? { cwd: options.cwd } : {}),
		...(options.timeout ? { timeout: options.timeout } : {}),
		maxBuffer: 64 * 1024 * 1024,
	});
	return {
		status: p.status,
		stdout: p.stdout,
		stderr: p.stderr,
		result: p.stdout.trim() ? (JSON.parse(p.stdout) ?? {}) : {},
	};
}

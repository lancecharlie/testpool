// What a tool returns to the MCP server: an exit code (the reply's exit_code, documented per tool), and the JSON value it
// reports. Messages for a person (why it refused, what went wrong) are printed, and reach the reply through the call's
// captured lines.
export interface Outcome {
	code: number;
	value?: unknown;
}

export const done = (value: unknown, code = 0): Outcome => ({ code, value });

/** A refusal or failure with nothing to report but the message, printed to stderr. */
export function failed(code: number, message: string): Outcome {
	process.stderr.write(`${message}\n`);
	return { code };
}

import { stripVTControlCharacters } from "node:util";
import { getConfig } from "../config/loader.ts";
import { type ProcessOptions, type ProcessResult, runProcess } from "../core/process.ts";
import { PYTHON_LINE_BREAK } from "../core/python_text.ts";

export const FAIL_TAIL = 20;
export const FAIL_ARMS_MAX = 30;
const RAN = /^(?:Ran (\d+) tests?|(\d+) passed|(?:#|ℹ) tests (\d+))/m;

export function counted(output: string): boolean {
	const match = RAN.exec(output);
	return match !== null && Number(match[1] ?? match[2] ?? match[3]) >= 1;
}

// Top-level results of node's spec and TAP reporters; nested ones are indented.
const NODE_TOP = /^(?:[✔✖﹣] (.+) \([\d.]+m?s\)|(?:not )?ok \d+ - (.+?))(?: # (?:SKIP|TODO)\b.*)?$/gm;

// node --test reports a file that defines no test as one passing test named after the file ("tests 1"), so the count
// alone would believe it. Such a file counts as having run nothing; a test literally named after its own file is
// misread the same way and fails loudly.
export function countedNode(file: string): (output: string) => boolean {
	const isFile = (name: string) => name === file || name.endsWith(`/${file}`);
	return (output) => {
		if (!counted(output)) return false;
		const names = [...output.matchAll(NODE_TOP)].map((m) => (m[1] ?? m[2] ?? "").trim());
		return !(names.length > 0 && names.every(isFile));
	};
}

export function failureDetail(lines: readonly string[]): string {
	const arms = lines.flatMap((line) => {
		if (/^(?:FAIL|ERROR): /.test(line)) return [line];
		const tap = /^not ok \d+ - (.+)$/.exec(line);
		if (tap?.[1]) return [`FAIL: ${tap[1]}`];
		if (line.startsWith("✖ ") && !/^✖ failing tests?:$/.test(line)) {
			return [`FAIL: ${line.slice(2).replace(/\s+\([\d.]+ms\)$/, "")}`];
		}
		return [];
	});
	const extra = arms.length > FAIL_ARMS_MAX ? [`... ${arms.length - FAIL_ARMS_MAX} more FAIL/ERROR lines`] : [];
	return [...arms.slice(0, FAIL_ARMS_MAX), ...extra, "--- last lines ---", ...lines.slice(-FAIL_TAIL)]
		.map((line) => `\n    ${Array.from(line).slice(0, 200).join("")}`)
		.join("");
}

export function armsOf(line: string): string[] {
	return [
		...new Set(Array.from(line.matchAll(/^ {4}(?:FAIL|ERROR): (.+)$/gm), (match) => (match[1] ?? "").trim())),
	].slice(0, FAIL_ARMS_MAX);
}

export interface StepOptions extends Pick<ProcessOptions, "env" | "signal" | "killGraceMs"> {
	timeoutSeconds?: number;
	okCodes?: readonly number[];
	needCount?: boolean;
	counted?: (output: string) => boolean;
	// `env` is the whole environment (a hermetic suite step), not additions to this process's
	replaceEnv?: boolean;
}
export interface StepResult {
	ok: boolean;
	line: string;
	elapsedSeconds: number;
	process: ProcessResult;
}

export async function timedStep(
	cwd: string,
	label: string,
	argv: readonly string[],
	options: StepOptions = {},
): Promise<StepResult> {
	const timeout = options.timeoutSeconds ?? getConfig("landing.suite_timeout");
	if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0) {
		throw new TypeError("landing.suite_timeout must be a finite nonnegative number of seconds");
	}
	const result = await runProcess(argv, {
		cwd,
		// A suite step is an independent test invocation. Inheriting node:test's private context
		// makes a child `node --test` silently skip every file with exit status zero.
		env: { ...(options.replaceEnv ? {} : process.env), ...options.env, NODE_TEST_CONTEXT: undefined },
		signal: options.signal,
		killGraceMs: options.killGraceMs,
		timeoutMs: timeout * 1_000,
	});
	if (result.timedOut)
		return {
			ok: false,
			line: `${label}: timed out after ${timeout}s`,
			elapsedSeconds: result.elapsedSeconds,
			process: result,
		};
	if (result.aborted)
		return { ok: false, line: `${label}: aborted`, elapsedSeconds: result.elapsedSeconds, process: result };
	// FORCE_COLOR puts escape codes before the lines parsed below; the reports are read, not displayed.
	const output = stripVTControlCharacters(result.stdout + result.stderr).trim();
	const lines = output ? output.split(PYTHON_LINE_BREAK) : [];
	const tail = Array.from(lines.at(-1) ?? "")
		.slice(0, 120)
		.join("");
	const ok = result.exitCode !== null && (options.okCodes ?? [0]).includes(result.exitCode);
	if (ok && options.needCount && !(options.counted ?? counted)(output)) {
		return {
			ok: false,
			line: `${label}: FAILED, reported no test count, or a failure despite exit 0; it may have run nothing  ${tail}`,
			elapsedSeconds: result.elapsedSeconds,
			process: result,
		};
	}
	return {
		ok,
		line: `${label}: ${ok ? "ok" : `FAILED rc ${result.exitCode ?? result.signal}`}  ${tail}${ok ? "" : failureDetail(lines)}`,
		elapsedSeconds: result.elapsedSeconds,
		process: result,
	};
}

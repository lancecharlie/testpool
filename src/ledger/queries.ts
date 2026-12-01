import { codePointOrder, decodeUtf8, PYTHON_LINE_BREAK, parseJsonText } from "../core/python_text.ts";
import { readFile } from "../core/recorded_fs.ts";
import { median } from "../core/statistics.ts";

export type LedgerRow = Record<string, unknown>;
export const CLASS_MIN_READINGS = 3;
export const CLASS_WINDOW = 5;

export async function checkRows(check: string, path: string): Promise<LedgerRow[]> {
	let bytes: Uint8Array;
	try {
		bytes = await readFile(path);
	} catch {
		// Python check_rows: except OSError -> no rows.
		return [];
	}
	// Like Path.read_text(encoding="utf-8"): undecodable bytes are an error, not replacement characters.
	const text = decodeUtf8(bytes, true);
	const rows: LedgerRow[] = [];
	// Most of the ledger is other checks' rows and parsing is most of the cost (60 MB, a third suite_step). A row whose
	// check_id equals `check` holds `check` literally unless its JSON escaped a character of it, and an escape in JSON
	// text always starts with a backslash; so a line holding neither cannot match and is skipped unparsed.
	const literal = plainJsonString(check);
	for (const line of text.split(PYTHON_LINE_BREAK)) {
		if (literal && !line.includes(check) && !line.includes("\\")) continue;
		let value: unknown;
		try {
			value = parseJsonText(line);
		} catch {
			// Python: except ValueError -> skip the line (NaN/Infinity included here, see tests).
			continue;
		}
		if (
			value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			Reflect.get(value, "check_id") === check
		) {
			rows.push(value as LedgerRow);
		}
	}
	return rows;
}

// True when JSON writes `text` verbatim between its quotes (no quote, backslash or control character), so its rows
// can be found by substring. Non-ASCII stays eligible: an \\u escape of it still trips the backslash test above.
function plainJsonString(text: string): boolean {
	return text.length > 0 && !/["\\\u0000-\u001f]/.test(text);
}

// One pass over one check's rows answers every per-note question a caller has: the last row of each (note, blob) and
// the elapsed readings of each note, oldest first (raw; each reader validates what it uses, as it did row by row).
export type LedgerIndex = { last: Map<string, LedgerRow>; elapsed: Map<string, unknown[]> };
export const rowKey = (note: string, blob: string): string => `${note}\0${blob}`;

export function ledgerIndexOf(rows: readonly LedgerRow[]): LedgerIndex {
	const last = new Map<string, LedgerRow>();
	const elapsed = new Map<string, unknown[]>();
	for (const row of rows) {
		if (typeof row.note !== "string") continue;
		if (typeof row.blob === "string") last.set(rowKey(row.note, row.blob), row);
		if (row.elapsed === undefined || row.elapsed === null) continue;
		const seen = elapsed.get(row.note);
		if (seen) seen.push(row.elapsed);
		else elapsed.set(row.note, [row.elapsed]);
	}
	return { last, elapsed };
}

export async function lastRowIndex(check: string, path: string): Promise<LedgerIndex> {
	return ledgerIndexOf(await checkRows(check, path));
}

export async function lastRow(check: string, note: string, blob: string, path: string): Promise<LedgerRow | null> {
	return (await lastRowIndex(check, path)).last.get(rowKey(note, blob)) ?? null;
}

const finite = (value: unknown): number => {
	if (typeof value !== "number" || !Number.isFinite(value))
		throw new TypeError("ledger elapsed must be a finite number");
	return value;
};

export function lastElapsedIn(index: LedgerIndex, note: string): number | null {
	const values = index.elapsed.get(note);
	return values?.length ? finite(values[values.length - 1]) : null;
}

export function medianElapsedIn(
	index: LedgerIndex,
	note: string,
	minimum = CLASS_MIN_READINGS,
	window = CLASS_WINDOW,
): number | null {
	if (!Number.isInteger(minimum) || minimum < 1 || !Number.isInteger(window) || window < 1)
		throw new RangeError("ledger reading windows must be positive integers");
	const recent = (index.elapsed.get(note) ?? []).map(finite).slice(-window);
	return recent.length >= minimum ? median(recent) : null;
}

export async function lastElapsed(check: string, note: string, path: string): Promise<number | null> {
	return lastElapsedIn(await lastRowIndex(check, path), note);
}

export async function medianElapsed(
	check: string,
	note: string,
	path: string,
	minimum = CLASS_MIN_READINGS,
	window = CLASS_WINDOW,
): Promise<number | null> {
	return medianElapsedIn(await lastRowIndex(check, path), note, minimum, window);
}

// Python round(x, ndigits): the exact binary value of x scaled by 10**ndigits, rounded half to even, then converted
// back with correct rounding (CPython rounds through the exact decimal expansion). A tie is a tie of the exact value:
// 2.55 is 2.54999… as a double, so round(2.55, 1) is 2.5. Non-finite values come back unchanged.
export function pythonRound(value: number, digits: number): number {
	if (!Number.isFinite(value) || !Number.isInteger(digits)) return value;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	const bits = view.getBigUint64(0);
	const negative = bits >> 63n === 1n;
	const exponent = Number((bits >> 52n) & 0x7ffn);
	const fraction = bits & ((1n << 52n) - 1n);
	// value = ±mantissa × 2^shift exactly.
	const mantissa = exponent === 0 ? fraction : fraction | (1n << 52n);
	const shift = (exponent === 0 ? 1 : exponent) - 1075;
	// ndigits < 0 rounds to a multiple of 10**-ndigits.
	let numerator = digits >= 0 ? mantissa * 10n ** BigInt(digits) : mantissa;
	let denominator = digits >= 0 ? 1n : 10n ** BigInt(-digits);
	if (shift >= 0) numerator <<= BigInt(shift);
	else denominator <<= BigInt(-shift);
	let quotient = numerator / denominator;
	const twice = 2n * (numerator % denominator);
	if (twice > denominator || (twice === denominator && quotient % 2n === 1n)) quotient += 1n;
	const result = Number(`${negative ? "-" : ""}${quotient}e${-digits}`);
	return result === 0 && negative ? -0 : result;
}

// ledger.py fold_class_rows(): class-level suite_step rows (note `file::Class`) folded into one row per
// (file, run_ts): elapsed summed, findings if any class had findings, the latest ts. Rows without run_ts stay one
// group each; skipped rows are dropped; every other row passes through unchanged, in order.
export function foldClassRows(rows: readonly LedgerRow[]): LedgerRow[] {
	const out: LedgerRow[] = [];
	const at = new Map<string, number>();
	const number = (value: unknown): number => (typeof value === "number" ? value : value ? Number(value) : 0);
	for (const row of rows) {
		if (row.result === "skipped") continue;
		const note = typeof row.note === "string" ? row.note : "";
		if (row.check_id !== "suite_step" || !note.includes("::")) {
			out.push(row);
			continue;
		}
		const file = note.slice(0, note.indexOf("::"));
		const key = row.run_ts ? JSON.stringify([file, row.run_ts]) : null;
		const index = key === null ? undefined : at.get(key);
		if (index !== undefined) {
			const group = out[index] as LedgerRow;
			group.elapsed = pythonRound(number(group.elapsed) + number(row.elapsed), 1);
			group.result = group.result === "findings" || row.result === "findings" ? "findings" : group.result;
			const ts = [typeof group.ts === "string" ? group.ts : "", typeof row.ts === "string" ? row.ts : ""];
			group.ts = codePointMax(ts[0] ?? "", ts[1] ?? "");
			continue;
		}
		out.push({ ...row, note: file });
		if (key !== null) at.set(key, out.length - 1);
	}
	return out;
}

function codePointMax(a: string, b: string): string {
	return codePointOrder(a, b) >= 0 ? a : b;
}

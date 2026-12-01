// Line boundaries recognized by Python's str.splitlines(), which the original readers use.
export const PYTHON_LINE_BREAK = /\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/;

// Python float repr(): shortest round-trip digits like JavaScript, but integral values keep ".0"
// and exponents use at least two digits with an explicit sign ("1e-07", "1e+16").
export function pythonFloatRepr(value: number): string {
	if (Number.isNaN(value)) return "NaN";
	if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
	const negative = value < 0 || Object.is(value, -0);
	const magnitude = Math.abs(value);
	if (magnitude !== 0 && (magnitude >= 1e16 || magnitude < 1e-4)) {
		const [digits = "", exponent = "0"] = magnitude.toExponential().split("e");
		const power = Number(exponent);
		const text = `${digits}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
		return negative ? `-${text}` : text;
	}
	const text = String(magnitude);
	return `${negative ? "-" : ""}${text.includes(".") ? text : `${text}.0`}`;
}

export type JsonLineValue = string | number | boolean | null | readonly string[];

// json.dumps(row, ensure_ascii=False) with default separators. Keys listed in floatKeys hold Python
// floats; every other number is an int. JSON.stringify string escaping matches Python's for valid
// Unicode; lone surrogates are escaped here where Python would fail when writing UTF-8.
export function pythonJsonLine(
	row: Readonly<Record<string, JsonLineValue | undefined>>,
	floatKeys: ReadonlySet<string>,
): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(row)) {
		if (value === undefined) continue;
		let text: string;
		if (typeof value === "number") {
			if (floatKeys.has(key)) text = pythonFloatRepr(value);
			else if (Number.isSafeInteger(value)) text = String(value);
			else throw new TypeError(`${key} must be an integer`);
		} else if (Array.isArray(value)) text = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
		else text = JSON.stringify(value);
		parts.push(`${JSON.stringify(key)}: ${text}`);
	}
	return `{${parts.join(", ")}}`;
}

// json.dumps(value, ensure_ascii=False) for a value decoded by parseJsonText: Python's ", " and ": " separators and
// dict key order. Numbers follow the numeric model of the JSON grammar (one double per number): an integral number
// prints as an int, so a float written 5.0 prints 5 where Python prints 5.0, and -0 prints 0. Recursive: for config
// values, which are shallow.
export function pythonJsonDumps(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "number") return Number.isInteger(value) ? BigInt(value).toString() : pythonFloatRepr(value);
	if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(pythonJsonDumps).join(", ")}]`;
	if (typeof value === "object")
		return `{${pythonEntries(value)
			.map(([key, item]) => `${JSON.stringify(key)}: ${pythonJsonDumps(item)}`)
			.join(", ")}}`;
	throw new TypeError(`Object of type ${typeof value} is not JSON serializable`);
}

// Characters for which Python str.isspace() is true, as a regex character-class body (Python re \s and str.strip()).
export const PYTHON_SPACE =
	"\\t-\\r\\u001c-\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

// Python str ordering: by code point, not by UTF-16 unit as JavaScript's < does.
export function codePointOrder(a: string, b: string): number {
	const x = Array.from(a, (c) => c.codePointAt(0) ?? 0);
	const y = Array.from(b, (c) => c.codePointAt(0) ?? 0);
	for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
	return x.length - y.length;
}

// repr() of a JSON value as Python prints it after json.loads. Numbers: JSON.parse keeps neither the int/float
// distinction nor digits past 2^53. Safe integers print as ints (so 5.0 -> "5", Python "5.0"); -0 and values
// beyond 2^53 print as floats, which matches Python for exponent literals and json.dumps output (1e16 -> "1e+16",
// -0.0 -> "-0.0") but not for long integer literals (9007199254740993 -> "9007199254740992.0").
export function pythonRepr(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (typeof value === "boolean") return value ? "True" : "False";
	if (typeof value === "number")
		return Number.isSafeInteger(value) && !Object.is(value, -0) ? String(value) : pythonFloatRepr(value);
	if (typeof value === "string") {
		const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
		let out = "";
		for (const character of value) {
			const code = character.codePointAt(0) ?? 0;
			if (character === "\\" || character === quote) out += `\\${character}`;
			else if (character === "\t") out += "\\t";
			else if (character === "\n") out += "\\n";
			else if (character === "\r") out += "\\r";
			else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
			else out += character;
		}
		return quote + out + quote;
	}
	if (Array.isArray(value)) return `[${value.map(pythonRepr).join(", ")}]`;
	if (typeof value === "object")
		return `{${pythonEntries(value)
			.map(([key, item]) => `${pythonRepr(key)}: ${pythonRepr(item)}`)
			.join(", ")}}`;
	throw new TypeError(`no Python repr for ${typeof value}`);
}

// A string in single quotes with backslash and single quote escaped: the shape dispatch messages print, which is not
// repr() (repr picks double quotes for a string holding a single quote; see pythonRepr).
export function pythonSingleQuoted(text: string): string {
	return `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

// "['a', 'b']" for a list of strings in pythonSingleQuoted form.
export function pythonStrList(items: readonly string[]): string {
	return `[${items.map(pythonSingleQuoted).join(", ")}]`;
}

// "('a', 'b')" / "('a',)" for a tuple of strings in repr() form.
export function pythonStrTuple(items: readonly string[]): string {
	return `(${items.map(pythonRepr).join(", ")}${items.length === 1 ? "," : ""})`;
}

// str() of a JSON value: strings as themselves, everything else as repr().
export function pythonStrOf(value: unknown): string {
	return typeof value === "string" ? value : pythonRepr(value);
}

// Path.read_text(encoding="utf-8") on bytes: a leading BOM is kept as U+FEFF (TextDecoder strips it by default).
// fatal: errors="strict" (raise); otherwise errors="replace".
export function decodeUtf8(bytes: Uint8Array, fatal: boolean): string {
	return new TextDecoder("utf-8", { fatal, ignoreBOM: true }).decode(bytes);
}

/** str.strip(chars): drop every leading and trailing character that occurs in `chars`. */
export function stripChars(text: string, chars: string): string {
	let a = 0;
	let b = text.length;
	while (a < b && chars.includes(text[a] ?? "")) a++;
	while (b > a && chars.includes(text[b - 1] ?? "")) b--;
	return text.slice(a, b);
}

// str.strip() with no argument.
export function pythonStrip(text: string): string {
	return text.replace(PYTHON_STRIP, "");
}
const PYTHON_STRIP = new RegExp(`^[${PYTHON_SPACE}]+|[${PYTHON_SPACE}]+$`, "g");

// Python truthiness of a JSON value: null, false, 0, "", [] and {} are false.
export function pythonTruthy(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
	return Boolean(value);
}

const DECIMAL = /^\p{Nd}$/u;

// Value of one Unicode decimal digit (category Nd): every Nd run starts at a zero and is a multiple of ten long.
function digitValue(character: string): number {
	let code = character.codePointAt(0) ?? 0;
	const end = code;
	while (DECIMAL.test(String.fromCodePoint(code - 1))) code--;
	return (end - code) % 10;
}

// int(text) for a string of Unicode decimal digits (what Python's \d and int() both accept), exact as a bigint.
export function pythonDigits(text: string): bigint | null {
	if (!text || !Array.from(text).every((character) => DECIMAL.test(character))) return null;
	let value = 0n;
	for (const character of text) value = value * 10n + BigInt(digitValue(character));
	return value;
}

// The one JSON parser of the port, returning values that can stand in for what json.loads builds.
// JSON reader rule (docs/plans/typescript_migration.md): NaN, Infinity and -Infinity, which json.loads accepts, are
// invalid JSON here; callers apply their Python counterpart's handling of invalid JSON. Throws SyntaxError.
// Python dict rule (same plan): every object key, "__proto__" included, is an own data property, and the key order
// Python's dict would have (first occurrence, last value wins) is kept for pythonKeys/pythonEntries; JavaScript itself
// enumerates integer-like keys first. Duplicate keys, in object_pairs_hook order, are kept for jsonDuplicateKeys.
const KEY_ORDER = new WeakMap<object, string[]>();
const DUPLICATES = new WeakMap<object, string[]>();
const STRING_TOKEN = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const NUMBER_TOKEN = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const ESCAPES: Readonly<Record<string, string>> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};
// Decodes a token STRING_TOKEN already matched; validation lives in that pattern alone, not here.
function decodeJsonString(token: string): string {
	return token
		.slice(1, -1)
		.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, code: string) =>
			code.length === 5 ? String.fromCharCode(Number.parseInt(code.slice(1), 16)) : (ESCAPES[code] ?? code),
		);
}
const LITERALS: readonly [string, boolean | null][] = [
	["true", true],
	["false", false],
	["null", null],
];

// What a parsed document is built into. Objects arrive as entries in written order, duplicates included, when they
// close, so inner objects are built before their parent (the order Python's object_pairs_hook sees).
export type JsonBuilder<T> = {
	number(raw: string): T;
	string(value: string): T;
	literal(value: boolean | null): T;
	array(items: T[]): T;
	object(entries: [string, T][]): T;
};

// The one JSON grammar of the port: accepts exactly what JSON.parse accepts (so NaN/Infinity are invalid, see the
// JSON reader rule). Iterative so that nesting depth is bounded by memory, as in JSON.parse and json.loads, not by
// the call stack. Throws SyntaxError.
export function parseJsonWith<T>(text: string, build: JsonBuilder<T>): T {
	type Frame = { kind: "object"; entries: [string, T][]; key: string } | { kind: "array"; items: T[] };
	let i = 0;
	const stack: Frame[] = [];
	// Python json's JSONDecodeError text: the message, then line, column and char position counted in code points.
	const fail = (what: string, at = i): never => {
		const before = text.slice(0, at);
		const newline = before.lastIndexOf("\n");
		const position = Array.from(before).length;
		const column = newline < 0 ? position + 1 : position - Array.from(before.slice(0, newline)).length;
		const line = before.split("\n").length;
		throw new SyntaxError(`${what}: line ${line} column ${column} (char ${position})`);
	};
	const space = () => {
		while (i < text.length && " \t\n\r".includes(text[i] ?? "")) i++;
	};
	const token = (pattern: RegExp): string | null => {
		pattern.lastIndex = i;
		const match = pattern.exec(text);
		if (!match) return null;
		i = pattern.lastIndex;
		return match[0];
	};
	// A string STRING_TOKEN did not match: the first defect in scanning order, as py_scanstring reports it.
	const badString = (start: number): never => {
		let j = start + 1;
		for (;;) {
			if (j >= text.length) return fail("Unterminated string starting at", start);
			const c = text[j] ?? "";
			if (c === "\\") {
				if (j + 1 >= text.length) return fail("Unterminated string starting at", start);
				const code = text[j + 1] ?? "";
				if ('"\\/bfnrt'.includes(code)) j += 2;
				// CPython's C scanner wants a character after the four hex digits: "\\u00e9 at the very end is an
				// invalid escape there, not an unterminated string.
				else if (code === "u" && j + 6 < text.length && /^[0-9a-fA-F]{4}$/.test(text.slice(j + 2, j + 6))) j += 6;
				else if (code === "u") return fail("Invalid \\uXXXX escape", j + 1);
				else return fail("Invalid \\escape", j);
			} else if (c < " ") return fail("Invalid control character at", j);
			else if (c === '"') return fail("Unterminated string starting at", start);
			else j++;
		}
	};
	const string = (): string => {
		const start = i;
		return decodeJsonString(token(STRING_TOKEN) ?? badString(start));
	};
	const key = (): string => {
		const found = string();
		space();
		if (text[i] !== ":") fail("Expecting ':' delimiter");
		i++;
		return found;
	};
	// json.loads refuses a str that starts with U+FEFF before anything else.
	if (text.startsWith("\uFEFF")) fail("Unexpected UTF-8 BOM (decode using utf-8-sig)", 0);
	let value: T | undefined;
	for (;;) {
		if (value === undefined) {
			space();
			const character = text[i];
			if (character === "{") {
				i++;
				space();
				if (text[i] === "}") {
					i++;
					value = build.object([]);
				} else if (text[i] === '"') stack.push({ kind: "object", entries: [], key: key() });
				else fail("Expecting property name enclosed in double quotes");
				continue;
			}
			if (character === "[") {
				i++;
				space();
				if (text[i] === "]") {
					i++;
					value = build.array([]);
				} else stack.push({ kind: "array", items: [] });
				continue;
			}
			if (character === '"') value = build.string(string());
			else {
				const literal = LITERALS.find(([word]) => text.startsWith(word, i));
				if (literal) {
					i += literal[0].length;
					value = build.literal(literal[1]);
				} else value = build.number(token(NUMBER_TOKEN) ?? fail("Expecting value"));
			}
			continue;
		}
		const frame = stack.at(-1);
		if (frame === undefined) break;
		const item: T = value;
		value = undefined;
		space();
		const next = text[i];
		const comma = i;
		if (frame.kind === "array") {
			frame.items.push(item);
			if (next === "]") {
				i++;
				stack.pop();
				value = build.array(frame.items);
			} else if (next === ",") {
				i++;
				space();
				// json.loads and JSON.parse both reject a trailing comma ("[1,]").
				if (text[i] === "]") fail("Illegal trailing comma before end of array", comma);
			} else fail("Expecting ',' delimiter");
			continue;
		}
		frame.entries.push([frame.key, item]);
		if (next === "}") {
			i++;
			stack.pop();
			value = build.object(frame.entries);
		} else if (next === ",") {
			i++;
			space();
			if (text[i] === '"') frame.key = key();
			else if (text[i] === "}") fail("Illegal trailing comma before end of object", comma);
			else fail("Expecting property name enclosed in double quotes");
		} else fail("Expecting ',' delimiter");
	}
	space();
	if (i !== text.length) fail("Extra data");
	return value;
}

// repr() of the JSONDecodeError parseJsonText raised: JSONDecodeError('<Python message>').
export function jsonDecodeErrorRepr(error: SyntaxError): string {
	return `JSONDecodeError(${pythonRepr(error.message)})`;
}

export function parseJsonText(text: string): unknown {
	const duplicates: string[] = [];
	const result = parseJsonWith<unknown>(text, {
		number: (raw) => Number(raw),
		string: (value) => value,
		literal: (value) => value,
		array: (items) => items,
		object(entries) {
			const object: Record<string, unknown> = {};
			const order: string[] = [];
			for (const [key, item] of entries) {
				if (Object.hasOwn(object, key)) duplicates.push(key);
				else order.push(key);
				Object.defineProperty(object, key, { value: item, writable: true, enumerable: true, configurable: true });
			}
			KEY_ORDER.set(object, order);
			return object;
		},
	});
	if (result !== null && typeof result === "object") DUPLICATES.set(result, duplicates);
	return result;
}

// Keys of a parsed JSON object in the order Python's dict holds them (plain objects not from parseJsonText: Object.keys).
export function pythonKeys(object: object): string[] {
	return KEY_ORDER.get(object) ?? Object.keys(object);
}

export function pythonEntries<V>(object: Readonly<Record<string, V>>): [string, V][];
export function pythonEntries(object: object): [string, unknown][];
export function pythonEntries(object: object): [string, unknown][] {
	return pythonKeys(object).map((key) => [key, Reflect.get(object, key)]);
}

// A dict built by copying entries: own data properties for every key (including "__proto__"), Python order kept.
export function pythonDict<V>(entries: Iterable<readonly [string, V]>): Record<string, V> {
	const object: Record<string, V> = {};
	const order: string[] = [];
	for (const [key, item] of entries) {
		if (!Object.hasOwn(object, key)) order.push(key);
		Object.defineProperty(object, key, { value: item, writable: true, enumerable: true, configurable: true });
	}
	KEY_ORDER.set(object, order);
	return object;
}

// Keys that occur more than once within one JSON object, in the order a Python object_pairs_hook sees them (each
// object is reported when it closes, so inner objects come before their parent). JSON.parse would keep the last
// value silently. Throws SyntaxError on invalid JSON.
export function jsonDuplicateKeys(text: string): string[] {
	const value = parseJsonText(text);
	return value !== null && typeof value === "object" ? (DUPLICATES.get(value) ?? []) : [];
}

const ERRNO: Readonly<Record<string, [number, string]>> = {
	ENOENT: [2, "No such file or directory"],
	EACCES: [13, "Permission denied"],
	ENOTDIR: [20, "Not a directory"],
	EISDIR: [21, "Is a directory"],
};

const OSERROR_CLASS: Readonly<Record<string, string>> = {
	ENOENT: "FileNotFoundError",
	EACCES: "PermissionError",
	ENOTDIR: "NotADirectoryError",
	EISDIR: "IsADirectoryError",
};

// repr(OSError) as an exception carries it: "FileNotFoundError(2, 'No such file or directory')". Errors outside the
// table fall back to OSError with the JavaScript message.
export function pythonOSErrorRepr(error: unknown): string {
	const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
	if (typeof code === "string" && Object.hasOwn(ERRNO, code)) {
		const [number, text] = ERRNO[code] as [number, string];
		return `${OSERROR_CLASS[code]}(${number}, ${pythonRepr(text)})`;
	}
	return `OSError(${pythonRepr(error instanceof Error ? error.message : String(error))})`;
}

// str(OSError) for a failed open: "[Errno 2] No such file or directory: '<path>'" (macOS errno numbers). Errors
// outside this table fall back to the JavaScript message.
// With `named`, f"{type(e).__name__}: {e}" ("FileNotFoundError: [Errno 2] …").
export function pythonOSErrorText(error: unknown, path: string, named = false): string {
	const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
	const known = typeof code === "string" && Object.hasOwn(ERRNO, code) ? ERRNO[code] : undefined;
	if (known === undefined) return error instanceof Error ? error.message : String(error);
	const text = `[Errno ${known[0]}] ${known[1]}: ${pythonRepr(path)}`;
	return named ? `${OSERROR_CLASS[code as string] ?? "OSError"}: ${text}` : text;
}

// The JSON reader rule (docs/plans/typescript_migration.md): a JSON.parse( in src is a second grammar, allowed only
// in this file. One definition: test/json_parser.test.ts and land.ts preflight's invariant item both read it.
export const JSON_PARSE_RX = /\bJSON\.parse\(/;
export const JSON_PARSE_HOME = "core/python_text.ts";

// A decoded JSON object (Python dict): not null, not an array.
export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// dict.get(key) on a decoded object; anything that is not an object, or a missing key, reads as undefined.
export function ownField(value: unknown, key: string): unknown {
	return isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

// f"{text:<n}" and text[:n]: widths count code points, as Python's str does.
export function pythonPad(text: string, n: number): string {
	const width = Array.from(text).length;
	return width >= n ? text : text + " ".repeat(n - width);
}

export function pythonCut(text: string, n: number): string {
	return Array.from(text).slice(0, n).join("");
}

// time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(...)) from epoch milliseconds.
// Milliseconds in a day, for the day windows read off utcStamp times.
export const DAY_MS = 86_400_000;

export function utcStamp(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// json.loads(bytes): the BOM rule differs by call site. A str that starts with U+FEFF raises (parseJsonText); bytes
// go through json.detect_encoding first, which strips a UTF-8 BOM (utf-8-sig) and reads UTF-16/32 by BOM or by the
// null-byte pattern, then decodes with errors="surrogatepass". An undecodable byte raises UnicodeDecodeError, a
// ValueError, which callers catching ValueError treat like a JSONDecodeError.
export class PythonUnicodeDecodeError extends Error {}

export function parseJsonBytes(bytes: Uint8Array): unknown {
	return parseJsonText(pythonJsonDecodeBytes(bytes));
}

function pythonJsonDecodeBytes(b: Uint8Array): string {
	const starts = (...prefix: number[]) => prefix.every((byte, index) => b[index] === byte);
	if (starts(0x00, 0x00, 0xfe, 0xff)) return decodeUtf32(b.subarray(4), false);
	if (starts(0xff, 0xfe, 0x00, 0x00)) return decodeUtf32(b.subarray(4), true);
	if (starts(0xfe, 0xff)) return decodeUtf16(b.subarray(2), false);
	if (starts(0xff, 0xfe)) return decodeUtf16(b.subarray(2), true);
	if (starts(0xef, 0xbb, 0xbf)) return decodeUtf8Surrogatepass(b.subarray(3));
	if (b.length >= 4) {
		if (!b[0]) return b[1] ? decodeUtf16(b, false) : decodeUtf32(b, false);
		if (!b[1]) return b[2] || b[3] ? decodeUtf16(b, true) : decodeUtf32(b, true);
	} else if (b.length === 2) {
		if (!b[0]) return decodeUtf16(b, false);
		if (!b[1]) return decodeUtf16(b, true);
	}
	return decodeUtf8Surrogatepass(b);
}

function decodeUtf8Surrogatepass(b: Uint8Array): string {
	let out = "";
	let i = 0;
	const bad = () => {
		throw new PythonUnicodeDecodeError(`'utf-8' codec can't decode byte at position ${i}`);
	};
	const cont = (k: number) => {
		const byte = b[i + k];
		if (byte === undefined || (byte & 0xc0) !== 0x80) bad();
		return (byte as number) & 0x3f;
	};
	while (i < b.length) {
		const lead = b[i] as number;
		let code: number;
		let size: number;
		if (lead < 0x80) [code, size] = [lead, 1];
		else if (lead >= 0xc2 && lead < 0xe0) [code, size] = [((lead & 0x1f) << 6) | cont(1), 2];
		else if (lead >= 0xe0 && lead < 0xf0) {
			code = ((lead & 0x0f) << 12) | (cont(1) << 6) | cont(2);
			size = 3;
			if (code < 0x800) bad(); // surrogates (U+D800–DFFF) pass: errors="surrogatepass"
		} else if (lead >= 0xf0 && lead < 0xf5) {
			code = ((lead & 0x07) << 18) | (cont(1) << 12) | (cont(2) << 6) | cont(3);
			size = 4;
			if (code < 0x10000 || code > 0x10ffff) bad();
		} else return bad();
		out += String.fromCodePoint(code);
		i += size;
	}
	return out;
}

function decodeUtf16(b: Uint8Array, little: boolean): string {
	if (b.length % 2) throw new PythonUnicodeDecodeError("'utf-16' codec can't decode: truncated data");
	let out = "";
	for (let i = 0; i < b.length; i += 2) {
		const [hi, lo] = little ? [b[i + 1] as number, b[i] as number] : [b[i] as number, b[i + 1] as number];
		out += String.fromCharCode((hi << 8) | lo); // lone surrogates pass, as with surrogatepass
	}
	return out;
}

function decodeUtf32(b: Uint8Array, little: boolean): string {
	if (b.length % 4) throw new PythonUnicodeDecodeError("'utf-32' codec can't decode: truncated data");
	let out = "";
	for (let i = 0; i < b.length; i += 4) {
		const q = [b[i], b[i + 1], b[i + 2], b[i + 3]] as number[];
		const [a, c, d, e] = little ? q.reverse() : q;
		const code = (((a as number) << 24) | ((c as number) << 16) | ((d as number) << 8) | (e as number)) >>> 0;
		if (code > 0x10ffff) throw new PythonUnicodeDecodeError("'utf-32' codec can't decode: code point not in range");
		out += String.fromCodePoint(code);
	}
	return out;
}

// type(value).__name__ for a decoded JSON value (a JSON number reads as int when integral, as json.loads gives).
export function pythonTypeName(value: unknown): string {
	if (value === null || value === undefined) return "NoneType";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	if (typeof value === "string") return "str";
	return Array.isArray(value) ? "list" : "dict";
}

// `needle in haystack` over decoded JSON: substring for str, membership for list, key for dict, TypeError otherwise.
export function pythonIn(needle: string, haystack: unknown): boolean {
	if (typeof haystack === "string") return haystack.includes(needle);
	if (Array.isArray(haystack)) return haystack.includes(needle);
	if (isJsonObject(haystack)) return Object.hasOwn(haystack, needle);
	throw new TypeError(`argument of type '${pythonTypeName(haystack)}' is not a container or iterable`);
}

// A set/dict key with Python's equality for decoded JSON scalars: 1 == 1.0 == True, "1" != 1; a list or dict is
// unhashable and raises as Python does.
export function pythonHashKey(value: unknown): string {
	if (typeof value === "string") return `s:${value}`;
	if (typeof value === "boolean") return `n:${Number(value)}`;
	if (typeof value === "number") return `n:${value}`;
	if (value === null || value === undefined) return "None";
	throw new TypeError(`unhashable type: '${pythonTypeName(value)}'`);
}

// Regex pieces over Python's str.isspace() set and its \w: one definition for every reader that splits like Python.
export const PYTHON_SPACE_CLASS = `[${PYTHON_SPACE}]`;
export const PYTHON_SPACE_RUN = new RegExp(`${PYTHON_SPACE_CLASS}+`);
export const PYTHON_LEADING_SPACE = new RegExp(`^${PYTHON_SPACE_CLASS}+`);
export const UNICODE_WORD = "[\\p{L}\\p{N}_]";

// int(text) for a str: surrounding whitespace, an optional sign, Unicode decimal digits with single underscores
// between them; anything else is Python's ValueError (null here).
export function pythonInt(text: string): bigint | null {
	let body = pythonStrip(text);
	let sign = 1n;
	if (body.startsWith("+") || body.startsWith("-")) {
		if (body.startsWith("-")) sign = -1n;
		body = body.slice(1);
	}
	if (!body || body.startsWith("_") || body.endsWith("_") || body.includes("__")) return null;
	const digits = pythonDigits(body.replaceAll("_", ""));
	return digits === null ? null : sign * digits;
}

// A JS Error carrying the Python exception name a ported caller reports (was registry/roles.ts, moved so the slot code
// does not reach into the registry).
export function pythonError(name: string, message: string): Error {
	const error = new Error(message);
	error.name = name;
	return error;
}

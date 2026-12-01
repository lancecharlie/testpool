export function median(values: readonly number[]): number {
	if (!values.length) throw new RangeError("median requires at least one value");
	const ordered = [...values].sort((a, b) => a - b);
	const middle = Math.floor(ordered.length / 2);
	const upper = ordered[middle];
	if (upper === undefined) throw new RangeError("median requires at least one value");
	return ordered.length % 2 ? upper : ((ordered[middle - 1] ?? upper) + upper) / 2;
}

// Round the exact IEEE-754 value, not value * 10**digits: multiplication can turn
// a non-midpoint such as 0.05 into a midpoint and disagree with Python's round().
export function roundDecimal(value: number, digits: number): number {
	if (!Number.isInteger(digits) || digits < 0 || digits > 100)
		throw new RangeError("rounding digits must be an integer between 0 and 100");
	if (!Number.isFinite(value) || value === 0) return value;
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, Math.abs(value));
	const bits = view.getBigUint64(0);
	const exponent = Number((bits >> 52n) & 2047n);
	const mantissa = (bits & ((1n << 52n) - 1n)) | (exponent ? 1n << 52n : 0n);
	const power = (exponent ? exponent - 1023 : -1022) - 52;
	let numerator = mantissa * 10n ** BigInt(digits);
	let denominator = 1n;
	if (power >= 0) numerator <<= BigInt(power);
	else denominator <<= BigInt(-power);
	let rounded = numerator / denominator;
	const remainder = numerator % denominator;
	if (remainder * 2n > denominator || (remainder * 2n === denominator && rounded % 2n !== 0n)) rounded++;
	const result = Number(`${rounded}e-${digits}`);
	return value < 0 ? -result : result;
}

// Python's {:.0f} uses nearest-even rounding, not JavaScript's Math.round midpoint rule.
export function formatWhole(value: number): string {
	const lower = Math.floor(value);
	const remainder = value - lower;
	const rounded = remainder === 0.5 ? (lower % 2 === 0 ? lower : lower + 1) : Math.round(value);
	return rounded === 0 && (value < 0 || Object.is(value, -0)) ? "-0" : String(rounded);
}

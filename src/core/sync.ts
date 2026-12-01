// Small helpers that several blocks had written inline.

// Blocking sleep, for code that is synchronous as its Python original is.
export function sleepSync(seconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
}

// The message of a caught value: an Error's message, anything else as a string.
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

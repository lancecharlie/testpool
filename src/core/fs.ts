import { decodeUtf8 } from "./python_text.ts";
import { readFile, readFileSync, stat, statSync } from "./recorded_fs.ts";

// Path.is_file() / is_dir() / exists(): follow symlinks, and any error (missing, permission) reads as false.
export async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

export function isFileSync(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

export function isDirectorySync(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

// Path.read_text(encoding="utf-8"): undecodable bytes raise; a leading BOM is kept.
export async function readUtf8(path: string): Promise<string> {
	return decodeUtf8(await readFile(path), true);
}

// read_text(errors="replace"), or null when the file cannot be read.
export async function readUtf8Replacing(path: string): Promise<string | null> {
	try {
		return decodeUtf8(await readFile(path), false);
	} catch {
		return null;
	}
}

export function readUtf8Sync(path: string): string {
	return decodeUtf8(readFileSync(path), true);
}

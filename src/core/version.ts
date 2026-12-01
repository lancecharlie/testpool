import { readFileSync } from "node:fs";

// package.json is the one place the version is written.
export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

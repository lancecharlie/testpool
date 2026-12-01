import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The one root resolution (ticket 02-single-root). The TS sources live in the library they serve, so the checkout
// holding this file is the library root; every module that needs "this repository" imports CHECKOUT_ROOT.
export const CHECKOUT_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

// The rule source: $LAND_RULE_SOURCE when set (a cross-library landing names another tree on purpose), else this checkout.
export const ruleSourceRoot = (env: NodeJS.ProcessEnv = process.env): string =>
	env.LAND_RULE_SOURCE ? resolve(env.LAND_RULE_SOURCE) : CHECKOUT_ROOT;

export const real = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
};

// Whether two roots name the same tree; when they do, callers take the one path (no second read of the same stream).
export const sameRoot = (a: string, b: string): boolean => real(a) === real(b);

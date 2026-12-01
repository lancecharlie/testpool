import { join } from "node:path";
import { isFileSync } from "./fs.ts";
import { CHECKOUT_ROOT, ruleSourceRoot } from "./root.ts";

// $LAND_RULE_SOURCE when set, else this checkout (core/root.ts, the one resolution). Config, the rule source's stream
// and libraries.tsv are all read from here.
export const RULE_SOURCE = ruleSourceRoot();

// This checkout (where land.ts lives), whatever $LAND_RULE_SOURCE says.
export const OWN_CHECKOUT = CHECKOUT_ROOT;

// The checkout a *.test.ts row resolves against: the checked tree itself when it holds the TS sources (a landing
// preview of this repository carries the branch's new test files; OWN_CHECKOUT, the land code, may not yet), else
// OWN_CHECKOUT, where a library without TS sources finds them. The one definition: the suite and the tests drift
// import it; tools/registry.py's tests_ts_checkout is its Python mirror (test/rule_source_checkout.test.ts pins both).
export const tsCheckoutFor = (root: string): string =>
	isFileSync(join(root, "src/core/rule_source.ts")) ? root : OWN_CHECKOUT;

// The root a tests.tsv path resolves against: a TS test file (`*.test.ts`) in the TS checkout (tsCheckoutFor), every
// other path in the library the table belongs to.
export const testRoot = (path: string, libraryRoot: string): string =>
	path.endsWith(".test.ts") ? tsCheckoutFor(libraryRoot) : libraryRoot;

import { type BaseHooks, baseHooks } from "../../src/landbase/base.ts";

// Replace some of the seams for one test; the returned function restores them.
export function withHooks(next: Partial<BaseHooks>): () => void {
	const before = { ...baseHooks };
	Object.assign(baseHooks, next);
	return () => {
		Object.assign(baseHooks, before);
	};
}

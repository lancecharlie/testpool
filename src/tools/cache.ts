// testpool_cache_status, testpool_cache_gc and testpool_cache_clear. Each project has its own cache under
// $TESTPOOL_CACHE_DIR, else $XDG_CACHE_HOME/testpool, else ~/.cache/testpool; gc also runs by itself at most once a day.
import { cachePolicy, cacheRoot, clearCaches, gcCaches, listProjects } from "../core/project_cache.ts";
import { done, failed, type Outcome } from "./outcome.ts";

export const cacheStatus = (): Outcome => done({ root: cacheRoot(), policy: cachePolicy(), projects: listProjects() });

/** Exit code 1 when the cache root is not one testpool made (it never deletes there). */
export function cacheGc(dryRun = false): Outcome {
	const report = gcCaches({ dryRun });
	if (report.refused) return failed(1, `cache: ${report.refused}`);
	return done({ dry_run: dryRun, ...report });
}

export const cacheClear = (target: { root: string } | { all: true }): Outcome => done({ removed: clearCaches(target) });

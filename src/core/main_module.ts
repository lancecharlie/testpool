import { fileURLToPath } from "node:url";
import { realpathSync } from "./recorded_fs.ts";

/**
 * Is the module at `url` the script node was started with? process.argv[1] keeps the caller's spelling of the path
 * (/var/… on macOS, or any symlinked directory) while import.meta.url is resolved (/private/var/…), so a plain string
 * compare skips main and exits 0 having done nothing. Both sides are compared after realpath.
 */
export function isMainModule(url: string, argv1: string | undefined = process.argv[1]): boolean {
	if (!argv1) return false;
	try {
		return realpathSync(argv1) === realpathSync(fileURLToPath(url));
	} catch {
		return false;
	}
}

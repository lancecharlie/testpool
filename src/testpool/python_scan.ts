import { join } from "node:path";
import { projectCacheDir } from "../core/project_cache.ts";
import { parseJsonText } from "../core/python_text.ts";
import { OWN_CHECKOUT } from "../core/rule_source.ts";
import { runPython } from "../core/tree_process.ts";

// What the suite needs to know about Python source: the import closure of a Python test or script (the
// Graph of tools/pyscan.py, and whether every file in it parses), the TestCase classes of a shard=class file and the test methods of a
// shard=test file (pyscan scan_classes, class_methods), and which tests may read a moved data path
// (pyscan data_readers). One python3 process answers each batch from this library's own tools, as JSON. These
// exist only to schedule and key the Python test files still in tests.tsv, and leave with them (plan, Landing block);
// TS test files use the native graph (src/testpool/dep_graph.ts).

// This library's own tools/pyscan.py, standard library only (extracted from dep_graph.py and testpool/suite.py at tag
// backup/pre-ci-import): the rule source lost its Python face with ci ticket 13-17 (an internal ruling),
// so the scanner is read from OWN_CHECKOUT, whatever $LAND_RULE_SOURCE says.
const SCAN_TOOLS = join(OWN_CHECKOUT, "tools");

export interface PythonScan {
	// script -> its closure (repo-relative paths), or null when a .py file in it does not parse
	closures: Record<string, string[] | null>;
	// shard=class|test file -> its TestCase classes in file order, and why there are none
	classes: Record<string, { classes: string[]; why: string }>;
	// shard=test file -> class -> [test methods, why it cannot be split by method]
	methods: Record<string, Record<string, [string[], string]>>;
}

const SCAN = `import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
req = json.loads(sys.stdin.read())
wt = Path(req["wt"])
from pyscan import Graph, scan_classes, class_methods
graph = Graph(wt)
out = {"closures": {}, "classes": {}, "methods": {}}
for f in req["closures"]:
    files = graph.closure(f)
    out["closures"][f] = files if all(graph.parses(x) for x in files if x.endswith(".py")) else None
graph.flush()
for f in req["classes"]:
    c, why = scan_classes(wt / f)
    out["classes"][f] = {"classes": c, "why": why}
for f in req["methods"]:
    out["methods"][f] = {k: [m, w] for k, (m, w) in class_methods(wt / f).items()}
print(json.dumps(out))
`;

function scanProcess(code: string, input: unknown, cwd: string): unknown {
	const run = runPython(["-c", code, SCAN_TOOLS], {
		input: JSON.stringify(input),
		cwd,
		timeoutS: 600,
		env: { ...process.env, DEP_GRAPH_CACHE_DIR: join(projectCacheDir(cwd), "pyscan") },
	});
	if (run.error) throw run.error;
	if (run.status !== 0)
		throw new Error(`python scan: python3 exited ${run.status}: ${run.stderr.trim().split("\n").at(-1) ?? ""}`);
	return parseJsonText(run.stdout);
}

export function scanPython(
	wt: string,
	request: { closures: readonly string[]; classes: readonly string[]; methods: readonly string[] },
): PythonScan {
	return scanProcess(SCAN, { wt, ...request }, wt) as PythonScan;
}

const READERS = `import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
req = json.loads(sys.stdin.read())
import pyscan
readers, why, counted, variable = pyscan.data_readers(Path(req["wt"]), req["closures"], req["data"])
print(json.dumps({"readers": sorted(readers), "why": why, "counted": counted, "variable": variable}))
`;

export interface DataReaders {
	readers: string[];
	why: string | null;
	counted: Record<string, string>;
	variable: Record<string, string>;
}

// pyscan.data_readers(): which tests may read the data paths `data`, given their closures.
export function dataReaders(
	wt: string,
	closures: Record<string, readonly string[]>,
	data: readonly string[],
): DataReaders {
	return scanProcess(READERS, { wt, closures, data }, wt) as DataReaders;
}

const CAS = `import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
req = json.loads(sys.stdin.read())
import pyscan
wt, changed, data = Path(req["wt"]), req["changed"], req["data"]
reached = pyscan.affected(wt, changed)
closures = pyscan.closures(wt)
readers, blind, dynamic, variable = pyscan.data_readers(wt, closures, data) if data else (set(), None, {}, {})
reached |= readers
orphans = [] if blind else [p for p in data if not pyscan.data_readers(wt, closures, [p])[0]]
print(json.dumps({"reached": sorted(reached), "readers": sorted(readers), "blind": blind, "dynamic": dynamic, "variable": variable, "orphans": orphans}))
`;

export interface CasScan {
	reached: string[];
	readers: string[];
	blind: string | null;
	dynamic: Record<string, string>;
	variable: Record<string, string>;
	orphans: string[];
}

// land.py catch_up's questions of dep_graph on the new preview tree: the tests the moved paths reach (affected, plus
// data_readers of the moved data paths), why the readers cannot be told (blind), and the data paths no test names.
export function casScan(wt: string, changed: readonly string[], data: readonly string[]): CasScan {
	return scanProcess(CAS, { wt, changed, data }, wt) as CasScan;
}

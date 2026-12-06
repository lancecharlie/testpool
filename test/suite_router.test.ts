import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkRows } from "../src/ledger/queries.ts";
import { estimates, type Runner, route, table } from "../src/testpool/router.ts";
import {
	opts,
	RemoteUnreachable,
	routerTimings,
	runSuiteSteps,
	setRemote,
	suite,
	suiteSeams,
} from "../src/testpool/suite.ts";
import { withHooks } from "./support/hooks.ts";
import { setupRepo, sh } from "./support/repo.ts";

const LOCAL: Runner = { name: "local", slots: 4, speed: 1, local: true };
const REMOTE: Runner = { name: "remote:i-1", slots: 2, speed: 1 };
const TIMES = { peer: 226, super: 112, land: 121, slot: 43, log: 30, a: 21, b: 20, c: 15, d: 13, e: 13, f: 10 };
const steps = (localOnly: readonly string[] = []): [string, boolean][] =>
	Object.keys(TIMES).map((name) => [name, localOnly.includes(name)]);

test("longest-first routing covers every step and reaches the hand-computed makespan", () => {
	const plan = route(steps(), [LOCAL, REMOTE], TIMES);
	assert.equal(plan.makespan, 226);
	assert.deepEqual(Object.keys(plan.assign).sort(), Object.keys(TIMES).sort());
});

test("local-only steps never reach remote runners", () => {
	const localOnly = ["peer", "super", "a", "b", "c"];
	const plan = route(steps(localOnly), [LOCAL, REMOTE], TIMES);
	for (const name of localOnly) assert.equal(plan.assign[name], "local");
});

test("zero-slot runners are ignored and a local-only plan uses no remote", () => {
	for (const runners of [[LOCAL], [LOCAL, { ...REMOTE, slots: 0 }]]) {
		assert.deepEqual(new Set(Object.values(route(steps(), runners, TIMES).assign)), new Set(["local"]));
	}
});

test("missing and zero timings use the median rather than piling onto a zero-cost slot", () => {
	const result = estimates(["known", "other", "missing", "zero"], { known: 10, other: 20, zero: 0 });
	assert.deepEqual(result, { est: { known: 10, other: 20, missing: 15, zero: 15 }, missing: 2, fill: 15 });
	const plan = route(
		[
			["k1", true],
			["k2", true],
			["x", true],
			["y", true],
			["z", true],
		],
		[{ ...LOCAL, slots: 2 }],
		{ k1: 10, k2: 10 },
	);
	assert.equal(plan.makespan, 30);
	assert.equal(
		table(plan).at(-1),
		"router: predicted makespan 30 s (3 step(s) without ledger rows, estimated at the median 10s)",
	);
});

test("a plan with no timings declares that its estimates are guesses", () => {
	const plan = route(
		[
			["a", false],
			["b", false],
		],
		[LOCAL],
		{},
	);
	assert.equal(plan.fill, 1);
	assert.equal(plan.missing, 2);
	assert.match(table(plan).at(-1) ?? "", /no ledger rows: steps split evenly by count/);
});

test("slot speeds scale duration and ties prefer remote runners", () => {
	const fast = route(
		[["big", false]],
		[
			{ ...LOCAL, slots: 1 },
			{ ...REMOTE, slots: 1, speed: 4 },
		],
		{ big: 100 },
	);
	assert.equal(fast.assign.big, REMOTE.name);
	assert.equal(fast.makespan, 25);
	assert.equal(route([["one", false]], [LOCAL, REMOTE], { one: 10 }).assign.one, REMOTE.name);
});

test("quick routing never offers a remote slot", () => {
	const input: [string, boolean][] = Array.from("abcdef", (name) => [name, false]);
	const times = Object.fromEntries(input.map(([name]) => [name, 10]));
	assert.deepEqual(new Set(Object.values(route(input, [LOCAL, REMOTE], times, true).assign)), new Set(["local"]));
	assert.ok(Object.values(route(input, [LOCAL, REMOTE], times).assign).includes(REMOTE.name));
});

test("no available local slot is an error, including an empty step set", () => {
	assert.throws(() => route([["a", false]], [REMOTE], {}), /no local runner/);
	assert.throws(() => route([], [{ ...LOCAL, slots: 0 }], {}), /no local runner/);
});

test("an empty suite has zero load and no missing estimates", () => {
	const plan = route([], [LOCAL, REMOTE], {});
	assert.equal(plan.makespan, 0);
	assert.equal(plan.missing, 0);
	assert.deepEqual(plan.assign, {});
	assert.equal(table(plan).at(-1), "router: predicted makespan 0 s");
});

test("router table rounds midpoint timings to even as Python's zero-decimal formatting does", () => {
	const plan = route([["one", true]], [LOCAL], { one: 2.5 });
	assert.equal(table(plan).at(-1), "router: predicted makespan 2 s");
});

test("special object-property names are treated as ordinary step and runner names", () => {
	const plan = route(
		[["__proto__", true]],
		[{ ...LOCAL, name: "__proto__" }],
		Object.fromEntries([["__proto__", 10]]),
	);
	assert.equal(plan.assign.__proto__, "__proto__");
	assert.equal(plan.load.__proto__, 10);
	assert.equal(plan.makespan, 10);
});

test("invalid runner speeds are rejected before producing infinite or negative plans", () => {
	for (const speed of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
		assert.throws(() => route([["one", false]], [LOCAL, { ...REMOTE, speed }], {}), /speed/);
	}
});

// t43: the slot used to sit only on the no-remote branch of suite(), so with landing.remote on, the steps the router
// keeps local ran outside any machine slot.
test("with the remote configured, the run's local steps still hold a machine suite slot", async () => {
	const plan = route(
		[
			["land", true],
			["a", false],
		],
		[LOCAL, REMOTE],
		TIMES,
	);
	assert.ok(plan.assign.land?.startsWith("local"), "the router keeps the local-only step on the local runner");
	const dir = mkdtempSync(join(tmpdir(), "slot-remote-"));
	const saved = {
		SUITE_SLOTS_DIR: process.env.SUITE_SLOTS_DIR,
		SUITE_SLOT_HELD: process.env.SUITE_SLOT_HELD,
		CTX_RUNLOG_DB: process.env.CTX_RUNLOG_DB,
	};
	process.env.SUITE_SLOTS_DIR = dir;
	process.env.CTX_RUNLOG_DB = join(dir, "runs.sqlite");
	delete process.env.SUITE_SLOT_HELD;
	const cfg = { enabled: true, fallback: "local", local_only: [] };
	let rented = 0;
	const restoreRemote = setRemote({
		loadCfg: () => cfg,
		runner: async () => "local",
		effectiveJobs: async () => 1,
		runSteps: async () => ({}),
		runnerName: () => "remote:test",
		onRented: async (_c, run) => {
			rented++;
			return run();
		},
	});
	const before = { ...suiteSeams };
	let holders: string[] = [];
	Object.assign(suiteSeams, {
		remoteCfg: () => cfg,
		runSuite: async () => {
			holders = readdirSync(dir)
				.filter((name) => name.startsWith("slot"))
				.map((name) => readFileSync(join(dir, name), "utf8").trim());
			return { ok: true } as never;
		},
	});
	try {
		await suite("repo", "wt", "main", "b", opts({ quick: false }));
	} finally {
		Object.assign(suiteSeams, before);
		restoreRemote();
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(rented, 1, "the run still went through the rental");
	assert.ok(holders.includes(String(process.pid)), `a slot file names this pid while the steps run: [${holders}]`);
});

// t66: a remote step's cost is the remote runner's own history, not the local reading over speed. The t65 landing
// estimated land.test.ts from its last local reading under six-slot contention (318.4 s) where the remote's own
// readings said 92.5 s; measured on the remote it took 81.2 s.
const BLOCK: [string, boolean] = ["block", true];
const LOCAL_ONE: Runner = { ...LOCAL, slots: 1 };
const ONE_EACH: Runner[] = [LOCAL_ONE, { ...REMOTE, slots: 1 }];

test("a remote step with remote history is costed by that history and not the local reading over speed", () => {
	// "even" (local-only, 100 s on both) makes the paired ratio 192.5 / 418.4, so a cost from the ratio (146.5 s)
	// differs from land's own remote reading
	const plan = route(
		[BLOCK, ["even", true], ["land", false]],
		ONE_EACH,
		{ block: 400, even: 100, land: 318.4 },
		false,
		{
			[REMOTE.name]: { land: 92.5, even: 100 },
		},
	);
	assert.equal(plan.assign.land, REMOTE.name);
	assert.equal(plan.load[REMOTE.name], 92.5);
	assert.equal(plan.makespan, 500);
});

test("remote history is used as is, never divided by the configured speed", () => {
	const plan = route(
		[BLOCK, ["land", false]],
		[LOCAL_ONE, { ...REMOTE, slots: 1, speed: 4 }],
		{ block: 400, land: 300 },
		false,
		{
			[REMOTE.name]: { land: 90 },
		},
	);
	assert.equal(plan.load[REMOTE.name], 90);
});

test("without remote history a step is scaled by the remote-to-local ratio of steps that have both", () => {
	// pairs: a 200 local / 50 remote, b 100 local / 25 remote: ratio 75/300 = 0.25, so c (local 80) costs 20 remotely
	// the ratio is taken over the plan's own steps, so a and b are in the plan (local-only, to keep them off remote)
	const plan = route(
		[BLOCK, ["a", true], ["b", true], ["c", false]],
		ONE_EACH,
		{ block: 400, a: 200, b: 100, c: 80 },
		false,
		{
			[REMOTE.name]: { a: 50, b: 25 },
		},
	);
	assert.equal(plan.assign.c, REMOTE.name);
	assert.equal(plan.load[REMOTE.name], 20);
});

test("with no paired history at all the configured speed is the fallback, as before", () => {
	const plan = route(
		[BLOCK, ["c", false]],
		[LOCAL_ONE, { ...REMOTE, slots: 1, speed: 2 }],
		{ block: 400, c: 80 },
		false,
		{},
	);
	assert.equal(plan.load[REMOTE.name], 40);
});

test("a step read only on the remote stays out of the ratio instead of pairing with a median fill", () => {
	// b: 20 s local, 10 s remote, the only real pair (ratio 0.5). a: remote 50 s, no local reading, so its local
	// estimate is the median fill; pairing it would give 60 / (20 + fill). c (local 80 s) must cost 40 s remotely.
	const plan = route([BLOCK, ["a", true], ["b", true], ["c", false]], ONE_EACH, { block: 400, b: 20, c: 80 }, false, {
		[REMOTE.name]: { a: 50, b: 10 },
	});
	assert.equal(plan.assign.c, REMOTE.name);
	assert.equal(plan.load[REMOTE.name], 40);
});

test("a local runner never reads remote history", () => {
	const plan = route([["solo", true]], ONE_EACH, { solo: 30 }, false, {
		[REMOTE.name]: { solo: 5 },
		local: { solo: 999 },
	});
	assert.equal(plan.load.local, 30);
});

// t66 review F1: a step only the remote has run used to fall to the median fill here.
test("a step only the remote has run is not costed here at the median fill", () => {
	// x: remote 300 s, no local reading; y and z: 1 s here, no remote reading, so there is no pair and no ratio
	const plan = route(
		[
			["x", false],
			["y", true],
			["z", true],
		],
		ONE_EACH,
		{ y: 1, z: 1 },
		false,
		{
			[REMOTE.name]: { x: 300 },
		},
	);
	assert.equal(plan.fill, 1);
	assert.equal(plan.est.x, 300);
	assert.equal(plan.missing, 0);
});

test("a step only the remote has run is estimated here as its remote reading times the paired local-to-remote ratio", () => {
	// a: 30 s here, 10 s remote, the only pair: local/remote = 3, so x (remote 100 s) is estimated at 300 s here
	const plan = route(
		[
			["a", true],
			["x", false],
		],
		ONE_EACH,
		{ a: 30 },
		false,
		{
			[REMOTE.name]: { a: 10, x: 100 },
		},
	);
	assert.equal(plan.est.x, 300);
});

// t66 production path: suite.ts's routerTimings over t65's ledger readings, copied from checks.jsonl as it stood before
// run tools/land.py-20261102001523-82693: [file, last local elapsed, last remote elapsed]. In that ledger the local
// row is the later one for each step, so a merged last reading is the local one.
const T65: readonly (readonly [string, number, number])[] = [
	["adhoc_stream_port.test.ts", 0.5, 1.1],
	["audit_gate.test.ts", 0.9, 1.4],
	["cron_eval_trigger_launch.test.ts", 0.6, 1.2],
	["cron_heartbeat_sweep.test.ts", 0.5, 2.4],
	["dispatch_hc_daily.test.ts", 1, 1.3],
	["dispatch_is_main.test.ts", 0.3, 1.3],
	["land.test.ts", 318.4, 92.5],
	["land_preflight.test.ts", 186.2, 82.5],
	["python_literal.test.ts", 0.2, 1.1],
	["registry_config_drift.test.ts", 0.3, 1.4],
	["store_registry_prompts.test.ts", 0.7, 3.5],
	["store_rules_promote.test.ts", 0.8, 3],
	["stream_parity.test.ts", 0.3, 1.1],
	["testpool_python_scan_fallback.test.ts", 0.4, 0.7],
	["toolsmisc_rule_ids.test.ts", 0.5, 1.6],
	["toolsmisc_statusline.test.ts", 0.9, 1.2],
];
// The sum of the 16 duration_ms on that run's [runner remote:i-0aaaaaaaaaaaaaaa2] lines in the land log.
const MEASURED_REMOTE_TOTAL = 177.8;
const T65_LABELS = T65.map(([file]) => `test/${file}`);
const T65_ROWS = T65.flatMap(([file, local, remote]) => [
	{ check_id: "suite_step", note: `test/${file}`, runner: "remote", elapsed: remote },
	{ check_id: "suite_step", note: `test/${file}`, runner: "land.py", elapsed: local },
]);
const REMOTE_ONE: Runner = { name: "remote:i-t65", slots: 1, speed: 1 };

// One local slot held by a 10 000 s local-only step and one remote slot: all 16 t65 steps go remote, so the remote
// load is the sum of their remote costs.
const remoteTotal = (history: Record<string, Record<string, number | null>>, last: Record<string, number | null>) => {
	const plan = route(
		[["hold", true], ...T65_LABELS.map((label) => [label, false] as [string, boolean])],
		[{ ...LOCAL, slots: 1 }, REMOTE_ONE],
		{ ...last, hold: 10_000 },
		false,
		history,
	);
	assert.equal(Object.values(plan.assign).filter((name) => name === REMOTE_ONE.name).length, 16);
	return plan.load[REMOTE_ONE.name] ?? 0;
};

test("t65's remote steps costed through suite.ts's routerTimings land within 25% of the measured 177.8 s", () => {
	const { last, history } = routerTimings(T65_ROWS, T65_LABELS, REMOTE_ONE.name);
	const total = remoteTotal(history, last);
	assert.ok(Math.abs(total - MEASURED_REMOTE_TOTAL) / MEASURED_REMOTE_TOTAL <= 0.25, `predicted ${total} s`);
});

test("routerTimings keeps a local reading out of the remote history and the remote one out of the local estimate", () => {
	const { last, history } = routerTimings(T65_ROWS, ["test/land.test.ts"], "remote:x");
	assert.equal(last["test/land.test.ts"], 318.4);
	assert.equal(history["remote:x"]?.["test/land.test.ts"], 92.5);
});

test("a t65 step with no remote reading is costed by the paired remote-to-local ratio of the others", () => {
	const { last, history } = routerTimings(T65_ROWS, T65_LABELS, REMOTE_ONE.name);
	const own = history[REMOTE_ONE.name] ?? {};
	own["test/land.test.ts"] = null;
	// the other 15 steps: 104.8 s remote over 194.1 s local (summed by hand from the table), so land.test.ts costs
	// 318.4 × 104.8 / 194.1 ≈ 171.9 s and the remote total is about 276.7 s
	const total = remoteTotal(history, last);
	assert.ok(Math.abs(total - (104.8 + (318.4 * 104.8) / 194.1)) < 1e-6, `predicted ${total} s`);
});

// t66 through runSuiteSteps itself: the remote branch reads the plan's one ledger read, splits it by runner and
// hands the remote readings to route(). The remote backend is faked; its batch is unreachable, so the steps fall
// back to running here and the plan's router lines are what the arms read.
const STEP = (name: string) => `print("Ran 1 tests ${name}")\n`;
const TSV_ROW = (name: string) =>
	`tools/test_${name}.py\ttools/test_${name}.py\ttest\tany\t\tno\tno\tno\t\ttools\tyes\t\tsrc\t2026-10-28\tfile\n`;

async function remotePlanLines(ledgerRows: readonly Record<string, unknown>[]): Promise<string[]> {
	const r = setupRepo();
	const said: string[] = [];
	const restoreHooks = withHooks({ say: (line) => said.push(line) });
	const cfg = { enabled: true, fallback: "local", local_only: [] };
	const restoreRemote = setRemote({
		loadCfg: () => cfg,
		runner: async () => "remote",
		effectiveJobs: async () => 1,
		runSteps: async () => {
			throw new RemoteUnreachable("fixture: no remote");
		},
		runnerName: () => "remote:i-fixture",
		onRented: async (_c, run) => run(),
	});
	const before = { ...suiteSeams };
	Object.assign(suiteSeams, { remoteCfg: () => cfg });
	try {
		const ledgerDir = r.env.CHECK_LEDGER_DIR ?? "";
		mkdirSync(ledgerDir, { recursive: true });
		writeFileSync(join(ledgerDir, "checks.jsonl"), ledgerRows.map((row) => `${JSON.stringify(row)}\n`).join(""));
		r.branch("b", {
			"tools/test_slow.py": STEP("slow"),
			"tools/test_quick.py": STEP("quick"),
			"adhoc_jobs/config/tests.tsv": TSV_ROW("slow") + TSV_ROW("quick"),
		});
		sh(r.d, "checkout", "-q", "b");
		// keyed, as a landing runs: the plan's keyed lookup and the router share one ledger read (planRows). The
		// fixture rows carry no blob, so no step is skipped as already green.
		await runSuiteSteps(r.d, r.d, "main", "b", opts({ jobs: 1 }), null);
	} finally {
		Object.assign(suiteSeams, before);
		restoreRemote();
		restoreHooks();
		r.cleanup();
	}
	return said.filter((line) => line.startsWith("router:"));
}

test("runSuiteSteps costs a remote step by its remote ledger rows and not by a later local row", async () => {
	// slow: the remote ran it in 5 s, a later local run under load took 300 s. quick: 20 s remotely, 10 s here, so
	// after slow takes the remote slot (5 s) quick is cheaper here (10 s) than behind it there (25 s).
	const lines = await remotePlanLines([
		{ check_id: "suite_step", note: "tools/test_slow.py", runner: "remote", elapsed: 5 },
		{ check_id: "suite_step", note: "tools/test_slow.py", runner: "land.py", elapsed: 300 },
		{ check_id: "suite_step", note: "tools/test_quick.py", runner: "remote", elapsed: 20 },
		{ check_id: "suite_step", note: "tools/test_quick.py", runner: "land.py", elapsed: 10 },
	]);
	assert.ok(lines.includes("router: remote:i-fixture: 1 step(s), 1 slot(s), busiest slot 5 s"), lines.join("\n"));
	assert.ok(lines.includes("router: local: 1 step(s), 1 slot(s), busiest slot 10 s"), lines.join("\n"));
});

test("runSuiteSteps says so when the ledger holds no step rows and the router falls back to 1 s a step", async () => {
	const lines = await remotePlanLines([]);
	assert.ok(
		lines.some((line) =>
			/^router: no suite_step rows in .*checks\.jsonl; every step is costed at the 1 s default$/.test(line),
		),
		lines.join("\n"),
	);
});

// t67: the t66 landing printed `router: remote:i-0aaaaaaaaaaaaaaa3: 2 step(s), 2 slot(s), busiest slot 339 s` because
// tools/land_ts.sh runs src/cli/land.ts from the main checkout, which did not hold t66 yet; 339.1 is the merged last
// reading. These four lines are copied byte for byte from ~/.local/share/context-infra/checks.jsonl (the last remote
// row of each step before that landing, then the later land.py rows of 02:31:21Z) and go through the ledger's own
// parser, so a fixture column the real rows lack cannot pass here. The expected 89 s is the larger remote row (89.4 s,
// two slots, one step each); the t66 landing then measured 89.9 s and 105.4 s there, both under the 120 s bound.
const T66_LEDGER_LINES = [
	'{"ts": "2026-11-02T00:20:20Z", "check_id": "suite_step", "scanned": 1, "hits": 0, "result": "clean", "runner": "remote", "checkout": "/home/user/Developer/context-infra", "session": "f8612d1e-3eb4-4e72-8580-95d1ed472876", "note": "test/land.test.ts", "blob": "38765a8d7dd5dd783139de3fa124ee2691da1c9a", "elapsed": 81.9, "run_ts": "2026-11-02T00:16:25Z", "run": "tools/land.py-20261102001523-82693", "unregistered": true}',
	'{"ts": "2026-11-02T00:22:34Z", "check_id": "suite_step", "scanned": 1, "hits": 0, "result": "clean", "runner": "remote", "checkout": "/home/user/Developer/context-infra", "session": "f8612d1e-3eb4-4e72-8580-95d1ed472876", "note": "test/land_preflight.test.ts", "blob": "614ebc4974aec7e20dcd598ac111f2752e91f488", "elapsed": 89.4, "run_ts": "2026-11-02T00:16:25Z", "run": "tools/land.py-20261102001523-82693", "unregistered": true}',
	'{"ts": "2026-11-02T02:31:21Z", "check_id": "suite_step", "scanned": 1, "hits": 0, "result": "clean", "runner": "land.py", "checkout": "/home/user/Developer/context-infra", "session": "f631e744-26a8-4032-ac94-b8becc7e48dc", "note": "test/land.test.ts", "blob": "17e953e217a701da78aaa268ccd83ab5a158bf80", "elapsed": 339.1, "run_ts": "2026-11-02T02:23:50Z", "run": "tools/land.py-20261102022338-42077", "unregistered": true}',
	'{"ts": "2026-11-02T02:31:21Z", "check_id": "suite_step", "scanned": 1, "hits": 0, "result": "clean", "runner": "land.py", "checkout": "/home/user/Developer/context-infra", "session": "f631e744-26a8-4032-ac94-b8becc7e48dc", "note": "test/land_preflight.test.ts", "blob": "0363698d25fdd8f82b8c720d6c503368baccaab0", "elapsed": 230.5, "run_ts": "2026-11-02T02:23:50Z", "run": "tools/land.py-20261102022338-42077", "unregistered": true}',
];

test("real checks.jsonl rows of land.test.ts and land_preflight.test.ts cost the remote's busiest slot at most 120 s", async () => {
	const dir = mkdtempSync(join(tmpdir(), "t67-ledger-"));
	try {
		const file = join(dir, "checks.jsonl");
		writeFileSync(file, `${T66_LEDGER_LINES.join("\n")}\n`);
		const rows = await checkRows("suite_step", file);
		assert.equal(rows.length, 4, "the parser keeps all four real rows");
		const labels = ["test/land.test.ts", "test/land_preflight.test.ts"];
		const remote: Runner = { name: "remote:i-0aaaaaaaaaaaaaaa3", slots: 2, speed: 1 };
		const { last, history } = routerTimings(rows, labels, remote.name);
		const plan = route(
			[BLOCK, ...labels.map((label) => [label, false] as [string, boolean])],
			[LOCAL_ONE, remote],
			{ ...last, block: 10_000 },
			false,
			history,
		);
		assert.deepEqual(
			labels.map((label) => plan.assign[label]),
			[remote.name, remote.name],
		);
		const busiest = plan.load[remote.name] ?? Number.NaN;
		assert.ok(busiest <= 120, `remote busiest slot ${busiest} s`);
		const lines = table(plan);
		assert.ok(lines.includes(`router: ${remote.name}: 2 step(s), 2 slot(s), busiest slot 89 s`), lines.join("\n"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// t72: one landing split over N remote machines, each its own runner with its own two slots. The fixture is the
// last clean reading of every whole-file suite_step in ~/.local/share/context-infra/checks.jsonl as of
// 2026-11-02T05:56:53Z (the last 4000 suite_step rows), local rows and remote rows apart as routerTimings splits them:
// 242 local, 66 remote. The t70 reading file the order names was never committed; these are the ledger rows it read.
// On them N=1 predicts 149.5 s and N=3 97.5 s (land_preflight.test.ts alone on a remote slot is the floor).
// biome-ignore format: a copied table
const T72_LOCAL: Record<string, number> = {
	"test/land.test.ts": 655.1,
	"test/land_preflight.test.ts": 332.0,
	"test/land_base.test.ts": 194.1,
	"test/remote_suite.test.ts": 85.7,
	"test/land_queue.test.ts": 61.3,
	"test/toolsmisc_rules_bind_cli.test.ts": 60.2,
	"test/dispatch_await_review.test.ts": 55.5,
	"test/dispatch_peer_entry_b.test.ts": 52.1,
	"test/dispatch_peer_entry_a.test.ts": 48.0,
	"test/dispatch_peer_entry.test.ts": 46.8,
	"test/toolsmisc_rules_retire.test.ts": 43.8,
	"test/dispatch_deliver_acceptance.test.ts": 42.6,
	"test/dispatch_peer_cli_gates.test.ts": 35.5,
	"test/dispatch_peer_cli.test.ts": 30.1,
	"test/audit_quotecheck.test.ts": 27.2,
	"test/toolsmisc_mutate.test.ts": 27.0,
	"test/stream_order_local.test.ts": 22.8,
	"test/dispatch_supervise_commits.test.ts": 21.2,
	"test/dispatch_peer_pending.test.ts": 20.9,
	"test/dispatch_peer_entry_c.test.ts": 19.2,
	"test/session_agent_gate.test.ts": 16.5,
	"test/store_registry_proposals.test.ts": 16.5,
	"test/registry_drift.test.ts": 16.2,
	"test/dispatch_projection_check.test.ts": 15.3,
	"test/dispatch_launch.test.ts": 15.1,
	"test/reclaim.test.ts": 14.6,
	"test/reclaim_table.test.ts": 14.5,
	"test/dispatch_overlap_reads.test.ts": 13.1,
	"test/dispatch_red_gate.test.ts": 13.1,
	"test/toolsmisc_rules_ids.test.ts": 12.9,
	"test/dispatch_brief.test.ts": 12.5,
	"test/stream_views_git_cache.test.ts": 12.3,
	"test/stream_gate.test.ts": 11.6,
	"test/local_suite.test.ts": 11.1,
	"test/toolsmisc_ccp.test.ts": 10.9,
	"test/cron_eval_on_deploy.test.ts": 10.8,
	"test/cron_judgement_cycle.test.ts": 10.0,
	"test/land_finish_absorbed.test.ts": 9.0,
	"test/registry_cli.test.ts": 8.9,
	"test/landing_preview_node_modules.test.ts": 8.9,
	"test/dispatch_supervise_watch.test.ts": 8.6,
	"test/suite_drift_cache.test.ts": 8.5,
	"biome check (npm run -s check)": 8.4,
	"test/land_finish.test.ts": 8.1,
	"test/toolsmisc_deploy_notice.test.ts": 7.5,
	"test/dep_graph_cache.test.ts": 7.4,
	"test/dispatch_supervise_verify.test.ts": 7.3,
	"test/dispatch_unified_entry.test.ts": 7.3,
	"test/land_propagate.test.ts": 7.0,
	"test/suite_cli.test.ts": 6.8,
	"test/cron_eval_candidate.test.ts": 6.8,
	"test/stream_core_store.test.ts": 6.4,
	"test/stream_core_views.test.ts": 6.4,
	"test/dispatch_claim_check.test.ts": 6.2,
	"test/land_orders_merged_base.test.ts": 6.1,
	"test/stream_precedent.test.ts": 6.0,
	"test/dispatch_python_bridge.test.ts": 5.9,
	"test/land_fixtures.test.ts": 5.8,
	"test/session_model_switch.test.ts": 5.7,
	"test/store_core.test.ts": 5.6,
	"test/toolsmisc_rules_provenance.test.ts": 5.5,
	"test/harness_cost.test.ts": 5.5,
	"test/cron_eval_retire.test.ts": 5.4,
	"test/dispatch_symdiff.test.ts": 5.2,
	"test/testpool_coverage.test.ts": 5.1,
	"test/cron_eval_boundary.test.ts": 5.0,
	"test/stream_order_grant_rows.test.ts": 4.9,
	"test/registry_observe.test.ts": 4.8,
	"test/registry_tools.test.ts": 4.8,
	"test/suite_router.test.ts": 4.8,
	"test/dispatch_watch_daemon.test.ts": 4.6,
	"test/remote_fallback.test.ts": 4.5,
	"test/audit_cli.test.ts": 4.3,
	"test/stream_p_prerender.test.ts": 4.2,
	"test/toolsmisc_md_to_pdf.test.ts": 4.2,
	"test/stream_read_once.test.ts": 4.1,
	"test/toolsmisc_statusline.test.ts": 4.1,
	"test/toolsmisc_judgement_index.test.ts": 4.0,
	"test/stream_sql.test.ts": 3.8,
	"test/audit_resolvecheck.test.ts": 3.8,
	"test/stream_hints_async.test.ts": 3.7,
	"test/dispatch_brief_runtime.test.ts": 3.6,
	"test/adhoc_source_backfill.test.ts": 3.5,
	"test/toolsmisc_rules_refs.test.ts": 3.1,
	"test/dep_graph.test.ts": 3.1,
	"test/ts_stream_ports_inprocess.test.ts": 3.0,
	"test/land_fixtures_isolation.test.ts": 3.0,
	"test/landing_render_runner.test.ts": 3.0,
	"test/suite_native_steps.test.ts": 2.9,
	"test/toolsmisc_book_skill.test.ts": 2.9,
	"test/ledger_queries.test.ts": 2.9,
	"test/toolsmisc_judgement_index_analysis.test.ts": 2.8,
	"test/ts_bridges_inprocess.test.ts": 2.8,
	"test/dispatch_logcli_e2e.test.ts": 2.8,
	"test/dispatch_supervise_events.test.ts": 2.8,
	"test/landing_common.test.ts": 2.8,
	"test/stream_core_rows2.test.ts": 2.7,
	"test/json_reader_rule.test.ts": 2.7,
	"test/ledger_record.test.ts": 2.7,
	"test/registry_tests_cli.test.ts": 2.6,
	"test/toolsmisc_metrics.test.ts": 2.6,
	"test/land_guard_main.test.ts": 2.5,
	"test/ledger_cli.test.ts": 2.5,
	"test/session_progress_map.test.ts": 2.4,
	"test/registry_views_cli.test.ts": 2.3,
	"test/adhoc_replay_hooks.test.ts": 2.3,
	"test/dispatch_hc_settle.test.ts": 2.3,
	"test/registry_git_hooks.test.ts": 2.2,
	"test/toolsmisc_runtime_sparse.test.ts": 2.2,
	"test/audit_init.test.ts": 2.2,
	"test/toolsmisc_bridge.test.ts": 2.1,
	"test/cron_heartbeat_reflector.test.ts": 2.1,
	"test/dispatch_classify.test.ts": 2.1,
	"test/dispatch_peer_resume.test.ts": 2.1,
	"test/audit_report.test.ts": 2.1,
	"test/store_generators.test.ts": 2.0,
	"test/store_registry_tools.test.ts": 2.0,
	"test/stream_core_hints.test.ts": 2.0,
	"test/cron_heartbeat_observer.test.ts": 2.0,
	"test/dispatch_gates.test.ts": 2.0,
	"test/adhoc_gate_fields.test.ts": 1.9,
	"test/adhoc_outcomes.test.ts": 1.9,
	"test/registry_prompt_pool.test.ts": 1.8,
	"test/dispatch_supervise_transcript.test.ts": 1.8,
	"test/stream_core_vocab.test.ts": 1.7,
	"test/toolsmisc_model_call.test.ts": 1.7,
	"test/dispatch_common.test.ts": 1.7,
	"test/adhoc_evo2_search.test.ts": 1.7,
	"test/store_rules_promote.test.ts": 1.6,
	"test/suite_step.test.ts": 1.6,
	"test/cron_ports.test.ts": 1.6,
	"test/dispatch_hc_cli.test.ts": 1.6,
	"test/python_scan.test.ts": 1.5,
	"test/registry_observe_all.test.ts": 1.5,
	"test/runs_log.test.ts": 1.5,
	"test/stream_hooks_path.test.ts": 1.5,
	"test/dispatch_hc_size_readings.test.ts": 1.5,
	"test/land_preflight_unregistered_tests.test.ts": 1.5,
	"test/ledger_probes.test.ts": 1.5,
	"test/ledger_round.test.ts": 1.5,
	"test/store_rendered_guard.test.ts": 1.4,
	"test/stream_pending.test.ts": 1.4,
	"test/suite_ledger.test.ts": 1.4,
	"test/toolsmisc_memory_retire.test.ts": 1.4,
	"test/toolsmisc_repo_root.test.ts": 1.4,
	"test/land_gates_cross_library.test.ts": 1.4,
	"test/process.test.ts": 1.3,
	"test/registry_render.test.ts": 1.3,
	"test/store_registry_libraries.test.ts": 1.3,
	"test/adhoc_kind_table.test.ts": 1.3,
	"test/cron_eval_select_probes.test.ts": 1.3,
	"test/dispatch_hc_daily.test.ts": 1.3,
	"test/audit_audit.test.ts": 1.3,
	"test/audit_launch.test.ts": 1.3,
	"test/store_rules_gate.test.ts": 1.2,
	"test/toolsmisc_rule_ids.test.ts": 1.2,
	"test/toolsmisc_rules_bind.test.ts": 1.2,
	"test/adhoc_composition_search.test.ts": 1.2,
	"test/audit_core.test.ts": 1.2,
	"test/audit_ingest.test.ts": 1.2,
	"test/stream_bind_write_path.test.ts": 1.1,
	"test/stream_core_queries.test.ts": 1.1,
	"test/dispatch_launchers.test.ts": 1.1,
	"test/adhoc_frontend_grade.test.ts": 1.1,
	"test/cron_entries.test.ts": 1.1,
	"test/store_registry_tests.test.ts": 1.0,
	"test/toolsmisc_ark_quota.test.ts": 1.0,
	"test/toolsmisc_rules_same_meaning.test.ts": 1.0,
	"test/cron_eval_probe_run.test.ts": 1.0,
	"test/dispatch_hc_transcripts.test.ts": 1.0,
	"test/stream_core_views2.test.ts": 0.9,
	"test/toolsmisc_rules_recur.test.ts": 0.9,
	"test/adhoc_stream_port.test.ts": 0.9,
	"test/config_cli.test.ts": 0.9,
	"test/dispatch_landing_port.test.ts": 0.9,
	"test/dispatch_pending_migration.test.ts": 0.9,
	"test/hookd_served_keys.test.ts": 0.9,
	"test/audit_countcheck.test.ts": 0.9,
	"test/registry_enum_tables.test.ts": 0.8,
	"test/stop_decide_reviewer.test.ts": 0.8,
	"test/store_registry_models.test.ts": 0.8,
	"test/store_registry_roles.test.ts": 0.8,
	"test/store_rules.test.ts": 0.8,
	"test/stream_core_rows.test.ts": 0.8,
	"test/testpool_python_scan_fallback.test.ts": 0.8,
	"test/cron_eval_trigger_launch.test.ts": 0.8,
	"test/cron_heartbeat_sweep.test.ts": 0.8,
	"test/dispatch_is_main.test.ts": 0.8,
	"test/audit_gate.test.ts": 0.8,
	"test/audit_verify.test.ts": 0.8,
	"test/metrics_flow.test.ts": 0.7,
	"test/render_products_missing_cmd.test.ts": 0.7,
	"test/store_registry_prompts.test.ts": 0.7,
	"test/dispatch_reconcile.test.ts": 0.7,
	"test/audit_aggregate.test.ts": 0.7,
	"test/audit_patrol.test.ts": 0.7,
	"test/main_module.test.ts": 0.6,
	"test/session_hook_gate.test.ts": 0.6,
	"test/store_reader.test.ts": 0.6,
	"test/stream_core_provenance.test.ts": 0.6,
	"test/dispatch_hc_tokens.test.ts": 0.6,
	"test/audit_evidence.test.ts": 0.6,
	"test/audit_split.test.ts": 0.6,
	"test/check_identifiers.test.ts": 0.6,
	"test/registry_config_drift.test.ts": 0.5,
	"test/registry_pools.test.ts": 0.5,
	"test/store_export.test.ts": 0.5,
	"test/store_mirror.test.ts": 0.5,
	"test/stream_views_stamp.test.ts": 0.5,
	"test/suite_policy.test.ts": 0.5,
	"test/suite_profile.test.ts": 0.5,
	"test/config.test.ts": 0.5,
	"test/config_loader_readers.test.ts": 0.5,
	"test/cron_eval_judge.test.ts": 0.5,
	"test/dispatch_gates_reconcile.test.ts": 0.5,
	"test/dispatch_reconcile_absent_roots.test.ts": 0.5,
	"test/cron_eval_trial_0290.test.ts": 0.5,
	"test/python_literal.test.ts": 0.4,
	"test/registry_hook_drift.test.ts": 0.4,
	"test/registry_tables.test.ts": 0.4,
	"test/store_registry_tx.test.ts": 0.4,
	"test/store_runlog.test.ts": 0.4,
	"test/stream_launcher.test.ts": 0.4,
	"test/toolsmisc_judgement_index_citations.test.ts": 0.4,
	"test/toolsmisc_send_email.test.ts": 0.4,
	"test/config_test_pool_remote_red.test.ts": 0.4,
	"test/dispatch_handoff.test.ts": 0.4,
	"test/dispatch_status_hook_permission.test.ts": 0.4,
	"test/order_lint_new_test_rows.test.ts": 0.3,
	"test/python_text.test.ts": 0.3,
	"test/stream_aq_segments.test.ts": 0.3,
	"test/stream_bind_write.test.ts": 0.3,
	"test/config_loader_rendered.test.ts": 0.3,
	"test/core_transcript_index.test.ts": 0.3,
	"test/cron_heartbeat_candidates.test.ts": 0.3,
	"test/cron_judgement_probe.test.ts": 0.3,
	"test/dispatch_hc_budget.test.ts": 0.3,
	"test/dispatch_hc_pricing.test.ts": 0.3,
	"test/dispatch_hc_probes.test.ts": 0.3,
	"test/dispatch_hc_report_costs.test.ts": 0.3,
	"test/glob.test.ts": 0.3,
	"test/stream_parity.test.ts": 0.2,
};
// biome-ignore format: a copied table
const T72_REMOTE: Record<string, number> = {
	"test/land_preflight.test.ts": 97.5,
	"test/land.test.ts": 75.0,
	"test/stream_order_local.test.ts": 26.7,
	"test/land_base.test.ts": 15.2,
	"test/dispatch_peer_entry.test.ts": 7.6,
	"test/local_suite.test.ts": 6.5,
	"test/store_registry_proposals.test.ts": 6.0,
	"test/stream_core_store.test.ts": 4.4,
	"test/dispatch_peer_pending.test.ts": 4.2,
	"test/dispatch_peer_cli_gates.test.ts": 4.1,
	"test/harness_cost.test.ts": 3.9,
	"test/dispatch_brief.test.ts": 3.7,
	"test/reclaim.test.ts": 3.7,
	"test/stream_pending.test.ts": 3.3,
	"test/dispatch_supervise_transcript.test.ts": 3.2,
	"test/dispatch_symdiff.test.ts": 3.0,
	"test/stream_core_views.test.ts": 2.8,
	"test/dispatch_overlap_reads.test.ts": 2.7,
	"test/dispatch_python_bridge.test.ts": 2.6,
	"test/dispatch_projection_check.test.ts": 2.5,
	"test/stream_hints_async.test.ts": 2.4,
	"test/suite_drift_cache.test.ts": 2.4,
	"test/stream_bind_write_path.test.ts": 2.3,
	"test/dispatch_common.test.ts": 2.2,
	"test/dispatch_peer_entry_c.test.ts": 2.2,
	"test/dispatch_gates.test.ts": 2.1,
	"test/dispatch_supervise_verify.test.ts": 2.1,
	"test/dispatch_claim_check.test.ts": 2.0,
	"test/land_fixtures.test.ts": 2.0,
	"test/land_orders_merged_base.test.ts": 2.0,
	"test/remote_fallback.test.ts": 2.0,
	"test/stream_views_git_cache.test.ts": 2.0,
	"test/toolsmisc_rules_refs.test.ts": 2.0,
	"test/ledger_round.test.ts": 1.9,
	"test/cron_judgement_cycle.test.ts": 1.8,
	"test/dispatch_brief_runtime.test.ts": 1.8,
	"test/toolsmisc_runtime_sparse.test.ts": 1.8,
	"test/cron_eval_candidate.test.ts": 1.7,
	"test/cron_eval_on_deploy.test.ts": 1.7,
	"test/registry_prompt_pool.test.ts": 1.7,
	"test/dispatch_hc_daily.test.ts": 1.6,
	"test/dispatch_hc_probes.test.ts": 1.6,
	"test/json_reader_rule.test.ts": 1.6,
	"test/dispatch_handoff.test.ts": 1.5,
	"test/ledger_cli.test.ts": 1.5,
	"test/ledger_record.test.ts": 1.5,
	"test/registry_tools.test.ts": 1.5,
	"test/toolsmisc_rules_provenance.test.ts": 1.5,
	"test/toolsmisc_rules_recur.test.ts": 1.5,
	"test/registry_tests_cli.test.ts": 1.4,
	"test/store_reader.test.ts": 1.4,
	"test/suite_ledger.test.ts": 1.4,
	"test/cron_eval_select_probes.test.ts": 1.3,
	"test/land_fixtures_isolation.test.ts": 1.3,
	"test/land_gates_cross_library.test.ts": 1.3,
	"test/toolsmisc_memory_retire.test.ts": 1.3,
	"test/toolsmisc_model_call.test.ts": 1.3,
	"test/stream_launcher.test.ts": 1.2,
	"test/adhoc_kind_table.test.ts": 1.1,
	"test/core_transcript_index.test.ts": 1.1,
	"test/stream_hooks_path.test.ts": 1.1,
	"test/suite_profile.test.ts": 1.1,
	"test/dispatch_hc_budget.test.ts": 1.0,
	"test/suite_policy.test.ts": 1.0,
	"test/toolsmisc_repo_root.test.ts": 1.0,
	"test/dispatch_hc_report_costs.test.ts": 0.8,
};
const T72_STEPS = Object.keys(T72_LOCAL).map((label) => [label, false] as [string, boolean]);
const LOCAL_SIX: Runner = { name: "local", slots: 6, speed: 1, local: true };
const remotes = (n: number): Runner[] =>
	Array.from({ length: n }, (_, i) => ({ name: `remote:i-${i + 1}`, slots: 2, speed: 1 }));
const historyOf = (rs: readonly Runner[]) => Object.fromEntries(rs.map((r) => [r.name, T72_REMOTE]));

const ROUTER_URL = new URL("../src/testpool/router.ts", import.meta.url).href;
type FleetRunners = (local: Runner, remotes: readonly Runner[]) => Runner[];

test("N=1: the fleet's runners give the same plan and the same printed lines as the one-remote runners", async () => {
	const { fleetRunners } = (await import(ROUTER_URL)) as { fleetRunners: FleetRunners };
	const one = remotes(1);
	const before = route(T72_STEPS, [LOCAL_SIX, ...one], T72_LOCAL, false, historyOf(one));
	const fleet = route(T72_STEPS, fleetRunners(LOCAL_SIX, one), T72_LOCAL, false, historyOf(one));
	assert.deepEqual(fleet, before);
	assert.deepEqual(table(fleet), table(before));
});

test("N=3 on the real ledger readings predicts a makespan at least 30% under N=1, one router line per machine", async () => {
	const { fleetRunners } = (await import(ROUTER_URL)) as { fleetRunners: FleetRunners };
	const plan = (n: number) =>
		route(T72_STEPS, fleetRunners(LOCAL_SIX, remotes(n)), T72_LOCAL, false, historyOf(remotes(n)));
	const one = plan(1);
	const three = plan(3);
	assert.ok(three.makespan <= 0.7 * one.makespan, `N=1 ${one.makespan} s, N=3 ${three.makespan} s`);
	const lines = table(three);
	for (const name of ["local", "remote:i-1", "remote:i-2", "remote:i-3"])
		assert.equal(lines.filter((l) => l.startsWith(`router: ${name}: `)).length, 1, lines.join("\n"));
	assert.ok(
		lines.some((l) => l.startsWith("router: remote:i-3: ") && l.includes(" 2 slot(s)")),
		lines.join("\n"),
	);
});

// t72 through runSuiteSteps: two remote members; the second one's batch is unreachable, so its share runs here and
// the suite is not red; the first member's steps stay on it.
test("runSuiteSteps with two remote members sends each its share and runs an unreachable member's share here", async () => {
	const r = setupRepo();
	const said: string[] = [];
	const restoreHooks = withHooks({ say: (line) => said.push(line) });
	const cfg = { enabled: true, fallback: "local", local_only: [] };
	const m1 = { ...cfg, task: null };
	const m2 = { ...cfg, task: "landing-2" };
	const sent: Record<string, string[]> = {};
	const restoreRemote = setRemote({
		loadCfg: () => cfg,
		runner: async () => "remote",
		members: () => [m1, m2],
		effectiveJobs: async () => 1,
		runSteps: async (_wt, steps, c) => {
			const who = (c as unknown as { task: string | null }).task ?? "landing";
			sent[who] = steps.map(([label]) => label);
			if (who === "landing-2") throw new RemoteUnreachable("fixture: landing-2 gone");
			return Object.fromEntries(
				steps.map(([label]) => [label, { ok: true, line: `${label}: ok`, elapsed: 1, tail: ["Ran 1 tests"] }]),
			);
		},
		runnerName: (c) => `remote:${(c as unknown as { task: string | null }).task ?? "landing"}`,
		onRented: async (_c, run) => run(),
	});
	const before = { ...suiteSeams };
	Object.assign(suiteSeams, { remoteCfg: () => cfg });
	let result: Awaited<ReturnType<typeof runSuiteSteps>>;
	try {
		const ledgerDir = r.env.CHECK_LEDGER_DIR ?? "";
		mkdirSync(ledgerDir, { recursive: true });
		writeFileSync(join(ledgerDir, "checks.jsonl"), "");
		r.branch("b", {
			"tools/test_a.py": STEP("a"),
			"tools/test_b.py": STEP("b"),
			"tools/test_c.py": STEP("c"),
			"adhoc_jobs/config/tests.tsv": TSV_ROW("a") + TSV_ROW("b") + TSV_ROW("c"),
		});
		sh(r.d, "checkout", "-q", "b");
		result = await runSuiteSteps(r.d, r.d, "main", "b", opts({ jobs: 1 }), null);
	} finally {
		Object.assign(suiteSeams, before);
		restoreRemote();
		restoreHooks();
		r.cleanup();
	}
	assert.deepEqual(result.failed, [], said.join("\n"));
	assert.ok((sent.landing ?? []).length >= 1 && (sent["landing-2"] ?? []).length >= 1, JSON.stringify(sent));
	for (const label of sent["landing-2"] ?? [])
		assert.ok(
			said.some((l) => l.includes(label) && l.endsWith("[runner local]")),
			said.join("\n"),
		);
	for (const label of sent.landing ?? [])
		assert.ok(
			said.some((l) => l.includes(label) && l.endsWith("[runner remote:landing]")),
			said.join("\n"),
		);
	for (const name of ["remote:landing", "remote:landing-2"])
		assert.equal(said.filter((l) => l.startsWith(`router: ${name}: `)).length, 1, said.join("\n"));
});

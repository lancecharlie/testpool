import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { remoteInstanceMain } from "../src/cli/remote_instance.ts";
import { parseJsonText, pythonKeys } from "../src/core/python_text.ts";
import {
	Aws,
	AwsError,
	BOOT_COOLDOWN_S,
	checkTask,
	defaultInterfaceOf,
	describe,
	down,
	egressLookupArgs,
	epochOf,
	expire,
	familyOf,
	IN_USE_CEILING_MINUTES,
	type InstanceCfg,
	instanceHooks,
	instanceLines,
	instanceSeams,
	ipv4InCidr,
	isoOfEpoch,
	logUsage,
	monthFloor,
	monthMinutes,
	publicIpv4,
	type RunResult,
	readBootFailure,
	readInstanceState,
	reapExpired,
	runners,
	type State,
	scheduleExpiry,
	ssh22Cidrs,
	tasksWithState,
	type UpOptions,
	up,
	usageUsd,
	vcpusOf,
	waitSsh,
	writeBootFailure,
	writeInstanceState,
} from "../src/remote/instance.ts";
import { loadRemoteCfg, remoteBackend, type SuiteCfg } from "../src/remote/suite.ts";

// tools/test_remote_instance.py. In-process, `aws` and `ssh` are answered by riFakeRun through instanceHooks.run, on a
// fake monotonic clock that the sleeps and ssh timeouts advance: no test here waits on a real process or network. The
// same fake cloud also exists as `aws`/`ssh` executables on PATH (scratch state under a temp dir, shared files), used by
// the two arms that cross the real process boundary: two concurrent `up` processes, and the detached expiry watcher.
// Python's mock.patch becomes the exported seams, saved and restored per test.

const RI_FAKE_AWS = String.raw`#!/usr/bin/env python3
import json, os, sys
d = os.environ["FAKE_AWS_DIR"]
args = sys.argv[1:]
open(d + "/log.jsonl", "a").write(json.dumps(args) + "\n")
sp = d + "/state.json"
st = json.load(open(sp)) if os.path.exists(sp) else {"n": 0, "inst": {}}
def save(): json.dump(st, open(sp, "w"))
if args[:2] == ["ssm", "get-parameter"]:
    print("ami-fake")
elif args[:2] == ["ec2", "describe-instances"]:
    want = [a for a in args if a.startswith("Name=instance-state-name")][0].split("Values=")[1].split(",")
    tagged = dict(a[len("Name=tag:"):].split(",Values=") for a in args if a.startswith("Name=tag:"))
    ins = [{"InstanceId": i, "PublicIpAddress": "203.0.113.%d" % v["n"], "State": {"Name": v["state"]}, "LaunchTime": "2026-10-21T12:00:00+00:00",
            "InstanceType": v.get("type", "c7i-flex.large"), "Tags": [{"Key": k, "Value": x} for k, x in v.get("tags", {}).items()]}
           for i, v in st["inst"].items() if v["state"] in want and all(v.get("tags", {}).get(k) == x for k, x in tagged.items())]
    print(json.dumps({"Reservations": [{"Instances": ins}] if ins else []}))
elif args[:2] == ["ec2", "run-instances"]:
    if "--instance-market-options" in args and os.environ.get("FAKE_AWS_SCP_DENY"):
        sys.stderr.write("An error occurred (UnauthorizedOperation): explicit deny in a service control policy: DenySpotMarketType\n")
        sys.exit(254)
    st["n"] += 1
    iid = "i-fake%d" % st["n"]
    spec = args[args.index("--tag-specifications") + 1]
    tags = dict(t.split(",Value=") for t in [x.strip("{}") .replace("Key=", "", 1) for x in spec.split("Tags=[")[1].rstrip("]").split("},{")])
    st["inst"][iid] = {"n": st["n"], "state": "running", "tags": tags, "type": args[args.index("--instance-type") + 1]}
    save()
    print(json.dumps({"Instances": [{"InstanceId": iid}]}))
elif args[:2] == ["ec2", "terminate-instances"]:
    for i in args[args.index("--instance-ids") + 1:]:
        if i in st["inst"]:
            st["inst"][i]["state"] = "terminated"
    save()
elif args[:2] == ["ec2", "wait"]:
    pass
elif args[:2] == ["service-quotas", "get-service-quota"]:
    if os.environ.get("FAKE_AWS_QUOTA_DENY"):
        sys.stderr.write("AccessDenied\n")
        sys.exit(254)
    print(os.environ.get("FAKE_AWS_QUOTA", "16.0"))
`;

const RI_FAKE_SSH = `#!/bin/sh
[ -n "$FAKE_SSH_FAIL" ] && { echo "ssh: connect to host: Connection timed out" >&2; exit 255; }
if [ -n "$FAKE_SSH_NOREADY" ]; then
    case "$*" in
        *"test -f"*) exit 1 ;;
        *) echo "ls: cannot access '/home/suite/.ready'"; echo "E: Could not get lock /var/lib/dpkg/lock-frontend"; exit 0 ;;
    esac
fi
exit 0
`;

// The in-process twin of RI_FAKE_AWS / RI_FAKE_SSH: same files (log.jsonl, state.json), same environment switches.
// FAKE_SSH_HANG is the dead network: every ssh call runs into its timeout, which only advances the fake clock.
interface RiFakeInst {
	n: number;
	state: string;
	tags?: Record<string, string>;
	type?: string;
}

function riFakeAws(dir: string, args: readonly string[]): RunResult {
	appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(args)}\n`);
	const sp = join(dir, "state.json");
	const st = existsSync(sp)
		? (parseJsonText(readFileSync(sp, "utf8")) as { n: number; inst: Record<string, RiFakeInst> })
		: { n: 0, inst: {} as Record<string, RiFakeInst> };
	const sgNow = (): string[] =>
		(st as { sg?: string[] }).sg ?? (process.env.FAKE_SG_CIDRS ?? "0.0.0.0/0").split(",").filter(Boolean);
	const save = () => writeFileSync(sp, JSON.stringify(st));
	const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "" });
	const head = `${args[0]} ${args[1]}`;
	if (head === "ssm get-parameter") return ok("ami-fake\n");
	if (head === "ec2 describe-instances") {
		const want =
			(args.find((a) => a.startsWith("Name=instance-state-name")) ?? "").split("Values=")[1]?.split(",") ?? [];
		const tagged = args
			.filter((a) => a.startsWith("Name=tag:"))
			.map((a) => a.slice("Name=tag:".length).split(",Values=") as [string, string]);
		const ins = Object.entries(st.inst)
			.filter(([, v]) => want.includes(v.state) && tagged.every(([k, x]) => v.tags?.[k] === x))
			.map(([i, v]) => ({
				InstanceId: i,
				PublicIpAddress: `203.0.113.${v.n}`,
				State: { Name: v.state },
				LaunchTime: "2026-10-21T12:00:00+00:00",
				InstanceType: v.type ?? "c7i-flex.large",
				Tags: Object.entries(v.tags ?? {}).map(([Key, Value]) => ({ Key, Value })),
			}));
		return ok(`${JSON.stringify({ Reservations: ins.length ? [{ Instances: ins }] : [] })}\n`);
	}
	if (head === "ec2 run-instances") {
		if (args.includes("--instance-market-options") && process.env.FAKE_AWS_SCP_DENY)
			return {
				status: 254,
				stdout: "",
				stderr:
					"An error occurred (UnauthorizedOperation): explicit deny in a service control policy: DenySpotMarketType\n",
			};
		st.n += 1;
		const iid = `i-fake${st.n}`;
		const spec = args[args.indexOf("--tag-specifications") + 1] ?? "";
		const tags = Object.fromEntries(
			(spec.split("Tags=[")[1] ?? "")
				.replace(/\]$/, "")
				.split("},{")
				.map((x) =>
					x
						.replace(/^\{+|\}+$/g, "")
						.replace("Key=", "")
						.split(",Value="),
				),
		);
		st.inst[iid] = { n: st.n, state: "running", tags, type: args[args.indexOf("--instance-type") + 1] };
		save();
		return ok(`${JSON.stringify({ Instances: [{ InstanceId: iid }] })}\n`);
	}
	if (head === "ec2 terminate-instances") {
		for (const i of args.slice(args.indexOf("--instance-ids") + 1)) {
			const v = st.inst[i];
			if (v) v.state = "terminated";
		}
		save();
		return ok();
	}
	if (head === "ec2 wait") return ok();
	if (head === "ec2 describe-security-groups") {
		if (process.env.FAKE_SG_DENY) return { status: 254, stdout: "", stderr: "UnauthorizedOperation\n" };
		const ranges = sgNow();
		const perm: Record<string, unknown> = {
			IpProtocol: "tcp",
			FromPort: 22,
			ToPort: 22,
			IpRanges: ranges.map((CidrIp) => ({ CidrIp })),
		};
		if (process.env.FAKE_SG_SOURCE === "PrefixListIds") perm.PrefixListIds = [{ PrefixListId: "pl-1" }];
		if (process.env.FAKE_SG_SOURCE === "UserIdGroupPairs") perm.UserIdGroupPairs = [{ GroupId: "sg-2" }];
		return ok(`${JSON.stringify({ SecurityGroups: [{ GroupId: "sg-1", IpPermissions: [perm] }] })}\n`);
	}
	if (head === "ec2 authorize-security-group-ingress" || head === "ec2 revoke-security-group-ingress") {
		if (process.env.FAKE_SG_AUTH_DUP && head.includes("authorize")) {
			const c = args[args.indexOf("--cidr") + 1] ?? "";
			(st as { sg?: string[] }).sg = [...sgNow(), c]; // the other up's rule landed first
			save();
			return {
				status: 254,
				stdout: "",
				stderr: `An error occurred (InvalidPermission.Duplicate) when calling the AuthorizeSecurityGroupIngress operation: the specified rule "peer: ${c}, TCP, from port: 22, to port: 22, ALLOW" already exists\n`,
			};
		}
		if (process.env.FAKE_SG_AUTH_DENY && head.includes("authorize"))
			return {
				status: 254,
				stdout: "",
				stderr:
					"An error occurred (UnauthorizedOperation) when calling the AuthorizeSecurityGroupIngress operation\n",
			};
		if (process.env.FAKE_SG_REVOKE_DENY && head.includes("revoke"))
			return {
				status: 254,
				stdout: "",
				stderr: "An error occurred (UnauthorizedOperation) when calling the RevokeSecurityGroupIngress operation\n",
			};
		const c = args[args.indexOf("--cidr") + 1] ?? "";
		const cur = sgNow();
		(st as { sg?: string[] }).sg = head.includes("authorize") ? [...cur, c] : cur.filter((x) => x !== c);
		save();
		return ok();
	}
	if (head === "service-quotas get-service-quota") {
		if (process.env.FAKE_AWS_QUOTA_DENY) return { status: 254, stdout: "", stderr: "AccessDenied\n" };
		return ok(`${process.env.FAKE_AWS_QUOTA ?? "16.0"}\n`);
	}
	return ok();
}

function riFakeSsh(args: readonly string[], timeoutMs: number | undefined, clock: { t: number }): RunResult {
	if (process.env.FAKE_SSH_HANG) {
		clock.t += (timeoutMs ?? 0) / 1000;
		return {
			status: null,
			stdout: "",
			stderr: "",
			error: Object.assign(new Error("spawnSync ssh ETIMEDOUT"), { code: "ETIMEDOUT" }),
		};
	}
	const failIp = process.env.FAKE_SSH_FAIL_IP;
	if (failIp && args.some((a) => a === failIp || a.endsWith(`@${failIp}`)))
		return { status: 255, stdout: "", stderr: "ssh: connect to host: Connection timed out\n" };
	if (process.env.FAKE_SSH_FAIL)
		return { status: 255, stdout: "", stderr: "ssh: connect to host: Connection timed out\n" };
	if (process.env.FAKE_SSH_NOREADY) {
		if (args.join(" ").includes("test -f")) return { status: 1, stdout: "", stderr: "" };
		return {
			status: 0,
			stdout: "ls: cannot access '/home/suite/.ready'\nE: Could not get lock /var/lib/dpkg/lock-frontend\n",
			stderr: "",
		};
	}
	return { status: 0, stdout: "", stderr: "" };
}

const riFakeRun =
	(dir: string, clock: { t: number }) =>
	(cmd: string, args: readonly string[], timeoutMs?: number): RunResult => {
		if (cmd === "ssh") return riFakeSsh(args, timeoutMs, clock);
		if (cmd === process.env.REMOTE_SUITE_AWS) return riFakeAws(dir, args);
		throw new Error(`riFakeRun: unexpected process ${cmd}`);
	};

const RI_ENV_KEYS = [
	"FAKE_AWS_DIR",
	"REMOTE_SUITE_AWS",
	"REMOTE_SUITE_STATE_DIR",
	"PATH",
	"FAKE_AWS_SCP_DENY",
	"FAKE_SSH_FAIL",
	"FAKE_SSH_FAIL_IP",
	"FAKE_SSH_NOREADY",
	"FAKE_SSH_HANG",
	"FAKE_AWS_QUOTA",
	"FAKE_AWS_QUOTA_DENY",
	"REMOTE_SUITE_CFG",
	"FAKE_SG_CIDRS",
	"FAKE_SG_DENY",
	"FAKE_SG_SOURCE",
	"FAKE_EGRESS_IP",
	"FAKE_SG_AUTH_DENY",
	"FAKE_SG_AUTH_DUP",
	"FAKE_SG_REVOKE_DENY",
	"REMOTE_SUITE_PUBLIC_IP",
];
const RI_INSTANCE_URL = new URL("../src/remote/instance.ts", import.meta.url).href;

const riNoSleep = (_s: number): void => {};

function riAwsCfg(extra: Record<string, unknown> = {}): InstanceCfg {
	return {
		user: "suite",
		host: "auto",
		fallback: "local",
		aws: {
			profile: "suite-cli",
			region: "eu-north-1",
			instance_type: "c7i-flex.large",
			on_demand: true,
			keep_minutes: 90,
			security_group: "sg-1",
			key_name: "suite",
			tag: "purpose=suite",
			...extra,
		},
	};
}

function riNeed<T>(v: T | null | undefined, what = "value"): T {
	assert.ok(v !== null && v !== undefined, `${what} is missing`);
	return v;
}

interface RiFake {
	dir: string;
	cfg: InstanceCfg;
	popens: (readonly string[])[];
	prints: string[];
	errs: string[];
	calls: (...prefix: string[]) => string[][];
	up: (o?: UpOptions & { realWatcher?: boolean }) => State;
	addForeign: (itype?: string, state?: string) => void;
	usage: () => Record<string, unknown>[];
	state: (task?: string | null) => State;
}

// Fresh fake cloud per test; env, hooks and seams are saved before and restored after.
function riWithFake(body: (f: RiFake) => void | Promise<void>): () => Promise<void> {
	return async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "remote-instance-")));
		const savedEnv = new Map<string, string | undefined>(RI_ENV_KEYS.map((k) => [k, process.env[k]]));
		const savedHooks = { ...instanceHooks };
		const savedSeams = { ...instanceSeams };
		try {
			mkdirSync(join(dir, "bin"));
			for (const [name, text] of [
				["aws", RI_FAKE_AWS],
				["ssh", RI_FAKE_SSH],
			] as const) {
				writeFileSync(join(dir, "bin", name), text);
				chmodSync(join(dir, "bin", name), 0o755);
			}
			writeFileSync(join(dir, "key.pub"), "ssh-ed25519 AAAATESTKEY suite\n");
			for (const k of RI_ENV_KEYS) Reflect.deleteProperty(process.env, k);
			process.env.FAKE_AWS_DIR = dir;
			process.env.REMOTE_SUITE_AWS = join(dir, "bin", "aws");
			process.env.REMOTE_SUITE_STATE_DIR = join(dir, "state");
			process.env.PATH = `${join(dir, "bin")}:${savedEnv.get("PATH") ?? ""}`;
			const cfg = riAwsCfg({ public_key: join(dir, "key.pub") });
			const popens: (readonly string[])[] = [];
			const prints: string[] = [];
			const errs: string[] = [];
			const clock = { t: 1000 };
			instanceHooks.monotonic = () => clock.t;
			instanceHooks.sleep = (sec) => {
				clock.t += sec;
			};
			instanceHooks.run = riFakeRun(dir, clock);
			instanceHooks.egressIp = () =>
				process.env.FAKE_EGRESS_IP === "" ? null : (process.env.FAKE_EGRESS_IP ?? "198.51.100.7");
			instanceHooks.egressProbe = () => ({ ip: instanceHooks.egressIp(), by: "address" });
			instanceHooks.print = (l) => {
				prints.push(l);
			};
			instanceHooks.printErr = (l) => {
				errs.push(l);
			};
			instanceHooks.spawnWatcher = (argv) => {
				popens.push(argv);
			};
			const f: RiFake = {
				dir,
				cfg,
				popens,
				prints,
				errs,
				calls: (...prefix) => {
					const p = join(dir, "log.jsonl");
					const rows = existsSync(p)
						? readFileSync(p, "utf8")
								.split("\n")
								.filter(Boolean)
								.map((l) => parseJsonText(l) as string[])
						: [];
					return rows.filter((r) => prefix.every((x, i) => r[i] === x));
				},
				up: (o = {}) => {
					if (o.realWatcher) instanceHooks.spawnWatcher = savedHooks.spawnWatcher;
					return riNeed(up(cfg, { waitS: 5, ...o }), "up result");
				},
				addForeign: (itype = "c7i-flex.large", state = "running") => {
					const sp = join(dir, "state.json");
					const st = existsSync(sp)
						? (parseJsonText(readFileSync(sp, "utf8")) as { n: number; inst: Record<string, unknown> })
						: { n: 0, inst: {} };
					st.n += 1;
					st.inst[`i-foreign${st.n}`] = { n: st.n, state, tags: {}, type: itype };
					writeFileSync(sp, JSON.stringify(st));
				},
				usage: () =>
					readFileSync(join(dir, "state/usage.jsonl"), "utf8")
						.split("\n")
						.filter(Boolean)
						.map((l) => parseJsonText(l) as Record<string, unknown>),
				state: (task) => riNeed(readInstanceState(task), `state ${task ?? "landing"}`),
			};
			await body(f);
		} finally {
			Object.assign(instanceHooks, savedHooks);
			Object.assign(instanceSeams, savedSeams);
			for (const [k, v] of savedEnv) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

const riFirstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";

function riThrows(fn: () => unknown, msg?: RegExp): AwsError {
	try {
		fn();
	} catch (e) {
		assert.ok(e instanceof AwsError, `expected AwsError, got ${String(e)}`);
		if (msg) assert.match(e.message, msg);
		return e;
	}
	return assert.fail("expected AwsError, nothing thrown");
}

// ---------------------------------------------------------------- Lifecycle

test(
	"Lifecycle: up is idempotent when a tagged instance runs",
	riWithFake((f) => {
		const first = f.up();
		const second = f.up();
		assert.equal(first.id, second.id);
		assert.equal(f.calls("ec2", "run-instances").length, 1);
		assert.equal(f.state().id, first.id);
		assert.notEqual(f.state().deadline, null); // a claim's bound (t46), not null
	}),
);

test(
	"Lifecycle: down terminates, waits and clears instance.json",
	riWithFake((f) => {
		const iid = f.up().id;
		assert.ok(existsSync(join(f.dir, "state/instance.json")));
		assert.deepEqual(down(f.cfg), [iid]);
		assert.ok(!existsSync(join(f.dir, "state/instance.json")));
		assert.equal(f.calls("ec2", "terminate-instances")[0]?.[3], iid);
		assert.equal(f.calls("ec2", "wait", "instance-terminated").length, 1);
		assert.deepEqual(
			f.usage().map((r) => r.event),
			["up", "down"],
		);
		assert.deepEqual(down(f.cfg), []); // nothing left: a second down is quiet, not an error
	}),
);

test(
	"Lifecycle: remote.node_version exports SUITE_NODE ahead of setup.sh",
	riWithFake((f) => {
		f.cfg.node_version = 26;
		f.up();
		const run = riNeed(f.calls("ec2", "run-instances")[0]);
		const ud = riNeed(run[run.indexOf("--user-data") + 1]);
		const head = ud.split("\n").slice(0, 4);
		assert.ok(head.includes("export SUITE_NODE=26"), head.join("|"));
	}),
);

for (const bad of ["26; rm -rf /", "abc"]) {
	test(
		`Lifecycle: remote.node_version ${JSON.stringify(bad)} is not an integer, so no SUITE_NODE and a note`,
		riWithFake((f) => {
			f.cfg.node_version = bad;
			f.up();
			const run = riNeed(f.calls("ec2", "run-instances")[0]);
			const ud = riNeed(run[run.indexOf("--user-data") + 1]);
			assert.ok(!ud.includes("export SUITE_NODE"), ud.split("\n").slice(0, 4).join("|")); // setup.sh itself reads ${SUITE_NODE:-}, so only the export counts
			assert.ok(!ud.includes("rm -rf"));
			assert.ok(
				f.prints.some((l) => l.includes("not an integer major")),
				f.prints.join("|"),
			);
		}),
	);
}

test(
	"Lifecycle: user data installs uv, python 3.14 and the suite user",
	riWithFake((f) => {
		f.up();
		const run = riNeed(f.calls("ec2", "run-instances")[0]);
		const ud = riNeed(run[run.indexOf("--user-data") + 1]);
		assert.ok(ud.includes("export SUITE_PUBKEY='ssh-ed25519 AAAATESTKEY suite'"));
		assert.ok(ud.includes("export SUITE_PYTHON=3.14"));
		assert.ok(!ud.includes("export SUITE_NODE")); // remote.node_version unset: no node install, as before
		assert.ok(ud.includes("astral.sh/uv"));
		assert.ok(ud.includes("uv python install"));
		assert.ok(ud.includes("useradd"));
		assert.ok(ud.includes("/home/suite/.ready"));
		assert.ok(ud.startsWith("#!/bin/sh\n") && ud.split("#!/").length - 1 === 1);
		assert.ok(run.includes("ami-fake"));
		assert.ok(run.includes("ResourceType=instance,Tags=[{Key=purpose,Value=suite},{Key=task,Value=landing}]")); // the landing machine is task=landing since tasks exist
	}),
);

test(
	"Lifecycle: on_demand false passes spot options and true does not",
	riWithFake((f) => {
		f.up();
		assert.ok(!riNeed(f.calls("ec2", "run-instances")[0]).includes("--instance-market-options"));
		down(f.cfg);
		const spot = riAwsCfg({ on_demand: false, public_key: join(f.dir, "key.pub") });
		up(spot, { waitS: 5, sleep: riNoSleep });
		assert.ok(riNeed(f.calls("ec2", "run-instances")[1]).includes("--instance-market-options"));
		down(spot);
		process.env.FAKE_AWS_SCP_DENY = "1";
		riThrows(() => up(spot, { waitS: 5, sleep: riNoSleep }), /DenySpotMarketType/); // the denial is printed as it came
		assert.equal(readInstanceState(), null);
	}),
);

test(
	"Lifecycle: an instance that never answers ssh is terminated and reported",
	riWithFake((f) => {
		process.env.FAKE_SSH_FAIL = "1";
		riThrows(() => up(f.cfg, { waitS: 0, sleep: riNoSleep }), /terminated/);
		assert.equal(f.calls("ec2", "terminate-instances").length, 1);
		assert.equal(readInstanceState(), null);
	}),
);

test(
	"Lifecycle: after a failed boot the next up inside the cooldown rents nothing", // arm boot_failure_cooldown
	riWithFake((f) => {
		process.env.FAKE_SSH_FAIL = "1";
		riThrows(() => up(f.cfg, { waitS: 0, sleep: riNoSleep }));
		const runs = f.calls("ec2", "run-instances").length;
		const e = riThrows(() => up(f.cfg, { waitS: 0, sleep: riNoSleep }));
		const first = riFirstLine(e);
		assert.ok(first.includes("not starting another"));
		assert.ok(first.includes("not ready after")); // the cause of the first failure travels in the message the landing prints
		assert.equal(f.calls("ec2", "run-instances").length, runs);
	}),
);

test(
	"Lifecycle: a failing cooldown note does not stop the machine being terminated or hide the error", // arm boot_failure_note_write_fails
	riWithFake((f) => {
		process.env.FAKE_SSH_FAIL = "1";
		instanceSeams.writeBootFailure = () => {
			throw new Error("disk full");
		};
		const e = riThrows(() => up(f.cfg, { waitS: 0, sleep: riNoSleep }), /terminated/); // the original AwsError, not the OSError
		assert.equal(f.calls("ec2", "terminate-instances").length, 1); // down() ran although the note could not be written
		assert.ok(e instanceof AwsError);
		assert.ok(f.errs.join("\n").includes("disk full"));
	}),
);

test(
	"Lifecycle: a machine that answers ssh but has no ready file says so and brings the setup log", // arm boot_failure_says_which_half
	riWithFake((f) => {
		process.env.FAKE_SSH_NOREADY = "1";
		const e = riThrows(() => up(f.cfg, { waitS: 0, sleep: riNoSleep }));
		assert.ok(riFirstLine(e).includes("ssh answered")); // the first line is what the landing prints and boot_failed.json keeps
		assert.ok(e.message.includes("Could not get lock"));
		assert.ok(String(riNeed(readBootFailure()).reason).includes("ssh answered"));
	}),
);

test(
	"Lifecycle: ssh that never answers gives up at the wait limit on the clock, not by hanging", // arm dead_network_bounded
	riWithFake((f) => {
		process.env.FAKE_SSH_HANG = "1"; // every ssh call runs into its 30 s timeout; only the fake clock moves
		const t0 = Date.now();
		const e = riThrows(() => f.up({ waitS: 300 }), /not ready after 300 s: ssh did not answer \(timed out\)/);
		assert.ok(riFirstLine(e).includes("terminated"), riFirstLine(e));
		assert.equal(f.calls("ec2", "terminate-instances").length, 1);
		assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms of real time`);
	}),
);

test(
	"Lifecycle: a machine that does not answer ssh says so with the exit code", // arm boot_failure_says_which_half
	riWithFake((f) => {
		process.env.FAKE_SSH_FAIL = "1";
		const e = riThrows(() => up(f.cfg, { waitS: 0, sleep: riNoSleep }));
		const first = riFirstLine(e);
		assert.ok(first.includes("ssh did not answer"));
		assert.ok(first.includes("255"));
		assert.ok(String(riNeed(readBootFailure()).reason).includes("ssh did not answer"));
	}),
);

test(
	"Lifecycle: the cooldown ends and a good boot clears it", // arm boot_failure_cooldown
	riWithFake((f) => {
		writeBootFailure("old", null, Date.now() / 1000 - BOOT_COOLDOWN_S - 5);
		assert.ok(f.up());
		assert.equal(readBootFailure(), null);
	}),
);

test(
	"Lifecycle: dry run prints the commands and runs nothing",
	riWithFake((f) => {
		up(f.cfg, { dry: true });
		down(f.cfg, { dry: true });
		const out = f.prints.join("\n");
		assert.ok(out.includes("+ aws ec2 run-instances"));
		assert.ok(out.includes("<user-data"));
		assert.ok(!out.includes("--instance-market-options"));
		assert.deepEqual(f.calls(), []);
	}),
);

// ---------------------------------------------------------------- Tasks (an internal ruling)

test(
	"Tasks: two tasks start two machines with separate state",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" });
		const b = f.up({ task: "beta" });
		assert.notEqual(a.id, b.id);
		assert.equal(f.calls("ec2", "run-instances").length, 2);
		assert.equal(f.state("alpha").id, a.id);
		assert.equal(f.state("beta").id, b.id);
		assert.ok(
			existsSync(join(f.dir, "state/alpha/instance.json")) && existsSync(join(f.dir, "state/beta/instance.json")),
		);
		assert.equal(readInstanceState(), null, "the landing machine's instance.json stays empty");
		assert.equal(f.up({ task: "alpha" }).id, a.id); // same task again: reuse
		assert.equal(f.calls("ec2", "run-instances").length, 2);
		const tags = f.calls("ec2", "run-instances").map((c) => c[c.indexOf("--tag-specifications") + 1] ?? "");
		assert.ok(tags[0]?.includes("{Key=task,Value=alpha}"));
		assert.ok(tags[1]?.includes("{Key=task,Value=beta}"));
	}),
);

test(
	"Tasks: down task destroys only that machine",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" }).id;
		const b = f.up({ task: "beta" }).id;
		const land = f.up().id;
		assert.deepEqual(down(f.cfg, { task: "alpha" }), [a]);
		assert.equal(readInstanceState("alpha"), null);
		assert.equal(f.state("beta").id, b);
		const ids = (every: boolean) =>
			describe(new Aws(riNeed(f.cfg.aws)), undefined, undefined, every)
				.map((i) => i.id)
				.sort();
		assert.deepEqual(ids(true), [b, land].sort());
		assert.deepEqual(down(f.cfg), [land]); // landing down leaves beta too
		assert.deepEqual(ids(true), [b]);
	}),
);

test(
	"Tasks: over the vcpu quota refuses and prints the numbers",
	riWithFake((f) => {
		process.env.FAKE_AWS_QUOTA = "4.0"; // c7i-flex.large is 2 vCPU: two fit, a third does not
		f.up({ task: "a" });
		f.up({ task: "b" });
		riThrows(() => f.up({ task: "c" }), /4 running \+ 2 new = 6 > 4/);
		assert.equal(f.calls("ec2", "run-instances").length, 2);
		assert.equal(readInstanceState("c"), null);
	}),
);

test(
	"Tasks: quota counts every running instance, not only ours",
	riWithFake((f) => {
		process.env.FAKE_AWS_QUOTA = "2.0";
		f.addForeign(); // untagged: only a count of the whole account sees it
		riThrows(() => f.up({ task: "b" }), /2 running \+ 2 new = 4 > 2/);
	}),
);

test(
	"Tasks: quota counts only standard families and lets the exact fit through",
	riWithFake((f) => {
		process.env.FAKE_AWS_QUOTA = "4.0";
		f.addForeign("inf2.xlarge"); // another family's quota: not counted
		f.addForeign("c7i-flex.large"); // 2 counted, 2 + 2 == 4 fits
		assert.equal(familyOf("c7i-flex.large"), "c");
		assert.equal(familyOf("inf2.xlarge"), "inf");
		assert.equal(familyOf(""), "");
		f.up({ task: "a" });
		riThrows(() => f.up({ task: "b" }), /4 running \+ 2 new = 6 > 4/);
	}),
);

test(
	"Tasks: an unreadable quota is said and the start goes on",
	riWithFake((f) => {
		process.env.FAKE_AWS_QUOTA_DENY = "1";
		f.up({ task: "a" });
		assert.ok(f.prints.join("\n").includes("quota unreadable"));
		assert.equal(f.calls("ec2", "run-instances").length, 1);
	}),
);

test(
	"Tasks: usage rows pair up and down per task",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" }).id;
		const b = f.up({ task: "beta" }).id;
		down(f.cfg, { task: "alpha" });
		const rows = f.usage();
		assert.deepEqual(
			rows.map((r) => [r.event, r.task, r.id]),
			[
				["up", "alpha", a],
				["up", "beta", b],
				["down", "alpha", a],
			],
		);
		const first = riNeed(rows[0]);
		assert.equal(first.instance_type, "c7i-flex.large");
		assert.ok("usd_per_hour" in first);
		assert.match(String(first.started_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
	}),
);

test(
	"Tasks: usage_usd sums machine hours and prices from the up rows",
	riWithFake(() => {
		const t0 = riNeed(epochOf("2026-10-22T10:00:00Z"));
		logUsage("up", "i-a", t0, { task: "x", usd_per_hour: 0.5 });
		logUsage("down", "i-a", t0 + 3600, { task: "x" });
		logUsage("up", "i-b", t0, { task: "y", usd_per_hour: null }); // unpriced: hours only
		logUsage("down", "i-b", t0 + 1800, { task: "y" });
		logUsage("up", "i-c", t0 + 7200, { task: "z", usd_per_hour: 1.0 }); // still up at `now`: 30 min
		assert.deepEqual(usageUsd("2026-10-22", t0 + 7200 + 1800), {
			hours: 2.0,
			usd: 1.0,
			unpriced_hours: 0.5,
			bad_rows: 0,
		});
		assert.equal(usageUsd("2026-10-21", t0).hours, 0.0);
	}),
);

test(
	"Tasks: runners lists every tagged machine live",
	riWithFake((f) => {
		assert.deepEqual(runners(null, f.cfg), []);
		const a = f.up({ task: "alpha" }).id;
		const b = f.up({ task: "beta" }).id;
		const got = runners(null, f.cfg);
		assert.deepEqual(
			new Map(got.map((r) => [r.task, [r.id, r.nproc]])),
			new Map([
				["alpha", [a, 2]],
				["beta", [b, 2]],
			]),
		);
		assert.deepEqual(pythonKeys(riNeed(got[0])).sort(), ["id", "ip", "nproc", "task"]);
		assert.deepEqual(
			runners("beta", f.cfg).map((r) => r.id),
			[b],
		);
		down(f.cfg, { task: "alpha" });
		assert.deepEqual(
			runners(null, f.cfg).map((r) => r.id),
			[b],
		);
	}),
);

test("Tasks: bad task names are refused", () => {
	for (const bad of ["a/b", "a b", "a,b", "landing", "", "a=b", ".x"]) riThrows(() => checkTask(bad));
	assert.equal(checkTask("远端多实例"), "远端多实例");
});

test("Tasks: vcpus_of reads the size word", () => {
	assert.deepEqual(["c7i-flex.large", "c7a.xlarge", "c7a.2xlarge", "t3.micro"].map(vcpusOf), [2, 4, 8, 1]);
});

test(
	"Tasks: up reaps the expired machine of another task",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" }).id;
		writeInstanceState({ ...f.state("alpha"), deadline: 100.0 }, "alpha"); // long past; its watcher died with a reboot
		f.up({ task: "beta" });
		assert.equal(readInstanceState("alpha"), null);
		assert.equal(f.calls("ec2", "terminate-instances")[0]?.[3], a);
		assert.deepEqual(tasksWithState(), [null, "beta"]);
	}),
);

test(
	"Tasks: instance lines name every task machine or just the asked one",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" }).id;
		const b = f.up({ task: "beta" }).id;
		const every = instanceLines(f.cfg);
		assert.deepEqual(
			every.slice(0, 2).map((l) => l.split(/\s+/).slice(2, 4)),
			[
				[a, "203.0.113.1"],
				[b, "203.0.113.2"],
			],
		);
		assert.ok(every[0]?.endsWith("task=alpha") && every[1]?.endsWith("task=beta"), every.join("\n"));
		assert.ok(every[2]?.includes("machine-min online"));
		const only = instanceLines({ ...f.cfg, task: "beta" });
		assert.equal(only.length, 3); // instance, month, sg
		assert.ok(only[2]?.startsWith("sg: "), only.join("\n"));
		assert.ok(only[0]?.includes(b));
		assert.equal(instanceLines({ ...f.cfg, task: "gamma" })[0], "instance: none");
	}),
);

test(
	"Tasks: the expire command line with a task downs that task",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" }).id;
		const b = f.up({ task: "beta" }).id;
		writeInstanceState({ ...f.state("alpha"), deadline: 100.0 }, "alpha");
		process.env.REMOTE_SUITE_CFG = JSON.stringify(f.cfg);
		assert.equal(remoteInstanceMain(["_expire", "--id", a, "--deadline", "100.0", "--task", "alpha"]), 0);
		assert.equal(readInstanceState("alpha"), null);
		assert.equal(f.state("beta").id, b);
	}),
);

test(
	"Tasks: a second up within half the keep time starts no new watcher",
	riWithFake((f) => {
		let scheduled = 0;
		instanceSeams.scheduleExpiry = (iid, minutes, clock, task) => {
			scheduled++; // the deadline is written, but the watcher spawn is the stubbed hook
			return scheduleExpiry(iid, minutes, clock, task);
		};
		const a = f.up({ task: "alpha", keepMinutes: 90 });
		f.up({ task: "alpha", keepMinutes: 90 });
		assert.equal(scheduled, 1);
		writeInstanceState({ ...f.state("alpha"), deadline: isoOfEpoch(Date.now() / 1000 + 20 * 60) }, "alpha"); // under half left: pushed out again
		f.up({ task: "alpha", keepMinutes: 90 });
		assert.equal(scheduled, 2);
		assert.equal(f.state("alpha").id, a.id);
		assert.notEqual(f.state("alpha").deadline, null);
	}),
);

test(
	"Tasks: a landing up without keep writes the claim bound and no watcher, and a keep of zero starts none",
	riWithFake((f) => {
		const bound = Date.now() / 1000 + Math.max(90, IN_USE_CEILING_MINUTES) * 60;
		const st = f.up(); // keep_minutes=null: the library caller (run_on_rented) owns the machine for the suite
		assert.ok(Math.abs(riNeed(epochOf(st.deadline)) - bound) < 60);
		assert.deepEqual(f.popens, []);
		f.up(); // reuse path, still none
		assert.ok(Math.abs(riNeed(epochOf(f.state().deadline)) - bound) < 60);
		assert.deepEqual(f.popens, []);
		f.up({ keepMinutes: 0 }); // 0 = down right after, so no sleeping watcher is left behind
		assert.deepEqual(f.popens, []);
		f.up({ keepMinutes: 90 });
		assert.notEqual(f.state().deadline, null);
		assert.equal(f.popens.length, 1);
	}),
);

test(
	"Killed: a claimer killed before it releases leaves a machine the next up downs once the clock passes the claim deadline",
	riWithFake((f) => {
		let t = Date.now() / 1000;
		instanceHooks.now = () => t;
		const a = f.up({ task: "alpha" }).id; // the claim; the process is killed here: no down, no keep deadline
		const dl = riNeed(epochOf(f.state("alpha").deadline), "claim deadline");
		assert.ok(dl > t && dl <= t + Math.max(90, IN_USE_CEILING_MINUTES) * 60);
		t = dl - 60; // still inside the bound: a live landing keeps its machine
		assert.equal(f.up({ task: "alpha" }).id, a);
		assert.deepEqual(f.calls("ec2", "terminate-instances"), []);
		writeInstanceState({ ...f.state("alpha"), deadline: isoOfEpoch(dl) }, "alpha"); // the second claim moved it; put it back
		t = dl + 1;
		f.prints.length = 0;
		const b = f.up({ task: "alpha" }).id;
		assert.equal(f.calls("ec2", "terminate-instances")[0]?.[3], a);
		assert.ok(f.prints.join(" ").includes(`${a} passed its deadline`));
		assert.notEqual(b, a);
		assert.equal(f.state("alpha").id, b);
	}),
);

test(
	"Killed: status (doctor's instance lines) also downs a passed claim and clears instance.json",
	riWithFake((f) => {
		let t = Date.now() / 1000;
		instanceHooks.now = () => t;
		const a = f.up({ task: "alpha" }).id;
		t = riNeed(epochOf(f.state("alpha").deadline)) + 1;
		const lines = instanceLines(f.cfg, t);
		assert.equal(f.calls("ec2", "terminate-instances")[0]?.[3], a);
		assert.equal(readInstanceState("alpha"), null);
		assert.ok(!lines.some((l) => l.includes(a)), lines.join("\n"));
	}),
);

test(
	"Killed: a null deadline (older state, or a claim from before t46) counts as passed and is downed",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" }).id;
		writeInstanceState({ ...f.state("alpha"), deadline: null }, "alpha"); // claimed just now, still null
		f.prints.length = 0;
		assert.equal(reapExpired(f.cfg, undefined, "alpha"), true);
		assert.ok(f.prints.join(" ").includes("has no deadline"));
		assert.equal(readInstanceState("alpha"), null);
		assert.equal(f.calls("ec2", "terminate-instances")[0]?.[3], a);
	}),
);

test(
	"Kept: an unreadable deadline is not a null one: the machine is kept and a WARNING line names why",
	riWithFake((f) => {
		const b = f.up({ task: "beta" }).id;
		writeInstanceState({ ...f.state("beta"), deadline: "not a time" }, "beta"); // damaged file, or an older writer
		f.prints.length = 0;
		assert.equal(reapExpired(f.cfg, undefined, "beta"), false);
		const out = f.prints.join(" ");
		assert.ok(out.includes("WARNING") && out.includes("not a time"), out);
		assert.equal(f.state("beta").id, b);
		assert.deepEqual(f.calls("ec2", "terminate-instances"), []);
	}),
);

test(
	"Kept: doctor's lines carry the WARNING for a running machine whose deadline does not read",
	riWithFake((f) => {
		const b = f.up({ task: "beta" }).id;
		writeInstanceState({ ...f.state("beta"), deadline: "not a time" }, "beta");
		const lines = instanceLines(f.cfg);
		const warn = lines.filter((l) => l.startsWith("instance: WARNING"));
		assert.equal(warn.length, 1, lines.join("\n"));
		assert.ok(warn[0]?.includes(b) && warn[0]?.includes("not a time"), warn[0]);
		assert.deepEqual(f.calls("ec2", "terminate-instances"), []);
		writeInstanceState({ ...f.state("beta"), deadline: isoOfEpoch(Date.now() / 1000 + 600) }, "beta");
		assert.equal(instanceLines(f.cfg).filter((l) => l.includes("WARNING")).length, 0); // a readable one says nothing
	}),
);

test(
	"Tasks: with keep at or past the in-use ceiling a claim's bound is replaced by a keep, not taken for one",
	riWithFake((f) => {
		let scheduled = 0;
		instanceSeams.scheduleExpiry = (iid, minutes, clock, task) => {
			scheduled++;
			return scheduleExpiry(iid, minutes, clock, task);
		};
		const keep = IN_USE_CEILING_MINUTES + 60;
		const a = f.up({ task: "alpha" }); // a landing claim: bound now + max(keep_minutes, ceiling), no watcher
		assert.equal(f.state("alpha").deadline_by, "claim");
		assert.equal(scheduled, 0);
		f.up({ task: "alpha", keepMinutes: keep }); // the claim's bound is inside (keep/2, keep]: still a claim
		assert.equal(scheduled, 1);
		assert.equal(f.state("alpha").deadline_by, "keep");
		f.up({ task: "alpha", keepMinutes: keep }); // now a real keep over half left: it stands, no new watcher
		assert.equal(scheduled, 1);
		assert.equal(f.state("alpha").deadline_by, "keep");
		assert.equal(f.state("alpha").id, a.id);
	}),
);

test(
	"Tasks: a long extended machine reused by a landing is not reaped from its old started_at",
	riWithFake((f) => {
		const a = f.up({ task: "alpha", keepMinutes: 90 }).id;
		const old = isoOfEpoch(Date.now() / 1000 - (IN_USE_CEILING_MINUTES + 60) * 60);
		writeInstanceState(
			{ ...f.state("alpha"), started_at: old, claimed_at: old, deadline: isoOfEpoch(Date.now() / 1000 + 10 * 60) },
			"alpha",
		); // opened long ago, extended again and again, still inside its latest deadline
		const st = f.up({ task: "alpha" }); // a landing claims it: library up, no keep
		assert.ok(riNeed(epochOf(st.deadline)) > Date.now() / 1000 + 60 * 60); // the claim's own bound
		assert.equal(st.started_at, old); // the real start is kept
		assert.ok(riNeed(epochOf(st.claimed_at)) > Date.now() / 1000 - 60);
		assert.equal(reapExpired(f.cfg, undefined, "alpha"), false);
		assert.equal(f.state("alpha").id, a);
		assert.deepEqual(f.calls("ec2", "terminate-instances"), []);
	}),
);

test(
	"Tasks: two ups of one task at once start one machine",
	riWithFake(async (f) => {
		const script = join(f.dir, "up_once.ts");
		writeFileSync(
			script,
			`import { instanceHooks, up } from ${JSON.stringify(RI_INSTANCE_URL)};
instanceHooks.sleep = () => {};
instanceHooks.print = () => {};
const st = up(JSON.parse(process.env.REMOTE_SUITE_CFG ?? "{}"), { task: "same", waitS: 5 });
process.stdout.write(JSON.stringify(st?.id) + "\\n");
`,
		);
		process.env.REMOTE_SUITE_CFG = JSON.stringify(f.cfg);
		const run = () =>
			new Promise<string>((resolve, reject) => {
				const child = spawn(process.execPath, [script], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
				let out = "";
				let err = "";
				child.stdout.on("data", (d) => {
					out += String(d);
				});
				child.stderr.on("data", (d) => {
					err += String(d);
				});
				child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`rc ${code}: ${err}`))));
			});
		const got = await Promise.all([run(), run()]);
		assert.equal(got[0], got[1]);
		assert.equal(f.calls("ec2", "run-instances").length, 1);
	}),
);

test(
	"Tasks: usage with a torn line counts it and keeps the rest",
	riWithFake((f) => {
		const t0 = riNeed(epochOf("2026-10-22T10:00:00Z"));
		logUsage("up", "i-a", t0, { task: "x", usd_per_hour: 1.0 });
		appendFileSync(join(f.dir, "state/usage.jsonl"), '{"event": "down", "id": "i-a", "ts"\n{"id": "i-q"}\n[1]\n'); // torn, missing keys, not an object
		logUsage("down", "i-a", t0 + 3600, { task: "x" });
		logUsage("down", "i-a", t0 + 7200, { task: "x" }); // a repeated down does not stretch the span
		assert.deepEqual(usageUsd("2026-10-22", t0 + 9000), { hours: 1.0, usd: 1.0, unpriced_hours: 0.0, bad_rows: 3 });
		assert.equal(monthMinutes(t0 + 9000), 60);
	}),
);

test(
	"Tasks: usage_usd cuts a span at the UTC midnight",
	riWithFake(() => {
		const t = riNeed(epochOf("2026-10-22T23:00:00Z"));
		logUsage("up", "i-a", t, { task: "x", usd_per_hour: 2.0 });
		logUsage("down", "i-a", t + 3 * 3600, { task: "x" }); // 23:00 to 02:00
		assert.deepEqual([usageUsd("2026-10-22").hours, usageUsd("2026-10-23").hours], [1.0, 2.0]);
	}),
);

test("Tasks: state file names are not task names", () => {
	for (const bad of ["usage.jsonl", "instance.json"]) riThrows(() => checkTask(bad));
});

test(
	"Tasks: a task watcher downs its own machine only",
	riWithFake((f) => {
		const a = f.up({ task: "alpha" }).id;
		const b = f.up({ task: "beta" }).id;
		writeInstanceState({ ...f.state("alpha"), deadline: 100.0 }, "alpha");
		assert.equal(
			expire(f.cfg, a, 100.0, riNoSleep, () => 200.0, "alpha"),
			true,
		);
		assert.equal(readInstanceState("alpha"), null);
		assert.equal(f.state("beta").id, b);
	}),
);

// ---------------------------------------------------------------- Expiry

test(
	"Expiry: keep_minutes expiry downs and an extension does not",
	riWithFake((f) => {
		const clock = () => 200.0;
		let iid = f.up().id;
		writeInstanceState({ ...f.state(), deadline: 100.0 });
		assert.equal(expire(f.cfg, iid, 100.0, riNoSleep, clock), true);
		assert.equal(readInstanceState(), null);
		iid = f.up().id;
		writeInstanceState({ ...f.state(), deadline: 500.0 }); // a later up --keep-minutes moved the deadline
		assert.equal(expire(f.cfg, iid, 100.0, riNoSleep, clock), false);
		writeInstanceState({ ...f.state(), deadline: null }); // a landing is using it
		assert.equal(expire(f.cfg, iid, 100.0, riNoSleep, clock), false);
		writeInstanceState({ id: "i-other", ip: "1.2.3.4", started_at: "x", deadline: 100.0 }); // the machine was replaced
		assert.equal(expire(f.cfg, iid, 100.0, riNoSleep, clock), false);
		assert.equal(f.calls("ec2", "terminate-instances").length, 1);
	}),
);

test(
	"Expiry: the detached watcher really terminates when the deadline passes",
	riWithFake(async (f) => {
		process.env.REMOTE_SUITE_CFG = JSON.stringify(f.cfg);
		const iid = f.up({ realWatcher: true, keepMinutes: 0.01 }).id; // 0.6 s
		assert.equal(f.state().id, iid);
		const end = Date.now() + 20_000;
		while (readInstanceState() && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
		assert.equal(readInstanceState(), null, "the watcher did not terminate the instance");
		assert.equal(f.calls("ec2", "terminate-instances").length, 1);
	}),
);

// ---------------------------------------------------------------- Doctor

test(
	"Doctor: instance lines say none, then running with the month minutes",
	riWithFake((f) => {
		assert.equal(instanceLines(f.cfg)[0], "instance: none");
		const iid = f.up().id;
		const lines = instanceLines(f.cfg);
		assert.ok(lines[0]?.startsWith(`instance: running ${iid} 203.0.113.1`), lines.join("\n"));
		assert.ok(lines[1]?.includes("estimate from usage.jsonl, not Cost Explorer"));
		assert.ok(instanceLines({ aws: null })[0]?.startsWith("instance: n/a"));
	}),
);

test(
	"Doctor: month_minutes counts closed and open stretches inside this month",
	riWithFake(() => {
		logUsage("up", "i-a", 1_700_000_000);
		logUsage("down", "i-a", 1_700_000_000 + 600);
		logUsage("up", "i-b", 1_700_000_000 + 1000); // never closed: runs until `now`
		assert.equal(monthMinutes(1_700_000_000 + 1000 + 1200), 10 + 20);
		const nxt = 1_700_000_000 + 40 * 86400; // two months on: i-a (closed in November) counts for nothing, i-b only from the 1st of that month
		assert.equal(monthMinutes(nxt), Math.floor((nxt - monthFloor(nxt)) / 60));
	}),
);

test("Lifecycle: a describe that fails once while ssh is down is an unknown state, not a gone instance", () => {
	// line recheck F2: the aws error is printed and the wait goes on; ssh answers on the next try, nothing is given up
	const saved = { run: instanceHooks.run, print: instanceHooks.print };
	const printed: string[] = [];
	let sshCalls = 0;
	let stateCalls = 0;
	try {
		instanceHooks.print = (line) => printed.push(line);
		instanceHooks.run = (cmd) => {
			assert.equal(cmd, "ssh");
			sshCalls += 1;
			return sshCalls === 1
				? { status: 255, stdout: "", stderr: "ssh: connect to host: Connection refused\n" }
				: { status: 0, stdout: "", stderr: "" };
		};
		const stateOf = () => {
			stateCalls += 1;
			if (stateCalls === 1) throw new AwsError("An error occurred (RequestLimitExceeded): Request limit exceeded.");
			return "running";
		};
		let t = 0;
		waitSsh({ user: "suite" } as InstanceCfg, "203.0.113.9", 300, riNoSleep, () => t++, stateOf);
		assert.equal(sshCalls, 2);
		assert.equal(stateCalls, 1);
		assert.ok(
			printed.some((l) => l.includes("unknown") && l.includes("RequestLimitExceeded")),
			printed.join("\n"),
		);
	} finally {
		instanceHooks.run = saved.run;
		instanceHooks.print = saved.print;
	}
});

// ---------------------------------------------------------------- Ingress
// 2026-10-31 (t27): sg tcp/22 admitted 171.223.113.71/32 and 182.148.2.139/32, this machine egressed from
// 103.135.100.154, and each new instance ended in "ssh did not answer (exit 255: no stderr)" after 300 s.

// 2026-10-29 (context-infra 1a655c1686, test_remote_instance.py) moved here by t29: the group is opened for this
// machine's /32 before renting and that one rule is revoked by the last down; rules added by hand are never touched.
const SG_HAND = "171.223.113.71/32,182.148.2.139/32,103.135.100.154/32";
const sgNowOf = (f: RiFake): string[] => {
	const doc = parseJsonText(readFileSync(join(f.dir, "state.json"), "utf8")) as { sg?: string[] };
	return doc.sg ?? SG_HAND.split(",");
};

test(
	"Ingress: an up from an address the group does not admit authorizes its /32 once, before run-instances, and records it",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		const st = f.up();
		const auth = f.calls("ec2", "authorize-security-group-ingress");
		assert.equal(auth.length, 1);
		assert.ok(auth[0]?.includes("118.167.17.120/32"), JSON.stringify(auth));
		assert.deepEqual(st.sg_cidr_added, ["118.167.17.120/32"]);
		assert.deepEqual(readInstanceState()?.sg_cidr_added, ["118.167.17.120/32"]);
		const log = readFileSync(join(f.dir, "log.jsonl"), "utf8");
		assert.ok(log.indexOf("authorize-security-group") < log.indexOf("run-instances"));
		assert.equal(readBootFailure(), null);
	}),
);

test(
	"Ingress: an up from an address the group already admits authorizes nothing and records nothing",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "103.135.100.154";
		const st = f.up();
		assert.equal(f.calls("ec2", "authorize-security-group-ingress").length, 0);
		assert.equal(st.sg_cidr_added, undefined);
	}),
);

test(
	"Ingress: down revokes only the rule up recorded, never the ones added by hand; a refused revoke only prints",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		f.up();
		down(f.cfg);
		const rev = f.calls("ec2", "revoke-security-group-ingress");
		assert.equal(rev.length, 1);
		assert.ok(rev[0]?.includes("118.167.17.120/32"));
		assert.deepEqual(sgNowOf(f), SG_HAND.split(","));
		process.env.FAKE_EGRESS_IP = "103.135.100.154"; // the hand-added address is current now: still not revoked
		writeInstanceState({ id: "i-gone", ip: "x", started_at: "2026-10-31T00:00:00Z", deadline: null });
		down(f.cfg);
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 1);
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		f.up();
		process.env.FAKE_SG_REVOKE_DENY = "1";
		down(f.cfg); // does not raise
		assert.ok(
			f.errs.some((l) => l.includes("could not revoke 118.167.17.120/32")),
			f.errs.join("\n"),
		);
		assert.equal(readInstanceState(), null);
	}),
);

test(
	"Ingress: a shared rule is revoked only when the last live machine goes down",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		f.up(); // landing adds the rule and records it
		const b = f.up({ task: "b" }); // b finds it admitted and records nothing
		assert.equal(b.sg_cidr_added, undefined);
		down(f.cfg); // the machine that added it goes first: b still needs it
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 0);
		assert.ok(
			f.prints.some((l) => l.includes(`keeps 118.167.17.120/32: still used by ${b.id}`)),
			f.prints.join("\n"),
		);
		assert.deepEqual(readInstanceState("b")?.sg_cidr_added, ["118.167.17.120/32"]);
		down(f.cfg, { task: "b" }); // the last one: revoked, through the record handed to b
		const rev = f.calls("ec2", "revoke-security-group-ingress");
		assert.equal(rev.length, 1);
		assert.ok(rev[0]?.includes("118.167.17.120/32"));
	}),
);

test(
	"Ingress: a dry up prints the describe and the authorize and changes nothing",
	riWithFake((f) => {
		process.env.FAKE_EGRESS_IP = "203.0.113.9";
		up(f.cfg, { dry: true });
		assert.ok(f.prints.some((l) => l.includes("authorize-security-group-ingress") && l.includes("203.0.113.9/32")));
		process.env.FAKE_EGRESS_IP = "";
		up(f.cfg, { dry: true });
		assert.ok(
			f.prints.some((l) => l.includes("<public-ip>/32")),
			f.prints.join("\n"),
		);
		assert.equal(f.calls("ec2", "authorize-security-group-ingress").length, 0);
	}),
);

test(
	"Ingress: a refused authorize fails before renting anything and names the address",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		process.env.FAKE_SG_AUTH_DENY = "1";
		riThrows(
			() => f.up(),
			/does not admit ssh from this machine \(118\.167\.17\.120\).*AuthorizeSecurityGroupIngress/,
		);
		assert.equal(f.calls("ec2", "run-instances").length, 0);
		assert.equal(readBootFailure(), null);
	}),
);

test(
	"Ingress: a refusal after the authorize and before instance.json revokes the rule",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		process.env.FAKE_AWS_QUOTA = "0.0";
		assert.throws(() => f.up(), AwsError);
		assert.equal(f.calls("ec2", "authorize-security-group-ingress").length, 1);
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 1);
		assert.deepEqual(sgNowOf(f), SG_HAND.split(","));
	}),
);

test(
	"Ingress: a plain Error after the authorize and before instance.json is written still revokes the rule (review ten F1)",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		mkdirSync(join(f.dir, "state", "instance.json"), { recursive: true }); // the state write meets EISDIR, not an AwsError
		const e = (() => {
			try {
				f.up();
			} catch (error) {
				return error;
			}
			return assert.fail("expected the state write to throw");
		})();
		assert.ok(!(e instanceof AwsError) && e instanceof Error, String(e)); // thrown as it was
		assert.equal(f.calls("ec2", "terminate-instances").length, 1); // the rented machine goes too
		assert.equal(f.calls("ec2", "authorize-security-group-ingress").length, 1);
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 1);
		assert.deepEqual(sgNowOf(f), SG_HAND.split(","));
	}),
);

test(
	"Ingress: a boot that fails after instance.json revokes the rule once",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		process.env.FAKE_SSH_FAIL = "1";
		assert.throws(() => f.up(), AwsError);
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 1);
		assert.deepEqual(sgNowOf(f), SG_HAND.split(","));
	}),
);

test(
	"Ingress: instance lines say what the group admits and whether this machine is in",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = "198.51.100.7/32";
		process.env.FAKE_EGRESS_IP = "192.0.2.44";
		const sg = instanceLines(f.cfg).filter((l) => l.startsWith("sg:"));
		assert.deepEqual(sg, ["sg: tcp/22 allows 198.51.100.7/32; this machine 192.0.2.44 NOT in"]);
	}),
);

test(
	"Ingress: an authorize that meets InvalidPermission.Duplicate counts as admitted and records nothing (review F1)",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		process.env.FAKE_SG_AUTH_DUP = "1";
		const st = f.up();
		assert.equal(f.calls("ec2", "run-instances").length, 1);
		assert.equal(st.sg_cidr_added, undefined);
		assert.ok(
			f.prints.some((l) => l.includes("already allows 118.167.17.120/32")),
			f.prints.join("\n"),
		);
		down(f.cfg); // not ours: the other up's down revokes it
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 0);
	}),
);

test(
	"Ingress: a rule that no other machine's instance.json can carry is reported left behind, not kept (review F2)",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		f.up(); // landing adds and records the rule
		const b = f.up({ task: "b" });
		rmSync(join(f.dir, "state", "b", "instance.json")); // b runs but has no instance.json (cleared, or not yet written)
		down(f.cfg);
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 0);
		assert.ok(
			f.errs.some((l) => l.includes("left behind: 118.167.17.120/32") && l.includes(b.id)),
			f.errs.join("\n"),
		);
		assert.ok(!f.prints.some((l) => l.includes("keeps 118.167.17.120/32")), f.prints.join("\n"));
	}),
);

test("Ingress: publicIpv4 refuses what cannot be a public address (review F3)", () => {
	assert.equal(publicIpv4(" 118.167.17.120\n"), "118.167.17.120");
	for (const bad of [
		"999.1.1.1",
		"0.0.0.0",
		"10.1.2.3",
		"127.0.0.1",
		"192.168.1.1",
		"172.20.0.1",
		"198.18.0.108",
		"100.64.0.1",
		"169.254.1.1",
		"224.0.0.1",
		"255.255.255.255",
		"01.2.3.4",
		"1.2.3",
		"",
		"<html>",
	])
		assert.equal(publicIpv4(bad), null, bad);
	assert.equal(publicIpv4(null), null);
});

test("Ingress: the egress is the address-literal answer when the two lookups disagree", () => {
	const saved = { ...instanceHooks };
	const env = process.env.REMOTE_SUITE_PUBLIC_IP;
	try {
		Reflect.deleteProperty(process.env, "REMOTE_SUITE_PUBLIC_IP");
		let askedByName = 0;
		instanceHooks.egressByLiteral = () => "118.167.17.120";
		instanceHooks.egressByName = () => {
			askedByName += 1;
			return "103.135.100.154";
		};
		assert.equal(instanceHooks.egressIp(), "118.167.17.120");
		assert.equal(askedByName, 0);
		instanceHooks.egressByLiteral = () => null; // the literal route failed: the name is not ssh's road, so unknown
		assert.equal(instanceHooks.egressIp(), null);
		process.env.REMOTE_SUITE_PUBLIC_IP = "192.0.2.9";
		assert.equal(instanceHooks.egressIp(), "192.0.2.9");
		process.env.REMOTE_SUITE_PUBLIC_IP = "nope";
		assert.equal(instanceHooks.egressIp(), null);
	} finally {
		Object.assign(instanceHooks, saved);
		if (env === undefined) Reflect.deleteProperty(process.env, "REMOTE_SUITE_PUBLIC_IP");
		else process.env.REMOTE_SUITE_PUBLIC_IP = env;
	}
});

const realEgressProbe = instanceHooks.egressProbe;
const realEgressByLiteral = instanceHooks.egressByLiteral;
test(
	"Ingress: a dead interface road reaches up with nothing to authorize, whatever the name and the unbound road say (t96)",
	riWithFake((f) => {
		Reflect.deleteProperty(process.env, "REMOTE_SUITE_PUBLIC_IP");
		process.env.FAKE_SG_CIDRS = "171.223.113.71/32";
		instanceHooks.egressProbe = realEgressProbe;
		instanceHooks.egressByLiteral = realEgressByLiteral;
		instanceHooks.egressInterface = () => "en0";
		instanceHooks.curl = (a) => {
			if (a[0]?.startsWith("https://")) return '{"Answer":[{"data":"18.141.99.133"}]}';
			return a.includes("--interface") ? null : "118.167.4.231\n";
		};
		instanceHooks.egressByName = () => "103.135.100.154";
		const st = f.up();
		assert.deepEqual(f.calls("ec2", "authorize-security-group-ingress"), []);
		assert.deepEqual(st.egress, {
			ip: null,
			by: "none",
			by_address: null,
			by_name: "103.135.100.154",
			address_failed: "threw: no public IPv4 answer through en0 from 18.141.99.133",
		});
	}),
);
test(
	"Ingress: when the by-address lookup fails, the by-name answer is not authorized; up says why and keeps it in state as a reading only (t96)",
	riWithFake((f) => {
		Reflect.deleteProperty(process.env, "REMOTE_SUITE_PUBLIC_IP");
		process.env.FAKE_SG_CIDRS = "171.223.113.71/32"; // does not admit the by-name answer: authorizing it would show
		instanceHooks.egressProbe = realEgressProbe;
		instanceHooks.egressByLiteral = () => {
			throw new Error("doh unreachable");
		};
		instanceHooks.egressByName = () => "103.135.100.154";
		const st = f.up();
		assert.deepEqual(f.calls("ec2", "authorize-security-group-ingress"), []);
		const said = f.prints.filter((l) => l.includes("not trusted"));
		assert.equal(said.length, 1, JSON.stringify(f.prints));
		assert.ok(said[0]?.includes("doh unreachable") && said[0].includes("103.135.100.154"), said[0]);
		const want = {
			ip: null,
			by: "none",
			by_address: null,
			by_name: "103.135.100.154",
			address_failed: "threw: doh unreachable",
		};
		assert.deepEqual(st.egress, want);
		assert.deepEqual(readInstanceState()?.egress, want);
	}),
);

test(
	"Ingress: an admitted address, an unreadable group, or an unknown address all go on to start",
	riWithFake((f) => {
		process.env.FAKE_SG_CIDRS = "171.223.113.71/32,103.135.100.0/24";
		process.env.FAKE_EGRESS_IP = "103.135.100.154";
		f.up();
		assert.equal(f.calls("ec2", "run-instances").length, 1);
		down(f.cfg);
		process.env.FAKE_SG_DENY = "1";
		f.up();
		assert.ok(
			f.prints.some((l) => l.includes("unreadable") && l.includes("not checked")),
			f.prints.join("\n"),
		);
		down(f.cfg);
		Reflect.deleteProperty(process.env, "FAKE_SG_DENY");
		process.env.FAKE_SG_CIDRS = "171.223.113.71/32";
		process.env.FAKE_EGRESS_IP = "";
		f.up();
		assert.ok(
			f.prints.some((l) => l.includes("egress address unknown")),
			f.prints.join("\n"),
		);
		assert.equal(f.calls("ec2", "run-instances").length, 3);
	}),
);

test("Ingress: ipv4InCidr edges", () => {
	assert.ok(ipv4InCidr("103.135.100.154", "103.135.100.154/32"));
	assert.ok(!ipv4InCidr("103.135.100.155", "103.135.100.154/32"));
	assert.ok(ipv4InCidr("10.1.2.3", "0.0.0.0/0"));
	assert.ok(ipv4InCidr("103.135.100.1", "103.135.100.0/24"));
	assert.ok(!ipv4InCidr("103.135.101.1", "103.135.100.0/24"));
	assert.ok(!ipv4InCidr("300.1.1.1", "0.0.0.0/0"));
	assert.ok(!ipv4InCidr("1.2.3.4", "1.2.3.4/33"));
	assert.ok(!ipv4InCidr("1.2.3.4", "garbage"));
	assert.ok(!ipv4InCidr("1.2.3.4", "1.2.3.4/"));
});

for (const source of ["PrefixListIds", "UserIdGroupPairs"])
	test(
		`Ingress: tcp/22 sourced only from ${source} starts and says not checked`,
		riWithFake((f) => {
			process.env.FAKE_SG_CIDRS = "";
			process.env.FAKE_SG_SOURCE = source;
			process.env.FAKE_EGRESS_IP = "103.135.100.154";
			f.up();
			assert.equal(f.calls("ec2", "run-instances").length, 1);
			assert.ok(
				f.prints.some((l) => l.includes(`via ${source}`) && l.includes("not checked")),
				f.prints.join("\n"),
			);
		}),
	);

test("Ingress: ssh22Cidrs reads protocol and port ranges", () => {
	const doc = (p: Record<string, unknown>) => ({ SecurityGroups: [{ IpPermissions: [p] }] });
	const r = [{ CidrIp: "1.1.1.1/32" }];
	const rows: [Record<string, unknown>, string[], string[]][] = [
		[{ IpProtocol: "-1", IpRanges: r }, ["1.1.1.1/32"], []],
		[{ IpProtocol: "tcp", FromPort: 0, ToPort: 65535, IpRanges: r }, ["1.1.1.1/32"], []],
		[{ IpProtocol: "tcp", FromPort: 23, ToPort: 80, IpRanges: r }, [], []],
		[{ IpProtocol: "udp", FromPort: 22, ToPort: 22, IpRanges: r }, [], []],
		[{ IpProtocol: "tcp", ToPort: 22, IpRanges: r }, [], []],
		[{ IpProtocol: "tcp", FromPort: 22, ToPort: 22, PrefixListIds: [], UserIdGroupPairs: [] }, [], []],
		[{ IpProtocol: "udp", FromPort: 22, ToPort: 22, PrefixListIds: [{ PrefixListId: "pl-1" }] }, [], []],
		[{ IpProtocol: "-1", UserIdGroupPairs: [{ GroupId: "sg-2" }] }, [], ["UserIdGroupPairs"]],
	];
	for (const [perm, cidrs, unresolved] of rows)
		assert.deepEqual(ssh22Cidrs(doc(perm)), { cidrs, unresolved }, JSON.stringify(perm));
	assert.deepEqual(ssh22Cidrs("garbage"), { cidrs: [], unresolved: [] });
});

// ---------------------------------------------------------------- RealAws

test("RealAws: real aws up/down", (t) => {
	t.skip("real AWS: needs REMOTE_SUITE_REAL_AWS=1 and suite-cli credentials; the arm starts a real billed instance");
});

// t32: after "remote failed to boot" (cooldown) and "remote unreachable" (auto answers nothing, fallback=local), planning keys each
// step and looks it up in the ledger before anything runs. lastRow per step re-parsed all of checks.jsonl, so a
// landing with a 60 MB ledger and a few hundred steps sat at 100% CPU with no output for 24 min. One read per plan.
const PLAN_STEPS = 400;
type PlanFixture = {
	td: string;
	labels: string[];
	said: string[];
	suite: typeof import("../src/testpool/suite.ts");
};

// A previewed tree of PLAN_STEPS keyed steps over one ok.py, a ledger of about 12 MB (filler plus `rows(key, labels)`),
// and a remote backend that answers with `remote` (default: the t32 cooldown and silent-auto road, fallback=local).
async function withPlanFixture(
	setup: {
		rows: (key: string, labels: string[]) => object[];
		remote?: Partial<import("../src/testpool/suite.ts").RemoteBackend>;
	},
	body: (f: PlanFixture) => Promise<void>,
): Promise<void> {
	const suiteModule = await import("../src/testpool/suite.ts");
	const { suiteSeams, setRemote, LEDGER_CHECK } = suiteModule;
	const { stepKey } = await import("../src/testpool/cache.ts");
	const { withHooks } = await import("./support/hooks.ts");
	const td = mkdtempSync(join(tmpdir(), "t32-fallback-"));
	const saved = {
		dir: process.env.CHECK_LEDGER_DIR,
		db: process.env.CTX_RUNLOG_DB,
		run: process.env.CTX_RUN_ID,
		slots: process.env.SUITE_SLOTS_DIR,
		held: process.env.SUITE_SLOT_HELD,
	};
	process.env.CHECK_LEDGER_DIR = join(td, "ledger");
	process.env.CTX_RUNLOG_DB = join(td, "runlog.sqlite");
	delete process.env.CTX_RUN_ID;
	// t48: suite() holds a machine suite slot for the whole run (t43); a private slot dir under td keeps these arms off
	// the real machine slots, so a busy machine (2/2 held by real landings) cannot time them out (t40's rule).
	process.env.SUITE_SLOTS_DIR = join(td, "slots");
	delete process.env.SUITE_SLOT_HELD;
	writeFileSync(join(td, "ok.py"), "print('Ran 1 test')\n");
	writeFileSync(join(td, "tests.tsv"), "");
	const key = await stepKey(td, ["ok.py"]);
	assert.ok(key);
	const labels = Array.from({ length: PLAN_STEPS }, (_, i) => `tools/test_t32_${i}.py`);
	// filler rows: about 12 MB, so a per-step reparse costs well over the 30 s timeout
	mkdirSync(join(td, "ledger"));
	const filler = JSON.stringify({
		check_id: LEDGER_CHECK,
		note: "x",
		blob: "y",
		result: "clean",
		pad: "p".repeat(200),
	});
	const lines: string[] = [];
	for (let i = 0; i < 40_000; i++) lines.push(filler);
	for (const row of setup.rows(key, labels)) lines.push(JSON.stringify({ check_id: LEDGER_CHECK, ...row }));
	writeFileSync(join(td, "ledger", "checks.jsonl"), `${lines.join("\n")}\n`);
	const said: string[] = [];
	const cfg = { enabled: true, fallback: "local", local_only: [], host: "auto", aws: { keep_minutes: 0 } };
	const restoreRemote = setRemote({
		loadCfg: () => cfg,
		runner: async () => {
			said.push("!!! remote unreachable, running here ('auto' does not answer; landing.remote.fallback=local)");
			return "local";
		},
		effectiveJobs: async () => 1,
		runSteps: async () => ({}),
		runnerName: () => "remote:auto",
		onRented: async (_c, run) => {
			said.push(
				"!!! remote failed to boot, running here (not starting another for 30 more min (aws.boot_cooldown_s))",
			);
			return run();
		},
		...setup.remote,
	});
	const before = { ...suiteSeams };
	Object.assign(suiteSeams, {
		suiteSteps: async () => ({
			steps: labels.map((label) => ({
				label,
				argv: ["python3", "-B", join(td, "ok.py")],
				required: null,
				keyFiles: ["ok.py"],
				kind: "test" as const,
			})),
			envs: new Map(),
			tests: labels,
			selfs: [],
		}),
		changedFiles: () => [],
		testsFile: () => join(td, "tests.tsv"),
	});
	const restoreSay = withHooks({ say: (line: string) => void said.push(line) });
	try {
		await body({ td, labels, said, suite: suiteModule });
	} finally {
		restoreSay();
		Object.assign(suiteSeams, before);
		restoreRemote();
		for (const [k, v] of Object.entries(saved)) {
			const name = {
				dir: "CHECK_LEDGER_DIR",
				db: "CTX_RUNLOG_DB",
				run: "CTX_RUN_ID",
				slots: "SUITE_SLOTS_DIR",
				held: "SUITE_SLOT_HELD",
			}[k] as string;
			if (v === undefined) delete process.env[name];
			else process.env[name] = v;
		}
		rmSync(td, { recursive: true, force: true });
	}
}

const cleanRows = (key: string, labels: string[]) =>
	labels.map((label) => ({ note: label, blob: key, result: "clean", ts: new Date().toISOString() }));

test(
	"Fallback: cooldown, auto silent and fallback=local reach the local steps without reparsing the ledger per step",
	{ timeout: 30_000 },
	() =>
		withPlanFixture({ rows: cleanRows }, async ({ td, said, suite: s }) => {
			const t0 = performance.now();
			const r = await s.suite(td, td, "main", "b", s.opts({ jobs: 2 }));
			assert.ok(
				said.some((l) => l.startsWith("suite: keyed")),
				said.join("\n"),
			);
			assert.equal(r.skipped, PLAN_STEPS);
			assert.ok(performance.now() - t0 < 20_000);
		}),
);

test(
	"Fallback: planning limit 0 stops loudly at step 1 with the step it reached instead of sitting silent",
	{ timeout: 30_000 },
	() =>
		withPlanFixture({ rows: cleanRows }, async ({ td, suite: s }) => {
			// since review eleven F2 a real clock with limit 0 stops before step 1; this clock stands still through the
			// key table and the first ledger read and jumps 10 s at the first step, so the in-loop stop is the one hit
			const reads = [0, 0];
			s.suiteSeams.planNow = () => reads.shift() ?? 10_000;
			s.suiteSeams.planCeilingSeconds = () => 5;
			await assert.rejects(
				s.suite(td, td, "main", "b", s.opts({ jobs: 2 })),
				/planning stopped after .* at step 1 of 400 \(tools\/test_t32_0\.py\)/,
			);
		}),
);

// review eleven F2: the first ledger read is inside the limit; when it alone overruns, the stop comes before step 1.
test(
	"Fallback: a first ledger read past the planning limit stops loudly before step 1 (review eleven F2)",
	{ timeout: 30_000 },
	() =>
		withPlanFixture({ rows: cleanRows }, async ({ td, said, suite: s }) => {
			// the clock reads 0 at the start of planning and 10 s from then on: the key table and the read took 10 s
			const reads = [0];
			s.suiteSeams.planNow = () => reads.shift() ?? 10_000;
			s.suiteSeams.planCeilingSeconds = () => 5;
			await assert.rejects(
				s.suite(td, td, "main", "b", s.opts({ jobs: 2 })),
				/planning stopped after 10 s \(landing\.suite_timeout 5 s\) before step 1 of 400: keying the tree and reading the ledger/,
			);
			assert.ok(!said.some((l) => l.includes("cached green")), said.join("\n"));
		}),
);

// review ten F3: the limit arm above only proved the stop; with room to spare the same 400 steps plan to the end.
test(
	"Fallback: planning limit with room to spare plans all 400 steps and skips every clean one (review ten F3)",
	{ timeout: 30_000 },
	() =>
		withPlanFixture({ rows: cleanRows }, async ({ td, said, suite: s }) => {
			s.suiteSeams.planCeilingSeconds = () => 3600;
			const r = await s.suite(td, td, "main", "b", s.opts({ jobs: 2 }));
			assert.equal(r.skipped, PLAN_STEPS);
			assert.equal(r.failed.length, 0);
			assert.ok(!said.some((l) => l.includes("planning stopped")), said.join("\n"));
		}),
);

// review ten F3: the one index keeps the later row of a repeated (note, blob), as lastRow did, so a step whose
// clean reading was followed by a red one at the same blob runs again.
test(
	"Fallback: ledger index takes the later row when one (note, blob) is clean and then not clean (review ten F3)",
	{ timeout: 30_000 },
	() =>
		withPlanFixture(
			{
				rows: (key, labels) => [
					...cleanRows(key, labels),
					{ note: labels[7], blob: key, result: "findings", ts: "t2" },
				],
			},
			async ({ td, labels, said, suite: s }) => {
				const r = await s.suite(td, td, "main", "b", s.opts({ jobs: 2 }));
				assert.equal(r.skipped, PLAN_STEPS - 1);
				assert.ok(
					said.some((l) => l.includes(labels[7] ?? "?") && l.includes("[runner local]")),
					said.join("\n"),
				);
			},
		),
);

// review ten F2: suite.ts's index and queries.ts's lastRow are one implementation; they agree on every key of a
// ledger with repeated keys whose later row is not clean, rows without a blob, and rows of another check.
test("Fallback: ledger index lastRowIndex and lastRow agree on repeated keys (review ten F2)", async () => {
	const { lastRow, lastRowIndex, rowKey } = await import("../src/ledger/queries.ts");
	const td = mkdtempSync(join(tmpdir(), "t34-index-"));
	try {
		const path = join(td, "checks.jsonl");
		const rows = [
			{ check_id: "suite_step", note: "a", blob: "k1", result: "clean", ts: "1" },
			{ check_id: "suite_step", note: "a", blob: "k1", result: "findings", ts: "2" },
			{ check_id: "suite_step", note: "a", blob: "k2", result: "clean", ts: "3" },
			{ check_id: "suite_step", note: "b", blob: "k1", result: "findings", ts: "4" },
			{ check_id: "suite_step", note: "b", blob: "k1", result: "clean", ts: "5" },
			{ check_id: "suite_step", note: "b", result: "skipped", ts: "6" },
			{ check_id: "other", note: "a", blob: "k1", result: "clean", ts: "7" },
		];
		writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
		const index = await lastRowIndex("suite_step", path);
		for (const [note, blob, ts] of [
			["a", "k1", "2"],
			["a", "k2", "3"],
			["b", "k1", "5"],
			["b", "k9", null],
		] as const) {
			const one = await lastRow("suite_step", note, blob, path);
			assert.deepEqual(index.last.get(rowKey(note, blob)) ?? null, one, `${note} ${blob}`);
			assert.equal(one?.ts ?? null, ts, `${note} ${blob}`);
		}
	} finally {
		rmSync(td, { recursive: true, force: true });
	}
});

// t33 (absorbed by t34): the remote router's per-step elapsed readings came from one ledger read per step. Each of
// 400 runnable steps reparsing the 12 MB ledger costs minutes; from the plan's one index it is one read. The fake
// effectiveJobs, called right after the readings, ends the run there so nothing executes.
test(
	"Fallback: ledger read once for the router's elapsed readings of 400 runnable steps (t33)",
	{ timeout: 30_000 },
	async () => {
		const stop = new Error("t33: readings done");
		await withPlanFixture(
			{
				rows: (_key, labels) => [
					{ note: labels[0], elapsed: 9 },
					{ note: `${labels[1]}::C`, elapsed: 1 },
				],
				remote: {
					runner: async () => "remote",
					effectiveJobs: async () => {
						throw stop;
					},
				},
			},
			async ({ td, labels, suite: s }) => {
				const t0 = performance.now();
				await assert.rejects(s.suite(td, td, "main", "b", s.opts({ jobs: 2, full: true })), (e) => e === stop);
				assert.ok(performance.now() - t0 < 20_000);
				// the batch reading is the per-label reading
				const { lastRowIndex } = await import("../src/ledger/queries.ts");
				const index = await lastRowIndex(s.LEDGER_CHECK, join(td, "ledger", "checks.jsonl"));
				for (const label of [labels[0] ?? "", labels[2] ?? "", `${labels[1]}::C`])
					assert.equal(s.stepElapsedIn(index, label), await s.stepElapsed(td, label), label);
				assert.equal(s.stepElapsedIn(index, labels[0] ?? ""), 9);
			},
		);
	},
);

// ---------------------------------------------------------------- Sharing (t74a)
// 2026-11-02 i-0aaaaaaaaaaaaaaa1: two landings (both task landing) ran on one machine; t71 reused it while t67 was on
// it, and t67's second pass reused it while t71 was. A claim now carries its pid; another live pid inside the deadline
// means in use: up refuses with InstanceInUse and the landing runs here, leaving machine, deadline and ssh rule alone.

const OTHER_PID = 424242;

test(
	"Sharing: up does not reuse a machine another live landing has claimed",
	riWithFake((f) => {
		const first = f.up();
		assert.equal(first.claimed_pid, process.pid);
		instanceHooks.pid = () => OTHER_PID; // a second landing process; the first (this pid) is alive
		const e = riThrows(() => f.up(), /claimed by pid \d+ .*not reused while that landing runs/);
		assert.equal(e.constructor.name, "InstanceInUse");
		assert.equal(f.calls("ec2", "run-instances").length, 1);
		assert.equal(f.state().claimed_pid, process.pid, "the refused up rewrote the holder's claim");
		assert.equal(f.state().deadline, first.deadline);
	}),
);

test(
	"Sharing: a claim whose holder is dead or past its deadline or let go is free to reuse",
	riWithFake((f) => {
		f.up();
		instanceHooks.pid = () => OTHER_PID;
		instanceHooks.alive = () => false; // the holder died without letting go
		assert.equal(f.up().claimed_pid, OTHER_PID);
		instanceHooks.alive = () => true;
		instanceHooks.pid = () => OTHER_PID + 1;
		writeInstanceState({ ...f.state(), deadline: isoOfEpoch(instanceHooks.now() - 1) }); // a hung holder past its bound
		assert.equal(f.up().claimed_pid, OTHER_PID + 1);
		const st = f.state();
		scheduleExpiry(st.id, 5); // the holder let go: keep written, pid cleared
		assert.equal(f.state().claimed_pid, undefined);
		instanceHooks.pid = () => OTHER_PID + 2;
		assert.equal(f.up().claimed_pid, OTHER_PID + 2);
		const { claimed_pid: _gone, ...old } = f.state(); // a state from before t74a: no holder recorded
		writeInstanceState({ ...old, deadline_by: "claim" });
		instanceHooks.pid = () => OTHER_PID + 3;
		assert.equal(f.up().claimed_pid, OTHER_PID + 3);
	}),
);

test(
	"Sharing: the landing that finds the machine in use runs here and its teardown revokes and terminates nothing",
	riWithFake(async (f) => {
		process.env.FAKE_SG_CIDRS = SG_HAND;
		process.env.FAKE_EGRESS_IP = "118.167.17.120";
		const first = f.up(); // landing one adds the /32 and records it
		assert.deepEqual(first.sg_cidr_added, ["118.167.17.120/32"]);
		instanceHooks.pid = () => OTHER_PID; // landing two, while landing one still runs
		const watchers = f.popens.length;
		// one machine per landing: the live config's instances (6 since d4032ea6c5) would rent its own, not share
		const c = {
			...loadRemoteCfg(),
			...f.cfg,
			enabled: true,
			host: "auto",
			fallback: "local",
			instances: 1,
		} as SuiteCfg;
		let where = "";
		const got = await remoteBackend.onRented(c, async () => {
			where = await remoteBackend.runner(c, null);
			return 7;
		});
		assert.deepEqual([got, where], [7, "local"]);
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 0);
		assert.equal(f.calls("ec2", "terminate-instances").length, 0);
		assert.equal(f.popens.length, watchers, "landing two scheduled an expiry on landing one's machine");
		assert.ok(sgNowOf(f).includes("118.167.17.120/32"), sgNowOf(f).join(" "));
		assert.equal(f.state().claimed_pid, process.pid);
		assert.deepEqual(f.state().sg_cidr_added, ["118.167.17.120/32"]);
		instanceHooks.pid = () => process.pid; // landing one finishes last: its down revokes the rule
		down(f.cfg);
		assert.equal(f.calls("ec2", "revoke-security-group-ingress").length, 1);
	}),
);

// t72: N machines for one landing, one task each (landing, landing-2, ...). All N are rented before any wait, so
// they boot side by side; a member that fails to boot is reported and terminated, the others stand.
test(
	"Fleet: of three machines one fails to boot; it is terminated and reported, the other two stand",
	riWithFake(async (f) => {
		const { upFleet } = await import(RI_INSTANCE_URL);
		process.env.FAKE_SSH_FAIL_IP = "203.0.113.2"; // the second machine rented
		const got = upFleet(f.cfg, [null, "landing-2", "landing-3"], { waitS: 5 }) as {
			task: string | null;
			state: State | null;
			error: Error | null;
		}[];
		assert.deepEqual(
			got.map((m) => [m.task, m.state ? "up" : "failed"]),
			[
				[null, "up"],
				["landing-2", "failed"],
				["landing-3", "up"],
			],
		);
		assert.ok(got[1]?.error instanceof AwsError, String(got[1]?.error));
		const log = f.calls("ec2").map((c) => c[1]);
		assert.equal(log.filter((x) => x === "run-instances").length, 3);
		assert.ok(log.lastIndexOf("run-instances") < log.indexOf("wait"), log.join(" ")); // all rented before any wait
		assert.equal(f.calls("ec2", "terminate-instances").length, 1);
		assert.equal(readInstanceState("landing-2"), null);
		assert.equal(f.state(null).ip, "203.0.113.1");
		assert.equal(f.state("landing-3").ip, "203.0.113.3");
	}),
);

// t72 (coverage): onRented with landing.remote.instances > 1 goes through onFleet: rent all, run with the ones that
// came up, print one USD line each, let each go as one machine goes. The fleet tests above stop at upFleet.
async function fleetRun(
	f: RiFake,
	extra: Record<string, unknown>,
	run: (c: SuiteCfg) => Promise<unknown>,
): Promise<{ got: unknown; said: string[]; error: unknown }> {
	const { withHooks } = await import("./support/hooks.ts");
	const said: string[] = [];
	const restore = withHooks({ say: (m: string) => void said.push(m) });
	const c = {
		...loadRemoteCfg(),
		...f.cfg,
		enabled: true,
		host: "auto",
		instances: 3,
		max_instances: 4,
		...extra,
	} as SuiteCfg;
	(c.aws as Record<string, unknown>).usd_per_hour = 0.0908;
	try {
		const got = await remoteBackend.onRented(c, () => run(c));
		return { got, said, error: null };
	} catch (error) {
		return { got: null, said, error };
	} finally {
		restore();
	}
}

test(
	"Fleet through onRented: one of three fails to boot and its share runs here while the two that stand run and print USD and go",
	riWithFake(async (f) => {
		process.env.FAKE_SSH_FAIL_IP = "203.0.113.2";
		let where = "";
		let members: (string | null | undefined)[] = [];
		const r = await fleetRun(f, { fallback: "local" }, async (c) => {
			where = await remoteBackend.runner(c, null);
			members = (remoteBackend.members?.(c, null) ?? []).map((m) => (m as SuiteCfg).task);
			return 7;
		});
		assert.equal(r.error, null, String(r.error));
		assert.deepEqual([r.got, where, members], [7, "remote", [null, "landing-3"]]);
		assert.ok(
			r.said.some((l) => l.includes("landing-2") && l.includes("failed to boot")),
			r.said.join("\n"),
		);
		assert.equal(r.said.filter((l) => / up [0-9.]+ h x 0\.0908 USD\/h = /.test(l)).length, 2, r.said.join("\n"));
		assert.ok(
			r.said.some((l) => l.startsWith("remote: 2 machine(s), ")),
			r.said.join("\n"),
		);
		// keep_minutes 90: the two that stood get an expiry each, nothing more is terminated than the failed one
		assert.equal(f.calls("ec2", "terminate-instances").length, 1);
		assert.equal(f.popens.length, 2);
		// after the run the fleet is gone: members is the landing's own config again
		assert.equal(remoteBackend.members?.({ ...f.cfg } as SuiteCfg, null)?.length, 1);
	}),
);

test(
	"Fleet through onRented with fallback refuse: one machine short refuses and the ones that stood are terminated",
	riWithFake(async (f) => {
		process.env.FAKE_SSH_FAIL_IP = "203.0.113.2";
		let ran = false;
		const r = await fleetRun(f, { fallback: "refuse" }, async () => {
			ran = true;
		});
		assert.equal(ran, false);
		assert.match(String((r.error as Error)?.message), /1 of 3 remote suite machines could not be started/);
		assert.equal(f.calls("ec2", "terminate-instances").length, 3);
		assert.equal(readInstanceState(null), null);
		assert.equal(readInstanceState("landing-3"), null);
	}),
);

test(
	"Fleet without keep_minutes: every machine that stood is terminated after the run",
	riWithFake(async (f) => {
		(f.cfg.aws as Record<string, unknown>).keep_minutes = 0;
		const r = await fleetRun(f, { fallback: "local", instances: 2 }, async () => 1);
		assert.equal(r.error, null, String(r.error));
		assert.equal(f.calls("ec2", "terminate-instances").length, 2);
		assert.equal(f.popens.length, 0);
	}),
);

test(
	"Fleet runner: no member answers ssh; fallback local runs here and fallback refuse raises",
	riWithFake(async (f) => {
		for (const [fallback, want] of [
			["local", "local"],
			["refuse", "RemoteUnreachable"],
		] as const) {
			let where = "";
			const r = await fleetRun(f, { fallback, instances: 2 }, async (c) => {
				process.env.FAKE_SSH_FAIL = "1";
				try {
					where = await remoteBackend.runner(c, null);
				} catch (error) {
					where = (error as Error).constructor.name;
				} finally {
					delete process.env.FAKE_SSH_FAIL;
				}
			});
			assert.equal(r.error, null, String(r.error));
			assert.equal(where, want, r.said.join("\n"));
			assert.equal(r.said.filter((l) => l.includes("does not answer")).length, 2, r.said.join("\n"));
		}
	}),
);

test(
	"One machine through onRented: one USD line for it and then its expiry",
	riWithFake(async (f) => {
		const r = await fleetRun(f, { fallback: "local", instances: 1 }, async () => 3);
		assert.equal(r.error, null, String(r.error));
		assert.equal(r.got, 3);
		assert.equal(r.said.filter((l) => / up [0-9.]+ h x 0\.0908 USD\/h = /.test(l)).length, 1, r.said.join("\n"));
		assert.equal(f.calls("ec2", "terminate-instances").length, 0);
		assert.equal(f.popens.length, 1);
	}),
);

// t89 (2026-11-02): under Clash TUN the instance read $SSH_CLIENT 112.114.246.121, the address curl reports bound to en0,
// while the unbound lookup by address said 118.167.4.231 (a proxy exit); boots died at the 300 s ssh wait.
test("Ingress: the egress lookup leaves by the default-route interface, the road a DIRECT ssh takes", () => {
	const routeText = "   route to: default\ndestination: default\n  gateway: 192.168.0.1\n  interface: en0\n";
	assert.equal(defaultInterfaceOf(routeText), "en0");
	assert.deepEqual(egressLookupArgs("18.142.111.140", "en0"), [
		"--interface",
		"en0",
		"http://18.142.111.140/",
		"-H",
		"Host: checkip.amazonaws.com",
	]);
});

test("Ingress: a tunnel or unreadable default route binds nothing, the lookup stays unbound", () => {
	assert.equal(defaultInterfaceOf("  interface: utun7\n"), null);
	assert.equal(defaultInterfaceOf("route: writing to routing socket: not in table\n"), null);
	assert.equal(defaultInterfaceOf(null), null);
	assert.deepEqual(egressLookupArgs("18.142.111.140", null), [
		"http://18.142.111.140/",
		"-H",
		"Host: checkip.amazonaws.com",
	]);
});

function lookupWith(iface: string | null): { got: string | null; args: (readonly string[])[]; said: string[] } {
	const saved = { ...instanceHooks };
	const args: (readonly string[])[] = [];
	const said: string[] = [];
	try {
		instanceHooks.egressInterface = () => iface;
		instanceHooks.print = (l: string) => void said.push(l);
		instanceHooks.curl = (a) => {
			args.push(a);
			return args.length === 1 ? '{"Answer":[{"data":"18.142.111.140"}]}' : "112.114.246.121\n";
		};
		return { got: instanceHooks.egressByLiteral(), args, said };
	} finally {
		Object.assign(instanceHooks, saved);
	}
}

test("Ingress: the wired lookup asks through the interface and says nothing when one is known", () => {
	const r = lookupWith("en0");
	assert.equal(r.got, "112.114.246.121");
	assert.deepEqual(r.args[1]?.slice(0, 2), ["--interface", "en0"]);
	assert.deepEqual(r.said, []);
});

const DOH_FOUR =
	'{"Answer":[{"data":"18.141.99.133"},{"data":"18.142.111.140"},{"data":"56.10.161.34"},{"data":"13.250.203.118"}]}';
function lookupAnswering(
	bound: (addr: string) => string | null,
	iface: string | null = "en0",
	doh: string | null = DOH_FOUR,
): { got: string | null; asked: string[] } {
	const saved = { ...instanceHooks };
	const asked: string[] = [];
	try {
		instanceHooks.egressInterface = () => iface;
		instanceHooks.print = () => {};
		instanceHooks.curl = (a) => {
			if (a[0]?.startsWith("https://")) return doh;
			const addr = new URL(a.find((x) => x.startsWith("http://")) ?? "").hostname;
			asked.push(addr);
			return bound(addr);
		};
		return { got: instanceHooks.egressByLiteral(), asked };
	} finally {
		Object.assign(instanceHooks, saved);
	}
}

// measured 2026-11-03: of 8 service addresses, 18.141.99.133 timed out 5 of 5 through en0 and answered unbound
test("Ingress: a service address that does not answer through the interface moves on to the next one", () => {
	const r = lookupAnswering((addr) => (addr === "18.141.99.133" ? null : "112.114.246.121\n"));
	assert.equal(r.got, "112.114.246.121");
	assert.deepEqual(r.asked, ["18.141.99.133", "18.142.111.140"]);
});

test("Ingress: a dead interface road asks three addresses at most and names them in the failure", () => {
	assert.throws(() => lookupAnswering(() => null), /en0 .*18\.141\.99\.133, 18\.142\.111\.140, 56\.10\.161\.34$/u);
});

test("Ingress: each way the DoH step fails names itself", () => {
	const dead = () => null;
	assert.throws(() => lookupAnswering(dead, "en0", null), /did not answer$/u);
	assert.throws(() => lookupAnswering(dead, "en0", "<html>"), /not JSON$/u);
	assert.throws(() => lookupAnswering(dead, "en0", '{"Answer":[{"data":"host.example."}]}'), /gave no IPv4 address/u);
});

test("Ingress: with no interface the lookup raises the reason and asks no service address", () => {
	assert.throws(() => lookupWith(null), /no physical default-route interface/u);
});

test(
	"Ingress: with no interface up authorizes nothing, though an unbound lookup would answer (t96)",
	riWithFake((f) => {
		Reflect.deleteProperty(process.env, "REMOTE_SUITE_PUBLIC_IP");
		process.env.FAKE_SG_CIDRS = "171.223.113.71/32";
		instanceHooks.egressProbe = realEgressProbe;
		instanceHooks.egressByLiteral = realEgressByLiteral;
		instanceHooks.egressInterface = () => null;
		instanceHooks.curl = (a) =>
			a[0]?.startsWith("https://") ? '{"Answer":[{"data":"18.142.111.140"}]}' : "118.167.4.231\n";
		instanceHooks.egressByName = () => "103.135.100.154";
		f.up();
		assert.deepEqual(f.calls("ec2", "authorize-security-group-ingress"), []);
		const said = f.prints.filter((l) => l.includes("no physical default-route interface"));
		assert.equal(said.length, 1, JSON.stringify(f.prints));
	}),
);

test("Ingress: the real route call answers an interface name or null without throwing", () => {
	const got = instanceHooks.egressInterface();
	assert.ok(got === null || /^\w+$/u.test(got), String(got));
});

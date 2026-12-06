import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pathJoinLikePython } from "../core/python_path.ts";
import { isJsonObject, parseJsonText, pythonRepr } from "../core/python_text.ts";
import { RULE_SOURCE } from "../core/rule_source.ts";
import { logEvent, redact } from "../core/run_log.ts";
import { errorMessage, sleepSync } from "../core/sync.ts";
import { pythonRound } from "../ledger/queries.ts";
import { openLocked } from "../testpool/slot.ts";

// tools/remote_instance.py: rent the test machine for the remote suite and destroy it again (ruling
// an internal ruling). One instance per task (0292), tagged purpose=suite,task=T, state in
// <state>/T/instance.json (the landing machine directly in <state>). AWS is the `aws` command as a process, as in Python;
// the per-task `up` lock is flock(2), taken here by openLocked (O_EXLOCK on macOS; flock(1) on the fd elsewhere).

export const AMI_PARAM = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id";
export const SSH_WAIT_S = 300;
export const READY_FILE = "/home/suite/.ready";
export const SSH_AUTO_OPTS = [
	"-o",
	"StrictHostKeyChecking=no",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"LogLevel=ERROR",
];
// t74a: ConnectTimeout only bounds the connect; a peer that accepts and then goes silent (2026-11-02, rsync held 21 min
// at 0% CPU on i-0aaaaaaaaaaaaaaa1) is ended by keepalives: ssh exits 255 after interval*count_max seconds of silence.
// The values live in landing.remote (server_alive_interval, server_alive_count_max); these are the fallbacks.
export const SERVER_ALIVE_INTERVAL = 15;
export const SERVER_ALIVE_COUNT_MAX = 4;
const posIntOr = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : d);
// ssh_alive_opts(): the keepalive options every ssh to the rented machine carries (suite.ts imports this one).
export function sshAliveOpts(cfgIn: object): string[] {
	const cfg = cfgIn as { server_alive_interval?: unknown; server_alive_count_max?: unknown };
	return [
		"-o",
		`ServerAliveInterval=${posIntOr(cfg.server_alive_interval, SERVER_ALIVE_INTERVAL)}`,
		"-o",
		`ServerAliveCountMax=${posIntOr(cfg.server_alive_count_max, SERVER_ALIVE_COUNT_MAX)}`,
	];
}
export const LANDING = "landing";
// this machine's public address the way ssh reaches AWS: by an address literal, not by a name. 2026-10-31 (t29):
// behind a rule-based proxy (HTTP proxy plus TUN), checkip.amazonaws.com by name egressed from 103.135.100.154 while
// the same AWS endpoint dialled by its address egressed from 118.167.17.120; ssh to the instance went the second way.
// The literal comes from DNS-over-HTTPS at a fixed address, so the fake-IP DNS of a TUN proxy is skipped; both
// lookups bypass the HTTP proxy. The lookup itself is bound to the default-route interface (t89: an address literal alone
// can still leave by a proxy exit under TUN); this assumes TUN leaves the default route physical, as measured with Clash
// (it adds narrower routes). A by-name answer is a different road (t91: it gave the proxy exit 103.135.100.154, was
// authorized, and ssh never answered), so it is kept as a reading and never used as the address.
// REMOTE_SUITE_PUBLIC_IP overrides.
export const EGRESS_HOST = "checkip.amazonaws.com";
export const EGRESS_DOH = "https://1.1.1.1/dns-query";
export const EGRESS_SOURCE = `${EGRESS_HOST} by address via ${EGRESS_DOH}`;
// service addresses one lookup tries: each can cost curl's 5 s, and one address of eight can be dead through the
// interface while it answers unbound (t96: 18.141.99.133, 5 timeouts of 5)
export const EGRESS_ADDRESS_TRIES = 3;
export const SSH_PORT = 22;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
export const QUOTA_CODE = "L-1216C47A";
const STANDARD_FAMILIES = new Set("acdhimrtz");
const RESERVED_TASKS = new Set(["usage.jsonl", "instance.json"]);
const SIZE_VCPUS: Record<string, number> = { nano: 1, micro: 1, small: 1, medium: 1, large: 2, xlarge: 4 };
export const BOOT_COOLDOWN_S = 1800;
export const BOOT_FAILED_FILE = "boot_failed.json";
export const DEFAULT_KEEP_MINUTES = 90;
// an executor's own standard, not measured: lock wait 30 min plus suite steps of 30 min each, with room
export const IN_USE_CEILING_MINUTES = 240;
export const SETUP_LOG = "/var/log/cloud-init-output.log";
const SETUP_SH = join(RULE_SOURCE, "adhoc_jobs/remote_suite/setup.sh");
const EXPIRE_WATCHER = fileURLToPath(new URL("./expire_watcher.ts", import.meta.url));

export class AwsError extends Error {
	override name = "AwsError";
}

export interface AwsBlock {
	profile: string;
	region: string;
	instance_type: string;
	key_name: string;
	security_group: string;
	tag: string;
	on_demand?: boolean;
	keep_minutes?: number;
	public_key?: string;
	// A fixed image; without it each machine gets the current Ubuntu image, whose id its state records.
	ami?: string;
	usd_per_hour?: number | null;
	python_version?: string;
	boot_cooldown_s?: number;
	ssh_wait_s?: number;
	[key: string]: unknown;
}
export interface InstanceCfg {
	user?: string;
	aws?: AwsBlock | null;
	task?: string | null;
	node_version?: string | number;
	[key: string]: unknown;
}
export interface State {
	id: string;
	image_id?: string;
	ip?: string | null;
	started_at?: string;
	deadline?: string | number | null;
	claimed_at?: string;
	// who wrote `deadline`: a claim's bound (claimDeadline) or a keep (scheduleExpiry); with keep >= the in-use
	// ceiling the two values coincide, so reuse tells them apart by this mark, not by the value (review two F3)
	deadline_by?: "claim" | "keep";
	// t74a: the process holding the claim; cleared when it lets go (scheduleExpiry, down). Another process finds the
	// machine in use while this pid is alive and the deadline has not passed (inUseByOther)
	claimed_pid?: number;
	[key: string]: unknown;
}

export interface RunResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

// Seams the tests replace: the clocks, the sleep, the line output, the detached watcher, and the one process runner
// that every `aws` and `ssh` call goes through (the tests answer them in-process instead of reaching a network).
export const instanceHooks = {
	now: (): number => Date.now() / 1000,
	monotonic: (): number => performance.now() / 1000,
	run: (cmd: string, args: readonly string[], timeoutMs?: number): RunResult => {
		const p = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 30, timeout: timeoutMs });
		return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? "", error: p.error };
	},
	sleep: (seconds: number): void => {
		sleepSync(seconds);
	},
	print: (line: string): void => {
		process.stdout.write(`${line}\n`);
	},
	printErr: (line: string): void => {
		process.stderr.write(`${line}\n`);
	},
	pid: (): number => process.pid,
	// is `pid` a live process on this machine (EPERM: alive, someone else's)
	alive: (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "EPERM";
		}
	},
	spawnWatcher: (argv: readonly string[]): void => {
		spawn(argv[0] ?? "", argv.slice(1), { stdio: "ignore", detached: true }).unref();
	},
	// the egress AWS sees when dialled by address; raises, naming the step, when the lookup fails
	egressByLiteral: (): string | null => {
		const q = instanceHooks.curl([`${EGRESS_DOH}?name=${EGRESS_HOST}&type=A`, "-H", "accept: application/dns-json"]);
		if (q === null) throw new Error(`${EGRESS_DOH} did not answer`);
		const doc = (() => {
			try {
				return parseJsonText(q);
			} catch {
				throw new Error(`${EGRESS_DOH} answered something that is not JSON`);
			}
		})();
		const answers = isJsonObject(doc) && Array.isArray(doc.Answer) ? doc.Answer : [];
		const addrs = answers
			.map((x) => (isJsonObject(x) ? x.data : null))
			.filter((d): d is string => typeof d === "string" && IPV4.test(d))
			.slice(0, EGRESS_ADDRESS_TRIES);
		if (addrs.length === 0) throw new Error(`${EGRESS_DOH} gave no IPv4 address for ${EGRESS_HOST}`);
		const iface = instanceHooks.egressInterface();
		// an unbound answer can be a proxy exit (t96: unbound 118.167.4.231, through en0 112.114.246.121), so none is asked
		if (!iface)
			throw new Error(
				"no physical default-route interface (route unreadable or a tunnel); unbound lookup not trusted",
			);
		for (const addr of addrs) {
			const ip = ipOf(instanceHooks.curl(egressLookupArgs(addr, iface)));
			if (ip !== null) return ip;
		}
		throw new Error(`no public IPv4 answer through ${iface} from ${addrs.join(", ")}`);
	},
	// the interface a DIRECT connection leaves by, null when unknown
	egressInterface: (): string | null => {
		const route = spawnSync("route", ["-n", "get", "default"], { encoding: "utf8", timeout: 5_000 });
		return defaultInterfaceOf(route.status === 0 ? route.stdout : null);
	},
	curl: (args: readonly string[]): string | null => curlText(args),
	// the egress AWS sees when dialled by name, null when the lookup fails: a reading to compare, never the address
	egressByName: (): string | null => ipOf(curlText([`https://${EGRESS_HOST}`])),
	// this machine's public IPv4 as ssh to an instance will present it, with how it was found (review eleven F1)
	egressProbe: (): EgressProbe => {
		const given = process.env.REMOTE_SUITE_PUBLIC_IP?.trim();
		if (given) return { ip: publicIpv4(given), by: "REMOTE_SUITE_PUBLIC_IP" };
		return pickEgress(instanceHooks.egressByLiteral, instanceHooks.egressByName);
	},
	// the address alone, null when unknown
	egressIp: (): string | null => instanceHooks.egressProbe().ip,
};

const isSpace = (c: string) => /\s/u.test(c);

// default_interface_of(): the physical interface in `route -n get default`, null when unreadable or a tunnel. A TUN proxy
// sends an unbound lookup out by its rules, possibly through a proxy exit, while its DIRECT rule for ssh leaves by this
// interface (t89: unbound 118.167.4.231, bound to en0 112.114.246.121, the instance's $SSH_CLIENT 112.114.246.121).
export function defaultInterfaceOf(routeText: string | null): string | null {
	const name = routeText?.match(/^\s*interface:\s*(\S+)\s*$/mu)?.[1];
	return name && !/^(utun|tun|tap|ppp|ipsec)/u.test(name) ? name : null;
}

// egress_lookup_args(): curl's arguments for asking the egress service at address `addr`, bound to `iface` when known.
export function egressLookupArgs(addr: string, iface: string | null): string[] {
	return [...(iface ? ["--interface", iface] : []), `http://${addr}/`, "-H", `Host: ${EGRESS_HOST}`];
}

function curlText(args: readonly string[]): string | null {
	const p = spawnSync("curl", ["-s", "-m", "5", "--noproxy", "*", ...args], { encoding: "utf8", timeout: 10_000 });
	return p.status === 0 ? (p.stdout ?? "") : null;
}

// public_ipv4(): a dotted IPv4 that can be this machine's public address (each octet <= 255; not 0/8, private,
// loopback, link-local, CGNAT, multicast or reserved), else null: the answer goes into a firewall rule.
export function publicIpv4(text: string | null): string | null {
	const ip = (text ?? "").trim();
	const m = IPV4.exec(ip);
	if (!m || m.slice(1).some((o) => Number(o) > 255 || (o.length > 1 && o.startsWith("0")))) return null;
	const blocked = [
		"0.0.0.0/8",
		"10.0.0.0/8",
		"100.64.0.0/10",
		"127.0.0.0/8",
		"169.254.0.0/16",
		"172.16.0.0/12",
		"192.168.0.0/16",
		"198.18.0.0/15",
		"224.0.0.0/3",
	];
	return blocked.some((c) => ipv4InCidr(ip, c)) ? null : ip;
}
const ipOf = publicIpv4;

// One egress lookup: the address, which road gave it, and, when the by-address road failed, why and what the by-name
// road said. The two roads can disagree behind a proxy that splits by destination (t29: 118.167.17.120 vs
// 103.135.100.154), so the by-name answer is only said aloud and written into the instance state for checking.
export interface EgressProbe {
	ip: string | null;
	by: "address" | "REMOTE_SUITE_PUBLIC_IP" | "none";
	by_address?: string | null;
	by_name?: string | null;
	address_failed?: string;
}

// pick_egress(): the address-literal answer, or no address at all. The by-name lookup is asked only when the literal
// one failed (returned null or threw), and its answer stays a reading beside the failure, never `ip`.
export function pickEgress(literal: () => string | null, byName: () => string | null): EgressProbe {
	let got: string | null = null;
	let why = "no IPv4 answer";
	try {
		got = literal();
	} catch (error) {
		why = `threw: ${instanceFirstLine(error).slice(0, 120)}`;
	}
	if (got !== null) return { ip: got, by: "address", by_address: got };
	const named = byName();
	return { ip: null, by: "none", by_address: null, by_name: named, address_failed: why };
}

// egress_fallback_line(): the line up prints when the by-address road failed, null when it did not.
export function egressFallbackLine(p: EgressProbe): string | null {
	if (p.address_failed === undefined) return null;
	return `remote_instance: egress by address (${EGRESS_DOH}) failed (${p.address_failed}); ${EGRESS_HOST} by name = ${p.by_name ?? "unknown"} is not trusted and not authorized (a proxy that splits by destination gives the two roads different exits, and ssh leaves by the other); set REMOTE_SUITE_PUBLIC_IP if ssh does not answer; both kept in instance.json under egress`;
}

export const taskOf = (task?: string | null) => task || LANDING;

// check_task(): a task name goes into an AWS tag shorthand and a directory name.
export function checkTask(task?: string | null): string | null {
	if (task === undefined || task === null) return null;
	if (
		!task ||
		task === LANDING ||
		RESERVED_TASKS.has(task) ||
		task.startsWith(".") ||
		Array.from(task).some((c) => isSpace(c) || "/\\,=[]{}\"'".includes(c))
	)
		throw new AwsError(
			`bad task name ${pythonRepr(task)} (not empty, not 'landing' or a state file name, no leading dot, whitespace, / \\ , = [ ] { } or quotes)`,
		);
	return task;
}

export const rootDir = () =>
	process.env.REMOTE_SUITE_STATE_DIR ||
	pathJoinLikePython(process.env.HOME ?? homedir(), ".local/share/testpool/remote_suite");
export const stateDir = (task?: string | null) =>
	taskOf(task) === LANDING ? rootDir() : pathJoinLikePython(rootDir(), task ?? "");

function readInstanceJson(path: string): unknown {
	try {
		return parseJsonText(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

export function readInstanceState(task?: string | null): State | null {
	const got = readInstanceJson(pathJoinLikePython(stateDir(task), "instance.json"));
	return isJsonObject(got) && got.id ? (got as State) : null;
}

export function writeInstanceState(d: State, task?: string | null): void {
	mkdirSync(stateDir(task), { recursive: true });
	writeFileSync(pathJoinLikePython(stateDir(task), "instance.json"), JSON.stringify(d));
}

export function readBootFailure(task?: string | null): { at: number; reason?: unknown } | null {
	const got = readInstanceJson(pathJoinLikePython(stateDir(task), BOOT_FAILED_FILE));
	return isJsonObject(got) && typeof got.at === "number" ? (got as { at: number; reason?: unknown }) : null;
}

export function writeBootFailure(reason: string, task?: string | null, now?: number): void {
	mkdirSync(stateDir(task), { recursive: true });
	writeFileSync(
		pathJoinLikePython(stateDir(task), BOOT_FAILED_FILE),
		JSON.stringify({ at: now ?? instanceHooks.now(), reason }),
	);
}

export function checkBootCooldown(a: AwsBlock, task?: string | null, now?: number): void {
	const f = readBootFailure(task);
	const cool = Number(a.boot_cooldown_s ?? BOOT_COOLDOWN_S);
	const left = f ? f.at + cool - (now ?? instanceHooks.now()) : 0;
	if (f && left > 0)
		throw new AwsError(
			`the last new instance failed to boot ${isoOfEpoch(f.at)} (${String(f.reason).slice(0, 160)}); not starting another for ${pythonRound(left / 60, 0)} more min (aws.boot_cooldown_s)`,
		);
}

export function clearState(task?: string | null): void {
	try {
		unlinkSync(pathJoinLikePython(stateDir(task), "instance.json"));
	} catch {
		/* missing_ok */
	}
}

export const isoOfEpoch = (epoch: number) => new Date(Math.floor(epoch) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

// epoch_of(): a deadline as epoch seconds: ISO UTC string, number, or null. A malformed string raises.
export function epochOf(v: unknown): number | null {
	if (v === null || v === undefined) return null;
	if (typeof v === "number") return v;
	const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(v) : null;
	if (!m) throw new AwsError(`time data ${pythonRepr(v)} does not match format '%Y-%m-%dT%H:%M:%SZ'`);
	return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000;
}

export function keepOf(cfg: InstanceCfg, explicit?: number | null): number {
	return explicit !== undefined && explicit !== null
		? explicit
		: Number(cfg.aws?.keep_minutes || DEFAULT_KEEP_MINUTES);
}

export function logUsage(event: string, iid: string, ts: number, extra: Record<string, unknown> = {}): void {
	mkdirSync(rootDir(), { recursive: true });
	appendFileSync(
		pathJoinLikePython(rootDir(), "usage.jsonl"),
		`${JSON.stringify({ event, id: iid, ts: pythonRound(ts, 0), ...extra })}\n`,
	);
}

export function monthFloor(now: number): number {
	const d = new Date(now * 1000);
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
}

export interface UsageRow {
	event: "up" | "down";
	id: string;
	ts: number;
	usd_per_hour?: number | null;
	[key: string]: unknown;
}

// read_usage(): (rows, bad) of usage.jsonl; a torn or incomplete line costs one row, not the file.
export function readUsage(): [UsageRow[], number] {
	let text: string;
	try {
		text = readFileSync(pathJoinLikePython(rootDir(), "usage.jsonl"), "utf8");
	} catch {
		return [[], 0];
	}
	const rows: UsageRow[] = [];
	let bad = 0;
	for (const line of text.split("\n").filter((l) => l.trim())) {
		let r: unknown;
		try {
			r = parseJsonText(line);
		} catch {
			bad++;
			continue;
		}
		if (
			isJsonObject(r) &&
			(r.event === "up" || r.event === "down") &&
			typeof r.id === "string" &&
			typeof r.ts === "number"
		)
			rows.push(r as UsageRow);
		else bad++;
	}
	return [rows, bad];
}

export function usageSpans(rows: readonly UsageRow[]): [UsageRow, number | null][] {
	const ups = new Map<string, UsageRow>();
	const end = new Map<string, number>();
	for (const r of rows) {
		if (r.event === "up") ups.set(r.id, r);
		else if (ups.has(r.id) && !end.has(r.id)) end.set(r.id, r.ts);
	}
	return [...ups].map(([i, u]) => [u, end.get(i) ?? null]);
}

export function monthMinutes(now: number): number {
	const floor = monthFloor(now);
	const [rows] = readUsage();
	const total = usageSpans(rows).reduce((sum, [u, e]) => sum + Math.max(0, (e ?? now) - Math.max(u.ts, floor)), 0);
	return Math.floor(total / 60);
}

export function usageUsd(day: string, now?: number) {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!m) throw new AwsError(`time data ${pythonRepr(day)} does not match format '%Y-%m-%d'`);
	const lo = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000;
	const hi = lo + 86400;
	const at = now || instanceHooks.now();
	const [rows, bad] = readUsage();
	let hours = 0;
	let usd = 0;
	let unpriced = 0;
	for (const [u, e] of usageSpans(rows)) {
		const h = Math.max(0, Math.min(e ?? at, hi) - Math.max(u.ts, lo)) / 3600;
		hours += h;
		if (u.usd_per_hour === undefined || u.usd_per_hour === null) unpriced += h;
		else usd += h * Number(u.usd_per_hour);
	}
	return {
		hours: pythonRound(hours, 4),
		usd: pythonRound(usd, 4),
		unpriced_hours: pythonRound(unpriced, 4),
		bad_rows: bad,
	};
}

export function awsBin(): string {
	if (process.env.REMOTE_SUITE_AWS) return process.env.REMOTE_SUITE_AWS;
	for (const dir of (process.env.PATH ?? "").split(":")) {
		const p = pathJoinLikePython(dir || ".", "aws");
		try {
			if (statSync(p).isFile()) return p;
		} catch {
			/* next */
		}
	}
	return pathJoinLikePython(process.env.HOME ?? homedir(), ".local/bin/aws");
}

const instanceShellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\"'\"'")}'`);

// Aws: one profile and region; a dry one prints each command (`+ aws …`) and runs nothing.
export class Aws {
	readonly a: AwsBlock;
	readonly dry: boolean;
	constructor(a: AwsBlock, dry = false) {
		this.a = a;
		this.dry = dry;
	}
	call(args: readonly string[], shown?: readonly string[]): string | null {
		const tail = ["--profile", this.a.profile, "--region", this.a.region];
		if (this.dry) {
			instanceHooks.print(`+ ${["aws", ...(shown ?? args), ...tail].map(instanceShellQuote).join(" ")}`);
			return null;
		}
		const p = instanceHooks.run(awsBin(), [...args, ...tail]);
		logEvent("aws", { args: (shown ?? args).map(redact), rc: p.status, error: p.error?.message });
		if (p.error) throw new AwsError(p.error.message);
		if (p.status !== 0) throw new AwsError((p.stderr || p.stdout).trim());
		return p.stdout;
	}
}

export function tagOf(a: AwsBlock): [string, string] {
	const at = a.tag.indexOf("=");
	return at < 0 ? [a.tag, ""] : [a.tag.slice(0, at), a.tag.slice(at + 1)];
}

// vcpus_of(): by the size word (c7i-flex.large 2, c7a.2xlarge 8); an unknown size counts as 2, said.
export function vcpusOf(itype: string): number {
	const size = itype.slice(itype.lastIndexOf(".") + 1);
	const known = SIZE_VCPUS[size];
	if (known !== undefined && Object.hasOwn(SIZE_VCPUS, size)) return known;
	const n = size.endsWith("xlarge") ? size.slice(0, -"xlarge".length) : "";
	if (/^\d+$/.test(n)) return 4 * Number(n);
	instanceHooks.printErr(
		`remote_instance: size ${pythonRepr(size)} of ${pythonRepr(itype)} is not in the vCPU table; counted as 2`,
	);
	return 2;
}

export const familyOf = (itype: string) => /^[a-z]+/.exec(itype)?.[0] ?? "";

export interface Listed {
	id: string;
	ip: string | null;
	state: string;
	launched: string | null;
	type: string;
	task: string;
}

function listed(aws: Aws, states: string, tagged: boolean): Listed[] {
	const [k, v] = tagOf(aws.a);
	const flt = [...(tagged ? [`Name=tag:${k},Values=${v}`] : []), `Name=instance-state-name,Values=${states}`];
	const out = aws.call(["ec2", "describe-instances", "--filters", ...flt, "--output", "json"]);
	if (out === null) return [];
	const doc = parseJsonText(out);
	const reservations = isJsonObject(doc) && Array.isArray(doc.Reservations) ? doc.Reservations : [];
	const got: Listed[] = [];
	for (const r of reservations)
		for (const i of isJsonObject(r) && Array.isArray(r.Instances) ? r.Instances : []) {
			if (!isJsonObject(i)) continue;
			const tags = Array.isArray(i.Tags) ? i.Tags.filter(isJsonObject) : [];
			got.push({
				id: String(i.InstanceId),
				ip: typeof i.PublicIpAddress === "string" ? i.PublicIpAddress : null,
				state: isJsonObject(i.State) ? String(i.State.Name) : "",
				launched: typeof i.LaunchTime === "string" ? i.LaunchTime : null,
				type: typeof i.InstanceType === "string" ? i.InstanceType : "",
				task: String(tags.find((t) => t.Key === "task")?.Value ?? LANDING),
			});
		}
	return got;
}

// The EC2 state name of instance `iid` ("" when AWS no longer lists it).
export function instanceStateOf(aws: Aws, iid: string): string {
	const all = "pending,running,shutting-down,terminated,stopping,stopped";
	return listed(aws, all, true).find((i) => i.id === iid)?.state ?? "";
}

// How long a running instance may leave ssh unanswered: landing.remote.aws.ssh_wait_s, SSH_WAIT_S when unset.
export function sshWaitOf(a: AwsBlock): number {
	const v = a.ssh_wait_s;
	return typeof v === "number" && v > 0 ? v : SSH_WAIT_S;
}

export function describe(aws: Aws, states = "pending,running", task?: string | null, everyTask = false): Listed[] {
	return listed(aws, states, true).filter((i) => everyTask || i.task === taskOf(task));
}

export function standardVcpusRunning(aws: Aws): number {
	return listed(aws, "pending,running", false)
		.filter((i) => STANDARD_FAMILIES.has(familyOf(i.type)))
		.reduce((sum, i) => sum + vcpusOf(i.type), 0);
}

const instanceFirstLine = (e: unknown) => errorMessage(e).split("\n")[0] ?? "";

export function checkQuota(aws: Aws): void {
	if (aws.dry) {
		aws.call(["service-quotas", "get-service-quota", "--service-code", "ec2", "--quota-code", QUOTA_CODE]);
		return;
	}
	let quota: number;
	try {
		const text = (
			aws.call([
				"service-quotas",
				"get-service-quota",
				"--service-code",
				"ec2",
				"--quota-code",
				QUOTA_CODE,
				"--query",
				"Quota.Value",
				"--output",
				"text",
			]) ?? ""
		).trim();
		quota = Number(text);
		if (!text || Number.isNaN(quota)) throw new AwsError(`could not convert string to float: ${pythonRepr(text)}`);
	} catch (error) {
		const msg = errorMessage(error);
		instanceHooks.print(
			`remote_instance: vCPU quota unreadable (${msg ? instanceFirstLine(error).slice(0, 100) : "?"}); AWS will refuse an over-quota start itself`,
		);
		return;
	}
	const used = standardVcpusRunning(aws);
	const fresh = vcpusOf(aws.a.instance_type);
	if (used + fresh > quota)
		throw new AwsError(
			`vCPU quota ${QUOTA_CODE}: ${used} running + ${fresh} new = ${used + fresh} > ${quota}; destroy one first (testpool_remote_down with its task)`,
		);
}

// ipv4InCidr(): whether a dotted IPv4 address lies in an IPv4 CIDR block; anything unparsable is outside.
export function ipv4InCidr(ip: string, cidr: string): boolean {
	const [base, bitsText] = cidr.split("/");
	if (bitsText === "") return false;
	const bits = Number(bitsText ?? "32");
	const toInt = (s: string): number | null => {
		const m = IPV4.exec(s);
		if (!m) return null;
		const o = m.slice(1).map(Number);
		return o.some((x) => x > 255) ? null : o.reduce((acc, x) => acc * 256 + x, 0);
	};
	const a = toInt(ip);
	const b = toInt(base ?? "");
	if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
	const span = 2 ** (32 - bits);
	return Math.floor(a / span) === Math.floor(b / span);
}

// ssh22Cidrs(): what a describe-security-groups document admits on tcp/22 (rules for all protocols count): the IPv4
// ranges, plus the sources this check cannot resolve to an address (group references, prefix lists).
export function ssh22Cidrs(doc: unknown): { cidrs: string[]; unresolved: string[] } {
	const cidrs: string[] = [];
	const unresolved: string[] = [];
	const nonEmpty = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
	const groups = isJsonObject(doc) && Array.isArray(doc.SecurityGroups) ? doc.SecurityGroups : [];
	for (const g of groups) {
		const perms = isJsonObject(g) && Array.isArray(g.IpPermissions) ? g.IpPermissions : [];
		for (const p of perms) {
			if (!isJsonObject(p)) continue;
			const from = typeof p.FromPort === "number" ? p.FromPort : null;
			const to = typeof p.ToPort === "number" ? p.ToPort : null;
			const covers =
				p.IpProtocol === "-1" || (p.IpProtocol === "tcp" && from !== null && to !== null && from <= 22 && 22 <= to);
			if (!covers) continue;
			for (const r of Array.isArray(p.IpRanges) ? p.IpRanges : [])
				if (isJsonObject(r) && typeof r.CidrIp === "string") cidrs.push(r.CidrIp);
			if (nonEmpty(p.UserIdGroupPairs)) unresolved.push("UserIdGroupPairs");
			if (nonEmpty(p.PrefixListIds)) unresolved.push("PrefixListIds");
		}
	}
	return { cidrs, unresolved: [...new Set(unresolved)] };
}

// open_ssh_for_me(): make sure the security group lets this machine's ssh in before renting, and return the `<ip>/32`
// this call authorized (null when nothing was added). Seen 2026-10-31: tcp/22 admitted two /32s, the landing machine
// egressed from a third address, and every boot ended 300 s later in "ssh did not answer (exit 255: no stderr)".
// An unreadable group or address, or a tcp/22 rule sourced from a group reference or prefix list, is said and nothing
// is added; a refused authorize raises before any instance exists.
export function openSshForMe(aws: Aws, egress: EgressProbe = instanceHooks.egressProbe()): string | null {
	const sg = aws.a.security_group;
	const describeArgs = ["ec2", "describe-security-groups", "--group-ids", sg, "--output", "json"];
	if (aws.dry) {
		aws.call(describeArgs);
		const ip = egress.ip ?? "<public-ip>";
		aws.call(authorizeArgs("authorize", sg, `${ip}/32`));
		return null;
	}
	let admits: { cidrs: string[]; unresolved: string[] };
	try {
		admits = ssh22Cidrs(parseJsonText(aws.call(describeArgs) ?? ""));
	} catch (error) {
		instanceHooks.print(
			`remote_instance: security group ${sg} unreadable (${instanceFirstLine(error).slice(0, 100)}); ssh ingress not checked`,
		);
		return null;
	}
	const ip = egress.ip;
	if (ip === null) {
		instanceHooks.print(`remote_instance: egress address unknown (${EGRESS_SOURCE}); ssh ingress not checked`);
		return null;
	}
	const { cidrs, unresolved } = admits;
	if (cidrs.some((c) => ipv4InCidr(ip, c))) return null;
	if (unresolved.length > 0) {
		instanceHooks.print(
			`remote_instance: security group ${sg} admits tcp/22 via ${unresolved.join(", ")}; ssh ingress from ${ip} not checked`,
		);
		return null;
	}
	const cidr = `${ip}/32`;
	try {
		aws.call(authorizeArgs("authorize", sg, cidr));
	} catch (error) {
		// a concurrent up (another task) added the same rule between our describe and our authorize: it is admitted,
		// and the rule is that up's, not ours, so nothing is recorded (same road as "already admitted")
		if (error instanceof AwsError && error.message.includes("InvalidPermission.Duplicate")) {
			instanceHooks.print(
				`remote_instance: security group ${sg} already allows ${cidr} (added meanwhile); not recorded as ours`,
			);
			return null;
		}
		throw new AwsError(
			`security group ${sg} does not admit ssh from this machine (${ip}): tcp/22 admits ${cidrs.join(", ") || "nothing"}, and adding ${cidr} was refused (${instanceFirstLine(error).slice(0, 150)}); no instance started`,
		);
	}
	instanceHooks.print(
		`remote_instance: security group ${sg} now allows ${cidr} on tcp/22 (this machine's address; the last down revokes it)`,
	);
	return cidr;
}

const authorizeArgs = (verb: "authorize" | "revoke", sg: string, cidr: string): string[] => [
	"ec2",
	`${verb}-security-group-ingress`,
	"--group-id",
	sg,
	"--protocol",
	"tcp",
	"--port",
	String(SSH_PORT),
	"--cidr",
	cidr,
];

// release_ssh(): after the `gone` machines ended, revoke the rules an `up` recorded as its own. Only those: a rule
// someone added by hand is never touched. While another tagged machine of any task still runs, the rules stay and
// move onto that machine's instance.json, so the last down revokes them. Failures are printed, never raised.
export function releaseSsh(aws: Aws, recorded: readonly string[], gone: ReadonlySet<string>): void {
	if (aws.dry || recorded.length === 0) return;
	const sg = aws.a.security_group;
	let drop: string[];
	let others: Listed[];
	try {
		const have = new Set(
			ssh22Cidrs(
				parseJsonText(aws.call(["ec2", "describe-security-groups", "--group-ids", sg, "--output", "json"]) ?? ""),
			).cidrs,
		);
		drop = [...new Set(recorded)].filter((c) => have.has(c)).sort();
		if (drop.length === 0) return;
		others = describe(aws, undefined, undefined, true).filter((i) => !gone.has(i.id));
	} catch (error) {
		instanceHooks.printErr(`remote_instance: security group ${sg} left as is (${instanceFirstLine(error)})`);
		return;
	}
	if (others.length > 0) {
		let carried = 0;
		for (const i of others) {
			const task = i.task === LANDING ? null : i.task;
			const st = readInstanceState(task);
			if (st && st.id === i.id) {
				writeInstanceState(recordCidrs(st, drop), task);
				carried += 1;
			}
		}
		if (carried === 0) {
			// nobody's instance.json carries the rule now, so no later down would revoke it: say so loudly
			instanceHooks.printErr(
				`remote_instance: security group ${sg} left behind: ${drop.join(" ")} (still used by ${others
					.map((i) => i.id)
					.sort()
					.join(" ")}, none of which has an instance.json to carry it; revoke by hand once they are down)`,
			);
			return;
		}
		instanceHooks.print(
			`remote_instance: security group ${sg} keeps ${drop.join(" ")}: still used by ${others
				.map((i) => i.id)
				.sort()
				.join(" ")}`,
		);
		return;
	}
	for (const cidr of drop) {
		try {
			aws.call(authorizeArgs("revoke", sg, cidr));
			instanceHooks.print(`remote_instance: security group ${sg} no longer allows ${cidr}`);
		} catch (error) {
			instanceHooks.printErr(`remote_instance: could not revoke ${cidr} from ${sg}: ${instanceFirstLine(error)}`);
		}
	}
}

const recordedOf = (st: State | null): string[] =>
	Array.isArray(st?.sg_cidr_added) ? st.sg_cidr_added.filter((c): c is string => typeof c === "string") : [];

const recordCidrs = (st: State, cidrs: readonly string[]): State =>
	cidrs.length ? { ...st, sg_cidr_added: [...new Set([...recordedOf(st), ...cidrs])].sort() } : st;

// sg_line(): doctor's `sg:` line.
export function sgLine(a: AwsBlock): string {
	let have: string[];
	try {
		have = ssh22Cidrs(
			parseJsonText(
				new Aws(a).call(["ec2", "describe-security-groups", "--group-ids", a.security_group, "--output", "json"]) ??
					"",
			),
		).cidrs;
	} catch (error) {
		return `sg: unknown (${(instanceFirstLine(error) || "aws failed").slice(0, 150)})`;
	}
	const ip = instanceHooks.egressIp();
	const mine = ip ? `${ip} ${have.some((c) => ipv4InCidr(ip, c)) ? "in" : "NOT in"}` : `unknown (${EGRESS_SOURCE})`;
	return `sg: tcp/22 allows ${have.join(" ") || "(nothing)"}; this machine ${mine}`;
}

// runners(): every purpose=suite machine pending or running, measured now; `task` narrows to one.
export function runners(
	task: string | null,
	cfg: InstanceCfg,
): { id: string; ip: string | null; nproc: number; task: string }[] {
	if (!cfg.aws) return [];
	let got: Listed[];
	try {
		got = describe(new Aws(cfg.aws), undefined, task, task === null);
	} catch (error) {
		if (!(error instanceof AwsError)) throw error;
		instanceHooks.printErr(
			`remote_instance: runners unknown (${(instanceFirstLine(error) || "aws failed").slice(0, 120)})`,
		);
		return [];
	}
	return got.map((i) => ({ id: i.id, ip: i.ip, nproc: vcpusOf(i.type), task: i.task }));
}

// remote.node_version as a node major for SUITE_NODE: a positive integer (26 or "26") or null; anything else is never spliced into user-data.
export function nodeMajorOf(v: unknown): string | null {
	const t = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
	return /^[1-9][0-9]*$/.test(t) ? t : null;
}

// build_user_data(): setup.sh run by cloud-init, with the suite user's key, the python version and (when remote.node_version is set) the node major exported first.
export function buildUserData(
	a: AwsBlock,
	pubkey: string,
	setupText?: string,
	nodeVersion?: string | number,
	selfDestructMinutes?: number,
): string {
	let body = (setupText ?? readFileSync(SETUP_SH, "utf8")).split("\n");
	if (body.at(-1) === "") body.pop();
	if (body[0]?.startsWith("#!")) body = body.slice(1);
	// SUITE_NODE consumer: the rule source's adhoc_jobs/remote_suite/setup.sh (ci merge f8ae4fdcae) installs node by this variable.
	const head = `#!/bin/sh\nexport SUITE_PUBKEY=${instanceShellQuote(pubkey.trim())}\nexport SUITE_PYTHON=${instanceShellQuote(String(a.python_version ?? "3.14"))}\n${
		nodeMajorOf(nodeVersion) === null
			? ""
			: `export SUITE_NODE=${instanceShellQuote(String(nodeMajorOf(nodeVersion)))}\n`
	}`;
	const fuse = selfDestructMinutes === undefined ? "" : `shutdown -h +${Math.ceil(selfDestructMinutes)}\n`;
	return `${head + fuse + body.join("\n")}\n`;
}

export function runArgs(
	a: AwsBlock,
	ami: string,
	userData: string,
	task?: string | null,
	terminateOnShutdown = false,
): string[] {
	const [k, v] = tagOf(a);
	const args = [
		"ec2",
		"run-instances",
		"--image-id",
		ami,
		"--instance-type",
		a.instance_type,
		"--key-name",
		a.key_name,
		"--security-group-ids",
		a.security_group,
		"--count",
		"1",
		"--tag-specifications",
		`ResourceType=instance,Tags=[{Key=${k},Value=${v}},{Key=task,Value=${taskOf(task)}}]`,
		"--user-data",
		userData,
		"--output",
		"json",
		...(terminateOnShutdown ? ["--instance-initiated-shutdown-behavior", "terminate"] : []),
	];
	return (a.on_demand ?? true) ? args : [...args, "--instance-market-options", "MarketType=spot"];
}

export function pubkeyOf(a: AwsBlock): string {
	const raw = a.public_key || pathJoinLikePython(process.env.HOME ?? homedir(), ".ssh/id_ed25519.pub");
	const p = raw.startsWith("~") ? (process.env.HOME ?? homedir()) + raw.slice(1) : raw;
	try {
		return readFileSync(p, "utf8").trim();
	} catch (error) {
		throw new AwsError(`public key unreadable (${p}): ${errorMessage(error)}`);
	}
}

function ssh(cfg: InstanceCfg, ip: string, remote: readonly string[]): RunResult {
	return instanceHooks.run(
		"ssh",
		[
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=5",
			...sshAliveOpts(cfg),
			...SSH_AUTO_OPTS,
			`${cfg.user}@${ip}`,
			...remote,
		],
		30_000,
	);
}

// remote_node_line(): `node: v26.x` as the machine answers `node -v` (t45's acceptance line), or why it did not.
export function remoteNodeLine(cfg: InstanceCfg, ip: string): string {
	const node = typeof cfg.node === "string" && cfg.node ? cfg.node : "node";
	const p = ssh(cfg, ip, [node, "-v"]);
	const out = (p.stdout ?? "").trim();
	if (p.status === 0 && /^v\d+/.test(out)) return `node: ${out}`;
	const err = ((p.stderr ?? "").trim().split("\n").at(-1) ?? "").slice(0, 120);
	return `node: missing (${node} -v exit ${p.status}${err ? `: ${err}` : ""})`;
}

// wait_ssh(): until suite@ip answers and setup.sh has written the ready file; the error's first line says which half failed.
export function waitSsh(
	cfg: InstanceCfg,
	ip: string,
	waitS = SSH_WAIT_S,
	sleep = instanceHooks.sleep,
	clock = instanceHooks.monotonic,
	stateOf: (() => string) | null = null,
	answerS = waitS,
): void {
	const t0 = clock();
	const end = t0 + waitS;
	let last = "no attempt finished";
	let answered = false;
	for (;;) {
		const p = ssh(cfg, ip, ["test", "-f", READY_FILE]);
		if (p.status !== 0 && stateOf) {
			// an instance that is no longer running will never answer: stop waiting now, not after waitS
			// a failed describe is not an answer: the state is unknown, keep waiting; only a read non-running state gives up
			let state: string | null = null;
			try {
				state = stateOf();
			} catch (error) {
				if (!(error instanceof AwsError)) throw error;
				instanceHooks.print(
					`remote_instance: state of ${ip} unknown (${instanceFirstLine(error)}), still waiting for ssh`,
				);
			}
			if (state !== null && state !== "running" && state !== "pending")
				throw new AwsError(`ssh to ${ip} given up: the instance is ${state || "gone"}, not running`);
		}
		if (p.error && (p.error as NodeJS.ErrnoException).code === "ETIMEDOUT") last = "ssh did not answer (timed out)";
		else if (p.status === 0) return;
		else {
			const err = (p.stderr ?? "").trim().split("\n").filter(Boolean);
			if (p.status !== 255) answered = true;
			last =
				p.status === 255
					? `ssh did not answer (exit ${p.status}: ${err.length ? (err.at(-1) ?? "").slice(0, 120) : "no stderr"})`
					: `ssh answered, ${READY_FILE} is missing (setup.sh has not finished or failed)`;
		}
		// sshd that never answered gives up at answerS; once it answered, setup.sh may take until waitS
		const limit = answered ? waitS : Math.min(answerS, waitS);
		if (clock() >= t0 + limit || clock() >= end) {
			let msg = `ssh to ${ip} (and ${READY_FILE}) not ready after ${pythonRound(limit, 0)} s: ${last}`;
			if (last.startsWith("ssh answered")) {
				const d = ssh(cfg, ip, [`ls -l ${READY_FILE} 2>&1; tail -20 ${SETUP_LOG} 2>&1`]);
				msg +=
					d.error && (d.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
						? "\n(the diagnosis call timed out)"
						: `\n${(d.stdout || d.stderr || "").trim()}`;
			}
			throw new AwsError(msg);
		}
		sleep(10);
	}
}

// _task_lock(): one `up` at a time per task, flock on <state dir>/.up.lock (openLocked waits: O_EXLOCK on macOS, flock(1) elsewhere).
function withTaskLock<T>(task: string | null | undefined, dry: boolean, body: () => T): T {
	if (dry) return body();
	mkdirSync(stateDir(task), { recursive: true });
	const fd = openLocked(
		pathJoinLikePython(stateDir(task), ".up.lock"),
		constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
		0o644,
		{ wait: true },
	);
	try {
		return body();
	} finally {
		closeSync(fd);
	}
}

export interface UpOptions {
	dry?: boolean;
	keepMinutes?: number | null;
	waitS?: number;
	sleep?: (seconds: number) => void;
	task?: string | null;
	// t72: rent and write instance.json, then return without waiting for the machine (upFleet settles it after it
	// rented every member, so the N machines boot side by side); a machine already running is reused as before
	launchOnly?: boolean;
	// The machine shuts itself down, which terminates it, this long after booting, with no help from this computer.
	selfDestructMinutes?: number;
	// Keep the failed-boot cooldown under this name, not the task's.
	cooldownTask?: string;
}

// up(): the running tagged instance of `task`, started if there is none: {id, ip, started_at, deadline} (null in a dry run).
export function up(cfg: InstanceCfg, o: UpOptions = {}): State | null {
	checkTask(o.task);
	return withTaskLock(o.task, o.dry ?? false, () => start(cfg, o));
}

function start(cfg: InstanceCfg, o: UpOptions): State | null {
	const a = cfg.aws;
	if (!a) throw new AwsError("landing.remote.aws is not set");
	const dry = o.dry ?? false;
	const aws = new Aws(a, dry);
	if (!dry) reapAll(cfg);
	const egress = instanceHooks.egressProbe();
	const fellBack = egressFallbackLine(egress);
	if (fellBack) instanceHooks.print(fellBack);
	const added = openSshForMe(aws, egress); // before reuse or a start: either way ssh comes from this machine's address
	// both roads' answers go into instance.json when the by-address one failed, for checking against what ssh used
	const seen = (st: State): State => (egress.address_failed === undefined ? st : { ...st, egress });
	const note = (st: State): State => seen(added ? recordCidrs(st, [added]) : st);
	try {
		return boot(cfg, o, aws, note);
	} catch (error) {
		// Any failure, not only an AwsError (a state write that hits an fs error, a sleep hook that throws): unless the
		// instance.json on disk carries the rule, no down will ever see it, so it is revoked here (review ten F1).
		if (added && !carriesRule(o.task ?? null, added)) releaseSsh(aws, [added], new Set());
		throw error;
	}
}

// carries_rule(): does this task's instance.json, as it is on disk now, record `cidr` (false when it is unreadable)?
function carriesRule(task: string | null, cidr: string): boolean {
	try {
		return recordedOf(readInstanceState(task)).includes(cidr);
	} catch {
		return false;
	}
}

function boot(cfg: InstanceCfg, o: UpOptions, aws: Aws, note: (st: State) => State): State | null {
	const a = aws.a;
	const dry = aws.dry;
	const task = o.task ?? null;
	const keep = o.keepMinutes ?? null;
	const running = describe(aws, undefined, task);
	const inst = running[0];
	if (inst) {
		let st = readInstanceState(task);
		if (!(st && st.id === inst.id))
			st = { id: inst.id, started_at: inst.launched ?? isoOfEpoch(instanceHooks.now()) };
		const old = st.deadline;
		const oldBy = st.deadline_by;
		const left = (epochOf(old) ?? 0) - instanceHooks.now();
		if (inUseByOther(st))
			throw new InstanceInUse(
				`${inst.id} is claimed by pid ${st.claimed_pid} (claimed ${st.claimed_at ?? "?"}, deadline ${st.deadline}); not reused while that landing runs`,
			);
		st = note({
			...st,
			ip: inst.ip,
			deadline: claimDeadline(cfg),
			deadline_by: "claim",
			claimed_at: isoOfEpoch(instanceHooks.now()),
			claimed_pid: instanceHooks.pid(),
		});
		// a claim's bound (claimDeadline) is not a keep: it is replaced, with a watcher; only a keep still over half
		// left and no longer than this keep stands
		if (keep && old && oldBy !== "claim" && left > keep * 30 && left <= keep * 60 + 60) {
			st.deadline = old;
			if (oldBy) st.deadline_by = oldBy;
			else delete st.deadline_by;
			writeInstanceState(st, task);
			instanceHooks.print(`remote_instance: reusing ${inst.id} (${inst.ip}), deadline ${old} stands`);
			return st;
		}
		writeInstanceState(st, task);
		instanceHooks.print(`remote_instance: reusing ${inst.id} (${inst.ip})`);
		return finish(st, keep, task);
	}
	if (!dry) checkBootCooldown(a, o.cooldownTask ?? task);
	checkQuota(aws);
	const ami =
		a.ami ||
		(
			aws.call(["ssm", "get-parameter", "--name", AMI_PARAM, "--query", "Parameter.Value", "--output", "text"]) ??
			"ami-DRYRUN"
		).trim();
	if (cfg.node_version !== undefined && nodeMajorOf(cfg.node_version) === null)
		instanceHooks.print(
			`remote_instance: remote.node_version ${JSON.stringify(cfg.node_version)} is not an integer major; SUITE_NODE not exported, node not installed`,
		);
	const ud = buildUserData(
		a,
		dry ? "ssh-ed25519 DRYRUN" : pubkeyOf(a),
		undefined,
		cfg.node_version,
		o.selfDestructMinutes,
	);
	const args = runArgs(a, ami, ud, task, o.selfDestructMinutes !== undefined);
	const shown = args.map((x) =>
		x === ud
			? `<user-data ${Buffer.byteLength(ud)} bytes sha1:${createHash("sha1").update(ud).digest("hex").slice(0, 12)}>`
			: x,
	);
	const out = aws.call(args, shown);
	if (dry || out === null) return null;
	const doc = parseJsonText(out);
	const first =
		isJsonObject(doc) && Array.isArray(doc.Instances) && isJsonObject(doc.Instances[0]) ? doc.Instances[0] : null;
	const iid = String(first?.InstanceId);
	const now = instanceHooks.now();
	logUsage("up", iid, now, {
		task: taskOf(task),
		started_at: isoOfEpoch(now),
		instance_type: a.instance_type,
		usd_per_hour: a.usd_per_hour ?? null,
	});
	if (o.launchOnly) {
		const st = note({
			id: iid,
			image_id: ami,
			started_at: isoOfEpoch(now),
			deadline: deadlineOf(cfg, o),
			deadline_by: "claim",
			claimed_at: isoOfEpoch(now),
			claimed_pid: instanceHooks.pid(),
		});
		writeInstanceState(st, task); // no ip yet: settleBoot() fills it; a down meanwhile still sees the machine and its rule
		return st;
	}
	return settleBoot(cfg, o, aws, (st) => note({ ...st, image_id: ami }), iid);
}

// settle_boot(): wait for a just-rented machine to run and answer, write its ip into instance.json; on a failed boot
// terminate it, note the cooldown and raise. `note` carries what start() adds (the ssh rule, the egress answers).
function settleBoot(cfg: InstanceCfg, o: UpOptions, aws: Aws, note: (st: State) => State, iid: string): State {
	const a = aws.a;
	const task = o.task ?? null;
	const keep = o.keepMinutes ?? null;
	let st: State;
	try {
		aws.call(["ec2", "wait", "instance-running", "--instance-ids", iid]);
		const got = describe(aws, undefined, task).filter((i) => i.id === iid);
		const ip = got[0]?.ip;
		if (!ip) throw new AwsError(`${iid} has no public ip`);
		st = {
			id: iid,
			ip,
			started_at: isoOfEpoch(instanceHooks.now()),
			deadline: deadlineOf(cfg, o),
			deadline_by: "claim",
			claimed_at: isoOfEpoch(instanceHooks.now()),
			claimed_pid: instanceHooks.pid(),
		};
		st = note(st);
		writeInstanceState(st, task);
		const answerS = o.waitS ?? sshWaitOf(a);
		instanceHooks.print(
			`remote_instance: ssh must answer within ${answerS} s (${a.ssh_wait_s ? "landing.remote.aws.ssh_wait_s" : "SSH_WAIT_S default"}), ${READY_FILE} within ${o.waitS ?? SSH_WAIT_S} s`,
		);
		waitSsh(
			cfg,
			ip,
			o.waitS ?? SSH_WAIT_S,
			o.sleep ?? instanceHooks.sleep,
			undefined,
			() => instanceStateOf(aws, iid),
			answerS,
		);
		// setup.sh's output stays in cloud-init's log on the machine; the node it installed is read back here (t49)
		instanceHooks.print(`remote_instance: ${remoteNodeLine(cfg, ip)}`);
	} catch (error) {
		if (!(error instanceof AwsError)) {
			// not a boot failure (an fs error writing instance.json, a sleep hook that throws): no cooldown note, but the
			// rented machine still goes, or it would keep the ssh rule alive past start()'s revoke (review ten F1)
			try {
				down(cfg, { task });
			} catch (e) {
				instanceHooks.printErr(
					`remote_instance: could not terminate ${iid} (${instanceFirstLine(e)}); down it by hand`,
				);
			}
			throw error;
		}
		try {
			down(cfg, { task });
		} catch (e) {
			if (!(e instanceof AwsError)) throw e;
		}
		try {
			instanceSeams.writeBootFailure(instanceFirstLine(error), o.cooldownTask ?? task);
		} catch (werr) {
			instanceHooks.printErr(
				`remote_instance: could not write the boot-failure note (${errorMessage(werr)}); the cooldown will not apply`,
			);
		}
		throw new AwsError(`${error.message} (the new instance ${iid} was terminated)`);
	}
	try {
		unlinkSync(pathJoinLikePython(stateDir(task), BOOT_FAILED_FILE));
	} catch {
		/* missing_ok */
	}
	instanceHooks.print(`remote_instance: up ${iid} (${st.ip})`);
	return finish(st, keep, task);
}

// InstanceInUse: up found the task's machine claimed by another live process (t74a); the caller runs elsewhere and
// leaves that machine, its deadline and its ssh rule alone.
export class InstanceInUse extends AwsError {}

export interface FleetMember {
	task: string | null;
	state: State | null;
	error: AwsError | null;
}

// up_fleet(): one machine per task in `tasks` for one landing (t72, landing.remote.instances). Every member is rented
// (or reused) first, then each new one is waited for, so they boot side by side; each keeps its own instance.json,
// deadline, claim and lock (t46, t57). A member whose up fails (busy, quota, a failed boot: it is terminated) comes
// back with its error and no state, and the caller runs its share on this machine.
export function upFleet(cfg: InstanceCfg, tasks: readonly (string | null)[], o: UpOptions = {}): FleetMember[] {
	const rented: FleetMember[] = [];
	// a failure that is not an AwsError (an fs error writing a state) ends the fleet: every machine rented so far
	// goes, then the error is raised, so none is left running until its claim deadline (self review S1)
	const abandon = (error: unknown): never => {
		for (const m of rented)
			if (m.state && !o.dry)
				try {
					down(cfg, { task: m.task });
				} catch (e) {
					instanceHooks.printErr(
						`remote_instance: could not terminate ${m.state.id} (${instanceFirstLine(e)}); down it by hand`,
					);
				}
		throw error;
	};
	for (const task of tasks) {
		try {
			rented.push({ task, state: up(cfg, { ...o, task, launchOnly: true }), error: null });
		} catch (error) {
			if (!(error instanceof AwsError)) abandon(error);
			rented.push({ task, state: null, error: error as AwsError });
		}
	}
	return rented.map((m) => {
		if (!m.state || m.state.ip || o.dry) return m;
		const iid = m.state.id;
		try {
			const st = withTaskLock(m.task, false, () => {
				// what start() recorded at launch (ssh rule, egress) stays in the state settleBoot() writes
				const keepRecorded = (s2: State): State => ({ ...(readInstanceState(m.task) ?? {}), ...s2 });
				return settleBoot(cfg, { ...o, task: m.task }, new Aws(cfg.aws as AwsBlock, false), keepRecorded, iid);
			});
			return { ...m, state: st };
		} catch (error) {
			if (!(error instanceof AwsError)) {
				m.state = null; // settle already took this one down
				return abandon(error);
			}
			m.state = null;
			return { ...m, state: null, error };
		}
	});
}

// in_use_by_other(): is this state's claim held by a different process that is alive, with its deadline not passed?
// A claim whose holder died, or whose deadline passed (a hung holder), is free; a state without claimed_pid (written
// before t74a) is free, as it was.
export function inUseByOther(st: State, now = instanceHooks.now()): boolean {
	const pid = st.claimed_pid;
	if (typeof pid !== "number" || pid === instanceHooks.pid()) return false;
	const until = epochOf(st.deadline);
	if (until !== null && until <= now) return false;
	return instanceHooks.alive(pid);
}

// claim_deadline(): the bound a claim writes at once, so a claimer killed before it releases (no down, no keep
// deadline) still leaves a machine the next up or doctor reaps: now + max(keep, the in-use ceiling).
export function claimDeadline(cfg: InstanceCfg, now = instanceHooks.now()): string {
	return isoOfEpoch(now + Math.max(keepOf(cfg), IN_USE_CEILING_MINUTES) * 60);
}

// A machine on its own timer may be used for that long, and no longer.
function deadlineOf(cfg: InstanceCfg, o: UpOptions): string {
	return o.selfDestructMinutes === undefined
		? claimDeadline(cfg)
		: isoOfEpoch(instanceHooks.now() + o.selfDestructMinutes * 60);
}

function finish(st: State, keep: number | null, task: string | null): State {
	if (keep === null) return st;
	if (keep) instanceSeams.scheduleExpiry(st.id, keep, undefined, task);
	return readInstanceState(task) ?? st;
}

// down(): terminate the instance in the task's instance.json and any other tagged with that task; clear the state.
export function down(cfg: InstanceCfg, o: { dry?: boolean; task?: string | null } = {}): string[] {
	const a = cfg.aws;
	if (!a) throw new AwsError("landing.remote.aws is not set");
	checkTask(o.task);
	const aws = new Aws(a, o.dry ?? false);
	const ids = new Set(describe(aws, "pending,running,stopping,stopped", o.task).map((i) => i.id));
	const st = readInstanceState(o.task);
	if (st) ids.add(st.id);
	if (o.dry) {
		aws.call(["ec2", "terminate-instances", "--instance-ids", "<ids from instance.json and the tag>"]);
		return [];
	}
	const sorted = [...ids].sort();
	if (sorted.length) {
		try {
			aws.call(["ec2", "terminate-instances", "--instance-ids", ...sorted, "--output", "json"]);
			aws.call(["ec2", "wait", "instance-terminated", "--instance-ids", ...sorted]);
		} catch (error) {
			// AWS forgets a terminated machine after a while, and one that destroyed itself has no one left to say so.
			if (!(error instanceof AwsError && error.message.includes("InvalidInstanceID.NotFound"))) throw error;
			const left = describe(aws, "pending,running,stopping,stopped", o.task).map((i) => i.id);
			if (left.length) {
				aws.call(["ec2", "terminate-instances", "--instance-ids", ...left, "--output", "json"]);
				aws.call(["ec2", "wait", "instance-terminated", "--instance-ids", ...left]);
			}
		}
		for (const i of sorted) logUsage("down", i, instanceHooks.now(), { task: taskOf(o.task) });
	}
	releaseSsh(aws, recordedOf(st), new Set(sorted));
	clearState(o.task);
	instanceHooks.print(`remote_instance: down ${sorted.join(" ") || "(nothing running)"}`);
	return sorted;
}

// schedule_expiry(): write the deadline and start a detached `_expire` watcher (its own session, outlives this process).
export function scheduleExpiry(iid: string, minutes: number, clock = instanceHooks.now, task?: string | null): number {
	const deadline = clock() + minutes * 60;
	const st = readInstanceState(task);
	if (st && st.id === iid) {
		// only this process's own claim is let go: a late keep from a holder whose claim was taken over keeps the new pid
		const { claimed_pid: held, ...rest } = st;
		const mine = held === undefined || held === instanceHooks.pid();
		writeInstanceState(
			{ ...rest, ...(mine ? {} : { claimed_pid: held }), deadline: isoOfEpoch(deadline), deadline_by: "keep" },
			task,
		);
	}
	instanceHooks.spawnWatcher([
		process.execPath,
		EXPIRE_WATCHER,
		"_expire",
		"--id",
		iid,
		"--deadline",
		String(deadline),
		...(taskOf(task) !== LANDING && task ? ["--task", task] : []),
	]);
	return deadline;
}

// The tests replace the expiry and the boot-failure note through this object (Python patches the module attributes).
export const instanceSeams = {
	writeBootFailure: (reason: string, task?: string | null) => writeBootFailure(reason, task),
	scheduleExpiry: (iid: string, minutes: number, clock?: () => number, task?: string | null) =>
		scheduleExpiry(iid, minutes, clock, task),
};

// expire(): wait for the deadline, then terminate only if instance.json still names `iid` with this very deadline.
export function expire(
	cfg: InstanceCfg,
	iid: string,
	deadline: number,
	sleep = instanceHooks.sleep,
	clock = instanceHooks.now,
	task?: string | null,
): boolean {
	while (clock() < deadline) sleep(Math.min(30, Math.max(0, deadline - clock())));
	const st = readInstanceState(task);
	const cur = st ? epochOf(st.deadline) : null;
	if (!st || st.id !== iid || cur === null || cur > deadline + 1) return false;
	down(cfg, { task });
	return true;
}

export function tasksWithState(): (string | null)[] {
	try {
		return [
			null,
			...readdirSync(rootDir())
				.filter((n) => {
					try {
						return (
							statSync(pathJoinLikePython(rootDir(), n)).isDirectory() &&
							existsSync(pathJoinLikePython(rootDir(), n, "instance.json"))
						);
					} catch {
						return false;
					}
				})
				.sort(),
		];
	} catch {
		return [null];
	}
}

export const reapAll = (cfg: InstanceCfg, now?: number) => tasksWithState().filter((t) => reapExpired(cfg, now, t));

export function reapExpired(cfg: InstanceCfg, now?: number, task?: string | null): boolean {
	const st = readInstanceState(task);
	if (!st) return false;
	const at = now || instanceHooks.now();
	let dl: number | null;
	try {
		dl = epochOf(st.deadline);
	} catch (e) {
		// an unreadable deadline is not a missing one: the state file is damaged, or an older writer is using the
		// machine; downing it would give that user no grace, so keep it and say why
		instanceHooks.print(deadlineWarning(st, e instanceof Error ? e.message : String(e)));
		return false;
	}
	if (dl === null)
		// every claim writes a bounded deadline (claimDeadline), so a null one is a state from before that, or one a
		// killed claimer left: nothing can be relying on it, it counts as passed
		instanceHooks.print(`remote_instance: ${st.id} has no deadline (a killed claim, or older state), terminating it`);
	else if (dl > at) return false;
	else instanceHooks.print(`remote_instance: ${st.id} passed its deadline ${String(st.deadline)}, terminating it`);
	down(cfg, { task });
	return true;
}

// unreadable_deadline(): why `st.deadline` cannot be read, or null when it reads (a null deadline reads).
function unreadableDeadline(st: State): string | null {
	try {
		epochOf(st.deadline);
		return null;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

// deadline_warning(): the one line both reap and doctor say for a kept machine whose deadline does not read.
function deadlineWarning(st: State, why: string): string {
	return `instance: WARNING ${st.id} deadline ${JSON.stringify(st.deadline)} unreadable (${why}), keeping it`;
}

// instance_lines(): doctor's lines: running machines (all tasks, or the asked one) and this month's online minutes.
export function instanceLines(cfg: InstanceCfg, now?: number): string[] {
	const a = cfg.aws;
	if (!a) return ["instance: n/a (landing.remote.aws is not set)"];
	const at = now || instanceHooks.now();
	const task = cfg.task ?? null;
	let running: Listed[];
	try {
		reapAll(cfg, at);
		running = describe(new Aws(a), undefined, task, task === null);
	} catch (error) {
		if (!(error instanceof AwsError)) throw error;
		return [`instance: unknown (${(instanceFirstLine(error) || "aws failed").slice(0, 150)})`];
	}
	const lines: string[] = [];
	for (const i of running) {
		const st = readInstanceState(i.task === LANDING ? null : i.task);
		const own = st && st.id === i.id ? st : null;
		const since = own ? own.started_at : i.launched;
		lines.push(
			`instance: running ${i.id} ${i.ip}${since ? ` since ${since}` : ""}${i.task === LANDING ? "" : ` task=${i.task}`}`,
		);
		const bad = own ? unreadableDeadline(own) : null;
		// the same keep branch reapExpired takes: said on doctor's page too, not only in reap's print (review two F2)
		if (own && bad) lines.push(deadlineWarning(own, bad));
	}
	const mins = monthMinutes(at);
	const price = a.usd_per_hour;
	const cost = price ? ` ≈ $${((mins / 60) * price).toFixed(2)}` : " (aws.usd_per_hour not set: no dollar figure)";
	return [
		...(lines.length ? lines : ["instance: none"]),
		`month: ${mins} machine-min online${cost}, estimate from usage.jsonl, not Cost Explorer`,
		sgLine(a),
	];
}

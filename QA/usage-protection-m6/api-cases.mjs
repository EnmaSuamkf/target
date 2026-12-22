#!/usr/bin/env node
/**
 * Usage protection M6 — the API side of QA cases C1–C8 (workflow "Usage
 * protection M6 1/2 · target"): per-harness protection settings (contract row
 * K3), effective thresholds at the launch gate, the recheck of pending waits
 * after a settings change, upgrade from the old settings shape, and global
 * disable/restore. The browser parts (Settings → Quota at 390 px and 1440 px
 * for C1, C2 and C4) are done by the QA agent with free-browser; this script
 * does not open a browser.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline,
 * with these variables exported:
 *   QA_BASE_URL    the throwaway hub, e.g. http://127.0.0.1:8993
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken), $QA_HOME/target/config.json
 *   QA_HOME        /tmp/target-qa-<port> (the hub's TARGET_HOME is $QA_HOME/target,
 *                  the broker's AWB_HOME is $QA_HOME/awb)
 * By hand, after the stack is up:
 *   QA_BASE_URL=http://127.0.0.1:8993 QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json \
 *   QA_HOME=/tmp/target-qa-8993 node QA/usage-protection-m6/api-cases.mjs
 *
 * Safety (the M2/M3/M5 guards, unchanged): refuses to run (exit 2, before any
 * request) when one of the variables is missing, when the hub is the live one
 * (port 8893) or the live broker's (8890), when the config is under the real
 * ~/.target, when QA_HOME is inside the real HOME (symbolic links are followed
 * for both), or when QA_HUB_CONFIG is not $QA_HOME/target/config.json (the
 * simulation file must land in the TARGET_HOME of the hub under test). The
 * admin token is read from that config and never reaches stdout or the results
 * file.
 *
 * Simulated accounts, and only those: every case that reads a quota writes
 * `$QA_HOME/target/quota-simulation.json` (docs/quota.md) with ALL THREE runners
 * simulated, because `GET /api/quota` reads every runner: no real Claude, Codex
 * or GitHub Copilot account is ever read. The file is deleted before the cases
 * and again at the end.
 *
 * NO AGENT EVER RUNS. A launch the gate lets through reaches the throwaway
 * broker, which would start the real CLI on the operator's account. So the
 * working directory of every workflow here is a regular FILE, put in place right
 * after the workflow is created: the broker accepts and records the job, cannot
 * start anything in it (`spawn ENOTDIR`), and reports the step failed (see the
 * M5 script for why a file and not a missing directory). A launch is proved by
 * the broker's job row plus that exact error, which also proves that no CLI
 * was started; any other outcome fails the case.
 *
 * How a launch is counted: the rows of the throwaway broker's
 * `$QA_HOME/awb/events.db` whose body carries `jobId` = the step's id (one per
 * accepted launch), read from a COPY of that database (`brokerJobs`), never the
 * live file. `consumer` (`spawn:<runner>`) says which runner.
 *
 * One direct write (C7, the upgrade): no API writes a settings row in the shape
 * of before milestone 6, so C7 writes `{ enabled, thresholdPercent }` as the
 * `quota` row of the throwaway hub's own database ($QA_HOME/target/target.db,
 * the guarded TARGET_HOME), with a busy timeout, while no QA workflow exists;
 * the hub reads that row on every request. Nothing else is written outside the
 * API.
 *
 * Records: everything it creates is named `QA-UP6-…`. The cleanup before the
 * cases and at the end deletes EVERY workflow and Target named `QA-…` on the
 * throwaway hub (archived ones too), so run it before or after the browser
 * cases, never in the middle of one. It deletes them BEFORE the simulation file,
 * so no wait is left to be rechecked without a simulation. The quota settings
 * are put back to the K3 defaults (global on / 90, every harness inheriting)
 * before and after, and that restore is checked. Reporting and every other
 * setting are left alone.
 *
 * Time: about 5 minutes, most of it waiting for the hub's 30 s tick (C6, C8).
 * Every wait is bounded; a run that reaches 15 minutes fails the cases left.
 *
 * Output: `PASS <id> <title>` or `FAIL <id> <title>: <reason>` per case (C1–C8)
 * and for the cleanup (before and after, one check: planned = 9), then
 * `QA SUMMARY planned=<n> passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (method, path, status, short excerpts without secrets) go to
 * QA/usage-protection-m6/api-results.json next to this file.
 *
 * Plain Node >= 24, built-ins only.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");

// --------------------------------------------------------------------------------
// Guard: the throwaway stack, or nothing.

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

for (const name of ["QA_BASE_URL", "QA_HUB_CONFIG", "QA_HOME"]) {
	if (!process.env[name]) {
		refuse(`${name} is not set: run this through the target-qa-stack pipeline, or export QA_BASE_URL, QA_HUB_CONFIG and QA_HOME of the running QA stack (see the header)`);
	}
}

const BASE_URL = process.env.QA_BASE_URL.replace(/\/+$/, "");
{
	let url;
	try {
		url = new URL(BASE_URL);
	} catch {
		refuse(`QA_BASE_URL is not a URL (${JSON.stringify(BASE_URL)})`);
	}
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) {
		refuse(`QA_BASE_URL must be http://127.0.0.1:<port> (got ${BASE_URL})`);
	}
	if (url.port === "" || url.port === "8893") refuse("QA_BASE_URL must not be the live hub (port 8893)");
	if (url.port === "8890") refuse("QA_BASE_URL must not be the live broker (port 8890)");
}
const REAL_HOME = path.resolve(os.homedir());
const REAL_TARGET = path.join(REAL_HOME, ".target");
const QA_HOME = path.resolve(process.env.QA_HOME);
const HUB_CONFIG = path.resolve(process.env.QA_HUB_CONFIG);
const QA_TARGET_HOME = path.join(QA_HOME, "target");
const SIM_FILE = path.join(QA_TARGET_HOME, "quota-simulation.json");
const AWB_DB = path.join(QA_HOME, "awb", "events.db");
const WORK_ROOT = path.join(QA_HOME, "work");
{
	const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
	/** The path itself and, when it exists, where its symbolic links lead. */
	const places = (p) => {
		try {
			return [p, fs.realpathSync(p)];
		} catch {
			return [p];
		}
	};
	const homes = places(REAL_HOME);
	const targets = places(REAL_TARGET);
	if (places(HUB_CONFIG).some((p) => targets.some((root) => inside(p, root)))) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (places(QA_HOME).some((p) => homes.some((root) => inside(p, root)))) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (QA_HOME === path.parse(QA_HOME).root) refuse("QA_HOME must not be the filesystem root");
	if (HUB_CONFIG !== path.join(QA_TARGET_HOME, "config.json")) {
		refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) must be $QA_HOME/target/config.json, the TARGET_HOME the simulation file is written to`);
	}
	if (places(QA_TARGET_HOME).some((p) => [...homes, ...targets].some((root) => inside(p, root)))) refuse(`${QA_TARGET_HOME} leads into the real HOME`);
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
}

const ADMIN_TOKEN = (() => {
	try {
		const token = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8")).adminToken;
		if (typeof token !== "string" || token === "") refuse(`no adminToken in ${HUB_CONFIG} (has the QA hub started?)`);
		return token;
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
})();

// --------------------------------------------------------------------------------
// Secrets never leave this process: every text that is printed or written goes
// through `redact`.

const RUN = crypto.randomBytes(3).toString("hex");
/** What this script names its records. */
const PREFIX = "QA-UP6-";
/** What the cleanup before and after deletes (every QA record on the throwaway hub). */
const CLEANUP_PREFIX = "QA-";
/** Fake credential material carried in the simulation: never in a response. */
const FAKE = {
	accessToken: `QA-SECRET-${RUN}-access-token`,
	githubToken: `gho_QASECRET${RUN}`,
	email: "qa-user@example.invalid",
	login: `QA-LOGIN-${RUN}`,
	accountId: `QA-ACCOUNT-ID-${RUN}`,
};
/** A simulated account's raw id; the hub may only ever show its hash (accountKey). */
const rawAccount = (runner, name) => `QA-ACCOUNT-ID-${RUN}-${runner}-${name}`;
const LEAK_MARKERS = ["QA-SECRET-", "gho_QASECRET", "qa-user@example.invalid", "QA-LOGIN-", "QA-ACCOUNT-ID-"];

function redact(text) {
	return String(text)
		.split(ADMIN_TOKEN)
		.join("[REDACTED]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]")
		.replace(/target_session=[^;\s"]+/g, "target_session=[REDACTED]")
		.replace(/token=[A-Za-z0-9]{16,}/g, "token=[REDACTED]")
		.replace(/\b(?:gh[opsur]_|github_pat_)[A-Za-z0-9_]{6,}/g, "[REDACTED-GITHUB-TOKEN]")
		.replace(/QA-SECRET-[A-Za-z0-9-]+/g, "[QA-SECRET]")
		.replace(/QA-LOGIN-[A-Za-z0-9-]+/g, "[QA-LOGIN]")
		.replace(/QA-ACCOUNT-ID-[A-Za-z0-9-]+/g, "[QA-ACCOUNT-ID]")
		.replace(/qa-user@example\.invalid/g, "[QA-EMAIL]");
}

/** What a response body must never contain. */
function leaksIn(text) {
	const hits = LEAK_MARKERS.filter((marker) => text.includes(marker));
	if (text.includes(ADMIN_TOKEN)) hits.push("the admin token");
	return hits;
}

// --------------------------------------------------------------------------------
// Small helpers.

const iso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

function excerpt(value, max = 300) {
	if (value === undefined || value === null) return value;
	const text = redact(typeof value === "string" ? value : JSON.stringify(value));
	return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

function newContext(id, deadline) {
	return { id, deadline, requests: [], leaks: [], details: {}, workflows: [] };
}

/**
 * One HTTP call to the QA hub, logged on the case context (method, path,
 * status, duration, a short excerpt; never a secret). Every body is searched for
 * the simulation's fake credentials: one hit fails the case.
 */
async function api(ctx, method, urlPath, body, { auth = "admin" } = {}) {
	const headers = { accept: "application/json" };
	if (auth === "admin") headers.authorization = `Bearer ${ADMIN_TOKEN}`;
	const hasBody = method !== "GET" && method !== "DELETE";
	if (hasBody) headers["content-type"] = "application/json";
	let status = 0;
	let json = null;
	let text = "";
	const started = Date.now();
	try {
		const res = await fetch(`${BASE_URL}${urlPath}`, {
			method,
			headers,
			...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
			signal: AbortSignal.timeout(30_000),
		});
		status = res.status;
		text = await res.text();
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = null;
		}
	} catch (err) {
		text = `transport error: ${String(err)}`;
	}
	for (const hit of leaksIn(text)) ctx.leaks.push(`${method} ${urlPath}: ${hit.replace(/-$/, "")}`);
	ctx.requests.push({
		at: iso(),
		method,
		path: urlPath,
		auth,
		body: excerpt(body ?? null, 200),
		status,
		ms: Date.now() - started,
		excerpt: excerpt(json ?? text, 240),
	});
	return { status, json, text };
}

function expectStatus(res, expected, what) {
	check(res.status === expected, `${what}: expected HTTP ${expected}, got ${res.status} ${excerpt(res.json ?? res.text)}`);
	return res.json;
}

/** Polls `probe` until it returns a truthy value or the case deadline (or `timeoutMs`) passes. */
async function waitFor(ctx, what, probe, { timeoutMs = 20_000, intervalMs = 400 } = {}) {
	const deadline = Math.min(ctx.deadline, Date.now() + timeoutMs);
	for (;;) {
		const last = await probe();
		if (last) return last;
		if (Date.now() >= deadline) throw new CaseFailure(`timed out waiting: ${what}`);
		await sleep(intervalMs);
	}
}

// --------------------------------------------------------------------------------
// The launch count: the throwaway broker's job list ($QA_HOME/awb/events.db).

/**
 * The broker's jobs for a step (one row per accepted agent launch), oldest first.
 * Never their bodies. The broker writes its database with no busy timeout: a
 * reader that holds the lock while the broker commits makes the broker fail,
 * and in the first run that killed the QA broker. So this never opens the live
 * file: it reads a copy of the database (and its journal, when one exists) in a
 * scratch folder, and takes the copy again when a commit was under way.
 */
const BROKER_COPY_DIR = path.join(QA_HOME, "awb-read");

function brokerJobs(stepId) {
	if (!fs.existsSync(AWB_DB)) return [];
	for (let attempt = 1; ; attempt++) {
		try {
			return readBrokerCopy(stepId);
		} catch (err) {
			if (attempt >= 5) throw err;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		}
	}
}

function readBrokerCopy(stepId) {
	fs.mkdirSync(BROKER_COPY_DIR, { recursive: true });
	const copy = path.join(BROKER_COPY_DIR, "events.db");
	for (const suffix of ["", "-journal"]) {
		fs.rmSync(copy + suffix, { force: true });
		if (fs.existsSync(AWB_DB + suffix)) fs.copyFileSync(AWB_DB + suffix, copy + suffix);
	}
	const db = new DatabaseSync(copy, { readOnly: true });
	try {
		return db
			.prepare("SELECT id, consumer, received_at FROM events WHERE json_extract(body, '$.jobId') = ? ORDER BY id")
			.all(stepId)
			.map((row) => ({ id: Number(row.id), consumer: String(row.consumer), receivedAt: String(row.received_at) }));
	} finally {
		db.close();
	}
}

/** Deletes the copy folder (no broker state is kept here). */
function removeBrokerCopy() {
	try {
		fs.rmSync(BROKER_COPY_DIR, { recursive: true, force: true });
		return !fs.existsSync(BROKER_COPY_DIR);
	} catch {
		return false;
	}
}
const launches = (stepId) => brokerJobs(stepId).length;

// --------------------------------------------------------------------------------
// The simulation file ($QA_HOME/target/quota-simulation.json).

const SIM_TIMINGS = { ttlSeconds: 1, staleLimitSeconds: 3, timeoutMs: 1500 };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const secondsOf = (ms) => Math.floor(ms / 1000);
const claudeTime = (ms) => `${new Date(secondsOf(ms) * 1000).toISOString().slice(0, 19)}+00:00`;

/** A provider-shaped Claude usage body, with fake secrets echoed in it. */
function claudeAnswer({ five, weekly }, resets) {
	return {
		five_hour: { utilization: five, utilization_precise: five, resets_at: claudeTime(resets.five) },
		seven_day: { utilization: weekly, utilization_precise: weekly, resets_at: claudeTime(resets.weekly) },
		seven_day_opus: null,
		seven_day_sonnet: null,
		qaEcho: { ...FAKE },
	};
}

/** A provider-shaped Codex `account/rateLimits/read` result. */
function codexAnswer({ five, weekly }, resets) {
	return {
		ordinaryUsageAllowed: true,
		rateLimits: {
			limitId: "codex",
			limitName: null,
			normalModelSlug: null,
			primary: { usedPercent: five, windowDurationMins: 300, resetsAt: secondsOf(resets.five) },
			secondary: { usedPercent: weekly, windowDurationMins: 10080, resetsAt: secondsOf(resets.weekly) },
			credits: null,
			individualLimit: null,
			spendControlReached: false,
			planType: "plus",
			rateLimitReachedType: null,
		},
		rateLimitsByLimitId: null,
		rateLimitResetCredits: null,
		accountId: FAKE.accountId,
		rateLimitUpsell: null,
	};
}

const COPILOT_UNLIMITED = {
	isUnlimitedEntitlement: true,
	entitlementRequests: -1,
	usedRequests: 0,
	usageAllowedWithExhaustedQuota: true,
	remainingPercentage: 0,
	overage: 0,
	overageAllowedWithExhaustedQuota: false,
};

/**
 * A provider-shaped Copilot answer (`account.getQuota` plus the billing flag),
 * with fake secrets echoed in it. `entitlement`: "limited" at `used` percent,
 * "unlimited" (with a remaining percentage of 0, which must not be read as 100 %
 * used) or "unknown" (no premium_interactions at all).
 */
function copilotAnswer({ used = 10, entitlement = "limited", credits = false }, resetMs) {
	const snapshots = { chat: { ...COPILOT_UNLIMITED } };
	if (entitlement === "unlimited") snapshots.premium_interactions = { ...COPILOT_UNLIMITED };
	if (entitlement === "limited") {
		snapshots.premium_interactions = {
			isUnlimitedEntitlement: false,
			entitlementRequests: 300,
			usedRequests: Math.round(3 * used),
			usageAllowedWithExhaustedQuota: false,
			remainingPercentage: 100 - used,
			overage: 0,
			overageAllowedWithExhaustedQuota: false,
			resetDate: new Date(resetMs).toISOString(),
		};
	}
	return { quotaSnapshots: snapshots, tokenBasedBilling: credits, qaEcho: { ...FAKE } };
}

/** The reset times (epoch ms) of the last `writeSimulation`, per runner. */
let lastResets = {};

/**
 * Writes the simulation file atomically, all three runners always named. A
 * runner's state: its usage, `account` (another name is another account),
 * `httpStatus` (fail like that instead of answering), `delayMs`; for copilot also
 * `entitlement`, `credits` and `resetIn` (ms from now; 0 = the moment of writing,
 * so never after the read).
 */
function writeSimulation({ claude = { five: 10, weekly: 10 }, codex = { five: 10, weekly: 10 }, copilot = { used: 10 } } = {}, timings = {}) {
	const now = Date.now();
	lastResets = {
		claude: { five: now + 2 * HOUR, weekly: now + 3 * DAY },
		codex: { five: now + 2 * HOUR, weekly: now + 3 * DAY },
		copilot: now + (copilot.resetIn ?? 9 * DAY),
	};
	const entry = (runner, state, plan, answer) => ({
		accountId: rawAccount(runner, state.account ?? "A"),
		plan,
		credentials: { ...FAKE },
		...(state.delayMs ? { delayMs: state.delayMs } : {}),
		...(state.httpStatus ? { httpStatus: state.httpStatus } : { answer }),
	});
	const file = {
		...SIM_TIMINGS,
		...timings,
		claude: entry("claude", claude, "max", claudeAnswer(claude, lastResets.claude)),
		codex: entry("codex", codex, "plus", codexAnswer(codex, lastResets.codex)),
		copilot: entry("copilot", copilot, null, copilotAnswer(copilot, lastResets.copilot)),
	};
	const tmp = `${SIM_FILE}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, SIM_FILE);
}

/**
 * Writes the simulation and reads every runner once with refresh, so the hub's
 * cache holds the new values. Every runner must come back simulated: otherwise
 * the case stops before anything can read a real account. Returns the readings
 * by runner.
 */
async function simulate(ctx, runners, timings) {
	writeSimulation(runners, timings);
	const json = expectStatus(await api(ctx, "GET", "/api/quota?refresh=1"), 200, "GET /api/quota?refresh=1");
	const byRunner = {};
	for (const runner of HARNESSES) {
		const reading = json?.readings?.find((r) => r.runner === runner);
		check(reading?.source === "simulated", `the ${runner} reading is not simulated (source ${reading?.source}): stopping before anything reads a real account`);
		byRunner[runner] = reading;
	}
	return byRunner;
}

function removeSimulation() {
	try {
		fs.rmSync(SIM_FILE, { force: true });
		return !fs.existsSync(SIM_FILE);
	} catch {
		return false;
	}
}

// --------------------------------------------------------------------------------
// The settings (contract row K3).

const HARNESSES = ["claude", "codex", "copilot"];
const HARNESS_KEYS = ["effectiveEnabled", "effectiveThreshold", "enabled", "source", "threshold"];
const INHERIT_ALL = { claude: { enabled: null, threshold: null }, codex: { enabled: null, threshold: null }, copilot: { enabled: null, threshold: null } };
/** The K3 defaults the cleanup puts back: global on / 90, every harness inheriting. */
const DEFAULTS_PUT = { enabled: true, threshold: 90, harnesses: INHERIT_ALL };

/** The K3 object expected for these values: every harness's effective values and source. */
function k3({ enabled = true, threshold = 90, harnesses = {} } = {}) {
	const out = { enabled, threshold, thresholdPercent: threshold, harnesses: {} };
	for (const harness of HARNESSES) {
		const own = { ...INHERIT_ALL[harness], ...(harnesses[harness] ?? {}) };
		out.harnesses[harness] = {
			enabled: own.enabled,
			threshold: own.threshold,
			effectiveEnabled: enabled && own.enabled !== false,
			effectiveThreshold: own.threshold ?? threshold,
			source: own.enabled !== null || own.threshold !== null ? "override" : "inherit",
		};
	}
	return out;
}

async function getSettings(ctx) {
	return expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET /api/settings/quota");
}

async function putSettings(ctx, body, what = `PUT ${JSON.stringify(body)}`) {
	return expectStatus(await api(ctx, "PUT", "/api/settings/quota", body), 200, what);
}

/** The K3 names, exactly: top level and each harness. */
function checkK3Shape(settings, what) {
	check(isDeepStrictEqual(Object.keys(settings ?? {}).sort(), ["enabled", "harnesses", "threshold", "thresholdPercent"]), `${what}: fields ${JSON.stringify(Object.keys(settings ?? {}).sort())}`);
	check(isDeepStrictEqual(Object.keys(settings.harnesses ?? {}).sort(), HARNESSES), `${what}: harnesses ${JSON.stringify(Object.keys(settings.harnesses ?? {}))}`);
	for (const harness of HARNESSES) {
		check(isDeepStrictEqual(Object.keys(settings.harnesses[harness] ?? {}).sort(), HARNESS_KEYS), `${what}: ${harness} fields ${JSON.stringify(Object.keys(settings.harnesses[harness] ?? {}).sort())}`);
	}
}

function expectSettings(actual, expected, what) {
	checkK3Shape(actual, what);
	check(isDeepStrictEqual(actual, expected), `${what}: got ${excerpt(actual, 600)}, expected ${excerpt(expected, 600)}`);
}

// --------------------------------------------------------------------------------
// The old settings row (C7): written into the throwaway hub's own database.

const HUB_DB = path.join(QA_TARGET_HOME, "target.db");

/** Writes the `quota` settings row in the shape of before milestone 6. Only the guarded throwaway TARGET_HOME. */
function writeOldSettingsRow(value) {
	check(fs.existsSync(HUB_DB), `the throwaway hub's database ${HUB_DB} does not exist`);
	const db = new DatabaseSync(HUB_DB);
	try {
		db.exec("PRAGMA busy_timeout = 5000;");
		db.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES ('quota', ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		).run(JSON.stringify(value), iso());
		const row = db.prepare("SELECT value FROM settings WHERE key = 'quota'").get();
		return JSON.parse(String(row.value));
	} finally {
		db.close();
	}
}

// --------------------------------------------------------------------------------
// Workflows and steps. No agent can run in any of them (see the header).

const WORKDIR_PREFIX = "qa-up6-";
let workdirs = 0;
const workdirOf = new Map();

/** A new workflow whose working directory is a regular file by the time anything can launch. */
async function createWorkflow(ctx, label, runner) {
	const workdir = path.join(WORK_ROOT, `${WORKDIR_PREFIX}${RUN}-${++workdirs}`);
	const body = { name: `${PREFIX}${label}-${RUN}`, workdir, runner, permissionMode: "auto" };
	const json = expectStatus(await api(ctx, "POST", "/api/workflows", body), 200, `create ${body.name}`);
	const workflow = json?.workflow;
	check(workflow?.id, `create ${body.name}: no workflow in the answer`);
	ctx.workflows.push(workflow.id);
	// The hub made the directory when it created the hook; nothing has run in it.
	fs.rmSync(workdir, { recursive: true, force: true });
	fs.writeFileSync(workdir, "A file on purpose: no agent can start here (QA/usage-protection-m6/api-cases.mjs).\n");
	workdirOf.set(workflow.id, workdir);
	return workflow;
}

/** Called before anything that can launch: without this file a launch would start a real CLI. */
function assertNoAgentCanRun(workflowId) {
	const workdir = workdirOf.get(workflowId);
	check(workdir && fs.lstatSync(workdir, { throwIfNoEntry: false })?.isFile(), `the working directory of ${workflowId} is not a file: a launch could start a real agent`);
}

/** An agent step. By default it neither retries nor recovers, so one launch is one job. */
async function addStep(ctx, workflowId, options = {}) {
	const body = { description: "Reply exactly QA-OK", useSubagent: false, maxRetries: 0, recoverOnFailure: false, ...options };
	const json = expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/steps`, body), 200, "add a step");
	check(json?.step?.id, "add a step: no step in the answer");
	return json.step;
}

async function readWorkflow(ctx, workflowId) {
	const json = expectStatus(await api(ctx, "GET", `/api/workflows/${workflowId}`), 200, `GET /api/workflows/${workflowId}`);
	return { workflow: json.workflow, steps: (json.steps ?? []).filter((s) => s.kind !== "context") };
}

async function start(ctx, workflowId, stepIds) {
	assertNoAgentCanRun(workflowId);
	expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/start`, { stepIds }), 200, "start");
}

/** The `quotaWait` object's fields (docs/quota.md, "The wait on the API"), K3's harness and effectiveThreshold included. */
const G3_KEYS = ["id", "runner", "harness", "model", "accountKey", "stepId", "operation", "reason", "thresholdPercent", "effectiveThreshold", "blockingWindows", "since", "lastCheckAt", "nextCheckAt", "checks", "pausedByOperator"].sort();
const sameKeys = (obj, keys) => Boolean(obj) && typeof obj === "object" && isDeepStrictEqual(Object.keys(obj).sort(), keys);

/**
 * Waits for the workflow's quota wait on `stepId` and checks what every such
 * wait must say: on `runner` (its harness) with `threshold` as its effective
 * threshold, the step not started, nothing at the broker. Returns the detail.
 */
async function expectWait(ctx, workflowId, stepId, { runner, threshold }) {
	const detail = await waitFor(ctx, `workflow ${workflowId} in quota_wait`, async () => {
		const d = await readWorkflow(ctx, workflowId);
		return d.workflow.status === "quota_wait" ? d : null;
	}, { timeoutMs: 15_000 });
	const wait = detail.workflow.quotaWait;
	const step = detail.steps.find((s) => s.id === stepId);
	check(sameKeys(wait, G3_KEYS), `quotaWait fields ${JSON.stringify(Object.keys(wait ?? {}).sort())}`);
	check(wait.runner === runner && wait.harness === runner && wait.stepId === stepId, `the wait is on ${wait.runner} (harness ${wait.harness}) / step ${wait.stepId}, expected ${runner} / ${stepId}`);
	check(wait.effectiveThreshold === threshold && wait.thresholdPercent === threshold, `effectiveThreshold ${wait.effectiveThreshold}, thresholdPercent ${wait.thresholdPercent}, expected ${threshold}`);
	check(wait.pausedByOperator === false, `paused ${wait.pausedByOperator}`);
	check(step?.status === "pending" && step.startedAt === null && (step.retryCount ?? 0) === 0, `the deferred step is ${step?.status}, startedAt ${step?.startedAt}, retryCount ${step?.retryCount}`);
	check(launches(stepId) === 0, `${launches(stepId)} launch(es) reached the broker while the step waits`);
	(ctx.details.waits ??= []).push({ workflowId, stepId, harness: wait.harness, effectiveThreshold: wait.effectiveThreshold, reason: wait.reason });
	return { ...detail, wait, step };
}

/**
 * The step was launched exactly once on `runner` and no agent ran: one broker
 * job, and the step failed with the spawn error of a working directory that is a
 * file. Returns the detail.
 */
async function expectLaunched(ctx, workflowId, stepId, runner) {
	await waitFor(ctx, `step ${stepId} reaching the broker`, () => launches(stepId) > 0, { timeoutMs: 20_000 });
	const detail = await waitFor(ctx, `the broker's answer for step ${stepId}`, async () => {
		const d = await readWorkflow(ctx, workflowId);
		const s = d.steps.find((x) => x.id === stepId);
		return s && ["failed", "done"].includes(s.status) ? { ...d, step: s } : null;
	});
	const jobs = brokerJobs(stepId);
	check(jobs.length === 1 && jobs[0].consumer === `spawn:${runner}`, `broker jobs ${excerpt(jobs)}, expected one spawn:${runner}`);
	check(detail.step.status === "failed" && /ENOTDIR/.test(detail.step.error ?? ""), `the launched step is ${detail.step.status} (${excerpt(detail.step.error)}), expected the broker's spawn ENOTDIR: an agent may have run`);
	check(detail.workflow.quotaWait === null && detail.workflow.status !== "quota_wait", `after the launch: ${detail.workflow.status} ${excerpt(detail.workflow.quotaWait)}`);
	(ctx.details.launches ??= []).push({ stepId, runner, jobs, error: excerpt(detail.step.error, 120) });
	return detail;
}

/** A one-step workflow on `runner`, started. Returns { workflow, step }. */
async function startOn(ctx, label, runner) {
	const workflow = await createWorkflow(ctx, label, runner);
	const step = await addStep(ctx, workflow.id);
	await start(ctx, workflow.id, [step.id]);
	return { workflow, step };
}

/** A Claude workflow with one standalone step on `runner`, started. */
async function startStandalone(ctx, label, runner) {
	const workflow = await createWorkflow(ctx, label, "claude");
	const step = await addStep(ctx, workflow.id, { kind: "standalone", standaloneRunner: runner });
	await start(ctx, workflow.id, [step.id]);
	return { workflow, step };
}

async function deleteWorkflows(ctx, ids) {
	const failed = [];
	for (const id of ids) {
		const res = await api(ctx, "DELETE", `/api/workflows/${id}`);
		if (res.status !== 200 && res.status !== 404) failed.push(`${id}: HTTP ${res.status}`);
	}
	return failed;
}

/** The hub looks for due waits this often (docs/quota.md, "The tick"). */
const TICK_MS = 30_000;

/** Simulated usage of one runner at `used`% (Claude/Codex: the five-hour window; the weekly stays low). */
const at = (used) => ({ five: used, weekly: 10 });

// --------------------------------------------------------------------------------
// The cases. Each one: [id, title, budget in seconds, fn].

const CASES = [
	[
		"C1",
		"Global protection on and off (API): global off keeps every per-harness preference and creates no quota_wait for any harness at 99%; global on restores the exact preferences and the checks",
		150,
		async (ctx) => {
			const prefs = { claude: { enabled: null, threshold: 85 }, codex: { enabled: null, threshold: 95 }, copilot: { enabled: false, threshold: null } };
			const before = await putSettings(ctx, { enabled: true, threshold: 90, harnesses: prefs });
			expectSettings(before, k3({ harnesses: prefs }), "the preferences");
			const off = await putSettings(ctx, { enabled: false });
			expectSettings(off, k3({ enabled: false, harnesses: prefs }), "global off");
			for (const harness of HARNESSES) {
				check(off.harnesses[harness].effectiveEnabled === false, `${harness} is still checked with global off`);
			}
			await simulate(ctx, { claude: at(99), codex: at(99), copilot: { used: 99 } });
			for (const runner of HARNESSES) {
				const { workflow, step } = await startOn(ctx, `c1-off-${runner}`, runner);
				await expectLaunched(ctx, workflow.id, step.id, runner);
			}
			const on = await putSettings(ctx, { enabled: true });
			expectSettings(on, before, "global back on: the exact preferences of before");
			expectSettings(await getSettings(ctx), before, "GET after global on");
			// The checks are back: Claude at 99 waits on its own 85.
			const { workflow, step } = await startOn(ctx, "c1-on-claude", "claude");
			await expectWait(ctx, workflow.id, step.id, { runner: "claude", threshold: 85 });
			ctx.details.settings = { before, off, on };
		},
	],
	[
		"C2",
		"Per-harness override (API): Claude at 85 blocks an 86% reading and allows 85%; Codex inherits 90 and allows 90%; GitHub Copilot disabled on its own allows 99%",
		150,
		async (ctx) => {
			const prefs = { claude: { enabled: null, threshold: 85 }, copilot: { enabled: false, threshold: null } };
			const saved = await putSettings(ctx, { enabled: true, threshold: 90, harnesses: { ...INHERIT_ALL, ...prefs } });
			expectSettings(saved, k3({ harnesses: prefs }), "the overrides");
			check(saved.harnesses.claude.source === "override" && saved.harnesses.claude.effectiveThreshold === 85, `claude ${excerpt(saved.harnesses.claude)}`);
			check(saved.harnesses.codex.source === "inherit" && saved.harnesses.codex.effectiveThreshold === 90, `codex ${excerpt(saved.harnesses.codex)}`);
			check(saved.harnesses.copilot.effectiveEnabled === false, `copilot ${excerpt(saved.harnesses.copilot)}`);

			await simulate(ctx, { claude: at(86), codex: at(90), copilot: { used: 99 } });
			const claude = await startOn(ctx, "c2-claude-86", "claude");
			const { wait } = await expectWait(ctx, claude.workflow.id, claude.step.id, { runner: "claude", threshold: 85 });
			check(wait.reason === "claude five_hour 86% > 85%", `reason ${excerpt(wait.reason)}`);
			const codex = await startOn(ctx, "c2-codex-90", "codex");
			await expectLaunched(ctx, codex.workflow.id, codex.step.id, "codex");
			const copilot = await startOn(ctx, "c2-copilot-99", "copilot");
			await expectLaunched(ctx, copilot.workflow.id, copilot.step.id, "copilot");

			await simulate(ctx, { claude: at(85), codex: at(10), copilot: { used: 10 } });
			const claude85 = await startOn(ctx, "c2-claude-85", "claude");
			await expectLaunched(ctx, claude85.workflow.id, claude85.step.id, "claude");
		},
	],
	[
		"C3",
		"Threshold boundaries and validation (API): 1 and 100 accepted (global and per harness); 0, 101, 90.5 and an unknown harness refused with 400 invalid_quota_settings and a message, nothing stored",
		45,
		async (ctx) => {
			for (const value of [1, 100]) {
				expectSettings(await putSettings(ctx, { threshold: value }), k3({ threshold: value }), `global threshold ${value}`);
				const harness = await putSettings(ctx, { harnesses: { copilot: { threshold: value } } });
				check(harness.harnesses.copilot.threshold === value && harness.harnesses.copilot.effectiveThreshold === value, `copilot threshold ${value}: ${excerpt(harness.harnesses.copilot)}`);
				await putSettings(ctx, DEFAULTS_PUT, "back to the defaults");
			}
			const stored = await putSettings(ctx, { enabled: true, threshold: 90, harnesses: { ...INHERIT_ALL, codex: { enabled: null, threshold: 70 } } });
			const refused = [
				[{ threshold: 0 }, /threshold must be an integer from 1 to 100/],
				[{ threshold: 101 }, /threshold must be an integer from 1 to 100/],
				[{ threshold: 90.5 }, /threshold must be an integer from 1 to 100/],
				[{ thresholdPercent: 90.5 }, /thresholdPercent must be an integer from 1 to 100/],
				[{ harnesses: { claude: { threshold: 0 } } }, /harnesses\.claude\.threshold must be an integer from 1 to 100/],
				[{ harnesses: { claude: { threshold: 101 } } }, /harnesses\.claude\.threshold must be an integer from 1 to 100/],
				[{ harnesses: { codex: { threshold: 90.5 } } }, /harnesses\.codex\.threshold must be an integer from 1 to 100/],
				[{ harnesses: { cursor: { threshold: 80 } } }, /unknown harness "cursor"/],
				[{ enabled: false, harnesses: { claude: { threshold: 85 }, gemini: { enabled: false } } }, /unknown harness "gemini"/],
				[{ harnesses: { copilot: { enabled: "off" } } }, /harnesses\.copilot\.enabled must be true, false or null/],
			];
			const answers = [];
			for (const [body, message] of refused) {
				const res = await api(ctx, "PUT", "/api/settings/quota", body);
				check(res.status === 400 && res.json?.error === "invalid_quota_settings", `${JSON.stringify(body)}: HTTP ${res.status} ${excerpt(res.json ?? res.text)}`);
				check(typeof res.json?.message === "string" && message.test(res.json.message), `${JSON.stringify(body)}: message ${excerpt(res.json?.message)}`);
				expectSettings(await getSettings(ctx), stored, `nothing stored after ${JSON.stringify(body)}`);
				answers.push({ body, status: res.status, message: res.json.message });
			}
			ctx.details.refused = answers;
		},
	],
	[
		"C4",
		"Isolation (API): changing one harness never changes the effective values of the others; the readings of the three harnesses stay separate; a Claude wait is untouched by a Copilot change",
		90,
		async (ctx) => {
			await putSettings(ctx, DEFAULTS_PUT, "the defaults");
			const changes = { claude: { threshold: 70 }, codex: { enabled: false }, copilot: { threshold: 99 } };
			for (const harness of HARNESSES) {
				const before = await getSettings(ctx);
				const after = await putSettings(ctx, { harnesses: { [harness]: changes[harness] } });
				for (const other of HARNESSES.filter((h) => h !== harness)) {
					check(isDeepStrictEqual(after.harnesses[other], before.harnesses[other]), `changing ${harness} changed ${other}: ${excerpt(before.harnesses[other])} → ${excerpt(after.harnesses[other])}`);
				}
				check(!isDeepStrictEqual(after.harnesses[harness], before.harnesses[harness]), `${harness} did not change`);
			}
			await putSettings(ctx, DEFAULTS_PUT, "the defaults again");

			const readings = await simulate(ctx, { claude: at(11), codex: at(22), copilot: { used: 33 } });
			const keys = HARNESSES.map((h) => readings[h].accountKey);
			check(keys.every((k) => /^[0-9a-f]{32}$/.test(k ?? "")) && new Set(keys).size === 3, `account keys ${excerpt(keys)}: not three separate accounts`);
			const used = HARNESSES.map((h) => readings[h].windows[0]?.usedPercent);
			check(isDeepStrictEqual(used, [11, 22, 33]), `each harness's own reading: ${excerpt(used)}`);
			await putSettings(ctx, { harnesses: { copilot: { threshold: 50 } } });
			const again = expectStatus(await api(ctx, "GET", "/api/quota"), 200, "GET /api/quota after a Copilot change");
			const usedAgain = HARNESSES.map((h) => again.readings.find((r) => r.runner === h)?.windows[0]?.usedPercent);
			check(isDeepStrictEqual(usedAgain, [11, 22, 33]), `readings after a settings change: ${excerpt(usedAgain)}`);
			await putSettings(ctx, DEFAULTS_PUT, "the defaults again");

			// A pending Claude wait is not re-evaluated by a Copilot change.
			await simulate(ctx, { claude: at(95), codex: at(10), copilot: { used: 95 } });
			const claude = await startOn(ctx, "c4-claude-wait", "claude");
			const { wait } = await expectWait(ctx, claude.workflow.id, claude.step.id, { runner: "claude", threshold: 90 });
			await putSettings(ctx, { harnesses: { copilot: { threshold: 96 } } });
			await sleep(3000);
			const kept = (await readWorkflow(ctx, claude.workflow.id)).workflow.quotaWait;
			check(kept && kept.id === wait.id && kept.checks === wait.checks && kept.lastCheckAt === wait.lastCheckAt && kept.nextCheckAt === wait.nextCheckAt, `the Claude wait changed after a Copilot change: ${excerpt(wait)} → ${excerpt(kept)}`);
			check(launches(claude.step.id) === 0, "the Claude step was launched");
		},
	],
	[
		"C5",
		"Standalone override (API): a standalone Copilot step in a Claude workflow is checked against Copilot's effective threshold, not Claude's",
		90,
		async (ctx) => {
			// Claude 85, Copilot inherits 90, both at 88: Claude's threshold would block, Copilot's lets it run.
			await putSettings(ctx, { enabled: true, threshold: 90, harnesses: { ...INHERIT_ALL, claude: { enabled: null, threshold: 85 } } });
			await simulate(ctx, { claude: at(88), codex: at(10), copilot: { used: 88 } });
			const runs = await startStandalone(ctx, "c5-copilot-runs", "copilot");
			await expectLaunched(ctx, runs.workflow.id, runs.step.id, "copilot");

			// Copilot 80, Claude inherits 90; Claude at 10, Copilot at 85: the standalone step waits on Copilot's 80.
			await putSettings(ctx, { enabled: true, threshold: 90, harnesses: { ...INHERIT_ALL, copilot: { enabled: null, threshold: 80 } } });
			await simulate(ctx, { claude: at(10), codex: at(10), copilot: { used: 85 } });
			const waits = await startStandalone(ctx, "c5-copilot-waits", "copilot");
			const { wait } = await expectWait(ctx, waits.workflow.id, waits.step.id, { runner: "copilot", threshold: 80 });
			check(wait.reason === "copilot premium_requests 85% > 80%", `reason ${excerpt(wait.reason)}`);
		},
	],
	[
		"C6",
		"Recheck (API): a pending Copilot wait resumes exactly once after its threshold is raised above the reading; a manual pause stays paused; no duplicate launch after a tick",
		150,
		async (ctx) => {
			await putSettings(ctx, DEFAULTS_PUT, "the defaults");
			await simulate(ctx, { claude: at(10), codex: at(10), copilot: { used: 95 } });
			const a = await startOn(ctx, "c6-resumes", "copilot");
			await expectWait(ctx, a.workflow.id, a.step.id, { runner: "copilot", threshold: 90 });
			const b = await startOn(ctx, "c6-paused", "copilot");
			await expectWait(ctx, b.workflow.id, b.step.id, { runner: "copilot", threshold: 90 });
			const paused = expectStatus(await api(ctx, "POST", `/api/workflows/${b.workflow.id}/pause`, {}), 200, "pause the second workflow");
			check(paused?.workflow?.status === "paused" && paused.workflow.quotaWait?.pausedByOperator === true, `after Pause: ${excerpt(paused?.workflow)}`);

			const raised = await putSettings(ctx, { harnesses: { copilot: { threshold: 96 } } });
			check(raised.harnesses.copilot.effectiveThreshold === 96, `copilot ${excerpt(raised.harnesses.copilot)}`);
			await expectLaunched(ctx, a.workflow.id, a.step.id, "copilot");
			const pausedAfter = await waitFor(ctx, "the paused wait recorded as checked with 96", async () => {
				const d = await readWorkflow(ctx, b.workflow.id);
				return d.workflow.quotaWait?.effectiveThreshold === 96 ? d : null;
			});
			check(pausedAfter.workflow.status === "paused" && pausedAfter.workflow.quotaWait.pausedByOperator === true, `the paused workflow after the change: ${excerpt(pausedAfter.workflow)}`);
			check(launches(b.step.id) === 0, "the paused step was launched by the settings change");

			// A tick later: still one launch, still paused.
			await sleep(TICK_MS + 5000);
			check(launches(a.step.id) === 1, `the resumed step has ${launches(a.step.id)} launches after a tick`);
			const later = await readWorkflow(ctx, b.workflow.id);
			check(later.workflow.status === "paused" && launches(b.step.id) === 0, `after a tick the paused workflow is ${later.workflow.status}, ${launches(b.step.id)} launches`);

			// The operator's Resume launches it, once.
			assertNoAgentCanRun(b.workflow.id);
			expectStatus(await api(ctx, "POST", `/api/workflows/${b.workflow.id}/resume`, { stepIds: [b.step.id] }), 200, "Resume the paused workflow");
			await expectLaunched(ctx, b.workflow.id, b.step.id, "copilot");
		},
	],
	[
		"C7",
		"Upgrade (API): a settings row in the old shape loads as every harness inheriting with the same effective threshold; clients sending the old PUT shapes still work",
		90,
		async (ctx) => {
			// No QA workflow exists between cases: the row is written while nothing waits.
			const written = writeOldSettingsRow({ enabled: true, thresholdPercent: 85 });
			check(isDeepStrictEqual(written, { enabled: true, thresholdPercent: 85 }), `the old row ${excerpt(written)}`);
			expectSettings(await getSettings(ctx), k3({ threshold: 85 }), "the old row read through K3");
			// The same effective threshold as before the upgrade: 86 waits on 85, for any harness.
			await simulate(ctx, { claude: at(10), codex: at(10), copilot: { used: 86 } });
			const pending = await startOn(ctx, "c7-old-85", "copilot");
			await expectWait(ctx, pending.workflow.id, pending.step.id, { runner: "copilot", threshold: 85 });

			// An old client's PUT (pre-K3 names): accepted, the answer still carries enabled and thresholdPercent.
			const old = await putSettings(ctx, { enabled: true, thresholdPercent: 90 }, "the pre-K3 PUT { enabled, thresholdPercent }");
			check(old.enabled === true && old.thresholdPercent === 90, `the old client reads ${excerpt(old)}`);
			expectSettings(old, k3({ threshold: 90 }), "after the pre-K3 PUT");
			// It moved every inheriting harness to 90: the pending wait (86) is re-evaluated and resumes, once.
			await expectLaunched(ctx, pending.workflow.id, pending.step.id, "copilot");
			// A client sending only { enabled, threshold }.
			expectSettings(await putSettings(ctx, { enabled: false, threshold: 80 }, "PUT { enabled, threshold }"), k3({ enabled: false, threshold: 80 }), "after { enabled, threshold }");
			await putSettings(ctx, DEFAULTS_PUT, "back to the defaults");
		},
	],
	[
		"C8",
		"Global disable and restore (API): with global off a pending wait does not resume by itself, even due and under the threshold, and no new wait is created; restoring global protection re-evaluates it once",
		240,
		async (ctx) => {
			await putSettings(ctx, DEFAULTS_PUT, "the defaults");
			// A Copilot reset a few seconds away: the wait is due about a minute after it starts.
			await simulate(ctx, { claude: at(10), codex: at(10), copilot: { used: 95, resetIn: 10_000 } });
			const a = await startOn(ctx, "c8-pending", "copilot");
			const { wait } = await expectWait(ctx, a.workflow.id, a.step.id, { runner: "copilot", threshold: 90 });
			const dueAt = Date.parse(wait.nextCheckAt);
			check(dueAt - Date.now() < 120_000, `the wait is due only at ${wait.nextCheckAt}: too late for this case`);

			await putSettings(ctx, { enabled: false });
			// No new wait while off, even at 99.
			await simulate(ctx, { claude: at(10), codex: at(10), copilot: { used: 99 } });
			const b = await startOn(ctx, "c8-off-launch", "copilot");
			await expectLaunched(ctx, b.workflow.id, b.step.id, "copilot");
			// Quota available again, the wait due, two ticks past it: it does not resume by itself.
			await simulate(ctx, { claude: at(10), codex: at(10), copilot: { used: 10 } });
			await sleep(Math.max(0, dueAt - Date.now()) + 2 * TICK_MS + 5000);
			const frozen = await readWorkflow(ctx, a.workflow.id);
			check(frozen.workflow.status === "quota_wait" && frozen.workflow.quotaWait?.id === wait.id, `with global off the wait became ${frozen.workflow.status} ${excerpt(frozen.workflow.quotaWait)}`);
			check(launches(a.step.id) === 0, `the pending step was launched ${launches(a.step.id)} times with global off`);

			// Global back on: re-evaluated once, resumed once.
			await putSettings(ctx, { enabled: true });
			await expectLaunched(ctx, a.workflow.id, a.step.id, "copilot");
			await sleep(TICK_MS + 5000);
			check(launches(a.step.id) === 1, `after a tick the resumed step has ${launches(a.step.id)} launches`);
			ctx.details.frozenFor = `${Math.round((Date.now() - dueAt) / 1000)} s past its next check`;
		},
	],
];

// --------------------------------------------------------------------------------
// Runner.

const RUN_BUDGET_MS = 15 * 60_000;
const CLEANUP_TITLE = "Cleanup before and after: no QA- workflow or Target left, the simulation file and the work files deleted, quota settings back to the K3 defaults (global on / 90, every harness inheriting)";
const results = {};
const runStarted = Date.now();

async function runCase(id, title, budgetSeconds, fn) {
	const t0 = Date.now();
	const ctx = newContext(id, Math.min(t0 + budgetSeconds * 1000, runStarted + RUN_BUDGET_MS));
	process.stderr.write(`… ${id} ${title}\n`);
	let reason = null;
	try {
		check(Date.now() < runStarted + RUN_BUDGET_MS, `the run's ${RUN_BUDGET_MS / 60_000}-minute budget is exhausted`);
		await fn(ctx);
		check(ctx.leaks.length === 0, `fake credentials in a response: ${ctx.leaks.join("; ")}`);
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	const undeleted = await deleteWorkflows(ctx, ctx.workflows);
	// Every case starts from the defaults: what a failed case left is put back.
	const restored = await restoreQuotaSettings(ctx);
	results[id] = {
		id,
		title,
		result: reason === null ? "pass" : "fail",
		reason: reason === null ? null : redact(reason),
		durationMs: Date.now() - t0,
		budgetSeconds,
		requests: ctx.requests,
		details: JSON.parse(redact(JSON.stringify(ctx.details))),
		quotaSettingsRestored: restored,
		...(undeleted.length > 0 ? { undeleted } : {}),
	};
	process.stderr.write(redact(`${reason === null ? "✔" : "✖"} ${id} (${Math.round((Date.now() - t0) / 1000)}s)${reason === null ? "" : `: ${reason}`}\n`));
}

function writeResults(extra = {}) {
	const ordered = CASES.map(([id, title]) => results[id] ?? { id, title, result: "fail", reason: "did not run", requests: [], details: {} });
	const checks = [...ordered, extra.cleanupCheck ?? { id: "cleanup", title: CLEANUP_TITLE, result: "fail", reason: "the cleanup did not finish" }];
	const report = {
		generatedAt: iso(),
		hub: BASE_URL,
		qaHome: QA_HOME,
		launchMeasure: "rows of the throwaway broker's events table whose body jobId is the step id (one per accepted agent launch)",
		noAgentRuns: "every workflow's working directory is a regular file: a launched step fails with the broker's spawn ENOTDIR and no CLI starts",
		simulationFile: SIM_FILE,
		settingsRestoredTo: DEFAULTS_PUT,
		run: RUN,
		planned: checks.length,
		passed: checks.filter((r) => r.result === "pass").length,
		failed: checks.filter((r) => r.result !== "pass").length,
		cases: ordered,
		...extra,
	};
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(report, null, 2))}\n`);
	return ordered;
}

/** Every QA- workflow and Target on the throwaway hub (archived ones too), and how many are left. */
async function deleteQaRecords(ctx) {
	const out = { workflows: 0, targets: 0, failed: [], left: 0 };
	const list = async (kind) => {
		const res = await api(ctx, "GET", `/api/${kind}?archived=include`);
		if (res.status !== 200) out.failed.push(`list ${kind}: HTTP ${res.status}`);
		return (res.json?.[kind] ?? []).filter((x) => typeof x?.name === "string" && x.name.startsWith(CLEANUP_PREFIX));
	};
	for (const kind of ["workflows", "targets"]) {
		for (const record of await list(kind)) {
			const res = await api(ctx, "DELETE", `/api/${kind}/${record.id}`);
			if (res.status === 200) out[kind]++;
			else out.failed.push(`${kind} ${record.id}: HTTP ${res.status}`);
		}
	}
	for (const kind of ["workflows", "targets"]) out.left += (await list(kind)).length;
	return out;
}

/** The files this script puts in place of working directories, an interrupted run's too. */
function removeWorkdirs() {
	try {
		for (const name of fs.readdirSync(WORK_ROOT)) {
			if (name.startsWith(WORKDIR_PREFIX)) fs.rmSync(path.join(WORK_ROOT, name), { recursive: true, force: true });
		}
		return true;
	} catch (err) {
		return err?.code === "ENOENT";
	}
}

/** Puts the K3 defaults back and checks them through GET. */
async function restoreQuotaSettings(ctx) {
	const res = await api(ctx, "PUT", "/api/settings/quota", DEFAULTS_PUT);
	if (res.status !== 200) return false;
	const read = await api(ctx, "GET", "/api/settings/quota");
	return read.status === 200 && isDeepStrictEqual(read.json, k3());
}

/**
 * The same before and after. Records first: a wait that outlived the simulation
 * file would be rechecked on a real account.
 */
async function cleanup(ctx) {
	const records = await deleteQaRecords(ctx);
	const out = { records, quotaSettingsRestored: await restoreQuotaSettings(ctx), simulationFileRemoved: false, workdirsRemoved: false, brokerCopyRemoved: removeBrokerCopy() };
	if (records.left === 0 && records.failed.length === 0) {
		out.simulationFileRemoved = removeSimulation();
		out.workdirsRemoved = removeWorkdirs();
	}
	out.clean = records.left === 0 && records.failed.length === 0 && out.quotaSettingsRestored && out.simulationFileRemoved && out.workdirsRemoved && out.brokerCopyRemoved;
	return out;
}

/**
 * The hub must be able to create the workflows the cases need: claude, codex and
 * copilot. Its runner cache fills a few seconds after boot, so this polls GET
 * /api/runners (every 750 ms) for at most 30 s.
 */
async function checkRunners(ctx) {
	const until = Math.min(ctx.deadline, Date.now() + 30_000);
	for (;;) {
		const res = await api(ctx, "GET", "/api/runners");
		const json = res.status === 200 ? res.json : null;
		const ids = (Array.isArray(json?.runners) ? json.runners : []).filter((r) => r.available !== false && r.installed !== false).map((r) => r.id);
		const missing = HARNESSES.find((runner) => !ids.includes(runner));
		if (missing === undefined) return;
		if (Date.now() >= until) {
			check(false, `the throwaway hub does not offer the ${missing} runner (GET /api/runners: ${excerpt(json ?? res.text)})`);
		}
		await sleep(750);
	}
}

async function main() {
	const setupCtx = newContext("setup", Date.now() + 60_000);
	const cleanupCtx = newContext("cleanup", Date.now() + RUN_BUDGET_MS + 60_000);
	let before = null;
	let after = null;
	let setupError = null;
	try {
		try {
			const health = await api(setupCtx, "GET", "/health", undefined, { auth: "none" });
			check(health.status === 200, `the QA hub at ${BASE_URL} does not answer /health (${health.status})`);
			before = await cleanup(setupCtx);
			check(before.clean, `could not clean the throwaway hub before the cases: ${excerpt(before)}`);
			fs.mkdirSync(WORK_ROOT, { recursive: true });
			await checkRunners(setupCtx);
		} catch (err) {
			setupError = redact(err instanceof CaseFailure ? err.message : String(err?.stack ?? err));
			process.stderr.write(`setup failed: ${setupError}\n`);
		}
		for (const [id, title, budget, fn] of CASES) {
			await runCase(id, title, budget, setupError ? async () => check(false, `setup failed: ${setupError}`) : fn);
		}
	} finally {
		try {
			after = await cleanup(cleanupCtx);
		} catch (err) {
			after = { clean: false, error: redact(String(err)) };
		}
	}
	if (!after.clean) process.stderr.write(`cleanup is incomplete: ${excerpt(after, 600)}\n`);
	// The cleanup is a check of its own: a run that leaves a QA- record, the
	// simulation file or other quota settings behind does not pass.
	const cleanupCheck = {
		id: "cleanup",
		title: CLEANUP_TITLE,
		result: before?.clean && after.clean ? "pass" : "fail",
		reason: before?.clean && after.clean ? null : redact(`before ${excerpt(before, 300)}; after ${excerpt(after, 300)}`),
	};
	const ordered = writeResults({
		durationMs: Date.now() - runStarted,
		setupError,
		cleanupBefore: before,
		cleanupAfter: after,
		cleanupCheck,
		setupRequests: setupCtx.requests,
		cleanupRequests: cleanupCtx.requests,
	});
	const checks = [...ordered, cleanupCheck];
	for (const r of checks) process.stdout.write(redact(r.result === "pass" ? `PASS ${r.id} ${r.title}\n` : `FAIL ${r.id} ${r.title}: ${r.reason}\n`));
	const passed = checks.filter((r) => r.result === "pass").length;
	const failed = checks.length - passed;
	process.stdout.write(`QA SUMMARY planned=${checks.length} passed=${passed} failed=${failed}\n`);
	process.stdout.write(`details: ${RESULTS_FILE}\n`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
	const message = redact(`fatal: ${String(err?.stack ?? err)}`);
	try {
		writeResults({ fatal: message });
	} catch {}
	process.stderr.write(`${message}\n`);
	process.stdout.write(`QA SUMMARY planned=${CASES.length + 1} passed=0 failed=${CASES.length + 1}\n`);
	process.exit(1);
});

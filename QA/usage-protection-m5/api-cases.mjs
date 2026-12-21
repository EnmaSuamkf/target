#!/usr/bin/env node
/**
 * Usage protection M5 — the API side of QA cases C1–C8 (workflow "Usage
 * protection M5 1/2 · target"): the GitHub Copilot quota reading, the launch
 * gate, `invalid_reset`, account isolation, the standalone override, the
 * recheck/tick race, and Claude and Codex unchanged. The browser cases C9 and
 * C10 (Settings → Quota and the Quota wait panel at 390 px and 1440 px) are done
 * by the QA agent with free-browser; this script does not open a browser.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline,
 * with these variables exported:
 *   QA_BASE_URL    the throwaway hub, e.g. http://127.0.0.1:8993
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken), $QA_HOME/target/config.json
 *   QA_HOME        /tmp/target-qa-<port> (the hub's TARGET_HOME is $QA_HOME/target,
 *                  the broker's AWB_HOME is $QA_HOME/awb)
 * By hand, after the stack is up:
 *   QA_BASE_URL=http://127.0.0.1:8993 QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json \
 *   QA_HOME=/tmp/target-qa-8993 node QA/usage-protection-m5/api-cases.mjs
 *
 * Safety (the M2/M3 guards): refuses to run (exit 2, before any request) when
 * one of the variables is missing, when the hub is the live one (port 8893) or
 * the live broker's (8890), when the config is under the real ~/.target, when
 * QA_HOME is inside the real HOME (symbolic links are followed for both), or
 * when QA_HUB_CONFIG is not $QA_HOME/target/config.json (the simulation file
 * must land in the TARGET_HOME of the hub under test). The admin token is read
 * from that config and never reaches stdout or the results file.
 *
 * Simulated limits, and only those: every case writes
 * `$QA_HOME/target/quota-simulation.json` (docs/quota.md) with ALL THREE runners
 * simulated, because `GET /api/quota` reads every runner: no real account is
 * ever read. The file is deleted before the cases and again at the end.
 *
 * NO AGENT EVER RUNS. A launch the gate lets through reaches the throwaway
 * broker, which would start the real `copilot` (or `claude`) on the operator's
 * account. So the working directory of every workflow here is a regular FILE,
 * put in place right after the workflow is created: the broker accepts and
 * records the job, cannot start anything in it (`spawn ENOTDIR`), and reports
 * the step failed. (A file, not a missing directory: with a file Node's spawn
 * throws ENOTDIR at once, before `flock` or the CLI runs, and awb's dispatch
 * answers it as the run's error; a missing directory takes another, untested
 * path.) The hub writes nothing into a workdir itself: its status file and step
 * results live under TARGET_HOME. A launch is therefore proved by the broker's job row
 * plus that exact error, which also proves that no CLI was started; any other
 * outcome fails the case.
 *
 * How a launch is counted: the rows of the throwaway broker's
 * `$QA_HOME/awb/events.db` whose body carries `jobId` = the step's id (one per
 * accepted launch). The live file is never opened: a copy is read (see
 * `brokerJobs`), so the broker's own writes are never blocked by this script.
 * `consumer` (`spawn:copilot`) says which runner.
 *
 * Records: everything it creates is named `QA-UP5-…`. The cleanup before the
 * cases and at the end deletes EVERY workflow and Target named `QA-…` on the
 * throwaway hub (archived ones too), so run it before or after the browser
 * cases, never in the middle of one. It deletes them BEFORE the simulation file,
 * so no wait is left to be rechecked without a simulation: when a record cannot
 * be deleted the file stays (no real account is read) and the cleanup check
 * fails. The quota settings are put back to enabled true / threshold 90 before
 * and after. Reporting and every other setting are left alone.
 *
 * Time: about 6 minutes, most of it waiting for the hub's 30 s tick (C4, C7).
 * Every wait is bounded; a run that reaches 15 minutes fails the cases left.
 *
 * Output: `PASS <id> <title>` or `FAIL <id> <title>: <reason>` per case (C1–C8)
 * and for the cleanup (before and after, one check: planned = 9), then
 * `QA SUMMARY planned=<n> passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (method, path, status, short excerpts without secrets) go to
 * QA/usage-protection-m5/api-results.json next to this file.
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
const PREFIX = "QA-UP5-";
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

/** Writes the simulation and reads every runner once with refresh, so the hub's cache holds the new values. Returns the copilot reading. */
async function simulate(ctx, runners, timings) {
	writeSimulation(runners, timings);
	const json = expectStatus(await api(ctx, "GET", "/api/quota?refresh=1"), 200, "GET /api/quota?refresh=1");
	const reading = json?.readings?.find((r) => r.runner === "copilot");
	check(reading?.source === "simulated", `the copilot reading is not simulated (source ${reading?.source}): stopping before anything reads a real account`);
	return reading;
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
// Workflows and steps. No agent can run in any of them (see the header).

const WORKDIR_PREFIX = "qa-up5-";
let workdirs = 0;
const workdirOf = new Map();

/** A new workflow whose working directory is a regular file by the time anything can launch. */
async function createWorkflow(ctx, label, runner = "copilot") {
	const workdir = path.join(WORK_ROOT, `${WORKDIR_PREFIX}${RUN}-${++workdirs}`);
	const body = { name: `${PREFIX}${label}-${RUN}`, workdir, runner, permissionMode: "auto" };
	const json = expectStatus(await api(ctx, "POST", "/api/workflows", body), 200, `create ${body.name}`);
	const workflow = json?.workflow;
	check(workflow?.id, `create ${body.name}: no workflow in the answer`);
	ctx.workflows.push(workflow.id);
	// The hub made the directory when it created the hook; nothing has run in it.
	fs.rmSync(workdir, { recursive: true, force: true });
	fs.writeFileSync(workdir, "A file on purpose: no agent can start here (QA/usage-protection-m5/api-cases.mjs).\n");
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

async function recheck(ctx, workflowId) {
	assertNoAgentCanRun(workflowId);
	return api(ctx, "POST", `/api/workflows/${workflowId}/quota-wait/recheck`, {});
}

/** The `quotaWait` object's fields (docs/quota.md, "The wait on the API"). */
const G3_KEYS = ["id", "runner", "model", "accountKey", "stepId", "operation", "reason", "thresholdPercent", "blockingWindows", "since", "lastCheckAt", "nextCheckAt", "checks", "pausedByOperator"].sort();
/** A Claude or Codex reading's fields; a Copilot one adds `entitlement`. */
const READING_KEYS = ["runner", "accountKey", "plan", "status", "reason", "source", "fetchedAt", "ageSeconds", "windows"].sort();
const EXEC_OPERATION = { kind: "exec", phase: "exec", manual: false, branch: null };

const sameKeys = (obj, keys) => Boolean(obj) && typeof obj === "object" && isDeepStrictEqual(Object.keys(obj).sort(), keys);

/** Waits for the workflow's quota wait on `stepId` and checks what every such wait must say. Returns the detail. */
async function expectWait(ctx, workflowId, stepId) {
	const detail = await waitFor(ctx, `workflow ${workflowId} in quota_wait`, async () => {
		const d = await readWorkflow(ctx, workflowId);
		return d.workflow.status === "quota_wait" ? d : null;
	}, { timeoutMs: 10_000 });
	const wait = detail.workflow.quotaWait;
	const step = detail.steps.find((s) => s.id === stepId);
	check(sameKeys(wait, G3_KEYS), `quotaWait fields ${JSON.stringify(Object.keys(wait ?? {}).sort())}`);
	check(wait.runner === "copilot" && wait.stepId === stepId, `the wait is on ${wait.runner} / step ${wait.stepId}, expected copilot / ${stepId}`);
	check(wait.thresholdPercent === 90 && wait.pausedByOperator === false, `threshold ${wait.thresholdPercent}, paused ${wait.pausedByOperator}`);
	check(/^[0-9a-f]{32}$/.test(wait.accountKey ?? ""), `accountKey ${excerpt(wait.accountKey)}`);
	check(Date.parse(wait.nextCheckAt) > Date.now(), `nextCheckAt ${wait.nextCheckAt} is not in the future`);
	check(step?.status === "pending" && step.startedAt === null, `the deferred step is ${step?.status}, startedAt ${step?.startedAt}`);
	check(launches(stepId) === 0, `${launches(stepId)} launch(es) reached the broker while the step waits`);
	return { ...detail, wait, step };
}

/**
 * The step was launched exactly once on `runner` and no agent ran: one broker
 * job, and the step failed with the spawn error of a working directory that is a
 * file. Returns the detail.
 */
async function expectLaunched(ctx, workflowId, stepId, runner = "copilot") {
	await waitFor(ctx, `step ${stepId} reaching the broker`, () => launches(stepId) > 0, { timeoutMs: 15_000 });
	const detail = await waitFor(ctx, `the broker's answer for step ${stepId}`, async () => {
		const d = await readWorkflow(ctx, workflowId);
		const s = d.steps.find((x) => x.id === stepId);
		return s && ["failed", "done"].includes(s.status) ? { ...d, step: s } : null;
	});
	const jobs = brokerJobs(stepId);
	check(jobs.length === 1 && jobs[0].consumer === `spawn:${runner}`, `broker jobs ${excerpt(jobs)}, expected one spawn:${runner}`);
	check(detail.step.status === "failed" && /ENOTDIR/.test(detail.step.error ?? ""), `the launched step is ${detail.step.status} (${excerpt(detail.step.error)}), expected the broker's spawn ENOTDIR: an agent may have run`);
	check(detail.workflow.quotaWait === null && detail.workflow.status !== "quota_wait", `after the launch: ${detail.workflow.status} ${excerpt(detail.workflow.quotaWait)}`);
	(ctx.details.launches ??= []).push({ stepId, jobs, error: excerpt(detail.step.error, 120) });
	return detail;
}

/** Creates a one-step copilot workflow, starts it, and expects its launch. */
async function expectStarts(ctx, label) {
	const workflow = await createWorkflow(ctx, label);
	const step = await addStep(ctx, workflow.id);
	await start(ctx, workflow.id, [step.id]);
	return expectLaunched(ctx, workflow.id, step.id);
}

async function deleteWorkflows(ctx, ids) {
	const failed = [];
	for (const id of ids) {
		const res = await api(ctx, "DELETE", `/api/workflows/${id}`);
		if (res.status !== 200 && res.status !== 404) failed.push(`${id}: HTTP ${res.status}`);
	}
	return failed;
}

const near = (a, b, toleranceMs = 1500) => Math.abs(a - b) <= toleranceMs;
/** The hub looks for due waits this often (docs/quota.md, "The tick"). */
const TICK_MS = 30_000;

// --------------------------------------------------------------------------------
// The cases. Each one: [id, title, budget in seconds, fn].

const CASES = [
	[
		"C1",
		"Copilot reading (limited, 95%): GET /api/quota/copilot has every K1 field, usedPercent 95, entitlement limited, resetsAt and fetchedAt; the same in GET /api/quota; 401 without a login; no credential, email or raw account id",
		30,
		async (ctx) => {
			const listed = await simulate(ctx, { copilot: { used: 95 } });
			const res = await api(ctx, "GET", "/api/quota/copilot");
			const reading = expectStatus(res, 200, "GET /api/quota/copilot");
			check(sameKeys(reading, [...READING_KEYS, "entitlement"].sort()), `fields ${JSON.stringify(Object.keys(reading ?? {}).sort())}`);
			check(reading.runner === "copilot" && reading.status === "ok" && reading.reason === null, `${reading.runner} ${reading.status} ${reading.reason}`);
			check(reading.entitlement === "limited", `entitlement ${reading.entitlement}`);
			check(/^[0-9a-f]{32}$/.test(reading.accountKey ?? ""), `accountKey ${excerpt(reading.accountKey)}`);
			const windows = reading.windows.map((w) => [w.kind, w.scope, w.usedPercent, w.windowMinutes]);
			check(isDeepStrictEqual(windows, [["premium_requests", null, 95, null]]), `windows ${excerpt(reading.windows)}`);
			check(Date.parse(reading.windows[0].resetsAt) === lastResets.copilot, `resetsAt ${reading.windows[0].resetsAt}, simulated ${new Date(lastResets.copilot).toISOString()}`);
			check(near(Date.parse(reading.fetchedAt), Date.now(), 10_000), `fetchedAt ${reading.fetchedAt}`);
			check(Number.isInteger(reading.ageSeconds) && reading.ageSeconds >= 0 && reading.ageSeconds <= 10, `ageSeconds ${reading.ageSeconds}`);
			check(isDeepStrictEqual([listed.windows, listed.entitlement, listed.accountKey], [reading.windows, reading.entitlement, reading.accountKey]), `GET /api/quota lists ${excerpt(listed)}`);
			check(!/token|email|login|credential|secret|account_?id/i.test(res.text), `a credential-like name in the body: ${excerpt(res.text)}`);
			check(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(res.text), `an email in the body: ${excerpt(res.text)}`);
			const anonymous = await api(ctx, "GET", "/api/quota/copilot", undefined, { auth: "none" });
			check(anonymous.status === 401 && !anonymous.text.includes("windows"), `without a login: ${anonymous.status} ${excerpt(anonymous.text)}`);
			const credits = await simulate(ctx, { copilot: { used: 95, credits: true } });
			check(credits.windows[0]?.kind === "ai_credits" && credits.windows[0].usedPercent === 95, `usage-based billing: ${excerpt(credits.windows)}`);
			ctx.details.reading = reading;
		},
	],
	[
		"C2",
		"Entitlements: unlimited and unknown are shown as such, with no window and no percentage, and neither blocks a copilot launch",
		90,
		async (ctx) => {
			for (const entitlement of ["unlimited", "unknown"]) {
				await simulate(ctx, { copilot: { entitlement, account: entitlement } });
				const res = await api(ctx, "GET", "/api/quota/copilot");
				const reading = expectStatus(res, 200, `GET /api/quota/copilot (${entitlement})`);
				check(reading.status === "ok" && reading.entitlement === entitlement, `${entitlement}: ${reading.status} / ${reading.entitlement}`);
				check(isDeepStrictEqual(reading.windows, []) && !res.text.includes("usedPercent"), `${entitlement} is shown with usage: ${excerpt(reading.windows)}`);
				await expectStarts(ctx, `c2-${entitlement}`);
			}
		},
	],
	[
		"C3",
		"Threshold: at 90 a copilot launch starts; at 91 the workflow enters quota_wait, the step does not start, its retry count is unchanged and no recovery is triggered",
		75,
		async (ctx) => {
			await simulate(ctx, { copilot: { used: 90 } });
			await expectStarts(ctx, "c3-at-90");

			await simulate(ctx, { copilot: { used: 91 } });
			const workflow = await createWorkflow(ctx, "c3-at-91");
			const step = await addStep(ctx, workflow.id, { maxRetries: 2, recoverOnFailure: true });
			await start(ctx, workflow.id, [step.id]);
			const { wait } = await expectWait(ctx, workflow.id, step.id);
			check(isDeepStrictEqual(wait.operation, EXEC_OPERATION) && wait.checks === 1, `operation ${excerpt(wait.operation)}, checks ${wait.checks}`);
			check(wait.reason === "copilot premium_requests 91% > 90%", `reason ${excerpt(wait.reason)}`);
			const reset = new Date(lastResets.copilot).toISOString();
			check(isDeepStrictEqual(wait.blockingWindows, [{ kind: "premium_requests", scope: null, usedPercent: 91, resetsAt: reset }]), `blockingWindows ${excerpt(wait.blockingWindows)}`);
			check(near(Date.parse(wait.nextCheckAt), lastResets.copilot + 60_000), `nextCheckAt ${wait.nextCheckAt}, expected 60 s after ${reset}`);
			await sleep(3000);
			const later = await expectWait(ctx, workflow.id, step.id);
			check(later.step.retryCount === step.retryCount && later.step.retryCount === 0, `retryCount ${later.step.retryCount}`);
			check(later.step.recoveryCount === 0, `recoveryCount ${later.step.recoveryCount}`);
			const recoveries = expectStatus(await api(ctx, "GET", `/api/workflows/${workflow.id}/recoveries`), 200, "recoveries");
			check(isDeepStrictEqual(recoveries.recoveries, []), `recoveries ${excerpt(recoveries)}`);
			ctx.details.quotaWait = wait;
		},
	],
	[
		"C4",
		"Invalid renewal (resetDate not after the read): reason invalid_reset, a next check within 15 minutes, no instant resume; a later valid reading with quota launches the step exactly once",
		130,
		async (ctx) => {
			const workflow = await createWorkflow(ctx, "c4");
			const step = await addStep(ctx, workflow.id);
			await simulate(ctx, { copilot: { used: 95, resetIn: 0 } });
			await start(ctx, workflow.id, [step.id]);
			const { wait } = await expectWait(ctx, workflow.id, step.id);
			check(wait.reason === "invalid_reset", `reason ${excerpt(wait.reason)}`);
			// Bounded: the 15-minute recheck (docs/quota.md "Copilot"), never the invalid time itself.
			const inMs = Date.parse(wait.nextCheckAt) - Date.parse(wait.lastCheckAt);
			check(inMs > 15 * 60_000 - 5000 && inMs <= 15 * 60_000, `the next check is ${inMs} ms after the last one, expected 15 minutes`);
			check(isDeepStrictEqual(wait.blockingWindows.map((w) => [w.kind, w.usedPercent, w.resetsAt]), [["premium_requests", 95, null]]), `blockingWindows ${excerpt(wait.blockingWindows)}`);
			ctx.details.quotaWait = wait;

			// No instant resume: a whole tick passes, and a recheck by hand finds the same.
			await sleep(TICK_MS + 1500);
			const after = await expectWait(ctx, workflow.id, step.id);
			check(after.wait.checks === 1, `the tick rechecked a wait that is not due: checks ${after.wait.checks}`);
			const same = expectStatus(await recheck(ctx, workflow.id), 200, "recheck, still invalid");
			check(same.resumed === false && same.quotaWait?.reason === "invalid_reset" && same.quotaWait.checks === 2, `recheck ${excerpt(same)}`);
			check(launches(step.id) === 0, `${launches(step.id)} launch(es) after a recheck that is still over`);

			writeSimulation({ copilot: { used: 20 } });
			const resumed = expectStatus(await recheck(ctx, workflow.id), 200, "recheck, quota available");
			check(resumed.resumed === true && resumed.quotaWait === null, `recheck ${excerpt(resumed)}`);
			await expectLaunched(ctx, workflow.id, step.id);
			await sleep(TICK_MS + 1500);
			check(launches(step.id) === 1, `${launches(step.id)} launches after one more tick`);
		},
	],
	[
		"C5",
		"Stale and unavailable readings never block (a stale one still shows 95%); two copilot accounts, 95 and 10: only the first waits",
		100,
		async (ctx) => {
			// The refresh fails after a good 95% of the same account: stale, for long enough to launch.
			const lasting = { staleLimitSeconds: 120 };
			await simulate(ctx, { copilot: { used: 95, account: "stale" } }, lasting);
			const stale = await simulate(ctx, { copilot: { account: "stale", httpStatus: 500 } }, lasting);
			check(stale.status === "stale" && stale.reason === "http_error" && stale.windows[0]?.usedPercent === 95, `the stale reading: ${excerpt(stale)}`);
			await expectStarts(ctx, "c5-stale");

			const unavailable = await simulate(ctx, { copilot: { account: "unavailable", httpStatus: 401 } });
			check(unavailable.status === "unavailable" && unavailable.reason === "token_expired", `the unavailable reading: ${excerpt(unavailable)}`);
			check(unavailable.entitlement === "unknown" && isDeepStrictEqual(unavailable.windows, []), `the unavailable reading: ${excerpt(unavailable)}`);
			await expectStarts(ctx, "c5-unavailable");

			const first = await simulate(ctx, { copilot: { used: 95, account: "first" } });
			const workflow = await createWorkflow(ctx, "c5-first-account");
			const step = await addStep(ctx, workflow.id);
			await start(ctx, workflow.id, [step.id]);
			const { wait } = await expectWait(ctx, workflow.id, step.id);
			const second = await simulate(ctx, { copilot: { used: 10, account: "second" } });
			await expectStarts(ctx, "c5-second-account");
			check(wait.accountKey === first.accountKey && first.accountKey !== second.accountKey, `accountKeys: wait ${wait.accountKey}, first ${first.accountKey}, second ${second.accountKey}`);
			await expectWait(ctx, workflow.id, step.id);
			ctx.details.accountKeys = { first: first.accountKey, second: second.accountKey };
		},
	],
	[
		"C6",
		"Standalone override in a Claude workflow with copilot at 95: the Claude step is launched, the standalone copilot step waits on the copilot reading",
		60,
		async (ctx) => {
			await simulate(ctx, { copilot: { used: 95 } });
			const workflow = await createWorkflow(ctx, "c6", "claude");
			const claudeStep = await addStep(ctx, workflow.id);
			const copilotStep = await addStep(ctx, workflow.id, { kind: "standalone", standaloneRunner: "copilot" });
			// ▶, not Start: no agent runs here, so the Claude step ends failed, which would stop the engine before step 2.
			assertNoAgentCanRun(workflow.id);
			expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/steps/${claudeStep.id}/run`, {}), 200, "▶ run the Claude step");
			await expectLaunched(ctx, workflow.id, claudeStep.id, "claude");
			// Its failure made the workflow `failed`, which Start refuses: reopen it, as if it had run.
			const reopened = expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/steps/${claudeStep.id}/reopen`, {}), 200, "reopen the Claude step");
			check(reopened?.workflow?.status === "draft", `after the reopen the workflow is ${reopened?.workflow?.status}, expected draft`);
			await start(ctx, workflow.id, [copilotStep.id]);
			const { wait } = await expectWait(ctx, workflow.id, copilotStep.id);
			check(isDeepStrictEqual(wait.blockingWindows.map((w) => [w.kind, w.usedPercent]), [["premium_requests", 95]]), `blockingWindows ${excerpt(wait.blockingWindows)}`);
			check(launches(claudeStep.id) === 1, `the Claude step was launched ${launches(claudeStep.id)} times`);
			ctx.details.quotaWait = wait;
		},
	],
	[
		"C7",
		"No duplicate work: manual rechecks in flight while the hub's scheduled tick finds the same copilot wait due launch the step exactly once",
		300,
		async (ctx) => {
			const workflow = await createWorkflow(ctx, "c7");
			const step = await addStep(ctx, workflow.id);
			await simulate(ctx, { copilot: { used: 95, resetIn: 8_000 } });
			await start(ctx, workflow.id, [step.id]);
			const { wait } = await expectWait(ctx, workflow.id, step.id);
			check(wait.reason !== "invalid_reset", "the short reset had already passed when the step was launched");

			// 1. Learn when the hub ticks: the first tick after the wait is due rechecks it,
			// still over, and stamps lastCheckAt. The reset is kept a few seconds ahead, so
			// that recheck asks for the next one about a minute later.
			const due = Date.parse(wait.nextCheckAt);
			while (Date.now() < due - 2000) await sleep(Math.min(5000, due - 2000 - Date.now()));
			const ticked = await waitFor(ctx, "the tick rechecking the due wait", async () => {
				writeSimulation({ copilot: { used: 95, resetIn: 5_000 } });
				const d = await readWorkflow(ctx, workflow.id);
				check(d.workflow.quotaWait, `the wait is gone while copilot is still over (${d.workflow.status})`);
				return d.workflow.quotaWait.checks === 2 ? d.workflow.quotaWait : null;
			}, { timeoutMs: TICK_MS + 10_000, intervalMs: 700 });
			const tickAt = Date.parse(ticked.lastCheckAt);
			check(near(Date.parse(ticked.nextCheckAt), tickAt + 65_000, 6000), `next check ${ticked.nextCheckAt} after the tick at ${ticked.lastCheckAt}`);
			const nextTick = tickAt + TICK_MS * Math.ceil((Date.parse(ticked.nextCheckAt) + 1000 - tickAt) / TICK_MS);

			// 2. Just before that tick quota is back, and each reading takes 1.8 s: rechecks
			// sent now are still reading when the tick starts its own.
			while (Date.now() < nextTick - 1500) await sleep(Math.min(5000, nextTick - 1500 - Date.now()));
			writeSimulation({ copilot: { used: 20, delayMs: 1800 } }, { timeoutMs: 8000 });
			const calls = await Promise.all(
				[-900, -900, -500, -100, 100, 400].map(async (offset) => {
					await sleep(nextTick + offset - Date.now());
					const sentAt = Date.now();
					const res = await recheck(ctx, workflow.id);
					return { offset, sentAt, answeredAt: Date.now(), status: res.status, resumed: res.json?.resumed ?? null, error: res.json?.error ?? null };
				}),
			);
			ctx.details.race = { tickAt: new Date(tickAt).toISOString(), nextTick: new Date(nextTick).toISOString(), calls };
			check(calls.some((c) => c.sentAt < nextTick && c.answeredAt > nextTick), `no recheck was in flight at the tick: ${excerpt(calls)}`);
			check(calls.every((c) => c.status === 200 || (c.status === 409 && c.error === "no_quota_wait")), `rechecks answered ${excerpt(calls)}`);
			check(calls.some((c) => c.resumed === true), `no recheck reports the resume: ${excerpt(calls)}`);
			await expectLaunched(ctx, workflow.id, step.id);
			await sleep(nextTick + TICK_MS + 1500 - Date.now());
			check(launches(step.id) === 1, `${launches(step.id)} launches after one more tick`);
		},
	],
	[
		"C8",
		"Claude and Codex unchanged: GET /api/quota still returns both with the same fields (no entitlement) and the simulated values; so do their own routes",
		30,
		async (ctx) => {
			await simulate(ctx, { claude: { five: 42, weekly: 91.4 }, codex: { five: 13, weekly: 7 }, copilot: { used: 95 } });
			const json = expectStatus(await api(ctx, "GET", "/api/quota"), 200, "GET /api/quota");
			check(isDeepStrictEqual(json.readings.map((r) => r.runner), ["claude", "codex", "copilot"]), `readings ${excerpt(json.readings.map((r) => r.runner))}`);
			for (const [index, runner, plan, five, weekly] of [
				[0, "claude", "max", 42, 91.4],
				[1, "codex", "plus", 13, 7],
			]) {
				const own = expectStatus(await api(ctx, "GET", `/api/quota/${runner}`), 200, `GET /api/quota/${runner}`);
				for (const reading of [json.readings[index], own]) {
					check(sameKeys(reading, READING_KEYS), `${runner} fields ${JSON.stringify(Object.keys(reading ?? {}).sort())}`);
					check(reading.status === "ok" && reading.reason === null && reading.plan === plan && reading.source === "simulated", `${runner} ${excerpt(reading)}`);
					const expected = [
						{ kind: "five_hour", scope: null, usedPercent: five, resetsAt: new Date(secondsOf(lastResets[runner].five) * 1000).toISOString(), windowMinutes: 300 },
						{ kind: "weekly", scope: null, usedPercent: weekly, resetsAt: new Date(secondsOf(lastResets[runner].weekly) * 1000).toISOString(), windowMinutes: 10080 },
					];
					check(isDeepStrictEqual(reading.windows, expected), `${runner} windows ${excerpt(reading.windows)}, expected ${excerpt(expected)}`);
				}
			}
			ctx.details.readings = json.readings;
		},
	],
];

// --------------------------------------------------------------------------------
// Runner.

const RUN_BUDGET_MS = 15 * 60_000;
const CLEANUP_TITLE = "Cleanup before and after: no QA- workflow or Target left, the simulation file and the work files deleted, quota settings enabled true / 90";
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
	results[id] = {
		id,
		title,
		result: reason === null ? "pass" : "fail",
		reason: reason === null ? null : redact(reason),
		durationMs: Date.now() - t0,
		budgetSeconds,
		requests: ctx.requests,
		details: JSON.parse(redact(JSON.stringify(ctx.details))),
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

async function restoreQuotaSettings(ctx) {
	const res = await api(ctx, "PUT", "/api/settings/quota", { enabled: true, thresholdPercent: 90 });
	return res.status === 200 && res.json?.enabled === true && res.json?.thresholdPercent === 90;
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
 * The hub must be able to create the workflows the cases need. The hub fills its
 * runner cache a few seconds after boot: until the first probe lands every runner
 * reads installed:false. So this polls GET /api/runners (every 750 ms) until
 * claude and copilot both read installed, for at most 30 s and never past the
 * setup context's deadline; only then does it fail, with the same message.
 */
async function checkRunners(ctx) {
	const until = Math.min(ctx.deadline, Date.now() + 30_000);
	for (;;) {
		const res = await api(ctx, "GET", "/api/runners");
		const json = res.status === 200 ? res.json : null;
		const ids = (Array.isArray(json?.runners) ? json.runners : []).filter((r) => r.available !== false && r.installed !== false).map((r) => r.id);
		const missing = ["claude", "copilot"].find((runner) => !ids.includes(runner));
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

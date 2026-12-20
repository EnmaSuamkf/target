#!/usr/bin/env node
/**
 * Usage protection M3 — the API side of QA cases C1, C3–C6, C8, C9 and C10
 * (workflow "Usage protection M3 1/2 · target"): the quota settings round trip,
 * a quota wait seen through the API (start, Recheck now, renewal, manual
 * pause), the report events queued for target-server (contract rows S1, S2),
 * the advertised `workflow.quota_recheck` command (S3) and the MCP tool
 * `recheck_quota_wait` (S4). The browser parts of C1–C7 (Settings → Quota, the
 * usage table, the Quota wait panel, the step label, the list badge, the
 * Targets hint, at 390 px and 1440 px) are done by the QA agent with
 * free-browser; this script does not open a browser.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline,
 * with these variables exported:
 *   QA_BASE_URL    the throwaway hub, e.g. http://127.0.0.1:8993
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken), $QA_HOME/target/config.json
 *   QA_HOME        /tmp/target-qa-<port> (the hub's TARGET_HOME is $QA_HOME/target,
 *                  the broker's AWB_HOME is $QA_HOME/awb, the workdir is $QA_HOME/work)
 *   QA_TARGET_DIR  the Target repository (optional; default: two levels above this file)
 * By hand, after the stack is up:
 *   QA_BASE_URL=http://127.0.0.1:8993 QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json \
 *   QA_HOME=/tmp/target-qa-8993 node QA/usage-protection-m3/api-cases.mjs
 *
 * Safety (the M2 guards): refuses to run (exit 2, before any request) when one
 * of the three variables is missing, when the hub is the live one (port 8893)
 * or the live broker's (8890), when the config is under the real ~/.target,
 * when QA_HOME is inside the real HOME, when QA_HUB_CONFIG is not
 * $QA_HOME/target/config.json (the simulation file must land in the TARGET_HOME
 * of the hub under test), or when QA_TARGET_DIR is not the Target repository.
 * The admin token is read from that config and never reaches stdout or the
 * results file.
 *
 * Simulated limits, and only those: every case writes
 * `$QA_HOME/target/quota-simulation.json` (docs/quota.md) with BOTH runners
 * simulated — no real account is ever read — and shortened timings (TTL 1 s,
 * stale limit 3 s, timeout 1.5 s). The file is deleted before the cases and
 * again at the end.
 *
 * Real agent runs (C5, C6): the deferred step is the trivial "Reply exactly
 * QA-OK" (no tools, no subagent), on the throwaway broker, in $QA_HOME/work,
 * permission mode auto, on the cheapest claude model the throwaway hub lists
 * (a haiku one when listed). A launch is counted as in M2: the rows of the
 * throwaway broker's `$QA_HOME/awb/events.db` whose body carries `jobId` = the
 * step's id, read only.
 *
 * Queued report events (C8): read READ-ONLY with node:sqlite from the
 * throwaway hub's own database, `$QA_HOME/target/target.db`, table
 * `report_events` (docs/usage-snapshot-model-agent.md, "Verify on a live hub");
 * this script never writes to it. The hub queues events only while reporting
 * is on: when it is off on the throwaway hub, the setup turns it on through
 * PUT /api/settings/report with a dummy LOCAL URL (http://127.0.0.1:9/…,
 * nothing listens there, so nothing leaves the machine and the rows stay
 * queued) and the final cleanup puts the previous settings back (enabled, url,
 * interval, conversation mode; the stored token is never sent or changed).
 * When reporting is already on, it is left as it is. The rows it queued stay
 * in the throwaway database, which goes away with the stack.
 *
 * Advertised commands (C9): no hub route returns the capabilities a hub sends
 * to target-server, and the throwaway hub has no sync server configured. So a
 * child `node` process imports the hub's own `hub/sync.ts` from QA_TARGET_DIR
 * (the working tree the throwaway hub runs), reads `syncClientCapabilities()`,
 * and runs ONE `runSyncTick` against an in-process stand-in server (a fake
 * fetch: no network) to capture the register and heartbeat bodies exactly as
 * they would be sent. That child gets a scratch TARGET_HOME and HOME under
 * $QA_HOME (deleted afterwards), so it never opens the live or the throwaway
 * hub's database. C9b runs the sync-executor unit tests for the command
 * (`hub/quota-wait-sync.test.ts`, names starting "sync executor:
 * workflow.quota_recheck"; hermetic, fakes only) and cites their names.
 *
 * MCP (C10): `node mcp/target-mcp.mjs` as a stdio child with
 * HOME=$QA_HOME/home, TARGET_HUB_URL=QA_BASE_URL and the throwaway hub's admin
 * token, as QA/targets-1/api-cases.mjs does.
 *
 * Records: everything it creates is named `QA-UP3-…`. The cleanup before the
 * cases and at the end deletes EVERY workflow and Target named `QA-…` on the
 * throwaway hub (archived ones too), so run it before or after the browser
 * cases, never in the middle of one. The quota settings are put back to
 * enabled true / threshold 90 before and after. It creates no account and no
 * pipeline.
 *
 * Time: every case has its own deadline and every wait is a bounded poll; a
 * run that reaches 18 minutes fails the cases still to run.
 *
 * Output: `PASS <id> <title>` or `FAIL <id> <title>: <reason>` per scripted
 * check, then `QA SUMMARY planned=<n> passed=<n> failed=<m>`; exit 0 only when
 * failed=0. Details (method, path, status, short excerpts without secrets, the
 * queued event sequences, the cited test names) go to
 * QA/usage-protection-m3/api-results.json next to this file.
 *
 * Plain Node >= 24, built-ins only.
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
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
let HUB_PORT = "";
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
	HUB_PORT = url.port;
}
const REAL_HOME = path.resolve(os.homedir());
const REAL_TARGET = path.join(REAL_HOME, ".target");
const QA_HOME = path.resolve(process.env.QA_HOME);
const HUB_CONFIG = path.resolve(process.env.QA_HUB_CONFIG);
const TARGET_DIR = path.resolve(process.env.QA_TARGET_DIR || path.join(SCRIPT_DIR, "..", ".."));
const QA_TARGET_HOME = path.join(QA_HOME, "target");
const SIM_FILE = path.join(QA_TARGET_HOME, "quota-simulation.json");
const HUB_DB = path.join(QA_TARGET_HOME, "target.db");
const AWB_DB = path.join(QA_HOME, "awb", "events.db");
const WORKDIR = path.join(QA_HOME, "work");
const QA_USER_HOME = path.join(QA_HOME, "home");
const HUB_DIR = path.join(TARGET_DIR, "hub");
const MCP_SCRIPT = path.join(TARGET_DIR, "mcp", "target-mcp.mjs");
const SYNC_MODULE = path.join(HUB_DIR, "sync.ts");
const SYNC_TEST_FILE = "quota-wait-sync.test.ts";
{
	const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
	if (inside(HUB_CONFIG, REAL_TARGET)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (QA_HOME === path.parse(QA_HOME).root) refuse("QA_HOME must not be the filesystem root");
	if (HUB_CONFIG !== path.join(QA_TARGET_HOME, "config.json")) {
		refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) must be $QA_HOME/target/config.json, the TARGET_HOME the simulation file is written to`);
	}
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
	for (const file of [SYNC_MODULE, path.join(HUB_DIR, SYNC_TEST_FILE), path.join(HUB_DIR, "test-setup.ts"), MCP_SCRIPT]) {
		if (!fs.existsSync(file)) refuse(`QA_TARGET_DIR (${TARGET_DIR}) is not the Target repository: ${file} is missing`);
	}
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
const PREFIX = "QA-UP3-";
/** What the cleanup before and after deletes (every QA record on the throwaway hub). */
const CLEANUP_PREFIX = "QA-";
/** Fake credential material carried in the simulation: never in a response, an event or a log line. */
const FAKE = {
	accessToken: `QA-SECRET-${RUN}-access-token`,
	email: "qa-user@example.invalid",
	accountId: `QA-ACCOUNT-ID-${RUN}`,
};
const LEAK_MARKERS = ["QA-SECRET-", "qa-user@example.invalid", "QA-ACCOUNT-ID-"];

function redact(text) {
	return String(text)
		.split(ADMIN_TOKEN)
		.join("[REDACTED]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]")
		.replace(/target_session=[^;\s"]+/g, "target_session=[REDACTED]")
		.replace(/token=[A-Za-z0-9]{16,}/g, "token=[REDACTED]")
		.replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED-KEY]")
		.replace(/QA-SECRET-[A-Za-z0-9-]+/g, "[QA-SECRET]")
		.replace(/QA-ACCOUNT-ID-[A-Za-z0-9-]+/g, "[QA-ACCOUNT-ID]")
		.replace(/qa-user@example\.invalid/g, "[QA-EMAIL]");
}

// --------------------------------------------------------------------------------
// Small helpers.

const iso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
	return { id, deadline, requests: [], excerpts: [], details: {}, created: { workflows: [] }, deleteAtEnd: false };
}

function note(ctx, label, value) {
	ctx.excerpts.push({ label, value: excerpt(value) });
}

/**
 * One HTTP call to the QA hub, logged on the case context (method, path,
 * status, duration, a short excerpt; never a secret). `auth`: "admin" (the
 * bearer token) or "none".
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
	if (ctx) {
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
	}
	return { status, json, text };
}

function expectStatus(res, expected, what) {
	check(res.status === expected, `${what}: expected HTTP ${expected}, got ${res.status} ${excerpt(res.json ?? res.text, 300)}`);
	return res.json;
}

/** Polls `probe` until it returns a truthy value or the case deadline (or `timeoutMs`) passes. */
async function waitFor(ctx, what, probe, { timeoutMs = 60_000, intervalMs = 1000 } = {}) {
	const deadline = Math.min(ctx.deadline, Date.now() + timeoutMs);
	for (;;) {
		const last = await probe();
		if (last) return last;
		if (Date.now() >= deadline) throw new CaseFailure(`timed out waiting: ${what}`);
		await sleep(intervalMs);
	}
}

/** Runs a child process with a bounded time; never a shell. */
function runChild(command, args, { cwd, env, timeoutMs = 120_000 }) {
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		child.on("error", (err) => {
			clearTimeout(timer);
			resolve({ code: null, signal: null, stdout, stderr: `${stderr}\nspawn error: ${String(err)}`, timedOut });
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, stdout, stderr, timedOut });
		});
	});
}

// --------------------------------------------------------------------------------
// The launch count: the throwaway broker's job list ($QA_HOME/awb/events.db).

/** The broker's jobs for a step (one row per accepted agent launch), oldest first. Never their bodies. */
function brokerJobs(stepId) {
	if (!fs.existsSync(AWB_DB)) return [];
	const db = new DatabaseSync(AWB_DB, { readOnly: true });
	try {
		return db
			.prepare("SELECT id, hook, consumer, received_at FROM events WHERE json_extract(body, '$.jobId') = ? ORDER BY id")
			.all(stepId)
			.map((row) => ({ id: Number(row.id), hook: String(row.hook), consumer: String(row.consumer), receivedAt: String(row.received_at) }));
	} finally {
		db.close();
	}
}
const launches = (stepId) => brokerJobs(stepId).length;

// --------------------------------------------------------------------------------
// The simulation file ($QA_HOME/target/quota-simulation.json).

const SIM_TIMINGS = { ttlSeconds: 1, staleLimitSeconds: 3, timeoutMs: 1500 };
const nowSeconds = () => Math.floor(Date.now() / 1000);
const isoFromSeconds = (seconds) => new Date(seconds * 1000).toISOString();
const claudeTime = (seconds) => `${isoFromSeconds(seconds).slice(0, 19)}+00:00`;

/** A provider-shaped Claude usage body (limits[] rows plus the older fields), with fake secrets echoed in it. */
function claudeAnswer({ five, weekly, fiveReset, weeklyReset }) {
	const row = (kind, group, pct, reset) => ({
		kind,
		group,
		percent: pct,
		percent_precise: pct,
		severity: "normal",
		resets_at: claudeTime(reset),
		scope: null,
		is_active: false,
	});
	return {
		five_hour: { utilization: five, utilization_precise: five, resets_at: claudeTime(fiveReset) },
		seven_day: { utilization: weekly, utilization_precise: weekly, resets_at: claudeTime(weeklyReset) },
		seven_day_opus: null,
		seven_day_sonnet: null,
		limits: [row("session", "session", five, fiveReset), row("weekly_all", "weekly", weekly, weeklyReset)],
		qaEcho: { email: FAKE.email, token: FAKE.accessToken },
	};
}

/** A provider-shaped Codex `account/rateLimits/read` result. */
function codexAnswer({ five, weekly, fiveReset, weeklyReset }) {
	return {
		ordinaryUsageAllowed: true,
		rateLimits: {
			limitId: "codex",
			limitName: null,
			normalModelSlug: null,
			primary: { usedPercent: five, windowDurationMins: 300, resetsAt: fiveReset },
			secondary: { usedPercent: weekly, windowDurationMins: 10080, resetsAt: weeklyReset },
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

/** The reset times (epoch seconds) written by the last `simulate`, per runner. */
let lastResets = { claude: null, codex: null };

/**
 * A runner's simulated state: `{ five, weekly }` usage in percent (resets 2 h
 * and 3 days ahead unless `fiveResetIn` / `weeklyResetIn` say otherwise, in
 * seconds), or `{ failure }` with its own account so no earlier good reading
 * can be served stale.
 */
function runnerEntry(runner, state) {
	const base = { credentials: { ...FAKE }, plan: runner === "claude" ? "max" : "plus" };
	if (state.failure) {
		lastResets[runner] = null;
		return { ...base, accountId: `QA-account-${runner}-${state.failure}`, failure: state.failure };
	}
	const t = nowSeconds();
	const resets = { fiveReset: t + (state.fiveResetIn ?? 2 * 3600), weeklyReset: t + (state.weeklyResetIn ?? 3 * 86400) };
	lastResets[runner] = resets;
	const usage = { five: state.five, weekly: state.weekly, ...resets };
	return { ...base, accountId: "QA-account-A", answer: runner === "claude" ? claudeAnswer(usage) : codexAnswer(usage) };
}

/**
 * Writes the simulation file atomically, both runners always named, then reads
 * both with `?refresh=1` so the hub's cache holds the new values at once.
 */
async function simulate(ctx, { claude = { five: 10, weekly: 10 }, codex = { five: 10, weekly: 10 } } = {}) {
	const file = { ...SIM_TIMINGS, claude: runnerEntry("claude", claude), codex: runnerEntry("codex", codex) };
	const tmp = `${SIM_FILE}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, SIM_FILE);
	if (ctx) {
		ctx.details.simulations ??= [];
		ctx.details.simulations.push({ at: iso(), claude, codex });
	}
	const res = await api(null, "GET", "/api/quota?refresh=1");
	if (ctx) {
		const readings = Array.isArray(res.json?.readings) ? res.json.readings : [];
		ctx.details.readings ??= [];
		ctx.details.readings.push(readings.map((r) => [r.runner, r.status, r.reason, r.windows?.map((w) => [w.kind, w.usedPercent])]));
	}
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
// Models, workflows and steps.

let MODELS = { claude: null };

async function pickModels(ctx) {
	const json = expectStatus(await api(ctx, "GET", "/api/runners?models=1"), 200, "GET /api/runners?models=1");
	const runners = Array.isArray(json?.runners) ? json.runners : [];
	const claude = (runners.find((r) => r.id === "claude")?.models ?? []).map((m) => m.id).filter((m) => typeof m === "string");
	MODELS = { claude: claude.find((m) => /haiku/i.test(m)) ?? claude.find((m) => /sonnet/i.test(m)) ?? claude[0] ?? null };
	ctx.details.models = { ...MODELS, claudeListed: claude };
	return MODELS;
}

async function createWorkflow(ctx, label) {
	check(MODELS.claude, "the throwaway hub lists no claude model in GET /api/runners?models=1");
	const body = { name: `${PREFIX}${label}-${RUN}`, workdir: WORKDIR, runner: "claude", model: MODELS.claude, permissionMode: "auto" };
	const json = expectStatus(await api(ctx, "POST", "/api/workflows", body), 200, `create ${body.name}`);
	check(json?.workflow?.id, `create ${body.name}: no workflow in the answer`);
	ctx.created.workflows.push(json.workflow.id);
	return json.workflow;
}

/** A trivial agent step: "Reply exactly QA-OK", no tools, no subagent. */
async function addAgentStep(ctx, workflowId) {
	const body = { description: "Reply exactly QA-OK", useSubagent: false };
	const json = expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/steps`, body), 200, "add a step");
	check(json?.step?.id, "add a step: no step in the answer");
	return json.step;
}

async function readWorkflow(ctx, workflowId) {
	const json = expectStatus(await api(ctx, "GET", `/api/workflows/${workflowId}`), 200, `GET /api/workflows/${workflowId}`);
	return { workflow: json.workflow, steps: (json.steps ?? []).filter((s) => s.kind !== "context") };
}

async function start(ctx, workflowId, stepIds) {
	expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/start`, { stepIds }), 200, "start");
}

const recheck = (ctx, workflowId) => api(ctx, "POST", `/api/workflows/${workflowId}/quota-wait/recheck`, {});

/** Waits for the workflow to show `status` and returns its detail; a workflow that fails on the way fails the wait at once. */
async function waitStatus(ctx, workflowId, status, timeoutMs, seen) {
	return waitFor(
		ctx,
		`workflow ${workflowId} ${status}`,
		async () => {
			const detail = await readWorkflow(ctx, workflowId);
			seen?.add(detail.workflow.status);
			if (detail.workflow.status === "failed" && status !== "failed") {
				const errors = detail.steps.filter((s) => s.error).map((s) => `${s.description || s.kind}: ${s.error}`);
				throw new CaseFailure(`the workflow failed while waiting for ${status}: ${excerpt(errors, 300)}`);
			}
			return detail.workflow.status === status ? detail : null;
		},
		{ timeoutMs },
	);
}

/** Waits for a real agent run to finish: the workflow completes, never failing on the way. */
async function waitCompleted(ctx, workflowId, { timeoutMs = 150_000 } = {}) {
	const seen = new Set();
	const detail = await waitStatus(ctx, workflowId, "completed", timeoutMs, seen);
	ctx.details.statusesSeen = [...seen];
	check(!seen.has("failed"), `the workflow failed on the way: ${[...seen].join(", ")}`);
	return detail;
}

/** The G3 `quotaWait` object's fields (docs/quota.md, "The wait on the API"). */
const G3_KEYS = ["id", "runner", "model", "accountKey", "stepId", "operation", "reason", "thresholdPercent", "blockingWindows", "since", "lastCheckAt", "nextCheckAt", "checks", "pausedByOperator"].sort();
/** The G5 `workflow.quota_wait` data's fields (docs/quota.md, "Report events"). */
const G5_KEYS = ["state", "outcome", "runner", "model", "step_id", "operation", "reason", "threshold_percent", "blocking_windows", "since", "next_check_at", "last_check_at", "checks", "paused_by_operator"].sort();
const EXEC_OPERATION = { kind: "exec", phase: "exec", manual: false, branch: null };

const sameKeys = (obj, keys) => obj && typeof obj === "object" && JSON.stringify(Object.keys(obj).sort()) === JSON.stringify(keys);

/** The G5 data the hub queues for a wait, built from the API's G3 object (camelCase → snake_case, no id or accountKey). */
function toG5(qw, state, outcome) {
	return {
		state,
		outcome,
		runner: qw.runner,
		model: qw.model,
		step_id: qw.stepId,
		operation: { ...qw.operation },
		reason: qw.reason,
		threshold_percent: qw.thresholdPercent,
		blocking_windows: qw.blockingWindows.map((w) => ({ kind: w.kind, scope: w.scope, used_percent: w.usedPercent, resets_at: w.resetsAt })),
		since: qw.since,
		next_check_at: qw.nextCheckAt,
		last_check_at: qw.lastCheckAt,
		checks: qw.checks,
		paused_by_operator: qw.pausedByOperator,
	};
}

/** Deletes workflows (clears their waits; idempotent). */
async function deleteWorkflows(ctx, ids) {
	for (const id of ids) {
		const res = await api(ctx, "DELETE", `/api/workflows/${id}`);
		if (res.status !== 200 && res.status !== 404) note(ctx, `cleanup: DELETE workflow ${id}`, `HTTP ${res.status}`);
	}
}

// --------------------------------------------------------------------------------
// Reporting on the throwaway hub (C8): on with a dummy local URL only if it is off.

const REPORT_DUMMY_URL = "http://127.0.0.1:9/qa-up3-dummy-ingest";
const reporting = { before: null, effectiveBefore: false, changed: false, enabledForRun: false, error: null, restored: null, restoreError: null };

async function enableReportingIfNeeded(ctx) {
	const json = expectStatus(await api(ctx, "GET", "/api/settings/report"), 200, "GET /api/settings/report");
	const s = json?.settings ?? {};
	reporting.before = { enabled: s.enabled === true, url: typeof s.url === "string" ? s.url : "", intervalMs: s.intervalMs, includeConversations: s.includeConversations, updatedAt: s.updatedAt ?? null, envConfigured: s.envConfigured === true, tokenConfigured: s.tokenConfigured === true };
	if (reporting.before.url === REPORT_DUMMY_URL) {
		// Left on by an interrupted earlier run of this script: what it found then was "off".
		reporting.before = { ...reporting.before, enabled: false, url: "", leftoverOfEarlierRun: true };
	}
	reporting.effectiveBefore = reporting.before.enabled && reporting.before.url.trim() !== "";
	if (reporting.effectiveBefore) {
		reporting.enabledForRun = true;
		return;
	}
	const body = { enabled: true, url: REPORT_DUMMY_URL };
	if (typeof reporting.before.intervalMs === "number") body.intervalMs = reporting.before.intervalMs;
	if (reporting.before.includeConversations === "off" || reporting.before.includeConversations === "digest" || reporting.before.includeConversations === "full") {
		body.includeConversations = reporting.before.includeConversations;
	}
	const saved = expectStatus(await api(ctx, "PUT", "/api/settings/report", body), 200, "PUT /api/settings/report (dummy local URL)");
	reporting.changed = true;
	reporting.enabledForRun = saved?.settings?.enabled === true && saved?.settings?.url === REPORT_DUMMY_URL;
}

async function restoreReporting(ctx) {
	if (!reporting.changed) return null;
	const b = reporting.before;
	const body = { enabled: b.enabled, url: b.url };
	if (typeof b.intervalMs === "number") body.intervalMs = b.intervalMs;
	if (b.includeConversations === "off" || b.includeConversations === "digest" || b.includeConversations === "full") body.includeConversations = b.includeConversations;
	const res = await api(ctx, "PUT", "/api/settings/report", body);
	const after = await api(ctx, "GET", "/api/settings/report");
	const s = after.json?.settings ?? {};
	reporting.restored = res.status === 200 && s.enabled === b.enabled && (s.url ?? "") === b.url && s.url !== REPORT_DUMMY_URL;
	if (!reporting.restored) reporting.restoreError = `PUT ${res.status}, now ${excerpt({ enabled: s.enabled, url: s.url })}`;
	return reporting.restored;
}

// --------------------------------------------------------------------------------
// Queued report events: read only from the throwaway hub's report_events table.

function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The queued rows of these workflows (any kind), in the order the hub queued them. */
function queuedEventsOf(workflowIds) {
	check(fs.existsSync(HUB_DB), `the throwaway hub's database ${HUB_DB} does not exist`);
	const db = new DatabaseSync(HUB_DB, { readOnly: true });
	try {
		const marks = workflowIds.map(() => "?").join(", ");
		return db
			.prepare(`SELECT rowid AS seq, id, kind, workflow_id, payload, created_at, delivered_at FROM report_events WHERE workflow_id IN (${marks}) ORDER BY rowid`)
			.all(...workflowIds)
			.map((row) => ({
				seq: Number(row.seq),
				kind: String(row.kind),
				workflowId: row.workflow_id == null ? null : String(row.workflow_id),
				createdAt: String(row.created_at),
				delivered: row.delivered_at != null,
				text: String(row.payload),
				data: parseJson(String(row.payload)),
			}));
	} finally {
		db.close();
	}
}

/** Every queued workflow.quota_wait / workflow.plan row since `sinceIso` (any workflow). */
function queuedQuotaAndPlanSince(sinceIso) {
	const db = new DatabaseSync(HUB_DB, { readOnly: true });
	try {
		return db
			.prepare("SELECT rowid AS seq, kind, workflow_id, payload FROM report_events WHERE kind IN ('workflow.quota_wait', 'workflow.plan') AND created_at >= ? ORDER BY rowid")
			.all(sinceIso)
			.map((row) => ({ seq: Number(row.seq), kind: String(row.kind), workflowId: row.workflow_id == null ? null : String(row.workflow_id), text: String(row.payload), data: parseJson(String(row.payload)) }));
	} finally {
		db.close();
	}
}

const SECRET_PATTERNS = [
	[/QA-SECRET-/, "the simulation's fake token"],
	[/qa-user@example\.invalid/, "the simulation's fake email"],
	[/QA-ACCOUNT-ID-/, "the simulation's fake account id"],
	[/sk-ant-[A-Za-z0-9_-]{8,}/, "an Anthropic key"],
	[/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/, "a bearer token"],
	[/"(?:access_?token|refresh_?token|id_?token|api_?key|client_?secret|password)"\s*:/i, "a token field"],
	[/\.credentials\.json|\/\.codex\/auth\.json/, "a credential path"],
];
/** Key names that must never appear in a quota_wait or plan payload. */
const SECRET_KEY = /token|email|password|secret|credential|^account_?id$|^accountid$|^account_?key$|^accountkey$/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

function secretHits(text) {
	const hits = [];
	if (text.includes(ADMIN_TOKEN)) hits.push("the admin token");
	for (const [pattern, label] of SECRET_PATTERNS) if (pattern.test(text)) hits.push(label);
	return hits;
}

function deepKeys(value, out = new Set()) {
	if (Array.isArray(value)) for (const v of value) deepKeys(v, out);
	else if (value && typeof value === "object") {
		for (const [k, v] of Object.entries(value)) {
			out.add(k);
			deepKeys(v, out);
		}
	}
	return out;
}

const eventSummary = (e) => ({ seq: e.seq, state: e.data?.state, outcome: e.data?.outcome, paused: e.data?.paused_by_operator, checks: e.data?.checks });
const planSummary = (p) => ({
	seq: p.seq,
	status: p.data?.status,
	quota_wait: p.data?.quota_wait === undefined ? "absent" : p.data.quota_wait === null ? null : { state: p.data.quota_wait.state, checks: p.data.quota_wait.checks, paused: p.data.quota_wait.paused_by_operator },
});

/** The S2 checks shared by both workflows' plans. */
function checkPlans(label, plans, events) {
	check(plans.length > 0, `${label}: no workflow.plan was queued`);
	for (const p of plans) {
		check(p.data && typeof p.data === "object", `${label}: plan #${p.seq} is not JSON`);
		check(Object.prototype.hasOwnProperty.call(p.data, "quota_wait"), `${label}: plan #${p.seq} has no quota_wait field`);
		const qw = p.data.quota_wait;
		if (qw !== null) {
			check(sameKeys(qw, G5_KEYS), `${label}: plan #${p.seq} quota_wait fields ${JSON.stringify(Object.keys(qw ?? {}).sort())}`);
			check(qw.state === "waiting" && qw.outcome === null, `${label}: plan #${p.seq} carries a wait in state ${qw.state}/${qw.outcome}`);
		}
		if (p.data.status === "quota_wait") check(qw !== null, `${label}: plan #${p.seq} has status quota_wait but quota_wait null`);
		if (p.data.status === "completed") check(qw === null, `${label}: plan #${p.seq} has status completed but a quota_wait`);
	}
	const cleared = events.find((e) => e.data?.state === "cleared");
	check(cleared, `${label}: no cleared event to compare the plans with`);
	const after = plans.filter((p) => p.seq > cleared.seq);
	check(after.every((p) => p.data.quota_wait === null), `${label}: a plan after the clear still carries the wait: ${excerpt(after.map(planSummary))}`);
	const last = plans.at(-1);
	check(last.data.quota_wait === null, `${label}: the latest plan (#${last.seq}, ${last.data.status}) still carries the wait`);
	const lastWaiting = plans.filter((p) => p.data.quota_wait !== null).at(-1);
	check(lastWaiting && lastWaiting.seq < last.seq, `${label}: no null plan follows the last waiting one`);
}

// --------------------------------------------------------------------------------
// MCP client (C10): `node mcp/target-mcp.mjs` as a stdio child (QA/targets-1 pattern).

function startMcp() {
	fs.mkdirSync(QA_USER_HOME, { recursive: true });
	const child = spawn(process.execPath, [MCP_SCRIPT], {
		cwd: TARGET_DIR,
		env: { PATH: process.env.PATH ?? "", HOME: QA_USER_HOME, TARGET_HUB_URL: BASE_URL, TARGET_ADMIN_TOKEN: ADMIN_TOKEN },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const waiters = new Map();
	let buffer = "";
	let stderr = "";
	let nextId = 1;
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let nl;
		while ((nl = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			const msg = parseJson(line);
			if (!msg) continue;
			waiters.get(msg.id)?.(msg);
			waiters.delete(msg.id);
		}
	});
	const request = (method, params) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				waiters.delete(id);
				reject(new CaseFailure(`MCP ${method} timed out; stderr: ${redact(stderr.slice(-300))}`));
			}, 60_000);
			waiters.set(id, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
		});
	const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
	const stop = () => {
		try {
			child.stdin.end();
		} catch {}
		child.kill();
	};
	return { request, notify, stop };
}

async function openMcp(ctx) {
	const mcp = startMcp();
	const init = await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qa-usage-protection-m3", version: "1" } });
	check(init?.result?.serverInfo?.name === "target-mcp", `initialize answered ${excerpt(init)}`);
	mcp.notify("notifications/initialized");
	const list = await mcp.request("tools/list");
	const names = (list?.result?.tools ?? []).map((t) => t.name);
	ctx.details.mcpServer = init.result.serverInfo;
	check(names.includes("recheck_quota_wait"), "tools/list has no recheck_quota_wait");
	check(names.includes("get_workflow"), "tools/list has no get_workflow");
	return mcp;
}

/** Calls one MCP tool; returns { isError, text, json } (a tool error does not throw). */
async function callTool(ctx, mcp, name, args) {
	const reply = await mcp.request("tools/call", { name, arguments: args });
	check(!reply?.error, `${name}: JSON-RPC error ${excerpt(reply?.error)}`);
	const text = reply?.result?.content?.[0]?.text ?? "";
	const isError = reply?.result?.isError === true;
	ctx.requests.push({ at: iso(), method: "MCP", path: `tools/call ${name}`, body: excerpt(args, 200), status: isError ? "tool error" : "ok", excerpt: excerpt(text, 240) });
	return { isError, text, json: parseJson(text) };
}

// --------------------------------------------------------------------------------
// C9: the capabilities, from the hub's own code, in a scratch home.

/** Imports hub/sync.ts, reads syncClientCapabilities() and runs one runSyncTick against a fake fetch (no network). */
const C9_CHILD = String.raw`
const captured = { requests: [], register: null, heartbeat: null };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetchImpl = async (url, init) => {
	const u = new URL(url);
	const method = (init && init.method) || "GET";
	captured.requests.push(method + " " + u.pathname);
	const body = init && init.body ? JSON.parse(String(init.body)) : null;
	if (method === "POST" && u.pathname === "/api/sync/register") {
		captured.register = (body && body.capabilities) || null;
		return json(201, { client_id: "qa-up3-standin-client", client_token: "qa-up3-standin-client-token", created_at: new Date().toISOString() });
	}
	if (method === "POST" && u.pathname === "/api/sync/heartbeat") {
		captured.heartbeat = (body && body.capabilities) || null;
		return json(200, { ok: true, server_time: new Date().toISOString() });
	}
	if (method === "GET" && u.pathname === "/api/sync/commands") return json(200, { commands: [] });
	if (method === "POST" && u.pathname === "/api/sync/events") {
		const list = Array.isArray(body && body.events) ? body.events : [];
		return json(200, { accepted: list.map((e) => e.id), rejected: [], duplicates: [] });
	}
	return json(404, { error: "not_found" });
};
const sync = await import(process.env.QA_C9_SYNC_MODULE);
const builder = sync.syncClientCapabilities();
await sync.runSyncTick({ hubConfig: {}, fetchImpl, config: { enabled: true, url: "http://qa-up3-standin-sync-server.invalid", token: "", intervalMs: 60000 }, log: () => {} });
process.stdout.write("QA-C9-RESULT " + JSON.stringify({
	builder: builder.commands,
	register: captured.register ? captured.register.commands : null,
	heartbeat: captured.heartbeat ? captured.heartbeat.commands : null,
	requests: captured.requests,
}) + "\n");
process.exit(0);
`;

const C9_SCRATCH = path.join(QA_HOME, `qa-up3-c9-scratch-${RUN}`);
const C9_TEST_PATTERN = "^sync executor: workflow\\.quota_recheck";
const C9_MAIN_TEST =
	"sync executor: workflow.quota_recheck while still over → rechecks with refresh, updates the wait and acks { resumed: false, quota_wait: <G5 waiting data> }";
const C9_WIRE_TEST_PREFIX = "sync executor: workflow.quota_recheck on the wire";

function scratchEnv() {
	const home = path.join(C9_SCRATCH, "home");
	const target = path.join(C9_SCRATCH, "target");
	for (const dir of [home, target, path.join(C9_SCRATCH, "awb"), path.join(C9_SCRATCH, "claude"), path.join(C9_SCRATCH, "codex")]) fs.mkdirSync(dir, { recursive: true });
	return {
		PATH: process.env.PATH ?? "",
		HOME: home,
		TARGET_HOME: target,
		AWB_HOME: path.join(C9_SCRATCH, "awb"),
		CLAUDE_CONFIG_DIR: path.join(C9_SCRATCH, "claude"),
		CODEX_HOME: path.join(C9_SCRATCH, "codex"),
	};
}

function removeScratch() {
	try {
		fs.rmSync(C9_SCRATCH, { recursive: true, force: true });
		return !fs.existsSync(C9_SCRATCH);
	} catch {
		return false;
	}
}

// --------------------------------------------------------------------------------
// The cases. Each one: [id, title, budget in seconds, fn].

/** Handed on between cases: C3 → C4 → C5 (one workflow), C6, and both to C8. */
const shared = { w3: null, s3: null, c3Wait: null, c4Wait: null, w6: null, s6: null, c6PausedWait: null, runStartedIso: null };

const CASES = [
	[
		"C1",
		"Settings API behind C1: enabled true / 90; PUT 85 reads back 85; 0 and 101 are refused (400) and not saved; restored to 90",
		25,
		async (ctx) => {
			const initial = expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET /api/settings/quota");
			ctx.details.initial = initial;
			check(initial?.enabled === true && initial?.thresholdPercent === 90, `initial settings ${excerpt(initial)}, expected enabled true / 90`);
			const saved = expectStatus(await api(ctx, "PUT", "/api/settings/quota", { enabled: true, thresholdPercent: 85 }), 200, "PUT thresholdPercent 85");
			check(saved?.enabled === true && saved?.thresholdPercent === 85, `PUT 85 → ${excerpt(saved)}`);
			const readBack = expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET after PUT 85");
			check(readBack?.enabled === true && readBack?.thresholdPercent === 85, `GET after PUT 85 → ${excerpt(readBack)}`);
			for (const bad of [0, 101]) {
				const res = await api(ctx, "PUT", "/api/settings/quota", { enabled: true, thresholdPercent: bad });
				check(res.status === 400 && res.json?.error === "invalid_quota_settings", `PUT ${bad}: ${res.status} ${excerpt(res.json)}, expected 400 invalid_quota_settings`);
			}
			const unchanged = expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET after the refused PUTs");
			check(unchanged?.thresholdPercent === 85, `a refused PUT changed the settings: ${excerpt(unchanged)}`);
			const restored = expectStatus(await api(ctx, "PUT", "/api/settings/quota", { enabled: true, thresholdPercent: 90 }), 200, "restore 90");
			check(restored?.enabled === true && restored?.thresholdPercent === 90, `restore → ${excerpt(restored)}`);
			const final = expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET after the restore");
			check(final?.enabled === true && final?.thresholdPercent === 90, `after the restore ${excerpt(final)}`);
		},
	],
	[
		"C3",
		"Wait (claude five_hour 95): quota_wait with runner, model, reason, the five_hour 95% window and its reset, threshold 90, since, next check, checks 1; listed with its next check; the deferred step is pending; nothing launched",
		30,
		async (ctx) => {
			await simulate(ctx, { claude: { five: 95, weekly: 10 } });
			const fiveReset = lastResets.claude.fiveReset;
			const workflow = await createWorkflow(ctx, "c3");
			const step = await addAgentStep(ctx, workflow.id);
			const t0 = Date.now();
			await start(ctx, workflow.id, [step.id]);
			const detail = await waitStatus(ctx, workflow.id, "quota_wait", 10_000);
			ctx.details.secondsToQuotaWait = (Date.now() - t0) / 1000;
			const qw = detail.workflow.quotaWait;
			check(sameKeys(qw, G3_KEYS), `quotaWait fields ${JSON.stringify(Object.keys(qw ?? {}).sort())}`);
			check(qw.runner === "claude", `runner ${qw.runner}`);
			check(qw.model === MODELS.claude, `model ${qw.model}, expected ${MODELS.claude}`);
			check(qw.stepId === step.id, `stepId ${qw.stepId}, expected ${step.id} (the step the UI labels "Waiting for quota")`);
			check(isDeepStrictEqual(qw.operation, EXEC_OPERATION), `operation ${excerpt(qw.operation)}`);
			check(typeof qw.reason === "string" && /five_hour/.test(qw.reason) && /95/.test(qw.reason), `reason ${excerpt(qw.reason)}`);
			check(qw.thresholdPercent === 90, `thresholdPercent ${qw.thresholdPercent}`);
			const windows = qw.blockingWindows.map((w) => [w.kind, w.scope, w.usedPercent]);
			check(isDeepStrictEqual(windows, [["five_hour", null, 95]]), `blockingWindows ${excerpt(windows)}`);
			const resetMs = Date.parse(qw.blockingWindows[0].resetsAt);
			check(Math.abs(resetMs - fiveReset * 1000) <= 1500, `five_hour resetsAt ${qw.blockingWindows[0].resetsAt}, simulated ${isoFromSeconds(fiveReset)}`);
			check(Math.abs(Date.parse(qw.nextCheckAt) - (resetMs + 60_000)) <= 1500, `nextCheckAt ${qw.nextCheckAt}, expected the reset + 60 s`);
			const since = Date.parse(qw.since);
			const last = Date.parse(qw.lastCheckAt);
			check(Number.isFinite(since) && Number.isFinite(last) && since <= last && Math.abs(Date.now() - since) < 60_000, `since ${qw.since}, lastCheckAt ${qw.lastCheckAt}`);
			check(qw.checks === 1 && qw.pausedByOperator === false, `checks ${qw.checks}, pausedByOperator ${qw.pausedByOperator}`);
			const s = detail.steps.find((x) => x.id === step.id);
			check(s?.status === "pending" && s?.startedAt === null, `deferred step ${s?.status}, startedAt ${s?.startedAt}`);
			const list = expectStatus(await api(ctx, "GET", "/api/workflows"), 200, "GET /api/workflows");
			const listed = (list?.workflows ?? []).find((w) => w.id === workflow.id);
			check(listed?.status === "quota_wait", `listed status ${listed?.status}`);
			check(listed.quotaWait?.nextCheckAt === qw.nextCheckAt, `listed quotaWait.nextCheckAt ${listed.quotaWait?.nextCheckAt}, detail ${qw.nextCheckAt} (the badge's "next check HH:MM")`);
			check(launches(step.id) === 0, `launches ${launches(step.id)}: something reached the broker`);
			shared.w3 = workflow;
			shared.s3 = step;
			shared.c3Wait = qw;
			ctx.details.workflowId = workflow.id;
			ctx.details.stepId = step.id;
			ctx.details.quotaWait = qw;
		},
	],
	[
		"C4",
		"Recheck now while still 95: resumed false, the same wait with checks +1 and a later last check, still quota_wait, nothing launched",
		25,
		async (ctx) => {
			check(shared.w3, "C3 did not leave a waiting workflow");
			const before = (await readWorkflow(ctx, shared.w3.id)).workflow.quotaWait;
			check(before, "no quotaWait before the recheck");
			await sleep(1100);
			const json = expectStatus(await recheck(ctx, shared.w3.id), 200, "POST …/quota-wait/recheck");
			check(json?.resumed === false, `resumed ${json?.resumed}`);
			const qw = json.quotaWait;
			check(sameKeys(qw, G3_KEYS), `quotaWait fields ${JSON.stringify(Object.keys(qw ?? {}).sort())}`);
			check(qw.id === before.id && qw.since === before.since, `a different wait: ${excerpt({ before: [before.id, before.since], after: [qw.id, qw.since] })}`);
			check(qw.checks === before.checks + 1, `checks ${qw.checks}, before ${before.checks}`);
			check(Date.parse(qw.lastCheckAt) > Date.parse(before.lastCheckAt), `lastCheckAt ${qw.lastCheckAt} not after ${before.lastCheckAt}`);
			check(isDeepStrictEqual(qw.blockingWindows.map((w) => [w.kind, w.usedPercent]), [["five_hour", 95]]), `blockingWindows ${excerpt(qw.blockingWindows)}`);
			const after = await readWorkflow(ctx, shared.w3.id);
			check(after.workflow.status === "quota_wait", `status ${after.workflow.status}`);
			check(isDeepStrictEqual(after.workflow.quotaWait, qw), `GET shows ${excerpt(after.workflow.quotaWait)}, the recheck answered ${excerpt(qw)}`);
			check(launches(shared.s3.id) === 0, `launches ${launches(shared.s3.id)}`);
			shared.c4Wait = qw;
			ctx.details.before = before;
			ctx.details.after = qw;
		},
	],
	[
		"C5",
		"Renewal (50): Recheck now resumes; quotaWait is null at once; the step runs once and the workflow completes; still one launch after a hub tick",
		200,
		async (ctx) => {
			check(shared.w3 && shared.c4Wait, "C3/C4 did not leave a waiting workflow");
			await simulate(ctx, { claude: { five: 50, weekly: 50 } });
			const t0 = Date.now();
			const json = expectStatus(await recheck(ctx, shared.w3.id), 200, "recheck after renewal");
			check(json?.resumed === true && json?.quotaWait === null, `recheck answered ${excerpt(json)}`);
			const right = await readWorkflow(ctx, shared.w3.id);
			check(right.workflow.quotaWait === null && right.workflow.status !== "quota_wait", `right after the recheck: ${right.workflow.status} ${excerpt(right.workflow.quotaWait)}`);
			const detail = await waitCompleted(ctx, shared.w3.id);
			check(detail.workflow.quotaWait === null, `quotaWait ${excerpt(detail.workflow.quotaWait)}`);
			const step = detail.steps.find((s) => s.id === shared.s3.id);
			check(step?.status === "done", `step ${step?.status}`);
			check(launches(shared.s3.id) === 1, `launches ${launches(shared.s3.id)}, expected 1`);
			// Let at least one hub tick (every 30 s) pass after the recheck: still one launch.
			const tickWait = 31_000 - (Date.now() - t0);
			if (tickWait > 0) await sleep(tickWait);
			check(launches(shared.s3.id) === 1, `launches after a tick ${launches(shared.s3.id)}, expected 1`);
			ctx.details.brokerJobs = brokerJobs(shared.s3.id);
			note(ctx, "result", step.result);
		},
	],
	[
		"C6",
		"Manual pause: paused with pausedByOperator; after renewal and two ticks nothing launched or rechecked; Resume runs it once",
		300,
		async (ctx) => {
			// The blocking window resets in 10 s, so the wait comes due (nextCheckAt) about 70 s in.
			await simulate(ctx, { claude: { five: 95, weekly: 10, fiveResetIn: 10 } });
			const workflow = await createWorkflow(ctx, "c6");
			const step = await addAgentStep(ctx, workflow.id);
			shared.w6 = workflow;
			shared.s6 = step;
			ctx.details.workflowId = workflow.id;
			ctx.details.stepId = step.id;
			await start(ctx, workflow.id, [step.id]);
			const waiting = await waitStatus(ctx, workflow.id, "quota_wait", 8_000);
			const nextCheckAt = Date.parse(waiting.workflow.quotaWait.nextCheckAt);
			const paused = expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/pause`, {}), 200, "pause");
			check(paused?.workflow?.status === "paused", `status after pause ${paused?.workflow?.status}`);
			const pw = paused.workflow.quotaWait;
			check(pw?.pausedByOperator === true, `pausedByOperator ${pw?.pausedByOperator}`);
			shared.c6PausedWait = pw;
			const list = expectStatus(await api(ctx, "GET", "/api/workflows"), 200, "GET /api/workflows");
			const listed = (list?.workflows ?? []).find((w) => w.id === workflow.id);
			check(listed?.status === "paused" && listed?.quotaWait?.pausedByOperator === true, `listed ${listed?.status} ${excerpt(listed?.quotaWait)}`);
			await simulate(ctx, { claude: { five: 20, weekly: 10 } });
			// Past nextCheckAt, then two more tick periods: an unpaused wait would have resumed by now.
			const until = nextCheckAt + 61_000;
			ctx.details.waitedForTicksSeconds = Math.max(0, Math.round((until - Date.now()) / 1000));
			while (Date.now() < until) {
				check(Date.now() < ctx.deadline, "case budget exhausted while waiting for the ticks");
				await sleep(Math.min(5_000, until - Date.now()));
				check(launches(step.id) === 0, "the paused wait was launched");
			}
			const still = await readWorkflow(ctx, workflow.id);
			const sw = still.workflow.quotaWait;
			check(still.workflow.status === "paused" && sw?.pausedByOperator === true, `after the ticks: ${still.workflow.status} ${excerpt(sw)}`);
			check(sw.checks === pw.checks && sw.lastCheckAt === pw.lastCheckAt, `the tick rechecked a paused wait: checks ${pw.checks} → ${sw.checks}, lastCheckAt ${pw.lastCheckAt} → ${sw.lastCheckAt}`);
			check(launches(step.id) === 0, `launches ${launches(step.id)} before Resume`);
			const resumed = expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [step.id] }), 200, "resume");
			check(resumed?.workflow?.quotaWait === null, `quotaWait after Resume ${excerpt(resumed?.workflow?.quotaWait)}`);
			await waitCompleted(ctx, workflow.id);
			check(launches(step.id) === 1, `launches ${launches(step.id)}, expected 1`);
			ctx.details.pausedWait = pw;
			ctx.details.brokerJobs = brokerJobs(step.id);
		},
	],
	[
		"C8a",
		"Queued workflow.quota_wait for C5's workflow: waiting → updated (checks 2) → cleared (resumed), one per change, the G5 shape and values",
		20,
		async (ctx) => {
			check(reporting.enabledForRun, `reporting was not on for the run: ${excerpt(reporting)}`);
			check(shared.w3 && shared.c3Wait && shared.c4Wait, "C3/C4 did not leave their waits to compare with");
			const events = queuedEventsOf([shared.w3.id]).filter((e) => e.kind === "workflow.quota_wait");
			ctx.details.events = events.map(eventSummary);
			for (const e of events) check(sameKeys(e.data, G5_KEYS), `event #${e.seq} fields ${JSON.stringify(Object.keys(e.data ?? {}).sort())}`);
			const seq = events.map((e) => [e.data.state, e.data.outcome, e.data.paused_by_operator]);
			check(
				isDeepStrictEqual(seq, [
					["waiting", null, false],
					["waiting", null, false],
					["cleared", "resumed", false],
				]),
				`sequence ${JSON.stringify(seq)}, expected waiting → waiting (updated) → cleared/resumed, exactly one per change`,
			);
			check(isDeepStrictEqual(events[0].data, toG5(shared.c3Wait, "waiting", null)), `the start event ${excerpt(events[0].data)} differs from C3's wait`);
			check(isDeepStrictEqual(events[1].data, toG5(shared.c4Wait, "waiting", null)), `the updated event ${excerpt(events[1].data)} differs from C4's recheck answer`);
			check(events[1].data.checks === 2 && events[1].data.last_check_at > events[0].data.last_check_at, `updated: checks ${events[1].data.checks}, last_check_at ${events[1].data.last_check_at}`);
			check(events[2].data.step_id === shared.s3.id && events[2].data.runner === "claude", `cleared ${excerpt(events[2].data)}`);
			ctx.details.startEvent = events[0].data;
		},
	],
	[
		"C8b",
		"Queued workflow.quota_wait for C6's workflow: waiting → paused update → resume update → cleared (resumed)",
		20,
		async (ctx) => {
			check(reporting.enabledForRun, `reporting was not on for the run: ${excerpt(reporting)}`);
			check(shared.w6 && shared.c6PausedWait, "C6 did not leave its paused wait to compare with");
			const events = queuedEventsOf([shared.w6.id]).filter((e) => e.kind === "workflow.quota_wait");
			ctx.details.events = events.map(eventSummary);
			for (const e of events) check(sameKeys(e.data, G5_KEYS), `event #${e.seq} fields ${JSON.stringify(Object.keys(e.data ?? {}).sort())}`);
			const seq = events.map((e) => [e.data.state, e.data.outcome, e.data.paused_by_operator]);
			check(
				isDeepStrictEqual(seq, [
					["waiting", null, false],
					["waiting", null, true],
					["waiting", null, false],
					["cleared", "resumed", false],
				]),
				`sequence ${JSON.stringify(seq)}, expected waiting → paused → resumed (waiting) → cleared/resumed`,
			);
			check(isDeepStrictEqual(events[1].data, toG5(shared.c6PausedWait, "waiting", null)), `the paused update ${excerpt(events[1].data)} differs from the pause answer`);
			check(events[1].data.checks === events[0].data.checks, `a pause counted as a check: ${events[0].data.checks} → ${events[1].data.checks}`);
		},
	],
	[
		"C8c",
		"Queued workflow.plan: quota_wait is the waiting G5 object at the start, the recheck and the pause, and null after each wait",
		20,
		async (ctx) => {
			check(reporting.enabledForRun, `reporting was not on for the run: ${excerpt(reporting)}`);
			check(shared.w3 && shared.w6, "C3–C6 did not leave their workflows");
			const rows3 = queuedEventsOf([shared.w3.id]);
			const rows6 = queuedEventsOf([shared.w6.id]);
			const plans3 = rows3.filter((r) => r.kind === "workflow.plan");
			const plans6 = rows6.filter((r) => r.kind === "workflow.plan");
			const events3 = rows3.filter((r) => r.kind === "workflow.quota_wait");
			const events6 = rows6.filter((r) => r.kind === "workflow.quota_wait");
			ctx.details.plansC5 = plans3.map(planSummary);
			ctx.details.plansC6 = plans6.map(planSummary);
			checkPlans("C5's workflow", plans3, events3);
			checkPlans("C6's workflow", plans6, events6);
			const hasPlanEqualTo = (plans, data) => plans.some((p) => isDeepStrictEqual(p.data.quota_wait, data));
			check(events3.length >= 2, `C5's workflow has ${events3.length} quota_wait events`);
			check(hasPlanEqualTo(plans3, events3[0].data), "no plan carries the wait as it started (the same object as the start event)");
			check(hasPlanEqualTo(plans3, events3[1].data), "no plan carries the wait as C4's recheck updated it");
			const pausedEvent = events6.find((e) => e.data?.paused_by_operator === true);
			check(pausedEvent, "C6's workflow has no paused event");
			const pausedPlan = plans6.find((p) => isDeepStrictEqual(p.data.quota_wait, pausedEvent.data));
			check(pausedPlan?.data.status === "paused", `the paused wait's plan: ${excerpt(pausedPlan ? planSummary(pausedPlan) : "none")}`);
			const firstWaiting3 = plans3.findIndex((p) => p.data.quota_wait !== null);
			check(firstWaiting3 > 0 && plans3.slice(0, firstWaiting3).every((p) => p.data.quota_wait === null), "the plans before the wait are not null");
		},
	],
	[
		"C8d",
		"No queued payload of the QA workflows, and no queued quota_wait or plan payload of the run, carries a token, email, account id or credential path",
		20,
		async (ctx) => {
			check(reporting.enabledForRun, `reporting was not on for the run: ${excerpt(reporting)}`);
			check(shared.w3 && shared.w6 && shared.runStartedIso, "C3–C6 did not leave their workflows");
			const ours = queuedEventsOf([shared.w3.id, shared.w6.id]);
			const quotaAndPlans = queuedQuotaAndPlanSince(shared.runStartedIso);
			ctx.details.scanned = { rowsOfQaWorkflows: ours.length, kinds: [...new Set(ours.map((r) => r.kind))].sort(), quotaWaitAndPlanRowsOfRun: quotaAndPlans.length };
			check(ours.length > 0 && quotaAndPlans.length > 0, "nothing was queued to scan");
			const problems = [];
			for (const row of ours) {
				const hits = secretHits(row.text);
				if (hits.length) problems.push(`#${row.seq} ${row.kind}: ${hits.join(", ")}`);
			}
			for (const row of quotaAndPlans) {
				const hits = secretHits(row.text);
				const keys = [...deepKeys(row.data)].filter((k) => SECRET_KEY.test(k));
				if (keys.length) hits.push(`key(s) ${keys.join(", ")}`);
				if (EMAIL.test(row.text)) hits.push("an email address");
				if (hits.length) problems.push(`#${row.seq} ${row.kind}: ${hits.join(", ")}`);
			}
			check(problems.length === 0, `${problems.length} payload(s) carry a secret: ${redact(problems.slice(0, 5).join("; "))}`);
		},
	],
	[
		"C9a",
		"Advertised capabilities list workflow.quota_recheck: syncClientCapabilities() and the register and heartbeat bodies sent to a stand-in server",
		60,
		async (ctx) => {
			const env = { ...scratchEnv(), QA_C9_SYNC_MODULE: pathToFileURL(SYNC_MODULE).href };
			const out = await runChild(process.execPath, ["--input-type=module", "--eval", C9_CHILD], { cwd: HUB_DIR, env, timeoutMs: 45_000 });
			const line = out.stdout.split("\n").find((l) => l.startsWith("QA-C9-RESULT "));
			check(out.code === 0 && line, `the capability probe exited ${out.code}${out.timedOut ? " (timed out)" : ""}: ${excerpt(out.stderr.slice(-400), 400)}`);
			const result = parseJson(line.slice("QA-C9-RESULT ".length));
			check(result, "the capability probe printed no JSON");
			ctx.details.probe = { module: path.relative(TARGET_DIR, SYNC_MODULE), requests: result.requests, builderCount: result.builder?.length, scratchTargetHome: env.TARGET_HOME };
			ctx.details.commands = result.register;
			for (const [where, list] of [["syncClientCapabilities().commands", result.builder], ["register body capabilities.commands", result.register], ["heartbeat body capabilities.commands", result.heartbeat]]) {
				check(Array.isArray(list), `${where}: not sent`);
				check(list.includes("workflow.quota_recheck"), `${where} has no workflow.quota_recheck: ${excerpt(list)}`);
				check(list.includes("workflow.resume"), `${where} has no workflow.resume`);
			}
			check(result.requests.includes("POST /api/sync/register") && result.requests.includes("POST /api/sync/heartbeat"), `requests ${excerpt(result.requests)}`);
		},
	],
	[
		"C9b",
		"The sync-executor unit tests for workflow.quota_recheck pass (hub/quota-wait-sync.test.ts, cited by name)",
		120,
		async (ctx) => {
			const env = scratchEnv();
			const args = ["--test", "--test-reporter=tap", "--import", "./test-setup.ts", `--test-name-pattern=${C9_TEST_PATTERN}`, SYNC_TEST_FILE];
			const out = await runChild(process.execPath, args, { cwd: HUB_DIR, env, timeoutMs: 110_000 });
			const passed = [];
			const failed = [];
			for (const raw of out.stdout.split("\n")) {
				const m = /^\s*(not ok|ok) \d+ - (.+?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/.exec(raw);
				if (!m || m[3]) continue;
				(m[1] === "ok" ? passed : failed).push(m[2]);
			}
			const summary = Object.fromEntries([...out.stdout.matchAll(/^# (tests|pass|fail|skipped) (\d+)$/gm)].map((m) => [m[1], Number(m[2])]));
			ctx.details.command = `cd hub && node ${args.join(" ")}`;
			ctx.details.summary = summary;
			ctx.details.testNames = passed;
			ctx.details.failedTests = failed;
			check(out.code === 0 && !out.timedOut, `the test run exited ${out.code}${out.timedOut ? " (timed out)" : ""}: ${excerpt(out.stdout.slice(-400) || out.stderr.slice(-400), 400)}`);
			check(failed.length === 0 && summary.fail === 0, `failing: ${excerpt(failed)}`);
			check(passed.includes(C9_MAIN_TEST), `the main command test did not pass: "${C9_MAIN_TEST}"`);
			check(passed.some((n) => n.startsWith(C9_WIRE_TEST_PREFIX)), `the on-the-wire test did not pass ("${C9_WIRE_TEST_PREFIX} …")`);
			check(passed.length >= 8, `only ${passed.length} workflow.quota_recheck tests passed (8 expected)`);
		},
	],
	[
		"C10a",
		"MCP recheck_quota_wait on a waiting QA- workflow returns the same JSON as POST …/quota-wait/recheck",
		60,
		async (ctx) => {
			ctx.deleteAtEnd = true;
			await simulate(ctx, { claude: { five: 95, weekly: 10 } });
			const workflow = await createWorkflow(ctx, "c10");
			const step = await addAgentStep(ctx, workflow.id);
			await start(ctx, workflow.id, [step.id]);
			await waitStatus(ctx, workflow.id, "quota_wait", 10_000);
			const mcp = await openMcp(ctx);
			try {
				await sleep(1100);
				const http = expectStatus(await recheck(ctx, workflow.id), 200, "HTTP recheck");
				check(http?.resumed === false && http?.quotaWait, `HTTP recheck answered ${excerpt(http)}`);
				await sleep(1100);
				const tool = await callTool(ctx, mcp, "recheck_quota_wait", { workflowId: workflow.id });
				check(!tool.isError, `recheck_quota_wait returned a tool error: ${excerpt(tool.text)}`);
				const viaMcp = tool.json;
				check(viaMcp && typeof viaMcp === "object", `recheck_quota_wait returned no JSON: ${excerpt(tool.text)}`);
				check(JSON.stringify(Object.keys(viaMcp).sort()) === JSON.stringify(Object.keys(http).sort()), `keys ${JSON.stringify(Object.keys(viaMcp))} vs the route's ${JSON.stringify(Object.keys(http))}`);
				check(viaMcp.resumed === false && sameKeys(viaMcp.quotaWait, G3_KEYS), `MCP answered ${excerpt(viaMcp)}`);
				check(viaMcp.quotaWait.id === http.quotaWait.id && viaMcp.quotaWait.checks === http.quotaWait.checks + 1, `checks ${http.quotaWait.checks} → ${viaMcp.quotaWait.checks} (same wait ${viaMcp.quotaWait.id === http.quotaWait.id})`);
				const stable = ({ lastCheckAt, nextCheckAt, checks, ...rest }) => rest;
				check(isDeepStrictEqual(stable(viaMcp.quotaWait), stable(http.quotaWait)), `besides the check fields the answers differ: ${excerpt({ mcp: stable(viaMcp.quotaWait), http: stable(http.quotaWait) }, 500)}`);
				const now = (await readWorkflow(ctx, workflow.id)).workflow;
				check(isDeepStrictEqual(viaMcp.quotaWait, now.quotaWait), `the MCP answer ${excerpt(viaMcp.quotaWait)} is not the wait the route now shows ${excerpt(now.quotaWait)}`);
				const got = await callTool(ctx, mcp, "get_workflow", { workflowId: workflow.id });
				check(!got.isError && isDeepStrictEqual(got.json?.workflow?.quotaWait, now.quotaWait), `get_workflow quotaWait ${excerpt(got.json?.workflow?.quotaWait)}`);
				check(launches(step.id) === 0, `launches ${launches(step.id)}`);
				ctx.details.http = http;
				ctx.details.mcp = viaMcp;
			} finally {
				mcp.stop();
			}
		},
	],
	[
		"C10b",
		"MCP recheck_quota_wait on a workflow without a wait reports the route's 409 no_quota_wait as a tool error",
		40,
		async (ctx) => {
			ctx.deleteAtEnd = true;
			const workflow = await createWorkflow(ctx, "c10-idle");
			await addAgentStep(ctx, workflow.id);
			const http = await recheck(ctx, workflow.id);
			check(http.status === 409 && http.json?.error === "no_quota_wait", `HTTP recheck answered ${http.status} ${excerpt(http.json)}, expected 409 no_quota_wait`);
			const mcp = await openMcp(ctx);
			try {
				const tool = await callTool(ctx, mcp, "recheck_quota_wait", { workflowId: workflow.id });
				check(tool.isError, `recheck_quota_wait did not report an error: ${excerpt(tool.text)}`);
				check(tool.json?.error === "hub_error", `tool error ${excerpt(tool.json)}`);
				const inner = typeof tool.json?.message === "string" ? parseJson(tool.json.message) : undefined;
				check(isDeepStrictEqual(inner, http.json), `the tool error carries ${excerpt(tool.json?.message)}, the route answered ${excerpt(http.json)}`);
				ctx.details.http = { status: http.status, body: http.json };
				ctx.details.mcp = tool.json;
			} finally {
				mcp.stop();
			}
		},
	],
];

// --------------------------------------------------------------------------------
// Runner.

const RUN_BUDGET_MS = 18 * 60_000;
const results = {};
const runStarted = Date.now();
const createdEverywhere = new Set();

async function runCase(id, title, budgetSeconds, fn) {
	const t0 = Date.now();
	const deadline = Math.min(t0 + budgetSeconds * 1000, runStarted + RUN_BUDGET_MS);
	const ctx = newContext(id, deadline);
	process.stderr.write(`… ${id} ${title}\n`);
	let pass = false;
	let reason = null;
	try {
		check(Date.now() < runStarted + RUN_BUDGET_MS, `the run's ${RUN_BUDGET_MS / 60_000}-minute budget is exhausted`);
		await fn(ctx);
		pass = true;
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	for (const w of ctx.created.workflows) createdEverywhere.add(w);
	// C3–C6 keep their workflows for C8 (the final cleanup deletes them); C10 deletes its own.
	if (ctx.deleteAtEnd) await deleteWorkflows(ctx, ctx.created.workflows);
	results[id] = {
		id,
		title,
		result: pass ? "pass" : "fail",
		reason: reason ? redact(reason) : null,
		durationMs: Date.now() - t0,
		budgetSeconds,
		requests: ctx.requests,
		excerpts: ctx.excerpts,
		details: JSON.parse(redact(JSON.stringify(ctx.details))),
	};
	process.stderr.write(redact(`${pass ? "✔" : "✖"} ${id} (${Math.round((Date.now() - t0) / 1000)}s)${reason ? `: ${reason}` : ""}\n`));
}

async function gitHead() {
	const out = await runChild("git", ["-C", TARGET_DIR, "rev-parse", "--abbrev-ref", "HEAD"], { cwd: TARGET_DIR, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 10_000 });
	const sha = await runChild("git", ["-C", TARGET_DIR, "rev-parse", "--short", "HEAD"], { cwd: TARGET_DIR, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 10_000 });
	return { branch: out.code === 0 ? out.stdout.trim() : null, sha: sha.code === 0 ? sha.stdout.trim() : null };
}

function writeResults(extra = {}) {
	const ordered = CASES.map(([id, title]) => results[id] ?? { id, title, result: "fail", reason: "did not run", requests: [], excerpts: [], details: {} });
	const report = {
		generatedAt: iso(),
		hub: BASE_URL,
		qaHome: QA_HOME,
		hubDatabase: `${HUB_DB} (read only: report_events)`,
		broker: "the throwaway awb broker; jobs read from $QA_HOME/awb/events.db (read only)",
		launchMeasure: "rows of the throwaway broker's events table whose body jobId is the step id (one per accepted agent launch)",
		workdir: WORKDIR,
		simulationFile: SIM_FILE,
		simulationTimings: SIM_TIMINGS,
		models: MODELS,
		targetDir: TARGET_DIR,
		run: RUN,
		reporting,
		planned: ordered.length,
		passed: ordered.filter((r) => r.result === "pass").length,
		failed: ordered.filter((r) => r.result !== "pass").length,
		cases: ordered,
		...extra,
	};
	fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(report, null, 2))}\n`);
	return ordered;
}

/** Every QA- workflow and Target on the throwaway hub (archived ones too). */
async function deleteQaRecords(ctx) {
	const out = { workflows: 0, targets: 0, failed: [] };
	const list = await api(ctx, "GET", "/api/workflows?archived=include");
	for (const w of (list.json?.workflows ?? []).filter((w) => typeof w.name === "string" && w.name.startsWith(CLEANUP_PREFIX))) {
		const res = await api(ctx, "DELETE", `/api/workflows/${w.id}`);
		if (res.status === 200) out.workflows++;
		else out.failed.push(`workflow ${w.id}: HTTP ${res.status}`);
	}
	const targets = await api(ctx, "GET", "/api/targets?archived=include");
	for (const t of (targets.json?.targets ?? []).filter((t) => typeof t.name === "string" && t.name.startsWith(CLEANUP_PREFIX))) {
		const res = await api(ctx, "DELETE", `/api/targets/${t.id}`);
		if (res.status === 200) out.targets++;
		else out.failed.push(`target ${t.id}: HTTP ${res.status}`);
	}
	return out;
}

async function remainingQaRecords(ctx) {
	const list = await api(ctx, "GET", "/api/workflows?archived=include");
	const targets = await api(ctx, "GET", "/api/targets?archived=include");
	const isQa = (x) => typeof x?.name === "string" && x.name.startsWith(CLEANUP_PREFIX);
	return { workflows: (list.json?.workflows ?? []).filter(isQa).length, targets: (targets.json?.targets ?? []).filter(isQa).length };
}

async function restoreQuotaSettings(ctx) {
	const res = await api(ctx, "PUT", "/api/settings/quota", { enabled: true, thresholdPercent: 90 });
	return res.status === 200 && res.json?.enabled === true && res.json?.thresholdPercent === 90;
}

async function cleanup(ctx) {
	const out = {};
	await deleteWorkflows(ctx, [...createdEverywhere]);
	out.qaRecordsDeleted = await deleteQaRecords(ctx);
	out.qaRecordsLeft = await remainingQaRecords(ctx);
	out.quotaSettingsRestored = await restoreQuotaSettings(ctx);
	out.reportingChanged = reporting.changed;
	out.reportingRestored = await restoreReporting(ctx);
	out.simulationFileRemoved = removeSimulation();
	out.simulationFileLeft = fs.existsSync(SIM_FILE);
	out.scratchRemoved = removeScratch();
	return out;
}

async function main() {
	const t0 = Date.now();
	shared.runStartedIso = iso();
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) })
		.then((r) => r.status)
		.catch(() => 0);
	if (health !== 200) process.stderr.write(`the QA hub at ${BASE_URL} does not answer /health (${health})\n`);
	const setupCtx = newContext("setup", Date.now() + 60_000);
	const cleanupCtx = newContext("cleanup", Date.now() + RUN_BUDGET_MS);
	let preclean = null;
	let finalCleanup = null;
	let setupError = null;
	let head = null;
	try {
		try {
			head = await gitHead();
			// A rerun starts clean: an interrupted earlier run may have left the file, records or settings.
			preclean = {
				simulationFileRemoved: removeSimulation(),
				scratchRemoved: removeScratch(),
				records: await deleteQaRecords(setupCtx),
				quotaSettingsRestored: await restoreQuotaSettings(setupCtx),
			};
			check(preclean.quotaSettingsRestored, "could not put the quota settings back to enabled true / 90 before the cases");
			fs.mkdirSync(WORKDIR, { recursive: true });
			await pickModels(setupCtx);
			await simulate(null, {});
			try {
				await enableReportingIfNeeded(setupCtx);
			} catch (err) {
				// Only the C8 checks need queued events: they fail with this reason, the other cases still run.
				reporting.error = redact(err instanceof CaseFailure ? err.message : String(err?.stack ?? err));
				process.stderr.write(`could not turn reporting on: ${reporting.error}\n`);
			}
		} catch (err) {
			setupError = redact(err instanceof CaseFailure ? err.message : String(err?.stack ?? err));
			process.stderr.write(`setup failed: ${setupError}\n`);
		}
		for (const [id, title, budget, fn] of CASES) {
			await runCase(id, title, budget, setupError ? async () => check(false, `setup failed: ${setupError}`) : fn);
		}
	} finally {
		try {
			finalCleanup = await cleanup(cleanupCtx);
		} catch (err) {
			finalCleanup = { error: redact(String(err)) };
			removeSimulation();
			removeScratch();
		}
	}
	const ordered = writeResults({
		durationMs: Date.now() - t0,
		health,
		git: head,
		setupError,
		preclean,
		cleanup: finalCleanup,
		setup: { requests: setupCtx.requests, details: setupCtx.details },
		cleanupRequests: cleanupCtx.requests,
	});
	for (const r of ordered) process.stdout.write(redact(r.result === "pass" ? `PASS ${r.id} ${r.title}\n` : `FAIL ${r.id} ${r.title}: ${r.reason}\n`));
	const passed = ordered.filter((r) => r.result === "pass").length;
	const failed = ordered.length - passed;
	process.stdout.write(`QA SUMMARY planned=${ordered.length} passed=${passed} failed=${failed}\n`);
	process.stdout.write(`details: ${RESULTS_FILE}\n`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
	try {
		removeSimulation();
		removeScratch();
	} catch {}
	try {
		await restoreReporting(null);
	} catch {}
	try {
		writeResults({ fatal: redact(String(err?.stack ?? err)) });
	} catch {}
	process.stderr.write(redact(`fatal: ${String(err?.stack ?? err)}\n`));
	process.stdout.write(`QA SUMMARY planned=${CASES.length} passed=0 failed=${CASES.length}\n`);
	process.exit(1);
});

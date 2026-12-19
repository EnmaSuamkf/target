#!/usr/bin/env node
/**
 * Usage protection M2 — QA script cases C1–C12 (workflow "Usage protection M2
 * 1/1 · target"): the dispatch gate above the quota threshold, `quota_wait`,
 * and the automatic resume, on the throwaway hub with simulated quota readings
 * and REAL trivial agent runs.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline,
 * which runs this script with these variables exported:
 *   QA_BASE_URL    the throwaway hub, e.g. http://127.0.0.1:8993
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken), $QA_HOME/target/config.json
 *   QA_HOME        /tmp/target-qa-<port> (the hub's TARGET_HOME is $QA_HOME/target,
 *                  the broker's AWB_HOME is $QA_HOME/awb, the workdir is $QA_HOME/work)
 *   QA_TARGET_DIR  the Target repository (optional; recorded only)
 * By hand, after the stack is up:
 *   QA_BASE_URL=http://127.0.0.1:8993 QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json \
 *   QA_HOME=/tmp/target-qa-8993 node QA/usage-protection-m2/api-cases.mjs
 *
 * Safety: refuses to run (exit 2, before any request) when one of the three
 * variables is missing, when the hub is the live one (port 8893) or the live
 * broker's (8890), when the config is under the real ~/.target, when QA_HOME is
 * inside the real HOME, or when QA_HUB_CONFIG is not $QA_HOME/target/config.json
 * (the simulation file must land in the TARGET_HOME of the hub under test).
 * The admin token is read from that config and never reaches stdout or the
 * results file; neither does the QA account's password, its recovery token or
 * its session cookie.
 *
 * Simulated limits, and only those: every case writes
 * `$QA_HOME/target/quota-simulation.json` (docs/quota.md) with BOTH runners
 * simulated — no real account is ever read — and shortened timings (TTL 1 s,
 * stale limit 3 s, timeout 1.5 s), so a change is seen within a second and a
 * recheck (which always reads with refresh) sees it at once. The file is
 * deleted before the cases and again at the end. Blocking windows reset 2 h
 * after they are written (C7: 8 s, so that its wait comes due while paused).
 *
 * Real agent runs: every agent step is the trivial "Reply exactly QA-OK" (no
 * tools, no subagent), on the throwaway broker (8994), in $QA_HOME/work, with
 * permission mode auto, on the cheapest claude model the throwaway hub lists
 * in GET /api/runners?models=1 (a haiku one when listed) and, in C9, a codex
 * model it lists.
 *
 * HOW A LAUNCH IS COUNTED (C2, C3, C5–C9, C11): the throwaway broker's own job
 * list — the rows of `$QA_HOME/awb/events.db` (table `events`) whose JSON body
 * carries `jobId` = the step's id. The broker writes one row for every POST it
 * accepts on a hook, i.e. for every agent launch of that step (exec, judge,
 * retry, branch agent), and none for anything else (a pipeline never reaches
 * it). Read only, with node:sqlite; the bodies are never printed. `consumer`
 * (`spawn:claude` / `spawn:codex`) tells which agent ran it.
 *
 * Records: everything it creates is named `QA-UP2-…` (workflows, the Target,
 * its milestone) or `QA-echo` (the C11 pipeline), and is deleted at the end of
 * its case and again in the final cleanup (which also removes leftovers of an
 * interrupted run). C11 needs a browser-session caller to save and approve the
 * pipeline: on the THROWAWAY hub only it creates the QA account through
 * POST /api/auth/setup (display name `QA-UP2 operator`, a random password kept
 * only in $QA_HOME/target/qa-up2-account.json, mode 0600, for a rerun on the
 * same stack) or logs in with that stored password, and logs the session out at
 * the end. The quota settings are restored to their defaults (enabled true,
 * threshold 90) at the end.
 *
 * Time: every case has its own deadline and every wait is a bounded poll; the
 * deadlines add up to under 24 minutes, and a run that reaches 24 minutes
 * fails the cases still to run instead of going on.
 *
 * Output: `PASS Cn <title>` or `FAIL Cn <title>: <reason>` per case, then
 * `QA SUMMARY planned=12 passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (method, path, status, short excerpts without secrets) go to
 * QA/usage-protection-m2/api-results.json next to this file.
 *
 * Plain Node >= 24, built-ins only.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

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
const TARGET_DIR = process.env.QA_TARGET_DIR ? path.resolve(process.env.QA_TARGET_DIR) : null;
const QA_TARGET_HOME = path.join(QA_HOME, "target");
const SIM_FILE = path.join(QA_TARGET_HOME, "quota-simulation.json");
const ACCOUNT_FILE = path.join(QA_TARGET_HOME, "qa-up2-account.json");
const AWB_DB = path.join(QA_HOME, "awb", "events.db");
const WORKDIR = path.join(QA_HOME, "work");
const HUB_LOG = `/tmp/target-serve/${HUB_PORT}.log`;
{
	const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
	if (inside(HUB_CONFIG, REAL_TARGET)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (QA_HOME === path.parse(QA_HOME).root) refuse("QA_HOME must not be the filesystem root");
	if (HUB_CONFIG !== path.join(QA_TARGET_HOME, "config.json")) {
		refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) must be $QA_HOME/target/config.json, the TARGET_HOME the simulation file is written to`);
	}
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
const PREFIX = "QA-UP2-";
/** Fake credential material carried in the simulation: never in a response or log line (C10). */
const FAKE = {
	accessToken: `QA-SECRET-${RUN}-access-token`,
	email: "qa-user@example.invalid",
	accountId: `QA-ACCOUNT-ID-${RUN}`,
};
const LEAK_MARKERS = ["QA-SECRET-", "qa-user@example.invalid", "QA-ACCOUNT-ID-"];
/** Secrets learned at run time (session cookie, QA password, recovery token). */
const runtimeSecrets = new Set();

function redact(text) {
	let out = String(text).split(ADMIN_TOKEN).join("[REDACTED]");
	for (const secret of runtimeSecrets) if (secret) out = out.split(secret).join("[REDACTED]");
	return out
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]")
		.replace(/target_session=[^;\s"]+/g, "target_session=[REDACTED]")
		.replace(/token=[A-Za-z0-9]{16,}/g, "token=[REDACTED]")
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
	return { id, deadline, requests: [], excerpts: [], details: {}, created: { workflows: [], targets: [] } };
}

function note(ctx, label, value) {
	ctx.excerpts.push({ label, value: excerpt(value) });
}

/**
 * One HTTP call to the QA hub, logged on the case context (method, path,
 * status, duration, a short excerpt; never a secret). `auth`: "admin" (the
 * bearer token), "none", or { cookie } for the C11 browser session.
 */
async function api(ctx, method, urlPath, body, { auth = "admin", raw = false } = {}) {
	const headers = { accept: "application/json" };
	if (auth === "admin") headers.authorization = `Bearer ${ADMIN_TOKEN}`;
	else if (auth && typeof auth === "object" && auth.cookie) headers.cookie = auth.cookie;
	const hasBody = method !== "GET" && method !== "DELETE";
	if (hasBody) headers["content-type"] = "application/json";
	let status = 0;
	let json = null;
	let text = "";
	let setCookies = [];
	const started = Date.now();
	try {
		const res = await fetch(`${BASE_URL}${urlPath}`, {
			method,
			headers,
			...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
			signal: AbortSignal.timeout(30_000),
		});
		status = res.status;
		setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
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
			auth: auth === "admin" ? "admin" : auth === "none" ? "none" : "session",
			body: raw ? "[not recorded]" : excerpt(body ?? null, 200),
			status,
			ms: Date.now() - started,
			excerpt: raw ? "[not recorded]" : excerpt(json ?? text, 240),
		});
	}
	return { status, json, text, setCookies };
}

function expectStatus(res, expected, what) {
	check(res.status === expected, `${what}: expected HTTP ${expected}, got ${res.status} ${excerpt(res.json ?? res.text, 300)}`);
	return res.json;
}

/** Polls `probe` until it returns a truthy value or the case deadline (or `timeoutMs`) passes. */
async function waitFor(ctx, what, probe, { timeoutMs = 60_000, intervalMs = 1000 } = {}) {
	const deadline = Math.min(ctx.deadline, Date.now() + timeoutMs);
	let last;
	for (;;) {
		last = await probe();
		if (last) return last;
		if (Date.now() >= deadline) throw new CaseFailure(`timed out waiting: ${what}`);
		await sleep(intervalMs);
	}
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

/** A provider-shaped Claude usage body (limits[] rows plus the older fields). */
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
	const snapshot = {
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
	};
	return {
		ordinaryUsageAllowed: true,
		rateLimits: snapshot,
		rateLimitsByLimitId: null,
		rateLimitResetCredits: null,
		accountId: FAKE.accountId,
		rateLimitUpsell: null,
	};
}

/**
 * A runner's simulated state: `{ five, weekly }` usage in percent (resets 2 h
 * and 3 days ahead unless `fiveResetIn` / `weeklyResetIn` say otherwise, in
 * seconds), or `{ failure }` with its own account so no earlier good reading
 * can be served stale.
 */
function runnerEntry(runner, state) {
	const base = { credentials: { ...FAKE }, plan: runner === "claude" ? "max" : "plus" };
	if (state.failure) return { ...base, accountId: `QA-account-${runner}-${state.failure}`, failure: state.failure };
	const t = nowSeconds();
	const resets = { fiveReset: t + (state.fiveResetIn ?? 2 * 3600), weeklyReset: t + (state.weeklyResetIn ?? 3 * 86400) };
	const usage = { five: state.five, weekly: state.weekly, ...resets };
	return {
		...base,
		accountId: "QA-account-A",
		answer: runner === "claude" ? claudeAnswer(usage) : codexAnswer(usage),
	};
}

/** The simulation now in force (for the results file, without answers or credentials). */
let simulated = { claude: null, codex: null };

/**
 * Writes the simulation file atomically, both runners always named, then reads
 * both with `?refresh=1` so the hub's cache holds the new values at once (a
 * launch right after it must not be served the previous case's reading).
 */
async function simulate(ctx, { claude = { five: 10, weekly: 10 }, codex = { five: 10, weekly: 10 } } = {}) {
	const file = { ...SIM_TIMINGS, claude: runnerEntry("claude", claude), codex: runnerEntry("codex", codex) };
	const tmp = `${SIM_FILE}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, SIM_FILE);
	simulated = { claude, codex };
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

let MODELS = { claude: null, codex: null };

async function pickModels(ctx) {
	const json = expectStatus(await api(ctx, "GET", "/api/runners?models=1"), 200, "GET /api/runners?models=1");
	const runners = Array.isArray(json?.runners) ? json.runners : [];
	const modelsOf = (id) => (runners.find((r) => r.id === id)?.models ?? []).map((m) => m.id).filter((m) => typeof m === "string");
	const claude = modelsOf("claude");
	const codex = modelsOf("codex");
	MODELS = {
		claude: claude.find((m) => /haiku/i.test(m)) ?? claude.find((m) => /sonnet/i.test(m)) ?? claude[0] ?? null,
		codex: codex.find((m) => /mini/i.test(m)) ?? codex[0] ?? null,
	};
	ctx.details.models = { ...MODELS, claudeListed: claude, codexListed: codex };
	return MODELS;
}

async function createWorkflow(ctx, label, runner = "claude") {
	const model = MODELS[runner];
	check(model, `the throwaway hub lists no ${runner} model in GET /api/runners?models=1`);
	const body = { name: `${PREFIX}${label}-${RUN}`, workdir: WORKDIR, runner, model, permissionMode: "auto" };
	const json = expectStatus(await api(ctx, "POST", "/api/workflows", body), 200, `create ${body.name}`);
	check(json?.workflow?.id, `create ${body.name}: no workflow in the answer`);
	ctx.created.workflows.push(json.workflow.id);
	return json.workflow;
}

/** A trivial agent step: "Reply exactly QA-OK", no tools, no subagent. */
async function addAgentStep(ctx, workflowId, extra = {}) {
	const body = { description: "Reply exactly QA-OK", useSubagent: false, ...extra };
	const json = expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/steps`, body), 200, "add a step");
	check(json?.step?.id, "add a step: no step in the answer");
	return json.step;
}

async function readWorkflow(ctx, workflowId) {
	const json = expectStatus(await api(ctx, "GET", `/api/workflows/${workflowId}`), 200, `GET /api/workflows/${workflowId}`);
	return { workflow: json.workflow, steps: (json.steps ?? []).filter((s) => s.kind !== "context") };
}

async function readStep(ctx, workflowId, stepId) {
	const { workflow, steps } = await readWorkflow(ctx, workflowId);
	const step = steps.find((s) => s.id === stepId);
	check(step, `step ${stepId} is not in workflow ${workflowId}`);
	return { workflow, step };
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

/** Waits for a real agent run to finish: the workflow completes (and never shows quota_wait on the way when `neverWait`). */
async function waitCompleted(ctx, workflowId, { timeoutMs = 150_000, neverWait = false } = {}) {
	const seen = new Set();
	const detail = await waitStatus(ctx, workflowId, "completed", timeoutMs, seen);
	ctx.details.statusesSeen = [...seen];
	if (neverWait) check(!seen.has("quota_wait"), `the workflow went through quota_wait: ${[...seen].join(", ")}`);
	check(!seen.has("failed"), `the workflow failed on the way: ${[...seen].join(", ")}`);
	return detail;
}

const G3_KEYS = ["id", "runner", "model", "accountKey", "stepId", "operation", "reason", "thresholdPercent", "blockingWindows", "since", "lastCheckAt", "nextCheckAt", "checks", "pausedByOperator"].sort();

function checkQuotaWait(qw, expected, what) {
	check(qw && typeof qw === "object", `${what}: no quotaWait`);
	check(JSON.stringify(Object.keys(qw).sort()) === JSON.stringify(G3_KEYS), `${what}: quotaWait fields ${JSON.stringify(Object.keys(qw).sort())}`);
	if (expected.runner) check(qw.runner === expected.runner, `${what}: runner ${qw.runner}, expected ${expected.runner}`);
	if (expected.stepId) check(qw.stepId === expected.stepId, `${what}: stepId ${qw.stepId}, expected ${expected.stepId}`);
	if (expected.operation) {
		check(JSON.stringify(qw.operation) === JSON.stringify(expected.operation), `${what}: operation ${JSON.stringify(qw.operation)}, expected ${JSON.stringify(expected.operation)}`);
	}
	if (expected.windows) {
		const got = qw.blockingWindows.map((w) => [w.kind, w.scope, w.usedPercent]);
		check(JSON.stringify(got) === JSON.stringify(expected.windows), `${what}: blockingWindows ${JSON.stringify(got)}, expected ${JSON.stringify(expected.windows)}`);
	}
	check(qw.thresholdPercent === 90, `${what}: thresholdPercent ${qw.thresholdPercent}`);
	for (const w of qw.blockingWindows) {
		if (w.resetsAt) check(Date.parse(qw.nextCheckAt) >= Date.parse(w.resetsAt), `${what}: nextCheckAt ${qw.nextCheckAt} is before ${w.kind}'s reset ${w.resetsAt}`);
	}
}

/** Deletes the workflows a case created (clears their waits; idempotent). */
async function deleteWorkflows(ctx, ids) {
	for (const id of ids) {
		const res = await api(ctx, "DELETE", `/api/workflows/${id}`);
		if (res.status !== 200 && res.status !== 404) note(ctx, `cleanup: DELETE workflow ${id}`, `HTTP ${res.status}`);
	}
}

// --------------------------------------------------------------------------------
// The hub log (/tmp/target-serve/<port>.log): only read for C10's "quota unknown" line.

function hubLogLines() {
	try {
		return fs.readFileSync(HUB_LOG, "utf8").split("\n");
	} catch {
		return null;
	}
}

// --------------------------------------------------------------------------------
// C11's browser session on the THROWAWAY hub.

let session = null;

async function openSession(ctx) {
	if (session) return session;
	const status = expectStatus(await api(ctx, "GET", "/api/auth/status", undefined, { auth: "none" }), 200, "GET /api/auth/status");
	const cookieFrom = (res) => {
		const cookie = (res.setCookies ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("target_session="));
		check(cookie, "no session cookie in the answer");
		runtimeSecrets.add(cookie.slice("target_session=".length));
		return cookie;
	};
	if (!status.setupCompleted) {
		const password = `QA-UP2-${crypto.randomBytes(18).toString("hex")}`;
		runtimeSecrets.add(password);
		const res = await api(ctx, "POST", "/api/auth/setup", { password, displayName: "QA-UP2 operator" }, { auth: "none", raw: true });
		expectStatus(res, 200, "POST /api/auth/setup (throwaway hub)");
		if (typeof res.json?.recoveryToken === "string") runtimeSecrets.add(res.json.recoveryToken);
		fs.writeFileSync(ACCOUNT_FILE, `${JSON.stringify({ password })}\n`, { mode: 0o600 });
		session = { cookie: cookieFrom(res), created: true };
		return session;
	}
	let stored = null;
	try {
		stored = JSON.parse(fs.readFileSync(ACCOUNT_FILE, "utf8")).password;
	} catch {
		stored = null;
	}
	check(
		typeof stored === "string",
		"the throwaway hub already has an account this script did not create (no stored QA password); start the QA stack on a fresh TARGET_HOME",
	);
	runtimeSecrets.add(stored);
	const res = await api(ctx, "POST", "/api/auth/login", { password: stored }, { auth: "none", raw: true });
	expectStatus(res, 200, "POST /api/auth/login (throwaway hub, QA account)");
	session = { cookie: cookieFrom(res), created: false };
	return session;
}

async function closeSession(ctx) {
	if (!session) return null;
	const res = await api(ctx, "POST", "/api/auth/logout", {}, { auth: { cookie: session.cookie } });
	const ok = res.status === 200;
	session = null;
	return ok;
}

async function deletePipelinesNamed(ctx, name) {
	const res = await api(ctx, "GET", "/api/pipelines");
	const list = Array.isArray(res.json?.pipelines) ? res.json.pipelines : Array.isArray(res.json) ? res.json : [];
	let deleted = 0;
	for (const p of list.filter((p) => p?.name === name)) {
		const del = await api(ctx, "DELETE", `/api/pipelines/${p.id}`);
		if (del.status === 200) deleted++;
	}
	return deleted;
}

// --------------------------------------------------------------------------------
// The cases. Each one: [id, title, budget in seconds, fn].

/** Shared between C4, C5 and C6 (one workflow: deferred on weekly, rechecked, renewed). */
const shared = { w4: null, s4: null };

const CASES = [
	[
		"C1",
		"Settings API: defaults, round-trip, invalid values, auth",
		25,
		async (ctx) => {
			const initial = expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET /api/settings/quota");
			ctx.details.initial = initial;
			check(initial?.enabled === true && initial?.thresholdPercent === 90, `defaults: ${excerpt(initial)}`);
			const threshold = expectStatus(await api(ctx, "PUT", "/api/settings/quota", { thresholdPercent: 80 }), 200, "PUT thresholdPercent 80");
			check(threshold.enabled === true && threshold.thresholdPercent === 80, `PUT 80 → ${excerpt(threshold)}`);
			const both = expectStatus(await api(ctx, "PUT", "/api/settings/quota", { enabled: false, thresholdPercent: 85.5 }), 200, "PUT both");
			check(both.enabled === false && both.thresholdPercent === 85.5, `PUT both → ${excerpt(both)}`);
			const readBack = expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET after PUT");
			check(readBack.enabled === false && readBack.thresholdPercent === 85.5, `round-trip: ${excerpt(readBack)}`);
			for (const bad of [{ thresholdPercent: 0 }, { thresholdPercent: 101 }, { thresholdPercent: "x" }]) {
				const res = await api(ctx, "PUT", "/api/settings/quota", bad);
				check(res.status === 400 && res.json?.error === "invalid_quota_settings", `PUT ${JSON.stringify(bad)}: ${res.status} ${excerpt(res.json)}`);
			}
			const unchanged = expectStatus(await api(ctx, "GET", "/api/settings/quota"), 200, "GET after invalid PUTs");
			check(unchanged.enabled === false && unchanged.thresholdPercent === 85.5, `an invalid PUT changed the settings: ${excerpt(unchanged)}`);
			const noTokenGet = await api(ctx, "GET", "/api/settings/quota", undefined, { auth: "none" });
			check(noTokenGet.status === 401, `GET without a token: ${noTokenGet.status}`);
			const noTokenPut = await api(ctx, "PUT", "/api/settings/quota", { thresholdPercent: 50 }, { auth: "none" });
			check(noTokenPut.status === 401, `PUT without a token: ${noTokenPut.status}`);
			const restored = expectStatus(await api(ctx, "PUT", "/api/settings/quota", { enabled: true, thresholdPercent: 90 }), 200, "restore the defaults");
			check(restored.enabled === true && restored.thresholdPercent === 90, `restore: ${excerpt(restored)}`);
		},
	],
	[
		"C2",
		"At the threshold (90/90): the step runs and is done, never quota_wait",
		150,
		async (ctx) => {
			await simulate(ctx, { claude: { five: 90, weekly: 90 } });
			const workflow = await createWorkflow(ctx, "c2");
			const step = await addAgentStep(ctx, workflow.id);
			await start(ctx, workflow.id, [step.id]);
			const detail = await waitCompleted(ctx, workflow.id, { neverWait: true });
			const done = detail.steps.find((s) => s.id === step.id);
			check(done?.status === "done", `step ${done?.status}`);
			check(detail.workflow.quotaWait === null, `quotaWait ${excerpt(detail.workflow.quotaWait)}`);
			check(launches(step.id) === 1, `launches ${launches(step.id)}, expected 1`);
			note(ctx, "result", done.result);
		},
	],
	[
		"C3",
		"Five-hour over (91): quota_wait within 5 s, nothing started or launched, no recovery",
		25,
		async (ctx) => {
			await simulate(ctx, { claude: { five: 91, weekly: 10 } });
			const workflow = await createWorkflow(ctx, "c3");
			const step = await addAgentStep(ctx, workflow.id, { recoverOnFailure: true });
			const t0 = Date.now();
			await start(ctx, workflow.id, [step.id]);
			const detail = await waitStatus(ctx, workflow.id, "quota_wait", 5_000);
			ctx.details.secondsToQuotaWait = (Date.now() - t0) / 1000;
			const s = detail.steps.find((x) => x.id === step.id);
			check(s.status === "pending" && s.startedAt === null, `step ${s.status}, startedAt ${s.startedAt}`);
			check(s.retryCount === 0 && s.sessionId === null, `retryCount ${s.retryCount}, sessionId ${s.sessionId}`);
			checkQuotaWait(detail.workflow.quotaWait, {
				runner: "claude",
				stepId: step.id,
				operation: { kind: "exec", phase: "exec", manual: false, branch: null },
				windows: [["five_hour", null, 91]],
			}, "C3");
			check(launches(step.id) === 0, `launches ${launches(step.id)}: something reached the broker`);
			const recoveries = expectStatus(await api(ctx, "GET", `/api/workflows/${workflow.id}/recoveries`), 200, "recoveries");
			const list = Array.isArray(recoveries?.recoveries) ? recoveries.recoveries : [];
			check(list.length === 0 && detail.workflow.recovery === null, `a Failure recovery started: ${excerpt(recoveries)}`);
			ctx.details.quotaWait = detail.workflow.quotaWait;
		},
	],
	[
		"C4",
		"Weekly over (91): quota_wait the same way, blockingWindows [weekly 91]",
		25,
		async (ctx) => {
			await simulate(ctx, { claude: { five: 10, weekly: 91 } });
			const workflow = await createWorkflow(ctx, "c4");
			const step = await addAgentStep(ctx, workflow.id);
			await start(ctx, workflow.id, [step.id]);
			const detail = await waitStatus(ctx, workflow.id, "quota_wait", 5_000);
			const s = detail.steps.find((x) => x.id === step.id);
			check(s.status === "pending" && s.startedAt === null && s.retryCount === 0 && s.sessionId === null, `step ${excerpt(s)}`);
			checkQuotaWait(detail.workflow.quotaWait, {
				runner: "claude",
				stepId: step.id,
				operation: { kind: "exec", phase: "exec", manual: false, branch: null },
				windows: [["weekly", null, 91]],
			}, "C4");
			check(launches(step.id) === 0, `launches ${launches(step.id)}`);
			shared.w4 = workflow;
			shared.s4 = step;
			ctx.keep = true; // C5 and C6 carry on with this workflow
			ctx.details.quotaWait = detail.workflow.quotaWait;
		},
	],
	[
		"C5",
		"Recheck while still over: resumed false, still quota_wait, checks +1, lastCheckAt updated, nothing launched",
		25,
		async (ctx) => {
			check(shared.w4, "C4 did not leave a waiting workflow");
			const before = (await readWorkflow(ctx, shared.w4.id)).workflow.quotaWait;
			check(before, "no quotaWait before the recheck");
			await sleep(1100);
			const res = await recheck(ctx, shared.w4.id);
			const json = expectStatus(res, 200, "POST …/quota-wait/recheck");
			check(json.resumed === false, `resumed ${json.resumed}`);
			check(json.quotaWait?.checks === before.checks + 1, `checks ${json.quotaWait?.checks}, before ${before.checks}`);
			check(Date.parse(json.quotaWait.lastCheckAt) > Date.parse(before.lastCheckAt), `lastCheckAt ${json.quotaWait.lastCheckAt} not after ${before.lastCheckAt}`);
			const after = await readWorkflow(ctx, shared.w4.id);
			check(after.workflow.status === "quota_wait", `status ${after.workflow.status}`);
			check(launches(shared.s4.id) === 0, `launches ${launches(shared.s4.id)}`);
			ctx.keep = true;
			ctx.details.before = before;
			ctx.details.after = json.quotaWait;
		},
	],
	[
		"C6",
		"Renewal resumes once: 5 concurrent rechecks (plus the tick) → one dispatch, done, completed, quotaWait null",
		150,
		async (ctx) => {
			check(shared.w4, "C4 did not leave a waiting workflow");
			ctx.created.workflows.push(shared.w4.id);
			await simulate(ctx, { claude: { five: 50, weekly: 50 } });
			const t0 = Date.now();
			const answers = await Promise.all(Array.from({ length: 5 }, () => recheck(ctx, shared.w4.id)));
			ctx.details.recheckAnswers = answers.map((a) => [a.status, a.json?.resumed ?? a.json?.error]);
			check(answers.every((a) => a.status === 200 || (a.status === 409 && a.json?.error === "no_quota_wait")), `recheck answers ${JSON.stringify(ctx.details.recheckAnswers)}`);
			check(answers.some((a) => a.status === 200 && a.json?.resumed === true), "no recheck resumed it");
			const detail = await waitCompleted(ctx, shared.w4.id);
			check(detail.workflow.quotaWait === null, `quotaWait ${excerpt(detail.workflow.quotaWait)}`);
			check(detail.steps.find((s) => s.id === shared.s4.id)?.status === "done", "the step is not done");
			// Let at least one hub tick (every 30 s) pass after the rechecks: still one launch.
			const tickWait = 31_000 - (Date.now() - t0);
			if (tickWait > 0) await sleep(tickWait);
			check(launches(shared.s4.id) === 1, `launches ${launches(shared.s4.id)}, expected exactly 1`);
		},
	],
	[
		"C7",
		"Manual pause: paused with pausedByOperator; after renewal and two ticks nothing launches; Resume runs it once",
		220,
		async (ctx) => {
			// The blocking window resets in 8 s, so the wait comes due (nextCheckAt) about a minute in.
			await simulate(ctx, { claude: { five: 91, weekly: 10, fiveResetIn: 8 } });
			const workflow = await createWorkflow(ctx, "c7");
			const step = await addAgentStep(ctx, workflow.id);
			await start(ctx, workflow.id, [step.id]);
			const waiting = await waitStatus(ctx, workflow.id, "quota_wait", 5_000);
			const nextCheckAt = Date.parse(waiting.workflow.quotaWait.nextCheckAt);
			const paused = expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/pause`, {}), 200, "pause");
			check(paused.workflow.status === "paused", `status after pause ${paused.workflow.status}`);
			check(paused.workflow.quotaWait?.pausedByOperator === true, `pausedByOperator ${paused.workflow.quotaWait?.pausedByOperator}`);
			await simulate(ctx, { claude: { five: 20, weekly: 10 } });
			// Past nextCheckAt, then two more tick periods: an unpaused wait would have resumed by now.
			const until = nextCheckAt + 61_000;
			ctx.details.waitedForTicksSeconds = Math.max(0, Math.round((until - Date.now()) / 1000));
			while (Date.now() < until) {
				check(Date.now() < ctx.deadline, "case budget exhausted while waiting for the ticks");
				await sleep(Math.min(5_000, until - Date.now()));
				check(launches(step.id) === 0, "the paused wait was launched");
			}
			const stillPaused = await readWorkflow(ctx, workflow.id);
			check(stillPaused.workflow.status === "paused" && stillPaused.workflow.quotaWait?.pausedByOperator === true, `after the ticks: ${stillPaused.workflow.status} ${excerpt(stillPaused.workflow.quotaWait)}`);
			check(launches(step.id) === 0, `launches ${launches(step.id)} before Resume`);
			const resumed = expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [step.id] }), 200, "resume");
			check(resumed.workflow.quotaWait === null, `quotaWait after Resume ${excerpt(resumed.workflow.quotaWait)}`);
			await waitCompleted(ctx, workflow.id);
			check(launches(step.id) === 1, `launches ${launches(step.id)}, expected 1`);
		},
	],
	[
		"C8",
		"Manual ▶ run over the limit: deferred with operation.manual true, nothing launched; after renewal it runs once as a ▶ run",
		150,
		async (ctx) => {
			await simulate(ctx, { claude: { five: 91, weekly: 10 } });
			const workflow = await createWorkflow(ctx, "c8");
			const step = await addAgentStep(ctx, workflow.id);
			expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/steps/${step.id}/run`, {}), 200, "▶ run");
			const waiting = await waitStatus(ctx, workflow.id, "quota_wait", 5_000);
			checkQuotaWait(waiting.workflow.quotaWait, { runner: "claude", stepId: step.id, operation: { kind: "exec", phase: "exec", manual: true, branch: null } }, "C8");
			check(launches(step.id) === 0, `launches ${launches(step.id)}`);
			await simulate(ctx, { claude: { five: 20, weekly: 10 } });
			const json = expectStatus(await recheck(ctx, workflow.id), 200, "recheck after renewal");
			check(json.resumed === true, `resumed ${json.resumed}`);
			const done = await waitFor(ctx, "the ▶ run is done", async () => {
				const { step: s } = await readStep(ctx, workflow.id, step.id);
				return s.status === "done" ? s : null;
			}, { timeoutMs: 140_000 });
			check(done.manualRun === true, `manualRun ${done.manualRun}`);
			check(launches(step.id) === 1, `launches ${launches(step.id)}, expected 1`);
		},
	],
	[
		"C9",
		"Standalone override: step 1 (claude 20) runs; the codex standalone step waits on codex (weekly 95); after codex renewal it runs once on codex",
		240,
		async (ctx) => {
			check(MODELS.codex, "the throwaway hub lists no codex model");
			await simulate(ctx, { claude: { five: 20, weekly: 20 }, codex: { five: 10, weekly: 95 } });
			const workflow = await createWorkflow(ctx, "c9");
			const first = await addAgentStep(ctx, workflow.id);
			const second = await addAgentStep(ctx, workflow.id, { kind: "standalone", standaloneRunner: "codex", standaloneModel: MODELS.codex });
			await start(ctx, workflow.id, [first.id, second.id]);
			const waiting = await waitStatus(ctx, workflow.id, "quota_wait", 150_000);
			check(waiting.steps.find((s) => s.id === first.id)?.status === "done", "step 1 is not done");
			checkQuotaWait(waiting.workflow.quotaWait, { runner: "codex", stepId: second.id, windows: [["weekly", null, 95]] }, "C9");
			check(launches(first.id) === 1 && launches(second.id) === 0, `launches step 1 ${launches(first.id)}, step 2 ${launches(second.id)}`);
			await simulate(ctx, { claude: { five: 20, weekly: 20 }, codex: { five: 10, weekly: 20 } });
			const json = expectStatus(await recheck(ctx, workflow.id), 200, "recheck after codex renewal");
			check(json.resumed === true, `resumed ${json.resumed}`);
			await waitCompleted(ctx, workflow.id, { timeoutMs: Math.max(10_000, ctx.deadline - Date.now()) });
			const jobs = brokerJobs(second.id);
			check(jobs.length === 1, `step 2 launches ${jobs.length}, expected 1`);
			check(jobs[0].consumer === "spawn:codex", `step 2 ran on ${jobs[0].consumer}, expected spawn:codex`);
			ctx.details.step2Job = jobs[0];
		},
	],
	[
		"C10",
		"Unavailable reading (claude timeout) does not block: the step launches and is done, never quota_wait; a secret-free 'quota unknown' log line",
		150,
		async (ctx) => {
			await simulate(ctx, { claude: { failure: "timeout" } });
			const workflow = await createWorkflow(ctx, "c10");
			const step = await addAgentStep(ctx, workflow.id);
			await start(ctx, workflow.id, [step.id]);
			await waitCompleted(ctx, workflow.id, { neverWait: true });
			check(launches(step.id) === 1, `launches ${launches(step.id)}, expected 1`);
			const lines = hubLogLines();
			check(lines, `cannot read the hub log ${HUB_LOG}`);
			const unknown = lines.filter((line) => line.includes("quota unknown: runner=claude reason=timeout") && line.includes(step.id));
			check(unknown.length >= 1, "no 'quota unknown: runner=claude reason=timeout' line for this step in the hub log");
			const leaking = lines.filter((line) => LEAK_MARKERS.some((m) => line.includes(m)) || line.includes(ADMIN_TOKEN));
			check(leaking.length === 0, `${leaking.length} hub log line(s) carry a secret`);
			ctx.details.unknownLine = excerpt(unknown[0], 300);
		},
	],
	[
		"C11",
		"Command-only and branch agent: the QA-echo pipeline runs unblocked; its on-success agent waits, then runs once, pipeline runs stay 1",
		200,
		async (ctx) => {
			const s = await openSession(ctx);
			ctx.details.accountCreatedNow = s.created;
			await deletePipelinesNamed(ctx, "QA-echo");
			const source = "name: QA-echo\nsteps:\n  - run: echo QA-echo-ok\n";
			const created = expectStatus(await api(ctx, "POST", "/api/pipelines", { source }, { auth: { cookie: s.cookie } }), 200, "save QA-echo (session)");
			const pipeline = created?.pipeline ?? created;
			check(pipeline?.id, `no pipeline in the answer: ${excerpt(created)}`);
			ctx.pipelineId = pipeline.id;
			if (pipeline.trusted !== true && pipeline.sourceHash) {
				expectStatus(await api(ctx, "POST", `/api/pipelines/${pipeline.id}/approve`, { sourceHash: pipeline.sourceHash }, { auth: { cookie: s.cookie } }), 200, "approve QA-echo (session)");
			}
			const commandBody = { kind: "command", description: "", pipelineId: pipeline.id, pipelineInputs: {} };

			// (a) command only, both runners over.
			await simulate(ctx, { claude: { five: 95, weekly: 95 }, codex: { five: 95, weekly: 95 } });
			const a = await createWorkflow(ctx, "c11a");
			const cmdA = expectStatus(await api(ctx, "POST", `/api/workflows/${a.id}/steps`, commandBody), 200, "add the command step (a)").step;
			await start(ctx, a.id, [cmdA.id]);
			await waitCompleted(ctx, a.id, { timeoutMs: 60_000, neverWait: true });
			const runsA = expectStatus(await api(ctx, "GET", `/api/steps/${cmdA.id}/pipeline-runs`), 200, "pipeline runs (a)").runs;
			check(runsA.length === 1, `(a) pipeline runs ${runsA.length}`);
			check(launches(cmdA.id) === 0, `(a) launches ${launches(cmdA.id)}`);

			// (b) the same pipeline with an on-success agent, claude over.
			await simulate(ctx, { claude: { five: 95, weekly: 10 } });
			const b = await createWorkflow(ctx, "c11b");
			const cmdB = expectStatus(
				await api(ctx, "POST", `/api/workflows/${b.id}/steps`, { ...commandBody, onSuccessTask: "Reply exactly QA-OK" }),
				200,
				"add the command step (b)",
			).step;
			await start(ctx, b.id, [cmdB.id]);
			const waiting = await waitStatus(ctx, b.id, "quota_wait", 60_000);
			checkQuotaWait(waiting.workflow.quotaWait, {
				runner: "claude",
				stepId: cmdB.id,
				operation: { kind: "branch", phase: "on_success", manual: false, branch: "on_success" },
			}, "C11b");
			const runsBefore = expectStatus(await api(ctx, "GET", `/api/steps/${cmdB.id}/pipeline-runs`), 200, "pipeline runs (b)").runs;
			check(runsBefore.length === 1, `(b) pipeline runs before renewal ${runsBefore.length}`);
			check(launches(cmdB.id) === 0, `(b) launches before renewal ${launches(cmdB.id)}`);
			await simulate(ctx, { claude: { five: 20, weekly: 10 } });
			const json = expectStatus(await recheck(ctx, b.id), 200, "recheck after renewal (b)");
			check(json.resumed === true, `(b) resumed ${json.resumed}`);
			await waitCompleted(ctx, b.id);
			check(launches(cmdB.id) === 1, `(b) branch agent launches ${launches(cmdB.id)}, expected 1`);
			const runsAfter = expectStatus(await api(ctx, "GET", `/api/steps/${cmdB.id}/pipeline-runs`), 200, "pipeline runs after (b)").runs;
			check(runsAfter.length === 1, `(b) pipeline runs after the branch agent ${runsAfter.length}, expected 1`);
		},
	],
	[
		"C12",
		"Status and milestone: listed as quota_wait; its QA- Target's milestone is running, not failed; no planner failure wake",
		45,
		async (ctx) => {
			await simulate(ctx, { claude: { five: 91, weekly: 10 } });
			const workflow = await createWorkflow(ctx, "c12");
			const step = await addAgentStep(ctx, workflow.id);
			await start(ctx, workflow.id, [step.id]);
			await waitStatus(ctx, workflow.id, "quota_wait", 5_000);
			const list = expectStatus(await api(ctx, "GET", "/api/workflows"), 200, "GET /api/workflows");
			const listed = (list.workflows ?? []).find((w) => w.id === workflow.id);
			check(listed?.status === "quota_wait", `listed status ${listed?.status}`);
			check(listed.quotaWait?.stepId === step.id, `listed quotaWait ${excerpt(listed.quotaWait)}`);
			const target = expectStatus(await api(ctx, "POST", "/api/targets", { name: `${PREFIX}target-${RUN}` }), 201, "create the QA- Target").target;
			ctx.created.targets.push(target.id);
			const milestone = expectStatus(await api(ctx, "POST", `/api/targets/${target.id}/milestones`, { title: `${PREFIX}M1` }), 201, "add a milestone").milestone;
			expectStatus(await api(ctx, "PATCH", `/api/workflows/${workflow.id}/milestone`, { milestoneId: milestone.id }), 200, "link the workflow");
			await sleep(1500);
			const detail = expectStatus(await api(ctx, "GET", `/api/targets/${target.id}`), 200, "GET the Target").target;
			const m = detail.milestones.find((x) => x.id === milestone.id);
			check(m?.status === "running", `milestone status ${m?.status}, expected running`);
			check(detail.planner === null, `planner ${excerpt(detail.planner)}`);
			check((detail.queuedWakes ?? []).length === 0, `queued wakes ${excerpt(detail.queuedWakes)}`);
			const fails = (detail.log ?? []).filter((e) => e.kind === "fail");
			check(fails.length === 0, `failure log entries ${excerpt(fails)}`);
			check(launches(step.id) === 0, `launches ${launches(step.id)}`);
			ctx.details.milestone = { status: m.status, workflows: m.workflows?.map((w) => [w.name, w.status]) };
		},
	],
];

// --------------------------------------------------------------------------------
// Runner.

const RUN_BUDGET_MS = 24 * 60_000;
const results = {};
const runStarted = Date.now();
const createdEverywhere = { workflows: new Set(), targets: new Set(), pipelines: new Set() };

async function runCase(id, title, budgetSeconds, fn) {
	const t0 = Date.now();
	const deadline = Math.min(t0 + budgetSeconds * 1000, runStarted + RUN_BUDGET_MS);
	const ctx = newContext(id, deadline);
	process.stderr.write(`… ${id} ${title}\n`);
	let pass = false;
	let reason = null;
	try {
		check(Date.now() < runStarted + RUN_BUDGET_MS, "the run's 24-minute budget is exhausted");
		await fn(ctx);
		pass = true;
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	for (const w of ctx.created.workflows) createdEverywhere.workflows.add(w);
	for (const t of ctx.created.targets) createdEverywhere.targets.add(t);
	if (ctx.pipelineId) createdEverywhere.pipelines.add(ctx.pipelineId);
	// Per-case cleanup (C4 and C5 hand their workflow on to C6).
	if (!ctx.keep || !pass) {
		await deleteWorkflows(ctx, ctx.created.workflows);
		for (const t of ctx.created.targets) await api(ctx, "DELETE", `/api/targets/${t}`);
	}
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

function writeResults(extra = {}) {
	const ordered = CASES.map(([id, title]) => results[id] ?? { id, title, result: "fail", reason: "did not run", requests: [], excerpts: [], details: {} });
	const report = {
		generatedAt: iso(),
		hub: BASE_URL,
		broker: "the throwaway awb broker (8994); jobs read from $QA_HOME/awb/events.db",
		launchMeasure: "rows of the throwaway broker's events table whose body jobId is the step id (one per accepted agent launch)",
		hubLog: HUB_LOG,
		qaHome: QA_HOME,
		workdir: WORKDIR,
		simulationFile: SIM_FILE,
		simulationTimings: SIM_TIMINGS,
		models: MODELS,
		targetDir: TARGET_DIR,
		run: RUN,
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

/** Leftovers of an interrupted earlier run: QA-UP2- workflows and Targets, the QA-echo pipeline. */
async function precleanRecords(ctx) {
	const out = { workflows: 0, targets: 0, pipelines: 0 };
	const list = await api(ctx, "GET", "/api/workflows?archived=include");
	for (const w of (list.json?.workflows ?? []).filter((w) => typeof w.name === "string" && w.name.startsWith(PREFIX))) {
		if ((await api(ctx, "DELETE", `/api/workflows/${w.id}`)).status === 200) out.workflows++;
	}
	const targets = await api(ctx, "GET", "/api/targets?archived=include");
	for (const t of (targets.json?.targets ?? []).filter((t) => typeof t.name === "string" && t.name.startsWith(PREFIX))) {
		if ((await api(ctx, "DELETE", `/api/targets/${t.id}`)).status === 200) out.targets++;
	}
	out.pipelines = await deletePipelinesNamed(ctx, "QA-echo");
	return out;
}

async function cleanup(ctx) {
	const out = {};
	await deleteWorkflows(ctx, [...createdEverywhere.workflows]);
	for (const t of createdEverywhere.targets) await api(ctx, "DELETE", `/api/targets/${t}`);
	out.leftovers = await precleanRecords(ctx);
	for (const id of createdEverywhere.pipelines) await api(ctx, "DELETE", `/api/pipelines/${id}`);
	out.qaEchoLeftoversDeleted = await deletePipelinesNamed(ctx, "QA-echo");
	const remaining = await api(ctx, "GET", "/api/pipelines");
	out.qaEchoGone = !(remaining.json?.pipelines ?? []).some((p) => p?.name === "QA-echo");
	const restored = await api(ctx, "PUT", "/api/settings/quota", { enabled: true, thresholdPercent: 90 });
	out.settingsRestored = restored.status === 200 && restored.json?.enabled === true && restored.json?.thresholdPercent === 90;
	out.sessionLoggedOut = await closeSession(ctx);
	out.simulationFileRemoved = removeSimulation();
	out.simulationFileLeft = fs.existsSync(SIM_FILE);
	return out;
}

async function main() {
	const t0 = Date.now();
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) })
		.then((r) => r.status)
		.catch(() => 0);
	if (health !== 200) process.stderr.write(`the QA hub at ${BASE_URL} does not answer /health (${health})\n`);
	const setupCtx = newContext("setup", Date.now() + 60_000);
	const cleanupCtx = newContext("cleanup", Date.now() + RUN_BUDGET_MS);
	let preclean = null;
	let finalCleanup = null;
	let setupError = null;
	try {
		try {
			// A rerun starts clean: an interrupted earlier run may have left the file or records.
			preclean = { simulationFileRemoved: removeSimulation(), records: await precleanRecords(setupCtx) };
			fs.mkdirSync(WORKDIR, { recursive: true });
			await pickModels(setupCtx);
			await simulate(null, {});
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
		}
	}
	const ordered = writeResults({
		durationMs: Date.now() - t0,
		health,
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

main().catch((err) => {
	try {
		removeSimulation();
	} catch {}
	try {
		writeResults({ fatal: redact(String(err?.stack ?? err)) });
	} catch {}
	process.stderr.write(redact(`fatal: ${String(err?.stack ?? err)}\n`));
	process.stdout.write(`QA SUMMARY planned=${CASES.length} passed=0 failed=${CASES.length}\n`);
	process.exit(1);
});

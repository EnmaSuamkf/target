#!/usr/bin/env node
/**
 * Targets 2/4 — QA script cases C1–C8 (workflow "Targets 2/4 · target (planner
 * wake, /target skill, build-workflow with milestones)"). The browser case C9 is
 * run by the QA agent.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline
 * (hub + a real agent-webhook-bridge broker), which exports:
 *   QA_BASE_URL    throwaway hub (default http://127.0.0.1:8993)
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken)
 *   QA_HOME        /tmp/target-qa-<port> (target/, awb/, work/)
 *   QA_TARGET_DIR  the Target repository
 *
 * Safety: refuses to run (exit 2) when the hub is the live one (port 8893), when
 * the config is under the real ~/.target, or when QA_HOME is inside the real
 * HOME. Everything it creates is named `QA-…` and works in $QA_HOME/work/<case>.
 * Real agent runs (C1–C4) use the claude runner, model claude-haiku-5-5,
 * permission mode acceptEdits, sandbox host and no subagent; every QA workflow's
 * conversation context tells the agent to call no tool, and in acceptEdits a
 * headless run is refused any MCP tool it was not granted, so a QA agent never
 * reaches another hub. The MCP and CLI children get HOME=$QA_HOME/home. Tokens
 * never reach the output or the results file.
 *
 * The planner of these cases is a dummy: a wake step's judge may reject its
 * answer, and the cases check that the wake step was APPENDED and DISPATCHED,
 * not that it passed. Once a case has seen its wake step dispatched, the script
 * aborts that run (POST …/steps/:id/abort; and a Failure recovery, if one
 * started) so the dummy planner is free for the next case and its retries and
 * recoveries never stretch the run past the QA gate's time limit.
 *
 * Time limits: C1 8 min (planner setup, the milestone's run and the wake), plus
 * the 60 s duplicate check; C2 6 min; C3 and C4 5 min each; every other wait
 * has its own limit. The model id is enabled as a custom id on the QA hub when
 * it is not there yet, and the model settings are put back at the end.
 *
 * Output: `PASS Cn <title>` or `FAIL Cn <title>: <reason>` per case, then
 * `QA SUMMARY planned=8 passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (requests with method, path, status and short excerpts) go to
 * QA/targets-2/api-results.json next to this file.
 *
 * Cleanup (in `finally`, and once before the cases so a rerun starts clean):
 * every in-flight run of a QA workflow is aborted, then every Target and every
 * workflow named `QA-…` on the QA hub is deleted. With QA_KEEP_C9=1 the Target
 * QA-T-c1 and its workflows are kept for the browser case C9 (the QA agent
 * deletes them after it).
 *
 * Plain Node >= 24, built-ins only (node:sqlite reads the QA hub's database,
 * read-only, to count wake rows).
 */
import { spawn } from "node:child_process";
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

const BASE_URL = (process.env.QA_BASE_URL || "http://127.0.0.1:8993").replace(/\/+$/, "");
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
	HUB_PORT = url.port;
}
const REAL_HOME = path.resolve(os.homedir());
const REAL_TARGET = path.join(REAL_HOME, ".target");
const QA_HOME = path.resolve(process.env.QA_HOME || `/tmp/target-qa-${HUB_PORT}`);
const HUB_CONFIG = path.resolve(process.env.QA_HUB_CONFIG || path.join(QA_HOME, "target", "config.json"));
const TARGET_DIR = path.resolve(process.env.QA_TARGET_DIR || path.join(SCRIPT_DIR, "..", ".."));
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
{
	if (inside(HUB_CONFIG, REAL_TARGET)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
	if (!fs.existsSync(path.join(TARGET_DIR, "hub", "target-wake.ts"))) {
		refuse(`QA_TARGET_DIR (${TARGET_DIR}) is not the Target repository with hub/target-wake.ts`);
	}
}

const ADMIN_TOKEN = (() => {
	try {
		const token = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8")).adminToken;
		if (typeof token !== "string" || token === "") refuse(`no adminToken in ${HUB_CONFIG}`);
		return token;
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
})();

const WORK_DIR = path.join(QA_HOME, "work");
const QA_USER_HOME = path.join(QA_HOME, "home");
const HUB_DB = path.join(path.dirname(HUB_CONFIG), "target.db");
const KEEP_C9 = process.env.QA_KEEP_C9 === "1";

const MODEL = "claude-haiku-5-5";
const MINUTE = 60_000;
const POLL_MS = 3_000;

/** Every QA workflow's background: no tools, one short answer. */
const QA_CONTEXT = [
	"QA test workflow on a throwaway Target hub. Nothing here is real work.",
	"Rules for every step of this workflow:",
	"- Do not call any tool: no MCP tool, no shell command, no file read or edit, no web access.",
	"- Answer in one short sentence of plain text.",
	"- When a step asks you to reply with a word, reply with exactly that word.",
].join("\n");

const WAKE_CRITERIA =
	"The Target changed accordingly: the next milestone has linked, started workflows, or a failed milestone has a recovery plan running, or the Target is achieved; and a decision note was added to the Target (add_target_note).";
const WAKE_LAST_LINE = "Decide the next move (planner context, point 3) and act on it.";

// --------------------------------------------------------------------------------
// Secrets never leave this process: every text that is printed or written goes
// through `redact`.

function redact(text) {
	return String(text)
		.split(ADMIN_TOKEN)
		.join("[REDACTED]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]")
		.replace(/([?&]token=)[A-Za-z0-9._~+/=-]+/g, "$1[REDACTED]");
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

function newContext(id) {
	return { id, requests: [], excerpts: [], details: {} };
}

function note(ctx, label, value) {
	ctx.excerpts.push({ label, value: excerpt(value, 600) });
}

/**
 * One HTTP call to the QA hub, logged on the case context (method, path, status,
 * a short excerpt; never the token). `log: false` keeps polling out of the log.
 */
async function api(ctx, method, urlPath, body, { auth = true, log = true, timeoutMs = 90_000 } = {}) {
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (auth) headers.authorization = `Bearer ${ADMIN_TOKEN}`;
	let status = 0;
	let json = null;
	let text = "";
	try {
		const res = await fetch(`${BASE_URL}${urlPath}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(timeoutMs),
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
	if (log && ctx) {
		ctx.requests.push({ method, path: urlPath, status, excerpt: excerpt(json ?? text, 200) });
	}
	return { status, json, text };
}

function expectStatus(res, expected, what) {
	const list = Array.isArray(expected) ? expected : [expected];
	check(list.includes(res.status), `${what}: expected HTTP ${list.join("/")}, got ${res.status} ${excerpt(res.json ?? res.text, 300)}`);
	return res.json;
}

/** A deadline shared by every wait of one case: `remaining()` is what is left of its limit. */
function deadline(limitMs) {
	const end = Date.now() + limitMs;
	return { limitMs, remaining: () => Math.max(0, end - Date.now()) };
}

/**
 * Polls `probe` until it answers `{ ok: true, ... }` or the case's time runs
 * out. The failure names what was awaited, the limit, and the last state seen.
 */
async function waitFor(what, budget, probe) {
	let last = null;
	for (;;) {
		last = await probe();
		if (last?.ok) return last;
		if (budget.remaining() <= 0) {
			throw new CaseFailure(`${what}: not within the case's ${Math.round(budget.limitMs / 1000)} s limit (last: ${excerpt(last?.state ?? last, 400)})`);
		}
		await sleep(Math.min(POLL_MS, budget.remaining() + 10));
	}
}

// --- Hub objects --------------------------------------------------------------------

async function getTarget(ctx, id, log = true) {
	return expectStatus(await api(ctx, "GET", `/api/targets/${id}`, undefined, { log }), 200, `GET /api/targets/${id}`).target;
}

async function getWorkflowFull(ctx, id, log = true) {
	const json = expectStatus(await api(ctx, "GET", `/api/workflows/${id}`, undefined, { log }), 200, `GET /api/workflows/${id}`);
	return { workflow: json.workflow, steps: (json.steps ?? []).filter((s) => s.kind !== "context") };
}

const milestoneOf = (target, id) => target.milestones.find((m) => m.id === id) ?? null;
const wakeStepsOf = (steps) => steps.filter((s) => String(s.description).startsWith("Wake:"));
const logOf = (target, kind) => target.log.filter((e) => e.kind === kind).map((e) => e.message);
const stepBrief = (s) => ({ id: s.id, n: s.orderIndex + 1, status: s.status, selected: s.selected, head: String(s.description).split("\n")[0] });

/**
 * A QA workflow for real agent runs: claude, the QA model, acceptEdits, host,
 * in $QA_HOME/work/<dir>, with the QA context and the given steps (no subagent,
 * no Failure recovery). `milestoneId` links it from the start.
 */
async function createAgentWorkflow(ctx, name, dir, steps, { milestoneId } = {}) {
	const workdir = path.join(WORK_DIR, dir);
	fs.mkdirSync(workdir, { recursive: true });
	const body = { name, runner: "claude", model: MODEL, permissionMode: "acceptEdits", sandbox: "host", workdir };
	if (milestoneId) body.milestoneId = milestoneId;
	const created = expectStatus(await api(ctx, "POST", "/api/workflows", body), [200, 201], `POST /api/workflows ${name}`);
	const id = created?.workflow?.id;
	check(id, `POST /api/workflows ${name}: no workflow in the answer`);
	expectStatus(await api(ctx, "PATCH", `/api/workflows/${id}/context`, { conversationContext: QA_CONTEXT }), 200, `context of ${name}`);
	const stepIds = [];
	for (const step of steps) {
		const added = expectStatus(
			await api(ctx, "POST", `/api/workflows/${id}/steps`, {
				description: step.description,
				acceptanceCriteria: step.acceptanceCriteria,
				useSubagent: false,
				maxRetries: 0,
				retryIntervalSeconds: 0,
				recoverOnFailure: false,
			}),
			200,
			`add step to ${name}`,
		);
		check(added?.step?.id, `add step to ${name}: no step in the answer`);
		stepIds.push(added.step.id);
	}
	return { id, stepIds };
}

async function startWorkflow(ctx, id, stepIds) {
	expectStatus(await api(ctx, "POST", `/api/workflows/${id}/start`, { stepIds }), 200, `start ${id}`);
}

/** Waits for a workflow to reach one of `statuses`; fails early on an unexpected terminal one. */
async function waitWorkflow(what, budget, id, statuses) {
	return waitFor(what, budget, async () => {
		const { workflow, steps } = await getWorkflowFull(null, id, false);
		const state = { status: workflow.status, steps: steps.map(stepBrief) };
		if (statuses.includes(workflow.status)) return { ok: true, state, workflow, steps };
		const terminal = ["completed", "failed"].filter((s) => !statuses.includes(s));
		if (terminal.includes(workflow.status)) throw new CaseFailure(`${what}: the workflow ended ${workflow.status} (${excerpt(state, 400)})`);
		return { ok: false, state };
	});
}

/**
 * Stops whatever the dummy planner (or any QA workflow) is running: aborts a
 * step in flight, aborts a Failure recovery, waits out a retry wait. Settled =
 * nothing in flight and the workflow not running or recovering.
 */
async function settle(ctx, id, limitMs = 150_000) {
	const end = Date.now() + limitMs;
	const actions = [];
	while (Date.now() < end) {
		const res = await api(null, "GET", `/api/workflows/${id}`, undefined, { log: false });
		if (res.status === 404) return { settled: true, status: "deleted", actions };
		const workflow = res.json?.workflow;
		const steps = (res.json?.steps ?? []).filter((s) => s.kind !== "context");
		if (!workflow) {
			await sleep(2_000);
			continue;
		}
		if (workflow.status === "recovering") {
			const aborted = await api(ctx, "POST", `/api/workflows/${id}/recovery/abort`);
			actions.push(`recovery abort → ${aborted.status}`);
			await sleep(2_000);
			continue;
		}
		const flying = steps.find((s) => s.status === "queued" || s.status === "running");
		if (flying) {
			const aborted = await api(ctx, "POST", `/api/workflows/${id}/steps/${flying.id}/abort`);
			actions.push(`abort step ${flying.orderIndex + 1} → ${aborted.status}`);
			await sleep(2_000);
			continue;
		}
		const inRetryWait = steps.some((s) => s.status === "pending" && s.retryCount > 0);
		if (workflow.status !== "running" && !inRetryWait) return { settled: true, status: workflow.status, actions };
		await sleep(2_000);
	}
	return { settled: false, actions };
}

// --- The QA hub's database, read-only --------------------------------------------------

/** Rows of `target_wakes` for one Target (or one milestone), straight from the QA hub's SQLite file. */
function wakeRows(targetId, milestoneId) {
	check(fs.existsSync(HUB_DB), `the QA hub's database ${HUB_DB} does not exist`);
	let db;
	for (let attempt = 0; ; attempt++) {
		try {
			db = new DatabaseSync(HUB_DB, { readOnly: true });
			db.exec("PRAGMA busy_timeout = 5000");
			const rows = milestoneId
				? db.prepare("SELECT * FROM target_wakes WHERE target_id = ? AND milestone_id = ? ORDER BY created_at, rowid").all(targetId, milestoneId)
				: db.prepare("SELECT * FROM target_wakes WHERE target_id = ? ORDER BY created_at, rowid").all(targetId);
			return rows.map((r) => ({ ...r }));
		} catch (err) {
			if (attempt >= 4) throw new CaseFailure(`cannot read target_wakes from ${HUB_DB}: ${String(err)}`);
		} finally {
			try {
				db?.close();
			} catch {}
			db = undefined;
		}
	}
}

// --- Model settings (the QA model must be enabled for claude) ---------------------------

let modelRestore = null;

/** The PUT body that reproduces the current settings view (enabled ids, custom ids, windows). */
function settingsBody(view) {
	const runners = {};
	for (const [runner, entry] of Object.entries(view?.runners ?? {})) {
		const custom = [...(entry.custom ?? [])];
		const catalog = (entry.models ?? []).filter((m) => !custom.includes(m.id));
		const enabled = catalog.every((m) => m.enabled) ? null : catalog.filter((m) => m.enabled).map((m) => m.id);
		const windows = Object.fromEntries((entry.models ?? []).filter((m) => m.windowOverridden).map((m) => [m.id, m.contextWindow]));
		runners[runner] = { enabled, custom, windows };
	}
	return { runners };
}

async function ensureModel(ctx) {
	const view = expectStatus(await api(ctx, "GET", "/api/settings/models"), 200, "GET /api/settings/models").settings;
	const claude = view?.runners?.claude;
	if (claude?.models?.some((m) => m.id === MODEL && m.enabled)) return "already enabled";
	const original = view.updatedAt ? settingsBody(view) : { runners: {} };
	const next = settingsBody(view);
	next.runners.claude = next.runners.claude ?? { enabled: null, custom: [], windows: {} };
	if (!next.runners.claude.custom.includes(MODEL)) next.runners.claude.custom.push(MODEL);
	expectStatus(await api(ctx, "PUT", "/api/settings/models", next), 200, `enable ${MODEL} for claude`);
	modelRestore = original;
	return `added ${MODEL} as a custom claude model id (restored at the end)`;
}

async function restoreModels() {
	if (!modelRestore) return null;
	const res = await api(null, "PUT", "/api/settings/models", modelRestore);
	return res.status === 200 ? "model settings restored" : `model settings NOT restored: HTTP ${res.status}`;
}

// --------------------------------------------------------------------------------
// MCP client (C7): `node mcp/target-mcp.mjs` as a stdio client process.

function startMcp() {
	fs.mkdirSync(QA_USER_HOME, { recursive: true });
	const child = spawn(process.execPath, [path.join(TARGET_DIR, "mcp", "target-mcp.mjs")], {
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
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			waiters.get(msg.id)?.(msg);
			waiters.delete(msg.id);
		}
	});
	const request = (method, params) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				waiters.delete(id);
				reject(new Error(`MCP ${method} timed out; stderr: ${redact(stderr.slice(-300))}`));
			}, 60_000);
			waiters.set(id, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
		});
	const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
	const stop = () => {
		child.stdin.end();
		child.kill();
	};
	return { request, notify, stop };
}

/** Runs a command with a time limit; resolves to { code, stdout, stderr } (code null on timeout). */
function run(command, args, { cwd, env, timeoutMs }) {
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (c) => {
			stdout += c;
		});
		child.stderr.on("data", (c) => {
			stderr += c;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code: signal ? null : code, stdout, stderr });
		});
	});
}

// --------------------------------------------------------------------------------
// The cases. They share one Target (QA-T-c1) and its dummy planner for C1–C5.

const ids = {};
/** Planner step id → status, recorded after each case settled the planner (C5 compares). */
const plannerSnapshot = new Map();

async function snapshotPlanner(ctx) {
	const { steps } = await getWorkflowFull(ctx, ids.planner);
	for (const s of steps) plannerSnapshot.set(s.id, s.status);
	return steps;
}

/** Waits for the planner's wake step matching `match` to exist and to have left `pending` (dispatched). */
async function waitWakeDispatched(what, budget, match) {
	return waitFor(what, budget, async () => {
		const { steps } = await getWorkflowFull(null, ids.planner, false);
		const wakes = wakeStepsOf(steps).filter(match);
		const state = { wakes: wakeStepsOf(steps).map(stepBrief) };
		if (wakes.length === 0) return { ok: false, state: { ...state, why: "no matching wake step yet" } };
		const step = wakes[wakes.length - 1];
		if (step.status === "pending") return { ok: false, state: { ...state, why: "the wake step is still pending" } };
		return { ok: true, state, step, wakes, steps };
	});
}

async function settlePlanner(ctx) {
	const settled = await settle(ctx, ids.planner);
	ctx.details.plannerSettled = settled;
	check(settled.settled, `the dummy planner could not be settled after its wake: ${excerpt(settled.actions)}`);
	return snapshotPlanner(ctx);
}

async function caseC1(ctx) {
	const budget = deadline(8 * MINUTE);
	ctx.details.model = await ensureModel(ctx);

	const target = expectStatus(await api(ctx, "POST", "/api/targets", { name: "QA-T-c1", status: "active" }), 201, "POST QA-T-c1").target;
	ids.t1 = target.id;
	check(target.status === "active", `QA-T-c1 is ${target.status}, not active`);
	const planner = await createAgentWorkflow(ctx, "QA-PLANNER-c1", "c1", [
		{ description: "Reply with the word READY", acceptanceCriteria: "The answer contains READY" },
	]);
	ids.planner = planner.id;
	ids.plannerFirstStep = planner.stepIds[0];
	expectStatus(await api(ctx, "PUT", `/api/targets/${ids.t1}/planner`, { workflowId: ids.planner }), 200, "set the planner");
	await startWorkflow(ctx, ids.planner, planner.stepIds);
	const started = await waitWorkflow("the planner's first step completes", budget, ids.planner, ["completed"]);
	const first = started.steps.find((s) => s.id === ids.plannerFirstStep);
	check(first?.status === "done", `the planner's first step is ${first?.status}`);
	note(ctx, "planner after its first step", started.state);

	const m1 = expectStatus(await api(ctx, "POST", `/api/targets/${ids.t1}/milestones`, { title: "QA-M1" }), 201, "add QA-M1");
	ids.m1 = m1.milestone.id;
	const worker = await createAgentWorkflow(
		ctx,
		"QA-M1-c1",
		"c1-m1",
		[{ description: "Reply with the word DONE", acceptanceCriteria: "The answer contains DONE" }],
		{ milestoneId: ids.m1 },
	);
	ids.m1Workflow = worker.id;
	await startWorkflow(ctx, worker.id, worker.stepIds);
	await waitWorkflow("QA-M1-c1 completes", budget, worker.id, ["completed"]);
	await waitFor("M1 is done", budget, async () => {
		const t = await getTarget(null, ids.t1, false);
		const m = milestoneOf(t, ids.m1);
		return { ok: m?.status === "done", state: m?.status };
	});

	const woke = await waitWakeDispatched("a planner step for M1 is appended and dispatched", budget, (s) =>
		String(s.description).startsWith('Wake: milestone 1 "'),
	);
	const wake = woke.step;
	ids.wake1 = wake.id;
	const text = String(wake.description);
	note(ctx, "wake step", { status: wake.status, selected: wake.selected, text });
	check(text.includes("is done"), `the wake step does not say "is done": ${excerpt(text)}`);
	check(text.includes("QA-M1-c1"), `the wake step does not name QA-M1-c1: ${excerpt(text)}`);
	check(text.endsWith(WAKE_LAST_LINE), `the wake step does not end with the closing line: ${excerpt(text)}`);
	check(wake.acceptanceCriteria === WAKE_CRITERIA, `the wake step's acceptance criteria: ${excerpt(wake.acceptanceCriteria)}`);
	check(wake.useSubagent === false && wake.maxRetries === 2, `the wake step runs with useSubagent ${wake.useSubagent}, maxRetries ${wake.maxRetries}`);
	const firstNow = woke.steps.find((s) => s.id === ids.plannerFirstStep);
	check(firstNow?.status === "done", `the planner's first step was reset: it is ${firstNow?.status}`);

	const t = await getTarget(ctx, ids.t1);
	const wakeLog = logOf(t, "wake");
	check(wakeLog.some((m) => m.startsWith("M1 done → planner (step ")), `no "M1 done → planner" log entry: ${excerpt(wakeLog)}`);
	note(ctx, "log", t.log.slice(0, 5));

	await settlePlanner(ctx);
	await sleep(60_000); // the duplicate check: the same transition never wakes twice
	const { steps } = await getWorkflowFull(ctx, ids.planner);
	const forM1 = wakeStepsOf(steps).filter((s) => String(s.description).startsWith('Wake: milestone 1 "'));
	check(forM1.length === 1, `60 s later there are ${forM1.length} wake steps for M1`);
	const rows = wakeRows(ids.t1, ids.m1);
	check(rows.length === 1 && rows[0].status === "delivered" && rows[0].planner_step_id === ids.wake1, `target_wakes rows for M1: ${excerpt(rows)}`);
	ctx.details.wakeRowsM1 = rows.map(({ reason, status, planner_step_id }) => ({ reason, status, planner_step_id }));
}

async function caseC2(ctx) {
	check(ids.planner && ids.t1, "C1 did not set up QA-T-c1 and its planner");
	const budget = deadline(6 * MINUTE);
	const m2 = expectStatus(await api(ctx, "POST", `/api/targets/${ids.t1}/milestones`, { title: "QA-M2" }), 201, "add QA-M2");
	ids.m2 = m2.milestone.id;
	const worker = await createAgentWorkflow(
		ctx,
		"QA-M2-c2",
		"c2",
		[{ description: "Answer no", acceptanceCriteria: "The answer is exactly QA-IMPOSSIBLE-91c" }],
		{ milestoneId: ids.m2 },
	);
	await startWorkflow(ctx, worker.id, worker.stepIds);
	await waitWorkflow("QA-M2-c2 fails", budget, worker.id, ["failed"]);
	await waitFor("M2 is failed", budget, async () => {
		const t = await getTarget(null, ids.t1, false);
		return { ok: milestoneOf(t, ids.m2)?.status === "failed", state: milestoneOf(t, ids.m2)?.status };
	});
	const woke = await waitWakeDispatched("a planner step for M2 is appended and dispatched", budget, (s) =>
		String(s.description).startsWith('Wake: milestone 2 "'),
	);
	const text = String(woke.step.description);
	note(ctx, "wake step", { status: woke.step.status, text });
	check(text.includes("is failed"), `the wake step does not say "is failed": ${excerpt(text)}`);
	check(text.includes("QA-M2-c2"), `the wake step does not name QA-M2-c2: ${excerpt(text)}`);
	const t = await getTarget(ctx, ids.t1);
	const fails = logOf(t, "fail");
	check(fails.some((m) => m.includes("QA-M2-c2")), `no fail entry naming QA-M2-c2: ${excerpt(fails)}`);
	check(logOf(t, "wake").some((m) => m.startsWith("M2 failed → planner (step ")), `no "M2 failed → planner" entry: ${excerpt(logOf(t, "wake"))}`);
	note(ctx, "log", t.log.slice(0, 5));
	await settlePlanner(ctx);
}

async function caseC3(ctx) {
	check(ids.planner && ids.t1, "C1 did not set up QA-T-c1 and its planner");
	const budget = deadline(5 * MINUTE);
	const m3 = expectStatus(await api(ctx, "POST", `/api/targets/${ids.t1}/milestones`, { title: "QA-M3" }), 201, "add QA-M3");
	ids.m3 = m3.milestone.id;
	const worker = await createAgentWorkflow(
		ctx,
		"QA-M3-c3",
		"c3",
		[{ description: "Reply with the word DONE", acceptanceCriteria: "The answer contains DONE" }],
		{ milestoneId: ids.m3 },
	);
	const before = wakeStepsOf((await getWorkflowFull(ctx, ids.planner)).steps).length;

	const paused = expectStatus(await api(ctx, "POST", `/api/targets/${ids.t1}/planner/pause`), 200, "pause the planner").target;
	check(paused.plannerPaused === true && paused.displayStatus === "paused", `after pause: ${paused.plannerPaused}/${paused.displayStatus}`);
	expectStatus(await api(ctx, "POST", `/api/workflows/${worker.id}/status`, { status: "completed" }), 200, "override QA-M3-c3 to completed");
	const queued = await waitFor("the wake is queued while paused", budget, async () => {
		const t = await getTarget(null, ids.t1, false);
		const entry = logOf(t, "wake").find((m) => m.startsWith("wake queued (planner paused)"));
		return { ok: Boolean(entry) && (t.queuedWakes ?? []).length === 1, state: { entry, queuedWakes: t.queuedWakes }, t };
	});
	note(ctx, "while paused", { queuedWakes: queued.t.queuedWakes, displayStatus: queued.t.displayStatus });
	check(milestoneOf(queued.t, ids.m3)?.status === "done", `M3 is ${milestoneOf(queued.t, ids.m3)?.status}, not done`);
	await sleep(5_000);
	const during = wakeStepsOf((await getWorkflowFull(ctx, ids.planner)).steps).length;
	check(during === before, `a paused planner got a step: ${before} → ${during} wake steps`);
	const pendingRows = wakeRows(ids.t1, ids.m3);
	check(pendingRows.length === 1 && pendingRows[0].status === "pending", `target_wakes for M3 while paused: ${excerpt(pendingRows)}`);

	const resumed = expectStatus(await api(ctx, "POST", `/api/targets/${ids.t1}/planner/resume`), 200, "resume the planner").target;
	check(resumed.plannerPaused === false && (resumed.queuedWakes ?? []).length === 0, `after resume: paused ${resumed.plannerPaused}, queued ${excerpt(resumed.queuedWakes)}`);
	const woke = await waitWakeDispatched("the queued wake becomes a planner step and is dispatched", budget, (s) =>
		String(s.description).startsWith('Wake: milestone 3 "'),
	);
	check(String(woke.step.description).includes("is done"), `M3's wake: ${excerpt(woke.step.description)}`);
	note(ctx, "after resume", { step: stepBrief(woke.step) });
	await settlePlanner(ctx);
}

async function caseC4(ctx) {
	check(ids.planner && ids.t1, "C1 did not set up QA-T-c1 and its planner");
	const budget = deadline(5 * MINUTE);
	const noted = expectStatus(
		await api(ctx, "POST", `/api/targets/${ids.t1}/log`, { kind: "operator", message: "QA-note c4" }),
		201,
		"POST an operator note",
	);
	check(noted.entry?.kind === "operator", `the entry is ${excerpt(noted.entry)}`);
	const woke = await waitWakeDispatched("a planner step for the operator note is appended and dispatched", budget, (s) =>
		String(s.description).startsWith("Wake: operator note"),
	);
	const text = String(woke.step.description);
	check(text.includes("QA-note c4"), `the note's wake does not carry the note: ${excerpt(text)}`);
	check(text.startsWith('Wake: operator note on target "QA-T-c1".'), `first line: ${excerpt(text.split("\n")[0])}`);
	const t = await getTarget(ctx, ids.t1);
	check(logOf(t, "wake").some((m) => m.startsWith("operator note → planner (step ")), `no "operator note → planner" entry: ${excerpt(logOf(t, "wake"))}`);
	note(ctx, "wake step", { status: woke.step.status, text });
	await settlePlanner(ctx);
}

async function caseC5(ctx) {
	check(ids.planner && ids.t1, "C1 did not set up QA-T-c1 and its planner");
	const { steps } = await getWorkflowFull(ctx, ids.planner);
	const changed = steps.filter((s) => plannerSnapshot.has(s.id) && plannerSnapshot.get(s.id) !== s.status);
	check(changed.length === 0, `earlier planner steps changed status: ${excerpt(changed.map(stepBrief))}`);
	const reset = steps.filter((s) => s.status === "pending");
	check(reset.length === 0, `planner steps are pending (reset or never run): ${excerpt(reset.map(stepBrief))}`);
	const first = steps.find((s) => s.id === ids.plannerFirstStep);
	check(first?.status === "done", `the planner's first step is ${first?.status}`);
	const wakes = wakeStepsOf(steps);
	const heads = wakes.map((s) => String(s.description).split("\n")[0]);
	check(wakes.length === 4, `the planner has ${wakes.length} wake steps, not 4: ${excerpt(heads)}`);
	check(heads[0].startsWith('Wake: milestone 1 "') && heads[1].startsWith('Wake: milestone 2 "'), `wake order: ${excerpt(heads)}`);
	check(heads[2].startsWith('Wake: milestone 3 "') && heads[3].startsWith("Wake: operator note"), `wake order: ${excerpt(heads)}`);
	ctx.details.plannerSteps = steps.map(stepBrief);
	const rows = wakeRows(ids.t1);
	check(rows.length === 4 && rows.every((r) => r.status === "delivered"), `target_wakes rows: ${excerpt(rows.map((r) => [r.reason, r.status]))}`);
	check(
		rows.every((r) => wakes.some((s) => s.id === r.planner_step_id)),
		"a delivered wake row does not point at one of the planner's wake steps",
	);

	const start = await api(ctx, "POST", `/api/workflows/${ids.m1Workflow}/start`, { stepIds: [] });
	check(start.status === 400, `start on the completed QA-M1-c1 answered ${start.status}, not 400`);
	check(/use restart instead/.test(String(start.json?.error ?? start.text)), `start's refusal: ${excerpt(start.json ?? start.text)}`);
	note(ctx, "start on a completed workflow", start.json);
}

async function caseC6(ctx) {
	check(ids.planner && ids.m1, "C1 did not set up QA-T-c1, its planner and M1");
	const linked = await api(ctx, "PATCH", `/api/workflows/${ids.planner}/milestone`, { milestoneId: ids.m1 });
	check(linked.status === 409 && linked.json?.error === "workflow_is_planner", `linking the planner: ${linked.status} ${excerpt(linked.json)}`);

	const draft = expectStatus(await api(ctx, "POST", "/api/targets", { name: "QA-T-c6" }), 201, "POST QA-T-c6").target;
	ids.t6 = draft.id;
	check(draft.status === "draft", `QA-T-c6 is ${draft.status}, not draft`);
	const planner6 = await createAgentWorkflow(ctx, "QA-PLANNER-c6", "c6", [
		{ description: "Reply with the word READY", acceptanceCriteria: "The answer contains READY" },
	]);
	expectStatus(await api(ctx, "PUT", `/api/targets/${ids.t6}/planner`, { workflowId: planner6.id }), 200, "set QA-T-c6's planner");
	const m = expectStatus(await api(ctx, "POST", `/api/targets/${ids.t6}/milestones`, { title: "QA-M1-c6" }), 201, "add QA-M1-c6");
	const worker = await createAgentWorkflow(
		ctx,
		"QA-M1-c6",
		"c6-m1",
		[{ description: "Reply with the word DONE", acceptanceCriteria: "The answer contains DONE" }],
		{ milestoneId: m.milestone.id },
	);
	expectStatus(await api(ctx, "POST", `/api/workflows/${worker.id}/status`, { status: "completed" }), 200, "override QA-M1-c6 to completed");
	await sleep(5_000);
	const t = await getTarget(ctx, ids.t6);
	check(milestoneOf(t, m.milestone.id)?.status === "done", `QA-M1-c6's milestone is ${milestoneOf(t, m.milestone.id)?.status}, not done`);
	check(logOf(t, "wake").length === 0, `a draft target logged wakes: ${excerpt(logOf(t, "wake"))}`);
	check((t.queuedWakes ?? []).length === 0, `a draft target queued wakes: ${excerpt(t.queuedWakes)}`);
	const { workflow, steps } = await getWorkflowFull(ctx, planner6.id);
	check(steps.length === 1 && workflow.status === "draft", `QA-PLANNER-c6 changed: ${workflow.status}, ${steps.length} steps`);
	const rows = wakeRows(ids.t6);
	check(rows.length === 0, `target_wakes has ${rows.length} rows for the draft target`);
	note(ctx, "draft target", { milestones: t.milestones.map((x) => [x.title, x.status]), log: t.log });
}

async function caseC7(ctx) {
	const read = (rel) => fs.readFileSync(path.join(TARGET_DIR, rel), "utf8");
	const skillPath = "skills/target/SKILL.md";
	check(fs.existsSync(path.join(TARGET_DIR, skillPath)), `${skillPath} does not exist`);
	const skill = read(skillPath);
	check(/^name: target$/m.test(skill), `${skillPath} has no "name: target"`);
	for (const rel of [
		skillPath,
		"skills/build-workflow/SKILL.md",
		"skills/create-workflow/SKILL.md",
		"skills/target-workflows/SKILL.md",
	]) {
		check(/^TARGET_SKILL_VERSION: "15"$/m.test(read(rel)), `${rel} does not say TARGET_SKILL_VERSION: "15"`);
	}
	check(/export const TARGET_SKILL_VERSION = "15";/.test(read("hub/agent-sync.ts")), "hub/agent-sync.ts does not say 15");
	check(!fs.existsSync(path.join(TARGET_DIR, "docs", "targets-skill.draft.md")), "docs/targets-skill.draft.md still exists");

	// Every tool the skill names (a verb-prefixed snake_case name) is in tools/list.
	const VERBS = "list|get|create|update|set|add|move|record|pause|resume|start|read|reopen|hub|delete|clone|edit|continue|archive|abort";
	const named = [...new Set(skill.match(new RegExp(`\\b(?:${VERBS})_[a-z]+(?:_[a-z]+)*\\b`, "g")) ?? [])].sort();
	const mcp = startMcp();
	let toolNames = [];
	try {
		const init = await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qa-targets-2", version: "1" } });
		check(init?.result, `initialize: ${excerpt(init?.error)}`);
		mcp.notify("notifications/initialized");
		const list = await mcp.request("tools/list");
		toolNames = (list?.result?.tools ?? []).map((t) => t.name);
		ctx.requests.push({ method: "MCP", path: "tools/list", status: "ok", excerpt: `${toolNames.length} tools` });
	} finally {
		mcp.stop();
	}
	check(toolNames.length > 0, "tools/list returned no tools");
	const missing = named.filter((n) => !toolNames.includes(n));
	ctx.details.toolsNamedBySkill = named;
	check(missing.length === 0, `tools named by ${skillPath} that tools/list lacks: ${missing.join(", ")}`);

	// sync-skills --dry-run on a throwaway HOME lists target and writes nowhere else.
	fs.mkdirSync(QA_USER_HOME, { recursive: true });
	const sync = await run(process.execPath, [path.join(TARGET_DIR, "hub", "cli.ts"), "sync-skills", "--dry-run"], {
		cwd: TARGET_DIR,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: QA_USER_HOME,
			TARGET_HOME: path.join(QA_USER_HOME, ".target"),
			AWB_HOME: path.join(QA_USER_HOME, ".agent-webhook-bridge"),
		},
		timeoutMs: 2 * MINUTE,
	});
	note(ctx, "sync-skills --dry-run", sync.stdout);
	check(sync.code === 0, `sync-skills --dry-run exited ${sync.code}: ${excerpt(sync.stderr || sync.stdout)}`);
	check(/\/target\/SKILL\.md\b/.test(sync.stdout), `sync-skills --dry-run does not list target: ${excerpt(sync.stdout)}`);
	const paths = [...new Set(sync.stdout.match(/\/[^\s'"()]+/g) ?? [])].filter((p) => !p.startsWith("//"));
	const outside = paths.filter((p) => !inside(path.resolve(p), QA_USER_HOME));
	check(outside.length === 0, `sync-skills --dry-run names paths outside ${QA_USER_HOME}: ${excerpt(outside)}`);
}

async function caseC8(ctx) {
	const skill = fs.readFileSync(path.join(TARGET_DIR, "skills", "build-workflow", "SKILL.md"), "utf8");
	const start = skill.search(/^## \d+\.\s+Targets\b/m);
	check(start !== -1, "skills/build-workflow/SKILL.md has no Targets section");
	const section = skill.slice(start);
	const release = skill.slice(Math.max(0, skill.search(/^### [\d.]+\s+Target release step/m)));
	check(skill.search(/^### [\d.]+\s+Target release step/m) !== -1, "no Target release step section");
	const wants = [
		["milestoneId at creation", /created with `milestoneId`/.test(section)],
		["ClickUp optional for planner programs", /ClickUp is optional for planner-made programs/.test(section)],
		["autonomous mode", /Autonomous mode/.test(section)],
		["no questions in autonomous mode", /No questions to the operator/.test(section)],
		["never acceptBypassRisk", /Never `acceptBypassRisk`/.test(section)],
		["run-command forbidden", /`run-command` stays forbidden/.test(section)],
		["release step with record_target_release", /record_target_release/.test(release)],
		["version v0.<N>.0", /v0\.<N>\.0/.test(release)],
		["tags only through a tag pipeline", /Git tags are created only through a tag pipeline/.test(release)],
		["the tag pipeline named in the memory's Roles section", /Roles → templates and pipelines/.test(release)],
		["the tag pending note", /tag pending: no tag pipeline in the memory/.test(release)],
	];
	ctx.details.checks = Object.fromEntries(wants);
	const missing = wants.filter(([, ok]) => !ok).map(([what]) => what);
	check(missing.length === 0, `build-workflow's Targets text lacks: ${missing.join("; ")}`);
}

const CASES = [
	["C1", "Wake on done", caseC1],
	["C2", "Wake on failure", caseC2],
	["C3", "Pause and resume", caseC3],
	["C4", "Operator note", caseC4],
	["C5", "No restart, no duplicates", caseC5],
	["C6", "Who wakes", caseC6],
	["C7", "Skills v15", caseC7],
	["C8", "build-workflow text", caseC8],
];

// --------------------------------------------------------------------------------
// Runner, results and cleanup.

const results = {};

async function runCase(id, title, fn) {
	const ctx = newContext(id);
	const t0 = Date.now();
	process.stderr.write(`… ${id} ${title}\n`);
	let pass = false;
	let reason = null;
	try {
		await fn(ctx);
		pass = true;
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	results[id] = {
		id,
		title,
		result: pass ? "pass" : "fail",
		reason: reason ? redact(reason) : null,
		durationMs: Date.now() - t0,
		requests: ctx.requests,
		excerpts: ctx.excerpts,
		details: ctx.details,
	};
	process.stderr.write(redact(`${pass ? "✔" : "✖"} ${id} (${Math.round((Date.now() - t0) / 1000)}s)${reason ? `: ${reason}` : ""}\n`));
}

function writeResults(extra = {}) {
	const ordered = CASES.map(([id, title]) => results[id] ?? { id, title, result: "fail", reason: "did not run", requests: [], excerpts: [], details: {} });
	const summary = {
		generatedAt: iso(),
		hub: BASE_URL,
		qaHome: QA_HOME,
		targetDir: TARGET_DIR,
		model: MODEL,
		planned: ordered.length,
		passed: ordered.filter((r) => r.result === "pass").length,
		failed: ordered.filter((r) => r.result !== "pass").length,
		cases: ordered,
		...extra,
	};
	fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(summary, null, 2))}\n`);
	return ordered;
}

/**
 * Settles every QA- workflow (no agent left running on the QA broker), then
 * deletes every QA- Target and QA- workflow. `keep` names Targets (and their
 * planner and milestone workflows) to leave for the browser case.
 */
async function removeQaData(ctx, keep = new Set()) {
	const report = { targetsDeleted: [], workflowsDeleted: [], kept: [], settled: [], errors: [] };
	const keepWorkflows = new Set();
	const targets = await api(ctx, "GET", "/api/targets?archived=include");
	for (const target of targets.json?.targets ?? []) {
		if (!String(target.name).startsWith("QA-") || !keep.has(target.name)) continue;
		const detail = (await api(ctx, "GET", `/api/targets/${target.id}`)).json?.target;
		if (detail?.planner?.workflowId) keepWorkflows.add(detail.planner.workflowId);
		for (const m of detail?.milestones ?? []) for (const w of m.workflows ?? []) keepWorkflows.add(w.id);
		report.kept.push(target.name);
	}
	const workflows = await api(ctx, "GET", "/api/workflows?archived=include");
	for (const workflow of workflows.json?.workflows ?? []) {
		if (!String(workflow.name).startsWith("QA-")) continue;
		const settled = await settle(ctx, workflow.id, 90_000);
		report.settled.push(`${workflow.name}: ${settled.settled ? settled.status : "NOT settled"}`);
	}
	for (const target of targets.json?.targets ?? []) {
		if (!String(target.name).startsWith("QA-") || keep.has(target.name)) continue;
		const res = await api(ctx, "DELETE", `/api/targets/${target.id}`);
		if (res.status === 200) report.targetsDeleted.push(target.name);
		else report.errors.push(`DELETE target ${target.name} → ${res.status}`);
	}
	for (const workflow of workflows.json?.workflows ?? []) {
		if (!String(workflow.name).startsWith("QA-") || keepWorkflows.has(workflow.id)) continue;
		const res = await api(ctx, "DELETE", `/api/workflows/${workflow.id}`);
		if (res.status === 200) report.workflowsDeleted.push(workflow.name);
		else report.errors.push(`DELETE workflow ${workflow.name} → ${res.status}`);
	}
	return report;
}

async function cleanup() {
	const ctx = newContext("cleanup");
	try {
		const report = await removeQaData(ctx, KEEP_C9 ? new Set(["QA-T-c1"]) : new Set());
		const targetsLeft = ((await api(ctx, "GET", "/api/targets?archived=include")).json?.targets ?? [])
			.filter((t) => String(t.name).startsWith("QA-"))
			.map((t) => t.name);
		const workflowsLeft = ((await api(ctx, "GET", "/api/workflows?archived=include")).json?.workflows ?? [])
			.filter((w) => String(w.name).startsWith("QA-"))
			.map((w) => w.name);
		return { ...report, targetsLeft, workflowsLeft, requests: ctx.requests };
	} catch (err) {
		return { error: redact(String(err)), requests: ctx.requests };
	}
}

async function main() {
	const t0 = Date.now();
	fs.mkdirSync(WORK_DIR, { recursive: true });
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) })
		.then((r) => r.status)
		.catch(() => 0);
	if (health !== 200) process.stderr.write(`the QA hub at ${BASE_URL} does not answer /health (${health})\n`);
	let preclean = null;
	let cleanupReport = null;
	let modelsRestored = null;
	try {
		// A rerun starts clean: an interrupted earlier run may have left QA data.
		preclean = await removeQaData(newContext("preclean"));
		for (const [id, title, fn] of CASES) await runCase(id, title, fn);
	} finally {
		cleanupReport = await cleanup();
		modelsRestored = await restoreModels().catch((err) => `model settings NOT restored: ${String(err)}`);
	}
	const ordered = writeResults({
		durationMs: Date.now() - t0,
		preclean: { targetsDeleted: preclean?.targetsDeleted ?? [], workflowsDeleted: preclean?.workflowsDeleted ?? [] },
		cleanup: cleanupReport,
		modelSettings: modelsRestored ?? "unchanged",
		keptForC9: KEEP_C9 ? "QA-T-c1 and its workflows (delete them after C9)" : null,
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
		writeResults({ fatal: redact(String(err?.stack ?? err)) });
	} catch {}
	process.stderr.write(redact(`fatal: ${String(err?.stack ?? err)}\n`));
	process.stdout.write(`QA SUMMARY planned=${CASES.length} passed=0 failed=${CASES.length}\n`);
	process.exit(1);
});

/**
 * Usage protection, entering a quota wait (milestone 2 D2; contract rows G1,
 * G3, G5 and the first part of G6): every agent launch evaluates the quota gate
 * for its EFFECTIVE runner and model before any side effect, and a "wait"
 * defers it into one persisted quota wait while the workflow goes `quota_wait`.
 *
 * One test per launch kind — the engine's next step, a ▶ run, a judge, a retry
 * after a judge's rejection (engine and ▶), a timeout retry, a command step's
 * on-success / on-failure branch agent (also after a failed attempt's pipeline
 * retry), a standalone step on its own runner, the Failure recovery agent on its
 * recovery model, a Target planner's wake step — each checking that nothing was
 * dispatched or reported as started, that retryCount, session, phase and the
 * earlier results are what they were, and that no failure or recovery
 * happened. Plus: allow and unknown dispatch normally, command steps without a
 * branch task are never gated, and milestones treat `quota_wait` as active.
 *
 * Fakes only: the quota readings come from a fake reader injected into
 * `_quotaLaunchImpl` (no account, CLI or network), the awb broker is a local
 * fake HTTP server, the pipelines are one-line shell commands in a temp dir.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-wait-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");
process.env.CODEX_HOME = path.join(tmpHome, "codex");
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}

// --- a database from before quota waits existed (the migration must add the table) ---
{
	const legacy = new DatabaseSync(path.join(tmpHome, "target.db"));
	legacy.exec(`
		CREATE TABLE workflows (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, agent_name TEXT NOT NULL UNIQUE, hook_url TEXT NOT NULL,
			secret TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', last_session_id TEXT, md_path TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE steps (
			id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, order_index INTEGER NOT NULL, description TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending', result TEXT, error TEXT, session_id TEXT, callback_token TEXT NOT NULL,
			created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
		);
	`);
	const now = new Date().toISOString();
	legacy
		.prepare("INSERT INTO workflows (id, name, agent_name, hook_url, secret, md_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
		.run("legacy-wf", "legacy", "legacy-agent", "http://127.0.0.1:9/hook/legacy-agent", "s", path.join(tmpHome, "legacy.md"), now, now);
	legacy.close();
}

// --- the fake awb broker ---------------------------------------------------------
interface BrokerRequest {
	path: string;
	body: { jobId?: string; input?: string };
}
const brokerRequests: BrokerRequest[] = [];
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		let body = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		} catch {
			body = {};
		}
		brokerRequests.push({ path: req.url ?? "", body });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const db = await import("./db.ts");
const { getStep, getWorkflow, listRecoveries, listSteps, open, promoteQueuedToRunning, saveReportSettings, setStepSession } = db;
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { listPipelineRunsForStep } = await import("./pipeline-runs.ts");
const { _quotaLaunchImpl, getActiveQuotaWait, insertQuotaWait, listQuotaWaits } = await import("./quota-wait.ts");
const { addMilestone, createTarget, deriveMilestoneStatus, listTargetLog, listTargetWakes, setTargetPlanner, setWorkflowMilestone } =
	await import("./targets-store.ts");
const { installTargetWakes, uninstallTargetWakes, whenTargetWakesIdle } = await import("./target-wake.ts");
const { addStep, appendAndRun, createWorkflow, editStep, expireStale, onStepResult, pauseWorkflow, runStep, setWorkflowStepSelection, startWorkflow } =
	await import("./workflow.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaRunner = import("./quota.ts").QuotaRunner;
type QuotaWindow = import("./quota.ts").QuotaWindow;
type QuotaReason = import("./quota.ts").QuotaReason;

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
const hub = `http://127.0.0.1:${cfg.port}`;

// Report events are queued where the tests read them; nothing is delivered.
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the fake quota reader ---------------------------------------------------------
const FIVE_HOUR_RESET = new Date(Date.now() + 2 * 3_600_000).toISOString();
const WEEKLY_RESET = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
const FAKE_ACCOUNT_KEY = "0123456789abcdef0123456789abcdef";

interface Usage {
	five: number;
	weekly: number;
	scoped?: { scope: string; used: number };
	unavailable?: QuotaReason;
}
const usage: Record<QuotaRunner, Usage> = { claude: { five: 10, weekly: 10 }, codex: { five: 10, weekly: 10 }, copilot: { five: 10, weekly: 10 } };
const reads: QuotaRunner[] = [];

function fakeReading(runner: QuotaRunner): QuotaReading {
	const u = usage[runner];
	if (u.unavailable) {
		return { runner, accountKey: null, plan: null, status: "unavailable", reason: u.unavailable, source: "simulated", fetchedAt: null, ageSeconds: null, windows: [] };
	}
	const windows: QuotaWindow[] = [
		{ kind: "five_hour", scope: null, usedPercent: u.five, resetsAt: FIVE_HOUR_RESET, windowMinutes: 300 },
		{ kind: "weekly", scope: null, usedPercent: u.weekly, resetsAt: WEEKLY_RESET, windowMinutes: 10080 },
	];
	if (u.scoped) windows.push({ kind: "weekly", scope: u.scoped.scope, usedPercent: u.scoped.used, resetsAt: WEEKLY_RESET, windowMinutes: 10080 });
	return { runner, accountKey: FAKE_ACCOUNT_KEY, plan: "max", status: "ok", reason: null, source: "simulated", fetchedAt: new Date().toISOString(), ageSeconds: 0, windows };
}

/** Runs once, during the next reading (before it answers): what changes while a quota is being read. */
let duringRead: ((runner: QuotaRunner) => void) | null = null;

_quotaLaunchImpl.read = async (runner) => {
	reads.push(runner);
	const hook = duringRead;
	duringRead = null;
	if (hook) hook(runner);
	return fakeReading(runner);
};

function setUsage(runner: QuotaRunner, five: number, weekly: number, extra: Partial<Usage> = {}): void {
	usage[runner] = { five, weekly, ...extra };
}

beforeEach(() => {
	setUsage("claude", 10, 10);
	setUsage("codex", 10, 10);
	reads.length = 0;
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	uninstallTargetWakes();
	server.close();
	broker.close();
	for (const dir of workdirs) fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- helpers -----------------------------------------------------------------------

function freshWorkdir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-wd-"));
	workdirs.push(dir);
	return dir;
}

let seq = 0;
function agentWorkflow(options: { model?: string; recoveryModel?: string } = {}) {
	return createWorkflow(`quota wf ${++seq}`, {
		workdir: freshWorkdir(),
		runner: "claude",
		model: options.model ?? "haiku",
		permissionMode: "bypassPermissions",
		...(options.recoveryModel ? { recoveryModel: options.recoveryModel } : {}),
	});
}

async function api(method: string, url: string, body?: unknown) {
	const res = await fetch(`${hub}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	const text = await res.text();
	let json: Record<string, any> = {};
	try {
		json = JSON.parse(text);
	} catch {
		json = { raw: text };
	}
	return { status: res.status, json };
}

/** The agent runs the broker was asked for on `hookName` (not its /abort calls). */
function posts(hookName: string): BrokerRequest[] {
	return brokerRequests.filter((r) => r.path === `/hook/${hookName}`);
}

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open()
		.prepare("SELECT kind, payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY created_at, rowid")
		.all(workflowId, kind) as { kind: string; payload: string }[];
	return rows.map((r) => JSON.parse(r.payload) as Record<string, any>);
}

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const G3_KEYS = [
	"id",
	"runner",
	"harness",
	"model",
	"accountKey",
	"stepId",
	"operation",
	"reason",
	"thresholdPercent",
	"effectiveThreshold",
	"blockingWindows",
	"since",
	"lastCheckAt",
	"nextCheckAt",
	"checks",
	"pausedByOperator",
].sort();

const G5_KEYS = [
	"state",
	"outcome",
	"runner",
	"harness",
	"model",
	"step_id",
	"operation",
	"reason",
	"threshold_percent",
	"effective_threshold",
	"effectiveThreshold",
	"blocking_windows",
	"since",
	"next_check_at",
	"last_check_at",
	"checks",
	"paused_by_operator",
].sort();

/** The common "the wait holds it and nothing ran" checks. */
function assertDeferred(
	workflowId: string,
	stepId: string,
	expected: { runner: QuotaRunner; kind: string; phase: string; manual: boolean; branch: string | null },
): ReturnType<typeof getActiveQuotaWait> & object {
	assert.equal(getWorkflow(workflowId)?.status, "quota_wait");
	const wait = getActiveQuotaWait(workflowId);
	assert.ok(wait, "one active quota wait");
	assert.equal(wait.stepId, stepId);
	assert.equal(wait.runner, expected.runner);
	assert.deepEqual(wait.operation, { kind: expected.kind, phase: expected.phase, manual: expected.manual, branch: expected.branch });
	assert.equal(wait.thresholdPercent, 90);
	assert.equal(wait.checks, 1);
	assert.equal(wait.pausedByOperator, false);
	assert.equal(wait.clearedAt, null);
	assert.equal(listQuotaWaits(workflowId).length, 1, "at most one row");
	// The step is never in flight while it waits, and nothing failed or recovered.
	const step = getStep(stepId)!;
	assert.notEqual(step.status, "running");
	assert.notEqual(step.status, "queued");
	assert.equal(step.startedAt === null || step.status === "failed" || step.status === "done", true);
	assert.equal(listRecoveries(workflowId).length, 0, "no Failure recovery");
	// The G5 event, and the status event carrying quota_wait.
	const waiting = events(workflowId, "workflow.quota_wait");
	assert.equal(waiting.length, 1);
	assert.deepEqual(Object.keys(waiting[0]).sort(), G5_KEYS);
	assert.equal(waiting[0].state, "waiting");
	assert.equal(waiting[0].outcome, null);
	assert.equal(waiting[0].step_id, stepId);
	assert.deepEqual(waiting[0].operation, wait.operation);
	assert.equal(waiting[0].threshold_percent, 90);
	assert.equal(waiting[0].harness, expected.runner, "K3: the harness is the launch's effective runner");
	assert.equal(waiting[0].effective_threshold, 90);
	assert.equal(waiting[0].effectiveThreshold, 90);
	assert.equal(waiting[0].checks, 1);
	assert.equal(waiting[0].paused_by_operator, false);
	assert.equal(events(workflowId, "workflow.status_changed").at(-1)?.to, "quota_wait");
	return wait;
}

// ---------------------------------------------------------------------------------
// The table

test("migration: an existing database gets the quota_waits table (one active row per workflow); old workflows read quotaWait null", async () => {
	const table = open().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quota_waits'").get();
	assert.ok(table, "the quota_waits table exists");
	const index = open().prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_quota_waits_active'").get() as { sql: string };
	assert.match(index.sql, /UNIQUE INDEX/);
	assert.match(index.sql, /WHERE cleared_at IS NULL/);
	const legacy = await api("GET", "/api/workflows/legacy-wf");
	assert.equal(legacy.status, 200);
	assert.equal(legacy.json.workflow.quotaWait, null);

	// At most one active row: a second wait for the same workflow keeps the first.
	const input = {
		workflowId: "legacy-wf",
		stepId: "s1",
		runner: "claude" as const,
		model: null,
		accountKey: null,
		operation: { kind: "exec" as const, phase: "exec" as const, manual: false, branch: null },
		reason: "claude five_hour 91% > 90%",
		thresholdPercent: 90,
		blockingWindows: [{ kind: "five_hour" as const, scope: null, usedPercent: 91, resetsAt: FIVE_HOUR_RESET }],
		nextCheckAt: FIVE_HOUR_RESET,
		pausedByOperator: false,
		replay: {
			mode: "exec" as const,
			resumeSession: null,
			retryReason: null,
			timedOut: false,
			manual: false,
			branchTask: null,
			recovery: null,
			recoveryId: null,
			stepStatus: "pending" as const,
			workflowStatus: null,
			retryReleased: false,
		},
	};
	const first = insertQuotaWait(input);
	assert.equal(first.created, true);
	const second = insertQuotaWait({ ...input, stepId: "s2" });
	assert.equal(second.created, false);
	assert.equal(second.wait.id, first.wait.id);
	assert.equal(listQuotaWaits("legacy-wf").length, 1);
	open().prepare("DELETE FROM quota_waits WHERE workflow_id = 'legacy-wf'").run();
});

// ---------------------------------------------------------------------------------
// The engine's next step

test("engine exec over the five-hour window: quota_wait, nothing launched, G3 on the API, G5 queued", async () => {
	setUsage("claude", 91, 10);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	const before = getStep(step.id)!;
	await startWorkflow(workflow.id, cfg, log, [step.id]);

	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "exec", phase: "exec", manual: false, branch: null });
	const after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.startedAt, null);
	assert.equal(after.retryCount, 0);
	assert.equal(after.sessionId, null);
	assert.equal(after.phase, "exec");
	assert.equal(after.callbackToken, before.callbackToken, "no token rotation");
	assert.equal(posts(workflow.agentName).length, 0, "nothing reached the broker");
	assert.equal(events(workflow.id, "step.started").length, 0, "no step.started");
	assert.equal(wait.model, "haiku");
	assert.equal(wait.accountKey, FAKE_ACCOUNT_KEY);
	assert.deepEqual(wait.blockingWindows, [{ kind: "five_hour", scope: null, usedPercent: 91, resetsAt: FIVE_HOUR_RESET }]);
	assert.equal(wait.reason, "claude five_hour 91% > 90%");
	assert.ok(Date.parse(wait.nextCheckAt) >= Date.parse(FIVE_HOUR_RESET));
	assert.equal(wait.replay.mode, "exec");
	assert.equal(wait.replay.manual, false);
	assert.equal(wait.replay.stepStatus, "pending");

	// GET /api/workflows/:id and the list carry exactly the G3 object, without the replay.
	const detail = await api("GET", `/api/workflows/${workflow.id}`);
	assert.equal(detail.status, 200);
	assert.equal(detail.json.workflow.status, "quota_wait");
	const quotaWait = detail.json.workflow.quotaWait;
	assert.deepEqual(Object.keys(quotaWait).sort(), G3_KEYS);
	assert.equal(quotaWait.id, wait.id);
	assert.equal(quotaWait.runner, "claude");
	assert.equal(quotaWait.stepId, step.id);
	assert.deepEqual(quotaWait.operation, { kind: "exec", phase: "exec", manual: false, branch: null });
	assert.deepEqual(quotaWait.blockingWindows, [{ kind: "five_hour", scope: null, usedPercent: 91, resetsAt: FIVE_HOUR_RESET }]);
	assert.equal(quotaWait.thresholdPercent, 90);
	assert.equal(quotaWait.harness, "claude");
	assert.equal(quotaWait.effectiveThreshold, 90);
	assert.ok(Date.parse(quotaWait.nextCheckAt) >= Date.parse(FIVE_HOUR_RESET));
	assert.equal(quotaWait.checks, 1);
	assert.equal(quotaWait.pausedByOperator, false);
	assert.equal(quotaWait.since, quotaWait.lastCheckAt);
	const idle = agentWorkflow();
	const list = await api("GET", "/api/workflows");
	const listed = (list.json.workflows as Record<string, any>[]).find((w) => w.id === workflow.id)!;
	assert.equal(listed.status, "quota_wait");
	assert.deepEqual(listed.quotaWait, quotaWait);
	assert.equal((list.json.workflows as Record<string, any>[]).find((w) => w.id === idle.id)!.quotaWait, null);

	// The read-path heal and the timeout sweep leave it alone.
	expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1 }, log);
	expireStale(cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getStep(step.id)?.status, "pending");

	// Start and ▶ are refused while the wait holds the launch; nobody may force INTO quota_wait.
	const start = await api("POST", `/api/workflows/${workflow.id}/start`, { stepIds: [step.id] });
	assert.equal(start.status, 409);
	assert.equal(start.json.error, "quota_wait");
	const run = await api("POST", `/api/workflows/${workflow.id}/steps/${step.id}/run`);
	assert.equal(run.status, 409);
	assert.equal(run.json.error, "quota_wait");
	const forced = await api("POST", `/api/workflows/${idle.id}/status`, { status: "quota_wait" });
	assert.equal(forced.status, 400);
	assert.equal(getWorkflow(idle.id)?.status, "draft");
	assert.equal(posts(workflow.agentName).length, 0, "still nothing launched");
});

test("engine exec over the weekly window: quota_wait with blockingWindows [weekly 91]", async () => {
	setUsage("claude", 10, 91);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "exec", phase: "exec", manual: false, branch: null });
	assert.deepEqual(wait.blockingWindows, [{ kind: "weekly", scope: null, usedPercent: 91, resetsAt: WEEKLY_RESET }]);
	assert.ok(Date.parse(wait.nextCheckAt) >= Date.parse(WEEKLY_RESET));
	assert.equal(posts(workflow.agentName).length, 0);
});

test("allow: exactly at the threshold (90/90) the step is dispatched as before", async () => {
	setUsage("claude", 90, 90);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(events(workflow.id, "step.started").length, 1);
	assert.deepEqual(reads, ["claude"]);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s-allow" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

test("unknown: an unavailable reading launches, with one secret-free 'quota unknown' log line", async () => {
	setUsage("claude", 99, 99, { unavailable: "timeout" });
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	const logStart = logs.length;
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(getActiveQuotaWait(workflow.id), null);
	const lines = logs.slice(logStart).filter((line) => line.startsWith("quota unknown:"));
	assert.equal(lines.length, 1);
	assert.match(lines[0]!, /^quota unknown: runner=claude reason=timeout /);
	assert.ok(!lines[0]!.includes(FAKE_ACCOUNT_KEY));
	assert.ok(!/token|secret|@|Bearer/i.test(lines[0]!));
});

// ---------------------------------------------------------------------------------
// ▶ runs

test("manual ▶ run: deferred with operation.manual true; retry count, result and session untouched", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	open().prepare("UPDATE steps SET retry_count = 2, result = 'earlier result', session_id = 'earlier-session' WHERE id = ?").run(step.id);
	await runStep(workflow.id, step.id, cfg, log);
	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "exec", phase: "exec", manual: true, branch: null });
	assert.equal(wait.replay.manual, true);
	const after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.retryCount, 2, "startManualRun never ran");
	assert.equal(after.result, "earlier result");
	assert.equal(after.sessionId, "earlier-session");
	assert.equal(after.manualRun, false);
	assert.equal(posts(workflow.agentName).length, 0);
	assert.equal(events(workflow.id, "step.started").length, 0);

	// A ▶ on a DONE step that is deferred leaves it done (and its result).
	const other = agentWorkflow();
	const done = addStep(other.id, "Reply exactly QA-OK", {});
	open().prepare("UPDATE steps SET status = 'done', result = 'kept', finished_at = ? WHERE id = ?").run(new Date().toISOString(), done.id);
	open().prepare("UPDATE workflows SET status = 'completed' WHERE id = ?").run(other.id);
	await runStep(other.id, done.id, cfg, log);
	assertDeferred(other.id, done.id, { runner: "claude", kind: "exec", phase: "exec", manual: true, branch: null });
	assert.equal(getStep(done.id)?.status, "done");
	assert.equal(getStep(done.id)?.result, "kept");
	assert.equal(getActiveQuotaWait(other.id)?.replay.stepStatus, "done");
	expireStale(cfg, log);
	assert.equal(getWorkflow(other.id)?.status, "quota_wait", "the heal does not settle it back to completed");
	assert.equal(posts(other.agentName).length, 0);
});

// ---------------------------------------------------------------------------------
// Judges and retries

test("judge: deferred after the exec result came in; the result, session and retry count are kept, nothing re-runs", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(posts(workflow.agentName).length, 1, "exec dispatched");
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "sess-judge" }, cfg, log);

	assertDeferred(workflow.id, step.id, { runner: "claude", kind: "judge", phase: "judge", manual: false, branch: null });
	const after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.phase, "judge");
	assert.equal(after.result, "QA-OK written");
	assert.equal(after.sessionId, "sess-judge");
	assert.equal(after.retryCount, 0);
	assert.equal(after.startedAt, null);
	assert.equal(getWorkflow(workflow.id)?.lastSessionId, "sess-judge");
	assert.equal(posts(workflow.agentName).length, 1, "no judge dispatched, the work not re-run");
	assert.deepEqual(
		events(workflow.id, "step.started").map((e) => e.phase),
		["exec"],
		"no judge step.started",
	);
	assert.equal(events(workflow.id, "step.failed").length, 0);
	expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1 }, log);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getStep(step.id)?.status, "pending", "never timed out");
});

test("a launch deferred while the operator has the workflow paused: it stays paused, the wait is marked pausedByOperator", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	pauseWorkflow(workflow.id);
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "sess-paused" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "paused");
	const wait = getActiveQuotaWait(workflow.id);
	assert.ok(wait);
	assert.equal(wait.pausedByOperator, true);
	assert.deepEqual(wait.operation, { kind: "judge", phase: "judge", manual: false, branch: null });
	assert.equal(getStep(step.id)?.status, "pending");
	assert.equal(posts(workflow.agentName).length, 1);
	const waiting = events(workflow.id, "workflow.quota_wait");
	assert.equal(waiting.length, 1);
	assert.equal(waiting[0].paused_by_operator, true);
	const detail = await api("GET", `/api/workflows/${workflow.id}`);
	assert.equal(detail.json.workflow.quotaWait.pausedByOperator, true);
	expireStale(cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "paused");
});

test("retry after a judge's rejection: deferred with its reason; no retry is consumed while it waits", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote QA-NO", sessionId: "sess-r" }, cfg, log);
	assert.equal(posts(workflow.agentName).length, 2, "exec + judge");
	setUsage("claude", 10, 92);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "it says QA-NO" }), sessionId: "sess-r" }, cfg, log);

	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "retry", phase: "exec", manual: false, branch: null });
	assert.equal(wait.replay.retryReason, "it says QA-NO");
	assert.equal(wait.replay.resumeSession, true);
	const after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.retryCount, 0, "entering the wait consumes no retry: the count is what it was before the rejection");
	assert.equal(wait.replay.retryReleased, true, "the resume takes it when the retry launches");
	assert.equal(after.retryAt, null, "the wait owns the retry, not a timer");
	assert.equal(posts(workflow.agentName).length, 2, "the retry was not dispatched");
	assert.deepEqual(
		events(workflow.id, "step.started").map((e) => e.phase),
		["exec", "judge"],
	);
});

test("retry after a ▶ run's judge rejection: deferred as a manual retry", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 1 });
	await runStep(workflow.id, step.id, cfg, log);
	await onStepResult(step.id, { ok: true, result: "wrote QA-NO", sessionId: "sess-m" }, cfg, log);
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "sess-m" }, cfg, log);
	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "retry", phase: "exec", manual: true, branch: null });
	assert.equal(wait.replay.manual, true);
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry consumed while it waits");
	assert.equal(getStep(step.id)?.manualRun, true, "still a ▶ run");
	assert.equal(posts(workflow.agentName).length, 2);
});

test("timeout retry: deferred, the retry the sweep counted given back while it waits; no failure, no recovery", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(posts(workflow.agentName).length, 1);
	promoteQueuedToRunning(step.id);
	open().prepare("UPDATE steps SET started_at = ?, last_progress_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", step.id);
	setUsage("claude", 96, 10);
	expireStale({ ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 1_000 }, log);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the timeout retry is deferred");

	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "timeout_retry", phase: "exec", manual: false, branch: null });
	assert.equal(wait.replay.timedOut, true);
	assert.equal(wait.replay.resumeSession, true);
	const after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.retryCount, 0, "no retry consumed while it waits");
	assert.equal(wait.replay.retryReleased, true);
	assert.equal(after.retryAt, null);
	assert.equal(posts(workflow.agentName).length, 1, "only the first run; the timed-out run was killed, the retry not sent");
	assert.equal(
		events(workflow.id, "step.started").filter((e) => e.after_timeout === true).length,
		0,
		"no step.started for the retry",
	);
	assert.equal(getStep(step.id)?.recoveryCount, 0);
});

// ---------------------------------------------------------------------------------
// Command steps

function commandStep(workflowId: string, source: string, options: Record<string, unknown> = {}) {
	const pipeline = insertPipeline({ source: `name: quota-pipe-${++seq}\nsteps:\n  - run: ${source}\n`, approve: true });
	return addStep(workflowId, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {}, ...options });
}

test("command steps without a branch task are never gated, whatever the quota", async () => {
	setUsage("claude", 99, 99);
	setUsage("codex", 99, 99);
	const workflow = agentWorkflow();
	const step = commandStep(workflow.id, "echo QA-echo");
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the pipeline completes");
	assert.equal(getStep(step.id)?.status, "done");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
	assert.deepEqual(reads, [], "no quota was read for a pipeline");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	assert.equal(events(workflow.id, "workflow.status_changed").some((e) => e.to === "quota_wait"), false);
});

test("on-success branch agent: deferred after its pipeline ran once; the pipeline's report is kept", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = commandStep(workflow.id, "echo QA-echo", { onSuccessTask: "Reply exactly QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the branch agent is deferred");

	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "branch", phase: "on_success", manual: false, branch: "on_success" });
	assert.deepEqual(wait.replay.branchTask, { branch: "on_success", task: "Reply exactly QA-OK" });
	const after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.phase, "on_success");
	assert.match(after.result ?? "", /QA-echo|success|passed/i, "the pipeline report stays the step's result");
	assert.equal(after.retryCount, 0);
	assert.equal(listPipelineRunsForStep(step.id).length, 1, "the pipeline ran once");
	assert.equal(posts(workflow.agentName).length, 0, "no branch agent dispatched");
	assert.equal(events(workflow.id, "step.started").filter((e) => e.phase === "on_success").length, 0);
});

test("on-failure branch agent: deferred after a failed pipeline; the failure is kept, no recovery", async () => {
	setUsage("claude", 10, 97);
	const workflow = agentWorkflow();
	const step = commandStep(workflow.id, "exit 3", { onFailureTask: "Explain why it failed", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the on-failure agent is deferred");

	assertDeferred(workflow.id, step.id, { runner: "claude", kind: "branch", phase: "on_failure", manual: false, branch: "on_failure" });
	const after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.phase, "on_failure");
	assert.ok(after.error, "the attempt's error is kept");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
	assert.equal(posts(workflow.agentName).length, 0);
	assert.equal(after.recoveryCount, 0);
});

test("retry after a failure: the pipeline's retry runs, then its on-success agent waits; retry count kept, two runs", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = commandStep(workflow.id, "test -f qa-flag || { touch qa-flag; exit 1; }", {
		onSuccessTask: "Reply exactly QA-OK",
		maxRetries: 1,
	});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the retried attempt's agent is deferred");

	assertDeferred(workflow.id, step.id, { runner: "claude", kind: "branch", phase: "on_success", manual: false, branch: "on_success" });
	assert.equal(listPipelineRunsForStep(step.id).length, 2, "the failed run and its retry");
	assert.equal(getStep(step.id)?.retryCount, 1);
	assert.equal(posts(workflow.agentName).length, 0);
});

// ---------------------------------------------------------------------------------
// Standalone steps: their own runner and model

test("a standalone codex step in a claude workflow is gated on codex, not on claude", async () => {
	// Claude over, codex under: the standalone step runs.
	setUsage("claude", 95, 95);
	setUsage("codex", 20, 20);
	const workflow = agentWorkflow();
	const own = addStep(workflow.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "codex" });
	await startWorkflow(workflow.id, cfg, log, [own.id]);
	const ownHook = `${workflow.agentName}-standalone-${own.id.slice(0, 8)}`;
	assert.equal(posts(ownHook).length, 1, "dispatched to its own hook");
	assert.deepEqual(reads, ["codex"]);
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(getWorkflow(workflow.id)?.status, "running");

	// Claude under, codex over: step 1 (claude) runs and is done, step 2 (codex) waits.
	setUsage("claude", 20, 20);
	setUsage("codex", 10, 95);
	reads.length = 0;
	const second = agentWorkflow();
	const first = addStep(second.id, "Reply exactly QA-OK", {});
	const codexStep = addStep(second.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "codex" });
	setStepSession(codexStep.id, "an-earlier-run");
	await startWorkflow(second.id, cfg, log, [first.id, codexStep.id]);
	assert.equal(posts(second.agentName).length, 1);
	await onStepResult(first.id, { ok: true, result: "QA-OK", sessionId: "sess-main" }, cfg, log);
	assert.equal(getStep(first.id)?.status, "done");

	const wait = assertDeferred(second.id, codexStep.id, { runner: "codex", kind: "exec", phase: "exec", manual: false, branch: null });
	assert.deepEqual(wait.blockingWindows, [{ kind: "weekly", scope: null, usedPercent: 95, resetsAt: WEEKLY_RESET }]);
	assert.deepEqual(reads, ["claude", "codex"]);
	const codexHook = `${second.agentName}-standalone-${codexStep.id.slice(0, 8)}`;
	assert.equal(posts(codexHook).length, 0);
	const hooks = (JSON.parse(fs.readFileSync(path.join(tmpHome, "hooks.json"), "utf8")) as { hooks: Record<string, unknown> }).hooks;
	assert.equal(codexHook in hooks, false, "its own hook was not created");
	assert.equal(getStep(codexStep.id)?.sessionId, "an-earlier-run", "no first-attempt session reset");
});

// ---------------------------------------------------------------------------------
// The Failure recovery agent: the workflow's runner with its recovery model

test("Failure recovery: gated on the recovery model; deferred before its row, count or hook exist", async () => {
	// The opus-scoped window applies to the recovery model, not to the workflow's haiku.
	setUsage("claude", 10, 10, { scoped: { scope: "opus", used: 95 } });
	const workflow = agentWorkflow({ model: "haiku", recoveryModel: "claude-opus-5-5" });
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote QA-NO", sessionId: "sess-rec" }, cfg, log);
	assert.equal(posts(workflow.agentName).length, 2, "exec and judge ran on haiku");
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "sess-rec" }, cfg, log);

	const wait = assertDeferred(workflow.id, step.id, { runner: "claude", kind: "recovery", phase: "judge", manual: false, branch: null });
	assert.equal(wait.model, "claude-opus-5-5");
	assert.deepEqual(wait.blockingWindows, [{ kind: "weekly", scope: "opus", usedPercent: 95, resetsAt: WEEKLY_RESET }]);
	assert.deepEqual(wait.replay.recovery, { failureKind: "judge_rejected", reason: wait.replay.recovery?.reason });
	assert.match(wait.replay.recovery?.reason ?? "", /rejected by the judge/);
	assert.equal(getStep(step.id)?.status, "failed", "the judge's final rejection, as before");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "no recovery counted");
	assert.equal(posts(`${workflow.agentName}-recovery`).length, 0, "no recovery agent dispatched");
	assert.equal(events(workflow.id, "step.recovery").length, 0);
	expireStale(cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait", "never settled to failed");
});

// ---------------------------------------------------------------------------------
// Target planners, milestones and the scheduler

test("a Target planner's wake step is gated like any step", async () => {
	setUsage("claude", 93, 10);
	const planner = agentWorkflow();
	const appended = await appendAndRun(planner.id, { description: "Wake: milestone 1 is done." }, cfg, log);
	assertDeferred(planner.id, appended.step.id, { runner: "claude", kind: "exec", phase: "exec", manual: false, branch: null });
	assert.equal(posts(planner.agentName).length, 0);
});

test("milestones treat quota_wait as active (never failed or done, no failure wake); appends queue behind it", async () => {
	assert.equal(deriveMilestoneStatus(false, ["quota_wait"]), "running");
	assert.equal(deriveMilestoneStatus(false, ["failed", "quota_wait"]), "running");
	assert.equal(deriveMilestoneStatus(false, ["completed", "quota_wait"]), "running");
	assert.equal(deriveMilestoneStatus(false, ["failed"]), "failed");

	installTargetWakes(cfg, log);
	try {
		const target = createTarget({ name: `QA-quota-target-${++seq}`, status: "active" });
		const planner = agentWorkflow();
		setTargetPlanner(target.id, planner.id);
		const milestone = addMilestone(target.id, { title: "M1" });
		const member = agentWorkflow();
		setWorkflowMilestone(member.id, milestone.id);
		const step = addStep(member.id, "Reply exactly QA-OK", { recoverOnFailure: true });
		setUsage("claude", 95, 10);
		await startWorkflow(member.id, cfg, log, [step.id]);
		await whenTargetWakesIdle();
		assert.equal(getWorkflow(member.id)?.status, "quota_wait");
		assert.equal(listTargetWakes(target.id).length, 0, "no wake");
		assert.equal(listTargetLog(target.id).some((e) => e.kind === "fail"), false, "no failure entry");
		const detail = await api("GET", `/api/targets/${target.id}`);
		assert.equal(detail.status, 200);
		const shown = (detail.json.target.milestones as Record<string, any>[]).find((m) => m.id === milestone.id)!;
		assert.equal(shown.status, "running");
		assert.equal(listSteps(planner.id).length, 0, "the planner got no wake step");

		// A hub-appended step on a quota_wait workflow queues behind the deferred launch.
		const queued = await appendAndRun(member.id, { description: "Another step" }, cfg, log);
		assert.equal(queued.action, "queued");
		assert.equal(getWorkflow(member.id)?.status, "quota_wait");
		assert.equal(posts(member.agentName).length, 0);
	} finally {
		uninstallTargetWakes();
	}
});

// ---------------------------------------------------------------------------------
// A launch that changes while its quota is being read (code review, PR #154)

test("a standalone step whose runner changes while its quota is read is gated on the new runner", async () => {
	setUsage("claude", 20, 20);
	setUsage("codex", 10, 95);
	const workflow = agentWorkflow();
	const own = addStep(workflow.id, "Reply exactly QA-OK", { kind: "standalone" });
	duringRead = () => {
		editStep(workflow.id, own.id, own.description, { standaloneRunner: "codex" });
	};
	await startWorkflow(workflow.id, cfg, log, [own.id]);
	const wait = assertDeferred(workflow.id, own.id, { runner: "codex", kind: "exec", phase: "exec", manual: false, branch: null });
	assert.deepEqual(wait.blockingWindows.map((w) => [w.kind, w.usedPercent]), [["weekly", 95]]);
	assert.deepEqual(reads, ["claude", "codex"], "read again for the runner the launch now uses");
	assert.equal(posts(`${workflow.agentName}-standalone-${own.id.slice(0, 8)}`).length, 0, "the earlier claude decision launched nothing");
});

test("a step deselected while its quota is read is not launched; the engine goes on with the next selected step", async () => {
	// Allowed: the deselected step does not run, the next one does.
	setUsage("claude", 20, 20);
	const workflow = agentWorkflow();
	const first = addStep(workflow.id, "Reply exactly QA-FIRST", {});
	const second = addStep(workflow.id, "Reply exactly QA-SECOND", {});
	duringRead = () => {
		setWorkflowStepSelection(workflow.id, [second.id]);
	};
	await startWorkflow(workflow.id, cfg, log, [first.id, second.id]);
	const sent = posts(workflow.agentName);
	assert.equal(sent.length, 1);
	assert.equal(sent[0]!.body.jobId, second.id);
	assert.equal(getStep(first.id)?.status, "pending");
	assert.equal(getStep(first.id)?.startedAt, null);

	// Blocked: no wait is created for the deselected step; the next one waits.
	setUsage("claude", 95, 20);
	const blocked = agentWorkflow();
	const a = addStep(blocked.id, "Reply exactly QA-A", {});
	const b = addStep(blocked.id, "Reply exactly QA-B", {});
	duringRead = () => {
		setWorkflowStepSelection(blocked.id, [b.id]);
	};
	await startWorkflow(blocked.id, cfg, log, [a.id, b.id]);
	assert.equal(getActiveQuotaWait(blocked.id)?.stepId, b.id, "the wait holds the selected step, never the deselected one");
	assert.equal(posts(blocked.agentName).length, 0);
});

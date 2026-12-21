/**
 * Usage protection, rechecking and resuming a quota wait (milestone 2 D3;
 * contract rows G4 recheck route, G5 updates and clears, G6).
 *
 * What is pinned down:
 *  - a recheck re-reads the effective runner WITH refresh and evaluates every
 *    applicable window with the CURRENT settings; still blocked → the wait is
 *    updated (reason, blockingWindows, lastCheckAt, nextCheckAt, checks) and
 *    nothing launches;
 *  - renewal → the wait is claimed atomically and the deferred operation is
 *    replayed exactly once through its original path with its stored options:
 *    exec, ▶ run, judge, judge-rejection retry (its reason), timeout retry (its
 *    flag), branch on_success / on_failure (their task), the recovery agent
 *    (its recovery, recorded on the wait) — never re-running completed work and
 *    never consuming another retry;
 *  - 10 concurrent rechecks plus a tick → one dispatch (both the coalesced API
 *    path and uncoalesced rechecks racing on the claim);
 *  - persistence across a hub restart (database closed and reopened, boot path
 *    run), a laptop sleep (one big clock jump), the unavailable-reading backoff
 *    before and after the blocking window's reset, the periodic tick itself;
 *  - the operator: Pause, Resume, Abort, Restart, Delete, Archive, edit and
 *    deselect; manual-review gates and schedules are unaffected; Start does not
 *    launch a second copy;
 *  - POST /api/workflows/:id/quota-wait/recheck (G4) and the G5 events.
 *
 * Fakes only: a fake quota reader and a fake clock injected into
 * `_quotaLaunchImpl`, a local fake awb broker, one-line shell pipelines.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-resume-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");
process.env.CODEX_HOME = path.join(tmpHome, "codex");
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}

// --- the fake awb broker ---------------------------------------------------------
interface BrokerRequest {
	path: string;
	headers: http.IncomingHttpHeaders;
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
		brokerRequests.push({ path: req.url ?? "", headers: req.headers, body });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const db = await import("./db.ts");
const { closeDatabase, consumeHeldRetry, getStep, getWorkflow, listRecoveries, open, promoteQueuedToRunning, resumeHeldStep, saveReportSettings } = db;
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { listPipelineRunsForStep } = await import("./pipeline-runs.ts");
const { saveQuotaSettings } = await import("./quota-gate.ts");
const { _quotaLaunchImpl, claimQuotaWait, getActiveQuotaWait, getQuotaWait, listQuotaWaits, setQuotaWaitReplay } = await import("./quota-wait.ts");
const {
	QUOTA_UNAVAILABLE_BACKOFF_MS,
	addStep,
	continueStep,
	createWorkflow,
	expireStale,
	failCommandStepsLeftByRestart,
	onStepResult,
	performQuotaRecheck,
	rearmQuotaWaits,
	reconcileOrphanRetryWaits,
	recheckQuotaWait,
	runQuotaWaitTick,
	runStep,
	setQuotaWaitRuntime,
	setSchedule,
	setWorkflowStepSelection,
	startQuotaWaitTicker,
	startWorkflow,
} = await import("./workflow.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");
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
// The engine context the edit / deselect paths continue the engine with (the daemon sets it).
setQuotaWaitRuntime({ cfg, log });

saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the fake clock and the fake quota reader --------------------------------------
const BASE = Date.parse("2026-12-19T12:00:00.000Z");
const HOUR = 3_600_000;
const MIN = 60_000;
let clockNow = BASE;
const FIVE_HOUR_RESET = new Date(BASE + 2 * HOUR).toISOString();
const WEEKLY_RESET = new Date(BASE + 72 * HOUR).toISOString();

interface Usage {
	five: number;
	weekly: number;
	scoped?: { scope: string; used: number };
	unavailable?: QuotaReason;
	fiveReset?: string;
}
const usage: Record<QuotaRunner, Usage> = { claude: { five: 10, weekly: 10 }, codex: { five: 10, weekly: 10 }, copilot: { five: 10, weekly: 10 } };
const reads: { runner: QuotaRunner; refresh: boolean }[] = [];

function fakeReading(runner: QuotaRunner): QuotaReading {
	const u = usage[runner];
	if (u.unavailable) {
		return { runner, accountKey: null, plan: null, status: "unavailable", reason: u.unavailable, source: "simulated", fetchedAt: null, ageSeconds: null, windows: [] };
	}
	const windows: QuotaWindow[] = [
		{ kind: "five_hour", scope: null, usedPercent: u.five, resetsAt: u.fiveReset ?? FIVE_HOUR_RESET, windowMinutes: 300 },
		{ kind: "weekly", scope: null, usedPercent: u.weekly, resetsAt: WEEKLY_RESET, windowMinutes: 10080 },
	];
	if (u.scoped) windows.push({ kind: "weekly", scope: u.scoped.scope, usedPercent: u.scoped.used, resetsAt: WEEKLY_RESET, windowMinutes: 10080 });
	return {
		runner,
		accountKey: "0123456789abcdef0123456789abcdef",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date(clockNow).toISOString(),
		ageSeconds: 0,
		windows,
	};
}

_quotaLaunchImpl.clock = () => clockNow;
_quotaLaunchImpl.read = async (runner, options) => {
	reads.push({ runner, refresh: options.refresh === true });
	// A real reading takes a moment: let concurrent callers overlap.
	await new Promise((resolve) => setTimeout(resolve, 5));
	return fakeReading(runner);
};

function setUsage(runner: QuotaRunner, five: number, weekly: number, extra: Partial<Usage> = {}): void {
	usage[runner] = { five, weekly, ...extra };
}

beforeEach(() => {
	clockNow = BASE;
	setUsage("claude", 10, 10);
	setUsage("codex", 10, 10);
	reads.length = 0;
	// Every test starts with no active wait: a wait an earlier test left behind
	// must not be counted (or resumed) by this test's ticks.
	open().prepare("UPDATE quota_waits SET cleared_at = ?, outcome = 'cancelled' WHERE cleared_at IS NULL").run(new Date(BASE).toISOString());
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	_quotaLaunchImpl.clock = () => Date.now();
	setQuotaWaitRuntime(null);
	server.close();
	broker.close();
	for (const dir of workdirs) fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- helpers -----------------------------------------------------------------------

function freshWorkdir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-resume-wd-"));
	workdirs.push(dir);
	return dir;
}

let seq = 0;
function agentWorkflow(options: { model?: string; recoveryModel?: string } = {}) {
	return createWorkflow(`resume wf ${++seq}`, {
		workdir: freshWorkdir(),
		runner: "claude",
		model: options.model ?? "haiku",
		permissionMode: "bypassPermissions",
		...(options.recoveryModel ? { recoveryModel: options.recoveryModel } : {}),
	});
}

function commandStep(workflowId: string, source: string, options: Record<string, unknown> = {}) {
	const pipeline = insertPipeline({ source: `name: resume-pipe-${++seq}\nsteps:\n  - run: ${source}\n`, approve: true });
	return addStep(workflowId, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {}, ...options });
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

const recheck = (workflowId: string) => api("POST", `/api/workflows/${workflowId}/quota-wait/recheck`);

function posts(hookName: string): BrokerRequest[] {
	return brokerRequests.filter((r) => r.path === `/hook/${hookName}`);
}

function aborts(hookName: string): BrokerRequest[] {
	return brokerRequests.filter((r) => r.path === `/hook/${hookName}/abort`);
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

/** A claude workflow with one agent step whose engine launch is deferred (five_hour 91). */
async function deferredExec(stepOptions: Record<string, unknown> = {}) {
	setUsage("claude", 91, 10);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", stepOptions);
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	return { workflow, step, wait: getActiveQuotaWait(workflow.id)! };
}

/** The last G5 event of a workflow. */
const lastQuotaEvent = (workflowId: string) => events(workflowId, "workflow.quota_wait").at(-1)!;

// ---------------------------------------------------------------------------------
// The recheck route and a recheck that is still blocked

test("recheck still over: the wait is updated (reason, windows, lastCheckAt, nextCheckAt, checks) and nothing launches", async () => {
	const { workflow, step, wait } = await deferredExec();
	assert.equal(wait.checks, 1);
	setUsage("claude", 93, 10);
	clockNow = BASE + 10 * MIN;
	reads.length = 0;
	const res = await recheck(workflow.id);
	assert.equal(res.status, 200);
	assert.deepEqual(Object.keys(res.json).sort(), ["quotaWait", "resumed"]);
	assert.equal(res.json.resumed, false);
	const quotaWait = res.json.quotaWait;
	assert.equal(quotaWait.id, wait.id, "the same wait");
	assert.equal(quotaWait.checks, 2);
	assert.equal(quotaWait.lastCheckAt, new Date(BASE + 10 * MIN).toISOString());
	assert.equal(quotaWait.reason, "claude five_hour 93% > 90%");
	assert.deepEqual(quotaWait.blockingWindows, [{ kind: "five_hour", scope: null, usedPercent: 93, resetsAt: FIVE_HOUR_RESET }]);
	assert.equal(quotaWait.nextCheckAt, new Date(Date.parse(FIVE_HOUR_RESET) + 60_000).toISOString());
	assert.equal(quotaWait.since, wait.since, "since never moves");
	assert.deepEqual(reads, [{ runner: "claude", refresh: true }], "one read, with refresh");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getStep(step.id)?.status, "pending");
	assert.equal(posts(workflow.agentName).length, 0);
	const updated = lastQuotaEvent(workflow.id);
	assert.equal(updated.state, "waiting");
	assert.equal(updated.checks, 2);
	assert.equal(updated.reason, "claude five_hour 93% > 90%");
	assert.equal(updated.last_check_at, quotaWait.lastCheckAt);

	// Also a weekly window that went over meanwhile: every applicable window counts.
	setUsage("claude", 50, 96);
	const both = await recheck(workflow.id);
	assert.deepEqual(
		both.json.quotaWait.blockingWindows.map((w: any) => [w.kind, w.usedPercent]),
		[["weekly", 96]],
	);
	assert.equal(both.json.quotaWait.checks, 3);
	assert.equal(posts(workflow.agentName).length, 0);
});

test("recheck evaluates with the CURRENT settings: a raised threshold lets the deferred step run", async () => {
	const { workflow } = await deferredExec();
	try {
		saveQuotaSettings({ thresholdPercent: 95 });
		const res = await recheck(workflow.id);
		assert.equal(res.json.resumed, true);
		assert.equal(res.json.quotaWait, null);
		assert.equal(posts(workflow.agentName).length, 1);
	} finally {
		saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	}
});

test("the recheck route: 409 no_quota_wait, 404 unknown, 403 without execute, listed in the route comment", async () => {
	const idle = agentWorkflow();
	const none = await recheck(idle.id);
	assert.equal(none.status, 409);
	assert.deepEqual(none.json, { error: "no_quota_wait" });
	const unknown = await recheck("no-such-workflow");
	assert.equal(unknown.status, 404);
	const source = fs.readFileSync(new URL("./server.ts", import.meta.url), "utf8");
	assert.match(source.split("*/")[0]!, /POST\s+\/api\/workflows\/:id\/quota-wait\/recheck/);

	const { workflow } = await deferredExec();
	try {
		deleteDeviceLink();
		beginDeviceLink({ origin: "https://server.example", deviceName: "quota-resume" });
		activateDeviceCredential({ deviceId: "dev_quota_resume", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
		recordOwnerSnapshot({ id: "owner_quota_resume", permissions: ["client.read"], granted: { groups: [] } }, "dev_quota_resume", "https://server.example");
		const denied = await recheck(workflow.id);
		assert.equal(denied.status, 403);
		assert.equal(denied.json.permission, "client.workflows.execute");
	} finally {
		deleteDeviceLink();
	}
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
});

// ---------------------------------------------------------------------------------
// Renewal: exactly once

test("renewal: the engine step resumes once with its options; quotaWait null, G5 cleared (resumed), the workflow completes", async () => {
	const { workflow, step, wait } = await deferredExec();
	setUsage("claude", 50, 10);
	const res = await recheck(workflow.id);
	assert.equal(res.json.resumed, true);
	assert.equal(res.json.quotaWait, null);
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getStep(step.id)?.retryCount, 0);
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(events(workflow.id, "step.started").length, 1);
	const row = getQuotaWait(wait.id)!;
	assert.equal(row.outcome, "resumed");
	assert.ok(row.clearedAt);
	const cleared = lastQuotaEvent(workflow.id);
	assert.equal(cleared.state, "cleared");
	assert.equal(cleared.outcome, "resumed");
	assert.equal((await api("GET", `/api/workflows/${workflow.id}`)).json.workflow.quotaWait, null);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s-renewed" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
	// Nothing left to recheck, and a tick launches nothing more.
	clockNow = BASE + 100 * HOUR;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(posts(workflow.agentName).length, 1);
});

test("10 concurrent API rechecks plus a tick → one dispatch", async () => {
	const { workflow, wait } = await deferredExec();
	setUsage("claude", 40, 10);
	clockNow = Date.parse(wait.nextCheckAt) + 1;
	const results = await Promise.all([
		...Array.from({ length: 10 }, () => recheck(workflow.id)),
		runQuotaWaitTick(cfg, log),
	]);
	await until(() => posts(workflow.agentName).length >= 1, "the resume");
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(posts(workflow.agentName).length, 1, "exactly one dispatch");
	// A recheck that arrives after the resume finds no wait: 409 no_quota_wait (G4).
	for (const r of results.slice(0, 10) as { status: number; json: Record<string, any> }[]) {
		assert.ok(r.status === 200 || (r.status === 409 && r.json.error === "no_quota_wait"), JSON.stringify(r));
		if (r.status === 200) assert.equal(r.json.quotaWait, null);
	}
	assert.equal(listQuotaWaits(workflow.id).length, 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(events(workflow.id, "workflow.quota_wait").filter((e) => e.outcome === "resumed").length, 1);
});

test("10 uncoalesced rechecks racing on the claim plus a tick → one dispatch, one winner", async () => {
	const { workflow, wait } = await deferredExec();
	setUsage("claude", 40, 10);
	clockNow = Date.parse(wait.nextCheckAt) + 1;
	reads.length = 0;
	const [tick, ...results] = await Promise.all([
		runQuotaWaitTick(cfg, log),
		...Array.from({ length: 10 }, () => performQuotaRecheck(wait.id, cfg, log, "api")),
	]);
	assert.ok(reads.length >= 10, "they really read concurrently");
	const winners = results.filter((r) => r.resumed).length;
	assert.ok(winners <= 1);
	assert.equal(tick, 1);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(posts(workflow.agentName).length, 1, "exactly one dispatch");
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	// The claim itself: a second claim of the same row gets nothing.
	assert.equal(claimQuotaWait(wait.id, new Date(clockNow).toISOString()), null);
});

// ---------------------------------------------------------------------------------
// Replay of every operation kind, with its options

test("replay: a ▶ run resumes as a ▶ run (its reset happens now), on the workflow's own badge", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	open().prepare("UPDATE steps SET retry_count = 2 WHERE id = ?").run(step.id);
	await runStep(workflow.id, step.id, cfg, log);
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.manual, true);
	assert.equal(getStep(step.id)?.retryCount, 2, "nothing reset while waiting");
	setUsage("claude", 20, 10);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const after = getStep(step.id)!;
	assert.equal(after.status, "queued");
	assert.equal(after.manualRun, true);
	assert.equal(after.retryCount, 0, "a ▶ run starts its count over, as it always does — no more");
	assert.equal(getWorkflow(workflow.id)?.status, "draft", "a ▶ run never sets the workflow running");
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(events(workflow.id, "step.started").at(-1)?.manual_run, true);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s-manual" }, cfg, log);
	assert.equal(getStep(step.id)?.status, "done");
});

test("replay: a judge resumes as a judge on the work's own session; the work is not re-run", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "sess-judge" }, cfg, log);
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.kind, "judge");
	setUsage("claude", 20, 10);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const judging = getStep(step.id)!;
	assert.equal(judging.status, "running");
	assert.equal(judging.phase, "judge");
	assert.equal(judging.result, "QA-OK written");
	const sent = posts(workflow.agentName);
	assert.equal(sent.length, 2, "exec + judge, no second exec");
	assert.equal(sent[1]!.headers.sessionid, "sess-judge");
	assert.match(sent[1]!.body.input ?? "", /"ok": true\|false/, "the verdict prompt");
	assert.deepEqual(
		events(workflow.id, "step.started").map((e) => e.phase),
		["exec", "judge"],
	);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: true, reason: "met" }), sessionId: "sess-judge" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

test("replay: a retry after a judge's rejection carries its reason and consumes no other retry", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "sess-retry" }, cfg, log);
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "it says QA-NO" }), sessionId: "sess-retry" }, cfg, log);
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.kind, "retry");
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry consumed while it waits");
	setUsage("claude", 20, 10);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const sent = posts(workflow.agentName);
	assert.equal(sent.length, 3, "exec, judge, and the retry");
	assert.match(sent[2]!.body.input ?? "", /it says QA-NO/, "the judge's reason reaches the retry");
	assert.equal(getStep(step.id)?.retryCount, 1, "the retry is counted when it launches, once");
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(events(workflow.id, "step.started").at(-1)?.retry_reason, "it says QA-NO");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
});

test("replay: a timeout retry carries its timeout note; the run is not killed again, no other retry consumed", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	promoteQueuedToRunning(step.id);
	open().prepare("UPDATE steps SET started_at = ?, last_progress_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", step.id);
	setUsage("claude", 95, 10);
	expireStale({ ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 1_000 }, log);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the timeout retry is deferred");
	assert.equal(getActiveQuotaWait(workflow.id)?.replay.timedOut, true);
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry consumed while it waits");
	const killed = aborts(workflow.agentName).length;
	assert.equal(killed, 1);
	setUsage("claude", 20, 10);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const sent = posts(workflow.agentName);
	assert.equal(sent.length, 2, "the first run and the retry");
	assert.match(sent[1]!.body.input ?? "", /previous attempt at this step timed out/);
	assert.equal(aborts(workflow.agentName).length, killed, "not killed again");
	assert.equal(getStep(step.id)?.retryCount, 1);
	assert.equal(events(workflow.id, "step.started").at(-1)?.after_timeout, true);
});

test("replay: the on-success branch agent gets its task; the pipeline is not re-run", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = commandStep(workflow.id, "echo QA-echo", { onSuccessTask: "Reply exactly QA-BRANCH-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the branch agent is deferred");
	setUsage("claude", 20, 10);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const sent = posts(workflow.agentName);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.body.input ?? "", /QA-BRANCH-OK/);
	assert.equal(getStep(step.id)?.status, "running");
	assert.equal(getStep(step.id)?.phase, "on_success");
	assert.equal(listPipelineRunsForStep(step.id).length, 1, "the pipeline ran once");
	await onStepResult(step.id, { ok: true, result: "QA-BRANCH-OK", sessionId: "s-branch" }, cfg, log);
	assert.equal(getStep(step.id)?.status, "done");
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
});

test("replay: the on-failure branch agent gets its task after the failed pipeline; the pipeline is not re-run", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = commandStep(workflow.id, "exit 3", { onFailureTask: "Explain QA-FAILURE", maxRetries: 0 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the on-failure agent is deferred");
	setUsage("claude", 20, 10);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const sent = posts(workflow.agentName);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.body.input ?? "", /QA-FAILURE/);
	assert.equal(getStep(step.id)?.phase, "on_failure");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
});

test("replay: the Failure recovery agent starts on its recovery model; its recovery is recorded on the wait", async () => {
	setUsage("claude", 10, 10, { scoped: { scope: "opus", used: 95 } });
	const workflow = agentWorkflow({ model: "haiku", recoveryModel: "claude-opus-5-5" });
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-rec" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "s-rec" }, cfg, log);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.operation.kind, "recovery");
	assert.equal(listRecoveries(workflow.id).length, 0);
	setUsage("claude", 10, 10, { scoped: { scope: "opus", used: 20 } });
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	const recoveries = listRecoveries(workflow.id);
	assert.equal(recoveries.length, 1);
	assert.equal(recoveries[0]!.failureKind, "judge_rejected");
	assert.equal(recoveries[0]!.reason, wait.replay.recovery?.reason);
	assert.equal(getQuotaWait(wait.id)?.replay.recoveryId, recoveries[0]!.id, "the recovery it started is on the wait");
	assert.equal(getStep(step.id)?.recoveryCount, 1);
	assert.equal(posts(`${workflow.agentName}-recovery`).length, 1);
	await api("POST", `/api/workflows/${workflow.id}/recovery/abort`);
});

// ---------------------------------------------------------------------------------
// Wall clock: restart, sleep, the tick, unavailable readings

test("restart persistence: the database closed and reopened and the boot path run → still waiting, then resumes once", async () => {
	const { workflow, step, wait } = await deferredExec();
	closeDatabase();
	const file = path.join(tmpHome, "target.db");
	const raw = new DatabaseSync(file, { readOnly: true });
	const row = raw.prepare("SELECT id, cleared_at FROM quota_waits WHERE workflow_id = ?").get(workflow.id) as { id: string; cleared_at: string | null };
	raw.close();
	assert.equal(row.id, wait.id);
	assert.equal(row.cleared_at, null, "persisted in the file");

	// The boot path, on a freshly opened database.
	assert.equal(failCommandStepsLeftByRestart(log), 0);
	assert.equal(reconcileOrphanRetryWaits(log), 0, "a quota wait is not a retry wait");
	const rearmed = rearmQuotaWaits(log);
	assert.ok(rearmed.some((w) => w.id === wait.id));
	assert.equal(getActiveQuotaWait(workflow.id)?.id, wait.id, "re-armed, not cleared");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getStep(step.id)?.status, "pending");

	// The boot tick before its time: nothing. After the reset and a renewal: once.
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 0);
	setUsage("claude", 30, 10);
	clockNow = Date.parse(wait.nextCheckAt) + 1;
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 1);
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(posts(workflow.agentName).length, 1, "once");
});

test("laptop sleep: one clock jump far past nextCheckAt → the next tick rechecks once and resumes", async () => {
	const { workflow, wait } = await deferredExec();
	clockNow = BASE + HOUR;
	reads.length = 0;
	assert.equal(await runQuotaWaitTick(cfg, log), 0, "not due yet");
	assert.equal(reads.length, 0);
	// Asleep for a day: the provider has long renewed the window.
	clockNow = BASE + 30 * HOUR;
	setUsage("claude", 3, 12, { fiveReset: new Date(BASE + 33 * HOUR).toISOString() });
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	assert.equal(reads.length, 1, "one recheck");
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(posts(workflow.agentName).length, 1);
});

test("unavailable reading: a 5-minute backoff while the blocking window has not reset, then the resume", async () => {
	const { workflow, wait } = await deferredExec();
	setUsage("claude", 0, 0, { unavailable: "timeout" });
	clockNow = BASE + 10 * MIN;
	const first = await recheck(workflow.id);
	assert.equal(first.json.resumed, false);
	assert.equal(first.json.quotaWait.nextCheckAt, new Date(BASE + 10 * MIN + QUOTA_UNAVAILABLE_BACKOFF_MS).toISOString());
	assert.equal(QUOTA_UNAVAILABLE_BACKOFF_MS, 5 * MIN);
	assert.equal(first.json.quotaWait.checks, 2);
	assert.deepEqual(first.json.quotaWait.blockingWindows, wait.blockingWindows, "the confirmed limit is kept");
	assert.match(first.json.quotaWait.reason, /unknown \(timeout\)/);
	assert.equal(posts(workflow.agentName).length, 0);
	assert.ok(logs.some((l) => l.startsWith("quota unknown: runner=claude reason=timeout")));
	// Before the backoff is over the tick does nothing; at it, still unavailable and still before the reset: again 5 minutes.
	clockNow = BASE + 12 * MIN;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	clockNow = BASE + 15 * MIN;
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	assert.equal(getActiveQuotaWait(workflow.id)?.nextCheckAt, new Date(BASE + 20 * MIN).toISOString());
	assert.equal(posts(workflow.agentName).length, 0);
	// Past the blocking window's own reset time: an unavailable reading lets it resume.
	clockNow = Date.parse(FIVE_HOUR_RESET) + MIN;
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(posts(workflow.agentName).length, 1);
});

test("the periodic tick itself rechecks a due wait on its own (unref'd interval)", async () => {
	const { workflow, wait } = await deferredExec();
	setUsage("claude", 30, 10);
	clockNow = Date.parse(wait.nextCheckAt) + 1;
	const stop = startQuotaWaitTicker(cfg, log, 20);
	try {
		// The launch is posted before the wait is marked resumed (resumeClaimedQuotaWait's
		// finish runs after the launch), so wait for both: on a slow runner the POST can be
		// seen a moment before the outcome is written.
		await until(() => posts(workflow.agentName).length === 1 && getQuotaWait(wait.id)?.outcome === "resumed", "the tick resumed it");
	} finally {
		stop();
		setQuotaWaitRuntime({ cfg, log });
	}
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
});

// ---------------------------------------------------------------------------------
// The operator

test("Pause keeps the wait (pausedByOperator) and nothing resumes on its own; Resume rechecks at once", async () => {
	const { workflow, wait } = await deferredExec();
	const paused = await api("POST", `/api/workflows/${workflow.id}/pause`);
	assert.equal(paused.status, 200);
	assert.equal(paused.json.workflow.status, "paused");
	assert.equal(paused.json.workflow.quotaWait.pausedByOperator, true);
	assert.equal(lastQuotaEvent(workflow.id).paused_by_operator, true);

	// Renewal and two ticks well past its time: nothing launches. A recheck only reads.
	setUsage("claude", 20, 10);
	clockNow = Date.parse(wait.nextCheckAt) + HOUR;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	clockNow += HOUR;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	const read = await recheck(workflow.id);
	assert.equal(read.json.resumed, false);
	assert.equal(read.json.quotaWait.pausedByOperator, true);
	assert.equal(getWorkflow(workflow.id)?.status, "paused");
	assert.equal(posts(workflow.agentName).length, 0);

	// Resume while still blocked (a window that has not reset yet) → back to quota_wait, no longer paused.
	setUsage("claude", 97, 10, { fiveReset: new Date(clockNow + HOUR).toISOString() });
	const blocked = await api("POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [wait.stepId] });
	assert.equal(blocked.status, 200);
	assert.equal(blocked.json.workflow.status, "quota_wait");
	assert.equal(blocked.json.workflow.quotaWait.pausedByOperator, false);
	assert.equal(posts(workflow.agentName).length, 0);

	// Pause again, renew, Resume → it runs, once.
	await api("POST", `/api/workflows/${workflow.id}/pause`);
	setUsage("claude", 20, 10);
	const resumed = await api("POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [wait.stepId] });
	assert.equal(resumed.json.workflow.status, "running");
	assert.equal(resumed.json.workflow.quotaWait, null);
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
});

test("Start on a quota_wait workflow does not launch a second copy", async () => {
	const { workflow, step } = await deferredExec();
	setUsage("claude", 20, 10);
	const start = await api("POST", `/api/workflows/${workflow.id}/start`, { stepIds: [step.id] });
	assert.equal(start.status, 409);
	assert.equal(posts(workflow.agentName).length, 0);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
});

test("Abort of the deferred step clears the wait without launching: the step fails as aborted", async () => {
	const { workflow, step, wait } = await deferredExec();
	const res = await api("POST", `/api/workflows/${workflow.id}/steps/${step.id}/abort`);
	assert.equal(res.status, 200);
	assert.equal(getStep(step.id)?.status, "failed");
	assert.equal(getStep(step.id)?.error, "aborted");
	assert.equal(getWorkflow(workflow.id)?.status, "failed");
	assert.equal(getQuotaWait(wait.id)?.outcome, "cancelled");
	assert.equal(res.json.workflow.quotaWait, null);
	const cleared = lastQuotaEvent(workflow.id);
	assert.equal(cleared.state, "cleared");
	assert.equal(cleared.outcome, "cancelled");
	assert.equal(listRecoveries(workflow.id).length, 0);
	setUsage("claude", 20, 10);
	clockNow = BASE + 100 * HOUR;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(posts(workflow.agentName).length, 0);
});

test("Restart clears the wait without launching it; the new run is gated again on its own", async () => {
	const { workflow, step, wait } = await deferredExec();
	setUsage("claude", 20, 10);
	const res = await api("POST", `/api/workflows/${workflow.id}/restart`, { stepIds: [step.id] });
	assert.equal(res.status, 200);
	assert.equal(getQuotaWait(wait.id)?.outcome, "cancelled", "the old wait was not resumed");
	assert.equal(posts(workflow.agentName).length, 1, "only the restart's own launch");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
});

test("Delete clears the wait without launching (cancelled event queued first); its rows go with it", async () => {
	const { workflow, wait } = await deferredExec();
	const res = await api("DELETE", `/api/workflows/${workflow.id}`);
	assert.equal(res.status, 200);
	assert.equal(getQuotaWait(wait.id), null);
	assert.equal(getWorkflow(workflow.id), null);
	const cleared = events(workflow.id, "workflow.quota_wait").find((e) => e.state === "cleared");
	assert.ok(cleared, "the cleared event was queued before the rows went");
	assert.equal(cleared.outcome, "cancelled");
	setUsage("claude", 20, 10);
	clockNow = BASE + 100 * HOUR;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(posts(workflow.agentName).length, 0);
});

test("Archive clears the wait without launching; the badge says what the steps add up to", async () => {
	const { workflow, wait } = await deferredExec();
	const res = await api("POST", `/api/workflows/${workflow.id}/archive`);
	assert.equal(res.status, 200);
	assert.ok(getWorkflow(workflow.id)?.archivedAt);
	assert.equal(getWorkflow(workflow.id)?.status, "draft");
	assert.equal(getQuotaWait(wait.id)?.outcome, "cancelled");
	assert.equal(lastQuotaEvent(workflow.id).outcome, "cancelled");
	setUsage("claude", 20, 10);
	clockNow = BASE + 100 * HOUR;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(posts(workflow.agentName).length, 0);
});

test("editing the deferred step clears the wait; the engine continues as after Resume", async () => {
	const { workflow, step, wait } = await deferredExec();
	setUsage("claude", 20, 10);
	const res = await api("PATCH", `/api/workflows/${workflow.id}/steps/${step.id}`, { description: "Reply exactly QA-EDITED" });
	assert.equal(res.status, 200);
	assert.equal(getQuotaWait(wait.id)?.outcome, "cancelled");
	await until(() => posts(workflow.agentName).length === 1, "the engine continued");
	assert.match(posts(workflow.agentName)[0]!.body.input ?? "", /QA-EDITED/, "the edited step, as edited");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
});

test("deselecting the deferred step clears the wait; the engine continues with what is still selected", async () => {
	setUsage("claude", 91, 10);
	const workflow = agentWorkflow();
	const first = addStep(workflow.id, "Reply exactly QA-FIRST", {});
	const second = addStep(workflow.id, "Reply exactly QA-SECOND", {});
	await startWorkflow(workflow.id, cfg, log, [first.id, second.id]);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.stepId, first.id);
	setUsage("claude", 20, 10);
	const res = await api("PUT", `/api/workflows/${workflow.id}/selection`, { stepIds: [second.id] });
	assert.equal(res.status, 200);
	assert.equal(getQuotaWait(wait.id)?.outcome, "cancelled");
	await until(() => posts(workflow.agentName).length === 1, "the engine continued");
	assert.equal(posts(workflow.agentName)[0]!.body.jobId, second.id);
	assert.equal(getStep(first.id)?.status, "pending");
});

test("manual-review gates are untouched: Continue works, and the next step is what waits", async () => {
	const workflow = agentWorkflow();
	const gated = addStep(workflow.id, "Reply exactly QA-GATED", { manualReview: true });
	const next = addStep(workflow.id, "Reply exactly QA-NEXT", {});
	await startWorkflow(workflow.id, cfg, log, [gated.id, next.id]);
	await onStepResult(gated.id, { ok: true, result: "QA-GATED", sessionId: "s-gate" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "waiting");
	setUsage("claude", 95, 10);
	clockNow = BASE + 100 * HOUR;
	await runQuotaWaitTick(cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "waiting", "a quota tick never touches a review");
	assert.equal(getStep(gated.id)?.status, "waiting");
	clockNow = BASE;
	await continueStep(workflow.id, gated.id, cfg, log);
	assert.equal(getStep(gated.id)?.status, "done");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getActiveQuotaWait(workflow.id)?.stepId, next.id);
	setUsage("claude", 20, 10);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(getStep(gated.id)?.status, "done", "the review is not re-opened");
	assert.equal(posts(workflow.agentName).length, 2);
});

test("schedules are unaffected: an armed instance keeps its schedule through quota ticks", async () => {
	await deferredExec();
	const scheduled = agentWorkflow();
	addStep(scheduled.id, "Reply exactly QA-OK", {});
	const armed = setSchedule(scheduled.id, { spec: { kind: "daily", time: "09:00" }, timezone: "UTC" });
	const nextRunAt = armed.nextRunAt;
	assert.equal(armed.scheduleState, "armed");
	setUsage("claude", 95, 10);
	clockNow = BASE + 100 * HOUR;
	await runQuotaWaitTick(cfg, log);
	await runQuotaWaitTick(cfg, log);
	const after = getWorkflow(scheduled.id)!;
	assert.equal(after.scheduleState, "armed");
	assert.equal(after.nextRunAt, nextRunAt);
	assert.equal(getActiveQuotaWait(scheduled.id), null);
	assert.equal(posts(scheduled.agentName).length, 0);
});

// ---------------------------------------------------------------------------------
// Code review of PR #154

test("a paused wait rechecked after renewal keeps its confirmed windows; Resume during an outage past their reset runs it once", async () => {
	const { workflow, wait } = await deferredExec();
	await api("POST", `/api/workflows/${workflow.id}/pause`);
	setUsage("claude", 20, 10);
	const checked = await recheck(workflow.id);
	assert.equal(checked.json.resumed, false, "paused: only the reading is recorded");
	assert.deepEqual(checked.json.quotaWait.blockingWindows, wait.blockingWindows, "the confirmed limit is kept");
	// The provider is unreachable at Resume, but the blocking window's own reset has passed.
	setUsage("claude", 0, 0, { unavailable: "timeout" });
	clockNow = Date.parse(FIVE_HOUR_RESET) + MIN;
	const resumed = await api("POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [wait.stepId] });
	assert.equal(resumed.json.workflow.status, "running");
	assert.equal(resumed.json.workflow.quotaWait, null);
	assert.equal(posts(workflow.agentName).length, 1);
});

test("deselecting the step of a deferred ▶ run clears its wait; a step that was never ticked keeps its ▶ wait", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await runStep(workflow.id, step.id, cfg, log);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.operation.manual, true);
	const res = await api("PUT", `/api/workflows/${workflow.id}/selection`, { stepIds: [] });
	assert.equal(res.status, 200);
	assert.equal(getQuotaWait(wait.id)?.outcome, "cancelled");
	assert.notEqual(getWorkflow(workflow.id)?.status, "quota_wait");
	setUsage("claude", 20, 10);
	clockNow = BASE + 100 * HOUR;
	await runQuotaWaitTick(cfg, log);
	assert.equal(posts(workflow.agentName).length, 0, "the deselected ▶ run never launches");

	// A ▶ run of an unticked step: pushing the (unchanged) selection does not clear it.
	clockNow = BASE;
	setUsage("claude", 95, 10);
	const other = agentWorkflow();
	const unticked = addStep(other.id, "Reply exactly QA-OK", {});
	setWorkflowStepSelection(other.id, []);
	await runStep(other.id, unticked.id, cfg, log);
	const held = getActiveQuotaWait(other.id)!;
	await api("PUT", `/api/workflows/${other.id}/selection`, { stepIds: [] });
	assert.equal(getActiveQuotaWait(other.id)?.id, held.id, "still waiting");
});

test("an interrupted claim (the hub stopped mid-launch) is re-armed at boot and resumes once", async () => {
	const { workflow, step, wait } = await deferredExec();
	setUsage("claude", 20, 10);
	// The claim committed, then the hub stopped before the launch.
	assert.ok(claimQuotaWait(wait.id, new Date(clockNow).toISOString()));
	assert.equal(await runQuotaWaitTick(cfg, log), 0, "a claimed wait is not rechecked twice");
	closeDatabase();
	rearmQuotaWaits(log);
	const rearmed = getActiveQuotaWait(workflow.id)!;
	assert.equal(rearmed.id, wait.id, "still the same wait, not lost");
	assert.equal(rearmed.claimedAt, null);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getStep(step.id)?.status, "pending");
	assert.equal(await runQuotaWaitTick(cfg, log), 1, "due at once");
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(posts(workflow.agentName).length, 1, "once");
});

test("an interrupted claim of a judge or a retry is held again at boot: the work is not repeated, the retry counted once", async () => {
	// A judge whose step the resume had already put back in flight.
	const judged = agentWorkflow();
	const judgedStep = addStep(judged.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(judged.id, cfg, log, [judgedStep.id]);
	setUsage("claude", 95, 10);
	await onStepResult(judgedStep.id, { ok: true, result: "QA-OK written", sessionId: "s-claim" }, cfg, log);
	const judgeWait = getActiveQuotaWait(judged.id)!;
	assert.ok(claimQuotaWait(judgeWait.id, new Date(clockNow).toISOString()));
	assert.ok(resumeHeldStep(judgedStep.id));
	// A retry whose resume had already taken its retry back.
	const retried = agentWorkflow();
	const retriedStep = addStep(retried.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	setUsage("claude", 10, 10);
	await startWorkflow(retried.id, cfg, log, [retriedStep.id]);
	await onStepResult(retriedStep.id, { ok: true, result: "QA-NO", sessionId: "s-claim-r" }, cfg, log);
	setUsage("claude", 95, 10);
	await onStepResult(retriedStep.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "s-claim-r" }, cfg, log);
	const retryWait = getActiveQuotaWait(retried.id)!;
	assert.equal(getStep(retriedStep.id)?.retryCount, 0);
	assert.ok(claimQuotaWait(retryWait.id, new Date(clockNow).toISOString()));
	consumeHeldRetry(retriedStep.id);
	setQuotaWaitReplay(retryWait.id, { ...retryWait.replay, retryReleased: false });

	closeDatabase();
	rearmQuotaWaits(log);
	assert.equal(getStep(judgedStep.id)?.status, "pending");
	assert.equal(getStep(judgedStep.id)?.phase, "judge");
	assert.equal(getStep(judgedStep.id)?.result, "QA-OK written");
	assert.equal(getStep(retriedStep.id)?.retryCount, 0, "the retry given back again");
	assert.equal(getActiveQuotaWait(retried.id)?.replay.retryReleased, true);

	setUsage("claude", 20, 10);
	assert.equal(await runQuotaWaitTick(cfg, log), 2);
	assert.equal(posts(judged.agentName).length, 2, "exec + the judge, the work not repeated");
	assert.match(posts(judged.agentName)[1]!.body.input ?? "", /"ok": true\|false/);
	assert.equal(posts(retried.agentName).length, 3, "exec, judge, the retry");
	assert.equal(getStep(retriedStep.id)?.retryCount, 1, "counted once");
});

test("editing a waiting branch agent's retry settings keeps its phase: it waits again or runs once, the pipeline is not re-run", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = commandStep(workflow.id, "echo QA-echo", { onSuccessTask: "Reply exactly QA-BRANCH-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the branch agent waits");
	const first = getActiveQuotaWait(workflow.id)!;
	const description = getStep(step.id)!.description;
	// Still over: the old wait goes, the phase waits again (a new wait for the branch agent).
	const edited = await api("PATCH", `/api/workflows/${workflow.id}/steps/${step.id}`, { description, maxRetries: 2 });
	assert.equal(edited.status, 200);
	assert.equal(getQuotaWait(first.id)?.outcome, "cancelled");
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the branch agent waits again");
	const second = getActiveQuotaWait(workflow.id)!;
	assert.notEqual(second.id, first.id);
	assert.deepEqual(second.operation, { kind: "branch", phase: "on_success", manual: false, branch: "on_success" });
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
	assert.equal(posts(workflow.agentName).length, 0);
	// Renewed: an edit lets it run at once, with the task as edited, the pipeline still once.
	setUsage("claude", 20, 10);
	await api("PATCH", `/api/workflows/${workflow.id}/steps/${step.id}`, { description, onSuccessTask: "Reply exactly QA-EDITED-TASK" });
	await until(() => posts(workflow.agentName).length === 1, "the branch agent ran");
	assert.match(posts(workflow.agentName)[0]!.body.input ?? "", /QA-EDITED-TASK/);
	assert.equal(getStep(step.id)?.phase, "on_success");
	assert.equal(listPipelineRunsForStep(step.id).length, 1, "the pipeline ran once");
});

test("editing a waiting judge's criteria keeps its phase: the judge runs, the work is not re-run", async () => {
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "s-edit-judge" }, cfg, log);
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.kind, "judge");
	setUsage("claude", 20, 10);
	await api("PATCH", `/api/workflows/${workflow.id}/steps/${step.id}`, { description: "Write QA-OK", acceptanceCriteria: "it says QA-OK, exactly" });
	await until(() => posts(workflow.agentName).length === 2, "the judge ran");
	assert.match(posts(workflow.agentName)[1]!.body.input ?? "", /it says QA-OK, exactly/);
	assert.equal(getStep(step.id)?.phase, "judge");
	assert.equal(getStep(step.id)?.result, "QA-OK written");
});

test("a recheck records the threshold it evaluated", async () => {
	const { workflow } = await deferredExec();
	try {
		saveQuotaSettings({ thresholdPercent: 80 });
		setUsage("claude", 85, 10);
		const res = await recheck(workflow.id);
		assert.equal(res.json.resumed, false);
		assert.equal(res.json.quotaWait.thresholdPercent, 80);
		assert.equal(res.json.quotaWait.reason, "claude five_hour 85% > 80%");
		assert.equal(lastQuotaEvent(workflow.id).threshold_percent, 80);
	} finally {
		saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	}
});

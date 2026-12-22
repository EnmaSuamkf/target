/**
 * Usage protection when a run is cut by the provider's usage limit (rule H2;
 * bridge contract row B2).
 *
 * A failed run's result callback carries `failure: { kind: "usage_limit",
 * resetsAt }` (and its `session_id` when the CLI reported one). With protection
 * on for its harness the workflow enters quota_wait (origin "usage_limit")
 * instead of failing — no retry, no Failure recovery, no on-failure agent — and
 * the resume continues the cut work: the same session with a short continue
 * prompt (never the step's prompt again), or a new conversation with the task
 * and the warning; a judge runs again; a branch agent continues without its
 * pipeline running again; a recovery continues as the same recovery. The fourth
 * cut of the same operation fails as before with a clear reason; protection
 * off, an ordinary failure and a transient 429 behave as before; a restart
 * resumes once.
 *
 * Real workflows, the real engine and HTTP API (the callbacks go through the
 * result routes, as the broker sends them); a fake broker, a fake quota reader
 * and clock. No real account, CLI or network.
 */
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-usage-limit-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");
process.env.CODEX_HOME = path.join(tmpHome, "codex");
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}

// --- the fake broker ------------------------------------------------------------------
interface Dispatch {
	path: string;
	headers: http.IncomingHttpHeaders;
	body: { jobId?: string; input?: string; callbackUrl?: string; startedCallbackUrl?: string; preflightUrl?: string };
}
const dispatches: Dispatch[] = [];
let brokerCaps: string[] | null = null;
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		if (req.method === "GET" && req.url === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(brokerCaps === null ? { ok: true, hooks: [] } : { ok: true, hooks: [], capabilities: brokerCaps }));
			return;
		}
		let body: Dispatch["body"] = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		} catch {
			body = {};
		}
		dispatches.push({ path: req.url ?? "", headers: req.headers, body });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const db = await import("./db.ts");
const { closeDatabase, getRecovery, getStep, getWorkflow, listRecoveries, open, saveReportSettings } = db;
const { insertTcp, setWorkflowTcps } = await import("./tcp-store.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { listPipelineRunsForStep } = await import("./pipeline-runs.ts");
const { _quotaLaunchImpl, claimQuotaWait, getActiveQuotaWait, listQuotaWaits, MAX_USAGE_LIMIT_RESUMES } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-settings.ts");
const { _brokerCapabilitiesImpl, clearBrokerCapabilitiesCache, probeBrokerHealth } = await import("./awb-capabilities.ts");
const { USAGE_LIMIT_CONTINUE_PROMPT, USAGE_LIMIT_TOOLS_NOTE } = await import("./runner.ts");
const {
	addStep,
	createWorkflow,
	expireStale,
	onStepResult,
	rearmQuotaWaits,
	RECOVERY_USAGE_LIMIT_CONTINUE_PROMPT,
	runQuotaWaitTick,
	runStep,
	setQuotaWaitRuntime,
	startWorkflow,
} = await import("./workflow.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaRunner = import("./quota.ts").QuotaRunner;

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
const hub = `http://127.0.0.1:${cfg.port}`;
setQuotaWaitRuntime({ cfg, log });
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the fake clock and the fake quota reader ---------------------------------------
const MIN = 60_000;
const HOUR = 60 * MIN;
const BASE = Date.parse("2026-12-22T12:00:00.000Z");
const RESET = new Date(BASE + 2 * HOUR).toISOString();
let clockNow = BASE;
const usage: Record<QuotaRunner, number> = { claude: 10, codex: 10, copilot: 10 };
let readMode: "ok" | "unavailable" = "ok";
/** How long a reading takes (ms): the durability tests make it slow. */
let readDelayMs = 2;

function reading(runner: QuotaRunner): QuotaReading {
	return {
		runner,
		accountKey: runner === "claude" ? "c1aude0000000000000000000000000a" : "c0dex00000000000000000000000000b",
		plan: runner === "claude" ? "max" : "plus",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date(clockNow).toISOString(),
		ageSeconds: 0,
		windows: [
			{ kind: "five_hour", scope: null, usedPercent: usage[runner], resetsAt: new Date(BASE + 3 * HOUR).toISOString(), windowMinutes: 300 },
			{ kind: "weekly", scope: null, usedPercent: 10, resetsAt: new Date(BASE + 72 * HOUR).toISOString(), windowMinutes: 10080 },
		],
	};
}

_quotaLaunchImpl.clock = () => clockNow;
_quotaLaunchImpl.read = async (runner) => {
	await new Promise((resolve) => setTimeout(resolve, readDelayMs));
	if (readMode === "unavailable") {
		return { ...reading(runner), status: "unavailable", reason: "timeout", fetchedAt: null, ageSeconds: null, windows: [] };
	}
	return reading(runner);
};

beforeEach(() => {
	clockNow = BASE;
	usage.claude = 10;
	usage.codex = 10;
	readMode = "ok";
	readDelayMs = 2;
	brokerCaps = null;
	_brokerCapabilitiesImpl.probe = null;
	clearBrokerCapabilitiesCache();
	saveQuotaSettings({
		enabled: true,
		thresholdPercent: 90,
		harnesses: { claude: { enabled: null, threshold: null }, codex: { enabled: null, threshold: null }, copilot: { enabled: null, threshold: null } },
	});
	open().prepare("UPDATE quota_waits SET cleared_at = ?, outcome = 'cancelled' WHERE cleared_at IS NULL").run(new Date(BASE).toISOString());
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	_quotaLaunchImpl.clock = () => Date.now();
	_brokerCapabilitiesImpl.probe = null;
	setQuotaWaitRuntime(null);
	server.close();
	broker.close();
	for (const dir of workdirs) fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- helpers -------------------------------------------------------------------------

function freshWorkdir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-usage-limit-wd-"));
	workdirs.push(dir);
	return dir;
}

let seq = 0;
function workflowOn(runner: "claude" | "codex" = "claude", extra: { conversationContext?: string } = {}) {
	return createWorkflow(`QA-cut ${runner} ${++seq}`, {
		workdir: freshWorkdir(),
		runner,
		...(runner === "claude" ? { model: "haiku" } : {}),
		permissionMode: "bypassPermissions",
		...extra,
	});
}

function commandStep(workflowId: string, source: string, options: Record<string, unknown> = {}) {
	const pipeline = insertPipeline({ source: `name: QA-cut-pipe-${++seq}\nsteps:\n  - run: ${source}\n`, approve: true });
	return addStep(workflowId, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {}, ...options });
}

async function postJson(url: string, body: unknown): Promise<{ status: number; json: Record<string, any> }> {
	const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const text = await res.text();
	let json: Record<string, any> = {};
	try {
		json = JSON.parse(text);
	} catch {
		json = { raw: text };
	}
	return { status: res.status, json };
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

function runsOn(hookName: string): Dispatch[] {
	return dispatches.filter((d) => d.path === `/hook/${hookName}`);
}

function lastRun(hookName: string): Dispatch {
	const run = runsOn(hookName).at(-1);
	assert.ok(run, `a run on ${hookName}`);
	return run;
}

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const t0 = Date.now();
	while (!check()) {
		if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open()
		.prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY created_at, rowid")
		.all(workflowId, kind) as { payload: string }[];
	return rows.map((r) => JSON.parse(r.payload) as Record<string, any>);
}

/** What the bridge sends when the provider's usage limit stopped the run (B2). */
function cutBody(options: { sessionId?: string | null; resetsAt?: string | null } = {}) {
	return {
		ok: false,
		exitCode: 1,
		mode: "resume",
		error: "rate_limit",
		result: "You've hit your session limit · resets 5:40pm (Europe/Madrid)",
		...(options.sessionId ? { session_id: options.sessionId } : {}),
		logFile: "/tmp/QA-cut.log",
		failure: { kind: "usage_limit", resetsAt: options.resetsAt === undefined ? RESET : options.resetsAt },
	};
}

/** The broker's result callback for a run cut by the usage limit; waits until the hub settled it. */
async function cut(run: Dispatch, workflowId: string, options: { sessionId?: string | null; resetsAt?: string | null } = {}) {
	const before = listQuotaWaits(workflowId).length;
	const answer = await postJson(run.body.callbackUrl!, cutBody(options));
	assert.equal(answer.status, 200);
	await until(
		() => listQuotaWaits(workflowId).length > before || ["failed", "completed"].includes(getWorkflow(workflowId)?.status ?? ""),
		"the cut is settled (held or failed)",
	);
	return answer;
}

/** Renewal: the account is back under the threshold and the wall clock is past the wait's next check. */
function renew(workflowId: string): void {
	usage.claude = 20;
	usage.codex = 20;
	const wait = getActiveQuotaWait(workflowId);
	if (wait) clockNow = Math.max(clockNow, Date.parse(wait.nextCheckAt) + 1);
}

async function assertNoSecondLaunch(workflowId: string, hookName: string, expected: number): Promise<void> {
	await recheck(workflowId);
	await runQuotaWaitTick(cfg, log);
	await runQuotaWaitTick(cfg, log, "boot");
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(runsOn(hookName).length, expected, `still exactly ${expected} run(s) on ${hookName}`);
	assert.equal(getActiveQuotaWait(workflowId), null);
}

/**
 * The wait a cut created: origin usage_limit, for `kind`, the workflow in
 * quota_wait, nothing failed (`failedBefore`: the step.failed events from
 * before the cut, e.g. the failure a recovery is working on).
 */
function assertCutWait(workflowId: string, kind: string, failedBefore = 0) {
	assert.equal(getWorkflow(workflowId)?.status, "quota_wait");
	const active = listQuotaWaits(workflowId).filter((w) => w.clearedAt === null);
	assert.equal(active.length, 1, "exactly one active quota wait");
	const wait = active[0]!;
	assert.equal(wait.origin, "usage_limit");
	assert.equal(wait.operation.kind, kind);
	assert.match(wait.reason, /usage limit reached during the run/);
	assert.equal(events(workflowId, "step.failed").length, failedBefore, "nothing failed");
	return wait;
}

// =====================================================================================
// The cut enters quota_wait; the resume continues the same session

test("H2 exec cut with a session: quota_wait (origin usage_limit) — no retry, no recovery, not failed; next check at resetsAt + margin", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-ONE: write the file and commit it", { maxRetries: 2, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-cut-1" });
	const wait = assertCutWait(workflow.id, "exec");
	assert.equal(wait.nextCheckAt, new Date(Date.parse(RESET) + MIN).toISOString(), "resetsAt plus the existing 60 s margin");
	assert.equal(wait.replay.cut?.count, 1);
	assert.equal(wait.replay.cut?.sessionId, "s-cut-1");
	const held = getStep(step.id)!;
	assert.equal(held.status, "pending");
	assert.equal(held.retryCount, 0, "no retry used");
	assert.equal(held.recoveryCount, 0, "no recovery used");
	assert.equal(held.sessionId, "s-cut-1", "the cut run's conversation stays the step's");
	assert.equal(getWorkflow(workflow.id)?.lastSessionId, "s-cut-1");
	assert.equal(listRecoveries(workflow.id).length, 0);
	const view = await api("GET", `/api/workflows/${workflow.id}`);
	assert.equal(view.json.workflow.quotaWait.origin, "usage_limit");
	assert.equal(events(workflow.id, "workflow.quota_wait").at(-1)?.origin, "usage_limit");
	// The sweeps neither time it out nor fail it.
	expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1, queuedTimeoutMs: 1 }, log);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
});

test("H2 resume with a session: the reported session continues with the continue prompt — never the original step prompt — once", async () => {
	const workflow = workflowOn();
	const first = addStep(workflow.id, "Reply exactly QA-ONE", {});
	const step = addStep(workflow.id, "QA-TASK-TWO: send the release message", {});
	await startWorkflow(workflow.id, cfg, log, [first.id, step.id]);
	await onStepResult(first.id, { ok: true, result: "QA-ONE", sessionId: "s-shared" }, cfg, log);
	const original = lastRun(workflow.agentName);
	assert.match(original.body.input ?? "", /QA-TASK-TWO/);
	await cut(original, workflow.id, { sessionId: "s-cut-2" });
	assertCutWait(workflow.id, "exec");
	// A duplicate of the cut callback changes nothing.
	assert.equal((await postJson(original.body.callbackUrl!, cutBody({ sessionId: "s-cut-2" }))).status, 200);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(listQuotaWaits(workflow.id).filter((w) => w.clearedAt === null).length, 1);
	renew(workflow.id);
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 3, "QA-ONE, the cut run, its one continuation");
	const again = runs[2]!;
	assert.equal(again.body.jobId, step.id);
	assert.equal(again.headers.sessionid, "s-cut-2", "the same conversation");
	assert.equal(again.body.input, USAGE_LIMIT_CONTINUE_PROMPT, "the continue prompt only");
	assert.doesNotMatch(again.body.input ?? "", /QA-TASK-TWO/, "the original step prompt is never sent again");
	assert.equal(runs.filter((r) => /QA-TASK-TWO/.test(r.body.input ?? "")).length, 1, "the task was sent once");
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.equal(listQuotaWaits(workflow.id).at(-1)?.outcome, "resumed");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
	// Callbacks of the cut run are refused now (its token is stale).
	assert.equal((await postJson(original.body.callbackUrl!, cutBody({ sessionId: "s-cut-2" }))).status, 401);
	await postJson(again.body.callbackUrl!, { ok: true, result: "QA-TWO sent", session_id: "s-cut-2" });
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the continuation completes the step");
	assert.equal(getStep(step.id)?.retryCount, 0);
});

test("H2 resume without a session: a NEW conversation with the step's task, the background and the warning", async () => {
	const workflow = workflowOn("claude", { conversationContext: "QA-BACKGROUND: the release rules" });
	const step = addStep(workflow.id, "QA-TASK-THREE: tag the release", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	// The context step runs first on the shared conversation.
	const contextRun = lastRun(workflow.agentName);
	assert.notEqual(contextRun.body.jobId, step.id);
	await onStepResult(contextRun.body.jobId!, { ok: true, result: "read", sessionId: "s-ctx" }, cfg, log);
	await until(() => lastRun(workflow.agentName).body.jobId === step.id, "the step is dispatched");
	const original = lastRun(workflow.agentName);
	assert.equal(original.headers.sessionid, "s-ctx");
	await cut(original, workflow.id, { sessionId: null });
	const wait = assertCutWait(workflow.id, "exec");
	assert.equal(wait.replay.cut?.sessionId, null);
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const again = lastRun(workflow.agentName);
	assert.equal(again.body.jobId, step.id);
	assert.equal(again.headers.sessionid, undefined, "a new conversation: no session resumed");
	assert.match(again.body.input ?? "", /QA-TASK-THREE/, "the step's task");
	assert.match(again.body.input ?? "", /QA-BACKGROUND/, "the background: the new conversation knows nothing");
	assert.match(again.body.input ?? "", /cut off by the provider's usage limit/, "the warning");
	assert.match(again.body.input ?? "", /finish only what is missing/);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
});

// =====================================================================================
// Judge, retry, branch agent, standalone, ▶ run, recovery

test("H2 judge cut: the judge runs again (its own prompt and session) and the step's work is not re-run", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-JUDGED: write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "s-judge" }, cfg, log);
	const judge = lastRun(workflow.agentName);
	assert.match(judge.body.input ?? "", /"ok": true\|false/);
	await cut(judge, workflow.id, { sessionId: "s-judge" });
	assertCutWait(workflow.id, "judge");
	const held = getStep(step.id)!;
	assert.equal(held.status, "pending");
	assert.equal(held.phase, "judge");
	assert.equal(held.result, "QA-OK written", "the work being judged is kept");
	assert.equal(held.retryCount, 0);
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 3, "exec, cut judge, judge again");
	assert.equal(runs[2]!.body.input, judge.body.input, "the same judge prompt: a judge simply runs again");
	assert.equal(runs[2]!.headers.sessionid, "s-judge");
	assert.equal(runs.filter((r) => /QA-TASK-JUDGED/.test(r.body.input ?? "") && !/"ok": true\|false/.test(r.body.input ?? "")).length, 1, "the step's work ran once");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: true, reason: "met" }), sessionId: "s-judge" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

test("H2 retry cut: the continuation is the same attempt — no retry given back or taken; the continue prompt, not the retry prompt", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-RETRY: write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-r" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-REASON-5" }), sessionId: "s-r" }, cfg, log);
	const retry = lastRun(workflow.agentName);
	assert.match(retry.body.input ?? "", /QA-REASON-5/);
	assert.equal(getStep(step.id)?.retryCount, 1);
	await cut(retry, workflow.id, { sessionId: "s-r" });
	assertCutWait(workflow.id, "retry");
	assert.equal(getStep(step.id)?.retryCount, 1, "the retry the run used stays used; none given back");
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	const again = lastRun(workflow.agentName);
	assert.equal(runsOn(workflow.agentName).length, 4);
	assert.equal(again.body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	assert.equal(again.headers.sessionid, "s-r");
	assert.equal(getStep(step.id)?.retryCount, 1, "no retry taken by the continuation");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 4);
});

test("H2 branch agent cut: no on-failure agent, the finished pipeline is not re-run, the agent continues in its session", async () => {
	const workflow = workflowOn();
	const step = commandStep(workflow.id, "echo QA-PIPE", {
		onSuccessTask: "QA-SUCCESS-TASK: publish the notes",
		onFailureTask: "QA-FAILURE-TASK: report the failure",
		maxRetries: 1,
		recoverOnFailure: true,
	});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => runsOn(workflow.agentName).length === 1, "the on-success agent is dispatched");
	const agent = lastRun(workflow.agentName);
	assert.match(agent.body.input ?? "", /QA-SUCCESS-TASK/);
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
	await cut(agent, workflow.id, { sessionId: "s-branch" });
	const wait = assertCutWait(workflow.id, "branch");
	assert.deepEqual(wait.operation, { kind: "branch", phase: "on_success", manual: false, branch: "on_success" });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(runsOn(workflow.agentName).length, 1, "no on-failure agent");
	assert.equal(listPipelineRunsForStep(step.id).length, 1, "no pipeline retry");
	assert.equal(getStep(step.id)?.retryCount, 0);
	assert.equal(listRecoveries(workflow.id).length, 0);
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	const again = lastRun(workflow.agentName);
	assert.equal(runsOn(workflow.agentName).length, 2);
	assert.equal(again.headers.sessionid, "s-branch");
	assert.equal(again.body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	assert.equal(getStep(step.id)?.phase, "on_success");
	assert.equal(listPipelineRunsForStep(step.id).length, 1, "the finished pipeline is never re-run");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
	await postJson(again.body.callbackUrl!, { ok: true, result: "QA notes published", session_id: "s-branch" });
	await until(() => getStep(step.id)?.status === "done", "the step settles as a passing run");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
});

test("H2 standalone step cut: checked on its OWN harness, continues its own session; with that harness switched off it fails as before", async () => {
	const workflow = workflowOn("claude");
	const own = addStep(workflow.id, "QA-TASK-SA: run the codex job", { kind: "standalone", standaloneRunner: "codex" });
	const ownHook = `${workflow.agentName}-standalone-${own.id.slice(0, 8)}`;
	await startWorkflow(workflow.id, cfg, log, [own.id]);
	await cut(lastRun(ownHook), workflow.id, { sessionId: "s-sa" });
	const wait = assertCutWait(workflow.id, "exec");
	assert.equal(wait.runner, "codex");
	assert.equal(getStep(own.id)?.sessionId, "s-sa");
	assert.equal(getWorkflow(workflow.id)?.lastSessionId, null, "the shared conversation is not the standalone step's");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const again = lastRun(ownHook);
	assert.equal(again.headers.sessionid, "s-sa");
	assert.equal(again.body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	await assertNoSecondLaunch(workflow.id, ownHook, 2);

	// Codex's own protection off: the next cut of a standalone codex run fails as before.
	saveQuotaSettings({ harnesses: { codex: { enabled: false } } });
	const second = workflowOn("claude");
	const off = addStep(second.id, "QA-TASK-SA-OFF", { kind: "standalone", standaloneRunner: "codex" });
	const offHook = `${second.agentName}-standalone-${off.id.slice(0, 8)}`;
	await startWorkflow(second.id, cfg, log, [off.id]);
	await cut(lastRun(offHook), second.id, { sessionId: "s-off" });
	assert.equal(getWorkflow(second.id)?.status, "failed");
	assert.equal(getStep(off.id)?.status, "failed");
	assert.equal(listQuotaWaits(second.id).length, 0);
});

test("H2 manual ▶ run cut: held as a ▶ run (the workflow keeps its badge), continued once as a ▶ run", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-MANUAL", {});
	await runStep(workflow.id, step.id, cfg, log);
	const badge = getWorkflow(workflow.id)?.status;
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-m" });
	const wait = assertCutWait(workflow.id, "exec");
	assert.equal(wait.operation.manual, true);
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(lastRun(workflow.agentName).body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getStep(step.id)?.manualRun, true);
	assert.equal(getWorkflow(workflow.id)?.status, badge, "a ▶ run never runs the engine");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

/** A workflow whose step fails for good on a judge rejection, with its Failure recovery dispatched. */
async function workflowInRecovery() {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-REC: write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-step" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "s-step" }, cfg, log);
	const hook = `${workflow.agentName}-recovery`;
	await until(() => runsOn(hook).length === 1, "the recovery is dispatched");
	return { workflow, step, hook, run: lastRun(hook) };
}

test("H2 recovery cut with a session: the SAME recovery waits and continues in its conversation; no second recovery, its budget untouched", async () => {
	const { workflow, step, hook, run } = await workflowInRecovery();
	const recoveryId = run.body.jobId!;
	assert.equal(getStep(step.id)?.recoveryCount, 1);
	await cut(run, workflow.id, { sessionId: "s-rec" });
	const wait = assertCutWait(workflow.id, "recovery", 1);
	assert.equal(wait.replay.recoveryId, recoveryId);
	assert.equal(getRecovery(recoveryId)?.status, "running", "the recovery is kept (its conversation holds its token)");
	assert.equal(getStep(step.id)?.recoveryCount, 1, "no second recovery used");
	assert.equal(getStep(step.id)?.status, "failed");
	// A duplicate cut callback, and the recovery watchdog, change nothing while it waits.
	assert.equal((await postJson(run.body.callbackUrl!, cutBody({ sessionId: "s-rec" }))).status, 200);
	expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1 }, log);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(getRecovery(recoveryId)?.status, "running");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	const again = lastRun(hook);
	assert.equal(runsOn(hook).length, 2);
	assert.equal(again.body.jobId, recoveryId, "the same recovery");
	assert.equal(again.headers.sessionid, "s-rec");
	assert.equal(again.body.input, RECOVERY_USAGE_LIMIT_CONTINUE_PROMPT);
	assert.equal(listRecoveries(workflow.id).length, 1);
	assert.equal(getStep(step.id)?.recoveryCount, 1);
	// The continuation has its own run credential: the cut run's callbacks are refused.
	assert.equal((await postJson(run.body.callbackUrl!, cutBody({ sessionId: "s-rec" }))).status, 401);
	await assertNoSecondLaunch(workflow.id, hook, 2);
	await api("POST", `/api/workflows/${workflow.id}/recovery/abort`);
	assert.equal(getRecovery(recoveryId)?.status, "gave_up");
});

test("H2 recovery cut without a session: a new conversation with the recovery prompt (a new recovery token) and the warning", async () => {
	const { workflow, hook, run } = await workflowInRecovery();
	const recoveryId = run.body.jobId!;
	const hashBefore = getRecovery(recoveryId)?.tokenHash;
	await cut(run, workflow.id, { sessionId: null, resetsAt: null });
	const wait = assertCutWait(workflow.id, "recovery", 1);
	assert.equal(wait.nextCheckAt, new Date(BASE + 15 * MIN).toISOString(), "no reset time: the bounded 15-minute recheck");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const again = lastRun(hook);
	assert.equal(again.headers.sessionid, undefined);
	assert.match(again.body.input ?? "", /cut off by the provider's usage limit/);
	assert.ok((again.body.input ?? "").includes(workflow.id), "the recovery prompt, for this workflow");
	assert.notEqual(again.body.input, RECOVERY_USAGE_LIMIT_CONTINUE_PROMPT);
	assert.notEqual(getRecovery(recoveryId)?.tokenHash, hashBefore, "a new recovery token for the new conversation");
	assert.equal(listRecoveries(workflow.id).length, 1);
	await api("POST", `/api/workflows/${workflow.id}/recovery/abort`);
});

// =====================================================================================
// The limit of 3 resumes

test("H2 the fourth cut of the same operation fails the step as before, with a clear reason; it never loops", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-LOOP", { maxRetries: 2, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	for (let n = 1; n <= MAX_USAGE_LIMIT_RESUMES; n++) {
		await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-loop" });
		const wait = assertCutWait(workflow.id, "exec");
		assert.equal(wait.replay.cut?.count, n, `cut ${n}`);
		renew(workflow.id);
		assert.equal((await recheck(workflow.id)).json.resumed, true, `resume ${n}`);
		assert.equal(lastRun(workflow.agentName).body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	}
	assert.equal(runsOn(workflow.agentName).length, 1 + MAX_USAGE_LIMIT_RESUMES);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-loop" });
	await until(() => getWorkflow(workflow.id)?.status === "failed", "the fourth cut fails it");
	const failed = getStep(step.id)!;
	assert.equal(failed.status, "failed");
	assert.match(failed.error ?? "", /usage limit again after 3 resumes/);
	assert.match(failed.error ?? "", /cannot loop/);
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(listQuotaWaits(workflow.id).filter((w) => w.origin === "usage_limit").length, MAX_USAGE_LIMIT_RESUMES);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 1 + MAX_USAGE_LIMIT_RESUMES);
});

test("H2 the count is per operation: a judge after a cut-and-resumed exec starts from zero", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-COUNT", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-c" });
	renew(workflow.id);
	await recheck(workflow.id);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s-c" }, cfg, log);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-c" });
	const wait = assertCutWait(workflow.id, "judge");
	assert.equal(wait.replay.cut?.count, 1, "the judge's first cut");
});

test("H2 a recovery cut a fourth time gives up as before, with the clear reason; the workflow fails", async () => {
	const { workflow, hook, run } = await workflowInRecovery();
	const recoveryId = run.body.jobId!;
	for (let n = 1; n <= MAX_USAGE_LIMIT_RESUMES; n++) {
		await cut(lastRun(hook), workflow.id, { sessionId: "s-rec-loop" });
		assertCutWait(workflow.id, "recovery", 1);
		renew(workflow.id);
		assert.equal((await recheck(workflow.id)).json.resumed, true, `resume ${n}`);
		assert.equal(lastRun(hook).body.input, RECOVERY_USAGE_LIMIT_CONTINUE_PROMPT);
	}
	await postJson(lastRun(hook).body.callbackUrl!, cutBody({ sessionId: "s-rec-loop" }));
	await until(() => getRecovery(recoveryId)?.status === "gave_up", "the fourth cut gives up");
	assert.match(getRecovery(recoveryId)?.outcomeReason ?? "", /usage limit again after 3 resumes/);
	assert.equal(getWorkflow(workflow.id)?.status, "failed");
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(listRecoveries(workflow.id).length, 1, "one recovery throughout");
	assert.equal(runsOn(hook).length, 1 + MAX_USAGE_LIMIT_RESUMES);
});

test("H2 operator: Pause keeps a cut wait (only Resume launches it, once); Abort clears it without launching; late callbacks change nothing", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-OP", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	await cut(run, workflow.id, { sessionId: "s-op" });
	assertCutWait(workflow.id, "exec");
	assert.equal((await api("POST", `/api/workflows/${workflow.id}/pause`)).status, 200);
	assert.equal(getActiveQuotaWait(workflow.id)?.pausedByOperator, true);
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(workflow.agentName).length, 1, "nothing resumes by itself while paused");
	assert.equal((await api("POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [step.id] })).status, 200);
	await until(() => runsOn(workflow.agentName).length === 2, "Resume launches it");
	assert.equal(lastRun(workflow.agentName).body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);

	// Abort of a step a cut wait holds.
	const other = workflowOn();
	const held = addStep(other.id, "QA-TASK-OP-ABORT", {});
	await startWorkflow(other.id, cfg, log, [held.id]);
	const cutRun = lastRun(other.agentName);
	await cut(cutRun, other.id, { sessionId: "s-ab" });
	assert.equal((await api("POST", `/api/workflows/${other.id}/steps/${held.id}/abort`)).status, 200);
	assert.equal(getActiveQuotaWait(other.id), null);
	assert.equal(listQuotaWaits(other.id).at(-1)?.outcome, "cancelled");
	assert.equal(getStep(held.id)?.status, "failed");
	assert.equal((await postJson(cutRun.body.callbackUrl!, cutBody({ sessionId: "s-ab" }))).status, 200);
	renew(other.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(other.agentName).length, 1, "nothing launched");
	assert.equal(getStep(held.id)?.status, "failed");
});

test("H2 operator: a Restart while a cut recovery waits clears the wait and settles that recovery (never left running)", async () => {
	const { workflow, step, run } = await workflowInRecovery();
	const recoveryId = run.body.jobId!;
	await cut(run, workflow.id, { sessionId: "s-rs" });
	assertCutWait(workflow.id, "recovery", 1);
	assert.equal((await api("POST", `/api/workflows/${workflow.id}/restart`, { stepIds: [step.id] })).status, 200);
	await until(() => getRecovery(recoveryId)?.status === "gave_up", "the waiting recovery is settled");
	assert.match(getRecovery(recoveryId)?.outcomeReason ?? "", /quota wait was cleared/);
	assert.equal(listQuotaWaits(workflow.id).filter((w) => w.clearedAt === null).length, 0);
});

// =====================================================================================
// As before: protection off, an ordinary failure, a transient 429

test("H2 protection off globally: a cut run fails exactly as before (no wait)", async () => {
	saveQuotaSettings({ enabled: false });
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-OFF", { maxRetries: 2, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-off" });
	assert.equal(getWorkflow(workflow.id)?.status, "failed");
	assert.equal(getStep(step.id)?.status, "failed");
	assert.equal(getStep(step.id)?.error, "rate_limit");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	assert.equal(events(workflow.id, "step.failed").length, 1);
});

test("H2 protection off for the harness: a cut judge fails as before", async () => {
	saveQuotaSettings({ harnesses: { claude: { enabled: false } } });
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-OFF-JUDGE", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s-o" }, cfg, log);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-o" });
	assert.equal(getWorkflow(workflow.id)?.status, "failed");
	assert.match(getStep(step.id)?.error ?? "", /judge run failed/);
	assert.equal(listQuotaWaits(workflow.id).length, 0);
});

for (const [label, body] of [
	["an ordinary failure", { ok: false, exitCode: 1, error: "QA-ordinary: tool crashed", session_id: "s-x" }],
	["a transient 429", { ok: false, exitCode: 1, error: "API Error: 429 rate_limit_error — please retry", session_id: "s-x" }],
	["another failure kind", { ok: false, exitCode: 1, error: "QA-other", failure: { kind: "QA-not-a-limit", resetsAt: null } }],
] as const) {
	test(`C5 ${label}: behaves as before — the step fails, no wait, no recovery`, async () => {
		const workflow = workflowOn();
		const step = addStep(workflow.id, "QA-TASK-ORDINARY", { maxRetries: 2, recoverOnFailure: true });
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		assert.equal((await postJson(lastRun(workflow.agentName).body.callbackUrl!, body)).status, 200);
		await until(() => getWorkflow(workflow.id)?.status === "failed", "it fails as before");
		assert.equal(getStep(step.id)?.status, "failed");
		assert.equal(getStep(step.id)?.error, body.error);
		assert.equal(listQuotaWaits(workflow.id).length, 0);
		assert.equal(listRecoveries(workflow.id).length, 0);
	});
}

test("C5 a judge rejection still retries and a timeout still retries: the cut handling leaves them as before", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-RETRIES", { acceptanceCriteria: "it says QA-OK", maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-t" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-WHY" }), sessionId: "s-t" }, cfg, log);
	assert.equal(getStep(step.id)?.retryCount, 1);
	assert.match(lastRun(workflow.agentName).body.input ?? "", /QA-WHY/);
	assert.equal(listQuotaWaits(workflow.id).length, 0);
});

// =====================================================================================
// Next check, unknown readings, restarts, the continuation's own pre-start check

test("H2 next check: the reading's reset when the provider gave none, and an unknown reading resumes once the limit's own reset passed", async () => {
	// Over the threshold in the reading: its reset (BASE + 3 h) + margin.
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-NEXT", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	usage.claude = 99;
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-n", resetsAt: null });
	// Stored at once with the bounded recheck; the reading then refines it.
	assertCutWait(workflow.id, "exec");
	await until(() => getActiveQuotaWait(workflow.id)?.nextCheckAt === new Date(BASE + 3 * HOUR + MIN).toISOString(), "the reading refines the next check");
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.deepEqual(wait.blockingWindows.map((w) => [w.kind, w.usedPercent]), [["five_hour", 99]]);
	assert.equal(wait.checks, 1, "the refinement is not a check of its own");

	// A reset time from the provider, then only unknown readings: it resumes once that time passed.
	usage.claude = 10;
	const other = workflowOn();
	const second = addStep(other.id, "QA-TASK-UNKNOWN", {});
	await startWorkflow(other.id, cfg, log, [second.id]);
	await cut(lastRun(other.agentName), other.id, { sessionId: "s-u" });
	readMode = "unavailable";
	clockNow = Date.parse(RESET) - MIN;
	assert.equal((await recheck(other.id)).json.resumed, false, "the limit has not reset yet");
	clockNow = Date.parse(RESET) + 2 * MIN;
	assert.equal((await recheck(other.id)).json.resumed, true, "its own reset passed");
	assert.equal(lastRun(other.agentName).body.input, USAGE_LIMIT_CONTINUE_PROMPT);
});

test("H2 a hub restart while the cut waits: re-armed, resumed once with the continue prompt", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-RESTART", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-boot" });
	const wait = assertCutWait(workflow.id, "exec");
	closeDatabase();
	setQuotaWaitRuntime(null);
	assert.ok(rearmQuotaWaits(log).some((w) => w.id === wait.id), "re-armed, not cleared");
	setQuotaWaitRuntime({ cfg, log });
	assert.equal(getActiveQuotaWait(workflow.id)?.replay.cut?.sessionId, "s-boot");
	renew(workflow.id);
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 1);
	assert.equal(lastRun(workflow.agentName).body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	assert.equal(lastRun(workflow.agentName).headers.sessionid, "s-boot");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

test("H2 a hub restart in the middle of a resume (claimed, not launched): re-armed and launched once; a cut retry's count is untouched", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-MIDRESUME", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-mid" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-R" }), sessionId: "s-mid" }, cfg, log);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-mid" });
	const wait = assertCutWait(workflow.id, "retry");
	assert.equal(getStep(step.id)?.retryCount, 1);
	// The previous hub claimed the wait and stopped before launching it.
	assert.ok(claimQuotaWait(wait.id, new Date(clockNow).toISOString()));
	closeDatabase();
	setQuotaWaitRuntime(null);
	rearmQuotaWaits(log);
	setQuotaWaitRuntime({ cfg, log });
	assert.equal(getActiveQuotaWait(workflow.id)?.claimedAt, null, "unclaimed, due now");
	assert.equal(getStep(step.id)?.retryCount, 1, "no retry given back by the re-arm");
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log, "boot");
	assert.equal(runsOn(workflow.agentName).length, 4, "exec, judge, cut retry, one continuation");
	assert.equal(lastRun(workflow.agentName).body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	assert.equal(getStep(step.id)?.retryCount, 1);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 4);
});

test("H2 a cut is durable before its callback is answered: the wait exists when the route answers, whatever the reading takes, and survives a restart right then", async () => {
	readDelayMs = 400;
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-DURABLE", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	const answer = await postJson(run.body.callbackUrl!, cutBody({ sessionId: "s-durable" }));
	assert.equal(answer.status, 200);
	// No waiting: the wait was stored before the 200 (the reading is still in flight).
	const wait = getActiveQuotaWait(workflow.id);
	assert.ok(wait, "the wait exists as the callback is answered");
	assert.equal(wait.origin, "usage_limit");
	assert.equal(wait.replay.cut?.sessionId, "s-durable", "the cut run's session is kept");
	assert.equal(wait.nextCheckAt, new Date(Date.parse(RESET) + MIN).toISOString());
	assert.equal(getStep(step.id)?.sessionId, "s-durable");
	// The hub stops right then: the wait and its session survive.
	closeDatabase();
	setQuotaWaitRuntime(null);
	assert.ok(rearmQuotaWaits(log).some((w) => w.id === wait.id));
	setQuotaWaitRuntime({ cfg, log });
	await new Promise((resolve) => setTimeout(resolve, 500));
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(lastRun(workflow.agentName).headers.sessionid, "s-durable");
	assert.equal(lastRun(workflow.agentName).body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

test("H2 a recovery cut is durable at once too: overlapping cut callbacks hold it once, and an old one after the relaunch cannot put it back", async () => {
	readDelayMs = 400;
	const { workflow, hook, run } = await workflowInRecovery();
	const recoveryId = run.body.jobId!;
	const [first, second] = await Promise.all([
		postJson(run.body.callbackUrl!, cutBody({ sessionId: "s-overlap" })),
		postJson(run.body.callbackUrl!, cutBody({ sessionId: "s-overlap" })),
	]);
	assert.equal(first.status, 200);
	assert.equal(second.status, 200);
	assert.equal(listQuotaWaits(workflow.id).filter((w) => w.clearedAt === null).length, 1, "held once");
	assert.equal(getRecovery(recoveryId)?.status, "running");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	// A slow, old cut callback after the relaunch: its token is stale (401); the continuation runs on.
	assert.equal((await postJson(run.body.callbackUrl!, cutBody({ sessionId: "s-overlap" }))).status, 401);
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(runsOn(hook).length, 2);
	await api("POST", `/api/workflows/${workflow.id}/recovery/abort`);
});

test("H2 a restart after a resume was SENT (claimed, the token rotated): the run is not launched again, and its callbacks settle it", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-SENT", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-sent" });
	const wait = assertCutWait(workflow.id, "exec");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const sent = lastRun(workflow.agentName);
	assert.equal(runsOn(workflow.agentName).length, 2);
	// The hub stopped after the broker took the continuation but before the wait was cleared:
	// the wait is still claimed, and the step's acceptance was never recorded.
	open().prepare("UPDATE quota_waits SET cleared_at = NULL, outcome = NULL WHERE id = ?").run(wait.id);
	open().prepare("UPDATE steps SET status = 'pending', queued_at = NULL WHERE id = ?").run(step.id);
	closeDatabase();
	setQuotaWaitRuntime(null);
	rearmQuotaWaits(log);
	setQuotaWaitRuntime({ cfg, log });
	assert.equal(getActiveQuotaWait(workflow.id), null, "taken as launched, not re-armed");
	assert.equal(listQuotaWaits(workflow.id).find((w) => w.id === wait.id)?.outcome, "resumed");
	assert.equal(getStep(step.id)?.status, "queued", "its callbacks are accepted");
	await runQuotaWaitTick(cfg, log, "boot");
	await recheck(workflow.id);
	assert.equal(runsOn(workflow.agentName).length, 2, "never launched twice");
	await postJson(sent.body.callbackUrl!, { ok: true, result: "QA done", session_id: "s-sent" });
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the sent run settles the step");
});

test("H2 a same-session continuation of a step with attached TCP tools re-sends the catalog with THIS run's execution URL", async () => {
	const tcp = insertTcp({
		name: "QA-cut-tools",
		tools: [{ name: "qa_tool", description: "QA tool", requestTemplate: "curl https://example.invalid/qa", inputs: [], tokens: {} }],
	});
	const workflow = workflowOn();
	setWorkflowTcps(workflow.id, [tcp.id]);
	const step = addStep(workflow.id, "QA-TASK-TOOLS: call qa_tool", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const original = lastRun(workflow.agentName);
	assert.match(original.body.input ?? "", /qa_tool/);
	await cut(original, workflow.id, { sessionId: "s-tools" });
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const again = lastRun(workflow.agentName);
	const input = again.body.input ?? "";
	assert.ok(input.startsWith(USAGE_LIMIT_CONTINUE_PROMPT), "the continue prompt first");
	assert.ok(input.includes(USAGE_LIMIT_TOOLS_NOTE));
	assert.match(input, /qa_tool/, "the tools again");
	const token = getStep(step.id)!.callbackToken;
	assert.ok(input.includes(`token=${token}`), "with this run's execution URL");
	const oldToken = new URL(original.body.callbackUrl!).searchParams.get("token")!;
	assert.ok(!input.includes(`token=${oldToken}`), "never the cut run's dead one");
	assert.doesNotMatch(input, /QA-TASK-TOOLS/, "still not the original step prompt");
});

test("H2 the recovery watchdog measures a relaunched recovery from its last wait, a deferral at its turn included", async () => {
	const { workflow, hook, run } = await workflowInRecovery();
	const recoveryId = run.body.jobId!;
	await cut(run, workflow.id, { sessionId: "s-wd" });
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const cutWait = listQuotaWaits(workflow.id).at(-1)!;
	// Its continuation was then deferred at its turn and waited long; it was just resumed.
	const queuedId = crypto.randomUUID();
	const now = Date.now();
	open()
		.prepare(
			`INSERT INTO quota_waits (id, workflow_id, step_id, runner, model, account_key, operation_kind, operation_phase, operation_manual, operation_branch,
			 reason, threshold_percent, blocking_windows, since, last_check_at, next_check_at, checks, paused_by_operator, replay, origin, claimed_at, outcome, cleared_at, updated_at)
			 VALUES (?, ?, ?, 'claude', NULL, NULL, 'recovery', 'judge', 0, NULL, 'QA', 90, '[]', ?, ?, ?, 1, 0, ?, 'queued', ?, 'resumed', ?, ?)`,
		)
		.run(
			queuedId,
			workflow.id,
			cutWait.stepId,
			new Date(now - 9 * HOUR).toISOString(),
			new Date(now - 9 * HOUR).toISOString(),
			new Date(now).toISOString(),
			JSON.stringify({ ...cutWait.replay, recoveryId, recoveryHeld: true }),
			new Date(now).toISOString(),
			new Date(now).toISOString(),
			new Date(now).toISOString(),
		);
	// The recovery started long ago and its cut wait ended 10 hours ago.
	open().prepare("UPDATE recoveries SET started_at = ?, run_started_at = NULL WHERE id = ?").run(new Date(now - 11 * HOUR).toISOString(), recoveryId);
	open().prepare("UPDATE quota_waits SET cleared_at = ? WHERE id = ?").run(new Date(now - 10 * HOUR).toISOString(), cutWait.id);
	expireStale({ ...cfg, stepHardTimeoutMs: 6 * HOUR, stepIdleTimeoutMs: 6 * HOUR }, log);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(getRecovery(recoveryId)?.status, "running", "not given up right after its relaunch");
	assert.equal(runsOn(hook).length, 2);
	await api("POST", `/api/workflows/${workflow.id}/recovery/abort`);
});

test("H2 with the pre-start check: the continuation carries a preflightUrl; deferred at its turn it is held as the same cut operation and resumed once more with the continue prompt", async () => {
	brokerCaps = ["preflight", "failure_kind"];
	_brokerCapabilitiesImpl.probe = probeBrokerHealth;
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA-TASK-PF", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await cut(lastRun(workflow.agentName), workflow.id, { sessionId: "s-pf" });
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const continuation = lastRun(workflow.agentName);
	assert.ok(continuation.body.preflightUrl);
	usage.claude = 95;
	const answer = await postJson(continuation.body.preflightUrl!, { preflight: true, jobId: step.id });
	assert.deepEqual(answer.json, { proceed: false, reason: "quota_wait" });
	const held = getActiveQuotaWait(workflow.id)!;
	assert.equal(held.origin, "queued");
	assert.equal(held.replay.cut?.count, 1, "still the first cut: a deferral at its turn is not a cut");
	assert.equal(held.replay.cut?.sessionId, "s-pf");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const last = lastRun(workflow.agentName);
	assert.equal(runsOn(workflow.agentName).length, 3);
	assert.equal(last.body.input, USAGE_LIMIT_CONTINUE_PROMPT);
	assert.equal(last.headers.sessionid, "s-pf");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
});

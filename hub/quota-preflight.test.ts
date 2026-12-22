/**
 * Usage protection when a queued run gets its turn (rule H1; bridge contract
 * rows B1 and B3): the pre-start check.
 *
 * The hub sends a `preflightUrl` with every agent run to a broker that
 * advertises the `preflight` capability; the broker POSTs `{ preflight: true,
 * jobId }` to it once the run holds its workdir lock, before the agent runs.
 * Above the run's effective threshold the hub stores ONE quota wait (origin
 * "queued") for exactly that operation and answers `{ proceed: false }`; at the
 * threshold, with an unknown reading, on an error, with protection off, or past
 * its time budget it answers `{ proceed: true }`. The broker's later
 * `notStarted` result is a no-op, and the resume launches the operation once.
 *
 * Real workflows, the real engine and HTTP API; fakes for everything outside
 * the hub: a fake broker (its /health with or without capabilities, a dispatch
 * recorder, and — for one hook — a broker that asks the check before it answers
 * the dispatch, as an idle bridge does), a fake quota reader and clock. No real
 * account, CLI or network.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-preflight-"));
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
/** The capabilities GET /health lists; null = an older bridge (no `capabilities` field). */
let brokerCaps: string[] | null = ["preflight", "failure_kind"];
let healthProbes = 0;
/** Hooks whose dispatch the broker answers only after asking the pre-start check itself (an idle broker). */
const askBeforeAnswer = new Map<string, () => void>();
const earlyAnswers: { status: number; json: Record<string, any> }[] = [];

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

const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		void (async () => {
			if (req.method === "GET" && req.url === "/health") {
				healthProbes++;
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
			const hook = (req.url ?? "").split("/")[2] ?? "";
			const before = askBeforeAnswer.get(hook);
			if (before && body.preflightUrl && !(req.url ?? "").endsWith("/abort")) {
				before();
				earlyAnswers.push(await postJson(body.preflightUrl, { preflight: true, jobId: body.jobId ?? null }));
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
		})();
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const db = await import("./db.ts");
const { closeDatabase, getRecovery, getStep, getWorkflow, listRecoveries, open, promoteQueuedToRunning, saveReportSettings } = db;
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { listPipelineRunsForStep } = await import("./pipeline-runs.ts");
const { _quotaLaunchImpl, getActiveQuotaWait, listQuotaWaits } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-settings.ts");
const { _brokerCapabilitiesImpl, clearBrokerCapabilitiesCache, probeBrokerHealth } = await import("./awb-capabilities.ts");
const { getStepRunRecord, preflightLimits, PREFLIGHT_ANSWER_BUDGET_MS } = await import("./quota-preflight.ts");
const {
	abortStep,
	addStep,
	createWorkflow,
	expireStale,
	onStepResult,
	rearmQuotaWaits,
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

// The real capability probe, against the fake broker's /health (test-setup.ts switches it off).
_brokerCapabilitiesImpl.probe = probeBrokerHealth;

// --- the fake clock and the fake quota reader ---------------------------------------
const MIN = 60_000;
const HOUR = 60 * MIN;
const BASE = Date.parse("2026-12-22T12:00:00.000Z");
let clockNow = BASE;
const usage: Record<QuotaRunner, number> = { claude: 10, codex: 10, copilot: 10 };
type ReadMode = "ok" | "unavailable" | "stale" | "throw" | "slow" | "cached";
/** "cached": a read without refresh answers this usage, as a 60 s cache would; a refresh answers the current one. */
let cachedUsage = 10;
let readMode: ReadMode = "ok";
let slowMs = 0;
const reads: { runner: QuotaRunner; refresh: boolean }[] = [];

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
			{ kind: "five_hour", scope: null, usedPercent: usage[runner], resetsAt: new Date(BASE + 2 * HOUR).toISOString(), windowMinutes: 300 },
			{ kind: "weekly", scope: null, usedPercent: 10, resetsAt: new Date(BASE + 72 * HOUR).toISOString(), windowMinutes: 10080 },
		],
	};
}

_quotaLaunchImpl.clock = () => clockNow;
_quotaLaunchImpl.read = async (runner, options) => {
	reads.push({ runner, refresh: options.refresh === true });
	if (readMode === "throw") throw new Error("QA-reader-broken");
	await new Promise((resolve) => setTimeout(resolve, readMode === "slow" ? slowMs : 2));
	if (readMode === "unavailable") {
		return { ...reading(runner), status: "unavailable", reason: "timeout", fetchedAt: null, ageSeconds: null, windows: [] };
	}
	if (readMode === "stale") return { ...reading(runner), status: "stale", reason: "timeout", ageSeconds: 300 };
	if (readMode === "cached" && options.refresh !== true) return { ...reading(runner), windows: reading(runner).windows.map((w) => (w.kind === "five_hour" ? { ...w, usedPercent: cachedUsage } : w)) };
	return reading(runner);
};

beforeEach(() => {
	clockNow = BASE;
	usage.claude = 10;
	usage.codex = 10;
	usage.copilot = 10;
	readMode = "ok";
	cachedUsage = 10;
	reads.length = 0;
	brokerCaps = ["preflight", "failure_kind"];
	_brokerCapabilitiesImpl.probe = probeBrokerHealth;
	clearBrokerCapabilitiesCache();
	preflightLimits.budgetMs = PREFLIGHT_ANSWER_BUDGET_MS;
	askBeforeAnswer.clear();
	earlyAnswers.length = 0;
	saveQuotaSettings({
		enabled: true,
		thresholdPercent: 90,
		harnesses: { claude: { enabled: null, threshold: null }, codex: { enabled: null, threshold: null }, copilot: { enabled: null, threshold: null } },
	});
	// Each test owns its waits: ticks must not reach another test's.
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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-preflight-wd-"));
	workdirs.push(dir);
	return dir;
}

let seq = 0;
function workflowOn(runner: "claude" | "codex" = "claude") {
	return createWorkflow(`QA-preflight ${runner} ${++seq}`, {
		workdir: freshWorkdir(),
		runner,
		...(runner === "claude" ? { model: "haiku" } : {}),
		permissionMode: "bypassPermissions",
	});
}

function commandStep(workflowId: string, source: string, options: Record<string, unknown> = {}) {
	const pipeline = insertPipeline({ source: `name: QA-preflight-pipe-${++seq}\nsteps:\n  - run: ${source}\n`, approve: true });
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

/** The agent runs dispatched to a hook (its /abort calls excluded). */
function runsOn(hookName: string): Dispatch[] {
	return dispatches.filter((d) => d.path === `/hook/${hookName}`);
}

function lastRun(hookName: string): Dispatch {
	const run = runsOn(hookName).at(-1);
	assert.ok(run, `a run on ${hookName}`);
	return run;
}

/** What the broker does once the run holds its workdir lock: ask the pre-start check (B1). */
function preflight(run: Dispatch) {
	assert.ok(run.body.preflightUrl, "the run carries a preflightUrl");
	return postJson(run.body.preflightUrl, { preflight: true, jobId: run.body.jobId ?? null });
}

/** The broker's result callback for a run its check stopped (B1). */
function notStarted(run: Dispatch) {
	return postJson(run.body.callbackUrl!, { ok: false, notStarted: true, reason: "quota_wait", exitCode: null, mode: "new", logFile: "/tmp/QA-log" });
}

function started(run: Dispatch) {
	return postJson(run.body.startedCallbackUrl!, { started: true });
}

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open()
		.prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY created_at, rowid")
		.all(workflowId, kind) as { payload: string }[];
	return rows.map((r) => JSON.parse(r.payload) as Record<string, any>);
}

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const t0 = Date.now();
	while (!check()) {
		if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Renewal: the account is back under the threshold and the wall clock is past the wait's next check. */
function renew(workflowId: string, runner: QuotaRunner = "claude"): void {
	usage[runner] = 20;
	const wait = getActiveQuotaWait(workflowId);
	if (wait) clockNow = Math.max(clockNow, Date.parse(wait.nextCheckAt) + 1);
}

/** After a resume, every recheck path again — API, tick, boot — launches nothing more on `hookName`. */
async function assertNoSecondLaunch(workflowId: string, hookName: string, expected: number): Promise<void> {
	await recheck(workflowId);
	await runQuotaWaitTick(cfg, log);
	await runQuotaWaitTick(cfg, log, "boot");
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(runsOn(hookName).length, expected, `still exactly ${expected} run(s) on ${hookName}`);
	assert.equal(getActiveQuotaWait(workflowId), null);
}

/** Asserts the run was deferred at its turn: proceed false, one active "queued" wait for `kind`. */
function assertDeferredAtTurn(answer: { status: number; json: Record<string, any> }, workflowId: string, kind: string): void {
	assert.equal(answer.status, 200);
	assert.deepEqual(answer.json, { proceed: false, reason: "quota_wait" });
	assert.equal(getWorkflow(workflowId)?.status, "quota_wait");
	const active = listQuotaWaits(workflowId).filter((w) => w.clearedAt === null);
	assert.equal(active.length, 1, "exactly one active quota wait");
	assert.equal(active[0]!.operation.kind, kind);
	assert.equal(active[0]!.origin, "queued");
}

// =====================================================================================
// B3 — the bridge's capabilities decide whether a run carries a preflightUrl

test("B3 older bridge: no capabilities → no preflightUrl, today's exact event body, and the run settles as today", async () => {
	brokerCaps = null;
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	assert.deepEqual(Object.keys(run.body).sort(), ["callbackUrl", "input", "jobId", "startedCallbackUrl"]);
	assert.equal(getStepRunRecord(step.id)?.preflight, false);
	assert.equal((await started(run)).status, 200);
	assert.equal(getStep(step.id)?.status, "running");
	assert.equal((await postJson(run.body.callbackUrl!, { ok: true, result: "QA-OK", session_id: "s-old" })).status, 200);
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the run completes as today");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
});

test("B3 older bridge: the gate before the dispatch still defers at 91% exactly as today (no preflightUrl involved)", async () => {
	brokerCaps = null;
	usage.claude = 91;
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(runsOn(workflow.agentName).length, 0);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.origin, "launch");
	const view = await api("GET", `/api/workflows/${workflow.id}`);
	assert.equal(view.json.workflow.quotaWait.id, wait.id);
	assert.equal("origin" in view.json.workflow.quotaWait, false, "an ordinary wait keeps exactly the G3 shape");
	const event = events(workflow.id, "workflow.quota_wait").at(-1)!;
	assert.equal(event.state, "waiting");
	assert.equal("origin" in event, false);
});

test("B3 a broker whose /health cannot be read has no capabilities: no preflightUrl", async () => {
	_brokerCapabilitiesImpl.probe = async () => null;
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(lastRun(workflow.agentName).body.preflightUrl, undefined);
});

test("B3 new bridge: each run carries a loopback preflightUrl with its own token; the broker is asked before every run", async () => {
	const before = healthProbes;
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const exec = lastRun(workflow.agentName);
	const url = new URL(exec.body.preflightUrl!);
	assert.equal(url.hostname, "127.0.0.1");
	assert.equal(url.pathname, `/api/steps/${step.id}/preflight`);
	assert.equal(url.searchParams.get("token"), getStep(step.id)?.callbackToken);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "s-b3" }, cfg, log);
	const judge = lastRun(workflow.agentName);
	const judgeToken = new URL(judge.body.preflightUrl!).searchParams.get("token");
	assert.equal(judgeToken, getStep(step.id)?.callbackToken);
	assert.notEqual(judgeToken, url.searchParams.get("token"), "the judge's run has its own token");
	assert.equal(healthProbes - before, 2, "one /health probe per dispatch: nothing is cached");
	// The judge's check at the threshold: it runs.
	usage.claude = 90;
	assert.deepEqual((await preflight(judge)).json, { proceed: true });
	// The exec's token is stale now: its check is refused and defers nothing.
	usage.claude = 99;
	assert.equal((await preflight(exec)).status, 401);
	assert.equal(listQuotaWaits(workflow.id).length, 0);
});

test("B3 a broker replaced by an older bridge at the same address gets no preflightUrl on the very next run (nothing cached)", async () => {
	const workflow = workflowOn();
	const first = addStep(workflow.id, "Reply exactly QA-ONE", {});
	const second = addStep(workflow.id, "Reply exactly QA-TWO", {});
	await startWorkflow(workflow.id, cfg, log, [first.id, second.id]);
	assert.ok(lastRun(workflow.agentName).body.preflightUrl, "the new bridge gets it");
	// Rolled back to an older bridge (no capabilities) right away.
	brokerCaps = null;
	await onStepResult(first.id, { ok: true, result: "QA-ONE", sessionId: "s-roll" }, cfg, log);
	const next = lastRun(workflow.agentName);
	assert.equal(next.body.jobId, second.id);
	assert.equal(next.body.preflightUrl, undefined, "the older bridge never sees a preflightUrl (it would render it into the prompt)");
	assert.deepEqual(Object.keys(next.body).sort(), ["callbackUrl", "input", "jobId", "startedCallbackUrl"]);
});

// =====================================================================================
// H1 — the engine's exec: 90 proceeds, 91 is deferred into one queued wait

test("H1 engine exec: at 90% when its turn comes the run proceeds and stays in flight, no wait", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getStep(step.id)?.status, "queued");
	usage.claude = 90;
	const answer = await preflight(lastRun(workflow.agentName));
	assert.equal(answer.status, 200);
	assert.deepEqual(answer.json, { proceed: true });
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	assert.deepEqual(reads.at(-1), { runner: "claude", refresh: false }, "the same gate as at the dispatch (cached reading)");
});

test("H1 engine exec: at 91% when its turn comes → proceed false, ONE quota wait (origin queued) for that exec, step not started, no retry or recovery used", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 2, recoverOnFailure: true });
	open().prepare("UPDATE steps SET retry_count = 1 WHERE id = ?").run(step.id);
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	usage.claude = 91;
	assertDeferredAtTurn(await preflight(run), workflow.id, "exec");
	const held = getStep(step.id)!;
	assert.equal(held.status, "pending", "taken out of flight, not failed");
	assert.equal(held.startedAt, null);
	assert.equal(held.phase, "exec");
	assert.equal(held.retryCount, 1, "no retry used");
	assert.equal(held.recoveryCount, 0, "no recovery used");
	assert.equal(listRecoveries(workflow.id).length, 0);
	assert.equal(events(workflow.id, "step.failed").length, 0);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.deepEqual(wait.operation, { kind: "exec", phase: "exec", manual: false, branch: null });
	assert.deepEqual(wait.blockingWindows.map((w) => [w.kind, w.usedPercent]), [["five_hour", 91]]);
	assert.equal(wait.thresholdPercent, 90);
	// The API and the report event say it came from the queue (optional field).
	const view = await api("GET", `/api/workflows/${workflow.id}`);
	assert.equal(view.json.workflow.quotaWait.origin, "queued");
	assert.equal(view.json.workflow.quotaWait.stepId, step.id);
	const listed = await api("GET", "/api/workflows");
	assert.equal(listed.json.workflows.find((w: { id: string }) => w.id === workflow.id)?.quotaWait?.origin, "queued");
	const waiting = events(workflow.id, "workflow.quota_wait");
	assert.equal(waiting.length, 1);
	assert.equal(waiting[0]!.origin, "queued");
	assert.equal(waiting[0]!.state, "waiting");
	assert.equal(waiting[0]!.step_id, step.id);
	// The sweeps neither time it out nor fail it.
	expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1, queuedTimeoutMs: 1 }, log);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getStep(step.id)?.status, "pending");
});

test("H1 late and repeated callbacks: notStarted (twice), a repeated check and the sweeps change nothing; still one wait", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(run), workflow.id, "exec");
	for (let i = 0; i < 2; i++) {
		const answer = await notStarted(run);
		assert.equal(answer.status, 200);
		assert.deepEqual(answer.json, { ok: true, ignored: "not_started" });
	}
	// The same run asking again gets the same answer and no second wait.
	assert.deepEqual((await preflight(run)).json, { proceed: false, reason: "quota_wait" });
	// Even once the quota is fine again: this run was told not to start.
	usage.claude = 10;
	assert.deepEqual((await preflight(run)).json, { proceed: false, reason: "quota_wait" });
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(listQuotaWaits(workflow.id).length, 1);
	assert.equal(getStep(step.id)?.status, "pending");
	assert.equal(getStep(step.id)?.retryCount, 0);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(events(workflow.id, "workflow.quota_wait").length, 1, "one event: nothing changed after the deferral");
});

test("H1 a check for a run whose start the broker already reported proceeds: an executing agent is never deferred", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	assert.equal((await started(run)).json.promoted, true);
	assert.equal(getStep(step.id)?.status, "running");
	usage.claude = 99;
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	assert.equal(getStep(step.id)?.status, "running");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
});

// =====================================================================================
// C2 — the resume runs the operation exactly once, with the original prompt and session

test("C2 resume after a queued deferral: exactly one launch, the original prompt (pipeline report included) and session; old-token callbacks are refused", async () => {
	const workflow = workflowOn();
	const first = addStep(workflow.id, "Reply exactly QA-ONE", {});
	const pipe = commandStep(workflow.id, "echo QA-REPORT-LINE");
	const step = addStep(workflow.id, "Reply exactly QA-TWO", {});
	await startWorkflow(workflow.id, cfg, log, [first.id, pipe.id, step.id]);
	await onStepResult(first.id, { ok: true, result: "QA-ONE", sessionId: "s-c2" }, cfg, log);
	await until(() => getStep(step.id)?.status === "queued", "the agent step after the pipeline is dispatched");
	const original = lastRun(workflow.agentName);
	assert.equal(original.body.jobId, step.id);
	assert.equal(original.headers.sessionid, "s-c2");
	assert.match(original.body.input ?? "", /QA-REPORT-LINE/, "the pipeline's report rides on this prompt");
	usage.claude = 92;
	assertDeferredAtTurn(await preflight(original), workflow.id, "exec");
	await notStarted(original);
	// Renewal → resumed once.
	renew(workflow.id);
	const resumed = await recheck(workflow.id);
	assert.equal(resumed.json.resumed, true);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 3, "QA-ONE, the deferred run, its one resume");
	const again = runs[2]!;
	assert.equal(again.body.jobId, step.id);
	assert.equal(again.body.input, original.body.input, "the very same prompt, report included");
	assert.equal(again.headers.sessionid, "s-c2", "the same session");
	assert.notEqual(new URL(again.body.preflightUrl!).searchParams.get("token"), new URL(original.body.preflightUrl!).searchParams.get("token"));
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	const cleared = listQuotaWaits(workflow.id).at(-1)!;
	assert.equal(cleared.outcome, "resumed");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
	// Callbacks of the run that never started (its token is stale now) are refused and change nothing.
	assert.equal((await notStarted(original)).status, 401);
	assert.equal((await started(original)).status, 401);
	assert.equal((await preflight(original)).status, 401);
	assert.equal(getStep(step.id)?.status, "queued");
	// The resumed run's own check proceeds, and it settles normally.
	assert.deepEqual((await preflight(again)).json, { proceed: true });
	await started(again);
	await postJson(again.body.callbackUrl!, { ok: true, result: "QA-TWO", session_id: "s-c2" });
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the workflow completes");
	assert.equal(runsOn(workflow.agentName).length, 3);
});

// =====================================================================================
// Each kind of operation: deferred at its turn, resumed once

test("H1 judge: deferred at its turn; the exec result, session and phase are kept; the resume is the judge, once", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "s-judge" }, cfg, log);
	const judge = lastRun(workflow.agentName);
	assert.match(judge.body.input ?? "", /"ok": true\|false/);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(judge), workflow.id, "judge");
	const held = getStep(step.id)!;
	assert.equal(held.status, "pending");
	assert.equal(held.phase, "judge");
	assert.equal(held.result, "QA-OK written");
	assert.equal(held.sessionId, "s-judge");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 3, "exec, deferred judge, resumed judge");
	assert.equal(runs[2]!.body.input, judge.body.input, "the same judge prompt");
	assert.equal(runs[2]!.headers.sessionid, "s-judge");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
});

test("H1 retry after a judge's rejection: deferred at its turn, its retry given back; the resume carries the reason and counts the retry once", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-retry" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-REASON-9" }), sessionId: "s-retry" }, cfg, log);
	const retry = lastRun(workflow.agentName);
	assert.match(retry.body.input ?? "", /QA-REASON-9/);
	assert.equal(getStep(step.id)?.retryCount, 1);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(retry), workflow.id, "retry");
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry used while it waits");
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 4, "exec, judge, deferred retry, resumed retry");
	assert.equal(runs[3]!.body.input, retry.body.input, "the same retry prompt, reason included");
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 4);
	assert.equal(getStep(step.id)?.retryCount, 1);
});

test("H1 timeout retry: deferred at its turn, its retry given back; resumed once with the timeout note", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	promoteQueuedToRunning(step.id);
	open().prepare("UPDATE steps SET started_at = ?, last_progress_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", step.id);
	expireStale({ ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 1_000 }, log);
	await until(() => runsOn(workflow.agentName).length === 2, "the timeout retry is dispatched");
	const retry = lastRun(workflow.agentName);
	assert.match(retry.body.input ?? "", /previous attempt at this step timed out/);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(retry), workflow.id, "timeout_retry");
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry used while it waits");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 3);
	assert.match(runs[2]!.body.input ?? "", /previous attempt at this step timed out/);
	assert.equal(getStep(step.id)?.retryCount, 1);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
});

test("H1 branch agent: deferred at its turn after its pipeline ran once; the resume is the agent, once, never the pipeline", async () => {
	const workflow = workflowOn();
	const step = commandStep(workflow.id, "echo QA-echo", { onSuccessTask: "Reply exactly QA-SUCCESS-TASK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => runsOn(workflow.agentName).length === 1, "the on-success agent is dispatched");
	const agent = lastRun(workflow.agentName);
	assert.match(agent.body.input ?? "", /QA-SUCCESS-TASK/);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(agent), workflow.id, "branch");
	assert.deepEqual(getActiveQuotaWait(workflow.id)?.operation, { kind: "branch", phase: "on_success", manual: false, branch: "on_success" });
	assert.equal(getStep(step.id)?.status, "pending");
	assert.equal(getStep(step.id)?.phase, "on_success");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(workflow.agentName).length, 2);
	assert.equal(lastRun(workflow.agentName).body.input, agent.body.input);
	assert.equal(listPipelineRunsForStep(step.id).length, 1, "the pipeline is never re-run");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

test("H1 manual ▶ run: deferred at its turn as a ▶ run (the workflow keeps its badge); resumed once as a ▶ run", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await runStep(workflow.id, step.id, cfg, log);
	assert.equal(getStep(step.id)?.status, "queued");
	const badge = getWorkflow(workflow.id)?.status;
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(lastRun(workflow.agentName)), workflow.id, "exec");
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.manual, true);
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(workflow.agentName).length, 2);
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getStep(step.id)?.manualRun, true);
	assert.equal(getWorkflow(workflow.id)?.status, badge, "a ▶ run never runs the engine");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

test("H1 standalone step: checked on its OWN runner — claude over, codex under proceeds; codex over is deferred; codex switched off proceeds", async () => {
	const workflow = workflowOn("claude");
	const own = addStep(workflow.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "codex" });
	const ownHook = `${workflow.agentName}-standalone-${own.id.slice(0, 8)}`;
	await startWorkflow(workflow.id, cfg, log, [own.id]);
	const run = lastRun(ownHook);
	usage.claude = 99;
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	assert.equal(reads.at(-1)?.runner, "codex");
	// codex's own protection off: no reading, no wait.
	saveQuotaSettings({ harnesses: { codex: { enabled: false } } });
	usage.codex = 99;
	const readsBefore = reads.length;
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	assert.equal(reads.length, readsBefore, "no reading while protection is off for codex");
	// codex on again, with its own threshold: 85 → 86 blocks.
	saveQuotaSettings({ harnesses: { codex: { enabled: null, threshold: 85 } } });
	usage.codex = 85;
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	usage.codex = 86;
	assertDeferredAtTurn(await preflight(run), workflow.id, "exec");
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.runner, "codex");
	assert.equal(wait.thresholdPercent, 85);
	renew(workflow.id, "codex");
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(runsOn(ownHook).length, 2);
	await assertNoSecondLaunch(workflow.id, ownHook, 2);
});

/** A workflow whose step failed for good on a judge rejection, with its Failure recovery dispatched. */
async function recoveryDispatched() {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-rec" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "s-rec" }, cfg, log);
	const hook = `${workflow.agentName}-recovery`;
	await until(() => runsOn(hook).length === 1, "the recovery is dispatched");
	return { workflow, step, hook, run: lastRun(hook) };
}

test("H1 Failure recovery: deferred at its turn, the SAME recovery is kept and held (its recovery given back); resumed once as that recovery", async () => {
	const { workflow, step, hook, run } = await recoveryDispatched();
	const recoveryId = run.body.jobId!;
	assert.equal(getRecovery(recoveryId)?.status, "running");
	assert.equal(getStep(step.id)?.recoveryCount, 1);
	assert.equal(new URL(run.body.preflightUrl!).pathname, `/api/recoveries/${recoveryId}/preflight`);
	// At 90%: proceeds.
	usage.claude = 90;
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	// At 96%: deferred.
	usage.claude = 96;
	assertDeferredAtTurn(await preflight(run), workflow.id, "recovery");
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.replay.recoveryId, recoveryId);
	assert.equal(wait.replay.recoveryHeld, true);
	assert.equal(getRecovery(recoveryId)?.status, "running", "kept, held by the wait (never removed)");
	assert.equal(listRecoveries(workflow.id).length, 1);
	assert.equal(getStep(step.id)?.recoveryCount, 0, "no recovery used while it waits");
	assert.equal(getStep(step.id)?.status, "failed", "the step stays failed, as a deferred recovery leaves it");
	// Its late and repeated callbacks change nothing; the same run asking again gets the same answer.
	assert.deepEqual((await notStarted(run)).json, { ok: true, ignored: "not_started" });
	assert.deepEqual((await preflight(run)).json, { proceed: false, reason: "quota_wait" });
	expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1 }, log);
	assert.equal(getRecovery(recoveryId)?.status, "running", "the recovery watchdog skips a held recovery");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(listQuotaWaits(workflow.id).filter((w) => w.clearedAt === null).length, 1);
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	assert.equal(runsOn(hook).length, 2);
	assert.equal(lastRun(hook).body.jobId, recoveryId, "the same recovery is relaunched");
	assert.equal(listRecoveries(workflow.id).length, 1);
	assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once, at its real launch");
	// The relaunch has its own run credential: the deferred run's callbacks are refused.
	assert.equal((await notStarted(run)).status, 401);
	assert.equal((await started(run)).status, 401);
	await assertNoSecondLaunch(workflow.id, hook, 2);
	await api("POST", `/api/workflows/${workflow.id}/recovery/abort`);
	assert.equal(getRecovery(recoveryId)?.status, "gave_up");
});

test("race: the broker starts a deferred recovery anyway (its answer was lost) — the hub follows that run and never launches a second recovery", async () => {
	const { workflow, step, hook, run } = await recoveryDispatched();
	const recoveryId = run.body.jobId!;
	usage.claude = 96;
	assertDeferredAtTurn(await preflight(run), workflow.id, "recovery");
	assert.equal(getStep(step.id)?.recoveryCount, 0);
	// The run started: its callbacks still authenticate (the recovery was kept).
	assert.equal((await started(run)).status, 200);
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(listQuotaWaits(workflow.id).at(-1)?.outcome, "resumed");
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	assert.equal(getStep(step.id)?.recoveryCount, 1, "the recovery is counted again: it runs");
	assert.ok(getRecovery(recoveryId)?.runStartedAt, "its run is recorded as started");
	renew(workflow.id);
	await assertNoSecondLaunch(workflow.id, hook, 1);
	assert.equal(listRecoveries(workflow.id).length, 1, "one recovery");
	// Its turn ends: it settles as any recovery run does.
	await postJson(run.body.callbackUrl!, { ok: true, result: "QA-done", session_id: "s-r" });
	await until(() => getRecovery(recoveryId)?.status === "gave_up", "the recovery settles");
});

// =====================================================================================
// Unknown, off, errors and the time budget: always proceed, never a wait

for (const mode of ["unavailable", "stale", "throw"] as const) {
	test(`H1 ${mode} reading at its turn: proceed true, no wait`, async () => {
		const workflow = workflowOn();
		const step = addStep(workflow.id, "Reply exactly QA-OK", {});
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		usage.claude = 99;
		readMode = mode;
		assert.deepEqual((await preflight(lastRun(workflow.agentName))).json, { proceed: true });
		assert.equal(getStep(step.id)?.status, "queued");
		assert.equal(listQuotaWaits(workflow.id).length, 0);
	});
}

test("H1 an internal error while deciding: proceed true, no wait, the error is logged", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	usage.claude = 99;
	const clock = _quotaLaunchImpl.clock;
	_quotaLaunchImpl.clock = () => {
		throw new Error("QA-internal-error");
	};
	try {
		const answer = await preflight(lastRun(workflow.agentName));
		assert.equal(answer.status, 200);
		assert.deepEqual(answer.json, { proceed: true });
	} finally {
		_quotaLaunchImpl.clock = clock;
	}
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	assert.equal(getStep(step.id)?.status, "queued");
	assert.ok(logs.some((l) => l.includes("QA-internal-error") && l.includes("the run starts")));
});

test("H1 protection off globally: proceed true without reading; back on, 91% defers", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	assert.equal((await api("PUT", "/api/settings/quota", { enabled: false })).status, 200);
	usage.claude = 99;
	const before = reads.length;
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	assert.equal(reads.length, before, "nothing read");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	// Claude's own switch off (global on): the same.
	assert.equal((await api("PUT", "/api/settings/quota", { enabled: true, harnesses: { claude: { enabled: false } } })).status, 200);
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	// Back on: the same run is checked again and deferred.
	assert.equal((await api("PUT", "/api/settings/quota", { harnesses: { claude: { enabled: null } } })).status, 200);
	assertDeferredAtTurn(await preflight(run), workflow.id, "exec");
	assert.equal(getStep(step.id)?.status, "pending");
});

test("H1 a reading slower than the budget: the answer is proceed within the budget, and the late reading creates no wait", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	preflightLimits.budgetMs = 100;
	readMode = "slow";
	slowMs = 400;
	usage.claude = 99;
	const t0 = Date.now();
	const answer = await preflight(lastRun(workflow.agentName));
	const took = Date.now() - t0;
	assert.deepEqual(answer.json, { proceed: true });
	assert.ok(took < 350, `answered within the budget (${took} ms)`);
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(listQuotaWaits(workflow.id).length, 0, "the late reading defers nothing");
	assert.equal(getStep(step.id)?.status, "queued");
	assert.ok(logs.some((l) => l.includes("no decision within the time budget")));
});

test("H1 a bad or unknown token is a 401 and defers nothing; a run the hub no longer has in flight proceeds without a wait", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	usage.claude = 99;
	const bad = new URL(run.body.preflightUrl!);
	bad.searchParams.set("token", "QA-not-the-token");
	assert.equal((await postJson(bad.toString(), { preflight: true, jobId: step.id })).status, 401);
	const none = new URL(run.body.preflightUrl!);
	none.searchParams.delete("token");
	assert.equal((await postJson(none.toString(), { preflight: true, jobId: step.id })).status, 401);
	assert.equal((await postJson(`${hub}/api/steps/QA-unknown-step/preflight?token=x`, { preflight: true })).status, 401);
	assert.equal((await postJson(`${hub}/api/recoveries/QA-unknown-recovery/preflight?token=x`, { preflight: true })).status, 401);
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	// The operator aborted the queued step: its run is no longer the hub's; its check (current token) defers nothing.
	await abortStep(workflow.id, step.id, log);
	assert.equal(getStep(step.id)?.status, "failed");
	assert.deepEqual((await preflight(run)).json, { proceed: true });
	assert.equal(listQuotaWaits(workflow.id).length, 0);
});

test("H1 a run that waited in the queue is checked on a FRESH reading: the dispatch's cached reading (90%) does not let a 95% run start", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	// The account went to 95% while the run waited; a 60 s cache would still say 90%.
	readMode = "cached";
	cachedUsage = 90;
	usage.claude = 95;
	// Its turn comes 30 s after its dispatch.
	const record = JSON.parse((open().prepare("SELECT run_record FROM steps WHERE id = ?").get(step.id) as { run_record: string }).run_record);
	record.dispatchedAt = new Date(Date.now() - 30_000).toISOString();
	open().prepare("UPDATE steps SET run_record = ? WHERE id = ?").run(JSON.stringify(record), step.id);
	const before = reads.length;
	assertDeferredAtTurn(await preflight(lastRun(workflow.agentName)), workflow.id, "exec");
	assert.deepEqual(reads.slice(before).at(-1), { runner: "claude", refresh: true }, "read fresh");
	assert.equal(getStep(step.id)?.status, "pending");
});

test("H1 a run whose turn comes right after its dispatch is checked on the dispatch's reading (no second provider call)", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const before = reads.length;
	assert.deepEqual((await preflight(lastRun(workflow.agentName))).json, { proceed: true });
	assert.deepEqual(reads.slice(before), [{ runner: "claude", refresh: false }]);
});

test("race: the run's start is reported while its check is reading the quota — the check never defers it (the run is followed, not launched again)", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	readMode = "slow";
	slowMs = 300;
	usage.claude = 99;
	const answer = preflight(run);
	await new Promise((resolve) => setTimeout(resolve, 50));
	// The started callback lands while the reading is in flight.
	assert.equal((await started(run)).json.promoted, true);
	assert.deepEqual((await answer).json, { proceed: true }, "a run whose start was reported is never deferred");
	assert.equal(getStep(step.id)?.status, "running");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	assert.equal(getStep(step.id)?.retryCount, 0);
	readMode = "ok";
	await postJson(run.body.callbackUrl!, { ok: true, result: "QA-OK", session_id: "s-race" });
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the run settles once");
	assert.equal(runsOn(workflow.agentName).length, 1);
});

// =====================================================================================
// Races

test("race: an idle broker asks the check before the hub handled its acceptance — the step is held (never marked queued), its report stays undelivered, resumed once", async () => {
	const workflow = workflowOn();
	const pipe = commandStep(workflow.id, "echo QA-RACE-REPORT");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	askBeforeAnswer.set(workflow.agentName, () => {
		usage.claude = 93;
	});
	await startWorkflow(workflow.id, cfg, log, [pipe.id, step.id]);
	await until(() => earlyAnswers.length === 1, "the broker asked before answering");
	await until(() => getWorkflow(workflow.id)?.status === "quota_wait", "the wait holds the run");
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.deepEqual(earlyAnswers[0]!.json, { proceed: false, reason: "quota_wait" });
	const held = getStep(step.id)!;
	assert.equal(held.status, "pending", "not marked queued by the late acceptance");
	assert.equal(held.queuedAt, null);
	const report = open().prepare("SELECT pending_report_delivered AS d FROM steps WHERE id = ?").get(pipe.id) as { d: number };
	assert.equal(report.d, 0, "the report was not delivered: the run never started");
	assert.equal(getActiveQuotaWait(workflow.id)?.origin, "queued");
	askBeforeAnswer.clear();
	const original = lastRun(workflow.agentName);
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(runsOn(workflow.agentName).length, 2);
	assert.equal(lastRun(workflow.agentName).body.input, original.body.input, "the report rides on the resumed prompt");
	assert.equal(getStep(step.id)?.status, "queued");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

test("race: the broker starts a deferred run anyway (its answer was lost) — the hub follows that run, drops the wait, and never launches it again", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(run), workflow.id, "exec");
	assert.equal(getStep(step.id)?.retryCount, 0);
	const answer = await started(run);
	assert.equal(answer.status, 200);
	assert.equal(answer.json.promoted, true);
	assert.equal(getStep(step.id)?.status, "running");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(listQuotaWaits(workflow.id).at(-1)?.outcome, "resumed");
	renew(workflow.id);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 1);
	await postJson(run.body.callbackUrl!, { ok: true, result: "QA-OK", session_id: "s-anyway" });
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the run that did start settles the step");
	assert.equal(runsOn(workflow.agentName).length, 1, "it ran once");
});

test("race: a deferred run's result without a started callback is followed the same way (settled once)", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(run), workflow.id, "exec");
	await postJson(run.body.callbackUrl!, { ok: true, result: "QA-OK", session_id: "s-result-only" });
	await until(() => getWorkflow(workflow.id)?.status === "completed", "settled from the result");
	assert.equal(getStep(step.id)?.status, "done");
	assert.equal(getActiveQuotaWait(workflow.id), null);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 1);
});

test("race: the operator paused the workflow while its run was queued — the check holds it in a wait paused by the operator; only Resume launches it, once", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal((await api("POST", `/api/workflows/${workflow.id}/pause`)).status, 200);
	usage.claude = 95;
	const answer = await preflight(lastRun(workflow.agentName));
	assert.deepEqual(answer.json, { proceed: false, reason: "quota_wait" });
	assert.equal(getWorkflow(workflow.id)?.status, "paused", "the operator's pause is kept");
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.pausedByOperator, true);
	assert.equal(wait.origin, "queued");
	assert.equal(getStep(step.id)?.status, "pending");
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(workflow.agentName).length, 1, "nothing resumes by itself while paused");
	assert.equal((await api("POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [step.id] })).status, 200);
	await until(() => runsOn(workflow.agentName).length === 2, "Resume launches it");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

test("operator: Abort of the step a queued wait holds clears it without launching; Restart and Delete clear theirs; late callbacks change nothing", async () => {
	// Abort.
	const aborted = workflowOn();
	const step = addStep(aborted.id, "Reply exactly QA-OK", {});
	await startWorkflow(aborted.id, cfg, log, [step.id]);
	const run = lastRun(aborted.agentName);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(run), aborted.id, "exec");
	await abortStep(aborted.id, step.id, log);
	assert.equal(getActiveQuotaWait(aborted.id), null);
	assert.equal(listQuotaWaits(aborted.id).at(-1)?.outcome, "cancelled");
	assert.equal(getStep(step.id)?.status, "failed");
	assert.equal(getWorkflow(aborted.id)?.status, "failed");
	assert.deepEqual((await notStarted(run)).json, { ok: true, ignored: "not_started" });
	assert.equal(getStep(step.id)?.status, "failed");
	renew(aborted.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(aborted.agentName).length, 1, "nothing launched");

	// Restart: the wait goes, the restarted run is gated (and checked at its turn) on its own.
	usage.claude = 10;
	const restarted = workflowOn();
	const again = addStep(restarted.id, "Reply exactly QA-OK", {});
	await startWorkflow(restarted.id, cfg, log, [again.id]);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(lastRun(restarted.agentName)), restarted.id, "exec");
	usage.claude = 10;
	assert.equal((await api("POST", `/api/workflows/${restarted.id}/restart`, { stepIds: [again.id] })).status, 200);
	assert.equal(listQuotaWaits(restarted.id).filter((w) => w.clearedAt === null).length, 0);
	assert.equal(listQuotaWaits(restarted.id).at(-1)?.outcome, "cancelled");
	assert.equal(runsOn(restarted.agentName).length, 2, "the restart's own run");
	assert.deepEqual((await preflight(lastRun(restarted.agentName))).json, { proceed: true });

	// Delete.
	const deleted = workflowOn();
	const gone = addStep(deleted.id, "Reply exactly QA-OK", {});
	await startWorkflow(deleted.id, cfg, log, [gone.id]);
	const goneRun = lastRun(deleted.agentName);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(goneRun), deleted.id, "exec");
	assert.equal((await api("DELETE", `/api/workflows/${deleted.id}`)).status, 200);
	assert.equal(listQuotaWaits(deleted.id).length, 0);
	assert.equal((await notStarted(goneRun)).status, 401, "the step is gone");
});

// =====================================================================================
// Hub restarts

test("restart between the block and the callback: the wait survives, the late notStarted is a no-op, the resume runs once", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const run = lastRun(workflow.agentName);
	usage.claude = 95;
	assertDeferredAtTurn(await preflight(run), workflow.id, "exec");
	const wait = getActiveQuotaWait(workflow.id)!;
	// --- the hub restarts on the same database.
	closeDatabase();
	setQuotaWaitRuntime(null);
	assert.ok(rearmQuotaWaits(log).some((w) => w.id === wait.id), "re-armed, not cleared");
	setQuotaWaitRuntime({ cfg, log });
	assert.equal(getActiveQuotaWait(workflow.id)?.origin, "queued");
	assert.deepEqual((await notStarted(run)).json, { ok: true, ignored: "not_started" });
	assert.deepEqual((await preflight(run)).json, { proceed: false, reason: "quota_wait" }, "the same run asking again after the restart");
	assert.equal(listQuotaWaits(workflow.id).filter((w) => w.clearedAt === null).length, 1);
	renew(workflow.id);
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 1);
	assert.equal(runsOn(workflow.agentName).length, 2);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

test("restart between the dispatch and the check: the persisted run record still defers exactly that operation", async () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "s-restart" }, cfg, log);
	const judge = lastRun(workflow.agentName);
	closeDatabase();
	setQuotaWaitRuntime(null);
	rearmQuotaWaits(log);
	setQuotaWaitRuntime({ cfg, log });
	usage.claude = 97;
	assertDeferredAtTurn(await preflight(judge), workflow.id, "judge");
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(workflow.agentName).length, 3);
	assert.equal(lastRun(workflow.agentName).body.input, judge.body.input);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
});

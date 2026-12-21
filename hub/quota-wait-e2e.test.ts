/**
 * Usage protection, end to end (milestone 2 D4): done criteria 2 and 3 of
 * "Target · Usage protection", driven through the real engine.
 *
 *   DC2 — With a 90% threshold, 90% is allowed and 91% in either the five-hour
 *         or the weekly window prevents dispatch. The workflow enters
 *         quota_wait without starting the step, consuming a retry or triggering
 *         failure recovery. Command-only steps are unaffected.
 *   DC3 — After renewal, including across hub restarts and laptop sleep, the
 *         hub rechecks all applicable windows and resumes the deferred
 *         operation once. Completed work, the selected steps, session, phase
 *         and review gates are preserved.
 *
 * Every test is named after what it proves (the QA report cites the names).
 *
 * Real workflows, the real engine (workflow.ts / runner.ts), the real HTTP API;
 * fakes for everything outside the hub: a fake quota reader and a fake clock
 * (`_quotaLaunchImpl`), a fake awb broker that records every dispatch, one-line
 * shell pipelines in temp dirs. No real account, CLI or network.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-e2e-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");
process.env.CODEX_HOME = path.join(tmpHome, "codex");
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}

// --- the fake awb broker: the dispatch recorder ---------------------------------------
interface Dispatch {
	path: string;
	headers: http.IncomingHttpHeaders;
	body: { jobId?: string; input?: string };
}
const dispatches: Dispatch[] = [];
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
		dispatches.push({ path: req.url ?? "", headers: req.headers, body });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const db = await import("./db.ts");
const { closeDatabase, getStep, getWorkflow, listRecoveries, listSteps, listWorkflows, open, promoteQueuedToRunning, saveReportSettings } = db;
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { listPipelineRunsForStep } = await import("./pipeline-runs.ts");
const { _quotaLaunchImpl, getActiveQuotaWait, getQuotaWait, listQuotaWaits } = await import("./quota-wait.ts");
const { addMilestone, createTarget, listTargetLog, listTargetWakes, setTargetPlanner, setWorkflowMilestone } = await import("./targets-store.ts");
const { installTargetWakes, uninstallTargetWakes, whenTargetWakesIdle } = await import("./target-wake.ts");
const { runSchedulerTick } = await import("./scheduler.ts");
const {
	addStep,
	continueStep,
	createWorkflow,
	expireStale,
	failCommandStepsLeftByRestart,
	onStepResult,
	performQuotaRecheck,
	rearmQuotaWaits,
	reconcileOrphanRetryWaits,
	runQuotaWaitTick,
	runStep,
	setQuotaWaitRuntime,
	setSchedule,
	startWorkflow,
} = await import("./workflow.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaRunner = import("./quota.ts").QuotaRunner;
type QuotaWindow = import("./quota.ts").QuotaWindow;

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
const BASE = Date.parse("2026-12-19T12:00:00.000Z");
let clockNow = BASE;

interface Usage {
	five: number;
	weekly: number;
	/** A model-scoped weekly window. */
	scoped?: { scope: string; used: number };
	/** When the five-hour window resets (default BASE + 2 h). */
	fiveReset?: number;
}
const usage: Record<QuotaRunner, Usage> = { claude: { five: 10, weekly: 10 }, codex: { five: 10, weekly: 10 }, copilot: { five: 10, weekly: 10 } };
/** Every reading the gate asked for: which runner, and whether it bypassed the cache. */
const reads: { runner: QuotaRunner; refresh: boolean }[] = [];

function reading(runner: QuotaRunner): QuotaReading {
	const u = usage[runner];
	const fiveReset = new Date(u.fiveReset ?? BASE + 2 * HOUR).toISOString();
	const weeklyReset = new Date(BASE + 72 * HOUR).toISOString();
	const windows: QuotaWindow[] = [
		{ kind: "five_hour", scope: null, usedPercent: u.five, resetsAt: fiveReset, windowMinutes: 300 },
		{ kind: "weekly", scope: null, usedPercent: u.weekly, resetsAt: weeklyReset, windowMinutes: 10080 },
	];
	if (u.scoped) windows.push({ kind: "weekly", scope: u.scoped.scope, usedPercent: u.scoped.used, resetsAt: weeklyReset, windowMinutes: 10080 });
	return {
		runner,
		accountKey: runner === "claude" ? "c1aude0000000000000000000000000a" : "c0dex00000000000000000000000000b",
		plan: runner === "claude" ? "max" : "plus",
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
	await new Promise((resolve) => setTimeout(resolve, 5));
	return reading(runner);
};

function setUsage(runner: QuotaRunner, five: number, weekly: number, extra: Partial<Usage> = {}): void {
	usage[runner] = { five, weekly, ...extra };
}

beforeEach(() => {
	clockNow = BASE;
	setUsage("claude", 10, 10);
	setUsage("codex", 10, 10);
	reads.length = 0;
	// Each test owns its waits and schedules: ticks must not reach another test's.
	open().prepare("UPDATE quota_waits SET cleared_at = ?, outcome = 'cancelled' WHERE cleared_at IS NULL").run(new Date(BASE).toISOString());
	open().prepare("UPDATE workflows SET schedule_state = 'cancelled', next_run_at = NULL WHERE schedule_state = 'armed'").run();
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	_quotaLaunchImpl.clock = () => Date.now();
	setQuotaWaitRuntime(null);
	uninstallTargetWakes();
	server.close();
	broker.close();
	for (const dir of workdirs) fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- helpers -------------------------------------------------------------------------

function freshWorkdir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-e2e-wd-"));
	workdirs.push(dir);
	return dir;
}

let seq = 0;
function workflowOn(runner: "claude" | "codex", options: { model?: string | null; recoveryModel?: string } = {}) {
	const model = options.model === undefined ? (runner === "claude" ? "haiku" : null) : options.model;
	return createWorkflow(`QA-e2e ${runner} ${++seq}`, {
		workdir: freshWorkdir(),
		runner,
		...(model ? { model } : {}),
		permissionMode: "bypassPermissions",
		...(options.recoveryModel ? { recoveryModel: options.recoveryModel } : {}),
	});
}

function commandStep(workflowId: string, source: string, options: Record<string, unknown> = {}) {
	const pipeline = insertPipeline({ source: `name: QA-e2e-pipe-${++seq}\nsteps:\n  - run: ${source}\n`, approve: true });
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

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open()
		.prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY created_at, rowid")
		.all(workflowId, kind) as { payload: string }[];
	return rows.map((r) => JSON.parse(r.payload) as Record<string, any>);
}

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Renewal: the account is back under the threshold and the wall clock is past the wait's next check. */
function renew(workflowId: string, runner: QuotaRunner = "claude", extra: Partial<Usage> = {}): void {
	setUsage(runner, 20, 20, extra);
	const wait = getActiveQuotaWait(workflowId);
	if (wait) clockNow = Math.max(clockNow, Date.parse(wait.nextCheckAt) + 1);
}

/**
 * After renewal, rechecks again through every path — the API, the tick, the
 * boot pass — and asserts nothing more is launched on `hookName`.
 */
async function assertNoSecondLaunch(workflowId: string, hookName: string, expected: number): Promise<void> {
	await recheck(workflowId);
	await runQuotaWaitTick(cfg, log);
	await runQuotaWaitTick(cfg, log, "boot");
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(runsOn(hookName).length, expected, `still exactly ${expected} run(s) on ${hookName}`);
	assert.equal(getActiveQuotaWait(workflowId), null);
}

// =====================================================================================
// 1. DC2 — 90% is allowed, 91% blocks, in five_hour and in weekly separately

for (const kind of ["five_hour", "weekly"] as const) {
	const at = (used: number) => (kind === "five_hour" ? [used, 10] : [10, used]) as [number, number];

	test(`DC2 ${kind}: 90% is allowed — the step is dispatched and the workflow never waits`, async () => {
		setUsage("claude", ...at(90));
		const workflow = workflowOn("claude");
		const step = addStep(workflow.id, "Reply exactly QA-OK", {});
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		assert.equal(getWorkflow(workflow.id)?.status, "running");
		assert.equal(getStep(step.id)?.status, "queued");
		assert.equal(runsOn(workflow.agentName).length, 1);
		assert.equal(listQuotaWaits(workflow.id).length, 0);
		await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: `s-90-${kind}` }, cfg, log);
		assert.equal(getWorkflow(workflow.id)?.status, "completed");
		assert.equal(events(workflow.id, "workflow.status_changed").some((e) => e.to === "quota_wait"), false);
	});

	test(`DC2 ${kind}: 91% blocks — not started, quota_wait, retryCount unchanged, no Failure recovery, not failed`, async () => {
		setUsage("claude", ...at(91));
		const workflow = workflowOn("claude");
		const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 2, recoverOnFailure: true });
		open().prepare("UPDATE steps SET retry_count = 1 WHERE id = ?").run(step.id);
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
		const after = getStep(step.id)!;
		assert.equal(after.status, "pending", "not started and not failed");
		assert.equal(after.startedAt, null);
		assert.equal(after.retryCount, 1, "no retry consumed");
		assert.equal(after.recoveryCount, 0);
		assert.equal(listRecoveries(workflow.id).length, 0, "no Failure recovery");
		assert.equal(runsOn(workflow.agentName).length, 0, "nothing dispatched");
		assert.equal(events(workflow.id, "step.started").length, 0);
		assert.equal(events(workflow.id, "step.failed").length, 0);
		const wait = getActiveQuotaWait(workflow.id)!;
		assert.deepEqual(
			wait.blockingWindows.map((w) => [w.kind, w.usedPercent]),
			[[kind, 91]],
		);
		assert.equal(wait.thresholdPercent, 90);
		// It stays that way: the sweeps neither time it out nor fail it.
		expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1 }, log);
		assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
		assert.equal(getStep(step.id)?.status, "pending");
	});
}

// =====================================================================================
// 2. DC2 — command-only steps are unaffected

test("DC2 command-only: a workflow of only a command step runs its pipeline unchanged while claude and codex are both over", async () => {
	setUsage("claude", 99, 99);
	setUsage("codex", 99, 99);
	const workflow = workflowOn("claude");
	const step = commandStep(workflow.id, "echo QA-echo");
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getWorkflow(workflow.id)?.status === "completed", "the pipeline completes");
	assert.equal(getStep(step.id)?.status, "done");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
	assert.deepEqual(reads, [], "no quota is read for a pipeline");
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	assert.equal(runsOn(workflow.agentName).length, 0);
});

// =====================================================================================
// 3. DC3 — renewal resumes the deferred operation once, for each operation kind

test("DC3 resume once: engine exec", async () => {
	setUsage("claude", 91, 10);
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.deepEqual(reads.at(-1), { runner: "claude", refresh: true }, "rechecked with refresh");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 1);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s-exec" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

test("DC3 resume once: manual ▶ run (resumed as a ▶ run)", async () => {
	setUsage("claude", 10, 91);
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await runStep(workflow.id, step.id, cfg, log);
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.manual, true);
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getStep(step.id)?.manualRun, true);
	assert.notEqual(getWorkflow(workflow.id)?.status, "running", "a ▶ run never runs the engine");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 1);
});

test("DC3 resume once: judge — the exec work is not repeated", async () => {
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: "QA-OK written", sessionId: "s-judge" }, cfg, log);
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.kind, "judge");
	assert.equal(runsOn(workflow.agentName).length, 1, "the exec ran, the judge waits");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 2, "exec + judge");
	assert.match(runs[1]!.body.input ?? "", /"ok": true\|false/, "the second run is the judge, not the work again");
	assert.equal(getStep(step.id)?.result, "QA-OK written");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: true, reason: "met" }), sessionId: "s-judge" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

test("DC3 resume once: judge-rejection retry — the same retry reason, the retry counted once", async () => {
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-retry" }, cfg, log);
	setUsage("claude", 95, 10);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-REASON-7" }), sessionId: "s-retry" }, cfg, log);
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.kind, "retry");
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry consumed while it waits");
	renew(workflow.id);
	await runQuotaWaitTick(cfg, log);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 3, "exec, judge, retry");
	assert.match(runs[2]!.body.input ?? "", /QA-REASON-7/);
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once");
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
	assert.equal(getStep(step.id)?.retryCount, 1);
});

test("DC3 resume once: timeout retry", async () => {
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	promoteQueuedToRunning(step.id);
	open().prepare("UPDATE steps SET started_at = ?, last_progress_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", step.id);
	setUsage("claude", 95, 10);
	expireStale({ ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 1_000 }, log);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the timeout retry waits");
	assert.equal(getActiveQuotaWait(workflow.id)?.operation.kind, "timeout_retry");
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry consumed while it waits");
	renew(workflow.id);
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	const runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 2);
	assert.match(runs[1]!.body.input ?? "", /previous attempt at this step timed out/);
	assert.equal(getStep(step.id)?.retryCount, 1);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 2);
});

for (const branch of ["on_success", "on_failure"] as const) {
	test(`DC3 resume once: branch agent ${branch} — the pipeline is not re-run`, async () => {
		setUsage("claude", 95, 10);
		const workflow = workflowOn("claude");
		const task = branch === "on_success" ? "Reply exactly QA-SUCCESS-TASK" : "Reply exactly QA-FAILURE-TASK";
		const step = commandStep(
			workflow.id,
			branch === "on_success" ? "echo QA-echo" : "exit 3",
			branch === "on_success" ? { onSuccessTask: task } : { onFailureTask: task, maxRetries: 0 },
		);
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		await until(() => getActiveQuotaWait(workflow.id) !== null, "the branch agent waits");
		assert.deepEqual(getActiveQuotaWait(workflow.id)?.operation, { kind: "branch", phase: branch, manual: false, branch });
		assert.equal(listPipelineRunsForStep(step.id).length, 1);
		renew(workflow.id);
		await runQuotaWaitTick(cfg, log);
		const runs = runsOn(workflow.agentName);
		assert.equal(runs.length, 1);
		assert.match(runs[0]!.body.input ?? "", branch === "on_success" ? /QA-SUCCESS-TASK/ : /QA-FAILURE-TASK/);
		assert.equal(getStep(step.id)?.phase, branch);
		assert.equal(listPipelineRunsForStep(step.id).length, 1, "the pipeline ran once, before the wait");
		await assertNoSecondLaunch(workflow.id, workflow.agentName, 1);
		assert.equal(listPipelineRunsForStep(step.id).length, 1);
	});
}

test("DC3 resume once: Failure recovery agent, gated on the workflow's runner with the recovery model", async () => {
	// Only the recovery model (opus) is over: its model-scoped window does not touch the workflow's haiku.
	setUsage("claude", 10, 10, { scoped: { scope: "opus", used: 96 } });
	const workflow = workflowOn("claude", { model: "haiku", recoveryModel: "claude-opus-5-5" });
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-rec" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "s-rec" }, cfg, log);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.operation.kind, "recovery");
	assert.equal(wait.runner, "claude");
	assert.equal(wait.model, "claude-opus-5-5");
	assert.equal(listRecoveries(workflow.id).length, 0, "not started while waiting");
	renew(workflow.id, "claude", { scoped: { scope: "opus", used: 30 } });
	assert.equal((await recheck(workflow.id)).json.resumed, true);
	assert.equal(getWorkflow(workflow.id)?.status, "recovering");
	assert.equal(listRecoveries(workflow.id).length, 1);
	assert.equal(runsOn(`${workflow.agentName}-recovery`).length, 1);
	await assertNoSecondLaunch(workflow.id, `${workflow.agentName}-recovery`, 1);
	assert.equal(listRecoveries(workflow.id).length, 1, "one recovery");
	await api("POST", `/api/workflows/${workflow.id}/recovery/abort`);
});

test("DC3 resume once: Target planner wake step", async () => {
	installTargetWakes(cfg, log);
	try {
		// A planner that already ran its first step, and an active Target.
		const planner = workflowOn("claude");
		const first = addStep(planner.id, "Reply with the word READY", {});
		await startWorkflow(planner.id, cfg, log, [first.id]);
		await onStepResult(first.id, { ok: true, result: "READY", sessionId: "s-planner" }, cfg, log);
		assert.equal(getWorkflow(planner.id)?.status, "completed");
		const target = createTarget({ name: `QA-e2e-target-${++seq}`, status: "active" });
		setTargetPlanner(target.id, planner.id);
		const milestone = addMilestone(target.id, { title: "QA-M1" });
		const member = workflowOn("claude");
		setWorkflowMilestone(member.id, milestone.id);
		const work = addStep(member.id, "Reply exactly QA-OK", {});
		await startWorkflow(member.id, cfg, log, [work.id]);
		// The milestone ends while the account is over: the planner's wake step waits.
		setUsage("claude", 95, 10);
		await onStepResult(work.id, { ok: true, result: "QA-OK", sessionId: "s-member" }, cfg, log);
		await whenTargetWakesIdle();
		await until(() => getActiveQuotaWait(planner.id) !== null, "the wake step waits");
		const wake = listSteps(planner.id).find((s) => s.description.startsWith("Wake:"))!;
		assert.equal(getActiveQuotaWait(planner.id)?.stepId, wake.id);
		assert.equal(runsOn(planner.agentName).length, 1, "only the planner's first step ran");
		renew(planner.id);
		assert.equal((await recheck(planner.id)).json.resumed, true);
		assert.equal(runsOn(planner.agentName).length, 2);
		assert.equal(runsOn(planner.agentName)[1]!.body.jobId, wake.id);
		assert.equal(runsOn(planner.agentName)[1]!.headers.sessionid, "s-planner", "on the planner's own session");
		await assertNoSecondLaunch(planner.id, planner.agentName, 2);
	} finally {
		uninstallTargetWakes();
	}
});

// =====================================================================================
// 4. DC3 — across a hub restart, on the same database

test("DC3 hub restart: the wait survives a restart on the same database and resumes once; completed work, selection, session, phase and a later review gate are preserved", async () => {
	const workflow = workflowOn("claude");
	const done = addStep(workflow.id, "Reply exactly QA-ONE", {});
	const judged = addStep(workflow.id, "Write QA-TWO", { acceptanceCriteria: "it says QA-TWO" });
	const gated = addStep(workflow.id, "Reply exactly QA-THREE", { manualReview: true });
	const after = addStep(workflow.id, "Reply exactly QA-FOUR", {});
	const unselected = addStep(workflow.id, "Not part of this run", {});
	await startWorkflow(workflow.id, cfg, log, [done.id, judged.id, gated.id, after.id]);
	await onStepResult(done.id, { ok: true, result: "QA-ONE", sessionId: "s-shared" }, cfg, log);
	// Step 2's work runs; its judge is deferred.
	assert.equal(runsOn(workflow.agentName).length, 2);
	setUsage("claude", 92, 10);
	await onStepResult(judged.id, { ok: true, result: "QA-TWO written", sessionId: "s-shared" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.operation.kind, "judge");

	// --- the hub restarts: the database is closed and reopened, the boot path runs.
	closeDatabase();
	setQuotaWaitRuntime(null);
	assert.equal(failCommandStepsLeftByRestart(log), 0);
	assert.equal(reconcileOrphanRetryWaits(log), 0);
	assert.ok(rearmQuotaWaits(log).some((w) => w.id === wait.id), "re-armed, not cleared");
	setQuotaWaitRuntime({ cfg, log });
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 0, "not due yet: still waiting after boot");

	// Everything the run had is still there.
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(getStep(done.id)?.status, "done");
	assert.equal(getStep(done.id)?.result, "QA-ONE");
	assert.equal(getWorkflow(workflow.id)?.lastSessionId, "s-shared");
	const held = getStep(judged.id)!;
	assert.equal(held.status, "pending");
	assert.equal(held.phase, "judge");
	assert.equal(held.result, "QA-TWO written");
	assert.deepEqual(
		listSteps(workflow.id)
			.filter((s) => s.kind === "task" && s.selected)
			.map((s) => s.id),
		[judged.id, gated.id, after.id],
		"the selection (done steps leave it, as always)",
	);
	assert.equal(getStep(unselected.id)?.selected, false);

	// Renewal → resumed once: the judge (not the work), on the shared session.
	renew(workflow.id);
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	let runs = runsOn(workflow.agentName);
	assert.equal(runs.length, 3, "one more run: the judge");
	assert.equal(runs[2]!.headers.sessionid, "s-shared");
	assert.match(runs[2]!.body.input ?? "", /"ok": true\|false/);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 3);
	await onStepResult(judged.id, { ok: true, result: JSON.stringify({ ok: true, reason: "met" }), sessionId: "s-shared" }, cfg, log);

	// The later review gate still stops the run.
	runs = runsOn(workflow.agentName);
	assert.equal(runs.at(-1)!.body.jobId, gated.id);
	await onStepResult(gated.id, { ok: true, result: "QA-THREE", sessionId: "s-shared" }, cfg, log);
	assert.equal(getStep(gated.id)?.status, "waiting");
	assert.equal(getWorkflow(workflow.id)?.status, "waiting");
	assert.equal(runsOn(workflow.agentName).some((r) => r.body.jobId === after.id), false, "stopped at the gate");
	await continueStep(workflow.id, gated.id, cfg, log);
	assert.equal(runsOn(workflow.agentName).at(-1)!.body.jobId, after.id);
	assert.equal(runsOn(workflow.agentName).some((r) => r.body.jobId === unselected.id), false);
});

// =====================================================================================
// 5. DC3 — laptop sleep

test("DC3 laptop sleep: a wait due in 10 minutes, the clock jumps 8 hours, the first tick rechecks once and resumes once", async () => {
	setUsage("claude", 91, 10, { fiveReset: BASE + 9 * MIN });
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.nextCheckAt, new Date(BASE + 10 * MIN).toISOString(), "due in 10 minutes");
	clockNow = BASE + 5 * MIN;
	assert.equal(await runQuotaWaitTick(cfg, log), 0, "not due before the sleep");
	// The laptop sleeps: no tick for 8 hours, then one tick after waking.
	clockNow = BASE + 8 * HOUR;
	setUsage("claude", 4, 12, { fiveReset: BASE + 13 * HOUR });
	reads.length = 0;
	assert.equal(await runQuotaWaitTick(cfg, log), 1, "one recheck");
	assert.equal(reads.length, 1);
	assert.deepEqual(reads[0], { runner: "claude", refresh: true });
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(runsOn(workflow.agentName).length, 1, "resumed once");
	clockNow += 30_000;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(runsOn(workflow.agentName).length, 1);
});

// =====================================================================================
// 6. No duplicate launches

test("DC3 no duplicate launches: the recheck API, the tick and the boot path racing → one dispatch", async () => {
	setUsage("claude", 91, 10);
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const wait = getActiveQuotaWait(workflow.id)!;
	renew(workflow.id);
	await Promise.all([
		recheck(workflow.id),
		recheck(workflow.id),
		recheck(workflow.id),
		runQuotaWaitTick(cfg, log),
		(async () => {
			rearmQuotaWaits(log);
			return runQuotaWaitTick(cfg, log, "boot");
		})(),
		performQuotaRecheck(wait.id, cfg, log, "api"),
		performQuotaRecheck(wait.id, cfg, log, "tick"),
		performQuotaRecheck(wait.id, cfg, log, "boot"),
	]);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(runsOn(workflow.agentName).length, 1, "exactly one dispatch");
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(events(workflow.id, "workflow.quota_wait").filter((e) => e.outcome === "resumed").length, 1);
});

// =====================================================================================
// 7. The effective runner and model

test("effective runner: a standalone codex step in a claude workflow is gated on codex", async () => {
	setUsage("claude", 95, 95);
	setUsage("codex", 20, 20);
	const runs = workflowOn("claude");
	const own = addStep(runs.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "codex" });
	await startWorkflow(runs.id, cfg, log, [own.id]);
	assert.equal(runsOn(`${runs.agentName}-standalone-${own.id.slice(0, 8)}`).length, 1, "claude over does not hold a codex step");
	assert.deepEqual(reads.map((r) => r.runner), ["codex"]);

	setUsage("claude", 20, 20);
	setUsage("codex", 10, 95);
	const waits = workflowOn("claude");
	const codexStep = addStep(waits.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "codex" });
	await startWorkflow(waits.id, cfg, log, [codexStep.id]);
	const wait = getActiveQuotaWait(waits.id)!;
	assert.equal(wait.runner, "codex");
	assert.equal(wait.stepId, codexStep.id);
	renew(waits.id, "codex");
	await runQuotaWaitTick(cfg, log);
	assert.equal(runsOn(`${waits.agentName}-standalone-${codexStep.id.slice(0, 8)}`).length, 1, "resumed on codex");
	assert.deepEqual(reads.at(-1), { runner: "codex", refresh: true });
});

test("effective runner: a standalone claude step in a codex workflow is gated on claude", async () => {
	setUsage("codex", 95, 95);
	setUsage("claude", 20, 20);
	const runs = workflowOn("codex");
	const own = addStep(runs.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "claude", standaloneModel: "haiku" });
	await startWorkflow(runs.id, cfg, log, [own.id]);
	assert.equal(runsOn(`${runs.agentName}-standalone-${own.id.slice(0, 8)}`).length, 1);
	assert.deepEqual(reads.map((r) => r.runner), ["claude"]);

	setUsage("codex", 20, 20);
	setUsage("claude", 93, 10);
	const waits = workflowOn("codex");
	const plain = addStep(waits.id, "Reply exactly QA-CODEX", {});
	const claudeStep = addStep(waits.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "claude", standaloneModel: "haiku" });
	await startWorkflow(waits.id, cfg, log, [plain.id, claudeStep.id]);
	assert.equal(runsOn(waits.agentName).length, 1, "the codex step runs");
	await onStepResult(plain.id, { ok: true, result: "QA-CODEX", sessionId: "s-codex" }, cfg, log);
	const wait = getActiveQuotaWait(waits.id)!;
	assert.equal(wait.runner, "claude");
	assert.equal(wait.model, "haiku");
	assert.equal(wait.stepId, claudeStep.id);
});

test("effective runner: a model-scoped window holds only launches on the matching model", async () => {
	setUsage("claude", 10, 10, { scoped: { scope: "opus", used: 97 } });
	// The workflow's own model decides for its steps.
	const haiku = workflowOn("claude", { model: "haiku" });
	const s1 = addStep(haiku.id, "Reply exactly QA-OK", {});
	await startWorkflow(haiku.id, cfg, log, [s1.id]);
	assert.equal(runsOn(haiku.agentName).length, 1, "haiku ignores the opus window");
	const opus = workflowOn("claude", { model: "claude-opus-5-5" });
	const s2 = addStep(opus.id, "Reply exactly QA-OK", {});
	await startWorkflow(opus.id, cfg, log, [s2.id]);
	assert.deepEqual(
		getActiveQuotaWait(opus.id)?.blockingWindows.map((w) => [w.kind, w.scope, w.usedPercent]),
		[["weekly", "opus", 97]],
	);
	assert.equal(runsOn(opus.agentName).length, 0);
	// A standalone step's own model decides for it, inside the same haiku workflow.
	const mixed = workflowOn("claude", { model: "haiku" });
	const onOpus = addStep(mixed.id, "Reply exactly QA-OK", { kind: "standalone", standaloneModel: "claude-opus-5-5" });
	await startWorkflow(mixed.id, cfg, log, [onOpus.id]);
	assert.equal(getActiveQuotaWait(mixed.id)?.model, "claude-opus-5-5");
	const onSonnet = workflowOn("claude", { model: "haiku" });
	const sonnetStep = addStep(onSonnet.id, "Reply exactly QA-OK", { kind: "standalone", standaloneModel: "claude-sonnet-5-5" });
	await startWorkflow(onSonnet.id, cfg, log, [sonnetStep.id]);
	assert.equal(getActiveQuotaWait(onSonnet.id), null);
	assert.equal(runsOn(`${onSonnet.agentName}-standalone-${sonnetStep.id.slice(0, 8)}`).length, 1);
});

// =====================================================================================
// 8. Milestones and the scheduler

test("milestone: a quota_wait workflow keeps its milestone running — no failed milestone, no planner failure wake", async () => {
	installTargetWakes(cfg, log);
	try {
		const planner = workflowOn("claude");
		const target = createTarget({ name: `QA-e2e-target-${++seq}`, status: "active" });
		setTargetPlanner(target.id, planner.id);
		const milestone = addMilestone(target.id, { title: "QA-M1" });
		const member = workflowOn("claude");
		setWorkflowMilestone(member.id, milestone.id);
		// A failed earlier step and a deferred recovery: still not a failed milestone.
		setUsage("claude", 10, 10, { scoped: { scope: "opus", used: 99 } });
		open().prepare("UPDATE workflows SET recovery_model = 'claude-opus-5-5' WHERE id = ?").run(member.id);
		const step = addStep(member.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
		await startWorkflow(member.id, cfg, log, [step.id]);
		await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s-m" }, cfg, log);
		await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "s-m" }, cfg, log);
		await whenTargetWakesIdle();
		assert.equal(getWorkflow(member.id)?.status, "quota_wait");
		assert.equal(getStep(step.id)?.status, "failed");
		const detail = await api("GET", `/api/targets/${target.id}`);
		const shown = (detail.json.target.milestones as Record<string, any>[]).find((m) => m.id === milestone.id)!;
		assert.equal(shown.status, "running");
		assert.equal(listTargetWakes(target.id).length, 0, "no planner wake");
		assert.equal(listTargetLog(target.id).some((e) => e.kind === "fail"), false, "no failure entry");
		assert.equal(listSteps(planner.id).length, 0);
	} finally {
		uninstallTargetWakes();
	}
});

test("scheduler: a scheduled workflow in quota_wait does not fire a second instance", async () => {
	setUsage("claude", 91, 10);
	const workflow = workflowOn("claude");
	addStep(workflow.id, "Reply exactly QA-OK", {});
	const armedAt = new Date("2026-12-20T08:00:00.000Z");
	const firstDue = new Date("2026-12-20T09:00:00.000Z");
	const secondDue = new Date("2026-12-21T09:00:00.000Z");
	setSchedule(workflow.id, { spec: { kind: "daily", time: "09:00" }, timezone: "UTC" }, { now: armedAt });
	const tick = (now: Date) => runSchedulerTick({ cfg, log, now, permissionState: () => ({ kind: "unrestricted" as const }) });
	const first = await tick(firstDue);
	assert.deepEqual(first.fired, [workflow.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait", "the fired instance waits for quota");
	const next = first.created[0]!;
	const before = listWorkflows().length;
	const second = await tick(secondDue);
	assert.deepEqual(second.fired, [], "no second instance fired");
	assert.deepEqual(second.skipped, [next], "skipped as busy");
	assert.equal(listWorkflows().length, before);
	assert.equal(runsOn(workflow.agentName).length, 0);
	assert.equal(runsOn(getWorkflow(next)!.agentName).length, 0);
});

// =====================================================================================
// 9. Manual pause during a wait

test("manual pause during a wait: no auto-resume after renewal; Resume runs it once", async () => {
	setUsage("claude", 91, 10);
	const workflow = workflowOn("claude");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const paused = await api("POST", `/api/workflows/${workflow.id}/pause`);
	assert.equal(paused.json.workflow.status, "paused");
	assert.equal(paused.json.workflow.quotaWait.pausedByOperator, true);
	renew(workflow.id);
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	clockNow += HOUR;
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal((await recheck(workflow.id)).json.resumed, false);
	assert.equal(getWorkflow(workflow.id)?.status, "paused");
	assert.equal(runsOn(workflow.agentName).length, 0, "nothing resumed on its own");
	const resumed = await api("POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [step.id] });
	assert.equal(resumed.json.workflow.status, "running");
	assert.equal(runsOn(workflow.agentName).length, 1);
	await assertNoSecondLaunch(workflow.id, workflow.agentName, 1);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s-paused" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

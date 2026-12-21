/**
 * Usage protection, the launch gate for GitHub Copilot (milestone 5, contract
 * row K1): every launch whose EFFECTIVE runner is copilot is checked before any
 * side effect. 90 is allowed and 91 blocks; a stale or unavailable reading and
 * an unlimited or unknown entitlement never do. A blocked launch enters
 * `quota_wait` like a Claude or Codex one: nothing dispatched or reported as
 * started, no retry consumed, no recovery. Pipelines are never checked.
 *
 * The readings go through the real core and the real `account.getQuota` parser;
 * only the provider's answer is fake (the fixture with some fields replaced), so
 * no account, CLI or network is touched. The clock is fake too: Date stands
 * still at T0 and moves only where a test moves it. The awb broker is a local
 * fake HTTP server and the pipelines are one-line shell commands.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, mock, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-copilot-gate-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.COPILOT_HOME = path.join(tmpHome, "copilot");
process.env.GH_CONFIG_DIR = path.join(tmpHome, "gh");
for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) delete process.env[name];

const T0 = Date.parse("2026-12-19T10:00:00.000Z");
const RESET = "2027-01-01T00:00:00.000Z";
mock.timers.enable({ apis: ["Date"], now: T0 });

// --- the fake awb broker -----------------------------------------------------------
const dispatched: string[] = [];
const broker = http.createServer((req, res) => {
	req.resume();
	req.on("end", () => {
		dispatched.push(req.url ?? "");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: (broker.address() as { port: number }).port, hooks: {} }));

const { getStep, getWorkflow, listRecoveries, open, promoteQueuedToRunning, saveCopilotToken, saveReportSettings } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { listPipelineRunsForStep } = await import("./pipeline-runs.ts");
const { QuotaFailure, _quotaImpl, readQuota } = await import("./quota.ts");
const { copilotQuotaProvider } = await import("./quota-copilot.ts");
const { evaluateQuotaGate, saveQuotaSettings } = await import("./quota-gate.ts");
const { _quotaLaunchImpl, getActiveQuotaWait, listQuotaWaits } = await import("./quota-wait.ts");
const { addStep, createWorkflow, expireStale, onStepResult, runStep, startWorkflow } = await import("./workflow.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaReason = import("./quota.ts").QuotaReason;
type QuotaRunner = import("./quota.ts").QuotaRunner;
type ReadQuotaOptions = import("./quota.ts").ReadQuotaOptions;

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the fake provider: the fixture's answer, through the real parse ------------------
const FIXTURE = JSON.parse(fs.readFileSync(new URL("./fixtures/quota/copilot-get-quota.json", import.meta.url), "utf8")) as Record<string, any>;
let answer: Record<string, any>;
let failure: QuotaReason | null;
let account: string;
const reads: Array<{ runner: QuotaRunner; options: ReadQuotaOptions }> = [];

/** Copilot's premium requests at `usedPercent`; `fields` replaces more of the snapshot. */
function setCopilot(usedPercent: number, fields: Record<string, unknown> = {}): void {
	answer = structuredClone(FIXTURE);
	Object.assign(answer.quotaSnapshots.premium_interactions, { remainingPercentage: 100 - usedPercent, ...fields });
}

/** Claude always answers 10%, straight from the reader: only Copilot is under test here. */
const claudeReading = (): QuotaReading => ({
	runner: "claude",
	accountKey: "0123456789abcdef0123456789abcdef",
	plan: "max",
	status: "ok",
	reason: null,
	source: "simulated",
	fetchedAt: new Date().toISOString(),
	ageSeconds: 0,
	windows: [{ kind: "five_hour", scope: null, usedPercent: 10, resetsAt: RESET, windowMinutes: 300 }],
});

beforeEach(() => {
	mock.timers.setTime(T0);
	_quotaImpl.reset();
	_quotaImpl.log = () => {};
	_quotaImpl.providers.copilot = {
		...copilotQuotaProvider,
		identify: () => ({ accountId: account }),
		fetchRaw: async () => {
			if (failure) throw new QuotaFailure(failure);
			return structuredClone(answer);
		},
	};
	_quotaLaunchImpl.read = async (runner, options) => {
		reads.push({ runner, options });
		return runner === "claude" ? claudeReading() : readQuota(runner, options);
	};
	failure = null;
	account = "QA-copilot-account";
	setCopilot(10);
	reads.length = 0;
	logs.length = 0;
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	mock.timers.reset();
	broker.close();
	for (const dir of [...workdirs, tmpHome]) fs.rmSync(dir, { recursive: true, force: true });
});

// --- helpers -------------------------------------------------------------------------
let seq = 0;
function workflowOn(runner: "claude" | "copilot", options: { sandbox?: "docker" } = {}) {
	const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-copilot-wd-"));
	workdirs.push(workdir);
	return createWorkflow(`copilot gate ${++seq}`, { workdir, runner, model: runner === "claude" ? "haiku" : "claude-haiku-4.5", permissionMode: "bypassPermissions", ...options });
}

/** The agent runs the broker was asked for on a hook (not its /abort calls). */
const launches = (hookName: string): number => dispatched.filter((url) => url === `/hook/${hookName}`).length;
const standaloneHook = (agentName: string, stepId: string): string => `${agentName}-standalone-${stepId.slice(0, 8)}`;

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open().prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY rowid").all(workflowId, kind) as { payload: string }[];
	return rows.map((row) => JSON.parse(row.payload) as Record<string, any>);
}

/** Polls with real time: Date stands still here. */
async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 1000 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(check(), `timed out waiting: ${what}`);
}

function assertWaits(workflowId: string, stepId: string, operation: { kind: string; phase: string; manual?: boolean; branch?: string | null }) {
	assert.equal(getWorkflow(workflowId)?.status, "quota_wait");
	assert.equal(listQuotaWaits(workflowId).length, 1);
	const wait = getActiveQuotaWait(workflowId);
	assert.ok(wait, "one active wait");
	assert.equal(wait.stepId, stepId);
	assert.equal(wait.runner, "copilot");
	assert.deepEqual(wait.operation, { manual: false, branch: null, ...operation });
	const step = getStep(stepId)!;
	assert.ok(!["running", "queued", "waiting"].includes(step.status), `the step is not in flight (${step.status})`);
	assert.equal(step.recoveryCount, 0);
	assert.equal(listRecoveries(workflowId).length, 0, "no Failure recovery");
	const reported = events(workflowId, "workflow.quota_wait");
	assert.deepEqual(reported.map((e) => [e.state, e.runner, e.step_id]), [["waiting", "copilot", stepId]]);
	return wait;
}

/** Starts a one-step copilot workflow and says whether its step was launched. */
async function startsOnCopilot(): Promise<boolean> {
	const workflow = workflowOn("copilot");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const launched = launches(workflow.agentName) === 1;
	assert.equal(getWorkflow(workflow.id)?.status, launched ? "running" : "quota_wait");
	assert.equal(getStep(step.id)?.status, launched ? "queued" : "pending");
	assert.equal(getActiveQuotaWait(workflow.id) === null, launched);
	return launched;
}

// ---------------------------------------------------------------------------------------
// The threshold

test("90%: the copilot step starts normally", async () => {
	setCopilot(90);
	const workflow = workflowOn("copilot");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(launches(workflow.agentName), 1);
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(events(workflow.id, "step.started").length, 1);
	assert.equal(listQuotaWaits(workflow.id).length, 0);
	assert.deepEqual(reads, [{ runner: "copilot", options: { refresh: false } }], "checked once, on copilot");
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s1" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

test("91%: quota_wait without starting the step; retries and recovery untouched", async () => {
	setCopilot(91);
	const workflow = workflowOn("copilot");
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 2, recoverOnFailure: true });
	const before = getStep(step.id)!;
	await startWorkflow(workflow.id, cfg, log, [step.id]);

	const wait = assertWaits(workflow.id, step.id, { kind: "exec", phase: "exec" });
	assert.equal(wait.reason, "copilot premium_requests 91% > 90%");
	assert.deepEqual(wait.blockingWindows, [{ kind: "premium_requests", scope: null, usedPercent: 91, resetsAt: RESET }]);
	assert.equal(wait.thresholdPercent, 90);
	assert.equal(wait.nextCheckAt, "2027-01-01T00:01:00.000Z");
	assert.equal(wait.model, "claude-haiku-4.5");
	assert.match(wait.accountKey ?? "", /^[0-9a-f]{32}$/);
	const after = getStep(step.id)!;
	assert.deepEqual(
		[after.status, after.retryCount, after.recoveryCount, after.startedAt, after.sessionId, after.callbackToken],
		["pending", 0, 0, null, null, before.callbackToken],
	);
	assert.equal(launches(workflow.agentName), 0, "nothing reached the broker");
	assert.equal(events(workflow.id, "step.started").length, 0);
	assert.equal(events(workflow.id, "step.failed").length, 0);
	expireStale({ ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1 }, log);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait", "it never times out");
	assert.ok(![...logs, JSON.stringify(wait)].some((text) => text.includes(account)), "no raw account id");
});

test("just above 90 and AI credits block too; the saved threshold and the switch apply", async () => {
	setCopilot(90.4);
	assert.equal(await startsOnCopilot(), false);
	_quotaImpl.reset();
	setCopilot(91);
	answer.tokenBasedBilling = true;
	assert.equal(await startsOnCopilot(), false);
	try {
		saveQuotaSettings({ thresholdPercent: 95 });
		assert.equal(await startsOnCopilot(), true);
		saveQuotaSettings({ enabled: false, thresholdPercent: 50 });
		reads.length = 0;
		assert.equal(await startsOnCopilot(), true);
		assert.deepEqual(reads, [], "switched off: nothing is read");
	} finally {
		saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	}
});

// ---------------------------------------------------------------------------------------
// What never blocks

test("stale: a reading over the threshold blocks while fresh, and no longer once older than the cache TTL", async () => {
	setCopilot(95);
	assert.equal(await startsOnCopilot(), false);
	failure = "timeout";
	mock.timers.setTime(T0 + 59_000);
	assert.equal(await startsOnCopilot(), false, "still within the 60 s cache: a fresh reading");
	mock.timers.setTime(T0 + 61_000);
	const reading = await readQuota("copilot");
	assert.deepEqual([reading.status, reading.windows[0].usedPercent], ["stale", 95], "the last good windows are still shown");
	logs.length = 0;
	assert.equal(await startsOnCopilot(), true);
	assert.equal(logs.filter((line) => /^quota unknown: runner=copilot reason=timeout .*launching anyway$/.test(line)).length, 1);

	// The rule itself, also for an "ok" reading somebody held too long.
	const fresh: QuotaReading = { ...reading, status: "ok", reason: null, fetchedAt: new Date(T0).toISOString() };
	const settings = { enabled: true, thresholdPercent: 90 };
	const decide = (now: number) => evaluateQuotaGate({ runner: "copilot", reading: fresh, settings, now }).decision;
	assert.deepEqual([decide(T0), decide(T0 + 60_000), decide(T0 + 60_999), decide(T0 + 61_000)], ["wait", "wait", "unknown", "unknown"], "a reading 60.999 s old is older than the cache");
});

test("unavailable: no reason code blocks a launch", async () => {
	setCopilot(99);
	for (const reason of ["token_expired", "timeout", "malformed", "cli_missing", "rate_limited", "provider_error"] as const) {
		failure = reason;
		_quotaImpl.reset();
		assert.equal((await readQuota("copilot")).status, "unavailable");
		assert.equal(await startsOnCopilot(), true, reason);
	}
});

test("unlimited and unknown entitlements never block, whatever the percentages say", async () => {
	setCopilot(100, { isUnlimitedEntitlement: true, entitlementRequests: -1 });
	assert.equal((await readQuota("copilot")).entitlement, "unlimited");
	assert.equal(await startsOnCopilot(), true);
	_quotaImpl.reset();
	setCopilot(100, { entitlementRequests: 0 });
	assert.equal((await readQuota("copilot")).entitlement, "unknown");
	logs.length = 0;
	assert.equal(await startsOnCopilot(), true);
	assert.ok(logs.some((line) => line.startsWith("quota unknown: runner=copilot reason=entitlement_unknown ")));

	// Not even a reading that carries windows next to such an entitlement.
	const base = await readQuota("copilot");
	const windows = [{ kind: "premium_requests" as const, scope: null, usedPercent: 99, resetsAt: RESET, windowMinutes: null }];
	const decide = (entitlement: QuotaReading["entitlement"]) =>
		evaluateQuotaGate({ runner: "copilot", reading: { ...base, windows, entitlement }, settings: { enabled: true, thresholdPercent: 90 }, now: T0 }).decision;
	assert.deepEqual([decide("limited"), decide("unlimited"), decide("unknown"), decide(undefined)], ["wait", "allow", "unknown", "unknown"]);
});

test("a reset time that is not after the read does not count as already renewed: 95% still blocks", async () => {
	for (const resetDate of [new Date(T0).toISOString(), "2026-12-01T00:00:00.000Z", undefined]) {
		_quotaImpl.reset();
		setCopilot(95, { resetDate });
		const workflow = workflowOn("copilot");
		const step = addStep(workflow.id, "Reply exactly QA-OK", {});
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		const wait = assertWaits(workflow.id, step.id, { kind: "exec", phase: "exec" });
		assert.equal(wait.blockingWindows[0].resetsAt, null, "not shown as a renewal time");
		assert.ok(Date.parse(wait.nextCheckAt) > T0, "the next check is in the future");
	}
});

test("accounts are isolated: one at 95 waits, the other at 10 starts", async () => {
	setCopilot(95);
	assert.equal(await startsOnCopilot(), false);
	account = "QA-copilot-account-2";
	setCopilot(10);
	assert.equal(await startsOnCopilot(), true);
	account = "QA-copilot-account";
	assert.equal(await startsOnCopilot(), false, "the first account's own cached reading");
});

// ---------------------------------------------------------------------------------------
// Every other launch kind

test("▶ run: deferred as a manual operation, the earlier result kept", async () => {
	setCopilot(91);
	const workflow = workflowOn("copilot");
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	open().prepare("UPDATE steps SET retry_count = 2, result = 'earlier result' WHERE id = ?").run(step.id);
	await runStep(workflow.id, step.id, cfg, log);
	assertWaits(workflow.id, step.id, { kind: "exec", phase: "exec", manual: true });
	assert.deepEqual([getStep(step.id)?.retryCount, getStep(step.id)?.result], [2, "earlier result"]);
	assert.equal(launches(workflow.agentName), 0);
});

test("judge, then retry after a rejection: each is deferred and consumes no retry", async () => {
	for (const operation of ["judge", "retry"] as const) {
		_quotaImpl.reset();
		setCopilot(10);
		const workflow = workflowOn("copilot");
		const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2, recoverOnFailure: true });
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		if (operation === "retry") await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s2" }, cfg, log);
		const sent = launches(workflow.agentName);
		_quotaImpl.reset();
		setCopilot(91);
		const result = operation === "retry" ? JSON.stringify({ ok: false, reason: "it says QA-NO" }) : "QA-OK";
		await onStepResult(step.id, { ok: true, result, sessionId: "s2" }, cfg, log);
		const wait = assertWaits(workflow.id, step.id, { kind: operation, phase: operation === "judge" ? "judge" : "exec" });
		assert.equal(getStep(step.id)?.retryCount, 0, "no retry consumed");
		if (operation === "retry") assert.equal(wait.replay.retryReason, "it says QA-NO");
		assert.equal(launches(workflow.agentName), sent, "nothing more was dispatched");
	}
});

test("timeout retry: deferred, with the counted retry given back", async () => {
	const workflow = workflowOn("copilot");
	const step = addStep(workflow.id, "Reply exactly QA-OK", { maxRetries: 1, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	promoteQueuedToRunning(step.id);
	open().prepare("UPDATE steps SET started_at = ?, last_progress_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", step.id);
	_quotaImpl.reset();
	setCopilot(91);
	expireStale({ ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 1_000 }, log);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the timeout retry is deferred");
	assertWaits(workflow.id, step.id, { kind: "timeout_retry", phase: "exec" });
	assert.equal(getStep(step.id)?.retryCount, 0);
	assert.equal(launches(workflow.agentName), 1, "only the first run");
});

test("Failure recovery agent: deferred before its row, count or hook exist", async () => {
	const workflow = workflowOn("copilot");
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "s3" }, cfg, log);
	_quotaImpl.reset();
	setCopilot(91);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "s3" }, cfg, log);
	assertWaits(workflow.id, step.id, { kind: "recovery", phase: "judge" });
	assert.equal(launches(`${workflow.agentName}-recovery`), 0);
	assert.equal(events(workflow.id, "step.recovery").length, 0);
});

function commandStep(workflowId: string, run: string, options: Record<string, unknown> = {}) {
	const pipeline = insertPipeline({ source: `name: copilot-gate-pipe-${++seq}\nsteps:\n  - run: ${run}\n`, approve: true });
	return addStep(workflowId, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {}, ...options });
}

test("pipelines are never checked; their branch agents are", async () => {
	setCopilot(99);
	const plain = workflowOn("copilot");
	const command = commandStep(plain.id, "echo QA-echo");
	await startWorkflow(plain.id, cfg, log, [command.id]);
	await until(() => getWorkflow(plain.id)?.status === "completed", "the pipeline completes");
	assert.deepEqual(reads, [], "no quota read for a pipeline");

	for (const [run, branch, options] of [
		["echo QA-echo", "on_success", { onSuccessTask: "Reply exactly QA-OK" }],
		["exit 3", "on_failure", { onFailureTask: "Explain why", maxRetries: 0, recoverOnFailure: true }],
	] as const) {
		const workflow = workflowOn("copilot");
		const step = commandStep(workflow.id, run, options);
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		await until(() => getActiveQuotaWait(workflow.id) !== null, `the ${branch} agent is deferred`);
		assertWaits(workflow.id, step.id, { kind: "branch", phase: branch, branch });
		assert.equal(listPipelineRunsForStep(step.id).length, 1, "the pipeline ran once");
		assert.equal(launches(workflow.agentName), 0);
	}
});

// ---------------------------------------------------------------------------------------
// The effective runner and account

test("a standalone copilot step in a Claude workflow is gated on copilot; the Claude step before it is not", async () => {
	setCopilot(95);
	const workflow = workflowOn("claude");
	const claudeStep = addStep(workflow.id, "Reply exactly QA-OK", {});
	const copilotStep = addStep(workflow.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "copilot" });
	await startWorkflow(workflow.id, cfg, log, [claudeStep.id, copilotStep.id]);
	assert.equal(launches(workflow.agentName), 1, "the Claude step runs");
	await onStepResult(claudeStep.id, { ok: true, result: "QA-OK", sessionId: "s4" }, cfg, log);
	assert.equal(getStep(claudeStep.id)?.status, "done");
	assertWaits(workflow.id, copilotStep.id, { kind: "exec", phase: "exec" });
	assert.equal(launches(standaloneHook(workflow.agentName, copilotStep.id)), 0);
	assert.deepEqual(reads.map((r) => r.runner), ["claude", "copilot"]);

	// At 90 the same standalone step runs.
	_quotaImpl.reset();
	setCopilot(90);
	const allowed = workflowOn("claude");
	const own = addStep(allowed.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "copilot" });
	await startWorkflow(allowed.id, cfg, log, [own.id]);
	assert.equal(launches(standaloneHook(allowed.agentName, own.id)), 1);
});

test("a standalone Claude step in a copilot workflow over its quota runs", async () => {
	setCopilot(99);
	const workflow = workflowOn("copilot");
	const own = addStep(workflow.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "claude" });
	await startWorkflow(workflow.id, cfg, log, [own.id]);
	assert.equal(launches(standaloneHook(workflow.agentName, own.id)), 1);
	assert.deepEqual(reads.map((r) => r.runner), ["claude"]);
	assert.equal(getActiveQuotaWait(workflow.id), null);
});

test("a Docker copilot launch, also a recovery's, is checked on the token's account; Claude in Docker is read as before", async () => {
	saveCopilotToken("github_pat_FAKEGATETOKEN");
	try {
		setCopilot(95);
		const workflow = workflowOn("copilot", { sandbox: "docker" });
		const step = addStep(workflow.id, "Reply exactly QA-OK", {});
		const hooksBefore = fs.readFileSync(path.join(tmpHome, "hooks.json"), "utf8");
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		assertWaits(workflow.id, step.id, { kind: "exec", phase: "exec" });
		assert.deepEqual(reads, [{ runner: "copilot", options: { refresh: false, dockerToken: true } }]);
		assert.equal(fs.readFileSync(path.join(tmpHome, "hooks.json"), "utf8"), hooksBefore, "the hook is not touched");

		const { launchRuntime, recoveryRuntime } = await import("./standalone.ts");
		assert.equal(recoveryRuntime(getWorkflow(workflow.id)!).dockerToken, true);
		const claude = workflowOn("claude", { sandbox: "docker" });
		assert.equal(launchRuntime(addStep(claude.id, "x", {}), claude).dockerToken, false);
		assert.equal(recoveryRuntime(workflowOn("copilot")).dockerToken, false);
	} finally {
		saveCopilotToken("");
	}
});

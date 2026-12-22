/**
 * Usage protection, a GitHub Copilot launch waiting for quota (milestone 5,
 * contract row K2; S1 and S2 unchanged).
 *
 * Copilot can answer a reset time that is not after the read itself. That is no
 * renewal time: the wait says `invalid_reset`, checks again in 15 minutes and
 * never resumes on that time. Every recheck reads the quota again; the deferred
 * operation is launched once, when a reading shows availability, with its
 * original options and without repeating completed work. Every change of the wait
 * queues one `workflow.quota_wait` event (the G5 shape) and one `workflow.plan`
 * with the same `quota_wait`.
 *
 * As in quota-copilot-gate.test.ts: the real core and parser over the fixture's
 * answer, a fake broker, and one fake clock. Date stands still at T0 and moves
 * only where a test moves it; no account, CLI or network.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, mock, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-copilot-wait-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.COPILOT_HOME = path.join(tmpHome, "copilot");
process.env.GH_CONFIG_DIR = path.join(tmpHome, "gh");
for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) delete process.env[name];

const T0 = Date.parse("2026-12-19T10:00:00.000Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const RESET = "2027-01-01T00:00:00.000Z";
const iso = (ms: number): string => new Date(ms).toISOString();
mock.timers.enable({ apis: ["Date"], now: T0 });
/** Moves the one clock (the core's, the gate's and the tick's). */
const at = (ms: number): void => mock.timers.setTime(ms);

// --- the fake awb broker -----------------------------------------------------------
interface BrokerRequest {
	path: string;
	sessionId: string | undefined;
	input: string;
}
const brokerRequests: BrokerRequest[] = [];
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { input?: string };
		brokerRequests.push({ path: req.url ?? "", sessionId: req.headers.sessionid as string | undefined, input: body.input ?? "" });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: (broker.address() as { port: number }).port, hooks: {} }));

const { getStep, getWorkflow, listRecoveries, open, saveReportSettings } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { listPipelineRunsForStep } = await import("./pipeline-runs.ts");
const { QuotaFailure, _quotaImpl, readQuota } = await import("./quota.ts");
const { copilotQuotaProvider } = await import("./quota-copilot.ts");
const { QUOTA_RECHECK_WITHOUT_RESET_MS } = await import("./quota-gate.ts");
const { _quotaLaunchImpl, getActiveQuotaWait, getQuotaWait, listQuotaWaits } = await import("./quota-wait.ts");
const {
	QUOTA_UNAVAILABLE_BACKOFF_MS,
	addStep,
	createWorkflow,
	onStepResult,
	pauseWorkflow,
	performQuotaRecheck,
	rearmQuotaWaits,
	resumeWorkflow,
	runQuotaWaitTick,
	runStep,
	startWorkflow,
} = await import("./workflow.ts");
type QuotaReason = import("./quota.ts").QuotaReason;

const cfg = loadConfig();
const log = () => {};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the fake provider: the fixture's answer, through the real parse ------------------
const FIXTURE = JSON.parse(fs.readFileSync(new URL("./fixtures/quota/copilot-get-quota.json", import.meta.url), "utf8")) as Record<string, any>;
let answer: Record<string, any>;
let failure: QuotaReason | null;
/** Asked for the quota with `refresh` (a recheck) / without (a launch). */
const reads: boolean[] = [];

/** Copilot at `usedPercent`. `reset`: an ISO time, or "now" = the very time of the read, as Copilot can answer. */
function setCopilot(usedPercent: number, reset: string = RESET, fields: Record<string, unknown> = {}): void {
	failure = null;
	answer = structuredClone(FIXTURE);
	Object.assign(answer.quotaSnapshots.premium_interactions, { remainingPercentage: 100 - usedPercent, resetDate: reset, ...fields });
}

beforeEach(() => {
	at(T0);
	_quotaImpl.reset();
	_quotaImpl.log = () => {};
	_quotaImpl.providers.copilot = {
		...copilotQuotaProvider,
		identify: () => ({ accountId: "QA-copilot-account" }),
		fetchRaw: async () => {
			// A real reading takes a moment: concurrent callers overlap.
			await new Promise((resolve) => setTimeout(resolve, 5));
			if (failure) throw new QuotaFailure(failure);
			const raw = structuredClone(answer);
			const premium = raw.quotaSnapshots.premium_interactions;
			if (premium?.resetDate === "now") premium.resetDate = new Date().toISOString();
			return raw;
		},
	};
	_quotaLaunchImpl.read = (runner, options) => {
		reads.push(options.refresh === true);
		return readQuota(runner, options);
	};
	setCopilot(10);
	reads.length = 0;
	// No wait an earlier test left behind is counted (or resumed) by this test's ticks.
	open().prepare("UPDATE quota_waits SET cleared_at = ?, outcome = 'cancelled' WHERE cleared_at IS NULL").run(iso(T0));
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	mock.timers.reset();
	server.close();
	broker.close();
	for (const dir of [...workdirs, tmpHome]) fs.rmSync(dir, { recursive: true, force: true });
});

// --- helpers -------------------------------------------------------------------------
let seq = 0;
function copilotWorkflow() {
	const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-copilot-wait-wd-"));
	workdirs.push(workdir);
	return createWorkflow(`copilot wait ${++seq}`, { workdir, runner: "copilot", model: "claude-haiku-4.5", permissionMode: "bypassPermissions" });
}

/** A copilot workflow whose one step's launch is deferred by the current reading. */
async function deferredExec(description = "Reply exactly QA-OK") {
	const workflow = copilotWorkflow();
	const step = addStep(workflow.id, description, {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	return { workflow, step, wait: getActiveQuotaWait(workflow.id)! };
}

async function postRecheck(workflowId: string): Promise<{ status: number; json: Record<string, any> }> {
	const res = await fetch(`http://127.0.0.1:${cfg.port}/api/workflows/${workflowId}/quota-wait/recheck`, {
		method: "POST",
		headers: { authorization: `Bearer ${cfg.adminToken}` },
	});
	return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function recheck(workflowId: string): Promise<{ resumed: boolean; quotaWait: Record<string, any> | null }> {
	const { status, json } = await postRecheck(workflowId);
	assert.equal(status, 200);
	return json as { resumed: boolean; quotaWait: Record<string, any> | null };
}

const launches = (hookName: string): BrokerRequest[] => brokerRequests.filter((r) => r.path === `/hook/${hookName}`);

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open().prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY rowid").all(workflowId, kind) as { payload: string }[];
	return rows.map((row) => JSON.parse(row.payload) as Record<string, any>);
}
const quotaEvents = (workflowId: string) => events(workflowId, "workflow.quota_wait");
const plans = (workflowId: string) => events(workflowId, "workflow.plan");

/** Polls with real time: Date stands still here. */
async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 1000 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(check(), `timed out waiting: ${what}`);
}

/** The G5 event data's fields, plus K3's harness and effective threshold (milestone 6). */
const G5_KEYS = [
	"blocking_windows", "checks", "effectiveThreshold", "effective_threshold", "harness", "last_check_at", "model", "next_check_at",
	"operation", "outcome", "paused_by_operator", "reason", "runner", "since", "state", "step_id", "threshold_percent",
];

// ---------------------------------------------------------------------------------------
// invalid_reset and its bounded recheck

test("a reset time equal to or before the read: reason invalid_reset, the next check 15 minutes later, nothing launched", async () => {
	for (const reset of ["now", iso(T0 - 1), iso(T0 - 30 * DAY)]) {
		_quotaImpl.reset();
		setCopilot(95, reset);
		const { workflow, step, wait } = await deferredExec();
		assert.equal(wait.reason, "invalid_reset", reset);
		assert.equal(wait.nextCheckAt, iso(T0 + 15 * MIN));
		assert.deepEqual(wait.blockingWindows, [{ kind: "premium_requests", scope: null, usedPercent: 95, resetsAt: null }]);
		assert.equal(launches(workflow.agentName).length, 0);
		assert.equal(getStep(step.id)?.status, "pending");

		const [event, ...more] = quotaEvents(workflow.id);
		assert.equal(more.length, 0, "one event");
		assert.deepEqual(Object.keys(event!).sort(), G5_KEYS, "the G5 shape plus K3's fields");
		assert.deepEqual(
			[event!.state, event!.outcome, event!.runner, event!.reason, event!.next_check_at, event!.threshold_percent, event!.checks],
			["waiting", null, "copilot", "invalid_reset", iso(T0 + 15 * MIN), 90, 1],
		);
		assert.deepEqual(event!.blocking_windows, [{ kind: "premium_requests", scope: null, used_percent: 95, resets_at: null }]);
	}
});

test("a reset time after the read, even by a millisecond, is a renewal time: the usual reason and check", async () => {
	setCopilot(95, iso(T0 + 1));
	const { wait } = await deferredExec();
	assert.equal(wait.reason, "copilot premium_requests 95% > 90%");
	assert.deepEqual([wait.blockingWindows[0]!.resetsAt, wait.nextCheckAt], [iso(T0 + 1), iso(T0 + 1 + MIN)]);
	// No reset time at all is not an invalid one either.
	_quotaImpl.reset();
	setCopilot(95, RESET, { resetDate: undefined });
	const without = (await deferredExec()).wait;
	assert.deepEqual([without.reason, without.nextCheckAt], ["copilot premium_requests 95% > 90%", iso(T0 + 15 * MIN)]);
});

test("no instant resume: while the reset time stays invalid every check re-reads, moves 15 minutes on and launches nothing", async () => {
	setCopilot(95, "now");
	const { workflow, wait } = await deferredExec();
	reads.length = 0;
	assert.equal(await runQuotaWaitTick(cfg, log), 0, "not due right after entering");
	at(T0 + 15 * MIN - 1);
	assert.equal(await runQuotaWaitTick(cfg, log), 0, "nor a moment before its next check");
	assert.deepEqual(reads, []);

	let now = T0;
	for (let check = 2; check <= 13; check++) {
		now += QUOTA_RECHECK_WITHOUT_RESET_MS;
		at(now);
		assert.equal(await runQuotaWaitTick(cfg, log), 1);
		const kept = getActiveQuotaWait(workflow.id)!;
		assert.deepEqual([kept.id, kept.reason, kept.checks], [wait.id, "invalid_reset", check]);
		assert.deepEqual([kept.lastCheckAt, kept.nextCheckAt], [iso(now), iso(now + 15 * MIN)], "always in the future, never further than 15 minutes");
	}
	assert.deepEqual(reads, Array(12).fill(true), "one fresh reading per check");
	const byHand = await recheck(workflow.id);
	assert.equal(byHand.resumed, false);
	assert.deepEqual([byHand.quotaWait!.reason, byHand.quotaWait!.nextCheckAt], ["invalid_reset", iso(now + 15 * MIN)]);
	assert.equal(launches(workflow.agentName).length, 0);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
});

test("every recheck judges the windows it reads: an invalid reset that becomes valid, another unit, and back", async () => {
	setCopilot(95, "now");
	const { workflow } = await deferredExec();
	const view = () => {
		const wait = getActiveQuotaWait(workflow.id)!;
		return [wait.reason, wait.blockingWindows.map((w) => [w.kind, w.usedPercent, w.resetsAt]), wait.nextCheckAt];
	};
	at(T0 + 15 * MIN);
	setCopilot(97, RESET);
	await runQuotaWaitTick(cfg, log);
	assert.deepEqual(view(), ["copilot premium_requests 97% > 90%", [["premium_requests", 97, RESET]], "2027-01-01T00:01:00.000Z"]);
	answer.tokenBasedBilling = true;
	await recheck(workflow.id);
	assert.deepEqual(view(), ["copilot ai_credits 97% > 90%", [["ai_credits", 97, RESET]], "2027-01-01T00:01:00.000Z"]);
	setCopilot(98, "now");
	await recheck(workflow.id);
	assert.deepEqual(view(), ["invalid_reset", [["premium_requests", 98, null]], iso(T0 + 30 * MIN)]);
	assert.equal(launches(workflow.agentName).length, 0);
});

test("a reading that confirms nothing never resumes an invalid_reset wait: unavailable, stale or an unknown entitlement", async () => {
	setCopilot(95, "now");
	const { workflow } = await deferredExec();
	const confirmsNothing: Array<[string, () => void]> = [
		["stale", () => void (failure = "timeout")], // the last good reading is still served
		["unavailable", () => void (failure = "token_expired")], // it is too old by now
		["entitlement unknown", () => setCopilot(0, RESET, { entitlementRequests: 0 })],
	];
	let now = T0;
	for (const [what, change] of confirmsNothing) {
		now += what === "unavailable" ? 40 * DAY : 5 * MIN;
		at(now);
		change();
		assert.equal((await recheck(workflow.id)).resumed, false, what);
		const kept = getActiveQuotaWait(workflow.id)!;
		assert.match(kept.reason, /^copilot quota unknown \(.+\); still waiting/, what);
		assert.equal(kept.nextCheckAt, iso(now + QUOTA_UNAVAILABLE_BACKOFF_MS), what);
	}
	assert.equal(launches(workflow.agentName).length, 0);
	at(now + QUOTA_UNAVAILABLE_BACKOFF_MS);
	setCopilot(3);
	await runQuotaWaitTick(cfg, log);
	assert.equal(launches(workflow.agentName).length, 1, "confirmed: launched");
	assert.equal(getActiveQuotaWait(workflow.id), null);
});

test("a valid renewal time is when to read again: it passing resumes nothing, the reading that shows quota does, once", async () => {
	setCopilot(95);
	const { workflow, wait } = await deferredExec();
	at(Date.parse(RESET) - 1);
	assert.equal(await runQuotaWaitTick(cfg, log), 0, "nothing to do before it");
	let now = Date.parse(wait.nextCheckAt);
	at(now);
	failure = "timeout";
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	assert.equal(getActiveQuotaWait(workflow.id)?.nextCheckAt, iso(now + QUOTA_UNAVAILABLE_BACKOFF_MS), "past the renewal, but nothing confirms it");
	assert.equal(launches(workflow.agentName).length, 0);
	at((now += QUOTA_UNAVAILABLE_BACKOFF_MS));
	setCopilot(0, "2027-02-01T00:00:00.000Z");
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(launches(workflow.agentName).length, 1);
});

test("a 'now' from a clock slightly ahead of the hub's never opens the gate or resumes a wait", async () => {
	setCopilot(95, iso(T0 + 2_000));
	const { workflow, wait } = await deferredExec();
	assert.equal(wait.nextCheckAt, iso(T0 + 2_000 + MIN));
	// Seconds later that time has passed, and the cached reading still says 95%.
	at(T0 + 30_000);
	const second = await deferredExec();
	assert.equal(second.wait.nextCheckAt, iso(T0 + 30_000 + MIN), "the next check is in the future all the same");
	at(T0 + 2_000 + MIN);
	failure = "timeout";
	await runQuotaWaitTick(cfg, log);
	assert.equal(launches(workflow.agentName).length + launches(second.workflow.agentName).length, 0);
});

// ---------------------------------------------------------------------------------------
// The resume: once, with the original options, completed work not repeated

test("availability resumes the engine step once, and the workflow completes", async () => {
	setCopilot(95, "now");
	const { workflow, step, wait } = await deferredExec("Reply exactly QA-COPILOT-ONCE");
	at(T0 + 15 * MIN);
	setCopilot(90);
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	const sent = launches(workflow.agentName);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.input, /QA-COPILOT-ONCE/);
	assert.equal(getStep(step.id)?.status, "queued");
	assert.equal(getStep(step.id)?.retryCount, 0);
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "s1" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
	assert.equal(launches(workflow.agentName).length, 1);
	assert.equal(listQuotaWaits(workflow.id).length, 1);
});

/** Copilot runs over (with an unusable reset time) from here on; cached readings are forgotten. */
function goOver(): void {
	_quotaImpl.reset();
	setCopilot(95, "now");
}

/** The next check finds quota again. */
async function resumeAtNextCheck(workflowId: string, kind: string): Promise<void> {
	const wait = getActiveQuotaWait(workflowId)!;
	assert.deepEqual([wait.operation.kind, wait.reason], [kind, "invalid_reset"]);
	at(Date.parse(wait.nextCheckAt));
	setCopilot(20);
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
}

test("a judge resumes on the work's session, and a retry with the judge's reason: the work is not run again", async () => {
	const workflow = copilotWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2 });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	goOver();
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "sess-work" }, cfg, log);
	await resumeAtNextCheck(workflow.id, "judge");
	let sent = launches(workflow.agentName);
	assert.equal(sent.length, 2, "the work and its judge, no second work");
	assert.equal(sent[1]!.sessionId, "sess-work");
	assert.match(sent[1]!.input, /"ok": true\|false/, "the verdict prompt");
	assert.equal(getStep(step.id)?.result, "QA-NO", "the work's result is kept");

	goOver();
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "it says QA-NO" }), sessionId: "sess-work" }, cfg, log);
	assert.equal(getStep(step.id)?.retryCount, 0, "no retry consumed while it waits");
	await resumeAtNextCheck(workflow.id, "retry");
	sent = launches(workflow.agentName);
	assert.equal(sent.length, 3);
	assert.match(sent[2]!.input, /it says QA-NO/);
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once, at its launch");
	assert.deepEqual(events(workflow.id, "step.started").map((e) => e.phase), ["exec", "judge", "exec"]);
});

test("a branch agent resumes with its task; its pipeline is not run again", async () => {
	setCopilot(95, "now");
	const workflow = copilotWorkflow();
	const pipeline = insertPipeline({ source: `name: copilot-wait-pipe-${++seq}\nsteps:\n  - run: echo QA-echo\n`, approve: true });
	const step = addStep(workflow.id, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {}, onSuccessTask: "Reply exactly QA-BRANCH" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => getActiveQuotaWait(workflow.id) !== null, "the branch agent is deferred");
	await resumeAtNextCheck(workflow.id, "branch");
	const sent = launches(workflow.agentName);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.input, /QA-BRANCH/);
	assert.equal(getStep(step.id)?.phase, "on_success");
	assert.equal(listPipelineRunsForStep(step.id).length, 1);
});

test("a ▶ run resumes as a ▶ run, and a Failure recovery starts its one recovery", async () => {
	setCopilot(95, "now");
	const manual = copilotWorkflow();
	const own = addStep(manual.id, "Reply exactly QA-OK", {});
	await runStep(manual.id, own.id, cfg, log);
	await resumeAtNextCheck(manual.id, "exec");
	assert.equal(getStep(own.id)?.manualRun, true);
	assert.equal(getWorkflow(manual.id)?.status, "draft", "a ▶ run never sets the workflow running");
	assert.equal(launches(manual.agentName).length, 1);

	_quotaImpl.reset();
	setCopilot(10);
	const workflow = copilotWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "QA-NO", sessionId: "sess-rec" }, cfg, log);
	goOver();
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "QA-NO" }), sessionId: "sess-rec" }, cfg, log);
	assert.equal(listRecoveries(workflow.id).length, 0);
	await resumeAtNextCheck(workflow.id, "recovery");
	assert.equal(listRecoveries(workflow.id).length, 1);
	assert.equal(launches(`${workflow.agentName}-recovery`).length, 1);
	assert.equal(launches(workflow.agentName).length, 2, "the work and its judge are not run again");
});

test("a manual recheck racing the tick launches once: through the route, and uncoalesced on the claim itself", async () => {
	for (const uncoalesced of [false, true]) {
		at(T0);
		_quotaImpl.reset();
		setCopilot(95, "now");
		const { workflow, wait } = await deferredExec();
		at(Date.parse(wait.nextCheckAt));
		setCopilot(20);
		const byHand = async (): Promise<void> => {
			if (uncoalesced) return void (await performQuotaRecheck(wait.id, cfg, log, "api"));
			// One that arrives once the wait has cleared is told so.
			const { status, json } = await postRecheck(workflow.id);
			assert.ok(status === 200 || (status === 409 && json.error === "no_quota_wait"), `${status} ${JSON.stringify(json)}`);
		};
		const [ticked, tickedAgain] = await Promise.all([
			runQuotaWaitTick(cfg, log),
			runQuotaWaitTick(cfg, log),
			...Array.from({ length: 6 }, byHand),
		]);
		assert.deepEqual([ticked, tickedAgain], [1, 1], "both ticks found it due");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(launches(workflow.agentName).length, 1, "one launch");
		assert.equal(events(workflow.id, "step.started").length, 1);
		assert.deepEqual(quotaEvents(workflow.id).map((e) => [e.state, e.outcome]), [["waiting", null], ["cleared", "resumed"]]);
	}
});

test("a hub restart keeps an invalid_reset wait: re-armed without a launch, then resumed once", async () => {
	setCopilot(95, "now");
	const { workflow, wait } = await deferredExec();
	_quotaImpl.reset();
	assert.deepEqual(rearmQuotaWaits(log).map((w) => [w.id, w.reason, w.nextCheckAt]), [[wait.id, "invalid_reset", wait.nextCheckAt]]);
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 0, "its time has not come");
	assert.equal(quotaEvents(workflow.id).length, 2, "one event for the re-arm");
	at(T0 + 3 * DAY);
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 1);
	assert.equal(getActiveQuotaWait(workflow.id)?.reason, "invalid_reset", "long overdue and still over: it waits on");
	at(T0 + 3 * DAY + 15 * MIN);
	setCopilot(1);
	await runQuotaWaitTick(cfg, log);
	assert.equal(launches(workflow.agentName).length, 1);
});

// ---------------------------------------------------------------------------------------
// S1 and S2

test("one workflow.quota_wait event and one workflow.plan with the same quota_wait per change; none without a change", async () => {
	setCopilot(95, "now");
	const workflow = copilotWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	// The baselines are taken before the start, so the deferral's own events and plans are counted: a duplicate would show.
	let seenEvents = quotaEvents(workflow.id).length;
	let seenPlans = plans(workflow.id).length;
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	/** Exactly `count` new events, each with its plan; the last ones say the same thing. */
	const expectChange = (what: string, count = 1, plansCount = count): Record<string, any> => {
		const queued = quotaEvents(workflow.id);
		const planned = plans(workflow.id);
		assert.deepEqual([queued.length - seenEvents, planned.length - seenPlans], [count, plansCount], what);
		[seenEvents, seenPlans] = [queued.length, planned.length];
		const event = queued.at(-1)!;
		assert.deepEqual(Object.keys(event).sort(), G5_KEYS, what);
		assert.deepEqual(planned.at(-1)!.quota_wait, event, `${what}: the plan carries the same wait`);
		return event;
	};
	// The start moves the workflow to running, then to quota_wait: two new plans, and only the second carries the wait.
	const startPlans = plans(workflow.id).slice(seenPlans).map((p) => [p.status, p.quota_wait === null]);
	assert.deepEqual(startPlans, [["running", true], ["quota_wait", false]], "the start's plans");
	assert.deepEqual([expectChange("start", 1, 2).reason, plans(workflow.id).at(-1)!.status], ["invalid_reset", "quota_wait"]);

	at(T0 + 5 * MIN);
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	expectChangeNone();
	await recheck(workflow.id);
	assert.equal(expectChange("a recheck by hand").checks, 2);
	at(T0 + 20 * MIN);
	setCopilot(96);
	await runQuotaWaitTick(cfg, log);
	assert.equal(expectChange("a tick, now with a valid reset").blocking_windows[0].resets_at, RESET);
	failure = "timeout";
	await recheck(workflow.id);
	assert.match(expectChange("a reading that confirms nothing").reason, /^copilot quota unknown/);
	pauseWorkflow(workflow.id);
	assert.equal(expectChange("pause").paused_by_operator, true);
	setCopilot(97, "now");
	await resumeWorkflow(workflow.id, cfg, log, [step.id]);
	assert.deepEqual(
		((e) => [e.paused_by_operator, e.reason, e.blocking_windows[0].used_percent])(expectChange("Resume and its own recheck", 2)),
		[false, "invalid_reset", 97],
	);

	setCopilot(5);
	await recheck(workflow.id);
	const last = quotaEvents(workflow.id);
	assert.equal(last.length, seenEvents + 1, "the clear: one event");
	assert.deepEqual([last.at(-1)!.state, last.at(-1)!.outcome], ["cleared", "resumed"]);
	const after = plans(workflow.id).slice(seenPlans);
	assert.ok(after.length >= 1 && after.every((plan) => plan.quota_wait === null), "and the plan reads null from then on");
	assert.equal(launches(workflow.agentName).length, 1);
	const everything = JSON.stringify([last, plans(workflow.id)]);
	assert.ok(!everything.includes("QA-copilot-account"), "no raw account id leaves the hub");

	function expectChangeNone(): void {
		assert.deepEqual([quotaEvents(workflow.id).length, plans(workflow.id).length], [seenEvents, seenPlans], "a tick with nothing due says nothing");
	}
});

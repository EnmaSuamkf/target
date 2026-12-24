/**
 * The fixes of the code review of the Target pause (pull request, branch feat/target-controls-m2):
 * the pre-start checks that ask for the pause again after their quota reading, a dispatch whose run
 * the pre-start check held before the hook answered, the detail's running list (held recoveries,
 * scheduled clones, launches that passed the guard), the retry wait settled meanwhile, the held-step
 * abort of a ▶ run, the abort of a held recovery without a row, the forced status and the holds, the
 * boot repairs over a quota wait and over an override, the final timeout, and the guard before the
 * freshness check of a launch. Same conventions as target-inflight.test.ts: a throwaway TARGET_HOME,
 * a fake broker that records each dispatch and never calls back (a dispatched run stays queued).
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-review-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

// --- the fake broker: every dispatch by its job id; an optional hook runs before its answer ---

const dispatches: { path: string; jobId: string }[] = [];
/** Runs once, for the next dispatch, before the broker answers it (the hub's dispatch waits for the answer). */
let beforeAnswer: ((jobId: string) => Promise<void>) | null = null;
const broker = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", async () => {
		if ((req.url ?? "").endsWith("/abort")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ result: "killed", signal: "SIGTERM" }));
			return;
		}
		let jobId: string | null = null;
		try {
			const parsed = JSON.parse(body) as { jobId?: unknown };
			if (typeof parsed.jobId === "string") {
				jobId = parsed.jobId;
				dispatches.push({ path: req.url ?? "", jobId });
			}
		} catch {
			// Not a dispatch body.
		}
		if (jobId !== null && beforeAnswer) {
			const hook = beforeAnswer;
			beforeAnswer = null;
			await hook(jobId);
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerAddress = broker.address();
if (!brokerAddress || typeof brokerAddress === "string") throw new Error("fake broker did not bind a port");
const hookBase = `http://127.0.0.1:${brokerAddress.port}/hook`;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerAddress.port, hooks: {} }));

const {
	abortRecovery,
	abortStep,
	addStep,
	createWorkflow,
	expireStale,
	forceStepStatus,
	forceWorkflowStatus,
	onStepResult,
	preflightRecoveryRun,
	preflightStepRun,
	reconcileOrphanRetryWaits,
	runStep,
	startWorkflow,
} = await import("./workflow.ts");
const { getRecovery, getStep, getWorkflow, insertStep, insertWorkflow, listRecoveries, listSteps, open, overrideStepStatus, promoteQueuedToRunning, setWorkflowStatus } = await import("./db.ts");
const { getStepRunRecord } = await import("./quota-preflight.ts");
const { dispatchStep } = await import("./runner.ts");
const { _quotaLaunchImpl, getActiveQuotaWait } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-settings.ts");
const { addMilestone, createTarget, getTarget, listHeldOperations, setTargetPlanner, setWorkflowMilestone } = await import("./targets-store.ts");
const { pauseOf, pauseTarget } = await import("./target-pause.ts");
const { beginLaunchPastGuard, holdLaunchIfPaused, holdsOperation } = await import("./target-guard.ts");
const { loadConfig } = await import("./config.ts");

const cfg = loadConfig();
const silent = () => {};

test.after(() => {
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
	beforeAnswer = null;
	broker.close();
});

// --- helpers -----------------------------------------------------------------

let seq = 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for the engine");
		await sleep(20);
	}
}

interface Spec {
	description: string;
	options?: Record<string, unknown>;
}

/** A workflow on the fake broker, with its steps inserted directly. */
function insertedWorkflow(name: string, specs: Spec[], milestoneId?: string): string {
	const id = `wf-rev-${++seq}`;
	insertWorkflow({ id, name, agentName: `agent-${id}`, hookUrl: `${hookBase}/${id}`, secret: "s3cret", mdPath: path.join(tmpHome, `${id}.md`) });
	for (const spec of specs) insertStep(id, spec.description, (spec.options ?? {}) as never);
	if (milestoneId) setWorkflowMilestone(id, milestoneId);
	return id;
}

/** A workflow made by createWorkflow: its hook names a claude harness, and its failed steps can start a recovery. */
function createdWorkflow(name: string, specs: Spec[], milestoneId?: string): string {
	const workdir = path.join(tmpHome, `workdir-${++seq}`);
	fs.mkdirSync(workdir, { recursive: true });
	const workflow = createWorkflow(name, { workdir, runner: "claude", model: "haiku", permissionMode: "bypassPermissions" });
	for (const spec of specs) addStep(workflow.id, spec.description, (spec.options ?? {}) as never);
	if (milestoneId) setWorkflowMilestone(workflow.id, milestoneId);
	return workflow.id;
}

/** A Target (active, with a planner) and its first milestone. */
function targetFixture(name: string) {
	const target = createTarget({ name, status: "active" });
	const planner = insertedWorkflow(`${name} planner`, [{ description: "plan the next milestone" }]);
	setTargetPlanner(target.id, planner);
	const first = addMilestone(target.id, { title: "First" });
	return { target, planner, first };
}

/** The runs the fake broker received for a workflow's steps and recoveries. */
function runsOf(workflowId: string): number {
	const jobs = new Set([...listSteps(workflowId).map((s) => s.id), ...listRecoveries(workflowId).map((r) => r.id)]);
	return dispatches.filter((d) => jobs.has(d.jobId)).length;
}

/** The held operations of one workflow of a Target, as (step, kind) pairs, in the order held. */
function heldOf(targetId: string, workflowId: string): [string | null, string][] {
	return listHeldOperations(targetId)
		.filter((h) => h.workflowId === workflowId)
		.map((h) => [h.stepId, h.kind]);
}

const REJECT = (reason: string) => JSON.stringify({ ok: false, reason });
const RECOVERABLE: Spec = { description: "write the word hello", options: { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } };

/** The usage reading the quota gate takes (five-hour window at `usedPercent`). */
function quotaReading(runner: string, usedPercent: number) {
	const resetsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
	return {
		runner,
		accountKey: "review-account",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [{ kind: "five_hour", scope: null, usedPercent, resetsAt, windowMinutes: 300 }],
	} as never;
}

/** A sweep that times out any run or queued run at once (the idle limit stays out of reach). */
const HARD_CFG = { ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1e12, queuedTimeoutMs: 1e12 };
const QUEUED_CFG = { ...cfg, queuedTimeoutMs: 1, stepIdleTimeoutMs: 1e12, stepHardTimeoutMs: 1e12 };

// --- the pre-start checks and the dispatch -----------------------------------------

test("a run its pre-start check holds before the hook's answer is handled stays held: it is not marked queued", async () => {
	const { target, first } = targetFixture("held before answer");
	const wf = insertedWorkflow("held before answer run", [{ description: "write it" }], first.id);
	const [step] = listSteps(wf);
	let answer: unknown = null;
	beforeAnswer = async (jobId) => {
		pauseTarget(target.id);
		answer = await preflightStepRun(jobId, getStep(jobId)?.callbackToken ?? "", silent);
	};
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.deepEqual(answer, { proceed: false, reason: "target_paused" }, "the pre-start check held the run before the answer");
	assert.equal(getStep(step.id)?.status, "pending", "the dispatch did not mark the held step queued");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "exec"]], "the run is held once");
	assert.equal(getStepRunRecord(step.id)?.targetHeld, true);
});

test("a queued run whose pre-start check is still reading the quota is answered target_paused when the pause came during the reading", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 10);
	const { target, first } = targetFixture("pause during the reading");
	const wf = createdWorkflow("reading run", [{ description: "write it" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(getStep(step.id)?.status, "queued", "precondition: the run is queued at the broker");
	let release: (() => void) | undefined;
	_quotaLaunchImpl.read = (runner) =>
		new Promise((resolve) => {
			release = () => resolve(quotaReading(runner as string, 10));
		});
	const answer = preflightStepRun(step.id, getStep(step.id)?.callbackToken ?? "", silent);
	await until(() => release !== undefined);
	pauseTarget(target.id);
	release?.();
	assert.deepEqual(await answer, { proceed: false, reason: "target_paused" }, "the pause that came during the reading holds the run");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "exec"]]);
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
});

test("a launch whose step was settled while its quota was read is cancelled, not held by a pause that came meanwhile", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	const { target, first } = targetFixture("settled during the reading");
	const wf = createdWorkflow("settled reading", [{ description: "write it" }], first.id);
	const [step] = listSteps(wf);
	let release: (() => void) | undefined;
	_quotaLaunchImpl.read = (runner) =>
		new Promise((resolve) => {
			release = () => resolve(quotaReading(runner as string, 10));
		});
	const launch = dispatchStep(getStep(step.id) as never, getWorkflow(wf) as never, cfg, silent, {});
	await until(() => release !== undefined);
	assert.equal(overrideStepStatus(step.id, "done"), true, "the step is settled while its quota is read");
	pauseTarget(target.id);
	release?.();
	assert.equal(await launch, "cancelled", "the launch is cancelled, not held");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing is held for the settled step");
	assert.equal(getStep(step.id)?.status, "done");
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
});

test("a recovery whose workflow left recovering while its quota was read is not held by a pause that came meanwhile", async () => {
	const { target, first } = targetFixture("recovery settled during the reading");
	const wf = createdWorkflow("recovery settled reading", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-rsr" }, cfg, silent);
	// The recovery is decided by the judge's rejection; from here every quota reading waits to be released.
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	let release: (() => void) | undefined;
	_quotaLaunchImpl.read = (runner) =>
		new Promise((resolve) => {
			release = () => resolve(quotaReading(runner as string, 10));
		});
	const verdict = onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-rsr" }, cfg, silent);
	await until(() => release !== undefined);
	// A forced status is refused while a recovery is pending, so the status is set below the operator's path.
	setWorkflowStatus(wf, "failed");
	pauseTarget(target.id);
	release?.();
	await verdict;
	assert.equal(listRecoveries(wf).length, 0, "no recovery row is made for a workflow that left recovering");
	assert.deepEqual(heldOf(target.id, wf), [], "the recovery is not held either: nothing is left to launch");
	assert.equal(getWorkflow(wf)?.status, "failed", "the workflow keeps the status the operator set");
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
});

// --- the detail's running list ---------------------------------------------------------

test("a recovery queued at the broker and held by the pause is not listed as running: the Target shows paused", async () => {
	const { target, first } = targetFixture("held recovery state");
	const wf = createdWorkflow("held recovery state run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-hrs" }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-hrs" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	assert.ok(rec, "the recovery run is queued at the broker");
	pauseTarget(target.id);
	assert.deepEqual(await preflightRecoveryRun(rec.id, rec.callbackToken, silent), { proceed: false, reason: "target_paused" });
	const pause = pauseOf(getTarget(target.id) as never);
	assert.equal(pause?.state, "paused", "no run is in flight: the state is paused");
	assert.ok(!(pause?.running ?? []).some((r) => r.kind === "recovery"), "the held recovery is not running");
	assert.ok((pause?.held ?? []).some((h) => h.kind === "recovery"), "it is held");
});

test("a run of a schedule's clone of a linked workflow is listed as running in the Target's pause", async () => {
	const { target, first } = targetFixture("series running");
	const linked = insertedWorkflow("series linked", [{ description: "one" }], first.id);
	const clone = insertedWorkflow("series clone", [{ description: "two" }]);
	open().prepare("UPDATE workflows SET series_id = ? WHERE id IN (?, ?)").run(`series-rev-${++seq}`, linked, clone);
	const [cloneStep] = listSteps(clone);
	await startWorkflow(clone, cfg, silent, [cloneStep.id]);
	pauseTarget(target.id);
	const pause = pauseOf(getTarget(target.id) as never);
	assert.equal(pause?.state, "pausing", "the clone's run is still going");
	assert.ok((pause?.running ?? []).some((r) => r.workflowId === clone && r.stepId === cloneStep.id), "the clone's run is listed");
});

test("a launch that passed the guard and is still preparing is listed as running until it returns", async () => {
	const { target, first } = targetFixture("preparing launch");
	const wf = insertedWorkflow("preparing run", [{ description: "write it" }], first.id);
	const [step] = listSteps(wf);
	pauseTarget(target.id);
	const end = beginLaunchPastGuard(step.id);
	const during = pauseOf(getTarget(target.id) as never);
	assert.equal(during?.state, "pausing", "it is under way");
	assert.ok((during?.running ?? []).some((r) => r.stepId === step.id && r.kind === "step"), "the launch is listed");
	end();
	assert.equal(pauseOf(getTarget(target.id) as never)?.state, "paused", "once it has returned, nothing is in flight");
});

// --- retries, recoveries and aborts ------------------------------------------------------

test("a timed-out retry that waits its interval is not held for a step settled meanwhile", async () => {
	const { target, first } = targetFixture("settled retry");
	const wf = insertedWorkflow("settled retry run", [{ description: "write it", options: { maxRetries: 1, retryIntervalSeconds: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	promoteQueuedToRunning(step.id);
	pauseTarget(target.id);
	await sleep(5);
	expireStale(HARD_CFG, silent);
	// The step is settled while the broker's abort is awaited, before the retry wait starts.
	assert.equal(overrideStepStatus(step.id, "done"), true);
	await sleep(1500);
	assert.deepEqual(heldOf(target.id, wf), [], "no retry is held for the step that was settled");
	assert.equal(getStep(step.id)?.status, "done");
});

test("the operator stops a recovery the pause held before it had a row: its hold is dropped and the run fails", async () => {
	const { target, first } = targetFixture("stop held recovery");
	const wf = createdWorkflow("stop held recovery run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-shr" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-shr" }, cfg, silent);
	assert.equal(listRecoveries(wf).length, 0, "the held recovery has no row");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "recovery"]], "its recovery is held");
	const after = await abortRecovery(wf, silent);
	assert.equal(after.status, "failed", "the run fails");
	assert.deepEqual(heldOf(target.id, wf), [], "the hold is dropped");
});

test("aborting the held judge of a ▶ run settles its workflow from its steps, as the quota-held abort does", async () => {
	const { target, first } = targetFixture("abort held manual judge");
	const wf = insertedWorkflow("abort held manual judge run", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 0 } }, { description: "the rest" }], first.id);
	const [judged] = listSteps(wf);
	await runStep(wf, judged.id, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(judged.id, { ok: true, result: "written", sessionId: "s-amj" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[judged.id, "judge"]], "the ▶ run's judge is held");
	const heldRow = listHeldOperations(target.id).find((h) => h.workflowId === wf);
	assert.equal((heldRow?.replay as { manual?: boolean } | undefined)?.manual, true, "the held judge is a ▶ run's");
	await abortStep(wf, judged.id, silent);
	// The quota-held ▶ abort reconciles the workflow from its steps: the aborted step is failed, so the workflow is.
	assert.equal(getWorkflow(wf)?.status, "failed", "the workflow is settled from its steps, not left in a stale status");
	assert.equal(getStep(judged.id)?.status, "failed", "the aborted step is failed");
	assert.deepEqual(heldOf(target.id, wf), [], "the hold is dropped");
});

// --- forced statuses, boots and the final timeout ----------------------------------------

test("forcing a workflow to completed drops the operations held for it", async () => {
	const { target, first } = targetFixture("forced completed");
	const wf = insertedWorkflow("forced completed run", [{ description: "one" }], first.id);
	const [step] = listSteps(wf);
	pauseTarget(target.id);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "precondition: the turn is held");
	forceWorkflowStatus(wf, "completed", silent);
	assert.deepEqual(heldOf(target.id, wf), [], "nothing held is left for a workflow the operator closed");
});

test("a boot does not hold a step that a quota wait holds: the wait keeps the launch", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 99);
	const { target, first } = targetFixture("boot with a quota wait");
	const wf = createdWorkflow("boot quota run", [{ description: "the work" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.ok(getActiveQuotaWait(wf), "precondition: the launch waits for quota");
	pauseTarget(target.id);
	reconcileOrphanRetryWaits(silent);
	assert.deepEqual(heldOf(target.id, wf), [], "no hold is added on top of the wait");
	assert.ok(getActiveQuotaWait(wf), "the wait is still there");
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
});

test("a boot does not take an overridden step for a run the broker has: a step set back to pending ends its record", async () => {
	const { target, first } = targetFixture("override record");
	const wf = insertedWorkflow("override record run", [{ description: "one" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.ok(getStepRunRecord(step.id), "precondition: the dispatch wrote its run record");
	overrideStepStatus(step.id, "pending");
	assert.equal(getStepRunRecord(step.id), null, "the record of the attempt before is ended");
	pauseTarget(target.id);
	reconcileOrphanRetryWaits(silent);
	assert.equal(getStep(step.id)?.status, "pending", "not marked queued");
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "its turn is held");
});

test("a step that times out for good fails its workflow, even while the workflow holds an operation", async () => {
	const { target, first } = targetFixture("final timeout with a hold");
	const wf = insertedWorkflow("final timeout run", [{ description: "slow", options: { maxRetries: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	holdLaunchIfPaused(wf, { stepId: null, kind: "exec", replay: {} }, silent);
	assert.equal(holdsOperation(wf), true, "precondition: the workflow holds an operation");
	await sleep(5);
	expireStale(QUEUED_CFG, silent);
	assert.equal(getStep(step.id)?.status, "failed", "the step times out for good");
	assert.equal(getWorkflow(wf)?.status, "failed", "and the workflow fails");
});

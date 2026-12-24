/**
 * The boot of a hub whose Target is paused (target-pause.ts). Each test stores
 * a state the way the hub leaves it at a stop, forgets the process's memory (`forgetInMemoryWorkForTests`),
 * runs the boot checks of hub/daemon.ts in their order on what is stored, and then the ticks and
 * sweeps that follow. Counted by what the fake broker received and by the pipeline runs written.
 *
 * Covers: the pause, its time and its held operations after a boot (and a second boot); no wake,
 * retry, quota wait, scheduled run or next step launched at boot or by the ticks after it; a retry
 * held before the stop is still held and its workflow is not paused; a retry the stop left owed or
 * waiting is held with its reason; the engine's turn held once; a result arriving after the boot is
 * stored and what follows is held; a queued run answered `target_paused` after the boot and held
 * once; a pipeline cut by the stop fails its step and its workflow and is not run again; a Start the
 * pause held counts as launched; and the unpaused workflows of the same boot are as they were.
 *
 * Throwaway TARGET_HOME. The fake broker below records each dispatch and never calls back.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-boot-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

// --- the fake broker: every dispatch (a step, a judge, a branch agent, a recovery) by its job id ---

const dispatches: { path: string; jobId: string }[] = [];
let aborts = 0;
const broker = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		if ((req.url ?? "").endsWith("/abort")) {
			aborts++;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ result: "killed", signal: "SIGTERM" }));
			return;
		}
		try {
			const parsed = JSON.parse(body) as { jobId?: unknown };
			if (typeof parsed.jobId === "string") dispatches.push({ path: req.url ?? "", jobId: parsed.jobId });
		} catch {
			// Not a dispatch body.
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
	addStep,
	createWorkflow,
	expireStale,
	failCommandStepsLeftByRestart,
	forgetInMemoryWorkForTests,
	onStepResult,
	preflightStepRun,
	reclaimDeferredRun,
	reconcileOrphanRetryWaits,
	rearmQuotaWaits,
	runQuotaWaitTick,
	setSchedule,
	setWorkflowStepSelection,
	startWorkflow,
} = await import("./workflow.ts");
const { beginRetry, completeStep, getStep, getWorkflow, insertStep, insertWorkflow, listSteps, markStepJudging, open, promoteQueuedToRunning, saveReportSettings, setWorkflowStatus } = await import("./db.ts");
const { getStepRunRecord, markStepRunStarted } = await import("./quota-preflight.ts");
const { _quotaLaunchImpl, getActiveQuotaWait } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-settings.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const {
	addMilestone,
	beginStartAttempt,
	createTarget,
	getTarget,
	insertTargetWake,
	listHeldOperations,
	listTargetWakes,
	setTargetPlanner,
	setWorkflowMilestone,
	startAttemptOf,
} = await import("./targets-store.ts");
const { pauseOf, pauseTarget } = await import("./target-pause.ts");
const { resolveStartAttemptsAtBoot } = await import("./target-start.ts");
const { deliverAllPendingWakes, installTargetWakes, uninstallTargetWakes } = await import("./target-wake.ts");
const { holdLaunchIfPaused } = await import("./target-guard.ts");
const { runSchedulerTick } = await import("./scheduler.ts");
const { loadConfig } = await import("./config.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

test.after(() => {
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
	uninstallTargetWakes();
	broker.close();
});

// --- helpers -----------------------------------------------------------------

let seq = 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A sweep that times out any run older than a few milliseconds; the idle and queued limits stay out of reach. */
const STALE_CFG = { ...cfg, stepHardTimeoutMs: 1, stepIdleTimeoutMs: 1e12, queuedTimeoutMs: 1e12 };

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
	const id = `wf-boot-${++seq}`;
	insertWorkflow({ id, name, agentName: `agent-${id}`, hookUrl: `${hookBase}/${id}`, secret: "s3cret", mdPath: path.join(tmpHome, `${id}.md`) });
	for (const spec of specs) insertStep(id, spec.description, (spec.options ?? {}) as never);
	if (milestoneId) setWorkflowMilestone(id, milestoneId);
	return id;
}

/** A workflow with a workdir, for command steps: their pipelines run there. */
function commandWorkflow(name: string, specs: Spec[], milestoneId?: string): string {
	const workdir = path.join(tmpHome, `workdir-${++seq}`);
	fs.mkdirSync(workdir, { recursive: true });
	const workflow = createWorkflow(name, { workdir });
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

/** The runs the fake broker received for a workflow's steps. */
function runsOf(workflowId: string): number {
	const jobs = new Set(listSteps(workflowId).map((s) => s.id));
	return dispatches.filter((d) => jobs.has(d.jobId)).length;
}

const pipelineRunsOf = (workflowId: string): number =>
	(open().prepare("SELECT COUNT(*) AS n FROM pipeline_runs WHERE workflow_id = ?").get(workflowId) as { n: number }).n;

/** The held operations of one workflow of a Target, as (step, kind) pairs, in the order held. */
function heldOf(targetId: string, workflowId: string): [string | null, string][] {
	return listHeldOperations(targetId)
		.filter((h) => h.workflowId === workflowId)
		.map((h) => [h.stepId, h.kind]);
}

/** Every held operation of a Target, in the order held: the order the detail reports them in. */
function heldAll(targetId: string): string[] {
	return listHeldOperations(targetId).map((h) => `${h.workflowId}|${h.stepId ?? "turn"}|${h.kind}`);
}

function heldRowOf(targetId: string, workflowId: string) {
	const rows = listHeldOperations(targetId).filter((h) => h.workflowId === workflowId);
	assert.equal(rows.length, 1, "exactly one operation is held");
	return rows[0];
}

/** The pause as the detail reports it, read from the stored Target. */
function pauseDetail(targetId: string) {
	const target = getTarget(targetId);
	if (!target) throw new Error("no such Target");
	return pauseOf(target);
}

const REJECT = (reason: string) => JSON.stringify({ ok: false, reason });

const SLOW_PIPELINE = `name: slow\nsteps:\n  - run: sleep 30\n`;
const slowPipeline = insertPipeline({ source: SLOW_PIPELINE, approve: true });
const PASS_PIPELINE = `name: pass\nsteps:\n  - run: echo ok\n`;
const passPipeline = insertPipeline({ source: PASS_PIPELINE, approve: true });

/**
 * A stop and the boot after it, on the stored state: the process's memory is forgotten, then the
 * checks of hub/daemon.ts run in their order (the command-step check, the retry waits, the quota
 * waits and their first tick, the wakes once the server listens). Nothing else is run.
 */
async function stopAndBoot(): Promise<void> {
	forgetInMemoryWorkForTests();
	failCommandStepsLeftByRestart(silent);
	reconcileOrphanRetryWaits(silent);
	rearmQuotaWaits(silent);
	await runQuotaWaitTick(cfg, silent, "boot");
	await deliverAllPendingWakes();
}

// --- a pause stored with its holds, and a boot that keeps them ----------------------

test("after a stop the pause and its held operations are the same, in the same order; a second boot changes nothing", async () => {
	const { target, first } = targetFixture("same after stop");
	const judged = insertedWorkflow("judged", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [j] = listSteps(judged);
	await startWorkflow(judged, cfg, silent, [j.id]);
	const chained = insertedWorkflow("chained", [{ description: "one" }, { description: "two" }], first.id);
	const [c1, c2] = listSteps(chained);
	await startWorkflow(chained, cfg, silent, [c1.id, c2.id]);

	pauseTarget(target.id);
	await onStepResult(j.id, { ok: true, result: "written", sessionId: "s-j" }, cfg, silent); // judge held
	await onStepResult(c1.id, { ok: true, result: "one done", sessionId: "s-c" }, cfg, silent); // no judge: done, the turn held
	const before = pauseDetail(target.id);
	const heldBefore = heldAll(target.id);
	assert.equal(heldBefore.length, 2, "the judge and the turn are held");
	assert.deepEqual(
		before?.held.map((h) => [h.workflowId, h.stepId, h.kind]),
		[[judged, j.id, "judge"], [chained, null, "exec"]],
		"the detail lists them in the order held",
	);
	const dispatched = dispatches.length;

	await stopAndBoot();
	const afterFirst = pauseDetail(target.id);
	assert.equal(afterFirst?.at, before?.at, "the time of the pause is the same");
	assert.deepEqual(afterFirst?.held.map((h) => [h.workflowId, h.stepId, h.kind]), before?.held.map((h) => [h.workflowId, h.stepId, h.kind]));
	assert.deepEqual(heldAll(target.id), heldBefore, "the held operations are the same after the boot");

	await stopAndBoot();
	assert.deepEqual(heldAll(target.id), heldBefore, "a second boot duplicates nothing");
	assert.equal(dispatches.length, dispatched, "nothing launched at boot or after it");
	assert.equal(getWorkflow(judged)?.status, "running", "the judged workflow keeps its badge");
	assert.equal(getWorkflow(chained)?.status, "running", "the chained workflow keeps its badge");
	assert.equal(getStep(c2.id)?.status, "pending", "the next step did not start");
});

test("a retry held before the stop stays held: its timer is gone, and its workflow is not paused", async () => {
	const { target, first } = targetFixture("retry before stop");
	const wf = insertedWorkflow("retry waits", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 2, retryIntervalSeconds: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote it", sessionId: "s-w" }, cfg, silent);
	// The rejection starts the one-second wait; its call returns when the wait ends or the pause takes it.
	const rejected = onStepResult(step.id, { ok: true, result: REJECT("missing a line"), sessionId: "s-w" }, cfg, silent);
	await until(() => getStep(step.id)?.retryAt !== null && getStep(step.id)?.retryAt !== undefined);

	pauseTarget(target.id); // takes the wait over
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]]);
	await rejected;
	await stopAndBoot();

	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "still held after the boot");
	assert.equal(getStep(step.id)?.retryAt, null);
	assert.equal(getStep(step.id)?.retryCount, 0, "its counted retry is given back while held");
	assert.equal(getWorkflow(wf)?.status, "running", "the workflow is not paused");
	// A second boot: the held retry is the same, counted once, and the workflow is still not paused.
	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "still held after a second boot");
	assert.equal(getStep(step.id)?.retryCount, 0, "still given back, not counted twice");
	assert.equal(getWorkflow(wf)?.status, "running", "still not paused after a second boot");
	const before = runsOf(wf);
	await sleep(1300); // the interval of the taken wait ends: its timer does nothing
	assert.equal(runsOf(wf), before, "nothing launched when the interval would have ended");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]]);
});

test("a retry the stop left with its wait (no timer) is held with its reason; an unpaused one is cleared and paused as before", async () => {
	const { target, first } = targetFixture("orphan wait");
	const held = insertedWorkflow("orphan in paused target", [{ description: "write", options: { maxRetries: 2, retryIntervalSeconds: 60 } }], first.id);
	const [h] = listSteps(held);
	setWorkflowStatus(held, "running");
	beginRetry(h.id, 60, undefined, "the file is missing a line");
	const free = insertedWorkflow("orphan in no target", [{ description: "write", options: { maxRetries: 2, retryIntervalSeconds: 60 } }]);
	const [f] = listSteps(free);
	setWorkflowStatus(free, "running");
	beginRetry(f.id, 60, undefined, "also missing");
	pauseTarget(target.id);

	await stopAndBoot();

	assert.equal(getStep(h.id)?.retryAt, null, "the wait is no timer any more");
	assert.equal(getStep(h.id)?.retryCount, 0, "its retry is given back");
	assert.equal(getWorkflow(held)?.status, "running", "its workflow is not paused");
	const row = heldRowOf(target.id, held);
	assert.equal(row.kind, "retry");
	assert.equal(row.stepId, h.id);
	assert.equal((row.replay as { retryReason: string }).retryReason, "the file is missing a line", "the reason is held");
	assert.equal((row.replay as { retryReleased: boolean }).retryReleased, true);

	assert.equal(getStep(f.id)?.retryAt, null, "the unpaused wait is cleared as before");
	assert.equal(getWorkflow(free)?.status, "paused", "and its idle workflow is paused as before");
	assert.deepEqual(heldOf(target.id, free), [], "nothing is held for a workflow of no Target");

	// A second boot: the held retry stays held once, the unpaused workflow stays paused, and nothing launches.
	const launched = runsOf(held) + runsOf(free);
	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, held), [[h.id, "retry"]], "still one held retry after a second boot");
	assert.equal(getStep(h.id)?.retryCount, 0, "still given back, not counted twice");
	assert.equal(getWorkflow(held)?.status, "running", "its workflow is still not paused");
	assert.equal(getWorkflow(free)?.status, "paused", "the unpaused workflow stays paused, as before");
	assert.deepEqual(heldOf(target.id, free), [], "still nothing held for it");
	assert.equal(runsOf(held) + runsOf(free), launched, "nothing launched");
});

test("a result stored before the stop, with its next launch not yet held, is held at the boot as the turn, once", async () => {
	const { target, first } = targetFixture("result before stop");
	const wf = insertedWorkflow("two plain steps", [{ description: "one" }, { description: "two" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	// The stop came after the pause was stored and the result was stored, before anything was held.
	open().prepare("UPDATE targets SET paused_at = ? WHERE id = ?").run(new Date().toISOString(), target.id);
	completeStep(one.id, { ok: true, result: "one done", sessionId: "s-one" });
	const dispatched = dispatches.length;

	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the engine's turn is held");
	assert.equal(getStep(two.id)?.status, "pending", "the next step did not start");
	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "held once, however many boots");
	assert.equal(dispatches.length, dispatched, "nothing launched");
});

test("a result that arrives after the restart is stored, and what follows it is held", async () => {
	const { target, first } = targetFixture("result after restart");
	const wf = insertedWorkflow("in flight", [{ description: "one" }, { description: "two" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id); // the step in flight finishes
	const inFlight = getStep(one.id)?.status;
	assert.ok(inFlight === "queued" || inFlight === "running", "precondition: the step is in flight");
	await stopAndBoot();
	assert.equal(getStep(one.id)?.status, inFlight, "the run in flight is not touched by the boot");
	assert.equal(getWorkflow(wf)?.status, "running");
	const dispatched = dispatches.length;

	// A second stop before the result: the run in flight is still untouched, and nothing is held or launched.
	await stopAndBoot();
	assert.equal(getStep(one.id)?.status, inFlight, "untouched by a second boot");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing held while its run is in flight");
	assert.equal(dispatches.length, dispatched, "nothing launched by the second boot");

	await onStepResult(one.id, { ok: true, result: "one done", sessionId: "s-after" }, cfg, silent);
	assert.equal(getStep(one.id)?.status, "done");
	assert.equal(getStep(one.id)?.result, "one done", "its result is stored");
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "what follows is held");
	assert.equal(getStep(two.id)?.status, "pending");
	assert.equal(dispatches.length, dispatched, "nothing launched");

	// A boot after the result: what follows stays held, once.
	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "held once, after a boot that follows the result");
	assert.equal(getStep(two.id)?.status, "pending", "the next step did not start");
	assert.equal(dispatches.length, dispatched, "nothing launched by that boot");
});

test("a queued run is still answered target_paused after the stop, is held once, and is followed if it started anyway", async () => {
	const { target, first } = targetFixture("queued after stop");
	const wf = commandWorkflow("queued agent", [{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {} } }, { description: "the agent step" }], first.id);
	const [pipelineStep, agentStep] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [pipelineStep.id, agentStep.id]);
	// The pipeline ends, and the agent step is handed to the broker, which holds it queued (it never calls back here).
	await until(() => getStep(agentStep.id)?.status === "queued");

	pauseTarget(target.id);
	await stopAndBoot();
	const token = getStep(agentStep.id)?.callbackToken ?? "";
	assert.equal(getStep(agentStep.id)?.status, "queued", "the boot leaves the queued run as it is");
	assert.deepEqual(await preflightStepRun(agentStep.id, token, silent), { proceed: false, reason: "target_paused" });
	assert.deepEqual(heldOf(target.id, wf), [[agentStep.id, "exec"]], "held once");
	await stopAndBoot();
	assert.deepEqual(await preflightStepRun(agentStep.id, token, silent), { proceed: false, reason: "target_paused" }, "the same answer after another boot");
	assert.equal(heldOf(target.id, wf).length, 1);
	assert.equal(reclaimDeferredRun(agentStep.id, token, silent), true, "the run the broker started anyway is followed");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing stays held");
});

test("a pipeline cut by the stop fails its step and its workflow, and is not run again", async () => {
	const { target, first } = targetFixture("pipeline cut");
	const wf = commandWorkflow("cut pipeline", [{ description: "run the slow checks", options: { kind: "command", pipelineId: slowPipeline.id, pipelineInputs: {} } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await until(() => pipelineRunsOf(wf) === 1);
	assert.equal(getStep(step.id)?.status, "running", "precondition: the pipeline is running");

	pauseTarget(target.id); // the pipeline in flight finishes; the stop kills it
	await stopAndBoot();

	assert.equal(getStep(step.id)?.status, "failed", "the step fails");
	assert.equal(getWorkflow(wf)?.status, "failed", "its workflow fails");
	assert.equal(pipelineRunsOf(wf), 1, "no pipeline run was started again");
	await stopAndBoot();
	assert.equal(pipelineRunsOf(wf), 1, "still one, after another boot");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing is held for it");
});

test("a Start launch the pause held counts as launched after the stop; an unheld one is refused as before", async () => {
	// The pause arrived while the planner's launch was under way: the Target is active, its Start
	// attempt is open with the planner's step, and the launch is held. After the stop the attempt
	// is accepted (launched), not rolled back as if nothing had been sent.
	const held = createTarget({ name: "start held", status: "active" });
	const plannerHeld = insertedWorkflow("planner held", [{ description: "plan" }]);
	setTargetPlanner(held.id, plannerHeld);
	const heldStep = listSteps(plannerHeld)[0];
	beginStartAttempt(held.id, { stepIds: [heldStep.id], preStatus: "draft" }, heldStep.id);
	pauseTarget(held.id);
	holdLaunchIfPaused(plannerHeld, { stepId: null, kind: "exec", replay: {} }, silent);

	// The same kind of attempt with nothing held: the stop finds nothing sent, and it is rolled back as before.
	const free = createTarget({ name: "start unheld", status: "active" });
	const plannerFree = insertedWorkflow("planner unheld", [{ description: "plan" }]);
	setTargetPlanner(free.id, plannerFree);
	const freeStep = listSteps(plannerFree)[0];
	beginStartAttempt(free.id, { stepIds: [freeStep.id], preStatus: "draft" }, freeStep.id);

	forgetInMemoryWorkForTests();
	resolveStartAttemptsAtBoot(silent);

	assert.equal(startAttemptOf(held.id)?.phase, "launched", "the held launch counts as launched");
	assert.equal(heldAll(held.id).length, 1, "its hold is still there");
	assert.equal(startAttemptOf(free.id)?.phase, "failed", "an unheld launch is refused as before");
	assert.equal(getTarget(free.id)?.status, "active");
});

test("a wake of a paused Target is not delivered by the boot, and stays queued in order", async () => {
	const { target, first } = targetFixture("wakes at boot");
	insertTargetWake({ targetId: target.id, milestoneId: first.id, reason: "milestone_done", message: "first is done" });
	insertTargetWake({ targetId: target.id, milestoneId: null, reason: "operator_note", message: "a note" });
	pauseTarget(target.id);

	await stopAndBoot();
	await stopAndBoot();

	const pending = listTargetWakes(target.id, "pending").map((w) => w.reason);
	assert.deepEqual(pending, ["milestone_done", "operator_note"], "both stay pending, in order");
	assert.equal(listTargetWakes(target.id, "delivered").length, 0, "none was delivered");
});

test("a quota wait from before the pause launches nothing at the boot tick", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) => ({
		runner: runner as string,
		accountKey: "boot-account",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [{ kind: "five_hour", scope: null, usedPercent: 99, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString(), windowMinutes: 300 }],
	} as never);
	const { target, first } = targetFixture("quota at boot");
	const workdir = path.join(tmpHome, `workdir-${++seq}`);
	fs.mkdirSync(workdir, { recursive: true });
	const wf = createWorkflow("quota boot", { workdir, runner: "claude", model: "haiku", permissionMode: "bypassPermissions" }).id;
	addStep(wf, "the work", {} as never);
	setWorkflowMilestone(wf, first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	const wait = getActiveQuotaWait(wf);
	assert.ok(wait, "precondition: the launch waits for quota");
	pauseTarget(target.id);

	// Usage falls and the wait is due: the boot tick must not launch it.
	_quotaLaunchImpl.read = async (runner) => ({
		runner: runner as string,
		accountKey: "boot-account",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [{ kind: "five_hour", scope: null, usedPercent: 10, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString(), windowMinutes: 300 }],
	} as never);
	open().prepare("UPDATE quota_waits SET next_check_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", wait.id);
	const before = runsOf(wf);
	await stopAndBoot();
	expireStale(cfg, silent);

	assert.equal(runsOf(wf), before, "nothing launched at boot or by the sweep");
	assert.equal(getActiveQuotaWait(wf)?.id, wait.id, "the wait is still there");
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
});

test("a due scheduled run of a linked workflow, at the boot tick, launches nothing; its turn is held once, and later ticks hold nothing more", async () => {
	const { target, first } = targetFixture("boot schedule");
	const armed = insertedWorkflow("armed at boot", [{ description: "tick the schedule" }, { description: "and then this" }], first.id);
	const [tick] = listSteps(armed);
	setWorkflowStepSelection(armed, [tick.id]); // the operator unticks the second step before the run is due
	const ARMED_AT = new Date("2026-12-24T08:00:00Z");
	setSchedule(armed, { spec: { kind: "daily", time: "09:00" }, timezone: "UTC" }, { now: ARMED_AT });
	const permissionState = { kind: "unrestricted" as const };
	pauseTarget(target.id);

	forgetInMemoryWorkForTests();
	const dispatched = dispatches.length;
	// The boot starts the scheduler, whose first tick runs as the occurrence comes due.
	await runSchedulerTick({ cfg, log: silent, now: new Date("2026-12-24T09:00:30Z"), permissionState: () => permissionState });
	assert.equal(dispatches.length, dispatched, "the due run launched nothing");
	assert.equal(getStep(tick.id)?.status, "pending", "its first step did not start");
	assert.deepEqual(heldOf(target.id, armed), [[null, "exec"]], "the turn is held");

	await stopAndBoot();
	await runSchedulerTick({ cfg, log: silent, now: new Date("2026-12-24T09:01:00Z"), permissionState: () => permissionState });
	assert.equal(dispatches.length, dispatched, "later ticks launched nothing");
	assert.deepEqual(heldOf(target.id, armed), [[null, "exec"]], "held once, however many ticks");
});

test("a judge the stop left running, whose launch never reached the broker, is held at the boot once", async () => {
	const { target, first } = targetFixture("judge not sent");
	const wf = insertedWorkflow("judge not sent run", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	// The exec result is stored and the step is in its judge phase; the stop came before the judge was launched.
	markStepJudging(step.id, { result: "written", sessionId: "s-ns" });
	pauseTarget(target.id);
	const dispatched = dispatches.length;

	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]], "the judge is held");
	assert.equal(getStep(step.id)?.status, "pending", "its step is out of flight, in its judge phase");
	assert.equal(getStep(step.id)?.phase, "judge");
	assert.equal(heldRowOf(target.id, wf).replay !== null, true);
	assert.equal((heldRowOf(target.id, wf).replay as { mode: string }).mode, "judge", "the replay says it is a judge");
	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]], "held once, however many boots");
	assert.equal(dispatches.length, dispatched, "nothing launched");
});

test("a judge the broker took before the stop stays in flight at the boot, and its callback settles it", async () => {
	const { target, first } = targetFixture("judge sent");
	const wf = insertedWorkflow("judge sent run", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "written", sessionId: "s-sent" }, cfg, silent);
	assert.equal(runsOf(wf), 2, "the judge reached the broker before the pause");
	pauseTarget(target.id);

	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [], "nothing is held: the broker has the judge");
	assert.equal(getStep(step.id)?.phase, "judge");
	assert.notEqual(getStep(step.id)?.status, "pending", "the step is still in flight");

	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: true, reason: "fine" }), sessionId: "s-sent" }, cfg, silent);
	assert.equal(getStep(step.id)?.status, "done", "its callback settles the judge");
	assert.equal(runsOf(wf), 2, "nothing else was launched");
});

test("a success branch agent the stop left running, whose launch never reached the broker, is held at the boot once, with its task", async () => {
	const { target, first } = targetFixture("branch not sent");
	const wf = commandWorkflow("branch not sent run", [{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } }], first.id);
	const [step] = listSteps(wf);
	// The pipeline's report is stored and the step is in its success branch; the stop came before the agent was launched.
	open().prepare("UPDATE steps SET phase = 'on_success', status = 'running', result = ? WHERE id = ?").run('The hub ran the pipeline "pass" before this step: success.', step.id);
	setWorkflowStatus(wf, "running");
	pauseTarget(target.id);
	const dispatched = dispatches.length;

	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "branch"]], "the branch agent is held");
	const branch = (heldRowOf(target.id, wf).replay as { branchTask: { branch: string; task: string } }).branchTask;
	assert.deepEqual(branch, { branch: "on_success", task: "summarize the run" }, "with its task");
	assert.equal(getStep(step.id)?.status, "pending", "out of flight");
	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "branch"]], "held once, however many boots");
	assert.equal(dispatches.length, dispatched, "nothing launched");
});

test("a running step the stop left in flight is timed out by the sweep after the boot: its retry is held, nothing launches, and a second boot and sweep duplicate nothing", async () => {
	const { target, first } = targetFixture("stale after stop");
	const wf = insertedWorkflow("stale run", [{ description: "write it", options: { maxRetries: 1, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	// The broker started the run: the hub marks the step running and its record says the run started.
	promoteQueuedToRunning(step.id);
	markStepRunStarted(step.id, getStep(step.id)?.callbackToken ?? "");
	pauseTarget(target.id);
	const runs = runsOf(wf);

	await stopAndBoot();
	assert.equal(getStep(step.id)?.status, "running", "in flight: the boot does not touch it");
	await sleep(5);
	expireStale(STALE_CFG, silent);
	await until(() => heldOf(target.id, wf).length > 0);

	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]], "the timed-out run's retry is held");
	assert.equal((heldRowOf(target.id, wf).replay as { timedOut: boolean }).timedOut, true, "the replay says it timed out");
	assert.equal(getStep(step.id)?.retryCount, 0, "its counted retry is given back while held");
	assert.equal(getStep(step.id)?.status, "pending", "out of flight");
	assert.equal(getWorkflow(wf)?.status, "running", "not failed, not paused");
	assert.equal(runsOf(wf), runs, "nothing was launched by the sweep");

	await stopAndBoot();
	await sleep(5);
	expireStale(STALE_CFG, silent);
	await sleep(200);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]], "held once, after a second boot and sweep");
	assert.equal(runsOf(wf), runs, "nothing launched");
});

test("the control: without a pause, the same stale run is timed out by the sweep and its retry is launched", async () => {
	const { first } = targetFixture("stale control");
	const wf = insertedWorkflow("stale control run", [{ description: "write it", options: { maxRetries: 1, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	promoteQueuedToRunning(step.id);
	markStepRunStarted(step.id, getStep(step.id)?.callbackToken ?? "");
	const runs = runsOf(wf);

	await sleep(5);
	expireStale(STALE_CFG, silent);
	await until(() => runsOf(wf) === runs + 1);
	assert.equal(runsOf(wf), runs + 1, "the unpaused sweep launches the retry, as it does today");
});

test("a failure while the pause is being stored leaves no partial pause: the Target is not paused, nothing is held, and the retry keeps its wait", async () => {
	const { target, first } = targetFixture("pause rollback");
	const wf = insertedWorkflow("rollback waits", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 2, retryIntervalSeconds: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote it", sessionId: "s-r" }, cfg, silent);
	const rejected = onStepResult(step.id, { ok: true, result: REJECT("missing a line"), sessionId: "s-r" }, cfg, silent);
	await until(() => getStep(step.id)?.retryAt !== null && getStep(step.id)?.retryAt !== undefined);

	// The stop lands while the pause is being stored: the log of the held retry fails inside the pause's transaction.
	assert.throws(
		() => pauseTarget(target.id, () => {
			throw new Error("stop while the pause is being stored");
		}),
		/stop while the pause is being stored/,
	);
	assert.equal(getTarget(target.id)?.pausedAt, null, "the pause was not stored");
	assert.deepEqual(listHeldOperations(target.id), [], "nothing was held");
	assert.notEqual(getStep(step.id)?.retryAt, null, "the retry keeps its wait");
	assert.equal(getStep(step.id)?.retryCount, 1, "its counted retry is still counted");

	// The wait ends as an unpaused Target's would: the retry runs once.
	await rejected;
	assert.equal(runsOf(wf), 3, "exec, judge and the retry: the retry launched once");
	assert.equal(getWorkflow(wf)?.status, "running");

	// Two stops and boots after the rolled-back pause: the Target is still not paused, so the boots leave the work
	// as an unpaused boot does: the retry the wait launched stays in flight, nothing is held, nothing is launched.
	await stopAndBoot();
	await stopAndBoot();
	assert.equal(getTarget(target.id)?.pausedAt, null, "still not paused after two boots");
	assert.deepEqual(listHeldOperations(target.id), [], "nothing held after two boots");
	assert.equal(getStep(step.id)?.status, "queued", "the retry it launched is in flight, untouched by the boots");
	assert.equal(getWorkflow(wf)?.status, "running", "the workflow is not paused");
	assert.equal(runsOf(wf), 3, "nothing launched by the boots");
});

test("a run the broker took before the hub marked its step queued is in flight at the boot: nothing is held for it, and its callbacks settle it", async () => {
	const { target, first } = targetFixture("broker took it");
	const wf = insertedWorkflow("broker took it run", [{ description: "one" }, { description: "two" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	// The stop came after the broker took the run (its record says so) and before the hub marked the step queued.
	open().prepare("UPDATE steps SET status = 'pending', queued_at = NULL WHERE id = ?").run(one.id);
	pauseTarget(target.id);
	const runs = runsOf(wf);

	await stopAndBoot();
	assert.equal(getStep(one.id)?.status, "queued", "the boot marks the sent run in flight");
	assert.deepEqual(heldOf(target.id, wf), [], "no turn is held while the run is in flight");
	assert.equal(getStep(two.id)?.status, "pending", "the next step did not start");
	await stopAndBoot();
	assert.equal(getStep(one.id)?.status, "queued", "still in flight after a second boot");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing held, however many boots");

	// The broker's started callback, then its result: what follows the result is held.
	promoteQueuedToRunning(one.id);
	markStepRunStarted(one.id, getStep(one.id)?.callbackToken ?? "");
	await onStepResult(one.id, { ok: true, result: "one done", sessionId: "s-b" }, cfg, silent);
	assert.equal(getStep(one.id)?.status, "done", "its result is stored");
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "what follows it is held");
	assert.equal(runsOf(wf), runs, "nothing was launched");
});

test("a timed-out queued run whose retry is scheduled but not held, with the pause stored and the hub stopped: the boot holds one retry, counts it once, and no second timeout follows", async () => {
	const { target, first } = targetFixture("timed out retry");
	const wf = insertedWorkflow("timed out run", [{ description: "write it", options: { maxRetries: 2, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]); // the run is queued at the broker, with its run record
	const runs = runsOf(wf);
	// The queued run timed out and its retry was scheduled (counted); the pause is stored; the hub stops before the retry is held.
	beginRetry(step.id, 0, undefined, null);
	assert.equal(getStepRunRecord(step.id), null, "the scheduled retry ends the run record of the attempt before it");
	open().prepare("UPDATE targets SET paused_at = ? WHERE id = ?").run(new Date().toISOString(), target.id);

	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]], "the retry is held, once");
	assert.equal(getStep(step.id)?.status, "pending", "not marked queued: no run is in flight for it");
	assert.equal(getStep(step.id)?.retryCount, 0, "counted once: its count is given back while held");
	assert.equal(getWorkflow(wf)?.status, "running", "the workflow is not paused");
	assert.equal((heldRowOf(target.id, wf).replay as { timedOut: boolean }).timedOut, true, "the replay says it timed out");

	// The queued safety net would time out a queued step: none is queued, so the sweep finds nothing to time out.
	const queuedCfg = { ...cfg, queuedTimeoutMs: 1, stepIdleTimeoutMs: 1e12, stepHardTimeoutMs: 1e12 };
	await sleep(5);
	expireStale(queuedCfg, silent);
	await sleep(100);
	await stopAndBoot();
	await sleep(5);
	expireStale(queuedCfg, silent);
	await sleep(100);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]], "still one held retry after a second boot and sweep");
	assert.equal(getStep(step.id)?.status, "pending", "no second timeout failed it");
	assert.equal(getStep(step.id)?.retryCount, 0, "no second timeout was counted");
	assert.equal(runsOf(wf), runs, "nothing launched");
});

test("a judge's retry scheduled with its reason, not yet held, with the pause stored and the hub stopped: the boot holds it with the reason, once", async () => {
	const { target, first } = targetFixture("judge retry window");
	const wf = insertedWorkflow("judge retry window run", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 2, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote it", sessionId: "s-jw" }, cfg, silent); // the judge is dispatched, with its record
	assert.equal(runsOf(wf), 2, "the judge reached the broker");
	// The judge rejected: its retry is scheduled with the reason; the pause is stored; the hub stops before the retry is held.
	beginRetry(step.id, 0, undefined, "the file is missing a line");
	open().prepare("UPDATE targets SET paused_at = ? WHERE id = ?").run(new Date().toISOString(), target.id);
	const runs = runsOf(wf);

	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "the retry is held, once");
	assert.equal(getStep(step.id)?.status, "pending", "not marked queued");
	assert.equal(getStep(step.id)?.retryCount, 0, "counted once");
	assert.equal((heldRowOf(target.id, wf).replay as { retryReason: string }).retryReason, "the file is missing a line", "with its reason");
	await stopAndBoot();
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "still one held retry after a second boot");
	assert.equal(getStep(step.id)?.retryCount, 0);
	assert.equal(runsOf(wf), runs, "nothing launched");
});

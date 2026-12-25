/**
 * The wakes and the Start attempt around a resume (P4, P6; docs/targets.md "Resuming a Target"): the wakes
 * queued during the pause reach the planner after the held work was released, in order and once each; a
 * Start launch the pause held is launched once by the resume; a pause that comes at each await of the release
 * leaves what was not launched held once, in its place; quick sequences of pause and resume, and the two
 * requests at the same time, launch every held operation exactly once; and the late callbacks of a run its
 * pre-start check stopped change nothing once it is launched again.
 *
 * Same harness as target-release.test.ts (the fake broker that counts every run, the fixtures, the held rows).
 * Counted by what the broker received and by the pipeline runs written, not by what the hub says.
 */
import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-inflight-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

// --- the fake broker: every dispatch (a step, a judge, a branch agent, a recovery) by its job id ---

/** Every run the broker received: its job, its prompt, and the session it was sent to (the sessionid header). */
const dispatches: { path: string; jobId: string; input: string; sessionId: string | null }[] = [];
/** Runs while the broker handles a dispatch (the hub is waiting for its answer): a test can pause the Target there. */
const brokerHooks: { onDispatch: ((jobId: string) => void) | null } = { onDispatch: null };
/** The kills the broker received (a timed-out run is killed before its retry's interval starts). */
let aborts = 0;
/** Jobs the broker refuses (it answers 500 to their dispatch): a launch the broker refuses fails as it does today. */
const refusedJobs = new Set<string>();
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
			const parsed = JSON.parse(body) as { jobId?: unknown; input?: unknown };
			const sessionHeader = req.headers.sessionid;
			if (typeof parsed.jobId === "string") {
				brokerHooks.onDispatch?.(parsed.jobId);
				dispatches.push({
					path: req.url ?? "",
					jobId: parsed.jobId,
					input: typeof parsed.input === "string" ? parsed.input : "",
					sessionId: typeof sessionHeader === "string" ? sessionHeader : null,
				});
				if (refusedJobs.has(parsed.jobId)) {
					res.writeHead(500, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "refused" }));
					return;
				}
			}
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
// The awb config names the fake broker, so every hook (also the ones createWorkflow writes) goes to it.
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerAddress.port, hooks: {} }));

const {
	addStep,
	abortStep,
	createWorkflow,
	expireStale,
	forceStepStatus,
	onRecoveryResult,
	onStepResult,
	pauseWorkflow,
	preflightRecoveryRun,
	preflightStepRun,
	reclaimDeferredRun,
	reclaimHeldRecovery,
	recheckQuotaWait,
	recheckQuotaWaitsAfterSettingsChange,
	relaunchFromRecovery,
	removeStep,
	restartWorkflow,
	resumeWorkflow,
	startTargetRelease,
	runQuotaWaitTick,
	saveQuotaSettingsMarkingWaits,
	setWorkflowStepSelection,
	startWorkflow,
	continueStep,
	editStep,
	setSchedule,
} = await import("./workflow.ts");
const { getRecovery, getStep, getWorkflow, insertStep, insertWorkflow, listRecoveries, listSteps, open, saveReportSettings } = await import("./db.ts");
const { getStepRunRecord } = await import("./quota-preflight.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { _quotaLaunchImpl, getActiveQuotaWait } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-settings.ts");
const {
	addMilestone,
	createTarget,
	getTargetDetail,
	listHeldOperations,
	listTargetWakes,
	setTargetPlanner,
	setWorkflowMilestone,
} = await import("./targets-store.ts");
const { pauseOf, pauseTarget } = await import("./target-pause.ts");
const { resumeTarget } = await import("./target-resume.ts");
const { getTarget, addTargetLog, setTargetPlannerPaused } = await import("./targets-store.ts");
const { failureKindLabel } = await import("./workflow.ts");
const { startStateOf, startTarget, TargetStartBlocked } = await import("./target-start.ts");
const { deliverPendingWakes, installTargetWakes, queueOperatorNoteWake, uninstallTargetWakes, whenTargetWakesIdle } = await import("./target-wake.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { preflightStepRun: preflightStep } = await import("./workflow.ts");
const { _brokerCapabilitiesImpl, clearBrokerCapabilitiesCache } = await import("./awb-capabilities.ts");
const { _impl: awbImpl, refreshDockerAvailable } = await import("./awb.ts");
const { _brokerHealthImpl, _releaseRetryImpl, releaseWaitMessage, runStep } = await import("./workflow.ts");
const { dropHeldOperationsOfWorkflow } = await import("./targets-store.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);
// Reporting on for the whole file: the report queue is where the tests read what was stored.
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// The broker is not closed by an after hook: node runs those before this file's tests. Unreferenced, it does not keep the process alive.
broker.unref();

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

/** A workflow on the fake broker, with its steps inserted directly (command steps and standalone ones need no hook). */
function insertedWorkflow(name: string, specs: Spec[], milestoneId?: string): string {
	const id = `wf-d3-${++seq}`;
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

/**
 * A workflow with a workdir, for command steps: their pipelines run there, so a pipeline that
 * cannot start (no directory) would fail for the wrong reason.
 */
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

/** The runs the fake broker received for a workflow: its steps' runs (exec, judge, branch) and its recoveries'. */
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

function heldRowOf(targetId: string, workflowId: string) {
	const rows = listHeldOperations(targetId).filter((h) => h.workflowId === workflowId);
	assert.equal(rows.length, 1, "exactly one operation is held");
	return rows[0];
}

/** The pipelines the runs of a workflow executed, in the order they ran. */
const pipelineRunsSince = (workflowId: string): string[] =>
	(open().prepare("SELECT pipeline_id FROM pipeline_runs WHERE workflow_id = ? ORDER BY rowid").all(workflowId) as { pipeline_id: string }[]).map((r) => r.pipeline_id);

/** The attempt numbers of the runs of a workflow's pipelines, in the order they ran. */
const pipelineAttemptsOf = (workflowId: string): number[] =>
	(open().prepare("SELECT attempt FROM pipeline_runs WHERE workflow_id = ? ORDER BY rowid").all(workflowId) as { attempt: number }[]).map((r) => r.attempt);

const pipelineRunsOf = (workflowId: string): number =>
	(open().prepare("SELECT COUNT(*) AS n FROM pipeline_runs WHERE workflow_id = ?").get(workflowId) as { n: number }).n;

/** The kinds of the report events a workflow queued (reporting is on for this file). */
const reportKindsOf = (workflowId: string): string[] =>
	(open().prepare("SELECT kind FROM report_events WHERE workflow_id = ?").all(workflowId) as { kind: string }[]).map((r) => r.kind);

const PASS_PIPELINE = `name: pass\nsteps:\n  - run: echo ok\n`;
const FAIL_PIPELINE = `name: fail\nsteps:\n  - run: exit 1\n`;
const passPipeline = insertPipeline({ source: PASS_PIPELINE, approve: true });
const failPipeline = insertPipeline({ source: FAIL_PIPELINE, approve: true });
// Fails its first run and passes its retry: the flag file is in the workflow's directory, where the pipeline runs.
const flakyPipeline = insertPipeline({ source: "name: flaky\nsteps:\n  - run: test -f retry.flag || (touch retry.flag && exit 1)\n", approve: true });

const REJECT = (reason: string) => JSON.stringify({ ok: false, reason });
const ACCEPT = JSON.stringify({ ok: true, reason: "fine" });



// --- the resume, the wakes and the Start attempt ----------------------------------------

/** Resumes a Target the way the route does: the pause ends, then the release launches what it held, then the wakes go out. */
function resume(targetId: string): boolean {
	const outcome = resumeTarget(targetId);
	if (outcome.resumed) startTargetRelease(targetId, cfg, silent);
	return outcome.resumed;
}

/** Waits until the Target's pause is over: nothing is held, and the release has finished. */
const releasedOf = (targetId: string) => until(() => getTarget(targetId)?.pausedAt === null);

/** A quota reading for a runner at this usage (the reader the quota tests inject). */
function quotaReading(runner: string, usedPercent: number) {
	const resetsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
	return {
		runner,
		accountKey: "release-account",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [{ kind: "five_hour", scope: null, usedPercent, resetsAt, windowMinutes: 300 }],
	} as never;
}

/** The quota readings a launch makes while the next one is held: each waits until the test answers it. */
const heldReads: ((runner: string) => void)[] = [];
let holdNextReads = 0;

/** Holds the next quota reading (true), or lets every reading through at 10% (false). */
function holdQuotaReads(on: boolean): void {
	holdNextReads = on ? 1 : 0;
	_quotaLaunchImpl.read = async (runner) => {
		if (holdNextReads > 0) {
			holdNextReads--;
			return new Promise((resolve) => heldReads.push((r) => resolve(quotaReading(r, 10))));
		}
		return quotaReading(runner as string, 10);
	};
}

/** Answers the readings the launches wait on, so they go on. */
function answerHeldReads(): void {
	for (const answer of heldReads.splice(0)) answer("claude");
}

/** The quota gate on for a race test: readings at 10%, so launches go through unless a test holds one. */
function quotaOn(): void {
	answerHeldReads();
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	holdQuotaReads(false);
}

function quotaOff(): void {
	holdQuotaReads(false);
	saveQuotaSettings({ enabled: false });
}

/** Resumes with the release's next launch held at its quota reading: it waits there until `answerHeldReads`. */
async function resumeAtReading(targetId: string): Promise<void> {
	holdQuotaReads(true);
	assert.equal(resume(targetId), true);
	await until(() => heldReads.length === 1);
}

/** Runs a call and returns the error it threw, or null when it went through. */
async function errorOf(call: () => Promise<unknown>): Promise<unknown> {
	try {
		await call();
		return null;
	} catch (err) {
		return err;
	}
}

holdQuotaReads(false);

/** The runs the broker received for one job. */
const runsOfJob = (jobId: string) => dispatches.filter((d) => d.jobId === jobId);

/** The job ids the broker received, in the order it received them, for one workflow (its steps and recoveries). */
function orderOf(workflowId: string): string[] {
	const jobs = new Set([...listSteps(workflowId).map((s) => s.id), ...listRecoveries(workflowId).map((r) => r.id)]);
	return dispatches.filter((d) => jobs.has(d.jobId)).map((d) => d.jobId);
}

/** The wake entries of a Target's log, oldest first. */
const wakeLog = (targetId: string): string[] =>
	(getTargetDetail(targetId)?.log ?? []).filter((e: { kind: string }) => e.kind === "wake").map((e: { message: string }) => e.message).reverse();

/** A Target with a planner (on the fake broker, two steps) and two milestones. */
function wakeFixture(name: string, plannerKind: "inserted" | "created" = "inserted") {
	const target = createTarget({ name, status: "active" });
	const planner = plannerKind === "created"
		? createdWorkflow(`${name} planner`, [{ description: "plan one" }, { description: "plan two" }])
		: insertedWorkflow(`${name} planner`, [{ description: "plan one" }, { description: "plan two" }]);
	setTargetPlanner(target.id, planner);
	const first = addMilestone(target.id, { title: "First" });
	const second = addMilestone(target.id, { title: "Second" });
	return { target, planner, first, second };
}

/** Answers a step's run, and its judge's verdict when it has one, as awb's callbacks would. */
async function finish(stepId: string, sessionId: string, result = "done"): Promise<void> {
	await onStepResult(stepId, { ok: true, result, sessionId }, cfg, silent);
	if (getStep(stepId)?.phase === "judge") {
		await onStepResult(stepId, { ok: true, result: ACCEPT, sessionId }, cfg, silent);
	}
}

/** The planner's steps that a wake appended, in the order they were appended. */
const wakeStepsOf = (plannerId: string) => listSteps(plannerId).filter((s) => s.description.startsWith("Wake:"));

/** The wake log entries of a Target that say a wake reached the planner, oldest first. */
const reachedPlanner = (targetId: string): string[] =>
	(getTargetDetail(targetId)?.log ?? [])
		.filter((e: { kind: string; message: string }) => e.kind === "wake" && e.message.includes("→ planner"))
		.map((e: { message: string }) => e.message)
		.reverse();

test("the wakes queued during the pause reach the planner after the held work was released: in order, once each, one log entry each", async () => {
	const { target, planner, first, second } = wakeFixture("wakes order");
	// The planner runs: its first step is done during the pause, so its second is the held turn.
	await startWorkflow(planner, cfg, silent, listSteps(planner).map((x) => x.id));
	const [p1, p2] = listSteps(planner);
	// A milestone's workflow is running when the pause comes: its result completes the milestone, a wake is queued.
	const doneWf = createdWorkflow("wakes done workflow", [{ description: "the work" }], first.id);
	const [done] = listSteps(doneWf);
	await startWorkflow(doneWf, cfg, silent, [done.id]);
	// The second milestone's workflow fails: its milestone fails, a wake is queued.
	const failWf = createdWorkflow("wakes failed workflow", [{ description: "the work", options: { maxRetries: 0 } }], second.id);
	const [failing] = listSteps(failWf);
	await startWorkflow(failWf, cfg, silent, [failing.id]);
	pauseTarget(target.id);
	await onStepResult(p1.id, { ok: true, result: "plan one done", sessionId: "s-wakes" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, planner), [[null, "exec"]], "the planner's next step is held");
	await onStepResult(done.id, { ok: true, result: "done", sessionId: "s-done" }, cfg, silent);
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "a note for the planner" }));
	await onStepResult(failing.id, { ok: false, error: "boom" }, cfg, silent);
	const queued = listTargetWakes(target.id, "pending");
	assert.equal(queued.length, 3, "the three wakes are queued while the Target is paused");
	const queuedOrder = queued.map((w) => w.reason);

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await whenTargetWakesIdle();
	// The planner's own held step was launched first, and the wakes went out behind it.
	assert.equal(runsOfJob(p2.id).length, 1, "the planner's held step was launched once");
	assert.equal(listTargetWakes(target.id, "pending").length, 0, "every wake was delivered");
	const wakeSteps = wakeStepsOf(planner);
	assert.equal(wakeSteps.length, 3, "three wake steps reached the planner");
	assert.deepEqual(queuedOrder, ["milestone_done", "operator_note", "milestone_failed"], "queued in that order: the first milestone's done, the note, the second milestone's failure");
	assert.equal(wakeSteps[0].description.split("\n")[0], `Wake: milestone 1 "First" is done.`, "the first wake is the first milestone's done");
	assert.equal(wakeSteps[1].description.split("\n")[1], "Note: a note for the planner", "the second wake is the operator note");
	assert.equal(wakeSteps[2].description.split("\n")[0], `Wake: milestone 2 "Second" is failed.`, "the third wake is the second milestone's failure");
	assert.ok(listSteps(planner).findIndex((x) => x.id === p2.id) < listSteps(planner).findIndex((x) => x.id === wakeSteps[0].id), "after the held step");
	// One log entry each: the held note once per wake, and the delivery once per wake.
	assert.equal(reachedPlanner(target.id).length, 3, "one delivery entry per wake");
	const heldEntries = (getTargetDetail(target.id)?.log ?? []).filter((e: { kind: string; message: string }) => e.kind === "wake" && e.message.includes("wake queued (Target paused)"));
	assert.equal(heldEntries.length, queued.length, "one held entry for each wake, no more");
	// The planner's wake steps run in their order, once each.
	assert.equal(runsOfJob(wakeSteps[0].id).length, 0, "the first wake step waits behind the planner's held step");
	await finish(p2.id, "s-wakes", "plan two done");
	assert.equal(runsOfJob(wakeSteps[0].id).length, 1, "the first wake runs once, when its turn comes");
	await finish(wakeSteps[0].id, "s-wakes", "first wake done");
	assert.equal(runsOfJob(wakeSteps[1].id).length, 1, "then the second");
	await finish(wakeSteps[1].id, "s-wakes", "second wake done");
	assert.equal(runsOfJob(wakeSteps[2].id).length, 1, "then the third");
	await finish(wakeSteps[2].id, "s-wakes", "third wake done");
	await releasedOf(target.id);
	// Each wake step ran once as an exec and once as its judge: two runs each, no more.
	for (const w of wakeSteps) {
		assert.equal(runsOfJob(w.id).length, 2, "its exec run and its judge, once each");
		assert.equal(getStep(w.id)?.status, "done", "the wake step is done");
	}
});

test("a release that waits for a broker that does not answer, and whose held work goes away meanwhile, still delivers the wakes queued during the pause", async () => {
	const { target, planner } = wakeFixture("wakes broker down");
	await startWorkflow(planner, cfg, silent, listSteps(planner).map((x) => x.id));
	const [p1] = listSteps(planner);
	pauseTarget(target.id);
	await onStepResult(p1.id, { ok: true, result: "plan one done", sessionId: "s-broker" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, planner), [[null, "exec"]], "the planner's next step is held");
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "a note while the broker is down" }));
	assert.equal(listTargetWakes(target.id, "pending").length, 1, "the note waits for the release");
	const answers = _brokerHealthImpl.ask;
	const interval = _releaseRetryImpl.intervalMs;
	_brokerHealthImpl.ask = async () => false;
	_releaseRetryImpl.intervalMs = 50;
	try {
		assert.equal(resume(target.id), true);
		await until(() => releaseWaitMessage(target.id) !== null);
		// While the broker does not answer, the held work goes away (an abort, a forced status): the Target settles.
		dropHeldOperationsOfWorkflow(planner);
		assert.equal(getTarget(target.id)?.pausedAt, null, "settled: nothing is held any more");
		await until(() => listTargetWakes(target.id, "pending").length === 0, 10_000);
		await whenTargetWakesIdle();
	} finally {
		_brokerHealthImpl.ask = answers;
		_releaseRetryImpl.intervalMs = interval;
	}
	assert.equal(wakeStepsOf(planner).length, 1, "the note reached the planner once, without another wake event");
	assert.equal(reachedPlanner(target.id).length, 1, "one delivery");
});

test("an event that arrives while the Target resumes goes behind the wakes queued during the pause", async () => {
	quotaOn();
	const { target, planner } = wakeFixture("wakes behind", "created");
	await startWorkflow(planner, cfg, silent, listSteps(planner).map((x) => x.id));
	const [p1, p2] = listSteps(planner);
	pauseTarget(target.id);
	await onStepResult(p1.id, { ok: true, result: "plan one done", sessionId: "s-behind" }, cfg, silent);
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "the first note" }));

	await resumeAtReading(target.id);
	// Its held step's launch waits for its reading: an event arrives meanwhile.
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "the second note" }));
	assert.equal(listTargetWakes(target.id, "pending").length, 2, "both wait");
	assert.equal(wakeStepsOf(planner).length, 0, "nothing reached the planner while the Target resumes");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	await whenTargetWakesIdle();
	assert.equal(runsOfJob(p2.id).length, 1, "the held step launched once");
	const wakeSteps = wakeStepsOf(planner);
	assert.equal(wakeSteps.length, 2, "both reached the planner");
	assert.ok(wakeSteps[0].description.includes("the first note"), "the one queued during the pause is first");
	assert.ok(wakeSteps[1].description.includes("the second note"), "the one that arrived while resuming is behind it");
	quotaOff();
});

test("with the planner-only pause on, the wakes stay queued through the resume, until it is lifted", async () => {
	const { target, planner } = wakeFixture("wakes planner only");
	await startWorkflow(planner, cfg, silent, listSteps(planner).map((x) => x.id));
	const [p1, p2] = listSteps(planner);
	pauseTarget(target.id);
	await onStepResult(p1.id, { ok: true, result: "plan one done", sessionId: "s-po" }, cfg, silent);
	setTargetPlannerPaused(target.id, true);
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "a note kept back" }));

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await whenTargetWakesIdle();
	assert.equal(runsOfJob(p2.id).length, 1, "the held step was released");
	assert.equal(getTarget(target.id)?.plannerPaused, true, "the planner-only pause is still on");
	assert.equal(listTargetWakes(target.id, "pending").length, 1, "the wake stays queued");
	assert.equal(wakeStepsOf(planner).length, 0, "it did not reach the planner");

	// Lifted: the wake goes out, as Resume planner does.
	setTargetPlannerPaused(target.id, false);
	await deliverPendingWakes(target.id, { cfg, log: silent });
	await whenTargetWakesIdle();
	assert.equal(listTargetWakes(target.id, "pending").length, 0);
	assert.equal(wakeStepsOf(planner).length, 1, "it reached the planner once the pause was lifted");
});

test("a repeated resume sends none of the wakes again", async () => {
	const { target, planner } = wakeFixture("wakes repeated");
	await startWorkflow(planner, cfg, silent, listSteps(planner).map((x) => x.id));
	const [p1, p2] = listSteps(planner);
	pauseTarget(target.id);
	await onStepResult(p1.id, { ok: true, result: "plan one done", sessionId: "s-rep" }, cfg, silent);
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "a note, once" }));
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await whenTargetWakesIdle();
	assert.equal(wakeStepsOf(planner).length, 1, "the wake reached the planner");

	assert.equal(resume(target.id), false, "the second resume ends nothing");
	await whenTargetWakesIdle();
	assert.equal(wakeStepsOf(planner).length, 1, "and sends none again");

	// A second pause and resume: nothing is held and nothing is queued, so nothing goes out.
	pauseTarget(target.id);
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await whenTargetWakesIdle();
	assert.equal(wakeStepsOf(planner).length, 1, "a new cycle with nothing queued sends none");
	assert.equal(runsOfJob(p2.id).length, 1, "and the planner's step ran once");
});

test("a Start launch the pause held is launched once by the resume, start stops saying target_paused, and another Start does not launch it again", async () => {
	quotaOn();
	// An active Target whose planner has not begun: its Start launches the planner's ticked step.
	const target = createTarget({ name: "start held", status: "active" });
	const planner = createdWorkflow("start held planner", [{ description: "plan the first milestone" }]);
	setTargetPlanner(target.id, planner);
	const [plan] = listSteps(planner);

	// The Start's launch reads the quota: the pause comes while it waits there.
	holdQuotaReads(true);
	const starting = startTarget(target.id, cfg, silent);
	await until(() => heldReads.length === 1);
	assert.equal(startStateOf(getTarget(target.id)!)?.state, "starting", "the Start is in flight");
	assert.equal(pauseTarget(target.id).paused, true);
	answerHeldReads();
	holdQuotaReads(false);
	const outcome = await starting;
	assert.equal(outcome.started, true, "the launch was accepted: the pause held it");
	assert.equal(getTarget(target.id)?.status, "active");
	assert.deepEqual(heldOf(target.id, planner), [[null, "exec"]], "the planner's first step is held");
	assert.equal(runsOfJob(plan.id).length, 0, "nothing reached the broker under the pause");
	const during = startStateOf(getTarget(target.id)!);
	assert.notEqual(during?.reason, "target_paused", "start does not say target_paused for the launch the pause held");

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await until(() => runsOfJob(plan.id).length === 1);
	assert.equal(runsOfJob(plan.id).length, 1, "launched once by the resume");
	const again = await startTarget(target.id, cfg, silent);
	assert.equal(again.started, false, "another Start does not launch it again");
	await sleep(150);
	assert.equal(runsOfJob(plan.id).length, 1, "still once");
	quotaOff();
});

/** A judge (A), a turn (B) held in that order, on a Target with a first milestone. */
function judgeAndTurnHeld(name: string, quota: boolean) {
	const { target, first } = targetFixture(name);
	const a = createdWorkflow(`${name} judged`, [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const b = createdWorkflow(`${name} turn`, [{ description: "first" }, { description: "second" }], first.id);
	const [aStep] = listSteps(a);
	const [b1, b2] = listSteps(b);
	return { target, a, b, aStep, b1, b2, start: async () => {
		await startWorkflow(a, cfg, silent, [aStep.id]);
		await startWorkflow(b, cfg, silent, [b1.id, b2.id]);
	}, quota };
}

test("a pause that comes during the first held operation's launch leaves the release to take the next one under the pause: each is held in its place, with its replay data, in order", async () => {
	quotaOn();
	const { target, a, b, aStep, b2, start } = judgeAndTurnHeld("pause at read", true);
	await start();
	pauseTarget(target.id);
	await onStepResult(aStep.id, { ok: true, result: "file written", sessionId: "s-pr-a" }, cfg, silent);
	await onStepResult(listSteps(b)[0].id, { ok: true, result: "first done", sessionId: "s-pr-b" }, cfg, silent);
	const held = listHeldOperations(target.id);
	assert.deepEqual(held.map((h) => [h.workflowId, h.kind]), [[a, "judge"], [b, "exec"]], "held in that order");
	const replays = JSON.stringify(held.map((h) => [h.id, h.kind, h.replay]));

	await resumeAtReading(target.id);
	assert.equal(pauseTarget(target.id).paused, true, "the Target pauses while the judge's launch reads the quota");
	answerHeldReads();
	holdQuotaReads(false);
	await sleep(300);
	assert.equal(JSON.stringify(listHeldOperations(target.id).map((h) => [h.id, h.kind, h.replay])), replays, "the same operations, with the same replay data, in the same order");
	assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "the release ended under the pause: the next operation was taken, and held, under it");
	assert.equal(runsOfJob(aStep.id).length, 1, "the judge did not reach the broker");
	assert.equal(runsOfJob(b2.id).length, 0, "the turn did not start");
	assert.equal(getStep(aStep.id)?.status, "pending", "the judge's step is held again");
	quotaOff();

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(aStep.id).length === 2 && runsOfJob(b2.id).length === 1);
	await releasedOf(target.id);
	assert.equal(runsOfJob(aStep.id).length, 2, "the judge launched once by the next resume: its exec run and the judge");
	assert.equal(runsOfJob(b2.id).length, 1, "the turn launched once");
});

test("a pause that comes while the broker takes a held judge leaves the judge to finish, and holds the turn that follows it in place", async () => {
	const { target, a, b, aStep, b2, start } = judgeAndTurnHeld("pause in flight", false);
	await start();
	pauseTarget(target.id);
	await onStepResult(aStep.id, { ok: true, result: "file written", sessionId: "s-pif-a" }, cfg, silent);
	await onStepResult(listSteps(b)[0].id, { ok: true, result: "first done", sessionId: "s-pif-b" }, cfg, silent);
	const turnRow = listHeldOperations(target.id).find((h) => h.workflowId === b);
	assert.ok(turnRow, "the turn is held");
	const turnReplay = JSON.stringify(turnRow.replay);

	// The broker takes the judge's dispatch: the Target is paused while the hub waits for the broker's answer.
	let fired = false;
	brokerHooks.onDispatch = (jobId) => {
		if (jobId === aStep.id && !fired) {
			fired = true;
			pauseTarget(target.id);
		}
	};
	assert.equal(resume(target.id), true);
	await until(() => fired && runsOfJob(aStep.id).length === 2);
	await sleep(200);
	brokerHooks.onDispatch = null;
	assert.equal(pauseOf(getTarget(target.id)!)?.state, "pausing", "the judge is in flight: the pause is pausing");
	assert.deepEqual(pauseOf(getTarget(target.id)!)?.running.map((r) => r.stepId), [aStep.id], "and it is what runs");
	assert.deepEqual(listHeldOperations(target.id).map((h) => h.id), [turnRow.id], "the judge left the list; the turn is held in its place");
	assert.equal(JSON.stringify(listHeldOperations(target.id).find((h) => h.workflowId === b)?.replay), turnReplay, "the turn keeps its replay data");
	assert.equal(runsOfJob(b2.id).length, 0, "the turn did not start");

	// The judge's verdict: it finishes under the pause; nothing else starts.
	await onStepResult(aStep.id, { ok: true, result: ACCEPT, sessionId: "s-pif-a" }, cfg, silent);
	assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs now: the pause is paused");
	assert.equal(runsOfJob(b2.id).length, 0);
	assert.deepEqual(listHeldOperations(target.id).map((h) => h.id), [turnRow.id], "still the turn, held once");

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(b2.id).length === 1);
	await releasedOf(target.id);
	assert.equal(runsOfJob(b2.id).length, 1, "the turn launched once by the resume");
	assert.equal(runsOfJob(aStep.id).length, 2, "the judge was not judged again");
});

/** The held operations of a Target as the release will launch them: ids, workflows, steps, kinds and replay data, in order. */
const heldSnapshot = (targetId: string): string =>
	JSON.stringify(listHeldOperations(targetId).map((h) => [h.id, h.workflowId, h.stepId, h.kind, h.replay]));

test("a pause that comes while the hub asks the broker for its capabilities holds the launch: nothing is sent, and the turn stays held in its place with its replay data", async () => {
	const { target, first } = targetFixture("pause at capabilities");
	const turn = createdWorkflow("pause at capabilities turn", [{ description: "first" }, { description: "second" }], first.id);
	const [t1, t2] = listSteps(turn);
	pauseTarget(target.id);
	await startWorkflow(turn, cfg, silent, [t1.id, t2.id]);
	const turnRow = heldRowOf(target.id, turn);
	const before = heldSnapshot(target.id);

	// The capabilities of the broker are asked before a launch is sent. While `holding`, the answer waits for the test.
	const realProbe = _brokerCapabilitiesImpl.probe;
	const probing = { holding: true, asked: 0, answer: null as ((list: string[]) => void) | null };
	_brokerCapabilitiesImpl.probe = () => {
		probing.asked++;
		if (!probing.holding) return Promise.resolve([]);
		return new Promise<string[]>((resolve) => {
			probing.answer = resolve;
		});
	};
	clearBrokerCapabilitiesCache();
	try {
		assert.equal(resume(target.id), true);
		await until(() => probing.answer !== null);
		assert.equal(runsOfJob(t1.id).length, 0, "nothing reached the broker while its capabilities were asked");
		assert.equal(pauseTarget(target.id).paused, true, "the Target is paused again while the hub waits for the broker's answer");
		probing.answer?.([]);
		await sleep(200);
		assert.equal(runsOfJob(t1.id).length, 0, "the launch the pause came during was not sent");
		assert.equal(getStep(t1.id)?.status, "pending", "its step is not running");
		assert.equal(heldSnapshot(target.id), before, "the same operation, with the same replay data, in the same place");
		assert.deepEqual(listHeldOperations(target.id).map((h) => h.id), [turnRow.id], "the turn is held once");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		probing.holding = false;
		assert.equal(resume(target.id), true);
		await until(() => runsOfJob(t1.id).length === 1);
		await releasedOf(target.id);
		assert.equal(runsOfJob(t1.id).length, 1, "launched once by the next resume");
		assert.equal(runsOfJob(t2.id).length, 0, "the next step waits for its own turn");
	} finally {
		_brokerCapabilitiesImpl.probe = realProbe;
		clearBrokerCapabilitiesCache();
	}
});

/**
 * A standalone step with a docker sandbox, held by a pause (its launch needs a sandbox image). The fake docker
 * answers `docker image inspect` with `docker.image`, and holds `docker info` until the test answers it.
 */
function fakeDocker(): { inspects: number; image: boolean; infos: EventEmitter[]; restore: () => void } {
	const realSpawn = awbImpl.spawn;
	const realSpawnSync = awbImpl.spawnSync;
	const docker = {
		inspects: 0,
		image: false,
		infos: [] as EventEmitter[],
		restore: () => {
			awbImpl.spawn = realSpawn;
			awbImpl.spawnSync = realSpawnSync;
		},
	};
	awbImpl.spawnSync = (() => {
		docker.inspects++;
		return { status: docker.image ? 0 : 1 };
	}) as unknown as typeof awbImpl.spawnSync;
	awbImpl.spawn = ((bin: string, args: string[], options: object) => {
		if (bin !== "docker" || args[0] !== "info") {
			return (realSpawn as unknown as (b: string, a: string[], o: object) => unknown)(bin, args, options);
		}
		const child = Object.assign(new EventEmitter(), { kill: () => {} });
		docker.infos.push(child);
		return child;
	}) as unknown as typeof awbImpl.spawn;
	return docker;
}

/** The standalone step with a docker sandbox, paused before its launch: its held row and the snapshot of the held list. */
async function standaloneDockerHeld(name: string) {
	const { target, first } = targetFixture(name);
	const wf = createdWorkflow(`${name} standalone`, [
		{ description: "the docker work", options: { kind: "standalone", useSubagent: false, standaloneRunner: "claude", standaloneSandbox: "docker" } },
	], first.id);
	const [own] = listSteps(wf);
	pauseTarget(target.id);
	await startWorkflow(wf, cfg, silent, [own.id]);
	const turnRow = heldRowOf(target.id, wf);
	return { target, own, turnRow, before: heldSnapshot(target.id) };
}

test("a pause that comes while the hub checks docker for a standalone step's sandbox holds the launch with its replay data; the next resume launches it once", async () => {
	const { target, own, turnRow, before } = await standaloneDockerHeld("pause at docker");
	const docker = fakeDocker();
	try {
		// The image is missing, so the launch goes on to `docker info`: that answer is held here, and the launch's own check joins it.
		const probe = refreshDockerAvailable(true);
		assert.equal(docker.infos.length, 1, "docker is being asked");
		assert.equal(resume(target.id), true);
		await until(() => docker.inspects >= 1);
		await sleep(100);
		assert.equal(docker.infos.length, 1, "the launch is waiting on the same answer");
		assert.equal(runsOfJob(own.id).length, 0, "nothing reached the broker while docker was asked");

		assert.equal(pauseTarget(target.id).paused, true, "the Target is paused again while docker answers");
		docker.infos[0].emit("exit", 1);
		await probe;
		await sleep(200);
		assert.notEqual(getStep(own.id)?.status, "failed", "the failure is not reported under the pause");
		assert.equal(runsOfJob(own.id).length, 0, "nothing was sent");
		assert.equal(heldSnapshot(target.id), before, "the same operation, with the same replay data, in the same place");
		assert.deepEqual(listHeldOperations(target.id).map((h) => h.id), [turnRow.id], "held once");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		// The next resume finds the image: the launch goes on, and the broker receives its run once.
		docker.image = true;
		assert.equal(resume(target.id), true);
		await until(() => runsOfJob(own.id).length === 1);
		await releasedOf(target.id);
		await sleep(100);
		assert.equal(runsOfJob(own.id).length, 1, "launched once by the next resume");
		assert.equal(listHeldOperations(target.id).length, 0, "nothing is left held");
		assert.notEqual(getStep(own.id)?.status, "failed", "the launch was not failed");
	} finally {
		docker.restore();
	}
});

test("a pause that comes while the hub checks docker for a standalone step's sandbox, and docker still missing at the next resume: the launch fails as it does today", async () => {
	const { target, own, before } = await standaloneDockerHeld("pause at missing docker");
	const docker = fakeDocker();
	try {
		const probe = refreshDockerAvailable(true);
		assert.equal(resume(target.id), true);
		await until(() => docker.inspects >= 1);
		await sleep(100);
		assert.equal(docker.infos.length, 1, "docker is being asked");
		assert.equal(pauseTarget(target.id).paused, true, "the Target is paused again while docker answers");
		docker.infos[0].emit("exit", 1);
		await probe;
		await sleep(200);
		assert.equal(heldSnapshot(target.id), before, "held in its place, with its replay data");
		assert.equal(runsOfJob(own.id).length, 0, "nothing was sent");

		// Docker still answers no: the next resume's launch fails as a missing docker fails today, and nothing stays held.
		assert.equal(resume(target.id), true);
		await releasedOf(target.id);
		await sleep(100);
		assert.equal(getStep(own.id)?.status, "failed", "the launch fails as a missing docker fails today");
		assert.equal(runsOfJob(own.id).length, 0, "nothing was sent");
		assert.equal(listHeldOperations(target.id).length, 0, "the failed launch leaves nothing held");
	} finally {
		docker.restore();
	}
});

/** A step that fails its judge once and is recovered: its recovery is the operation the release launches. */
const RECOVERABLE_STEP: Spec = { description: "write the word hello", options: { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } };

/** Holds the broker's capabilities answer for the test: `holding` keeps it, and `answer` gives it. */
function holdCapabilities(): { holding: boolean; answer: ((list: string[]) => void) | null; restore: () => void } {
	const realProbe = _brokerCapabilitiesImpl.probe;
	const probing = {
		holding: true,
		answer: null as ((list: string[]) => void) | null,
		restore: () => {
			_brokerCapabilitiesImpl.probe = realProbe;
			clearBrokerCapabilitiesCache();
		},
	};
	_brokerCapabilitiesImpl.probe = () => {
		if (!probing.holding) return Promise.resolve([]);
		return new Promise<string[]>((resolve) => {
			probing.answer = resolve;
		});
	};
	clearBrokerCapabilitiesCache();
	return probing;
}

test("a standalone step changed to docker and run again checks its own image first: without docker the run fails, and nothing is sent", async () => {
	const wf = createdWorkflow("standalone docker recheck", [
		{ description: "the work", options: { kind: "standalone", useSubagent: false, standaloneRunner: "claude", standaloneSandbox: "host" } },
	]);
	const [own] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [own.id]);
	await onStepResult(own.id, { ok: true, result: "ran on the host", sessionId: "s-recheck" }, cfg, silent);
	assert.equal(getStep(own.id)?.status, "done", "its first run, on the host, is done: its hook names no sandbox");
	// The step is changed to docker, and its image is not on this machine (docker does not answer).
	editStep(wf, own.id, "the docker work", { standaloneSandbox: "docker" } as never);
	const docker = fakeDocker();
	try {
		const probe = refreshDockerAvailable(true);
		docker.infos[0]?.emit("exit", 1);
		await probe;
		const sent = runsOfJob(own.id).length;
		await runStep(wf, own.id, cfg, silent);
		await sleep(200);
		assert.equal(runsOfJob(own.id).length, sent, "nothing was sent to the broker: the image was checked before the launch");
		assert.equal(getStep(own.id)?.status, "failed", "the run fails, as a run with no image does");
		assert.match(getStep(own.id)?.error ?? "", /docker is not available/, "the reason says why");
	} finally {
		docker.restore();
	}
});

test("a pause that comes while the hub asks the broker for its capabilities holds a held new recovery: nothing is counted, created or sent, and the next resume starts it once", async () => {
	const { target, first } = targetFixture("pause at new recovery");
	const wf = createdWorkflow("pause at new recovery run", [RECOVERABLE_STEP], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-pn-rec" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("it says hello"), sessionId: "s-pn-rec" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "recovery"]], "the new recovery is held");
	assert.equal(listRecoveries(wf).length, 0);
	const judged = runsOf(wf);
	const before = heldSnapshot(target.id);

	const probing = holdCapabilities();
	try {
		assert.equal(resume(target.id), true);
		await until(() => probing.answer !== null);
		assert.equal(pauseTarget(target.id).paused, true, "the Target is paused again while the broker's capabilities are asked");
		probing.answer?.([]);
		await sleep(200);
		assert.equal(listRecoveries(wf).length, 0, "no recovery row was created under the pause");
		assert.equal(getStep(step.id)?.recoveryCount, 0, "no recovery count was taken");
		assert.equal(runsOf(wf), judged, "nothing was sent");
		assert.equal(heldSnapshot(target.id), before, "held in its place, with the same replay data");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		probing.holding = false;
		assert.equal(resume(target.id), true);
		await until(() => listRecoveries(wf).length === 1 && runsOf(wf) === judged + 1);
		await releasedOf(target.id);
		assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once");
		assert.equal(listRecoveries(wf).length, 1, "one recovery run");
	} finally {
		probing.restore();
	}
});

test("a pause that comes while the hub asks the broker for its capabilities holds a held queued recovery in its place: nothing is sent, and the next resume relaunches it once", async () => {
	const { target, first } = targetFixture("pause at queued recovery");
	const wf = createdWorkflow("pause at queued recovery run", [RECOVERABLE_STEP], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-pq-rec" }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-pq-rec" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	assert.equal(rec?.status, "running");
	assert.equal(runsOfJob(rec.id).length, 1, "the recovery was dispatched before the pause");

	pauseTarget(target.id);
	const answer = await preflightRecoveryRun(rec.id, rec.callbackToken, silent);
	assert.equal(answer.proceed, false, "its pre-start check answers target_paused");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "its count is given back while it is held");
	assert.equal(heldRowOf(target.id, wf).kind, "recovery");
	const before = heldSnapshot(target.id);

	const probing = holdCapabilities();
	try {
		assert.equal(resume(target.id), true);
		await until(() => probing.answer !== null);
		assert.equal(pauseTarget(target.id).paused, true, "the Target is paused again while the broker's capabilities are asked");
		probing.answer?.([]);
		await sleep(200);
		assert.equal(runsOfJob(rec.id).length, 1, "the relaunch was not sent under the pause");
		assert.equal(getStep(step.id)?.recoveryCount, 0, "its count was not taken again");
		assert.equal(heldSnapshot(target.id), before, "held in its place, with the same replay data");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		probing.holding = false;
		assert.equal(resume(target.id), true);
		await until(() => runsOfJob(rec.id).length === 2);
		await releasedOf(target.id);
		assert.equal(runsOfJob(rec.id).length, 2, "relaunched once by the next resume");
		assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once in all");
		assert.equal(listRecoveries(wf).length, 1, "no second recovery");
	} finally {
		probing.restore();
	}
});

// --- each await of the release, once per kind (the list in docs/targets.md "The queue and pause") ---

/** A step whose judge rejects under the pause: its new recovery is held, with nothing counted or created yet. */
async function newRecoveryHeldBy(name: string) {
	const { target, first } = targetFixture(name);
	const wf = createdWorkflow(`${name} run`, [RECOVERABLE_STEP], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: `s-${name}` }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("it says hello"), sessionId: `s-${name}` }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "recovery"]], "the new recovery is held");
	assert.equal(listRecoveries(wf).length, 0, "no recovery row yet");
	return { target, wf, step, judged: runsOf(wf), before: heldSnapshot(target.id) };
}

/** A step whose judge rejects under the pause, and whose recovery the broker has already been given: it is held by a pre-start check. */
async function queuedRecoveryHeldBy(name: string) {
	const { target, first } = targetFixture(name);
	const wf = createdWorkflow(`${name} run`, [RECOVERABLE_STEP], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: `s-${name}` }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: `s-${name}` }, cfg, silent);
	const [rec] = listRecoveries(wf);
	assert.equal(rec?.status, "running");
	assert.equal(runsOfJob(rec.id).length, 1, "the recovery was dispatched before the pause");
	pauseTarget(target.id);
	const answer = await preflightRecoveryRun(rec.id, rec.callbackToken, silent);
	assert.equal(answer.proceed, false, "its pre-start check answers target_paused");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "its count is given back while it is held");
	return { target, wf, step, rec, before: heldSnapshot(target.id) };
}

test("a pause that comes while the release reads the quota for a held rejection retry holds it again: the count is not taken, and the next resume launches the retry once", async () => {
	quotaOn();
	const { target, first } = targetFixture("pause at retry read");
	const wf = createdWorkflow("pause at retry read run", [{ description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "a file", sessionId: "s-rr" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-rr" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "the retry is held");
	assert.equal(getStep(step.id)?.retryCount, 0, "its count is given back while it is held");
	const judged = runsOf(wf);
	const before = heldSnapshot(target.id);
	try {
		await resumeAtReading(target.id);
		assert.equal(pauseTarget(target.id).paused, true, "paused while the retry's launch reads the quota");
		answerHeldReads();
		holdQuotaReads(false);
		await sleep(300);
		assert.equal(runsOf(wf), judged, "the retry was not sent under the pause");
		assert.equal(getStep(step.id)?.retryCount, 0, "its count was not taken under the pause");
		assert.equal(heldSnapshot(target.id), before, "held in its place, with the same replay data");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		assert.equal(resume(target.id), true);
		await until(() => runsOf(wf) === judged + 1);
		await releasedOf(target.id);
		await sleep(150);
		assert.equal(runsOf(wf), judged + 1, "launched once by the next resume");
		assert.equal(getStep(step.id)?.retryCount, 1, "counted once in all");
		const retry = dispatches.filter((d) => d.jobId === step.id).pop();
		assert.ok(retry?.input.includes("the file is empty"), "the retry carries the judge's reason");
	} finally {
		answerHeldReads();
		holdQuotaReads(false);
		quotaOff();
	}
});

test("a pause that comes while the release reads the quota for a held retry after a timeout holds it again: the run is not killed or sent again, and the next resume launches the retry once", async () => {
	quotaOn();
	const { target, first } = targetFixture("pause at timeout read");
	const wf = createdWorkflow("pause at timeout read run", [{ description: "first" }, { description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [prev, step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [prev.id, step.id]);
	await onStepResult(prev.id, { ok: true, result: "first done", sessionId: "s-pt" }, cfg, silent);
	assert.equal(runsOfJob(step.id).length, 1, "the step's run reached the broker");
	const old = new Date(Date.now() - 3_600_000).toISOString();
	open().prepare("UPDATE steps SET status = 'running', started_at = ?, last_progress_at = ? WHERE id = ?").run(old, old, step.id);
	const shortCfg = { ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 3_600_000, queuedTimeoutMs: 3_600_000 };
	pauseTarget(target.id);
	expireStale(shortCfg, silent);
	await until(() => heldOf(target.id, wf).length > 0);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]], "the retry after the timeout is held");
	assert.equal(getStep(step.id)?.retryCount, 0, "its count is given back while it is held");
	const kills = aborts;
	const before = heldSnapshot(target.id);
	try {
		await resumeAtReading(target.id);
		assert.equal(pauseTarget(target.id).paused, true, "paused while the retry's launch reads the quota");
		answerHeldReads();
		holdQuotaReads(false);
		await sleep(300);
		assert.equal(runsOfJob(step.id).length, 1, "the retry was not sent under the pause");
		assert.equal(aborts, kills, "the timed-out run was not killed again");
		assert.equal(getStep(step.id)?.retryCount, 0, "its count was not taken under the pause");
		assert.equal(heldSnapshot(target.id), before, "held in its place, with the same replay data");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		assert.equal(resume(target.id), true);
		await until(() => runsOfJob(step.id).length === 2);
		await releasedOf(target.id);
		await sleep(150);
		assert.equal(runsOfJob(step.id).length, 2, "launched once by the next resume");
		assert.equal(aborts, kills, "not killed again by the resume");
		assert.equal(getStep(step.id)?.retryCount, 1, "counted once in all");
		const retry = dispatches.filter((d) => d.jobId === step.id).pop();
		assert.ok(retry?.input.includes("timed out before finishing"), "the retry carries the timeout");
	} finally {
		answerHeldReads();
		holdQuotaReads(false);
		quotaOff();
	}
});

test("a pause that comes while the release reads the quota for a held on-success agent holds it again, and the next resume runs the agent once", async () => {
	quotaOn();
	const { target, first } = targetFixture("pause at branch read");
	const wf = createdWorkflow("pause at branch read run", [
		{ description: "first" },
		{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } },
	], first.id);
	const [prev, command] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [prev.id, command.id]);
	await onStepResult(prev.id, { ok: true, result: "first done", sessionId: "s-pb" }, cfg, silent);
	pauseTarget(target.id);
	await until(() => heldOf(target.id, wf).length === 1);
	assert.deepEqual(heldOf(target.id, wf), [[command.id, "branch"]], "the on-success agent is held");
	const before = heldSnapshot(target.id);
	try {
		await resumeAtReading(target.id);
		assert.equal(pauseTarget(target.id).paused, true, "paused while the agent's launch reads the quota");
		answerHeldReads();
		holdQuotaReads(false);
		await sleep(300);
		assert.equal(runsOfJob(command.id).length, 0, "the agent was not sent under the pause");
		assert.equal(heldSnapshot(target.id), before, "held in its place, with the same replay data");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		assert.equal(resume(target.id), true);
		await until(() => runsOfJob(command.id).length === 1);
		await releasedOf(target.id);
		await sleep(150);
		assert.equal(runsOfJob(command.id).length, 1, "run once by the next resume");
		const agent = dispatches.filter((d) => d.jobId === command.id).pop();
		assert.ok(agent?.input.includes("summarize the run"), "with its task");
	} finally {
		answerHeldReads();
		holdQuotaReads(false);
		quotaOff();
	}
});

test("a pause that comes while the release reads the quota for a held new recovery holds it again: no row, no count, nothing sent; the next resume starts it once", async () => {
	quotaOn();
	const { target, wf, step, judged, before } = await newRecoveryHeldBy("pause at recovery read");
	try {
		await resumeAtReading(target.id);
		assert.equal(pauseTarget(target.id).paused, true, "paused while the recovery's launch reads the quota");
		answerHeldReads();
		holdQuotaReads(false);
		await sleep(300);
		assert.equal(listRecoveries(wf).length, 0, "no recovery row under the pause");
		assert.equal(getStep(step.id)?.recoveryCount, 0, "no recovery count was taken under the pause");
		assert.equal(runsOf(wf), judged, "nothing was sent under the pause");
		assert.equal(heldSnapshot(target.id), before, "held in its place, with the same replay data");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "nothing runs under the pause");

		assert.equal(resume(target.id), true);
		await until(() => listRecoveries(wf).length === 1 && runsOf(wf) === judged + 1);
		await releasedOf(target.id);
		assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once in all");
		assert.equal(listRecoveries(wf).length, 1, "one recovery run");
	} finally {
		answerHeldReads();
		holdQuotaReads(false);
		quotaOff();
	}
});

test("a pause that comes while the broker takes the request of a held new recovery leaves it in flight: pausing shows it running, and it leaves the held list", async () => {
	const { target, wf, step, judged } = await newRecoveryHeldBy("pause in flight new recovery");
	let fired = false;
	brokerHooks.onDispatch = (jobId) => {
		if (!fired && listRecoveries(wf).some((r) => r.id === jobId)) {
			fired = true;
			pauseTarget(target.id);
		}
	};
	try {
		assert.equal(resume(target.id), true);
		await until(() => fired && runsOf(wf) === judged + 1);
		await sleep(200);
		const [rec] = listRecoveries(wf);
		assert.equal(runsOfJob(rec.id).length, 1, "the recovery reached the broker once");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "pausing", "it is in flight: the pause is pausing");
		assert.deepEqual(pauseOf(getTarget(target.id)!)?.running.map((r) => [r.stepId, r.kind]), [[step.id, "recovery"]], "and it is what runs");
		assert.deepEqual(listHeldOperations(target.id).filter((h) => h.workflowId === wf), [], "it left the held list");
		assert.equal(getStep(step.id)?.recoveryCount, 1, "its count went up once, with the launch");
		assert.equal(listRecoveries(wf).length, 1, "one recovery run");
	} finally {
		brokerHooks.onDispatch = null;
	}
});

test("a pause that comes while the broker takes the relaunch of a held queued recovery leaves it in flight: pausing shows it running, and it leaves the held list", async () => {
	const { target, wf, step, rec } = await queuedRecoveryHeldBy("pause in flight queued recovery");
	let armed = false;
	let fired = false;
	brokerHooks.onDispatch = (jobId) => {
		if (armed && !fired && jobId === rec.id) {
			fired = true;
			pauseTarget(target.id);
		}
	};
	try {
		armed = true;
		assert.equal(resume(target.id), true);
		await until(() => fired && runsOfJob(rec.id).length === 2);
		await sleep(200);
		assert.equal(runsOfJob(rec.id).length, 2, "the relaunch reached the broker once");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "pausing", "it is in flight: the pause is pausing");
		assert.deepEqual(pauseOf(getTarget(target.id)!)?.running.map((r) => [r.stepId, r.kind]), [[step.id, "recovery"]], "and it is what runs");
		assert.deepEqual(listHeldOperations(target.id).filter((h) => h.workflowId === wf), [], "it left the held list");
		assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once in all");
		assert.equal(listRecoveries(wf).length, 1, "the same recovery");
	} finally {
		brokerHooks.onDispatch = null;
	}
});

/** Five quick turns of pause and resume, with a judge, a retry, a turn and an on-success agent held in that order. */
function fourKindsHeld(name: string) {
	return (async () => {
		const { target, first } = targetFixture(name);
		const a = createdWorkflow(`${name} judged`, [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
		const b = insertedWorkflow(`${name} retried`, [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
		const c = createdWorkflow(`${name} turn`, [{ description: "first" }, { description: "second" }], first.id);
		const d = commandWorkflow(`${name} branch`, [{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } }], first.id);
		const [aStep] = listSteps(a);
		const [bStep] = listSteps(b);
		const [c1, c2] = listSteps(c);
		const [dStep] = listSteps(d);
		await startWorkflow(a, cfg, silent, [aStep.id]);
		await startWorkflow(b, cfg, silent, [bStep.id]);
		await startWorkflow(c, cfg, silent, [c1.id, c2.id]);
		await startWorkflow(d, cfg, silent, [dStep.id]);
		// B's exec run is answered before the pause: its judge is dispatched, and the judge's rejection comes under it.
		await onStepResult(bStep.id, { ok: true, result: "a file", sessionId: "s-qt-b" }, cfg, silent);
		pauseTarget(target.id);
		await onStepResult(aStep.id, { ok: true, result: "file written", sessionId: "s-qt-a" }, cfg, silent);
		await onStepResult(bStep.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-qt-b" }, cfg, silent);
		await onStepResult(c1.id, { ok: true, result: "first done", sessionId: "s-qt-c" }, cfg, silent);
		await until(() => heldOf(target.id, d).length === 1);
		assert.deepEqual(listHeldOperations(target.id).map((h) => h.kind), ["judge", "retry", "exec", "branch"], "four kinds held, in order");
		return { target, a, b, c, d, aStep, bStep, c2, dStep };
	})();
}

/** The counts the four held kinds must end with: each launched once, in the counts of its own kind. */
function assertFourKindsLaunchedOnce(f: Awaited<ReturnType<typeof fourKindsHeld>>) {
	assert.equal(runsOfJob(f.aStep.id).length, 2, "the judge: its exec run and the judge, no more");
	assert.equal(runsOfJob(f.bStep.id).length, 3, "the retry: its exec run, its judge and the retry, no more");
	assert.equal(getStep(f.bStep.id)?.retryCount, 1, "the retry counted once");
	assert.equal(runsOfJob(f.c2.id).length, 1, "the turn: once");
	assert.equal(runsOfJob(f.dStep.id).length, 1, "the on-success agent: once");
	assert.deepEqual(listHeldOperations(f.target.id), [], "nothing is left held");
	assert.equal(getTarget(f.target.id)?.pausedAt, null, "pause is null");
}

test("five quick turns of pause and resume, with four kinds held, launch each exactly once and leave nothing behind", async () => {
	const f = await fourKindsHeld("quick turns");
	for (let i = 0; i < 5; i++) {
		pauseTarget(f.target.id);
		resume(f.target.id);
	}
	await releasedOf(f.target.id);
	await whenTargetWakesIdle();
	await sleep(200);
	assertFourKindsLaunchedOnce(f);
});

test("five turns of pause and resume with gaps between them, with four kinds held, launch each exactly once and leave nothing behind", async () => {
	const f = await fourKindsHeld("slow turns");
	for (let i = 0; i < 5; i++) {
		pauseTarget(f.target.id);
		await sleep(3);
		resume(f.target.id);
		await sleep(3);
	}
	await releasedOf(f.target.id);
	await whenTargetWakesIdle();
	await sleep(200);
	assertFourKindsLaunchedOnce(f);
});

// --- the routes: requests at the same time, and the callbacks of a stopped run --------------------

const httpServer = createServer(cfg, () => {});
await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
httpServer.unref();
const httpAddress = httpServer.address();
if (!httpAddress || typeof httpAddress === "string") throw new Error("the server did not bind a port");
const httpBase = `http://127.0.0.1:${httpAddress.port}`;

/** One request to the hub's API: the admin token for the Target routes, or a per-step token in the query. */
async function api(method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
	const headers: Record<string, string> = { authorization: `Bearer ${cfg.adminToken}` };
	if (body !== undefined) headers["content-type"] = "application/json";
	const res = await fetch(`${httpBase}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await res.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { status: res.status, json };
}


/** A queued run of a step on a Target's milestone: its broker has it, and nothing has started it yet. */
async function queuedRunInTarget(name: string) {
	const { target, first } = targetFixture(name);
	const wf = insertedWorkflow(`${name} run`, [{ description: "write the file" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await until(() => getStep(step.id)?.status === "queued");
	return { target, wf, step };
}

test("pause and resume requests that arrive at the same time, several times over, launch each held operation exactly once", async () => {
	const f = await fourKindsHeld("concurrent requests");
	const requests: Promise<{ status: number; json: any }>[] = [];
	for (let i = 0; i < 5; i++) {
		requests.push(api("POST", `/api/targets/${f.target.id}/pause`));
		requests.push(api("POST", `/api/targets/${f.target.id}/resume`));
	}
	const answers = await Promise.all(requests);
	for (const answer of answers) assert.equal(answer.status, 200, JSON.stringify(answer.json));
	// Whichever request came last, the Target ends resumed: resume it if it was left paused.
	const after = getTarget(f.target.id);
	if (after?.pausedAt !== null && after?.resumedAt === null) await api("POST", `/api/targets/${f.target.id}/resume`);
	await releasedOf(f.target.id);
	await whenTargetWakesIdle();
	await sleep(200);
	assertFourKindsLaunchedOnce(f);
});

test("a run its pre-start check stopped, which starts anyway before its operation is launched again, is followed, and leaves nothing held", async () => {
	const { target, wf, step } = await queuedRunInTarget("late started");
	pauseTarget(target.id);
	const token = getStep(step.id)?.callbackToken ?? "";
	assert.deepEqual(await preflightStep(step.id, token, silent), { proceed: false, reason: "target_paused" });
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "exec"]], "its operation is held");

	// The broker started the run anyway: its started callback, with the token of that run, arrives.
	const started = await api("POST", `/api/steps/${step.id}/started?token=${token}`);
	assert.equal(started.status, 200);
	assert.equal(getStep(step.id)?.status, "running", "the run is followed");
	assert.deepEqual(listHeldOperations(target.id), [], "its hold is dropped");

	// Its result callback, with the same token, finishes the run.
	const result = await api("POST", `/api/steps/${step.id}/result?token=${token}`, { ok: true, result: "file written", sessionId: "s-late-1" });
	assert.equal(result.status, 200);
	assert.equal(getStep(step.id)?.status, "done");
	assert.equal(getStep(step.id)?.result, "file written");

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await sleep(100);
	assert.equal(runsOfJob(step.id).length, 1, "the run ran once: nothing was launched again");
});

test("after the new launch of an operation its pre-start check stopped, the callbacks of the old run change nothing", async () => {
	const { target, wf, step } = await queuedRunInTarget("late relaunch");
	pauseTarget(target.id);
	const oldToken = getStep(step.id)?.callbackToken ?? "";
	assert.deepEqual(await preflightStep(step.id, oldToken, silent), { proceed: false, reason: "target_paused" });
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "exec"]]);
	const runsBefore = runsOfJob(step.id).length;

	// The resume launches the held run again: a new run, with a new token.
	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(step.id).length === runsBefore + 1);
	await releasedOf(target.id);
	const newToken = getStep(step.id)?.callbackToken ?? "";
	assert.notEqual(newToken, oldToken, "the new run has its own token");
	const status = getStep(step.id)?.status;

	// The old run's callbacks are refused, and change nothing.
	const oldStarted = await api("POST", `/api/steps/${step.id}/started?token=${oldToken}`);
	assert.equal(oldStarted.status, 401, "the old run's started callback is refused");
	const oldResult = await api("POST", `/api/steps/${step.id}/result?token=${oldToken}`, { ok: true, result: "an old answer", sessionId: "s-old" });
	assert.equal(oldResult.status, 401, "the old run's result callback is refused");
	assert.equal(getStep(step.id)?.status, status, "the new run's state is as it was");
	assert.equal(getStep(step.id)?.result, null, "no result was stored");
	assert.notEqual(getStep(step.id)?.sessionId, "s-old", "no session was stored");

	// The new run's pre-start check proceeds, and its own callbacks finish it.
	assert.deepEqual(await preflightStep(step.id, newToken, silent), { proceed: true });
	assert.equal((await api("POST", `/api/steps/${step.id}/started?token=${newToken}`)).status, 200);
	assert.equal((await api("POST", `/api/steps/${step.id}/result?token=${newToken}`, { ok: true, result: "the new answer", sessionId: "s-new" })).status, 200);
	assert.equal(getStep(step.id)?.status, "done");
	assert.equal(getStep(step.id)?.result, "the new answer");
	assert.equal(runsOfJob(step.id).length, runsBefore + 1, "the new run ran once");
});

/**
 * The boot after a stop while a Target resumes, and the broker that does not answer (P7; docs/targets.md "Resuming a
 * Target"). Each moment of a stop is a stored state; the boot (its repairs before the server takes requests, the
 * releases once it listens, the wakes after them) runs on it, and the broker answers or not, as the test says.
 *
 * Same harness as target-resume-wakes.test.ts (the fixtures, the held rows, the wakes), with the broker replaced.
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
// --- the fake broker: every accepted dispatch by its job id, and its health, which a test can make not answer ----

/** Every run the broker accepted, in order: the job, its prompt and the session it was sent to. */
const dispatches: { path: string; jobId: string; input: string; sessionId: string | null }[] = [];
/** Runs while the broker accepts a dispatch (before it answers): a test can change the broker there. */
const brokerHooks: { onDispatch: ((jobId: string) => void) | null } = { onDispatch: null };
/**
 * What the broker answers: `down` answers its health question and its dispatches with 503 (it does not answer);
 * `refuseDispatches` refuses the dispatches only. `healthHits` counts the health questions it was asked.
 */
const brokerState = { down: false, refuseDispatches: false, healthHits: 0 };
/** The kills the broker received. */
let aborts = 0;
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		if (req.method === "GET" && req.url === "/health") {
			brokerState.healthHits++;
			if (brokerState.down) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "down" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, hooks: [] }));
			return;
		}
		if ((req.url ?? "").endsWith("/abort")) {
			aborts++;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ result: "killed", signal: "SIGTERM" }));
			return;
		}
		let body: { jobId?: unknown; input?: unknown } = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as typeof body;
		} catch {
			body = {};
		}
		const refused = brokerState.down || brokerState.refuseDispatches;
		const jobId = typeof body.jobId === "string" ? body.jobId : "";
		if (!refused) {
			const sessionHeader = req.headers.sessionid;
			dispatches.push({
				path: req.url ?? "",
				jobId,
				input: typeof body.input === "string" ? body.input : "",
				sessionId: typeof sessionHeader === "string" ? sessionHeader : null,
			});
			brokerHooks.onDispatch?.(jobId);
		}
		res.writeHead(refused ? 503 : 200, { "content-type": "application/json" });
		res.end(JSON.stringify(refused ? { error: "not answering" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerAddress = broker.address();
if (!brokerAddress || typeof brokerAddress === "string") throw new Error("fake broker did not bind a port");
const hookBase = `http://127.0.0.1:${brokerAddress.port}/hook`;
// The awb config names the fake broker, so every hook (also the ones createWorkflow writes) goes to it.
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerAddress.port, hooks: {} }));
broker.unref();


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

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);
// Reporting on for the whole file: the report queue is where the tests read what was stored.
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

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


// --- the boot on a stored state, and the broker that does not answer ----------------------------------------

const boot = await import("./workflow.ts");
const store = await import("./targets-store.ts");
const { writeStepRunRecord, hashRunToken } = await import("./quota-preflight.ts");
const { rotateStepCallbackToken, markStepQueued } = await import("./db.ts");
const shared = await import("./boot.ts");
const { clearQuotaWait, listActiveQuotaWaits } = await import("./quota-wait.ts");

const httpServer = createServer(cfg, () => {});
await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
httpServer.unref();
const httpBase = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;

/** The release's waits are a few seconds in the product; the tests try again every 100 ms. */
boot._releaseRetryImpl.intervalMs = 100;
quotaOff();

/** Each test starts with the broker up, no release waiting, and no held work left by a test before it. */
function freshStart(): void {
	brokerState.down = false;
	brokerState.refuseDispatches = false;
	brokerHooks.onDispatch = null;
	boot.stopTargetReleaseTimers();
	// A quota wait a test before left is over: the re-arm of the next boot must find only what its own test made.
	for (const wait of listActiveQuotaWaits()) clearQuotaWait(wait.id, "cancelled");
	for (const targetId of store.listResumingTargetIds()) {
		for (const held of store.listHeldOperations(targetId)) store.dropHeldOperation(held.id);
	}
	store.settleResumedTargets();
}

/** A callback of a run, as awb sends it, with the run's token (the step's stored one). */
async function resultCallback(stepId: string, token: string, result: string): Promise<number> {
	const res = await fetch(`${httpBase}/api/steps/${stepId}/result?token=${token}`, {
		method: "POST",
		headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" },
		body: JSON.stringify({ ok: true, result, sessionId: "s-boot" }),
	});
	return res.status;
}

/** The held operations of a Target as the release launches them: ids, steps, kinds and replay data, in order. */
const heldSnap = (targetId: string): string =>
	JSON.stringify(store.listHeldOperations(targetId).map((h) => [h.id, h.workflowId, h.stepId, h.kind, h.replay]));

/** The boot's repairs, before the server takes requests: the same function the daemon calls (boot.ts). */
function bootRepairs() {
	return shared.runRestartRepairs(silent);
}

/** The boot once the server listens: the same function the daemon calls (boot.ts). Returns how many releases started. */
async function bootListen(): Promise<number> {
	return (await shared.runAfterListen(cfg, silent)).released;
}


/** A Target paused, with `count` workflows each holding a turn (their first step), in that order. */
function pausedWithTurns(name: string, count: number) {
	const { target, first } = targetFixture(name);
	pauseTarget(target.id);
	const turns: { wf: string; step: string }[] = [];
	return { target, first, turns, hold: async () => {
		for (let i = 0; i < count; i++) {
			const wf = createdWorkflow(`${name} turn ${i}`, [{ description: `turn ${i}` }], first.id);
			const [step] = listSteps(wf);
			await startWorkflow(wf, cfg, silent, [step.id]);
			turns.push({ wf, step: step.id });
		}
	} };
}

/** A dispatch as it leaves a step before its request: the token rotated and the run record written, nothing else. */
function dispatchRecordWritten(stepId: string): string {
	const token = rotateStepCallbackToken(stepId) ?? "";
	writeStepRunRecord(stepId, {
		tokenHash: hashRunToken(token),
		operation: { kind: "exec", phase: "exec", manual: false, branch: null },
		replay: { mode: "exec", resumeSession: null, retryReason: null, timedOut: false, manual: false, branchTask: null, recovery: null, recoveryId: null, stepStatus: "pending", workflowStatus: null, retryReleased: false, cut: null },
		undo: { deliveredReports: [], interrupted: false, compaction: null },
		preflight: false,
		dispatchedAt: new Date().toISOString(),
		started: false,
		deferredWaitId: null,
		startedAnyway: false,
	} as never);
	return token;
}

/** The row of a workflow's held operation (exactly one). */
function rowOf(targetId: string, wf: string) {
	const rows = store.listHeldOperations(targetId).filter((h) => h.workflowId === wf);
	assert.equal(rows.length, 1, "exactly one operation is held for this workflow");
	return rows[0];
}

test("a stop before the resume is stored: the Target is still paused, with the same held operations, and nothing is launched", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("boot before resume", 1);
	await hold();
	const before = heldSnap(target.id);
	bootRepairs();
	assert.equal(await bootListen(), 0, "no release starts: nothing is resuming");
	await sleep(200);
	assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "still paused");
	assert.equal(heldSnap(target.id), before, "the same held operations, with the same replay data");
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 0, "nothing was sent");
});

test("a stop after the resume is stored, before anything was launched: the release goes on once the server listens, and a second boot changes nothing", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("boot after resume", 2);
	await hold();
	assert.equal(resumeTarget(target.id, silent).resumed, true, "the resume is stored");
	bootRepairs();
	assert.equal(getTarget(target.id)?.resumedAt !== null, true);
	assert.equal(dispatches.filter((d) => turns.some((t) => t.step === d.jobId)).length, 0, "nothing launched before the server listens");
	assert.equal(await bootListen(), 1, "the release starts once the server listens");
	await until(() => turns.every((t) => dispatches.some((d) => d.jobId === t.step)));
	await releasedOf(target.id);
	assert.deepEqual(turns.map((t) => dispatches.filter((d) => d.jobId === t.step).length), [1, 1], "each turn launched once, in the held order");
	assert.deepEqual(dispatches.filter((d) => turns.some((t) => t.step === d.jobId)).map((d) => d.jobId), turns.map((t) => t.step), "in the held order");
	// The second boot changes nothing more.
	bootRepairs();
	await bootListen();
	await sleep(200);
	assert.deepEqual(turns.map((t) => dispatches.filter((d) => d.jobId === t.step).length), [1, 1], "the second boot launched nothing");
	assert.equal(getTarget(target.id)?.pausedAt, null, "pause is null");
	assert.deepEqual(store.listHeldOperations(target.id), [], "nothing is left held");
});

test("a stop between two operations: the first left the list (sent and accepted), the second is launched once by the boot, and the first is not sent again", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("boot between", 2);
	await hold();
	// The state the first operation leaves when its launch was accepted: its request was marked and sent, its step is
	// `queued`, its row is gone. The broker received it before the stop (not in this process's records).
	const firstRow = rowOf(target.id, turns[0].wf);
	const firstToken = dispatchRecordWritten(turns[0].step);
	store.patchHeldReplay(firstRow.id, { requestSent: turns[0].step });
	markStepQueued(turns[0].step, false);
	store.dropHeldOperation(firstRow.id);
	assert.equal(getStep(turns[0].step)?.status, "queued", "the first step is in flight");
	assert.equal(getStep(turns[0].step)?.callbackToken, firstToken, "with the token it was sent with");
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	bootRepairs();
	await bootListen();
	await until(() => dispatches.some((d) => d.jobId === turns[1].step));
	await releasedOf(target.id);
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 0, "the first is not sent again");
	assert.equal(dispatches.filter((d) => d.jobId === turns[1].step).length, 1, "the second is launched once");
	assert.equal(getStep(turns[0].step)?.status, "queued", "the first still waits for its callbacks");
});

test("a stop after the operation was taken and before its request was sent: the boot launches it once", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("boot taken", 1);
	await hold();
	// The row is taken, the token rotated and the run record written, but the request was never marked as sent.
	dispatchRecordWritten(turns[0].step);
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	bootRepairs();
	assert.equal(rowOf(target.id, turns[0].wf).replay && (rowOf(target.id, turns[0].wf).replay as { requestSent?: unknown }).requestSent, undefined, "not marked as sent");
	await bootListen();
	await until(() => dispatches.some((d) => d.jobId === turns[0].step));
	await releasedOf(target.id);
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 1, "launched once");
});

test("a stop after the request was sent and before the hub knew the answer: the boot follows the run, never sends it again, and its result after the boot settles it", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("boot sent", 1);
	await hold();
	const token = dispatchRecordWritten(turns[0].step);
	store.patchHeldReplay(rowOf(target.id, turns[0].wf).id, { requestSent: turns[0].step });
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	bootRepairs();
	assert.deepEqual(store.listHeldOperations(target.id), [], "its row leaves the list: it was launched");
	assert.equal(getStep(turns[0].step)?.status, "queued", "its step is in flight");
	await bootListen();
	await sleep(200);
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 0, "never sent again");
	assert.equal(getStep(turns[0].step)?.callbackToken, token, "the stored token is the one it was sent with");
	assert.equal(await resultCallback(turns[0].step, token, "the answer after the boot"), 200, "its result, after the boot, is accepted");
	assert.equal(getStep(turns[0].step)?.status, "done", "and settles it");
	assert.equal(getTarget(target.id)?.pausedAt, null, "pause is null");
});

test("a stop after the answer and before the row left the list: the row is followed and dropped, nothing is sent, and the result settles it", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("boot answered", 1);
	await hold();
	const token = dispatchRecordWritten(turns[0].step);
	store.patchHeldReplay(rowOf(target.id, turns[0].wf).id, { requestSent: turns[0].step });
	markStepQueued(turns[0].step, false);
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	bootRepairs();
	assert.deepEqual(store.listHeldOperations(target.id), [], "the row is dropped");
	await bootListen();
	await sleep(200);
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 0, "nothing is sent again");
	assert.equal(await resultCallback(turns[0].step, token, "answered before the stop"), 200);
	assert.equal(getStep(turns[0].step)?.status, "done");
});

test("a stop before and between the wakes: the wakes queued meanwhile go out after the release, once each, and a second boot sends none again", async () => {
	freshStart();
	const { target, first } = targetFixture("boot wakes");
	const planner = insertedWorkflow("boot wakes planner", [{ description: "plan one" }, { description: "plan two" }]);
	setTargetPlanner(target.id, planner);
	const [p1, p2] = listSteps(planner);
	await startWorkflow(planner, cfg, silent, [p1.id, p2.id]);
	pauseTarget(target.id);
	await onStepResult(p1.id, { ok: true, result: "plan one done", sessionId: "s-boot-wakes" }, cfg, silent);
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "the first note across the stop" }));
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "the second note across the stop" }));
	assert.equal(listTargetWakes(target.id, "pending").length, 2, "the two wakes wait during the pause");
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	bootRepairs();
	await bootListen();
	await releasedOf(target.id);
	await whenTargetWakesIdle();
	assert.equal(dispatches.filter((d) => d.jobId === p2.id).length, 1, "the planner's held step launched once");
	const wakes = wakeStepsOf(planner).map((w) => w.description);
	assert.equal(wakes.length, 2, "each wake reached the planner once");
	assert.ok(wakes[0].includes("the first note across the stop") && wakes[1].includes("the second note across the stop"), "in their order");
	bootRepairs();
	await bootListen();
	await whenTargetWakesIdle();
	assert.equal(wakeStepsOf(planner).length, 2, "a second boot sends no wake again");
	void first;
});

test("a stop during a pause again: the Target is paused, its held operations are unchanged, and the boot launches nothing", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("boot pause again", 1);
	await hold();
	const before = heldSnap(target.id);
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	assert.equal(pauseTarget(target.id).paused, true, "paused again before the boot");
	bootRepairs();
	assert.equal(await bootListen(), 0, "no release starts for a paused Target");
	await sleep(200);
	assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused");
	assert.equal(heldSnap(target.id), before, "the same held operations");
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 0, "nothing sent");
});

test("a held retry is not cleared, and its workflow is not put in paused, by the boot's repairs", async () => {
	freshStart();
	const { target, first } = targetFixture("boot held retry");
	const wf = createdWorkflow("boot held retry run", [{ description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "a file", sessionId: "s-boot-retry" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-boot-retry" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "the retry is held");
	const before = heldSnap(target.id);
	const statusBefore = getWorkflow(wf)?.status;
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	bootRepairs();
	assert.equal(heldSnap(target.id), before, "the held retry is not cleared");
	assert.equal(getWorkflow(wf)?.status, statusBefore, "its workflow is not put in paused by the boot");
	assert.notEqual(getWorkflow(wf)?.status, "paused");
	assert.equal(getStep(step.id)?.retryCount, 0, "its count stays given back");
	assert.equal(getStep(step.id)?.retryAt, null, "it is not a waiting retry");
});

test("with the broker not answering at the resume: nothing is launched or failed, the detail says it waits, a pause works, and the release goes on by itself once it answers", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("broker resume", 1);
	await hold();
	brokerState.down = true;
	assert.equal(resume(target.id), true, "the resume is answered");
	await sleep(400);
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 0, "nothing is launched");
	assert.equal(getStep(turns[0].step)?.status, "pending", "nothing failed");
	assert.equal(getStep(turns[0].step)?.retryCount, 0);
	assert.equal(pauseOf(getTarget(target.id)!)?.state, "resuming", "the detail says resuming");
	assert.ok(pauseOf(getTarget(target.id)!)?.message, "with its message");
	assert.equal(pauseTarget(target.id).paused, true, "a pause works meanwhile");
	assert.equal(boot.releaseWaitMessage(target.id), null, "the pause ended the wait: no timer is left");
	await sleep(300);
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 0, "nothing launched while paused");
	brokerState.down = false;
	assert.equal(resume(target.id), true);
	await until(() => dispatches.some((d) => d.jobId === turns[0].step));
	await releasedOf(target.id);
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 1, "launched once");
});

test("with the broker not answering at the boot: nothing is launched until it answers, then the release goes on once, and no timer is left", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("broker boot", 2);
	await hold();
	assert.equal(resumeTarget(target.id, silent).resumed, true);
	brokerState.down = true;
	bootRepairs();
	assert.equal(await bootListen(), 1, "the release starts, and waits for the broker");
	await sleep(400);
	assert.equal(dispatches.filter((d) => turns.some((t) => t.step === d.jobId)).length, 0, "nothing launched");
	assert.ok(pauseOf(getTarget(target.id)!)?.message, "the detail says why it waits");
	assert.equal(getTarget(target.id)?.pausedAt !== null, true, "still resuming");
	brokerState.down = false;
	await until(() => turns.every((t) => dispatches.some((d) => d.jobId === t.step)), 5_000);
	await releasedOf(target.id);
	assert.deepEqual(turns.map((t) => dispatches.filter((d) => d.jobId === t.step).length), [1, 1], "each launched once");
	assert.equal(boot.releaseWaitMessage(target.id), null, "no wait is left");
});

test("when the broker stops answering in the middle of the release: the next operation waits, nothing fails, and it is launched once when the broker answers", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("broker middle", 2);
	await hold();
	// The broker stops answering right after the first operation was accepted.
	brokerHooks.onDispatch = (jobId) => {
		if (jobId === turns[0].step) brokerState.down = true;
	};
	try {
		assert.equal(resume(target.id), true);
		await until(() => dispatches.some((d) => d.jobId === turns[0].step));
		await sleep(400);
		assert.equal(dispatches.filter((d) => d.jobId === turns[1].step).length, 0, "the second waits: nothing is launched");
		assert.equal(getStep(turns[1].step)?.status, "pending", "nothing failed");
		assert.ok(pauseOf(getTarget(target.id)!)?.message, "the detail says resuming with its message");
		assert.equal(getStep(turns[0].step)?.status === "failed", false, "the first is not failed");
	} finally {
		brokerHooks.onDispatch = null;
		brokerState.down = false;
	}
	await until(() => dispatches.some((d) => d.jobId === turns[1].step), 5_000);
	await releasedOf(target.id);
	assert.equal(dispatches.filter((d) => d.jobId === turns[1].step).length, 1, "the second launched once, by itself");
	assert.equal(dispatches.filter((d) => d.jobId === turns[0].step).length, 1, "the first launched once");
});

test("no timer is left running when the release ends, when the Target is paused again, or when the hub stops", async () => {
	freshStart();
	const { target, turns, hold } = pausedWithTurns("broker timers", 1);
	await hold();
	brokerState.down = true;
	assert.equal(resume(target.id), true);
	await sleep(250);
	assert.ok(boot.releaseWaitMessage(target.id), "waiting: one timer for the Target");
	boot.stopTargetReleaseTimers();
	assert.equal(boot.releaseWaitMessage(target.id), null, "the hub stops: the timer is gone");
	brokerState.down = false;
	// The Target is still resuming and its timer is gone: the next start of its release (the boot's, on the next start) launches the turn once.
	boot.startTargetRelease(target.id, cfg, silent);
	await until(() => dispatches.some((d) => d.jobId === turns[0].step));
	await releasedOf(target.id);
	assert.equal(boot.releaseWaitMessage(target.id), null, "the release ended: no timer is left");
});

test("a hub with no paused and no resuming Target makes no broker question at the boot and launches nothing", async () => {
	freshStart();
	const { target, first } = targetFixture("boot nothing");
	const wf = createdWorkflow("boot nothing run", [{ description: "plain" }], first.id);
	void target;
	const [step] = listSteps(wf);
	void step;
	const hitsBefore = brokerState.healthHits;
	const repairs = bootRepairs();
	assert.deepEqual(repairs, { startAttempts: 0, failedCommands: 0, interruptedRetries: 0, followed: 0, rearmed: 0 }, "nothing to repair");
	assert.deepEqual(await shared.runAfterListen(cfg, silent), { released: 0, wakes: 0 }, "no release starts, no wake goes out");
	await sleep(150);
	assert.equal(brokerState.healthHits, hitsBefore, "no health question was asked");
	assert.deepEqual(store.listResumingTargetIds(), [], "no resuming Target");
});

test("with the broker not answering at the resume, a held new recovery is not counted and nothing fails; when the broker answers it starts once", async () => {
	freshStart();
	const { target, first } = targetFixture("broker recovery");
	const wf = createdWorkflow("broker recovery run", [{ description: "write the word hello", options: { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-broker-rec" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("it says hello"), sessionId: "s-broker-rec" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "recovery"]], "the new recovery is held");
	const stepStatus = getStep(step.id)?.status;
	const workflowStatus = getWorkflow(wf)?.status;
	brokerState.down = true;
	assert.equal(resume(target.id), true, "the resume is answered");
	await sleep(400);
	assert.equal(listRecoveries(wf).length, 0, "no recovery row was created");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "no recovery is counted");
	assert.equal(getStep(step.id)?.status, stepStatus, "the step is as it was");
	assert.equal(getWorkflow(wf)?.status, workflowStatus, "the workflow is as it was, not failed");
	assert.ok(pauseOf(getTarget(target.id)!)?.message, "the detail says it waits");
	brokerState.down = false;
	await until(() => listRecoveries(wf).length === 1 && dispatches.some((d) => d.jobId === listRecoveries(wf)[0].id), 5_000);
	await releasedOf(target.id);
	assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once");
	assert.equal(listRecoveries(wf).length, 1, "one recovery run");
});

test("the restart repairs leave a resuming Target's held work alone: a quota wait of another workflow is re-armed, and nothing else is launched, failed or changed", async () => {
	freshStart();
	const { target, first } = targetFixture("boot repairs quota");
	// Another workflow of the same Target, whose launch the quota holds: its reading is over the limit when it starts.
	const other = createdWorkflow("boot repairs other", [{ description: "other work" }], first.id);
	const [otherStep] = listSteps(other);
	quotaOn();
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 95);
	try {
		await startWorkflow(other, cfg, silent, [otherStep.id]);
	} finally {
		holdQuotaReads(false);
		quotaOff();
	}
	assert.ok(getActiveQuotaWait(other), "the other workflow's launch waits on the quota");
	// The Target's own held work: two turns, paused before they start.
	pauseTarget(target.id);
	const held: { wf: string; step: string }[] = [];
	for (let i = 0; i < 2; i++) {
		const wf = createdWorkflow(`boot repairs turn ${i}`, [{ description: `turn ${i}` }], first.id);
		const [step] = listSteps(wf);
		await startWorkflow(wf, cfg, silent, [step.id]);
		held.push({ wf, step: step.id });
	}
	assert.equal(store.listHeldOperations(target.id).length, 2, "two operations are held");
	assert.equal(resumeTarget(target.id, silent).resumed, true, "the resume is stored");
	const before = heldSnap(target.id);
	const repairs = bootRepairs();
	assert.equal(heldSnap(target.id), before, "the held work is as it was");
	assert.equal(repairs.startAttempts, 0, "no Start attempt was resolved");
	assert.equal(repairs.failedCommands, 0, "no command step was failed");
	assert.equal(repairs.interruptedRetries, 0, "no retry wait was cleared");
	assert.equal(repairs.followed, 0, "nothing was followed");
	assert.ok(repairs.rearmed >= 1, "the other workflow's quota wait is re-armed");
	assert.ok(getActiveQuotaWait(other), "and it still waits on the quota");
	assert.ok(getTarget(target.id)?.pausedAt !== null, "the Target is still resuming");
	assert.equal(dispatches.filter((d) => held.some((h) => h.step === d.jobId)).length, 0, "nothing of the held work was launched");
});

test("a held on-success agent and a held retry are not failed or changed by the restart repairs, nor by the stale sweep that runs after the boot", async () => {
	freshStart();
	const { target, first } = targetFixture("boot repairs branch");
	// A retry: its judge rejects under the pause. Its judge's run was sent before the pause.
	const judged = createdWorkflow("boot repairs retry", [{ description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [judgedStep] = listSteps(judged);
	await startWorkflow(judged, cfg, silent, [judgedStep.id]);
	await onStepResult(judgedStep.id, { ok: true, result: "a file", sessionId: "s-boot-rep" }, cfg, silent);
	// An on-success agent: a command step whose pipeline passes under the pause, so its agent is held.
	const cmd = createdWorkflow("boot repairs branch run", [{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } }], first.id);
	const [command] = listSteps(cmd);
	await startWorkflow(cmd, cfg, silent, [command.id]);
	pauseTarget(target.id);
	await onStepResult(judgedStep.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-boot-rep" }, cfg, silent);
	await until(() => heldOf(target.id, cmd).length === 1);
	assert.deepEqual(heldOf(target.id, judged), [[judgedStep.id, "retry"]], "the retry is held");
	assert.deepEqual(heldOf(target.id, cmd), [[command.id, "branch"]], "the on-success agent is held");
	const before = heldSnap(target.id);
	assert.equal(resumeTarget(target.id, silent).resumed, true, "the resume is stored");
	const repairs = bootRepairs();
	assert.equal(repairs.failedCommands, 0, "the held agent's command step is not failed by the repairs");
	assert.equal(repairs.followed, 0, "nothing is followed");
	// The stale-run sweep (the daemon runs it on its interval; here it runs once, after the boot), with timeouts every
	// step of the sweep would exceed.
	const old = new Date(Date.now() - 3_600_000).toISOString();
	open().prepare("UPDATE steps SET started_at = ?, last_progress_at = ?, queued_at = ? WHERE id IN (?, ?)").run(old, old, old, command.id, judgedStep.id);
	expireStale({ ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 1_000, queuedTimeoutMs: 1_000 }, silent);
	assert.equal(heldSnap(target.id), before, "the held work is as it was after the sweep");
	assert.notEqual(getStep(command.id)?.status, "failed", "the held agent's step is not failed by the sweep");
	assert.notEqual(getStep(judgedStep.id)?.status, "failed", "the held retry's step is not failed by the sweep");
	assert.equal(getStep(judgedStep.id)?.retryCount, 0, "the held retry's count stays given back");
	assert.ok(getTarget(target.id)?.pausedAt !== null, "the Target is still resuming");
	assert.equal(dispatches.filter((d) => d.jobId === command.id).length, 0, "the agent was not sent");
});

// --- held work of four kinds with a Start Target launch among it, and the broker at each moment of the release ---

const RETRYABLE_RUN: Spec = { description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 1 } };
const RECOVERABLE_RUN: Spec = { description: "write the word hello", options: { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } };

/**
 * A Target with four operations held, in the order the release launches them: the Start Target's launch of its
 * planner's first step (held by the pause while its quota is read), a judge's rejection (a held retry), another
 * judge's rejection (a held new recovery), and a turn started under the pause. Quota readings are at 10%.
 */
async function startTargetWithHeldWork(name: string) {
	quotaOn();
	const target = createTarget({ name, status: "active" });
	const milestone = addMilestone(target.id, { title: "First" });
	const planner = createdWorkflow(`${name} planner`, [{ description: "plan the first milestone" }]);
	setTargetPlanner(target.id, planner);
	const [plan] = listSteps(planner);
	// Before the pause: the judged runs of the retry and the recovery are with the broker, accepted.
	const retry = createdWorkflow(`${name} retry`, [RETRYABLE_RUN], milestone.id);
	const [retryStep] = listSteps(retry);
	await startWorkflow(retry, cfg, silent, [retryStep.id]);
	await onStepResult(retryStep.id, { ok: true, result: "a file", sessionId: `s-${name}-retry` }, cfg, silent);
	const rec = createdWorkflow(`${name} recovery`, [RECOVERABLE_RUN], milestone.id);
	const [recStep] = listSteps(rec);
	await startWorkflow(rec, cfg, silent, [recStep.id]);
	await onStepResult(recStep.id, { ok: true, result: "wrote hello", sessionId: `s-${name}-rec` }, cfg, silent);
	// The Start Target launch waits at its quota reading; the pause comes there, so the launch is held.
	holdQuotaReads(true);
	const starting = startTarget(target.id, cfg, silent);
	await until(() => heldReads.length === 1);
	pauseTarget(target.id);
	answerHeldReads();
	holdQuotaReads(false);
	const outcome = await starting;
	assert.equal(outcome.started, true, "the Start launch was accepted: the pause held it");
	assert.deepEqual(heldOf(target.id, planner), [[null, "exec"]], "the planner's first step is held");
	// Under the pause: the judges reject (a held retry, a held new recovery), and a turn starts.
	await onStepResult(retryStep.id, { ok: true, result: REJECT("the file is empty"), sessionId: `s-${name}-retry` }, cfg, silent);
	await onStepResult(recStep.id, { ok: true, result: REJECT("it says hello"), sessionId: `s-${name}-rec` }, cfg, silent);
	const turn = createdWorkflow(`${name} turn`, [{ description: "turn work" }], milestone.id);
	const [turnStep] = listSteps(turn);
	await startWorkflow(turn, cfg, silent, [turnStep.id]);
	assert.deepEqual(
		store.listHeldOperations(target.id).map((h) => h.workflowId),
		[planner, retry, rec, turn],
		"four operations are held, in order",
	);
	return { target: target.id, milestone: milestone.id, planner, plan: plan.id, retry, retryStep: retryStep.id, rec, recStep: recStep.id, turn, turnStep: turnStep.id };
}
type HeldWork = Awaited<ReturnType<typeof startTargetWithHeldWork>>;

/** The statuses of the held work's steps and workflows: a stop or a broker that does not answer changes none of them. */
function statusesOf(f: HeldWork) {
	return {
		plan: getStep(f.plan)?.status,
		retry: getStep(f.retryStep)?.status,
		rec: getStep(f.recStep)?.status,
		turn: getStep(f.turnStep)?.status,
		planner: getWorkflow(f.planner)?.status,
		retryWorkflow: getWorkflow(f.retry)?.status,
		recWorkflow: getWorkflow(f.rec)?.status,
		turnWorkflow: getWorkflow(f.turn)?.status,
	};
}

/** The ids of a workflow's recovery runs. */
const recoveryIdsOf = (workflowId: string): string[] => listRecoveries(workflowId).map((r) => r.id);

/** The jobs of the held work, in the order the release launches them (a new recovery's job exists once it is launched). */
function heldJobs(f: HeldWork): string[] {
	return [f.plan, f.retryStep, ...recoveryIdsOf(f.rec), f.turnStep];
}

/** The runs the broker received for the held work, in order. */
function heldDispatchOrder(f: HeldWork, since: number): string[] {
	const jobs = heldJobs(f);
	return dispatches.slice(since).filter((d) => jobs.includes(d.jobId)).map((d) => d.jobId);
}

/** Whether every held job has reached the broker (the release has launched all of it). */
function everyHeldJobSent(f: HeldWork, since: number): boolean {
	const jobs = heldJobs(f);
	return jobs.length === 4 && jobs.every((job) => dispatches.slice(since).some((d) => d.jobId === job));
}

/** The counts the release must end with: each retry and recovery counted once, the others not counted. */
function assertCountsAfterRelease(f: HeldWork): void {
	assert.equal(getStep(f.retryStep)?.retryCount, 1, "the retry counted once");
	assert.equal(getStep(f.recStep)?.recoveryCount, 1, "the recovery counted once");
	assert.equal(listRecoveries(f.rec).length, 1, "one recovery run");
	assert.equal(getStep(f.plan)?.retryCount, 0, "the planner's launch is not a retry");
	assert.equal(getStep(f.turnStep)?.retryCount, 0, "the turn is not a retry");
}

/** The wake reached the planner once, after its held step (the planner's own step comes first in its list). */
function assertWakeFollowsHeldStep(f: HeldWork): void {
	const wakes = wakeStepsOf(f.planner);
	assert.equal(wakes.length, 1, "the wake reached the planner once");
	const order = listSteps(f.planner).map((step) => step.id);
	assert.ok(order.indexOf(wakes[0].id) > order.indexOf(f.plan), "the wake follows the planner's held step");
	assert.equal(listTargetWakes(f.target, "pending").length, 0, "nothing is left queued");
}

test("with the broker not answering at the resume: nothing is launched, no step, workflow or Start attempt fails, no retry or recovery is counted, the detail says resuming with its message, a pause works, and the release goes on once the broker answers", async () => {
	freshStart();
	const f = await startTargetWithHeldWork("m1");
	const mark = dispatches.length;
	const before = statusesOf(f);
	brokerState.down = true;
	assert.equal(resume(f.target), true, "the resume is answered");
	await sleep(400);
	assert.equal(heldDispatchOrder(f, mark).length, 0, "nothing is launched");
	assert.deepEqual(statusesOf(f), before, "no step or workflow fails or changes");
	assert.equal(getStep(f.retryStep)?.retryCount, 0, "no retry is counted");
	assert.equal(getStep(f.recStep)?.recoveryCount, 0, "no recovery is counted");
	assert.equal(listRecoveries(f.rec).length, 0, "no recovery run exists");
	assert.equal(store.startAttemptOf(f.target), null, "the Start attempt is accepted: nothing of it is failed");
	const state = pauseOf(getTarget(f.target)!);
	assert.equal(state?.state, "resuming", "the detail says resuming");
	assert.equal(typeof state?.message, "string", "with its message");
	assert.equal(pauseTarget(f.target).paused, true, "a pause works meanwhile");
	assert.equal(boot.releaseWaitMessage(f.target), null, "the pause ended the wait: no timer is left");
	await sleep(300);
	assert.equal(heldDispatchOrder(f, mark).length, 0, "nothing is launched while paused");
	brokerState.down = false;
	assert.equal(resume(f.target), true, "the resume is stored again");
	await until(() => everyHeldJobSent(f, mark), 5_000);
	await releasedOf(f.target);
	assert.deepEqual(heldDispatchOrder(f, mark), heldJobs(f), "each launched once, in the held order");
	assert.equal(heldDispatchOrder(f, mark).length, 4, "four launches, one each");
	assertCountsAfterRelease(f);
	assert.equal(boot.releaseWaitMessage(f.target), null, "no wait is left once the release ended");
});

test("a stop before the release, with the broker not answering at the boot: the boot resolves the stored Start attempt as accepted and changes nothing else; the release waits with its message, then goes on once, in order; the wake follows the held step; a second boot changes nothing more", async () => {
	freshStart();
	const f = await startTargetWithHeldWork("m2");
	const mark = dispatches.length;
	// The wake queued during the pause: it waits for the release.
	queueOperatorNoteWake(f.target, addTargetLog(f.target, { kind: "operator", message: "a note across the stop" }));
	assert.equal(listTargetWakes(f.target, "pending").length, 1, "the wake waits during the pause");
	// The stop came after the planner's launch was held and before its Start attempt was cleared: the attempt is still stored.
	store.beginStartAttempt(f.target, { stepIds: [f.plan], preStatus: "draft" } as never, f.plan);
	assert.equal(store.startAttemptOf(f.target)?.phase, "starting", "the Start attempt is stored as starting");
	assert.equal(resumeTarget(f.target, silent).resumed, true, "the resume is stored");
	const held = heldSnap(f.target);
	const before = statusesOf(f);
	brokerState.down = true;
	const repairs = bootRepairs();
	// The pause held the launch, so the stored attempt is accepted (launched), not failed or rolled back.
	assert.equal(store.startAttemptOf(f.target)?.phase, "launched", "the stored Start attempt is resolved as launched");
	assert.equal(store.startAttemptOf(f.target)?.cause, null, "with no failure recorded");
	assert.equal(repairs.failedCommands, 0, "no command step is failed");
	assert.equal(repairs.interruptedRetries, 0, "no retry wait is cleared");
	assert.equal(repairs.followed, 0, "nothing is followed");
	assert.equal(repairs.rearmed, 0, "no quota wait is re-armed");
	assert.equal(heldSnap(f.target), held, "the held work is as it was");
	assert.deepEqual(statusesOf(f), before, "no step or workflow changed");
	assert.equal(await bootListen(), 1, "the release starts once the server listens, and waits for the broker");
	await sleep(400);
	assert.equal(heldDispatchOrder(f, mark).length, 0, "nothing is launched while the broker does not answer");
	assert.equal(getStep(f.retryStep)?.retryCount, 0, "no retry is counted");
	assert.equal(listRecoveries(f.rec).length, 0, "no recovery is counted");
	assert.equal(typeof pauseOf(getTarget(f.target)!)?.message, "string", "the detail says why it waits");
	assert.equal(wakeStepsOf(f.planner).length, 0, "the wake waits for the release");
	brokerState.down = false;
	await until(() => everyHeldJobSent(f, mark), 5_000);
	await releasedOf(f.target);
	assert.deepEqual(heldDispatchOrder(f, mark), heldJobs(f), "each launched once, in the held order");
	assertCountsAfterRelease(f);
	await whenTargetWakesIdle();
	assertWakeFollowsHeldStep(f);
	// A second boot changes nothing more.
	const sent = dispatches.length;
	const second = bootRepairs();
	assert.equal(second.startAttempts + second.followed + second.failedCommands + second.interruptedRetries + second.rearmed, 0, "the second boot repairs nothing");
	assert.equal(await bootListen(), 0, "no release starts again");
	await whenTargetWakesIdle();
	await sleep(200);
	assert.equal(dispatches.length, sent, "the second boot sends nothing");
	assertCountsAfterRelease(f);
	assertWakeFollowsHeldStep(f);
});

test("a broker that stops answering in the middle of the release: the rest waits with its message, nothing fails, no retry or recovery is counted while it waits, and it goes on once the broker answers, each once, in order; the wake follows the held step", async () => {
	freshStart();
	const f = await startTargetWithHeldWork("m3");
	const mark = dispatches.length;
	queueOperatorNoteWake(f.target, addTargetLog(f.target, { kind: "operator", message: "a note in the middle" }));
	const before = statusesOf(f);
	// The broker stops answering right after it takes the planner's first step, the first operation of the release.
	brokerHooks.onDispatch = (jobId) => {
		if (jobId === f.plan) brokerState.down = true;
	};
	try {
		assert.equal(resume(f.target), true, "the resume is answered");
		await until(() => dispatches.some((d) => d.jobId === f.plan), 5_000);
		await sleep(400);
	} finally {
		brokerHooks.onDispatch = null;
	}
	assert.deepEqual(heldDispatchOrder(f, mark), [f.plan], "only the first operation was launched");
	assert.equal(getStep(f.plan)?.status, "queued", "the planner's first step is in flight, not failed");
	const { plan: _plan, ...restNow } = statusesOf(f);
	const { plan: _planBefore, ...restBefore } = before;
	void _plan;
	void _planBefore;
	assert.deepEqual(restNow, restBefore, "no other step or workflow changed");
	assert.equal(getStep(f.retryStep)?.retryCount, 0, "no retry is counted while it waits");
	assert.equal(getStep(f.recStep)?.recoveryCount, 0, "no recovery is counted while it waits");
	assert.equal(listRecoveries(f.rec).length, 0, "no recovery run exists while it waits");
	assert.equal(store.startAttemptOf(f.target), null, "the Start attempt is accepted: nothing of it is failed");
	assert.equal(typeof pauseOf(getTarget(f.target)!)?.message, "string", "the detail says resuming with its message");
	assert.equal(wakeStepsOf(f.planner).length, 0, "the wake waits");
	brokerState.down = false;
	await until(() => everyHeldJobSent(f, mark), 5_000);
	await releasedOf(f.target);
	assert.deepEqual(heldDispatchOrder(f, mark), heldJobs(f), "each launched once, in the held order");
	assertCountsAfterRelease(f);
	await whenTargetWakesIdle();
	assertWakeFollowsHeldStep(f);
	assert.equal(boot.releaseWaitMessage(f.target), null, "no wait is left");
});

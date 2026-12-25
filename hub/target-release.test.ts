/**
 * The release of a resumed Target's held work (workflow.ts "the release of a resumed Target's held
 * work", docs/targets.md "Resuming a Target"): each held operation is launched once, in the order it was
 * held, by the function that launches its kind today, with its replay data, in the same session, without
 * a retry interval again, and its retry or recovery count goes up once in all. Counted by what the fake
 * broker received and by the pipeline runs written, not by what the hub says.
 *
 * Same harness as target-inflight.test.ts (the fake broker, the workflows, the held rows). The races with
 * Start, callbacks, approvals, aborts and resets that arrive during a launch are covered by the cases at the
 * end, which hold a launch at its quota reading.
 */
import * as assert from "node:assert/strict";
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
/** The kills the broker received (a timed-out run is killed before its retry's interval starts). */
let aborts = 0;
/** Jobs the broker refuses (it answers 500 to their dispatch): a launch the broker refuses fails as it does today. */
const refusedJobs = new Set<string>();
/** Jobs whose NEXT dispatch the broker holds: its answer goes out when the test answers it (the POST still under way). */
const withholdNext = new Set<string>();
const withheldAnswers: (() => void)[] = [];
/** Sends the answers the broker held. */
function answerWithheld(): void {
	for (const answer of withheldAnswers.splice(0)) answer();
}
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
				if (withholdNext.delete(parsed.jobId)) {
					withheldAnswers.push(() => {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ ok: true }));
					});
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
	followSentHeldWorkAtBoot,
	runStep,
	setSchedule,
} = await import("./workflow.ts");
const { getRecovery, getStep, getWorkflow, insertStep, insertWorkflow, listRecoveries, listSteps, open, resumeHeldStep, saveReportSettings } = await import("./db.ts");
const { holdLaunchIfPaused } = await import("./target-guard.ts");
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
const { pauseTarget } = await import("./target-pause.ts");
const { resumeTarget } = await import("./target-resume.ts");
const { getTarget, addTargetLog, setTargetPlannerPaused } = await import("./targets-store.ts");
const { failureKindLabel } = await import("./workflow.ts");
const { startTarget, TargetStartBlocked } = await import("./target-start.ts");
const { installTargetWakes, queueOperatorNoteWake, uninstallTargetWakes } = await import("./target-wake.ts");
const { loadConfig } = await import("./config.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);
// Reporting on for the whole file: the report queue is where the tests read what was stored.
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

test.after(() => {
	answerHeldReads();
	answerWithheld();
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
	uninstallTargetWakes();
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


// --- the release: each held kind, launched once, after the resume -------------------

/** Resumes a Target the way the route does: the pause ends, then the release launches what it held. */
function resume(targetId: string): boolean {
	const outcome = resumeTarget(targetId);
	if (outcome.resumed) startTargetRelease(targetId, cfg, silent);
	return outcome.resumed;
}

/** Waits until the Target's pause is over: nothing is held, and the release has finished. */
const releasedOf = (targetId: string) => until(() => getTarget(targetId)?.pausedAt === null);

const dispatchesAfter = (count: number) => dispatches.slice(count);
/** The runs the broker received for one job: a step's exec run, its judge, its retry, a recovery. */
const runsOfJob = (jobId: string) => dispatches.filter((d) => d.jobId === jobId);
const sessionOf = (workflowId: string) => getWorkflow(workflowId)?.lastSessionId ?? null;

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

/** A step that recovers on failure: its judge's rejection (with no retry left) starts a Failure recovery. */
const RECOVERABLE: Spec = { description: "write the word hello", options: { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } };

test("a held judge is launched once after the resume: it judges the stored result, and the step does not run again", async () => {
	const { target, first } = targetFixture("release judge");
	const wf = insertedWorkflow("release judged", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-judged" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	const judgeReplay = listHeldOperations(target.id)[0].replay as { mode: string; manual: boolean };
	assert.equal(judgeReplay.mode, "judge", "the replay says it is a judge");
	assert.equal(judgeReplay.manual, false);
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(step.id).length === 2);
	await releasedOf(target.id);
	const judged = dispatchesAfter(before).filter((d) => d.jobId === step.id);
	assert.equal(judged.length, 1, "the judge reached the broker once");
	assert.equal(judged[0].sessionId, "s-judged", "in the same session");
	assert.ok(judged[0].input.includes("the file exists"), "it judges with the step's acceptance criteria");
	assert.equal(runsOfJob(step.id).length, 2, "the exec run and the judge, no more");
	assert.equal(getStep(step.id)?.phase, "judge");
	assert.deepEqual(listHeldOperations(target.id), [], "nothing is held any more");
});

test("the engine's held turn takes the next step once after the resume, in the same session", async () => {
	const { target, first } = targetFixture("release turn");
	const wf = createdWorkflow("release turn run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-turn" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]]);
	const turnReplay = listHeldOperations(target.id)[0].replay as Record<string, unknown>;
	assert.equal(turnReplay.mode, "exec", "the replay says it is an engine launch");
	assert.equal(turnReplay.resumeSession, null, "resuming the workflow's own session");
	assert.equal(turnReplay.manual, false);
	assert.equal(turnReplay.retryReason, null);
	assert.equal(turnReplay.timedOut, false);
	assert.equal(turnReplay.recovery, null);
	assert.equal(getStep(two.id)?.status, "pending");
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(two.id).length === 1);
	await releasedOf(target.id);
	assert.equal(dispatchesAfter(before).filter((d) => d.jobId === two.id).length, 1, "the next step ran once");
	assert.equal(dispatches[before].jobId, two.id);
	assert.equal(dispatches[before].sessionId, "s-turn", "in the session of the step before it");
	assert.ok(dispatches[before].input.includes("second"), "its own prompt, as the next step's launch makes it");
	assert.notEqual(getStep(two.id)?.status, "pending", "it was launched");
	assert.equal(getWorkflow(wf)?.status, "running", "the release keeps the workflow's status");
});

test("a held turn that is a command step runs its pipeline once after the resume", async () => {
	const { target, first } = targetFixture("release command turn");
	const wf = createdWorkflow("release command turn run", [
		{ description: "first" },
		{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {} } },
	], first.id);
	const [one, command] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, command.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-cmd" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]]);
	assert.deepEqual(listHeldOperations(target.id)[0].replay, { command: true }, "the replay says it is a command launch");
	assert.equal(pipelineRunsOf(wf), 0);

	assert.equal(resume(target.id), true);
	await until(() => pipelineRunsOf(wf) === 1);
	await until(() => getStep(command.id)?.status === "done");
	await releasedOf(target.id);
	await sleep(200);
	assert.equal(pipelineRunsOf(wf), 1, "its pipeline ran once");
	assert.equal(sessionOf(wf), "s-cmd", "a pipeline keeps the workflow's session");
	assert.deepEqual(pipelineRunsSince(wf), [passPipeline.id], "the pipeline it ran is the step's own");
});

test("a held retry after a rejection is launched once with the judge's reason, in the same session, and its count goes up once", async () => {
	const { target, first } = targetFixture("release retry");
	const wf = insertedWorkflow("release retried", [{ description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "a file", sessionId: "s-retry" }, cfg, silent);
	assert.equal(runsOf(wf), 2, "the exec run and its judge");
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-retry" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]]);
	const retryReplay = listHeldOperations(target.id)[0].replay as { mode: string; retryReason: string; retryReleased: boolean; resumeSession: boolean; manual: boolean };
	assert.equal(retryReplay.mode, "exec");
	assert.equal(retryReplay.retryReason, "the file is empty", "the replay carries the judge's reason");
	assert.equal(retryReplay.resumeSession, true, "the retry resumes the session");
	assert.equal(retryReplay.manual, false);
	assert.equal(retryReplay.retryReleased, true, "its count is given back while it is held");
	assert.equal(getStep(step.id)?.retryCount, 0, "its count is given back while it is held");
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(step.id).length === 3);
	await releasedOf(target.id);
	const retried = dispatchesAfter(before).filter((d) => d.jobId === step.id);
	assert.equal(retried.length, 1, "the retry reached the broker once");
	assert.ok(retried[0].input.includes("the file is empty"), "the judge's reason goes into the prompt");
	assert.equal(retried[0].sessionId, "s-retry", "in the same session");
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once");
	assert.equal(runsOfJob(step.id).length, 3, "the exec run, the judge and the retry: no more");
});

test("a retry that was waiting its interval is launched at once after the resume, in the same session, and its interval is not waited again", async () => {
	const { target, first } = targetFixture("release waited retry");
	const wf = insertedWorkflow("release waited", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1, retryIntervalSeconds: 60 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "x", sessionId: "s-wait" }, cfg, silent);
	// The rejection starts the interval; its call returns when the interval ends or the pause takes the wait.
	const rejected = onStepResult(step.id, { ok: true, result: REJECT("not exact"), sessionId: "s-wait" }, cfg, silent);
	await until(() => getStep(step.id)?.retryAt !== null && getStep(step.id)?.retryAt !== undefined);
	pauseTarget(target.id);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "the pause holds the wait at once");
	const waitedReplay = listHeldOperations(target.id)[0].replay as { retryReason: string; retryReleased: boolean; resumeSession: boolean };
	assert.equal(waitedReplay.retryReason, "not exact", "the replay carries the judge's reason");
	assert.equal(waitedReplay.retryReleased, true);
	assert.equal(waitedReplay.resumeSession, true);
	await rejected;
	const before = dispatches.length;

	const started = Date.now();
	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(step.id).length === 3, 5_000);
	assert.ok(Date.now() - started < 5_000, "launched without the 60 s interval");
	await releasedOf(target.id);
	const retried = dispatchesAfter(before).filter((d) => d.jobId === step.id);
	assert.equal(retried.length, 1);
	assert.equal(retried[0].sessionId, "s-wait", "in the same session");
	assert.ok(retried[0].input.includes("not exact"), "the judge's reason goes into the prompt");
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once");
});

test("a held retry after a timeout is launched once after the resume, in the same session, without killing the run again", async () => {
	const { target, first } = targetFixture("release timeout");
	const wf = insertedWorkflow("release timed out", [{ description: "first" }, { description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [prev, step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [prev.id, step.id]);
	await onStepResult(prev.id, { ok: true, result: "first done", sessionId: "s-prev" }, cfg, silent);
	assert.equal(runsOfJob(step.id).length, 1, "the step's run reached the broker, in the session before it");
	const old = new Date(Date.now() - 3_600_000).toISOString();
	open().prepare("UPDATE steps SET status = 'running', started_at = ?, last_progress_at = ? WHERE id = ?").run(old, old, step.id);
	const shortCfg = { ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 3_600_000, queuedTimeoutMs: 3_600_000 };
	pauseTarget(target.id);
	expireStale(shortCfg, silent);
	await until(() => heldOf(target.id, wf).length > 0);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]]);
	const timeoutReplay = listHeldOperations(target.id)[0].replay as { mode: string; timedOut: boolean; manual: boolean; retryReleased: boolean; resumeSession: boolean; retryReason: string | null };
	assert.equal(timeoutReplay.timedOut, true, "the replay says the attempt timed out");
	assert.equal(timeoutReplay.mode, "exec");
	assert.equal(timeoutReplay.resumeSession, true, "the retry resumes the session");
	assert.equal(timeoutReplay.manual, false);
	assert.equal(timeoutReplay.retryReleased, true, "its count is given back while it is held");
	assert.equal(timeoutReplay.retryReason, null);
	const kills = aborts;
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(step.id).length === 2);
	await releasedOf(target.id);
	assert.equal(aborts, kills, "the timed-out run was killed when its retry was scheduled, not again");
	const retried = dispatchesAfter(before).filter((d) => d.jobId === step.id);
	assert.equal(retried.length, 1, "the retry ran once");
	assert.equal(retried[0].sessionId, "s-prev", "in the same session");
	assert.ok(retried[0].input.includes("timed out before finishing"), "the timeout note goes into the prompt, as the replay says");
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once");
});

test("a held retry of a pipeline runs its pipeline once more after the resume, and no more", async () => {
	const { target, first } = targetFixture("release pipeline retry");
	const wf = commandWorkflow("release pipeline retry run", [
		{ description: "run the checks", options: { kind: "command", pipelineId: failPipeline.id, pipelineInputs: {}, maxRetries: 1, retryIntervalSeconds: 0 } },
	], first.id);
	const [command] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [command.id]);
	const session = sessionOf(wf);
	pauseTarget(target.id);
	await until(() => heldOf(target.id, wf).length === 1);
	assert.deepEqual(heldOf(target.id, wf), [[command.id, "pipeline"]]);
	const pipelineReplay = listHeldOperations(target.id)[0].replay as { retry: boolean; retryReleased: boolean; manual: boolean };
	assert.equal(pipelineReplay.retry, true, "the replay says it is a pipeline's retry");
	assert.equal(pipelineReplay.retryReleased, true, "its count is given back while it is held");
	assert.equal(pipelineReplay.manual, false);
	assert.equal(pipelineRunsOf(wf), 1, "only the first run ran");
	assert.equal(getStep(command.id)?.retryCount, 0);

	assert.equal(resume(target.id), true);
	await until(() => pipelineRunsOf(wf) === 2);
	await releasedOf(target.id);
	await sleep(300);
	assert.equal(pipelineRunsOf(wf), 2, "no more than the one retry");
	assert.equal(getStep(command.id)?.retryCount, 1, "counted once");
	assert.deepEqual(pipelineAttemptsOf(wf), [1, 2], "the retry is attempt 2 of the same run");
	assert.deepEqual(pipelineRunsSince(wf), [failPipeline.id, failPipeline.id], "the same pipeline, once more");
	assert.equal(sessionOf(wf), session, "the pipeline keeps the workflow's session");
});

test("a held on-success agent runs once after the resume, in the workflow's session, with its task and the pipeline's report", async () => {
	const { target, first } = targetFixture("release branch");
	const wf = createdWorkflow("release branch run", [
		{ description: "first" },
		{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } },
	], first.id);
	const [prev, command] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [prev.id, command.id]);
	await onStepResult(prev.id, { ok: true, result: "first done", sessionId: "s-br" }, cfg, silent);
	// The command's pipeline is running when the pause comes: its pass is held as the on-success agent.
	pauseTarget(target.id);
	await until(() => heldOf(target.id, wf).length === 1);
	assert.deepEqual(heldOf(target.id, wf), [[command.id, "branch"]]);
	const branchReplay = listHeldOperations(target.id)[0].replay as { branchTask: { branch: string; task: string } | null };
	assert.deepEqual(branchReplay.branchTask, { branch: "on_success", task: "summarize the run" }, "the replay carries the branch and its task");
	assert.equal(runsOfJob(command.id).length, 0, "no agent reached the broker");
	const report = getStep(command.id)?.result ?? "";
	assert.ok(report.trim().length > 0, "the pipeline's report is stored");
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(command.id).length === 1);
	await releasedOf(target.id);
	const agent = dispatchesAfter(before).filter((d) => d.jobId === command.id)[0];
	assert.ok(agent.input.includes("summarize the run"), "the agent gets its task");
	assert.ok(agent.input.includes(report.trim().split("\n")[0]), "and the pipeline's report");
	assert.equal(agent.sessionId, "s-br", "in the workflow's session");
	assert.equal(getStep(command.id)?.phase, "on_success");
});

test("a held recovery starts once after the resume, counts one recovery, and runs in a new session, as a recovery does", async () => {
	const { target, first } = targetFixture("release recovery");
	const wf = createdWorkflow("release recovery run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-rec-new" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("it says hello"), sessionId: "s-rec-new" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "recovery"]]);
	const recoveryReplay = listHeldOperations(target.id)[0].replay as { recovery: { failureKind: string; reason: string } | null; recoveryId: string | null };
	assert.deepEqual(recoveryReplay.recovery, { failureKind: "judge_rejected", reason: "rejected by the judge after 0 retry(ies): it says hello" }, "the replay says what failed and why");
	assert.equal(recoveryReplay.recoveryId, null, "no recovery row yet");
	assert.equal(listRecoveries(wf).length, 0, "no recovery run yet");
	const judged = runsOf(wf);
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOf(wf) === judged + 1, 20_000);
	await releasedOf(target.id);
	assert.equal(listRecoveries(wf).length, 1, "one recovery run");
	const [rec] = listRecoveries(wf);
	const started = dispatchesAfter(before).filter((d) => d.jobId === rec.id);
	assert.equal(started.length, 1, "the recovery reached the broker once");
	assert.equal(started[0].sessionId, null, "a recovery runs in a new session, as it does without the pause");
	assert.ok(started[0].input.includes("it says hello"), "the judge's reason goes into the recovery prompt");
	assert.ok(started[0].input.includes(failureKindLabel("judge_rejected")), "and what failed");
	// The control: the same recovery without a pause. It starts at once, and the release's recovery runs in the same session.
	const control = createdWorkflow("release recovery control", [RECOVERABLE]);
	const [controlStep] = listSteps(control);
	await startWorkflow(control, cfg, silent, [controlStep.id]);
	await onStepResult(controlStep.id, { ok: true, result: "wrote hello", sessionId: "s-rec-control" }, cfg, silent);
	await onStepResult(controlStep.id, { ok: true, result: REJECT("it says hello"), sessionId: "s-rec-control" }, cfg, silent);
	const [controlRec] = listRecoveries(control);
	assert.ok(controlRec, "the control's recovery started at once");
	await until(() => runsOfJob(controlRec.id).length === 1);
	const unpaused = runsOfJob(controlRec.id)[0];
	assert.equal(started[0].sessionId, unpaused.sessionId, "the same session as the same recovery started without a pause");
	assert.ok(unpaused.input.includes("it says hello") && unpaused.input.includes(failureKindLabel("judge_rejected")), "the control's prompt says the same");
	assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once");
	assert.equal(getWorkflow(wf)?.status, "recovering");
});

test("a queued recovery the pause held at its pre-start check goes on as the same recovery, in the same session, and is counted once", async () => {
	const { target, first } = targetFixture("release queued recovery");
	const wf = createdWorkflow("release queued recovery run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-queued-rec" }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-queued-rec" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	assert.equal(rec?.status, "running");
	assert.equal(getStep(step.id)?.recoveryCount, 1);
	const first_run = runsOfJob(rec.id);
	assert.equal(first_run.length, 1, "the recovery was dispatched before the pause");

	pauseTarget(target.id);
	const answer = await preflightRecoveryRun(rec.id, rec.callbackToken, silent);
	assert.equal(answer.proceed, false, "the pre-start check answers target_paused");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "its count is given back while it is held");
	const held = heldRowOf(target.id, wf);
	assert.equal(held.kind, "recovery");
	assert.equal((held.replay as { recoveryId: string }).recoveryId, rec.id);
	const queuedReplay = held.replay as { recoveryId: string; recoveryHeld: boolean; recoveryCountReleased: boolean; recovery: { failureKind: string; reason: string } | null };
	assert.equal(queuedReplay.recoveryHeld, true, "the replay says the recovery is held with its row");
	assert.equal(queuedReplay.recoveryCountReleased, true, "its count was given back");
	assert.deepEqual(queuedReplay.recovery, { failureKind: "judge_rejected", reason: "rejected by the judge after 0 retry(ies): still hello" }, "the replay keeps what failed and why");
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(rec.id).length === 2);
	await releasedOf(target.id);
	const relaunch = dispatchesAfter(before).filter((d) => d.jobId === rec.id)[0];
	assert.equal(relaunch.sessionId, first_run[0].sessionId, "in the same session as the recovery's own run");
	assert.ok(relaunch.input.includes("still hello"), "the relaunch carries the judge's reason");
	assert.ok(relaunch.input.includes(failureKindLabel("judge_rejected")), "and what failed");
	assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once in all");
	assert.equal(listRecoveries(wf).length, 1, "no second recovery");
});

test("a held rejection retry of a workflow the operator paused runs after the resume, and the workflow stays paused", async () => {
	const { target, first } = targetFixture("release retry paused");
	const wf = insertedWorkflow("release retry paused run", [{ description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "a file", sessionId: "s-rp" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-rp" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]]);
	pauseWorkflow(wf);
	assert.equal(getWorkflow(wf)?.status, "paused");

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(step.id).length === 3);
	await releasedOf(target.id);
	assert.equal(getWorkflow(wf)?.status, "paused", "the release does not change the workflow's status");
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once");
});

test("a held pipeline retry of a workflow the operator paused runs its pipeline once more after the resume, and the workflow stays paused", async () => {
	const { target, first } = targetFixture("release pipeline retry paused");
	const wf = commandWorkflow("release pipeline retry paused run", [
		{ description: "run the checks", options: { kind: "command", pipelineId: flakyPipeline.id, pipelineInputs: {}, maxRetries: 1, retryIntervalSeconds: 0 } },
	], first.id);
	const [command] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [command.id]);
	pauseTarget(target.id);
	await until(() => heldOf(target.id, wf).length === 1);
	pauseWorkflow(wf);
	assert.equal(getWorkflow(wf)?.status, "paused");

	assert.equal(resume(target.id), true);
	await until(() => getStep(command.id)?.status === "done");
	await releasedOf(target.id);
	assert.equal(pipelineRunsOf(wf), 2, "the first run failed, the retry ran once more and passed");
	assert.equal(getWorkflow(wf)?.status, "paused", "the release does not change the workflow's status");
});

test("the engine's held turn takes the edits of now: a step edited while paused runs as it was edited", async () => {
	const { target, first } = targetFixture("release edit");
	const wf = createdWorkflow("release edit run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-edit" }, cfg, silent);
	editStep(wf, two.id, "second, edited while paused", {});
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(two.id).length === 1);
	await releasedOf(target.id);
	const launched = dispatchesAfter(before).filter((d) => d.jobId === two.id);
	assert.equal(launched.length, 1, "the edited step ran once");
	assert.ok(launched[0].input.includes("second, edited while paused"), "with its edited description");
});

test("the engine's held turn takes the deletions of now: a step deleted while paused does not run, and the next one does", async () => {
	const { target, first } = targetFixture("release delete");
	const wf = createdWorkflow("release delete run", [{ description: "first" }, { description: "second" }, { description: "third" }], first.id);
	const [one, two, three] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id, three.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-del" }, cfg, silent);
	removeStep(wf, two.id);
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(three.id).length === 1);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 0, "the deleted step never ran");
	assert.equal(dispatchesAfter(before).filter((d) => d.jobId === three.id).length, 1, "the next step ran once");
	assert.equal(getStep(two.id), null, "it is gone");
});

test("the engine's held turn is dropped when the next step waits for a review: nothing launches, and the status is kept", async () => {
	const { target, first } = targetFixture("release review wait");
	const wf = createdWorkflow("release review run", [{ description: "first" }, { description: "second" }, { description: "gate" }], first.id);
	const [one, two, gate] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id, gate.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-rev" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]]);
	// A step of the workflow waits for a review (the status a manual-review hold leaves).
	open().prepare("UPDATE steps SET status = 'waiting' WHERE id = ?").run(gate.id);
	const status = getWorkflow(wf)?.status;
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	assert.equal(dispatches.length, before, "nothing was launched while a review waits");
	assert.equal(getStep(two.id)?.status, "pending");
	assert.equal(getWorkflow(wf)?.status, status, "the release changed no status");
	assert.deepEqual(listHeldOperations(target.id), [], "the turn was dropped: it left the held list");
});

test("the engine's held turn of a workflow the operator paused is dropped by the resume: it leaves the list, and nothing launches", async () => {
	const { target, first } = targetFixture("release operator paused turn");
	const wf = createdWorkflow("release operator paused turn run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-optn" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]]);
	pauseWorkflow(wf);
	assert.equal(getWorkflow(wf)?.status, "paused");

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await sleep(200);
	assert.equal(runsOfJob(two.id).length, 0, "the next step was not launched");
	assert.equal(getStep(two.id)?.status, "pending", "it is as it was");
	assert.equal(getWorkflow(wf)?.status, "paused", "the status is the operator's: the release changed none");
	assert.deepEqual(listHeldOperations(target.id), [], "the turn was dropped: it left the held list");
});

test("a held judge of a workflow the operator paused runs once after the resume, and the workflow stays paused", async () => {
	const { target, first } = targetFixture("release operator paused judge");
	const wf = insertedWorkflow("release operator paused judge run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-opj" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	pauseWorkflow(wf);
	assert.equal(getWorkflow(wf)?.status, "paused");
	const before = runsOfJob(step.id).length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(step.id).length === before + 1);
	await releasedOf(target.id);
	await sleep(100);
	assert.equal(runsOfJob(step.id).length, before + 1, "the judge ran once");
	assert.ok(runsOfJob(step.id)[before].input.includes("the file exists"), "it judges with the step's acceptance criteria");
	assert.equal(getStep(step.id)?.phase, "judge", "the step is in its judge phase");
	assert.equal(getWorkflow(wf)?.status, "paused", "the release does not change the workflow's status");
	assert.deepEqual(listHeldOperations(target.id), [], "the judge left the held list");
});

test("the held turn of a draft workflow is dropped by the resume: nothing launches", async () => {
	const { target, first } = targetFixture("release draft turn");
	const wf = createdWorkflow("release draft run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-draft" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]]);
	open().prepare("UPDATE workflows SET status = 'draft' WHERE id = ?").run(wf);
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	assert.equal(dispatches.length, before, "the draft workflow launched nothing");
	assert.deepEqual(listHeldOperations(target.id), [], "its turn is gone");
});

test("a held operation is not launched before its quota reading: the release waits there, and nothing is off the list until its launch is decided", async () => {
	quotaOn();
	const { target, first } = targetFixture("release reading");
	const wf = createdWorkflow("release reading run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-reading" }, cfg, silent);
	await resumeAtReading(target.id);
	assert.equal(listHeldOperations(target.id).length, 1, "the turn stays on the list while its launch reads the quota");
	assert.equal(runsOfJob(two.id).length, 0, "nothing launched before the reading");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 1, "launched once the reading came");
	quotaOff();
});

// --- the races: what arrives at an await of a release launch ---------------------------------

/** A paused Target with its workflow's next turn held: the release's launch of it is what the race meets. */
function turnHeld(name: string) {
	const { target, first } = targetFixture(name);
	const wf = createdWorkflow(`${name} run`, [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	return { target, wf, one, two, start: () => startWorkflow(wf, cfg, silent, [one.id, two.id]) };
}

test("a late callback of a step that already ran, arriving while the release launches the held turn, changes nothing and launches nothing", async () => {
	quotaOn();
	const { target, wf, one, two, start } = turnHeld("race callback");
	await start();
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-cb" }, cfg, silent);
	await resumeAtReading(target.id);
	await errorOf(() => onStepResult(one.id, { ok: true, result: "a late answer", sessionId: "s-late" }, cfg, silent));
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 1, "the second step ran once");
	assert.equal(getStep(one.id)?.result, "first done", "the late answer changed nothing");
	assert.equal(sessionOf(wf), "s-cb", "the session is as it was");
	quotaOff();
});

test("a Start of the workflow arriving while the release launches the held turn starts the step once", async () => {
	quotaOn();
	const { target, wf, one, two, start } = turnHeld("race start");
	await start();
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-start" }, cfg, silent);
	await resumeAtReading(target.id);
	await errorOf(() => startWorkflow(wf, cfg, silent, [two.id]));
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	await sleep(200);
	assert.equal(runsOfJob(two.id).length, 1, "the step ran once, whoever launched it");
	quotaOff();
});

test("a Start of the Target arriving while the release launches the held turn is accepted: its launch is held and released in order, once", async () => {
	quotaOn();
	const { target, wf, one, two, start } = turnHeld("race start target");
	await start();
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-st" }, cfg, silent);
	await resumeAtReading(target.id);
	const plannerStep = listSteps(getTarget(target.id)!.plannerWorkflowId!)[0];
	// P3, P4: a Start runs normally from the resume on. It is not refused as paused while the Target resumes; its launch is held
	// and the release launches it in order.
	const refused = await errorOf(() => startTarget(target.id, cfg, silent));
	assert.equal(refused, null, `Start of the Target is accepted while the Target resumes (${String(refused)})`);
	assert.equal(runsOfJob(plannerStep.id).length, 0, "accepted, not sent: the release launches it in order");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 1, "the held turn launched once");
	assert.equal(runsOfJob(plannerStep.id).length, 1, "the Start's launch went out once");
	quotaOff();
});

test("a second resume arriving while the release launches the held turn ends nothing and launches nothing", async () => {
	quotaOn();
	const { target, one, two, start, wf } = turnHeld("race resume");
	await start();
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-rs" }, cfg, silent);
	await resumeAtReading(target.id);
	assert.equal(resume(target.id), false, "the Target is no longer paused: the second resume ends nothing");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 1, "the held turn launched once");
	assert.equal(getWorkflow(wf)?.status, "running");
	quotaOff();
});

test("an approval given while the release launches what the pause released launches the step once, and a second approval changes nothing", async () => {
	quotaOn();
	const { target, first } = targetFixture("race approval");
	const wf = createdWorkflow("race approval run", [{ description: "review me", options: { manualReview: true } }, { description: "second" }], first.id);
	const [gated, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [gated.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(gated.id, { ok: true, result: "reviewed", sessionId: "s-ap" }, cfg, silent);
	assert.equal(getStep(gated.id)?.status, "waiting", "the step waits for its review");
	// The approval given during the pause: the step is done, and the next step's turn is held.
	await continueStep(wf, gated.id, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]]);
	await resumeAtReading(target.id);
	const again = await errorOf(() => continueStep(wf, gated.id, cfg, silent));
	assert.ok(again, "a second approval of the done step is refused");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 1, "the step ran once");
	quotaOff();
});

test("a reset of a held judge's step arriving while the release launches the judge takes the launch: the judge does not run", async () => {
	quotaOn();
	const { target, first } = targetFixture("race reset");
	const wf = createdWorkflow("race reset run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-reset" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	const before = runsOfJob(step.id).length;
	await resumeAtReading(target.id);
	// The release has the judge in flight, so the reset is refused while the launch waits for its reading.
	const refused = await errorOf(async () => forceStepStatus(wf, step.id, "failed", silent));
	assert.ok(refused, "the reset is refused while the judge is in flight");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	await until(() => runsOfJob(step.id).length === before + 1);
	assert.equal(runsOfJob(step.id).length, before + 1, "the judge ran once, as the release launched it");
	quotaOff();
});

test("a deletion of a held judge's step arriving while the release launches the judge takes the launch", async () => {
	quotaOn();
	const { target, first } = targetFixture("race delete");
	const wf = createdWorkflow("race delete run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-delete" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	const before = runsOfJob(step.id).length;
	await resumeAtReading(target.id);
	// The judge is in flight while its launch waits for its reading: the deletion is refused, and the judge runs once.
	const refused = await errorOf(async () => removeStep(wf, step.id));
	assert.match(String(refused), /only a pending step can be removed/, "the deletion is refused while the judge is in flight");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	await until(() => runsOfJob(step.id).length === before + 1);
	assert.equal(runsOfJob(step.id).length, before + 1, "the judge ran once");
	assert.ok(getStep(step.id), "the step is still there");
	quotaOff();
});

test("a deletion of a held judge's step before the resume takes the hold: the judge never runs, and nothing is left held", async () => {
	const { target, first } = targetFixture("release deleted before");
	const wf = insertedWorkflow("release deleted before run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-del-before" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	const before = runsOfJob(step.id).length;

	removeStep(wf, step.id);
	assert.deepEqual(listHeldOperations(target.id), [], "the deletion took the hold");
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await sleep(100);
	assert.equal(runsOfJob(step.id).length, before, "the judge never ran");
	assert.equal(getStep(step.id), null, "the step is gone");
});

test("a reset of a held judge's step before the resume takes the hold: the judge never runs", async () => {
	const { target, first } = targetFixture("release reset before");
	const wf = insertedWorkflow("release reset before run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-reset-before" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	const before = runsOfJob(step.id).length;

	forceStepStatus(wf, step.id, "failed", silent);
	assert.deepEqual(listHeldOperations(target.id), [], "the reset took the hold");
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await sleep(100);
	assert.equal(runsOfJob(step.id).length, before, "the judge never ran");
	assert.equal(getStep(step.id)?.status, "failed", "the reset stands");
});
test("a held judge over the quota limit at the resume becomes a quota wait, and counts as released", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 10);
	const { target, first } = targetFixture("release quota judge");
	const wf = createdWorkflow("release quota judged", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-quota" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);

	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 99);
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	assert.ok(getActiveQuotaWait(wf), "the launch waits for quota");
	assert.equal(runsOf(wf), 1, "the judge did not reach the broker");
	assert.equal(getWorkflow(wf)?.status, "quota_wait");
	saveQuotaSettings({ enabled: false });
	holdQuotaReads(false);
});

test("a launch the broker refuses fails as it does today, and the operations after it still launch", async () => {
	const { target, first } = targetFixture("release refused");
	const judged = insertedWorkflow("release refused judge", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 0 } }], first.id);
	const [judging] = listSteps(judged);
	const next = createdWorkflow("release refused next", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(next);
	await startWorkflow(judged, cfg, silent, [judging.id]);
	await startWorkflow(next, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(judging.id, { ok: true, result: "file written", sessionId: "s-refused" }, cfg, silent);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-next-refused" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, judged), [[judging.id, "judge"]]);
	assert.deepEqual(heldOf(target.id, next), [[null, "exec"]]);

	refusedJobs.add(judging.id);
	try {
		assert.equal(resume(target.id), true);
		await until(() => runsOf(next) === 2);
		await releasedOf(target.id);
	} finally {
		refusedJobs.delete(judging.id);
	}
	assert.equal(getStep(judging.id)?.status, "failed", "the refused judge failed, as a refused launch does");
	assert.equal(getWorkflow(judged)?.status, "failed");
	assert.equal(getStep(two.id)?.status === "pending", false, "the next operation went on");
	assert.equal(dispatchesAfter(0).filter((d) => d.jobId === two.id).length, 1, "the second step ran once");
});

test("a resume that comes again while the release runs launches nothing twice", async () => {
	const { target, first } = targetFixture("release twice");
	const wf = createdWorkflow("release twice run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-twice" }, cfg, silent);
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	assert.equal(resume(target.id), false, "the second resume ends nothing");
	await releasedOf(target.id);
	assert.equal(dispatches.length, before + 1, "the next step ran once");
});

test("a pause that comes while the release reads the quota holds its launch again: nothing launches, and the next resume launches it once", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	holdQuotaReads(false);
	const { target, first } = targetFixture("release race pause");
	const wf = createdWorkflow("release race pause run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-race-pause" }, cfg, silent);
	const before = dispatches.length;
	const jobBefore = dispatches.filter((d) => d.jobId === two.id).length;
	// The held turn as it stands before the resume: its id, its step, its kind and its replay data.
	const heldBefore = JSON.stringify(listHeldOperations(target.id).map((h) => [h.id, h.workflowId, h.stepId, h.kind, h.replay]));
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the turn is held before the resume");
	assert.equal((listHeldOperations(target.id)[0].replay as { mode: string }).mode, "exec", "its replay data is the turn's");

	holdQuotaReads(true);
	assert.equal(resume(target.id), true);
	await until(() => heldReads.length === 1);
	assert.equal(pauseTarget(target.id).paused, true, "the Target is paused again while its launch reads the quota");
	answerHeldReads();
	holdQuotaReads(false);
	await sleep(300);
	assert.equal(dispatches.length, before, "nothing launched while paused");
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the turn is held again");
	assert.equal(
		JSON.stringify(listHeldOperations(target.id).map((h) => [h.id, h.workflowId, h.stepId, h.kind, h.replay])),
		heldBefore,
		"the same turn, with the same replay data, in the same place",
	);
	assert.equal(getStep(two.id)?.status, "pending");

	assert.equal(resume(target.id), true);
	await until(() => dispatches.filter((d) => d.jobId === two.id).length === jobBefore + 1);
	await releasedOf(target.id);
	assert.equal(dispatches.length, before + 1, "launched once, after the second resume");
	saveQuotaSettings({ enabled: false });
});

test("an abort that comes while the release reads the quota for a held judge takes the launch: the judge does not run", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	holdQuotaReads(false);
	const { target, first } = targetFixture("release race abort");
	const wf = createdWorkflow("release race abort run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-race-abort" }, cfg, silent);
	const stepRunsBefore = dispatches.filter((d) => d.jobId === step.id).length;

	holdQuotaReads(true);
	assert.equal(resume(target.id), true);
	await until(() => heldReads.length === 1);
	await abortStep(wf, step.id, silent);
	holdQuotaReads(false);
	answerHeldReads();
	await sleep(300);
	// The step's own runs: its exec run only. (The abort failed the milestone, so the Target settled and its planner was woken.)
	assert.equal(dispatches.filter((d) => d.jobId === step.id).length, stepRunsBefore, "the judge did not reach the broker");
	assert.deepEqual(listHeldOperations(target.id), [], "nothing is held");
	assert.equal(getStep(step.id)?.status, "failed", "the abort ended the step");
	saveQuotaSettings({ enabled: false });
});

test("the release of one Target launches only its own held work", async () => {
	const mine = targetFixture("release isolated mine");
	const other = targetFixture("release isolated other");
	const a = createdWorkflow("release isolated a", [{ description: "first" }, { description: "second" }], mine.first.id);
	const b = createdWorkflow("release isolated b", [{ description: "first" }, { description: "second" }], other.first.id);
	const [a1, a2] = listSteps(a);
	const [b1, b2] = listSteps(b);
	await startWorkflow(a, cfg, silent, [a1.id, a2.id]);
	await startWorkflow(b, cfg, silent, [b1.id, b2.id]);
	pauseTarget(mine.target.id);
	pauseTarget(other.target.id);
	await onStepResult(a1.id, { ok: true, result: "a", sessionId: "s-a" }, cfg, silent);
	await onStepResult(b1.id, { ok: true, result: "b", sessionId: "s-b" }, cfg, silent);
	const before = dispatches.length;

	assert.equal(resume(mine.target.id), true);
	await releasedOf(mine.target.id);
	assert.equal(dispatches.filter((d) => d.jobId === a2.id).length, 1, "its own work went on");
	assert.equal(dispatches.filter((d) => d.jobId === b2.id).length, 0, "the other Target's work did not");
	assert.equal(getTarget(other.target.id)?.pausedAt !== null, true, "the other Target is still paused");
	assert.deepEqual(heldOf(other.target.id, b), [[null, "exec"]], "and keeps what it holds");
	assert.equal(dispatches.length, before + 1);
});

// --- the rest of the held kinds and the engine's turn -------------------------------------------

test("a held turn that is a standalone step runs once after the resume, on its own launch path", async () => {
	const { target, first } = targetFixture("release standalone turn");
	const wf = createdWorkflow("release standalone turn run", [
		{ description: "first" },
		{ description: "a standalone step", options: { kind: "standalone", useSubagent: false, standaloneRunner: "claude" } },
	], first.id);
	const [one, standalone] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, standalone.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-standalone" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]]);
	assert.equal(dispatches.filter((d) => d.jobId === standalone.id).length, 0);
	const turnReplay = listHeldOperations(target.id)[0].replay as { mode: string; resumeSession: boolean | null; manual: boolean; retryReason: string | null; recovery: unknown };
	assert.equal(turnReplay.mode, "exec", "the replay says it is an engine launch");
	assert.equal(turnReplay.resumeSession, null, "no session is named: the standalone step has its own");
	assert.equal(turnReplay.manual, false);
	assert.equal(turnReplay.retryReason, null);
	assert.equal(turnReplay.recovery, null);

	assert.equal(resume(target.id), true);
	await until(() => dispatches.filter((d) => d.jobId === standalone.id).length === 1, 20_000);
	await releasedOf(target.id);
	assert.equal(dispatches.filter((d) => d.jobId === standalone.id).length, 1, "the standalone step ran once");
	assert.equal(getStep(standalone.id)?.error, null, "its own launch went on");
	const released = dispatches.filter((d) => d.jobId === standalone.id)[0];
	assert.ok(released.input.includes("a standalone step"), "its own prompt");

	// The control: the same standalone step with no pause. Its run is in the same session the released one is in.
	const control = createdWorkflow("release standalone control", [
		{ description: "first" },
		{ description: "a standalone step", options: { kind: "standalone", useSubagent: false, standaloneRunner: "claude" } },
	]);
	const [controlOne, controlStandalone] = listSteps(control);
	await startWorkflow(control, cfg, silent, [controlOne.id, controlStandalone.id]);
	await onStepResult(controlOne.id, { ok: true, result: "first done", sessionId: "s-standalone" }, cfg, silent);
	await until(() => runsOfJob(controlStandalone.id).length === 1, 20_000);
	assert.equal(released.sessionId, runsOfJob(controlStandalone.id)[0].sessionId, "the same session as without the pause");
});

test("a held on-failure agent runs once after the resume, in the workflow's session, with its task and the pipeline's report", async () => {
	const { target, first } = targetFixture("release on failure");
	const wf = createdWorkflow("release on failure run", [
		{ description: "first" },
		{ description: "run the checks", options: { kind: "command", pipelineId: failPipeline.id, pipelineInputs: {}, onFailureTask: "look at the failure", maxRetries: 0 } },
	], first.id);
	const [prev, command] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [prev.id, command.id]);
	await onStepResult(prev.id, { ok: true, result: "first done", sessionId: "s-onfail" }, cfg, silent);
	pauseTarget(target.id);
	await until(() => heldOf(target.id, wf).length === 1);
	assert.deepEqual(heldOf(target.id, wf), [[command.id, "branch"]]);
	const failBranchReplay = listHeldOperations(target.id)[0].replay as { branchTask: { branch: string; task: string } | null };
	assert.deepEqual(failBranchReplay.branchTask, { branch: "on_failure", task: "look at the failure" }, "the replay carries the branch and its task");
	const report = getStep(command.id)?.result ?? "";
	assert.ok(report.trim().length > 0, "the pipeline's report is stored");
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(command.id).length === 1);
	await releasedOf(target.id);
	const agent = dispatchesAfter(before).filter((d) => d.jobId === command.id)[0];
	assert.ok(agent.input.includes("look at the failure"), "the agent gets its task");
	assert.ok(agent.input.includes(report.trim().split("\n")[0]), "and the pipeline's report");
	assert.equal(agent.sessionId, "s-onfail", "in the workflow's session");
	assert.equal(getStep(command.id)?.phase, "on_failure");
});

test("held operations go on in the order they were held, across workflows", async () => {
	const { target, first } = targetFixture("release order");
	const a = insertedWorkflow("release order a", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const b = createdWorkflow("release order b", [{ description: "first" }, { description: "second" }], first.id);
	const [judging] = listSteps(a);
	const [one, two] = listSteps(b);
	await startWorkflow(a, cfg, silent, [judging.id]);
	await startWorkflow(b, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	// The judge of a is held first, the turn of b after it.
	await onStepResult(judging.id, { ok: true, result: "file written", sessionId: "s-order-a" }, cfg, silent);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-order-b" }, cfg, silent);
	assert.deepEqual(listHeldOperations(target.id).map((h) => h.workflowId), [a, b], "held in that order");
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => dispatches.some((d) => d.jobId === two.id), 20_000);
	await releasedOf(target.id);
	const order = dispatches.slice(before).map((d) => d.jobId);
	assert.ok(order.indexOf(judging.id) >= 0 && order.indexOf(judging.id) < order.indexOf(two.id), `the judge went first: ${order.join(",")}`);
});

test("the engine's held turn takes the ticks, edits and new steps of now: an unticked step does not run, an added and ticked one does", async () => {
	const { target, first } = targetFixture("release ticks");
	const wf = createdWorkflow("release ticks run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-ticks" }, cfg, silent);
	const three = addStep(wf, "third, added while paused", {});
	setWorkflowStepSelection(wf, [three.id]);
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await until(() => dispatches.some((d) => d.jobId === three.id), 20_000);
	await releasedOf(target.id);
	const order = dispatches.slice(before).map((d) => d.jobId);
	assert.deepEqual(order.filter((j) => j === two.id), [], "the unticked step did not run");
	assert.equal(order.filter((j) => j === three.id).length, 1, "the added and ticked step ran once");
	assert.equal(getStep(two.id)?.status, "pending", "the unticked step is as it was");
});

test("the held turn is dropped when the workflow no longer runs by the engine: completed, or failed", async () => {
	const { target, first } = targetFixture("release dropped turn");
	const done = createdWorkflow("release dropped completed", [{ description: "first" }, { description: "second" }], first.id);
	const failed = createdWorkflow("release dropped failed", [{ description: "first" }, { description: "second" }], first.id);
	const [d1, d2] = listSteps(done);
	const [f1, f2] = listSteps(failed);
	await startWorkflow(done, cfg, silent, [d1.id, d2.id]);
	await startWorkflow(failed, cfg, silent, [f1.id, f2.id]);
	pauseTarget(target.id);
	await onStepResult(d1.id, { ok: true, result: "d", sessionId: "s-done" }, cfg, silent);
	await onStepResult(f1.id, { ok: true, result: "f", sessionId: "s-failed" }, cfg, silent);
	// The workflows change status without their held turn being taken back (what a stop or a status write leaves).
	open().prepare("UPDATE workflows SET status = 'completed' WHERE id = ?").run(done);
	open().prepare("UPDATE workflows SET status = 'failed' WHERE id = ?").run(failed);
	const before = dispatches.length;

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	assert.equal(dispatches.length, before, "neither next step was launched");
	assert.equal(getStep(d2.id)?.status, "pending");
	assert.equal(getStep(f2.id)?.status, "pending");
	assert.deepEqual(listHeldOperations(target.id), [], "both turns are gone");
});

test("a workflow in no Target launches as it does while a Target's held work is released", async () => {
	const { target, first } = targetFixture("release beside");
	const held = createdWorkflow("release beside held", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(held);
	await startWorkflow(held, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-beside" }, cfg, silent);

	const free = createdWorkflow("release beside free", [{ description: "solo" }]);
	const [solo] = listSteps(free);
	await startWorkflow(free, cfg, silent, [solo.id]);
	assert.equal(dispatches.filter((d) => d.jobId === solo.id).length, 1, "the free workflow ran during the pause");

	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	assert.equal(dispatches.filter((d) => d.jobId === solo.id).length, 1, "and nothing of it was launched again");
	assert.equal(dispatches.filter((d) => d.jobId === two.id).length, 1, "the held turn ran once");
});

test("a restart of the workflow arriving while the release launches a held judge does not give the step two runs", async () => {
	quotaOn();
	const { target, first } = targetFixture("race restart");
	const wf = createdWorkflow("race restart run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-restart" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	await resumeAtReading(target.id);
	// The operator pauses the workflow and restarts it while the judge's launch waits for its reading.
	pauseWorkflow(wf);
	const restarted = await errorOf(() => restartWorkflow(wf, cfg, silent, [step.id]));
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	await sleep(300);
	// The restart went through: its exec run is the step's second run. The held judge launched nothing: the step is in its exec phase.
	assert.equal(restarted, null, "the restart went through");
	assert.equal(runsOfJob(step.id).length, 2, "the first exec run and the restart's own run, no judge");
	assert.equal(getStep(step.id)?.phase, "exec", "the step was restarted, not judged");
	assert.deepEqual(listHeldOperations(target.id), [], "nothing is left held");
	quotaOff();
});

// --- the gates of P5: what Resume never releases ---------------------------------------------

test("a quota wait from before the pause stays as it was: the resume launches the other held work, and the waiting launch stays waiting", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	const { target, first } = targetFixture("gate quota wait");
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 99);
	const waiting = createdWorkflow("gate quota waiting", [{ description: "the waiting work" }], first.id);
	const [waitingStep] = listSteps(waiting);
	await startWorkflow(waiting, cfg, silent, [waitingStep.id]);
	const wait = getActiveQuotaWait(waiting);
	assert.ok(wait, "the launch waits for quota before the pause");
	holdQuotaReads(false);

	const held = createdWorkflow("gate quota held", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(held);
	await startWorkflow(held, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-gq" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, held), [[null, "exec"]]);

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(two.id).length === 1);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 1, "the other held work was released");
	assert.equal(getActiveQuotaWait(waiting)?.id, wait.id, "the quota wait is still the same one");
	assert.equal(runsOfJob(waitingStep.id).length, 0, "its waiting launch did not reach the broker");
	assert.equal(getWorkflow(waiting)?.status, "quota_wait");
	saveQuotaSettings({ enabled: false });
});

test("the planner-only pause stays on through the resume: its queued wakes stay queued, and the other held work is released", async () => {
	const { target, first, planner } = targetFixture("gate planner only");
	const wf = createdWorkflow("gate planner only run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-po" }, cfg, silent);
	setTargetPlannerPaused(target.id, true);
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "a note for the planner" }));
	assert.equal(listTargetWakes(target.id, "pending").length, 1, "the planner's wake is queued");

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(two.id).length === 1);
	await releasedOf(target.id);
	assert.equal(getTarget(target.id)?.plannerPaused, true, "the planner-only pause is still on");
	assert.equal(listTargetWakes(target.id, "pending").length, 1, "the wake stays queued");
	assert.equal(runsOfJob(two.id).length, 1, "the other held work was released");
	assert.equal(runsOfJob(planner).length, 0, "the planner was not woken");
});

test("a scheduled run that is not due is not launched by the resume, and the workflow stays armed", async () => {
	const { target, first } = targetFixture("gate schedule");
	const wf = createdWorkflow("gate schedule run", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-sched" }, cfg, silent);
	const scheduled = createdWorkflow("gate schedule armed", [{ description: "the scheduled work" }], first.id);
	setSchedule(scheduled, { spec: { kind: "daily", time: "23:59" }, timezone: "UTC" }, { now: new Date("2026-12-24T12:00:00.000Z") });
	const [scheduledStep] = listSteps(scheduled);
	assert.equal(getWorkflow(scheduled)?.scheduleState, "armed", "its run is armed for later");

	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(two.id).length === 1);
	await releasedOf(target.id);
	assert.equal(runsOfJob(scheduledStep.id).length, 0, "the armed run that is not due did not launch");
	assert.equal(getWorkflow(scheduled)?.scheduleState, "armed", "and it stays armed");
});

test("a workflow in no Target and a Target's held work are released independently: the held turn ran once and the free workflow once", async () => {
	const { target, first } = targetFixture("gate independent");
	const held = createdWorkflow("gate independent held", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(held);
	await startWorkflow(held, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-ind" }, cfg, silent);
	const free = createdWorkflow("gate independent free", [{ description: "solo" }]);
	const [solo] = listSteps(free);
	await startWorkflow(free, cfg, silent, [solo.id]);
	assert.equal(runsOfJob(solo.id).length, 1, "the free workflow ran during the pause");
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	assert.equal(runsOfJob(solo.id).length, 1, "and nothing of it was launched again");
	assert.equal(runsOfJob(two.id).length, 1, "the held turn ran once");
});

// --- the review findings of the release: each one is a race or a stop the release must survive ---

test("a result that arrives while the release's retry is still being sent waits for the retry's row, and is judged once, after the retry", async () => {
	withholdNext.clear();
	answerWithheld();
	quotaOn();
	const { target, first } = targetFixture("release defer");
	const wf = createdWorkflow("release defer run", [{ description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 2 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "a file", sessionId: "s-defer" }, cfg, silent);
	assert.equal(runsOfJob(step.id).length, 2, "the exec run and its judge");
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-defer" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]]);
	// The retry's request is still under way when the result of its run comes back.
	withholdNext.add(step.id);
	assert.equal(resume(target.id), true);
	await until(() => withheldAnswers.length === 1);
	assert.equal(runsOfJob(step.id).length, 3, "the retry was sent");
	await onStepResult(step.id, { ok: true, result: "a second file", sessionId: "s-defer" }, cfg, silent);
	assert.equal(runsOfJob(step.id).length, 3, "its judge waits: the step's key is still the retry's row");
	assert.equal(getStep(step.id)?.status, "pending", "the step is not in flight while it waits");
	answerWithheld();
	await until(() => runsOfJob(step.id).length === 4);
	await onStepResult(step.id, { ok: true, result: ACCEPT, sessionId: "s-defer" }, cfg, silent);
	await releasedOf(target.id);
	assert.equal(getStep(step.id)?.status, "done", "judged once, and accepted");
	assert.equal(runsOfJob(step.id).length, 4, "the exec run, its judge, the retry and the judge of the retry: no more");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing is left held");
	quotaOff();
});

test("a pipeline retry the release launches is refused at its launch, and the next retry waits its interval while the Target resumes", async () => {
	const { target, first } = targetFixture("release pipeline interval");
	// A pipeline of its own (its source is not the shared failing one), trusted until the pause takes its trust away.
	const revocable = insertPipeline({ source: "name: revocable\nsteps:\n  - run: exit 1\n", approve: true });
	const wf = commandWorkflow("release pipeline interval run", [
		{ description: "run the checks", options: { kind: "command", pipelineId: revocable.id, pipelineInputs: {}, maxRetries: 2, retryIntervalSeconds: 1 } },
	], first.id);
	const [command] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [command.id]);
	pauseTarget(target.id);
	await until(() => heldOf(target.id, wf).length === 1);
	assert.deepEqual(heldOf(target.id, wf), [[command.id, "pipeline"]]);
	// The pipeline loses its trust during the pause: the release's launch is refused at the start, a failure that ran nothing.
	open().prepare("UPDATE pipelines SET trusted_hash = NULL WHERE id = ?").run(revocable.id);
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	// Each refused attempt is a failure with a retry left: the interval is waited (not dropped), and the attempts go on until none is left.
	await until(() => getStep(command.id)?.status === "failed", 20_000);
	assert.equal(getStep(command.id)?.retryCount, 2, "both retries counted once, and none was dropped");
	assert.equal(pipelineRunsOf(wf), 1, "only the first attempt ran: each later one was refused at its start");
	assert.equal(heldOf(target.id, wf).length, 0, "nothing is left held");
});

test("a held retry whose launch reads the quota takes its count and stops saying it is given back in one step, so a stop cannot take it twice", async () => {
	quotaOn();
	const { target, first } = targetFixture("release retry mark");
	const wf = createdWorkflow("release retry mark run", [{ description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 2 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "a file", sessionId: "s-mark" }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("the file is empty"), sessionId: "s-mark" }, cfg, silent);
	assert.equal(getStep(step.id)?.retryCount, 0, "given back while it is held");
	await resumeAtReading(target.id);
	assert.equal(getStep(step.id)?.retryCount, 1, "taken by the release, which is reading the quota for the retry");
	assert.equal((listHeldOperations(target.id)[0]?.replay as { retryReleased?: boolean } | undefined)?.retryReleased, false, "the row no longer says the count is given back");
	answerHeldReads();
	holdQuotaReads(false);
	await releasedOf(target.id);
	assert.equal(getStep(step.id)?.retryCount, 1, "counted once in all");
	assert.equal(runsOfJob(step.id).length, 3, "the exec run, its judge and the retry");
	quotaOff();
});

test("a stop during the quota read of a held judge: the boot puts its step back to pending, and the judge runs once after the release", async () => {
	const { target, first } = targetFixture("release boot judge");
	const wf = createdWorkflow("release boot judge run", [{ description: "write the file", options: { acceptanceCriteria: "exact" } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "a file", sessionId: "s-boot" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]]);
	// The state a stop leaves while the release reads the quota for the judge: the Target resumed, the judge's row unsent,
	// and its step taken in flight by the release. No release is running.
	resumeTarget(target.id);
	assert.equal(resumeHeldStep(step.id), true);
	assert.equal(getStep(step.id)?.status, "running");
	// The boot: nothing was sent, so nothing is followed, and the step goes back to pending. The row stays for the release.
	assert.equal(followSentHeldWorkAtBoot(silent), 0);
	assert.equal(getStep(step.id)?.status, "pending");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]], "the row stays");
	const before = dispatches.length;
	startTargetRelease(target.id, cfg, silent);
	await until(() => runsOfJob(step.id).length === 2);
	await onStepResult(step.id, { ok: true, result: ACCEPT, sessionId: "s-boot" }, cfg, silent);
	await releasedOf(target.id);
	assert.equal(dispatchesAfter(before).filter((d) => d.jobId === step.id).length, 1, "the judge went out once");
	assert.equal(getStep(step.id)?.status, "done", "judged and accepted");
});

test("a held engine run whose step was unticked during the pause does not run; the engine takes its turn for the next ticked step", async () => {
	const { target, first } = targetFixture("release unticked");
	const wf = createdWorkflow("release unticked run", [{ description: "one" }, { description: "two" }, { description: "three" }], first.id);
	const [one, two, three] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id, three.id]);
	pauseTarget(target.id);
	await onStepResult(one.id, { ok: true, result: "one done", sessionId: "s-unt" }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the engine's turn is held");
	// Step two's own engine run is held as well, the way a pre-start check holds a queued run.
	holdLaunchIfPaused(wf, { stepId: two.id, kind: "exec", replay: null }, silent);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"], [two.id, "exec"]]);
	// The operator unticks step two during the pause.
	open().prepare("UPDATE steps SET selected = 0 WHERE id = ?").run(two.id);
	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(three.id).length === 1);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 0, "the unticked step did not run");
	assert.equal(runsOfJob(three.id).length, 1, "the next ticked step ran once");
});

test("two ▶ runs of one workflow that start at once: one goes out, the other is refused", async () => {
	const wf = createdWorkflow("manual race run", [{ description: "one" }, { description: "two" }]);
	const [one, two] = listSteps(wf);
	const outcomes = await Promise.allSettled([runStep(wf, one.id, cfg, silent), runStep(wf, two.id, cfg, silent)]);
	assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1, "one of the two runs is refused");
	await until(() => runsOfJob(one.id).length + runsOfJob(two.id).length === 1);
	await sleep(300);
	assert.equal(runsOfJob(one.id).length + runsOfJob(two.id).length, 1, "one run went out for the workflow");
});

test("while the Target resumes a ▶ is held and runs after the release, and a step with held work of its Target is refused until that work is released", async () => {
	quotaOn();
	const { target, first } = targetFixture("release manual resume");
	const wf = createdWorkflow("release manual resume run", [{ description: "one" }], first.id);
	const [one] = listSteps(wf);
	// Another workflow of the same Target holds a ▶ run: the release launches it first, and its quota reading is the one held.
	const other = createdWorkflow("release manual resume other", [{ description: "two" }], first.id);
	const [two] = listSteps(other);
	pauseTarget(target.id);
	// Paused: a ▶ is refused, whichever step it is for.
	assert.equal(((await errorOf(() => runStep(wf, one.id, cfg, silent))) as Error).name, "TargetPausedError");
	holdLaunchIfPaused(other, { stepId: two.id, kind: "exec", replay: { manual: true } }, silent);
	await resumeAtReading(target.id);
	// While the release reads the quota: a ▶ of step one, which holds nothing, is accepted; its launch is held for the release.
	await runStep(wf, one.id, cfg, silent);
	assert.equal(runsOfJob(one.id).length, 0, "accepted, not sent: the release launches it in order");
	// A ▶ of step two, which holds work already, is refused until that work is released.
	assert.equal(((await errorOf(() => runStep(other, two.id, cfg, silent))) as Error).name, "TargetPausedError");
	answerHeldReads();
	holdQuotaReads(false);
	await until(() => runsOfJob(one.id).length === 1 && runsOfJob(two.id).length === 1);
	await releasedOf(target.id);
	assert.equal(runsOfJob(two.id).length, 1, "the other workflow's held ▶ went out once");
	assert.equal(runsOfJob(one.id).length, 1, "the ▶ run of step one went out once, after the release");
	quotaOff();
});

test("the broker reports a held recovery started before its relaunch is answered: it is followed, and counted once", async () => {
	withholdNext.clear();
	answerWithheld();
	const { target, first } = targetFixture("release recovery early");
	const wf = createdWorkflow("release recovery early run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-early" }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-early" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	pauseTarget(target.id);
	const answer = await preflightRecoveryRun(rec.id, rec.callbackToken, silent);
	assert.equal(answer.proceed, false, "the pre-start check answers target_paused");
	// The relaunch's request is still under way when the broker reports the recovery started.
	withholdNext.add(rec.id);
	assert.equal(resume(target.id), true);
	await until(() => withheldAnswers.length === 1);
	assert.equal(reclaimHeldRecovery(rec.id, silent), true, "the early started callback takes the run back");
	assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once while the relaunch's answer is out");
	answerWithheld();
	await releasedOf(target.id);
	assert.equal(getStep(step.id)?.recoveryCount, 1, "counted once in all");
	assert.equal(listRecoveries(wf).length, 1, "no second recovery");
});

test("a held recovery's relaunch is measured from the relaunch: a pause of hours does not give its run up as timed out", async () => {
	const { target, first } = targetFixture("release recovery clock");
	const wf = createdWorkflow("release recovery clock run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-clock" }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-clock" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	pauseTarget(target.id);
	const answer = await preflightRecoveryRun(rec.id, rec.callbackToken, silent);
	assert.equal(answer.proceed, false);
	// The recovery started two days ago: the pause came long after its first run.
	const longAgo = new Date(Date.now() - 48 * 3_600_000).toISOString();
	open().prepare("UPDATE recoveries SET started_at = ?, run_started_at = NULL WHERE id = ?").run(longAgo, rec.id);
	assert.equal(resume(target.id), true);
	await until(() => runsOfJob(rec.id).length === 2);
	await releasedOf(target.id);
	expireStale(cfg, silent);
	assert.equal(getRecovery(rec.id)?.status, "running", "not given up: its clock starts at the relaunch");
});

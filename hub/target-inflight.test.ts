/**
 * The work that was in flight when a Target's pause came (docs/targets.md, "Pausing a
 * Target"): what each run saves, and what follows it is held once, with its replay data,
 * and nothing is launched. Covers the judge, the retries (after a rejection, a timeout,
 * a pipeline failure, and a retry that was already waiting), the branch agents, the
 * recovery and the step after its relaunch, the pre-start checks of queued runs, the
 * drops (abort, delete, force, reset), and the quota waits that existed before the pause.
 *
 * Counted by what the fake broker received and by the pipeline runs written, not by what
 * the hub says. Same conventions as target-guard.test.ts: a throwaway TARGET_HOME, the fake
 * broker below records each dispatch and never calls back (a dispatched run stays queued).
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

const dispatches: { path: string; jobId: string }[] = [];
/** The kills the broker received (a timed-out run is killed before its retry's interval starts). */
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
	runQuotaWaitTick,
	saveQuotaSettingsMarkingWaits,
	setWorkflowStepSelection,
	startWorkflow,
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
const { pauseTarget } = await import("./target-pause.ts");
const { installTargetWakes, uninstallTargetWakes } = await import("./target-wake.ts");
const { loadConfig } = await import("./config.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);
// Reporting on for the whole file: the report queue is where the tests read what was stored.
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

const pipelineRunsOf = (workflowId: string): number =>
	(open().prepare("SELECT COUNT(*) AS n FROM pipeline_runs WHERE workflow_id = ?").get(workflowId) as { n: number }).n;

/** The kinds of the report events a workflow queued (reporting is on for this file). */
const reportKindsOf = (workflowId: string): string[] =>
	(open().prepare("SELECT kind FROM report_events WHERE workflow_id = ?").all(workflowId) as { kind: string }[]).map((r) => r.kind);

const PASS_PIPELINE = `name: pass\nsteps:\n  - run: echo ok\n`;
const FAIL_PIPELINE = `name: fail\nsteps:\n  - run: exit 1\n`;
const passPipeline = insertPipeline({ source: PASS_PIPELINE, approve: true });
const failPipeline = insertPipeline({ source: FAIL_PIPELINE, approve: true });

const REJECT = (reason: string) => JSON.stringify({ ok: false, reason });
const ACCEPT = JSON.stringify({ ok: true, reason: "fine" });

// --- what a run saves, and what follows it ----------------------------------------

test("a run in flight when the pause came: its result and session are stored, and its judge is held once", async () => {
	const { target, first } = targetFixture("judge held");
	const wf = insertedWorkflow("judged run", [{ description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(runsOf(wf), 1, "the exec run reached the broker");

	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: "file written", sessionId: "s-judged" }, cfg, silent);

	const after = getStep(step.id);
	assert.equal(after?.result, "file written", "the result is stored");
	assert.equal(after?.sessionId, "s-judged", "the session is stored");
	assert.equal(after?.phase, "judge", "the step is in its judge phase");
	assert.equal(runsOf(wf), 1, "no judge reached the broker");
	const held = heldRowOf(target.id, wf);
	assert.equal(held.kind, "judge");
	assert.equal(held.stepId, step.id);
	assert.equal((held.replay as { mode: string }).mode, "judge", "the replay data says it is a judge");
	assert.equal(getWorkflow(wf)?.status, "running", "the run keeps its badge");

	// A Start later does not take the held judge's step up as an exec run: the hold owns it.
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(runsOf(wf), 1, "the engine launched nothing for the held step");
	assert.equal(getStep(step.id)?.phase, "judge", "its phase is kept");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "judge"]], "still one held judge");
});

test("a step without a judge becomes done, its report is stored, and the next step is the held turn", async () => {
	const { target, first } = targetFixture("no judge");
	// A claude hook with a workdir, so its usage is reported (insertWorkflow's hook has no runtime to report with).
	const wf = createdWorkflow("two plain steps", [{ description: "first" }, { description: "second" }], first.id);
	const [one, two] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [one.id, two.id]);
	pauseTarget(target.id);

	await onStepResult(one.id, { ok: true, result: "first done", sessionId: "s-one" }, cfg, silent);

	assert.equal(getStep(one.id)?.status, "done", "the step without a judge is done");
	assert.equal(getStep(one.id)?.result, "first done");
	assert.ok(reportKindsOf(wf).includes("step.done"), "its done event is reported");
	assert.ok(reportKindsOf(wf).includes("usage.snapshot"), "its usage is reported");
	assert.equal(getStep(two.id)?.status, "pending", "the next step did not start");
	assert.equal(runsOf(wf), 1, "nothing else reached the broker");
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the engine's turn is held");
});

test("the result of a run in flight when the pause came is stored and reported as it is without the pause", async () => {
	const { target, first } = targetFixture("parity");
	const held = createdWorkflow("parity held", [{ description: "the work" }], first.id);
	const free = createdWorkflow("parity free", [{ description: "the work" }]);
	const [h] = listSteps(held);
	const [f] = listSteps(free);
	await startWorkflow(held, cfg, silent, [h.id]);
	await startWorkflow(free, cfg, silent, [f.id]);
	const heldBefore = reportKindsOf(held).length;
	const freeBefore = reportKindsOf(free).length;

	pauseTarget(target.id);
	await onStepResult(h.id, { ok: true, result: "the same answer", sessionId: "s-parity" }, cfg, silent);
	await onStepResult(f.id, { ok: true, result: "the same answer", sessionId: "s-parity" }, cfg, silent);

	assert.equal(getStep(h.id)?.result, getStep(f.id)?.result, "the same result is stored");
	assert.equal(getStep(h.id)?.sessionId, getStep(f.id)?.sessionId, "the same session is stored");
	assert.equal(getStep(h.id)?.status, getStep(f.id)?.status);
	assert.deepEqual(
		reportKindsOf(held).slice(heldBefore).sort(),
		reportKindsOf(free).slice(freeBefore).sort(),
		"the same events are reported for the result",
	);
	assert.ok(reportKindsOf(held).slice(heldBefore).includes("usage.snapshot"), "its usage is reported");
});

test("a branch agent in flight when the pause came finishes: its result is stored, and what follows is held", async () => {
	const { target, first } = targetFixture("branch in flight");
	const wf = commandWorkflow("branch in flight run", [
		{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } },
		{ description: "the next step" },
	], first.id);
	const [command, next] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [command.id, next.id]);
	await until(() => runsOf(wf) === 1, 20_000);
	assert.equal(getStep(command.id)?.phase, "on_success", "its branch agent is in flight");

	pauseTarget(target.id);
	await onStepResult(command.id, { ok: true, result: "the summary", sessionId: "s-branch" }, cfg, silent);

	assert.equal(getStep(command.id)?.status, "done", "the branch agent's result is stored, and the step is done");
	assert.match(getStep(command.id)?.result ?? "", /the summary/);
	assert.equal(getStep(next.id)?.status, "pending", "the next step did not start");
	assert.equal(runsOf(wf), 1, "nothing else reached the broker");
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the engine's turn is held");
});

test("a last step that finishes completes its workflow and its milestone, and the wake waits", async () => {
	const { target, planner, first } = targetFixture("last step");
	const wf = insertedWorkflow("the only step", [{ description: "the only step" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);

	await onStepResult(step.id, { ok: true, result: "finished", sessionId: "s-last" }, cfg, silent);

	assert.equal(getWorkflow(wf)?.status, "completed", "the last step completes its workflow");
	assert.equal(getTargetDetail(target.id)?.milestones[0]?.status, "done", "and its milestone");
	assert.deepEqual(
		listTargetWakes(target.id, "pending").map((w) => w.reason),
		["milestone_done"],
		"the milestone's wake is queued, not delivered",
	);
	assert.equal(runsOf(planner), 0, "the planner was not woken");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing was held: nothing launches");
});

test("a manual review waits as it does today, and nothing is launched", async () => {
	const { target, first } = targetFixture("manual review");
	const wf = insertedWorkflow("needs a person", [{ description: "needs a person", options: { manualReview: true } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);

	await onStepResult(step.id, { ok: true, result: "ready for review", sessionId: "s-review" }, cfg, silent);

	assert.equal(getStep(step.id)?.status, "waiting", "the step waits for its review");
	assert.equal(getWorkflow(wf)?.status, "waiting");
	assert.equal(runsOf(wf), 1);
	assert.deepEqual(heldOf(target.id, wf), []);
});

test("a final failure fails the workflow as it does today, and nothing is held", async () => {
	const { target, first } = targetFixture("final failure");
	const wf = insertedWorkflow("breaks", [{ description: "breaks" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);

	await onStepResult(step.id, { ok: false, error: "the tool crashed", sessionId: "s-fail" }, cfg, silent);

	assert.equal(getStep(step.id)?.status, "failed");
	assert.equal(getWorkflow(wf)?.status, "failed", "a final failure fails the workflow");
	assert.deepEqual(heldOf(target.id, wf), []);
	assert.equal(runsOf(wf), 1);
});

test("the retry after a judge's rejection is held once, with its reason, and its counted retry given back", async () => {
	const { target, first } = targetFixture("judge retry");
	const wf = insertedWorkflow("retried", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote it", sessionId: "s-retry" }, cfg, silent);
	assert.equal(runsOf(wf), 2, "the exec run and its judge reached the broker");

	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("the file is missing a line"), sessionId: "s-retry" }, cfg, silent);

	assert.equal(runsOf(wf), 2, "the retry was not launched");
	const held = heldRowOf(target.id, wf);
	assert.equal(held.kind, "retry");
	assert.equal((held.replay as { retryReason: string }).retryReason, "the file is missing a line", "the reason is held");
	assert.equal((held.replay as { retryReleased: boolean }).retryReleased, true, "its counted retry is given back");
	assert.equal(getStep(step.id)?.retryCount, 0, "counted once: the held retry is not counted while it waits");
	assert.equal(getStep(step.id)?.status, "pending");
});

test("the retry after a timeout is held once, and the timed-out run is not counted twice", async () => {
	const { target, first } = targetFixture("timeout retry");
	const wf = insertedWorkflow("slow", [{ description: "take your time", options: { maxRetries: 1, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(runsOf(wf), 1);
	// The run has gone silent for an hour: the sweep times it out.
	open().prepare("UPDATE steps SET status = 'running', started_at = ?, last_progress_at = ? WHERE id = ?").run(
		new Date(Date.now() - 3_600_000).toISOString(),
		new Date(Date.now() - 3_600_000).toISOString(),
		step.id,
	);
	const shortCfg = { ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 3_600_000, queuedTimeoutMs: 3_600_000 };

	pauseTarget(target.id);
	expireStale(shortCfg, silent);
	await until(() => heldOf(target.id, wf).length > 0);

	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]]);
	assert.equal((heldRowOf(target.id, wf).replay as { timedOut: boolean }).timedOut, true, "the replay says it timed out");
	assert.equal(getStep(step.id)?.retryCount, 0, "the timeout's retry is counted once: given back while it is held");
	assert.equal(runsOf(wf), 1, "the retry was not launched");
});

test("a retry that was waiting its interval when the pause came is held by the pause itself, and its timer does nothing", async () => {
	const { target, first } = targetFixture("waiting retry");
	const wf = insertedWorkflow("waits", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1, retryIntervalSeconds: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote it", sessionId: "s-wait" }, cfg, silent);
	assert.equal(runsOf(wf), 2);

	// The rejection starts the interval; its call returns only when the interval is over or the pause took it.
	const rejected = onStepResult(step.id, { ok: true, result: REJECT("not yet"), sessionId: "s-wait" }, cfg, silent);
	await until(() => getStep(step.id)?.retryAt !== null && getStep(step.id)?.retryAt !== undefined);
	assert.deepEqual(heldOf(target.id, wf), [], "nothing is held before the pause");

	pauseTarget(target.id);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "the pause holds the retry at once, not when its timer ends");
	assert.equal(getStep(step.id)?.retryAt, null, "the step carries no timer any more");
	await rejected;
	await sleep(1_300);

	assert.equal(runsOf(wf), 2, "the timer that ended later launched nothing");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]], "still one held retry");
	assert.equal(getStep(step.id)?.retryCount, 0, "counted once");
	assert.equal(getWorkflow(wf)?.status, "running", "and nothing was cancelled or failed");
});

// --- pipelines and their branch agents --------------------------------------------

test("a pipeline retry waiting its interval when the pause came is held by the pause itself; its timer starts no run", async () => {
	const { target, first } = targetFixture("pipeline waiting retry");
	const wf = commandWorkflow("pipeline waiting run", [{ description: "run the checks", options: { kind: "command", pipelineId: failPipeline.id, pipelineInputs: {}, maxRetries: 1, retryIntervalSeconds: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	// The failed run schedules its retry, which waits its one-second interval.
	await until(() => getStep(step.id)?.retryAt !== null && getStep(step.id)?.retryAt !== undefined);
	assert.equal(pipelineRunsOf(wf), 1, "the failed run is the only pipeline run so far");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing is held before the pause");

	pauseTarget(target.id);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "pipeline"]], "the pause holds the waiting retry at once");
	assert.equal(getStep(step.id)?.retryAt, null, "the step carries no timer any more");
	assert.equal(getStep(step.id)?.retryCount, 0, "its counted retry is given back while it is held");

	await sleep(1_300);
	assert.equal(pipelineRunsOf(wf), 1, "the timer that ended later started no pipeline run");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "pipeline"]], "still one held retry");
	assert.equal((heldRowOf(target.id, wf).replay as { retry: boolean }).retry, true, "its replay says it is a retry");
	assert.equal(getWorkflow(wf)?.status, "running", "nothing was cancelled or failed");
});

test("a timeout retry waiting its interval when the pause came is held by the pause itself; its timer launches nothing", async () => {
	const { target, first } = targetFixture("timeout waiting retry");
	// A workflow whose hook is in the awb config, so the timed-out run is killed on the broker (the kill is awaited before the interval starts).
	const wf = createdWorkflow("slow waiting", [{ description: "take your time", options: { maxRetries: 1, retryIntervalSeconds: 1 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(runsOf(wf), 1);
	const old = new Date(Date.now() - 3_600_000).toISOString();
	open().prepare("UPDATE steps SET status = 'running', started_at = ?, last_progress_at = ? WHERE id = ?").run(old, old, step.id);
	const shortCfg = { ...cfg, stepHardTimeoutMs: 1_000, stepIdleTimeoutMs: 3_600_000, queuedTimeoutMs: 3_600_000 };
	const killsBefore = aborts;

	expireStale(shortCfg, silent);
	// The timed-out run is killed first; its retry's one-second interval starts once the kill is answered.
	await until(() => aborts > killsBefore);
	await sleep(200);
	assert.notEqual(getStep(step.id)?.retryAt, null, "the retry is waiting its interval");

	pauseTarget(target.id);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]], "the pause holds the waiting retry at once");
	assert.equal(getStep(step.id)?.retryAt, null, "the step carries no timer any more");
	assert.equal(getStep(step.id)?.retryCount, 0, "its counted retry is given back while it is held");

	await sleep(1_300);
	assert.equal(runsOf(wf), 1, "the timer that ended later launched no retry");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "timeout_retry"]], "still one held retry");
	assert.equal((heldRowOf(target.id, wf).replay as { timedOut: boolean }).timedOut, true, "its replay says it timed out");
});

test("the retry of a pipeline is held once, and no second pipeline run exists", async () => {
	const { target, first } = targetFixture("pipeline retry");
	const wf = commandWorkflow("failing pipeline", [{ description: "run the checks", options: { kind: "command", pipelineId: failPipeline.id, pipelineInputs: {}, maxRetries: 1, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(pipelineRunsOf(wf), 1, "the pipeline is running");

	pauseTarget(target.id);
	await until(() => heldOf(target.id, wf).length > 0);

	assert.equal(pipelineRunsOf(wf), 1, "the failed run's retry started no second pipeline run");
	const held = heldRowOf(target.id, wf);
	assert.equal(held.kind, "pipeline");
	assert.equal(held.stepId, step.id);
	assert.equal((held.replay as { retry: boolean }).retry, true, "the replay says it is a retry");
	assert.equal((held.replay as { retryReleased: boolean }).retryReleased, true);
	assert.equal(getStep(step.id)?.retryCount, 0, "counted once");
});

test("the on-success agent is held with the pipeline's report, and no agent reached the broker", async () => {
	const { target, first } = targetFixture("on success");
	const wf = commandWorkflow("passing pipeline", [{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);

	await until(() => heldOf(target.id, wf).length > 0);

	const held = heldRowOf(target.id, wf);
	assert.equal(held.kind, "branch");
	assert.equal(held.stepId, step.id);
	const branch = (held.replay as { branchTask: { branch: string; task: string } }).branchTask;
	assert.equal(branch.branch, "on_success");
	assert.equal(branch.task, "summarize the run", "the branch task is held");
	assert.match(getStep(step.id)?.result ?? "", /^The hub ran the pipeline "pass" before this step: success\./, "the pipeline's report opens the step's result");
	assert.match(getStep(step.id)?.result ?? "", /✓ echo ok/, "the report lists the command that ran");
	assert.match(getStep(step.id)?.result ?? "", /--- echo ok ---\nok/, "and what it printed");
	assert.equal(runsOf(wf), 0, "no branch agent reached the broker");
});

test("the on-failure agent is held with the pipeline's report, and the failed run fails nothing yet", async () => {
	const { target, first } = targetFixture("on failure");
	const wf = commandWorkflow("failing pipeline with a fixer", [{ description: "run the checks", options: { kind: "command", pipelineId: failPipeline.id, pipelineInputs: {}, onFailureTask: "look at the failure", maxRetries: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	pauseTarget(target.id);

	await until(() => heldOf(target.id, wf).length > 0);

	const held = heldRowOf(target.id, wf);
	assert.equal(held.kind, "branch");
	const branch = (held.replay as { branchTask: { branch: string; task: string } }).branchTask;
	assert.equal(branch.branch, "on_failure");
	assert.equal(branch.task, "look at the failure");
	assert.match(getStep(step.id)?.result ?? "", /^The hub ran the pipeline "fail" before this step: failure\./, "the pipeline's report opens the step's result");
	assert.match(getStep(step.id)?.result ?? "", /✗ exit 1/, "the report lists the command that failed");
	assert.equal(runsOf(wf), 0, "no branch agent reached the broker");
	assert.equal(getWorkflow(wf)?.status, "running", "the run is not failed while its agent is held");
});

// --- Failure recovery ----------------------------------------------------------------

const RECOVERABLE: Spec = { description: "write the word hello", options: { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } };

test("a recovery of a step that failed for good is held once, with what failed and why, and it counts no recovery", async () => {
	const { target, first } = targetFixture("recovery held");
	const wf = createdWorkflow("recovery held run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-rec" }, cfg, silent);
	const judged = runsOf(wf);

	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("it says hello"), sessionId: "s-rec" }, cfg, silent);

	assert.equal(listRecoveries(wf).length, 0, "no recovery run was created");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "no recovery was counted");
	assert.equal(runsOf(wf), judged, "no recovery agent reached the broker");
	assert.equal(getWorkflow(wf)?.status, "recovering", "the held recovery keeps its badge");
	const held = heldRowOf(target.id, wf);
	assert.equal(held.kind, "recovery");
	assert.equal(held.stepId, step.id);
	assert.deepEqual((held.replay as { recovery: unknown }).recovery, {
		failureKind: "judge_rejected",
		reason: "rejected by the judge after 0 retry(ies): it says hello",
	});
});

test("the step after a recovery's relaunch is held once as the engine's turn, and the recovery is settled", async () => {
	const { target, first } = targetFixture("relaunch");
	const wf = createdWorkflow("relaunch run", [RECOVERABLE, { description: "the next step" }], first.id);
	const [failing] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [failing.id]);
	await onStepResult(failing.id, { ok: true, result: "wrote hello", sessionId: "s-relaunch" }, cfg, silent);
	await onStepResult(failing.id, { ok: true, result: REJECT("still hello"), sessionId: "s-relaunch" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	assert.ok(rec, "the recovery run started");
	assert.equal(rec.status, "running");
	const before = runsOf(wf);

	pauseTarget(target.id);
	await relaunchFromRecovery(rec.id, "the file now says goodbye", cfg, silent);

	assert.equal(getRecovery(rec.id)?.status, "relaunched");
	assert.equal(getWorkflow(wf)?.status, "running");
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the step after the relaunch is the held turn");
	assert.equal(runsOf(wf), before, "nothing was launched");
});

test("a recovery that gives up fails its workflow as it does today, while the pause stands", async () => {
	const { target, first } = targetFixture("gives up");
	const wf = createdWorkflow("gives up run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-give" }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still wrong"), sessionId: "s-give" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	assert.ok(rec);

	pauseTarget(target.id);
	await onRecoveryResult(rec.id, { ok: false, error: "the recovery agent crashed" }, silent);

	assert.equal(getRecovery(rec.id)?.status, "gave_up");
	assert.equal(getWorkflow(wf)?.status, "failed", "a recovery that gives up fails the workflow");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing was held for it");
});

// --- queued runs: the pre-start check ----------------------------------------------------

/** A workflow whose first step is a pipeline (its report is handed to the next agent step), with its second step queued at the broker. */
async function queuedAgentStep(targetId: string, milestoneId: string) {
	const wf = commandWorkflow("queued agent", [{ description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {} } }, { description: "the agent step" }], milestoneId);
	const [pipelineStep, agentStep] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [pipelineStep.id, agentStep.id]);
	await until(() => getStep(agentStep.id)?.status === "queued");
	return { wf, pipelineStep, agentStep, targetId };
}

test("a queued step is answered proceed false with target_paused; its dispatch's reports are given back; the same check gets the same answer", async () => {
	const { target, first } = targetFixture("queued step");
	const { wf, pipelineStep, agentStep } = await queuedAgentStep(target.id, first.id);
	assert.equal(getStep(pipelineStep.id)?.pendingReportDelivered, true, "the agent's dispatch took the pipeline's report");

	pauseTarget(target.id);
	const token = getStep(agentStep.id)?.callbackToken ?? "";
	const answer = await preflightStepRun(agentStep.id, token, silent);
	assert.deepEqual(answer, { proceed: false, reason: "target_paused" });

	assert.equal(getStep(agentStep.id)?.status, "pending", "the queued run is out of flight");
	assert.equal(getStep(pipelineStep.id)?.pendingReportDelivered, false, "what its dispatch consumed is given back");
	assert.deepEqual(heldOf(target.id, wf), [[agentStep.id, "exec"]], "its operation is held");
	assert.equal(getStepRunRecord(agentStep.id)?.targetHeld, true);

	const again = await preflightStepRun(agentStep.id, token, silent);
	assert.deepEqual(again, { proceed: false, reason: "target_paused" }, "the repeated check gets the same answer");
	assert.equal(heldOf(target.id, wf).length, 1, "held once");
});

test("a queued run that started anyway is followed and leaves nothing held", async () => {
	const { target, first } = targetFixture("started anyway");
	const { wf, pipelineStep, agentStep } = await queuedAgentStep(target.id, first.id);
	pauseTarget(target.id);
	const token = getStep(agentStep.id)?.callbackToken ?? "";
	await preflightStepRun(agentStep.id, token, silent);
	assert.equal(heldOf(target.id, wf).length, 1);

	const followed = reclaimDeferredRun(agentStep.id, token, silent);

	assert.equal(followed, true, "the run that started is followed");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing stays held");
	assert.equal(getStep(agentStep.id)?.status, "running", "the step is in flight again");
	assert.equal(getStep(pipelineStep.id)?.pendingReportDelivered, true, "the report is consumed again");
	assert.deepEqual(await preflightStepRun(agentStep.id, token, silent), { proceed: true }, "a started run is never held again");
});

test("a queued recovery is answered proceed false with target_paused, gives its count back, and a recovery that started anyway is followed", async () => {
	const { target, first } = targetFixture("queued recovery");
	const wf = createdWorkflow("queued recovery run", [RECOVERABLE], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-q" }, cfg, silent);
	await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: "s-q" }, cfg, silent);
	const [rec] = listRecoveries(wf);
	assert.ok(rec);
	assert.equal(getStep(step.id)?.recoveryCount, 1, "the recovery was counted when it started");

	pauseTarget(target.id);
	const answer = await preflightRecoveryRun(rec.id, rec.callbackToken, silent);
	assert.deepEqual(answer, { proceed: false, reason: "target_paused" });
	assert.equal(getRecovery(rec.id)?.status, "running", "the recovery row is kept");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "its count is given back while it is held");
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "recovery"]]);
	assert.deepEqual(await preflightRecoveryRun(rec.id, rec.callbackToken, silent), { proceed: false, reason: "target_paused" }, "the same answer again");
	assert.equal(heldOf(target.id, wf).length, 1);

	assert.equal(reclaimHeldRecovery(rec.id, silent), true, "the broker started it anyway: followed");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing stays held");
	assert.equal(getStep(step.id)?.recoveryCount, 1, "counted again, once");
});

// --- drops: abort, delete, force, reset -----------------------------------------------

/** A judged step whose rejected retry is held by a pause (the hold the drops below remove). */
async function heldRetry(name: string) {
	const { target, first } = targetFixture(name);
	const wf = insertedWorkflow(`${name} run`, [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1, retryIntervalSeconds: 0 } }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote it", sessionId: `s-${name}` }, cfg, silent);
	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: REJECT("no"), sessionId: `s-${name}` }, cfg, silent);
	assert.deepEqual(heldOf(target.id, wf), [[step.id, "retry"]]);
	return { target, wf, step };
}

test("aborting a step with a held operation drops it, and the step ends as aborted", async () => {
	const { target, wf, step } = await heldRetry("abort held");
	await abortStep(wf, step.id, silent);
	assert.deepEqual(heldOf(target.id, wf), [], "the hold is dropped");
	assert.equal(getStep(step.id)?.status, "failed", "the step ends as aborted");
	assert.equal(getWorkflow(wf)?.status, "failed");
	assert.equal(runsOf(wf), 2, "nothing was launched by the abort");
});

test("deleting a step with a held operation drops it", async () => {
	const { target, wf, step } = await heldRetry("delete held");
	removeStep(wf, step.id);
	assert.equal(getStep(step.id), null, "the step is gone");
	assert.deepEqual(heldOf(target.id, wf), [], "the hold is dropped with it");
});

test("forcing a step with a held operation drops it", async () => {
	const { target, wf, step } = await heldRetry("force held");
	forceStepStatus(wf, step.id, "done", silent);
	assert.equal(getStep(step.id)?.status, "done");
	assert.deepEqual(heldOf(target.id, wf), [], "the hold is dropped");
});

test("restarting a workflow with a held operation drops it, and its steps start over", async () => {
	const { target, wf, step } = await heldRetry("reset held");
	pauseWorkflow(wf);
	await restartWorkflow(wf, cfg, silent, [step.id]);
	// The retry's hold is dropped; the restart's own advance holds the engine's turn for the reset step.
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the retry's hold is dropped, the restart's turn is held");
	assert.equal(getStep(step.id)?.retryCount, 0);
	assert.equal(getStep(step.id)?.status, "pending");
});

test("abort works on a running step as it does today: the step is killed and ends failed", async () => {
	const { target, first } = targetFixture("abort running");
	const wf = insertedWorkflow("running", [{ description: "keep going" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(getStep(step.id)?.status, "queued", "the run is in flight");

	await abortStep(wf, step.id, silent);

	assert.equal(getStep(step.id)?.status, "failed");
	assert.deepEqual(heldOf(target.id, wf), []);
});

// --- quota waits that existed before the pause -------------------------------------------

function quotaReading(runner: string, usedPercent: number) {
	const resetsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
	return {
		runner,
		accountKey: "d3-account",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [{ kind: "five_hour", scope: null, usedPercent, resetsAt, windowMinutes: 300 }],
	} as never;
}

test("the control: without a pause, the same quota wait resumes once usage falls", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 99);
	const { first } = targetFixture("quota control");
	const wf = createdWorkflow("control waiting for quota", [{ description: "the work" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	const wait = getActiveQuotaWait(wf);
	assert.ok(wait, "the launch waits for quota");
	assert.equal(runsOf(wf), 0);

	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 10);
	open().prepare("UPDATE quota_waits SET next_check_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", wait.id);
	await runQuotaWaitTick(cfg, silent, "tick");
	await until(() => runsOf(wf) === 1);
	assert.equal(getActiveQuotaWait(wf) ?? null, null, "without a pause the wait is cleared");
	assert.equal(runsOf(wf), 1, "and the run is launched: the paused cases below launch nothing for the same flow");
});

test("a quota wait from before the pause stays as it was: nothing launches when usage falls, on Recheck now, on Resume, or on a settings change", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 99);
	const { target, first } = targetFixture("quota wait");
	const wf = createdWorkflow("waiting for quota", [{ description: "the work" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	const wait = getActiveQuotaWait(wf);
	assert.ok(wait, "the launch waits for quota");
	assert.equal(runsOf(wf), 0);

	pauseTarget(target.id);
	const sameWait = () => getActiveQuotaWait(wf)?.id === wait.id;

	// Usage falls, and the tick comes round (the wait is due).
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 10);
	open().prepare("UPDATE quota_waits SET next_check_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", wait.id);
	await runQuotaWaitTick(cfg, silent, "tick");
	assert.equal(runsOf(wf), 0, "the tick launched nothing");
	assert.ok(sameWait(), "the wait is still there");

	// Recheck now.
	await recheckQuotaWait(wf, cfg, silent, "api");
	assert.equal(runsOf(wf), 0, "Recheck now launched nothing");
	assert.ok(sameWait());

	// Resume: the operator pauses the wait and resumes it.
	pauseWorkflow(wf);
	await resumeWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(runsOf(wf), 0, "Resume launched nothing");
	assert.ok(sameWait());

	// A settings change re-evaluates the waits.
	const change = saveQuotaSettingsMarkingWaits({ thresholdPercent: 80 });
	await recheckQuotaWaitsAfterSettingsChange(change, cfg, silent);
	assert.equal(runsOf(wf), 0, "the settings change launched nothing");
	assert.ok(sameWait(), "the wait is still there after every path");
	assert.deepEqual(heldOf(target.id, wf), [], "nothing was held: the wait keeps the launch");
});

test("a run cut by the usage limit during the pause still gets its quota wait", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) => quotaReading(runner as string, 10);
	const { target, first } = targetFixture("cut during pause");
	const wf = createdWorkflow("cut run", [{ description: "a long task" }], first.id);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	assert.equal(runsOf(wf), 1, "the run started");

	pauseTarget(target.id);
	await onStepResult(step.id, { ok: false, error: "usage limit reached", usageLimit: { resetsAt: new Date(Date.now() + 3_600_000).toISOString() } } as never, cfg, silent);

	const wait = getActiveQuotaWait(wf);
	assert.ok(wait, "the cut run got its quota wait");
	assert.equal(wait.origin, "usage_limit");
	assert.equal(runsOf(wf), 1, "nothing was relaunched");
	_quotaLaunchImpl.read = null;
});

// --- what must not change for a workflow whose Target is not paused -----------------------

test("a workflow of no paused Target runs the judge and the retry as before", async () => {
	const wf = insertedWorkflow("free judged run", [{ description: "write it", options: { acceptanceCriteria: "exact", maxRetries: 1, retryIntervalSeconds: 0 } }]);
	const [step] = listSteps(wf);
	await startWorkflow(wf, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote it", sessionId: "s-free" }, cfg, silent);
	assert.equal(runsOf(wf), 2, "the judge was launched");
	await onStepResult(step.id, { ok: true, result: REJECT("again"), sessionId: "s-free" }, cfg, silent);
	await until(() => runsOf(wf) === 3);
	assert.equal(getStep(step.id)?.retryCount, 1, "the retry was counted and launched");
});

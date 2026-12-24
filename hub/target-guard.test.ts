/**
 * The launch guard of a paused Target (target-guard.ts; workflow.ts startCommandStep
 * and beginRecovery; runner.ts dispatchStep): with the Target paused, nothing that
 * starts work launches. What the engine would launch is held once, with its replay
 * data, and the workflow keeps its badge. Counted by what the broker and the pipeline
 * runs received, not by what the hub says.
 *
 * Same conventions as target-pause.test.ts: a throwaway TARGET_HOME, a fake awb hook
 * that records each dispatch by its path and never calls back, and the engine driven
 * through its own functions.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-guard-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const {
	getStep,
	getWorkflow,
	insertStep,
	insertWorkflow,
	listRecoveries,
	listSteps,
	open,
	saveReportSettings,
	setWorkflowStatus,
} = await import("./db.ts");
const { getStepRunRecord } = await import("./quota-preflight.ts");
const { createWorkflow } = await import("./workflow.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { _quotaLaunchImpl, listQuotaWaits } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-settings.ts");
const {
	addStep,
	continueStep,
	editStep,
	expireStale,
	onStepResult,
	pauseWorkflow,
	reconcileOrphanRetryWaits,
	removeStep,
	restartWorkflow,
	resumeWorkflow,
	runStep,
	setSchedule,
	setWorkflowStepSelection,
	startWorkflow,
} = await import("./workflow.ts");
const { runSchedulerTick } = await import("./scheduler.ts");
const { TargetPausedError } = await import("./target-guard.ts");
const {
	addMilestone,
	createTarget,
	getTarget,
	listHeldOperations,
	setTargetPlanner,
	setWorkflowMilestone,
	updateMilestone,
} = await import("./targets-store.ts");
const { pauseTarget } = await import("./target-pause.ts");
const { installTargetWakes, uninstallTargetWakes } = await import("./target-wake.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);
// Reporting on for the whole file: the report queue is where the tests see step.started.
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the fake broker ---------------------------------------------------------

/** Every dispatch the broker received: the hook it went to and the job (step or recovery) it carried. */
const dispatches: { path: string; jobId: string }[] = [];
const broker = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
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
// Nothing here reaches a real broker: the awb config names the fake one, so every hook (also the ones createWorkflow writes) goes to it.
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerAddress.port, hooks: {} }));

const server = createServer(cfg, silent);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const serverAddress = server.address();
if (!serverAddress || typeof serverAddress === "string") throw new Error("server did not bind a port");
const baseUrl = `http://127.0.0.1:${serverAddress.port}`;

test.after(() => {
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
	uninstallTargetWakes();
	server.close();
	broker.close();
});

async function call(method: string, route: string): Promise<{ status: number; json: any }> {
	const res = await fetch(`${baseUrl}${route}`, { method, headers: { authorization: `Bearer ${cfg.adminToken}` } });
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : null };
}

// --- helpers -----------------------------------------------------------------

let seq = 0;

/** A workflow on the fake broker, with one agent step per description. */
function workflowOn(name: string, descriptions: string[] = ["work"]): string {
	const id = `wf-guard-${++seq}`;
	insertWorkflow({
		id,
		name,
		agentName: `agent-${id}`,
		hookUrl: `${hookBase}/${id}`,
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	for (const description of descriptions) insertStep(id, description);
	return id;
}

/** How many dispatches went to the hook of a workflow (its own hook path, whatever its name). */
const dispatchesTo = (workflowId: string): number => {
	const hook = new URL(getWorkflow(workflowId)?.hookUrl ?? "http://127.0.0.1/none").pathname;
	return dispatches.filter((d) => d.path === hook).length;
};

/** The held operations of one workflow of a Target, as (step, kind) pairs, in the order held. */
const heldOf = (targetId: string, workflowId: string) =>
	listHeldOperations(targetId)
		.filter((h) => h.workflowId === workflowId)
		.map((h) => [h.stepId, h.kind]);

const pipelineRunsOf = (workflowId: string): number =>
	(open().prepare("SELECT COUNT(*) AS n FROM pipeline_runs WHERE workflow_id = ?").get(workflowId) as { n: number }).n;

/** The callback token of each step, taken before a Start, to see that a held launch does not rotate it. */
const tokensOf = (stepIds: string[]): Record<string, string> =>
	Object.fromEntries(stepIds.map((id) => [id, getStep(id)?.callbackToken ?? ""]));

/**
 * The steps of a workflow, as the guard must leave them: nothing started, no token
 * rotated (when the tokens were taken before), no run recorded, and no quota wait.
 */
function untouched(stepIds: string[], workflowId?: string, tokens?: Record<string, string>): void {
	for (const id of stepIds) {
		const step = getStep(id);
		assert.ok(step, "the step still exists");
		assert.equal(step.status, "pending", `${id}: still pending`);
		assert.equal(step.startedAt, null, `${id}: never started`);
		assert.equal(getStepRunRecord(id), null, `${id}: no run recorded`);
		if (tokens) assert.equal(step.callbackToken, tokens[id], `${id}: no new token`);
	}
	if (workflowId) assert.deepEqual(listQuotaWaits(workflowId), [], "no quota wait");
}

/** A workflow whose hook names a claude harness (createWorkflow writes the hook): the quota gate reads for it. */
function claudeWorkflow(name: string, descriptions: string[]): string {
	const workdir = path.join(tmpHome, `workdir-${++seq}`);
	fs.mkdirSync(workdir, { recursive: true });
	const workflow = createWorkflow(name, { workdir, runner: "claude", model: "haiku", permissionMode: "bypassPermissions" });
	for (const description of descriptions) insertStep(workflow.id, description);
	return workflow.id;
}

const PLAIN_PIPELINE = `name: plain\nsteps:\n  - run: echo held\n`;
const plain = insertPipeline({ source: PLAIN_PIPELINE, approve: true });

/** A Target with its planner, one milestone with a linked workflow, and one skipped milestone with a linked workflow. */
function fixture(name: string) {
	const target = createTarget({ name, status: "active" });
	const planner = workflowOn(`${name} planner`, ["plan the next milestone", "second planner step"]);
	setTargetPlanner(target.id, planner);
	const first = addMilestone(target.id, { title: "First" });
	const skippedMilestone = addMilestone(target.id, { title: "Skipped" });
	const linked = workflowOn(`${name} linked`, ["one", "two"]);
	setWorkflowMilestone(linked, first.id);
	const skipped = workflowOn(`${name} skipped`, ["only"]);
	setWorkflowMilestone(skipped, skippedMilestone.id);
	updateMilestone(target.id, skippedMilestone.id, { skipped: true });
	return { target, planner, first, linked, skipped };
}

// --- the guard at the three places where work starts -------------------------

test("paused: the planner, a linked workflow, one in a skipped milestone and one linked during the pause launch nothing; each start is held once", async () => {
	const { target, planner, first, linked, skipped } = fixture("guard paused");
	pauseTarget(target.id);
	const linkedDuring = workflowOn("guard linked during the pause", ["late"]);
	setWorkflowMilestone(linkedDuring, first.id);
	const before = dispatches.length;
	const plannerStepIds = listSteps(planner).map((s) => s.id);
	const linkedStepIds = listSteps(linked).map((s) => s.id);
	const tokens = tokensOf([...plannerStepIds, ...linkedStepIds]);

	for (const id of [planner, linked, skipped, linkedDuring]) {
		const started = await startWorkflow(id, cfg, silent, listSteps(id).map((s) => s.id));
		assert.equal(started.status, "running", "Start answers as without the pause: the run is running");
	}
	// The same Start asked again: still one held turn per workflow.
	await startWorkflow(linked, cfg, silent, linkedStepIds);
	await startWorkflow(planner, cfg, silent, plannerStepIds);

	assert.equal(dispatches.length, before, "the broker received no run");
	for (const id of [planner, linked, skipped, linkedDuring]) {
		assert.deepEqual(heldOf(target.id, id), [[null, "exec"]], "the engine's turn is held, once");
		assert.equal(dispatchesTo(id), 0);
	}
	untouched(plannerStepIds, planner, tokens);
	untouched(linkedStepIds, linked, tokens);
});

test("paused: Start stores the selection it is given, and asked again with another one stores that one; the turn is held once", async () => {
	const { target, first } = fixture("guard start selection");
	pauseTarget(target.id);
	const run = workflowOn("guard start selection run", ["one", "two"]);
	setWorkflowMilestone(run, first.id);
	const [one, two] = listSteps(run);
	const tokens = tokensOf([one.id, two.id]);

	const started = await startWorkflow(run, cfg, silent, [two.id]);
	assert.equal(started.status, "running", "Start answers as without the pause");
	assert.deepEqual(listSteps(run).map((s) => s.selected), [false, true], "the selection it was given is stored");
	assert.deepEqual(heldOf(target.id, run), [[null, "exec"]]);

	const again = await startWorkflow(run, cfg, silent, [one.id]);
	assert.equal(again.status, "running");
	assert.deepEqual(listSteps(run).map((s) => s.selected), [true, false], "asked again, the newer selection is stored");
	assert.deepEqual(heldOf(target.id, run), [[null, "exec"]], "still one held turn");
	assert.equal(dispatchesTo(run), 0);
	untouched([one.id, two.id], run, tokens);
});

test("paused: a command step's pipeline is not run, and its workflow's turn is held", async () => {
	const { target, first } = fixture("guard pipeline");
	pauseTarget(target.id);
	const command = workflowOn("guard command", []);
	insertStep(command, "run the pipeline", { kind: "command", pipelineId: plain.id, pipelineInputs: {} });
	setWorkflowMilestone(command, first.id);
	const stepIds = listSteps(command).map((s) => s.id);
	const tokens = tokensOf(stepIds);

	await startWorkflow(command, cfg, silent, stepIds);

	assert.equal(getWorkflow(command)?.status, "running");
	assert.equal(pipelineRunsOf(command), 0, "no pipeline run exists");
	assert.equal(startedEventsOf(command), 0, "a held command step emitted no step.started");
	assert.deepEqual(heldOf(target.id, command), [[null, "exec"]]);
	untouched(stepIds, command, tokens);
});

/** Polls until a check holds: the engine settles command runs in the background. */
async function until(check: () => boolean, timeoutMs = 15_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for the engine");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

test("unpaused control: the same command step emits one step.started and runs its pipeline", async () => {
	const workdir = path.join(tmpHome, `command-control-${++seq}`);
	fs.mkdirSync(workdir, { recursive: true });
	const wf = createWorkflow(`guard command control ${seq}`, { workdir });
	const step = addStep(wf.id, "run the pipeline", { kind: "command", pipelineId: plain.id, pipelineInputs: {} });

	await startWorkflow(wf.id, cfg, silent, [step.id]);
	await until(() => getWorkflow(wf.id)?.status === "completed" || getWorkflow(wf.id)?.status === "failed");

	assert.equal(startedEventsOf(wf.id), 1, "the unpaused command step emits step.started (the control sees it)");
	assert.equal(pipelineRunsOf(wf.id), 1, "and its pipeline ran");
});

/** A workflow whose only step is a standalone step (its own launch path), optionally in a milestone. */
function standaloneOnly(name: string, milestoneId?: string): { workflowId: string; stepId: string } {
	const id = `wf-guard-${++seq}`;
	insertWorkflow({
		id,
		name,
		agentName: `agent-${id}`,
		hookUrl: `${hookBase}/${id}`,
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	const step = insertStep(id, "a standalone step", { kind: "standalone", useSubagent: false, standaloneRunner: "claude" } as never);
	if (milestoneId) setWorkflowMilestone(id, milestoneId);
	return { workflowId: id, stepId: step.id };
}

test("paused: a standalone-only workflow launches nothing; the same workflow unpaused reaches its standalone launch", async () => {
	const { target, first } = fixture("guard standalone");
	pauseTarget(target.id);
	const held = standaloneOnly("guard standalone held", first.id);
	const tokens = tokensOf([held.stepId]);

	await startWorkflow(held.workflowId, cfg, silent, [held.stepId]);

	assert.equal(getWorkflow(held.workflowId)?.status, "running", "Start answers as without the pause");
	untouched([held.stepId], held.workflowId, tokens);
	assert.equal(getStep(held.stepId)?.error, null, "nothing failed: the launch never began");
	assert.equal(dispatchesTo(held.workflowId), 0);
	assert.deepEqual(heldOf(target.id, held.workflowId), [[null, "exec"]], "the engine's turn is held");

	// The control: the same kind of step, in no paused Target, does reach its standalone launch.
	const free = standaloneOnly("guard standalone free");
	await startWorkflow(free.workflowId, cfg, silent, [free.stepId]);
	assert.equal(getStep(free.stepId)?.status, "failed", "the unpaused step went on to its launch");
	assert.match(getStep(free.stepId)?.error ?? "", /standalone step's own hook/);
});

test("paused: the engine's turn is the one held operation, and a step added, edited, unticked or deleted meanwhile changes nothing in it", async () => {
	const { target, linked } = fixture("guard turn");
	pauseTarget(target.id);
	await startWorkflow(linked, cfg, silent, listSteps(linked).map((s) => s.id));
	const [turn] = listHeldOperations(target.id).filter((h) => h.workflowId === linked);
	assert.ok(turn);
	const stepIds = listSteps(linked).map((s) => s.id);

	const added = addStep(linked, "added while paused", {});
	editStep(linked, stepIds[0], "edited while paused", {});
	setWorkflowStepSelection(linked, []);
	removeStep(linked, added.id);
	removeStep(linked, stepIds[1]);

	assert.deepEqual(
		listHeldOperations(target.id).filter((h) => h.workflowId === linked),
		[turn],
		"the same operation, held at the same time",
	);
	assert.equal(dispatchesTo(linked), 0);
});

// --- the other starts, answered as without the pause -------------------------

test("paused: Resume, Restart and a manual approval answer as without the pause; their effect is stored and nothing launches", async () => {
	const { target, first } = fixture("guard starts");
	pauseTarget(target.id);

	// Resume: a run the operator paused.
	const resumed = workflowOn("guard resume", ["r1", "r2"]);
	setWorkflowMilestone(resumed, first.id);
	await startWorkflow(resumed, cfg, silent, listSteps(resumed).map((s) => s.id));
	pauseWorkflow(resumed);
	const [resumeFirst] = listSteps(resumed);
	const afterResume = await resumeWorkflow(resumed, cfg, silent, [resumeFirst.id]);
	assert.equal(afterResume.status, "running", "Resume stores the running badge");
	assert.deepEqual(listSteps(resumed).map((s) => s.selected), [true, false], "Resume stores the selection it is given");
	assert.deepEqual(heldOf(target.id, resumed), [[null, "exec"]]);
	assert.equal(dispatchesTo(resumed), 0);

	// Restart: a finished run starts over; its selection is stored, its steps reset.
	const restarted = workflowOn("guard restart", ["x1", "x2"]);
	setWorkflowMilestone(restarted, first.id);
	setWorkflowStatus(restarted, "completed");
	const restartIds = listSteps(restarted).map((s) => s.id);
	const afterRestart = await restartWorkflow(restarted, cfg, silent, restartIds);
	assert.equal(afterRestart.status, "running");
	assert.deepEqual(heldOf(target.id, restarted), [[null, "exec"]]);
	assert.deepEqual(listSteps(restarted).map((s) => s.selected), [true, true], "the selection is stored");
	untouched(restartIds);

	// A manual approval: the gate's step is released, and the next step is the held turn.
	const approval = workflowOn("guard approval", ["gate", "after the gate"]);
	setWorkflowMilestone(approval, first.id);
	const [gate, after] = listSteps(approval);
	open().prepare("UPDATE steps SET status = 'waiting' WHERE id = ?").run(gate.id);
	setWorkflowStatus(approval, "waiting");
	const released = await continueStep(approval, gate.id, cfg, silent);
	assert.equal(released.status, "done", "the approval is stored");
	assert.equal(getWorkflow(approval)?.status, "running");
	assert.deepEqual(heldOf(target.id, approval), [[null, "exec"]]);
	assert.equal(getStep(after.id)?.status, "pending", "the next step did not start");
	assert.equal(dispatchesTo(approval), 0);
	assert.equal(dispatchesTo(resumed) + dispatchesTo(restarted), 0);
});

test("paused: a due scheduled run of a linked workflow launches nothing; its clone, which is in no milestone, is held by its series", async () => {
	const { target, first } = fixture("guard schedule");
	pauseTarget(target.id);
	const armed = workflowOn("guard scheduled", ["tick the schedule", "and then this"]);
	setWorkflowMilestone(armed, first.id);
	const [tick] = listSteps(armed);
	setWorkflowStepSelection(armed, [tick.id]); // the operator unticks the second step before the run is due
	assert.deepEqual(listSteps(armed).map((s) => s.selected), [true, false], "set up: the second step is unticked before the run is due");
	const ARMED_AT = new Date("2026-12-24T08:00:00Z");
	setSchedule(armed, { spec: { kind: "daily", time: "09:00" }, timezone: "UTC" }, { now: ARMED_AT });
	const permissionState = { kind: "unrestricted" as const };

	// The occurrence comes due: the armed workflow would start.
	await runSchedulerTick({ cfg, log: silent, now: new Date("2026-12-24T09:00:30Z"), permissionState: () => permissionState });
	assert.equal(getWorkflow(armed)?.status, "running", "the due run was started as today");
	assert.deepEqual(listSteps(armed).map((s) => s.selected), [true, true], "the due run stored its selection: every task step");
	assert.deepEqual(heldOf(target.id, armed), [[null, "exec"]]);
	assert.equal(dispatchesTo(armed), 0);

	// The first run is over as far as the scheduler is concerned (a held run is still busy otherwise, and
	// the next occurrence would be skipped as busy). Its held turn stays.
	setWorkflowStatus(armed, "completed");
	// The next occurrence: its clone is in no milestone, and its series is the linked one.
	const seriesId = getWorkflow(armed)?.seriesId;
	assert.ok(seriesId, "the armed workflow belongs to a series");
	const clone = open()
		.prepare("SELECT id FROM workflows WHERE series_id = ? AND id != ? AND schedule_state = 'armed' LIMIT 1")
		.get(seriesId, armed) as { id: string } | undefined;
	assert.ok(clone, "the next occurrence is armed as a clone");
	assert.equal(getWorkflow(clone.id)?.milestoneId, null, "the clone is in no milestone");
	const before = dispatches.length;
	await runSchedulerTick({ cfg, log: silent, now: new Date("2026-12-25T09:00:30Z"), permissionState: () => permissionState });
	assert.equal(dispatches.length, before, "the clone's run launched nothing");
	assert.deepEqual(heldOf(target.id, clone.id), [[null, "exec"]], "the clone's turn is held by its series");
});

// --- ▶ refused, and nothing changed -------------------------------------------

test("paused: ▶ answers 409 target_paused and changes nothing", async () => {
	const { target, linked } = fixture("guard run");
	pauseTarget(target.id);
	const stepIds = listSteps(linked).map((s) => s.id);
	const statusBefore = getWorkflow(linked)?.status;
	const heldBefore = listHeldOperations(target.id).length;
	const tokens = tokensOf(stepIds);

	await assert.rejects(runStep(linked, stepIds[0], cfg, silent), (err: unknown) => err instanceof TargetPausedError);

	const res = await call("POST", `/api/workflows/${linked}/steps/${stepIds[0]}/run`);
	assert.equal(res.status, 409, JSON.stringify(res.json));
	assert.equal(res.json.error, "target_paused");
	assert.equal(typeof res.json.message, "string");
	assert.equal(getWorkflow(linked)?.status, statusBefore);
	untouched(stepIds, linked, tokens);
	assert.equal(listHeldOperations(target.id).length, heldBefore, "nothing held by the refusal");
	assert.equal(dispatchesTo(linked), 0);
});

// --- a workflow of another Target, or of none ---------------------------------

test("a workflow of another Target, and one in no Target, launch exactly as before", async () => {
	const other = createTarget({ name: "guard other target", status: "active" });
	const otherMilestone = addMilestone(other.id, { title: "Elsewhere" });
	const elsewhere = workflowOn("guard elsewhere", ["elsewhere work"]);
	setWorkflowMilestone(elsewhere, otherMilestone.id);
	const free = workflowOn("guard free", ["free work"]);
	const { target } = fixture("guard unrelated");
	pauseTarget(target.id);

	await startWorkflow(elsewhere, cfg, silent, listSteps(elsewhere).map((s) => s.id));
	await startWorkflow(free, cfg, silent, listSteps(free).map((s) => s.id));

	assert.equal(dispatchesTo(elsewhere), 1, "the other Target's workflow dispatched once");
	assert.equal(dispatchesTo(free), 1, "the workflow in no Target dispatched once");
	assert.deepEqual(listHeldOperations(other.id), [], "nothing held for the other Target");
	assert.deepEqual(listHeldOperations(target.id).filter((h) => h.workflowId === free), [], "nothing held for a free workflow");
});

// --- a pause while the quota is read ------------------------------------------

test("a pause that arrives while the quota is read holds the launch; one that arrives after the dispatch leaves the run in flight", async () => {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	const unreadable = (runner: "claude") => ({
		runner,
		accountKey: "guard-account",
		plan: null,
		status: "unavailable",
		reason: "test: no reading",
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [],
	});

	// (a) The pause arrives while the reading is awaited.
	const during = fixture("guard quota during");
	const duringRun = claudeWorkflow("guard quota during run", ["read the quota first"]);
	setWorkflowMilestone(duringRun, during.first.id);
	const duringTokens = tokensOf(listSteps(duringRun).map((s) => s.id));
	_quotaLaunchImpl.read = async (runner) => {
		pauseTarget(during.target.id);
		return unreadable(runner as "claude") as never;
	};
	await startWorkflow(duringRun, cfg, silent, listSteps(duringRun).map((s) => s.id));
	assert.equal(dispatchesTo(duringRun), 0, "the launch that was reading the quota did not reach the broker");
	assert.deepEqual(heldOf(during.target.id, duringRun), [[null, "exec"]]);
	untouched(listSteps(duringRun).map((s) => s.id), duringRun, duringTokens);

	// (b) The pause arrives after the dispatch: the run is in flight and finishes.
	const after = fixture("guard quota after");
	const afterRun = claudeWorkflow("guard quota after run", ["first", "second"]);
	setWorkflowMilestone(afterRun, after.first.id);
	_quotaLaunchImpl.read = async (runner) => unreadable(runner as "claude") as never;
	await startWorkflow(afterRun, cfg, silent, listSteps(afterRun).map((s) => s.id));
	const [first, second] = listSteps(afterRun);
	assert.equal(dispatchesTo(afterRun), 1, "the first step reached the broker");
	assert.equal(getStep(first.id)?.status, "queued");
	pauseTarget(after.target.id);
	await onStepResult(first.id, { ok: true, result: "done before the pause ended", sessionId: "s-after" }, cfg, silent);
	assert.equal(getStep(first.id)?.status, "done", "the run in flight finished and its result is saved");
	assert.equal(getStep(first.id)?.result, "done before the pause ended");
	assert.equal(getStep(second.id)?.status, "pending", "what follows it is held, not launched");
	assert.equal(dispatchesTo(afterRun), 1, "no second dispatch");
	assert.deepEqual(heldOf(after.target.id, afterRun), [[null, "exec"]]);
	_quotaLaunchImpl.read = null;
});

// --- the badge -----------------------------------------------------------------

test("paused: the held workflow keeps its badge through every read and repair", async () => {
	const { target, linked } = fixture("guard badge");
	pauseTarget(target.id);
	await startWorkflow(linked, cfg, silent, listSteps(linked).map((s) => s.id));
	assert.equal(getWorkflow(linked)?.status, "running");

	// The reads that heal a status, and the boot repair of retry waits, leave the badge alone.
	expireStale(cfg, silent);
	reconcileOrphanRetryWaits(silent);
	const read = await call("GET", `/api/workflows/${linked}`);
	assert.equal(read.status, 200, JSON.stringify(read.json));
	assert.equal(getWorkflow(linked)?.status, "running", "still running");
	assert.deepEqual(heldOf(target.id, linked), [[null, "exec"]]);
});

// --- a recovery that is held ---------------------------------------------------

test("paused: the recovery of a step that failed for good is held without using a recovery", async () => {
	const target = createTarget({ name: "guard recovery", status: "active" });
	const first = addMilestone(target.id, { title: "Recovery" });
	const workflow = workflowOn("guard recovery workflow", []);
	insertStep(workflow, "write the word hello", { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } as never);
	setWorkflowMilestone(workflow, first.id);
	const [step] = listSteps(workflow);
	await startWorkflow(workflow, cfg, silent, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "s-rec" }, cfg, silent);
	assert.equal(getStep(step.id)?.phase, "judge", "the judge is in flight");
	const dispatchedBefore = dispatchesTo(workflow);

	pauseTarget(target.id);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not goodbye" }), sessionId: "s-rec" }, cfg, silent);

	assert.equal(listRecoveries(workflow).length, 0, "no recovery row was created");
	assert.equal(getStep(step.id)?.recoveryCount, 0, "the recovery was not counted against the step");
	assert.equal(dispatchesTo(workflow), dispatchedBefore, "no recovery agent reached the broker");
	assert.equal(getWorkflow(workflow)?.status, "recovering", "the held recovery owns the badge");
	const [held] = listHeldOperations(target.id).filter((h) => h.workflowId === workflow);
	assert.ok(held, "the recovery is held");
	assert.equal(held.kind, "recovery");
	assert.equal(held.stepId, step.id);
	assert.deepEqual((held.replay as { recovery: unknown }).recovery, {
		failureKind: "judge_rejected",
		reason: "rejected by the judge after 0 retry(ies): not goodbye",
	});
});

// --- what a held launch leaves behind -----------------------------------------

/** The step.started events the report queue holds for one workflow. */
function startedEventsOf(workflowId: string): number {
	const rows = open().prepare("SELECT kind, workflow_id FROM report_events").all() as { kind: string; workflow_id: string | null }[];
	return rows.filter((r) => r.kind === "step.started" && r.workflow_id === workflowId).length;
}

test("held launches emit no step.started; the unpaused controls emit one", async () => {
	// Reporting on, so the events of the run reach the report queue (the rows the test counts).
	saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });
	const { target, first } = fixture("guard events");
	pauseTarget(target.id);

	const agent = workflowOn("guard events agent", ["an agent step"]);
	setWorkflowMilestone(agent, first.id);
	await startWorkflow(agent, cfg, silent, listSteps(agent).map((s) => s.id));
	const standalone = standaloneOnly("guard events standalone", first.id);
	await startWorkflow(standalone.workflowId, cfg, silent, [standalone.stepId]);
	assert.equal(startedEventsOf(agent), 0, "a held agent launch emitted no step.started");
	assert.equal(startedEventsOf(standalone.workflowId), 0, "a held standalone launch emitted no step.started");

	const freeAgent = workflowOn("guard events agent free", ["an agent step"]);
	await startWorkflow(freeAgent, cfg, silent, listSteps(freeAgent).map((s) => s.id));
	assert.equal(startedEventsOf(freeAgent), 1, "the unpaused agent launch emits step.started (the control sees it)");
	const freeStandalone = standaloneOnly("guard events standalone free");
	await startWorkflow(freeStandalone.workflowId, cfg, silent, [freeStandalone.stepId]);
	assert.equal(startedEventsOf(freeStandalone.workflowId), 1, "the unpaused standalone launch emits step.started");
});

test("paused: a held turn owns the badge: a Start with nothing selected keeps the run running, and the turn stays held", async () => {
	const { target, linked } = fixture("guard badge");
	pauseTarget(target.id);
	await startWorkflow(linked, cfg, silent, listSteps(linked).map((s) => s.id));
	assert.equal(getWorkflow(linked)?.status, "running");
	const turn = listHeldOperations(target.id).filter((h) => h.workflowId === linked);
	assert.equal(turn.length, 1);

	// Nothing selected: unpaused, this settles the run to draft; while the hold stands it does not.
	const after = await startWorkflow(linked, cfg, silent, []);
	assert.equal(after.status, "running", "the held run keeps its badge");
	assert.deepEqual(listHeldOperations(target.id).filter((h) => h.workflowId === linked), turn, "the same turn is still held");
	expireStale(cfg, silent);
	assert.equal(getWorkflow(linked)?.status, "running", "and a read or repair does not change it");
	assert.equal(dispatchesTo(linked), 0);
});

test("paused: a run with nothing left to launch completes, and its held turn goes with it", async () => {
	const target = createTarget({ name: "guard completion", status: "active" });
	const milestone = addMilestone(target.id, { title: "Completion" });
	const wf = workflowOn("guard completion run", ["first", "second"]);
	setWorkflowMilestone(wf, milestone.id);
	const [one, two] = listSteps(wf);

	// Unpaused: the first step runs; the second is left unselected, so the run settles as it does today.
	await startWorkflow(wf, cfg, silent, [one.id]);
	await onStepResult(one.id, { ok: true, result: "done before the pause", sessionId: "s-complete" }, cfg, silent);
	assert.equal(getStep(one.id)?.status, "done");
	assert.equal(getWorkflow(wf)?.status, "draft", "unselected work left: draft, as today");

	pauseTarget(target.id);
	await startWorkflow(wf, cfg, silent, [two.id]);
	assert.deepEqual(heldOf(target.id, wf), [[null, "exec"]], "the next step is held");
	assert.equal(dispatchesTo(wf), 1, "only the step that ran before the pause was dispatched");

	// The step held is taken out, and nothing is left to launch: the run completes, and the turn goes.
	removeStep(wf, two.id);
	const completed = await startWorkflow(wf, cfg, silent, []);
	assert.equal(completed.status, "completed", "nothing is left to launch: the run completes");
	assert.deepEqual(heldOf(target.id, wf), [], "its held turn goes with it");
	assert.equal(dispatchesTo(wf), 1, "still only the one dispatch");
});

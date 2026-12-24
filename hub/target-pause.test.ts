/**
 * The pause of a whole Target (target-pause.ts, docs/targets.md "Pausing a Target"):
 * the pause row and its refusals, what the detail shows (what is still in flight,
 * what the pause holds), the held operations' storage, the lookup of the paused
 * Target a workflow belongs to, the wakes the pause holds, Start, and the report
 * snapshot's `planner_paused` under either pause.
 *
 * Same conventions as target-wake.test.ts: a throwaway TARGET_HOME, a fake awb hook
 * that records each dispatch and never calls back (so a dispatched step stays
 * `queued`), and the stores driven directly. The HTTP side is in targets-routes.test.ts.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-pause-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const {
	completeStep,
	finishRecovery,
	getStep,
	getWorkflow,
	insertRecovery,
	insertStep,
	insertWorkflow,
	listSteps,
	markStepBranch,
	markStepJudging,
	markStepQueued,
	markStepRunning,
	open,
} = await import("./db.ts");
const { endDispatch, hashRunToken, markDispatchInFlight, writeStepRunRecord } = await import("./quota-preflight.ts");
const { onStepResult, removeWorkflow, startWorkflow } = await import("./workflow.ts");
const {
	TARGET_PAUSED_LOG_MESSAGE,
	addMilestone,
	addTargetLog,
	createTarget,
	getTarget,
	holdOperation,
	listHeldOperations,
	listTargetLog,
	listTargetWakes,
	pausedTargetOfWorkflow,
	setTargetPlanner,
	setTargetPlannerPaused,
	setWorkflowMilestone,
	targetReportSources,
	TargetStoreError,
	updateMilestone,
	updateTarget,
} = await import("./targets-store.ts");
const { buildTargetSnapshot } = await import("./target-report.ts");
const { pauseOf, pauseTarget } = await import("./target-pause.ts");
const {
	deliverAllPendingWakes,
	deliverPendingWakes,
	installTargetWakes,
	noteHeldWakes,
	queueOperatorNoteWake,
	uninstallTargetWakes,
	whenTargetWakesIdle,
} = await import("./target-wake.ts");
const { startStateOf, startTarget, TargetStartBlocked } = await import("./target-start.ts");
const { loadConfig } = await import("./config.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);

// --- fake awb hook ---------------------------------------------------------

const dispatches: { jobId: string }[] = [];
const fakeHook = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		try {
			const parsed = JSON.parse(body) as { jobId?: unknown };
			if (typeof parsed.jobId === "string") dispatches.push({ jobId: parsed.jobId });
		} catch {
			// Not a dispatch body; answer anyway.
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => fakeHook.listen(0, "127.0.0.1", resolve));
const hookAddress = fakeHook.address();
if (!hookAddress || typeof hookAddress === "string") throw new Error("fake hook did not bind a port");
const fakeHookUrl = `http://127.0.0.1:${hookAddress.port}/hook/agent`;

test.after(() => {
	uninstallTargetWakes();
	fakeHook.close();
});

// --- helpers -----------------------------------------------------------------

let seq = 0;

/** A workflow on the fake hook with the given steps (their descriptions). */
function hooked(name: string, steps: string[] = ["work"]): string {
	const id = `wf-pause-${++seq}`;
	insertWorkflow({
		id,
		name,
		agentName: `agent-${id}`,
		hookUrl: fakeHookUrl,
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	for (const step of steps) insertStep(id, step);
	return id;
}

const ACCEPT = '{"ok": true, "reason": "fine"}';

/** Answers the step's exec run, and its judge's verdict when it has one, as awb's callbacks would. */
async function finish(stepId: string, sessionId: string, result = "fine"): Promise<void> {
	await onStepResult(stepId, { ok: true, result, sessionId }, cfg, silent);
	if (getStep(stepId)?.phase === "judge") {
		await onStepResult(stepId, { ok: true, result: ACCEPT, sessionId }, cfg, silent);
	}
	assert.equal(getStep(stepId)?.status, "done", "the step finished");
}

/** The step of a workflow in flight (dispatched, not answered yet), if any. */
const inFlight = (workflowId: string) => listSteps(workflowId).find((s) => s.status === "queued" || s.status === "running");

/** How many dispatches went to the steps of one workflow. */
function dispatchesTo(workflowId: string): number {
	const ids = new Set(listSteps(workflowId).map((s) => s.id));
	return dispatches.filter((d) => ids.has(d.jobId)).length;
}

/** A planner that was started and completed its one step, so that a wake can be appended to it. */
async function completedPlanner(sessionId: string): Promise<string> {
	const id = hooked("planner", ["Reply with the word READY"]);
	await startWorkflow(id, cfg, silent, listSteps(id).map((s) => s.id));
	const step = inFlight(id);
	assert.ok(step, "the planner's step was dispatched");
	await finish(step.id, sessionId, "READY");
	assert.equal(getWorkflow(id)?.status, "completed");
	return id;
}

/** The reasons of a Target's pending wakes, oldest first. */
const pendingReasons = (targetId: string) => listTargetWakes(targetId, "pending").map((w) => w.reason);

// --- The pause row ----------------------------------------------------------

test("pauseTarget pauses once: the time stays, one log entry is written, and a draft Target is refused", () => {
	const draft = createTarget({ name: "pause draft" });
	assert.throws(
		() => pauseTarget(draft.id),
		(err: unknown) => err instanceof TargetStoreError && err.code === "target_pause_blocked" && err.reason === "target_draft",
	);
	assert.equal(getTarget(draft.id)?.pausedAt, null, "the refusal changed nothing");

	const active = createTarget({ name: "pause once", status: "active" });
	const first = pauseTarget(active.id);
	assert.equal(first.paused, true);
	const again = pauseTarget(active.id);
	assert.equal(again.paused, false, "a repeated pause answers false");
	assert.equal(again.target.pausedAt, first.target.pausedAt, "and does not move the time");
	assert.equal(getTarget(active.id)?.status, "active", "the Target stays active");
	const entries = listTargetLog(active.id).filter((e) => e.message === TARGET_PAUSED_LOG_MESSAGE);
	assert.equal(entries.length, 1, "one log entry");
	assert.equal(entries[0].kind, "wake");
});

test("the refusals of pauseTarget name their reason, and an unknown Target is unknown", () => {
	const achieved = createTarget({ name: "achieved", status: "achieved" });
	const abandoned = createTarget({ name: "abandoned", status: "abandoned" });
	const archived = createTarget({ name: "archived", status: "active" });
	updateTarget(archived.id, { archived: true });
	const reasons: [string, string][] = [
		[achieved.id, "target_achieved"],
		[abandoned.id, "target_abandoned"],
		[archived.id, "target_archived"],
	];
	for (const [id, reason] of reasons) {
		assert.throws(
			() => pauseTarget(id),
			(err: unknown) => err instanceof TargetStoreError && err.code === "target_pause_blocked" && err.reason === reason,
			reason,
		);
		assert.equal(getTarget(id)?.pausedAt, null, `${reason}: nothing changed`);
	}
	assert.throws(
		() => pauseTarget("no-such-target"),
		(err: unknown) => err instanceof TargetStoreError && err.code === "unknown_target",
	);
});

// --- What the detail shows --------------------------------------------------

test("pauseOf lists what is still in flight by kind, and reads paused once nothing is", async () => {
	const target = createTarget({ name: "in flight", status: "active" });
	const planner = hooked("planner in flight", ["plan"]);
	setTargetPlanner(target.id, planner);
	const linked = hooked("linked in flight", ["exec", "judge", "branch", "pipeline", "queued", "dispatching"]);
	const milestone = addMilestone(target.id, { title: "In flight" });
	setWorkflowMilestone(linked, milestone.id);
	const [exec, judge, branch, pipeline, queued, dispatching] = listSteps(linked);
	assert.equal(pauseOf(getTarget(target.id)!), null, "not paused: no pause");

	// Its own work, running.
	markStepRunning(exec.id);
	// A judge pass: the step is judged, in its judge phase.
	markStepRunning(judge.id);
	markStepJudging(judge.id, { result: "done", sessionId: "s-judge" });
	// A command step's pipeline, and its branch agent after the pipeline passed.
	open().prepare("UPDATE steps SET kind = 'command' WHERE id IN (?, ?)").run(branch.id, pipeline.id);
	markStepRunning(pipeline.id);
	markStepRunning(branch.id);
	markStepBranch(branch.id, "on_success", { result: "passed", error: null });
	// A run the broker accepted and has not started yet.
	markStepQueued(queued.id);
	// A launch the broker has not answered yet: its dispatch is in flight.
	markDispatchInFlight(dispatching.id);
	writeStepRunRecord(dispatching.id, {
		tokenHash: hashRunToken("run-of-dispatching"),
		operation: { kind: "judge", phase: "judge", manual: false, branch: null },
		replay: { mode: "judge" },
		undo: { deliveredReports: [], interrupted: false, compaction: null },
		preflight: false,
		dispatchedAt: new Date().toISOString(),
		started: false,
		deferredWaitId: null,
		startedAnyway: false,
	} as never);
	// A Failure recovery that is running.
	const recovery = insertRecovery({ workflowId: linked, stepId: exec.id, failureKind: "timeout", reason: "stalled", tokenHash: "h" });

	pauseTarget(target.id);
	const pause = pauseOf(getTarget(target.id)!);
	assert.ok(pause, "the pause is in the detail");
	assert.equal(pause.state, "pausing", "something launched before the pause is still in flight");
	assert.equal(pause.at, getTarget(target.id)?.pausedAt);
	assert.deepEqual(
		pause.running.map((r) => [r.stepId, r.kind, r.workflowName]),
		[
			[exec.id, "step", "linked in flight"],
			[judge.id, "judge", "linked in flight"],
			[branch.id, "branch", "linked in flight"],
			[pipeline.id, "pipeline", "linked in flight"],
			[queued.id, "step", "linked in flight"],
			[dispatching.id, "judge", "linked in flight"],
			[exec.id, "recovery", "linked in flight"],
		],
	);
	assert.deepEqual(pause.held, [], "nothing is held yet");

	// Everything finishes: the state is worked out again, and reads paused.
	for (const step of [exec, judge, branch, pipeline, queued]) completeStep(step.id, { ok: true, result: "finished" });
	endDispatch(dispatching.id, hashRunToken("run-of-dispatching"));
	finishRecovery(recovery.id, "gave_up", "finished in the test");
	const after = pauseOf(getTarget(target.id)!);
	assert.equal(after?.state, "paused");
	assert.deepEqual(after?.running, []);
});

test("the held operations are stored once per workflow and step, in the order they were held, and shown by the pause", () => {
	const target = createTarget({ name: "held", status: "active" });
	const planner = hooked("held planner", ["plan"]);
	setTargetPlanner(target.id, planner);
	const linked = hooked("held linked", ["one", "two"]);
	const milestone = addMilestone(target.id, { title: "Held" });
	setWorkflowMilestone(linked, milestone.id);
	const [one, two] = listSteps(linked);

	const first = holdOperation({ targetId: target.id, workflowId: linked, stepId: one.id, kind: "retry", replay: { retryReason: "rejected" } });
	assert.notEqual(first, null);
	assert.equal(
		holdOperation({ targetId: target.id, workflowId: linked, stepId: one.id, kind: "judge", replay: null }),
		null,
		"the same workflow and step hold once: the first stands",
	);
	// The engine's turn holds no step: one per workflow.
	const turn = holdOperation({ targetId: target.id, workflowId: linked, stepId: null, kind: "exec", replay: null });
	assert.notEqual(turn, null);
	assert.equal(holdOperation({ targetId: target.id, workflowId: linked, stepId: null, kind: "exec", replay: null }), null);
	holdOperation({ targetId: target.id, workflowId: linked, stepId: two.id, kind: "pipeline", replay: null });

	assert.deepEqual(
		listHeldOperations(target.id).map((h) => [h.stepId, h.kind]),
		[
			[one.id, "retry"],
			[null, "exec"],
			[two.id, "pipeline"],
		],
	);
	assert.deepEqual(listHeldOperations(target.id)[0].replay, { retryReason: "rejected" }, "the replay data is kept");

	pauseTarget(target.id);
	const pause = pauseOf(getTarget(target.id)!);
	assert.equal(pause?.state, "paused");
	assert.deepEqual(
		pause?.held.map((h) => [h.workflowName, h.stepId, h.kind]),
		[
			["held linked", one.id, "retry"],
			["held linked", null, "exec"],
			["held linked", two.id, "pipeline"],
		],
	);
	assert.ok(pause?.held.every((h) => h.at !== ""), "each carries when it was held");
});

// --- The guard's lookup -----------------------------------------------------

test("pausedTargetOfWorkflow: the planner, every milestone's workflows (skipped too), and a workflow linked during the pause", () => {
	const target = createTarget({ name: "guard", status: "active" });
	const planner = hooked("guard planner", ["plan"]);
	setTargetPlanner(target.id, planner);
	const m1 = addMilestone(target.id, { title: "one" });
	const m2 = addMilestone(target.id, { title: "two" });
	const inM1 = hooked("guard in m1");
	setWorkflowMilestone(inM1, m1.id);
	const free = hooked("guard free");
	const otherTarget = createTarget({ name: "guard other", status: "active" });
	const other = addMilestone(otherTarget.id, { title: "other" });
	const elsewhere = hooked("guard elsewhere");
	setWorkflowMilestone(elsewhere, other.id);

	assert.equal(pausedTargetOfWorkflow(planner), null, "nothing is paused yet");
	pauseTarget(target.id);
	assert.equal(pausedTargetOfWorkflow(planner)?.id, target.id, "the planner");
	assert.equal(pausedTargetOfWorkflow(inM1)?.id, target.id, "a milestone's workflow");
	assert.equal(pausedTargetOfWorkflow(free), null, "a workflow in no Target");
	assert.equal(pausedTargetOfWorkflow(elsewhere), null, "a workflow of another Target that is not paused");

	updateMilestone(target.id, m1.id, { skipped: true });
	assert.equal(pausedTargetOfWorkflow(inM1)?.id, target.id, "a skipped milestone's workflows too");
	setWorkflowMilestone(free, m2.id);
	assert.equal(pausedTargetOfWorkflow(free)?.id, target.id, "a workflow linked during the pause is covered at once");
});

// --- Wakes ------------------------------------------------------------------

test("the wakes a pause holds queue in order, are logged once each, and no path delivers them", async () => {
	const plannerId = await completedPlanner("sess-planner");
	const target = createTarget({ name: "held wakes", status: "active" });
	setTargetPlanner(target.id, plannerId);
	const milestone = addMilestone(target.id, { title: "Live status" });
	const linked = hooked("held wake workflow", ["work"]);
	setWorkflowMilestone(linked, milestone.id);
	await startWorkflow(linked, cfg, silent, listSteps(linked).map((s) => s.id));
	const step = inFlight(linked);
	assert.ok(step, "the workflow's step is in flight");
	const plannerDispatches = dispatchesTo(plannerId);

	pauseTarget(target.id);
	await finish(step.id, "sess-linked");
	await whenTargetWakesIdle();
	assert.deepEqual(pendingReasons(target.id), ["milestone_done"], "the milestone's wake is queued, not delivered");

	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "first note" }));
	queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "second note" }));
	assert.deepEqual(pendingReasons(target.id), ["milestone_done", "operator_note", "operator_note"], "in order");

	// Every path that asks for a delivery: a route, a planner-only pause that changes, and the boot.
	assert.equal(await deliverPendingWakes(target.id), 0);
	setTargetPlannerPaused(target.id, true);
	setTargetPlannerPaused(target.id, false);
	assert.equal(await deliverPendingWakes(target.id), 0);
	assert.equal(await deliverAllPendingWakes(), 0);
	assert.equal(noteHeldWakes(target.id), 0, "each held wake is logged once, and this one already was");
	assert.equal(dispatchesTo(plannerId), plannerDispatches, "the planner was launched by no wake");
	assert.deepEqual(pendingReasons(target.id), ["milestone_done", "operator_note", "operator_note"], "still queued");
	assert.equal(getTarget(target.id)?.plannerPaused, false, "the planner-only pause is kept as the operator left it");
	assert.notEqual(getTarget(target.id)?.pausedAt, null, "and the Target stays paused");

	const held = listTargetLog(target.id)
		.filter((e) => e.message.startsWith("wake queued (Target paused): "))
		.reverse()
		.map((e) => e.message);
	assert.deepEqual(held, [
		'wake queued (Target paused): milestone_done (M1 "Live status")',
		"wake queued (Target paused): operator_note",
		"wake queued (Target paused): operator_note",
	]);
});

// --- Start ------------------------------------------------------------------

test("Start on a paused Target is blocked with target_paused, and launches nothing", async () => {
	const planner = hooked("start planner", ["launch the first milestone"]);
	const target = createTarget({ name: "paused start", status: "active" });
	setTargetPlanner(target.id, planner);
	assert.equal(startStateOf(getTarget(target.id)!)?.state, "ready", "without the pause, Start is ready");

	pauseTarget(target.id);
	const state = startStateOf(getTarget(target.id)!);
	assert.equal(state?.state, "blocked");
	assert.equal(state?.state === "blocked" ? state.reason : null, "target_paused");

	const before = dispatches.length;
	await assert.rejects(
		startTarget(target.id, cfg, silent),
		(err: unknown) => err instanceof TargetStartBlocked && err.reason === "target_paused",
	);
	assert.equal(dispatches.length, before, "nothing was launched");
	assert.ok(listSteps(planner).every((s) => s.status === "pending"), "the planner's steps are as they were");
});

// --- The report -------------------------------------------------------------

test("the report snapshot keeps its keys, and planner_paused is true under either pause", () => {
	const target = createTarget({ name: "snapshot", status: "active" });
	const source = () => targetReportSources(target.id)[0];
	const keys = Object.keys(buildTargetSnapshot(source())).sort();
	assert.equal(buildTargetSnapshot(source()).planner_paused, false, "before any pause");

	setTargetPlannerPaused(target.id, true);
	assert.equal(buildTargetSnapshot(source()).planner_paused, true, "the planner-only pause");
	setTargetPlannerPaused(target.id, false);

	pauseTarget(target.id);
	const snapshot = buildTargetSnapshot(source());
	assert.equal(snapshot.planner_paused, true, "the Target pause");
	assert.equal(snapshot.status, "active", "the status stays active");
	assert.deepEqual(Object.keys(snapshot).sort(), keys, "the same keys");

	setTargetPlannerPaused(target.id, true);
	assert.equal(buildTargetSnapshot(source()).planner_paused, true, "both pauses at once");
});

// --- Removing a workflow of a paused Target -----------------------------------

test("removing the planner or a milestone's workflow of a paused Target is refused and changes nothing", () => {
	const target = createTarget({ name: "removal while paused", status: "active" });
	const planner = hooked("planner of the removal", ["plan"]);
	setTargetPlanner(target.id, planner);
	const milestone = addMilestone(target.id, { title: "Removal" });
	const linked = hooked("linked to the removal", ["work"]);
	setWorkflowMilestone(linked, milestone.id);
	const free = hooked("free of any Target", ["work"]);
	pauseTarget(target.id);
	const before = getTarget(target.id)!;
	for (const id of [planner, linked]) {
		assert.throws(
			() => removeWorkflow(id),
			(err: unknown) => err instanceof TargetStoreError && err.code === "target_paused",
			"a removal the pause holds is refused with 409 target_paused",
		);
		assert.ok(getWorkflow(id), "the refused workflow is still there");
	}
	assert.equal(getTarget(target.id)!.plannerWorkflowId, planner, "the planner is not cleared");
	assert.equal(getWorkflow(linked)!.milestoneId, milestone.id, "the workflow stays linked");
	assert.equal(getTarget(target.id)!.updatedAt, before.updatedAt, "the Target is not touched");
	removeWorkflow(free);
	assert.ok(!getWorkflow(free), "a workflow of no paused Target is removed as before");
});

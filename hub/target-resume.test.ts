/**
 * Resume Target (target-resume.ts, docs/targets.md "Resuming a Target"), at the store and
 * the detail: the resume ends the operator's pause and marks what it held to be released;
 * the resuming state the detail shows; pausing again while resuming; the Target settling
 * once nothing is held; the refusals of a resuming Target (`target_resuming`); the launch
 * guard; and the `pauseAction` the page is given.
 *
 * Same conventions as target-pause.test.ts: a throwaway TARGET_HOME, and the stores driven
 * directly. The HTTP side is in targets-routes.test.ts; a database from before this version
 * is in target-resume-migration.test.ts.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-resume-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const { getStep, insertStep, insertWorkflow, listSteps, markStepRunning } = await import("./db.ts");
const {
	TARGET_RESUMED_LOG_MESSAGE,
	TARGET_PAUSED_LOG_MESSAGE,
	createTarget,
	deleteTarget,
	dropHeldOperation,
	dropHeldOperationsOfStep,
	dropHeldOperationsOfWorkflow,
	dropHeldTurn,
	getTarget,
	getTargetDetail,
	holdOperation,
	listHeldOperations,
	listTargetLog,
	pauseHoldOf,
	pausedTargetOfWorkflow,
	refuseRemovalWhilePaused,
	setTargetPlanner,
	setTargetPlannerPaused,
	targetReportSources,
	TargetStoreError,
	updateTarget,
} = await import("./targets-store.ts");
const { buildTargetSnapshot } = await import("./target-report.ts");
const { pauseActionOf, pauseOf, pauseTarget } = await import("./target-pause.ts");
const { resumeTarget } = await import("./target-resume.ts");
const { holdLaunchIfPaused } = await import("./target-guard.ts");

const silent = () => {};

// --- helpers -----------------------------------------------------------------

let seq = 0;

/** A workflow with the given steps (their descriptions), in no Target yet. */
function workflowWith(name: string, steps: string[]): { workflowId: string; stepIds: string[] } {
	const id = `wf-resume-${++seq}`;
	insertWorkflow({
		id,
		name,
		agentName: `agent-${id}`,
		hookUrl: "http://127.0.0.1:1/hook/agent",
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	const stepIds = steps.map((description) => insertStep(id, description).id);
	return { workflowId: id, stepIds };
}

/** The refusal code of a call, or null when it went through. */
function codeOf(fn: () => unknown): string | null {
	try {
		fn();
		return null;
	} catch (err) {
		return err instanceof TargetStoreError ? err.code : String(err);
	}
}

/**
 * A paused Target whose planner holds a judge (on the planner's first step) and the planner's
 * engine turn, in that order, and is then resumed: the state the release will work from.
 */
function resumedWithHeldWork(name: string): { targetId: string; planner: string; stepIds: string[]; heldIds: string[] } {
	const target = createTarget({ name, status: "active" });
	const { workflowId: planner, stepIds } = workflowWith(`${name} planner`, ["first", "second"]);
	setTargetPlanner(target.id, planner);
	assert.equal(pauseTarget(target.id).paused, true);
	holdOperation({ targetId: target.id, workflowId: planner, stepId: stepIds[0], kind: "judge", replay: { reason: "r" } });
	holdOperation({ targetId: target.id, workflowId: planner, stepId: null, kind: "exec", replay: null });
	assert.equal(resumeTarget(target.id).resumed, true);
	return { targetId: target.id, planner, stepIds, heldIds: listHeldOperations(target.id).map((h) => h.id) };
}

// --- The operation ------------------------------------------------------------

test("resume ends the pause once: one answer says resumed, one log entry, and the Target is not paused", () => {
	const target = createTarget({ name: "resume once", status: "active" });
	pauseTarget(target.id);
	const answers = Array.from({ length: 10 }, () => resumeTarget(target.id));
	assert.equal(answers.filter((a) => a.resumed).length, 1, "one request ended the pause");
	assert.equal(resumeTarget(target.id).resumed, false, "a later one answers false");

	const after = getTarget(target.id)!;
	assert.equal(after.pausedAt, null);
	assert.equal(after.resumedAt, null, "nothing was held, so the resume settled at once");
	assert.equal(pauseHoldOf(after), null);
	assert.equal(pauseOf(after), null);
	assert.equal(getTargetDetail(target.id)!.displayStatus, "active");

	const entries = listTargetLog(target.id).filter((e) => e.message === TARGET_RESUMED_LOG_MESSAGE);
	assert.equal(entries.length, 1, "one log entry");
	assert.equal(entries[0].kind, "wake");

	const snapshot = buildTargetSnapshot(targetReportSources(target.id)[0]);
	assert.equal(snapshot.planner_paused, false, "the report: not paused after the resume");
	assert.equal(snapshot.status, "active");

	// The planner-only pause is its own: it still shows the Target as paused after the resume.
	setTargetPlannerPaused(target.id, true);
	assert.equal(getTargetDetail(target.id)!.displayStatus, "paused", "the planner-only pause still shows");
	setTargetPlannerPaused(target.id, false);
});

test("resume answers false and changes nothing for a Target that is not paused, whatever its status; an unknown one is unknown", () => {
	const draft = createTarget({ name: "resume draft" });
	const active = createTarget({ name: "resume active", status: "active" });
	const achieved = createTarget({ name: "resume achieved", status: "achieved" });
	const abandoned = createTarget({ name: "resume abandoned", status: "abandoned" });
	const archived = createTarget({ name: "resume archived", status: "active" });
	updateTarget(archived.id, { archived: true });
	for (const target of [draft, active, achieved, abandoned, archived]) {
		const before = getTarget(target.id);
		const logBefore = listTargetLog(target.id).length;
		assert.equal(resumeTarget(target.id).resumed, false, `${target.name}: not paused, so nothing ends`);
		assert.deepEqual(getTarget(target.id), before, `${target.name}: nothing changed`);
		assert.equal(listTargetLog(target.id).length, logBefore, `${target.name}: no log entry`);
	}
	assert.throws(
		() => resumeTarget("no-such-target"),
		(err: unknown) => err instanceof TargetStoreError && err.code === "unknown_target",
	);
});

test("pauseActionOf: Pause Target for an active Target, Resume while paused or pausing, nothing for the others", () => {
	const draft = createTarget({ name: "action draft" });
	const achieved = createTarget({ name: "action achieved", status: "achieved" });
	const abandoned = createTarget({ name: "action abandoned", status: "abandoned" });
	const archived = createTarget({ name: "action archived", status: "active" });
	updateTarget(archived.id, { archived: true });
	const active = createTarget({ name: "action active", status: "active" });
	assert.equal(pauseActionOf(getTarget(draft.id)!), null);
	assert.equal(pauseActionOf(getTarget(achieved.id)!), null);
	assert.equal(pauseActionOf(getTarget(abandoned.id)!), null);
	assert.equal(pauseActionOf(getTarget(archived.id)!), null);
	assert.equal(pauseActionOf(getTarget(active.id)!), "pause");

	pauseTarget(active.id);
	assert.equal(pauseActionOf(getTarget(active.id)!), "resume", "paused: Resume");

	// A resumed Target that still holds work: Pause Target applies again, as it does while resuming.
	const held = resumedWithHeldWork("action resuming");
	assert.equal(pauseActionOf(getTarget(held.targetId)!), "pause");
});

// --- Resuming ----------------------------------------------------------------

test("a resume with held work leaves the Target resuming: the work stays held in order, and the detail says so", () => {
	const held = resumedWithHeldWork("resume holds");
	// Read from the store again, as a restart would read it.
	const stored = getTarget(held.targetId)!;
	assert.equal(pauseHoldOf(stored), "resuming");
	assert.ok(stored.resumedAt, "the resume is stored");
	assert.equal(stored.pausedAt !== null, true, "the hold stays in force until the release");

	const pause = pauseOf(stored)!;
	assert.equal(pause.state, "resuming");
	assert.equal(pause.at, stored.resumedAt, "at is the time of the resume");
	assert.deepEqual(pause.running, [], "nothing runs for a resuming Target");
	assert.equal(pause.message, null, "no broker answer to wait for yet");
	assert.deepEqual(
		pause.held.map((h) => [h.kind, h.stepNumber, h.workflowName]),
		[
			["judge", 1, "resume holds planner"],
			["exec", null, "resume holds planner"],
		],
		"what is held, in the order it was held, with the step's place as the pages count it",
	);
	assert.equal(pause.held[0].stepId, held.stepIds[0]);

	const detail = getTargetDetail(held.targetId)!;
	assert.equal(detail.displayStatus, "active", "from the resume on it is not shown as paused");
	assert.equal(pauseActionOf(stored), "pause");
	assert.equal(pausedTargetOfWorkflow(held.planner)?.id, held.targetId, "the planner is still guarded until the release");
});

test("while resuming the refusals of P8 answer target_resuming, its status can change, and what they refuse changes nothing", () => {
	const held = resumedWithHeldWork("resume refusals");
	const before = getTarget(held.targetId);
	const other = workflowWith("resume other planner", ["x"]).workflowId;
	assert.equal(codeOf(() => updateTarget(held.targetId, { archived: true })), "target_resuming");
	assert.equal(codeOf(() => setTargetPlanner(held.targetId, other)), "target_resuming");
	assert.equal(codeOf(() => setTargetPlanner(held.targetId, null)), "target_resuming");
	assert.equal(codeOf(() => deleteTarget(held.targetId)), "target_resuming");
	assert.equal(codeOf(() => refuseRemovalWhilePaused(held.planner)), "target_resuming");
	assert.deepEqual(getTarget(held.targetId), before, "every refusal changed nothing");

	// P8: the status is not among the refusals while the Target resumes. The change is stored, and the resume stands
	// (the held work is still to be released).
	assert.equal(updateTarget(held.targetId, { status: "abandoned" }).status, "abandoned");
	assert.equal(getTarget(held.targetId)?.status, "abandoned");
	assert.notEqual(getTarget(held.targetId)?.resumedAt, null, "still resuming: the status change did not end the resume");
	assert.equal(updateTarget(held.targetId, { status: "active" }).status, "active", "and it can change back");

	// The rest of a Target's edits works while it resumes, as it does while paused.
	assert.equal(updateTarget(held.targetId, { goal: "still editable" }).goal, "still editable");
	assert.equal(codeOf(() => setTargetPlanner(held.targetId, held.planner)), null, "naming the planner it has is not a change");
});

test("while resuming the guard still holds a launch of the Target, and a Target that is not paused holds none", () => {
	const held = resumedWithHeldWork("resume guard");
	const { workflowId } = workflowWith("resume guard free", ["free"]);
	// The planner's turn is already held: the guard says so, and holds it once.
	assert.equal(holdLaunchIfPaused(held.planner, { stepId: null, kind: "exec", replay: null }, silent), true);
	assert.equal(holdLaunchIfPaused(workflowId, { stepId: null, kind: "exec", replay: null }, silent), false, "a workflow in no Target goes on");
	assert.equal(listHeldOperations(held.targetId).length, 2, "the repeated turn is held once: the first hold stands");
});

test("pausing again while resuming holds what was not launched: the same operations in the same order, and the resume is taken back", () => {
	const held = resumedWithHeldWork("resume pause again");
	const paused = pauseTarget(held.targetId);
	assert.equal(paused.paused, true, "a pause again while resuming pauses");
	const stored = getTarget(held.targetId)!;
	assert.equal(stored.resumedAt, null, "the resume is taken back");
	assert.equal(pauseHoldOf(stored), "paused");
	const pause = pauseOf(stored)!;
	assert.equal(pause.state, "paused");
	assert.equal(pause.at, stored.pausedAt);
	assert.deepEqual(listHeldOperations(held.targetId).map((h) => h.id), held.heldIds, "the same operations, in the same order");
	assert.equal(getTargetDetail(held.targetId)!.displayStatus, "paused");
	assert.equal(pauseActionOf(stored), "resume");
	assert.equal(listTargetLog(held.targetId).filter((e) => e.message === TARGET_PAUSED_LOG_MESSAGE).length, 2, "each pause logs once");

	assert.equal(resumeTarget(held.targetId).resumed, true, "and the next resume ends it again");
	assert.deepEqual(listHeldOperations(held.targetId).map((h) => h.id), held.heldIds, "still the same operations");
});

test("a resuming Target settles when its last held operation is dropped, and then it is not paused, guarded or refused", () => {
	// Dropped by step, then by turn.
	const a = resumedWithHeldWork("settle by step");
	assert.equal(dropHeldOperationsOfStep(a.stepIds[0]), 1);
	assert.equal(pauseHoldOf(getTarget(a.targetId)!), "resuming", "the turn is still held");
	assert.equal(dropHeldTurn(a.planner), 1);
	assertSettled(a.targetId, a.planner);

	// Dropped one by one, in order.
	const b = resumedWithHeldWork("settle one by one");
	assert.equal(dropHeldOperation(b.heldIds[0]), true);
	assert.equal(pauseHoldOf(getTarget(b.targetId)!), "resuming");
	assert.equal(dropHeldOperation(b.heldIds[1]), true);
	assertSettled(b.targetId, b.planner);

	// Dropped with the whole workflow.
	const c = resumedWithHeldWork("settle by workflow");
	assert.equal(dropHeldOperationsOfWorkflow(c.planner), 2);
	assertSettled(c.targetId, c.planner);
});

function assertSettled(targetId: string, planner: string): void {
	const stored = getTarget(targetId)!;
	assert.equal(stored.pausedAt, null);
	assert.equal(stored.resumedAt, null);
	assert.equal(pauseOf(stored), null);
	assert.equal(pausedTargetOfWorkflow(planner), null, "nothing guards the planner any more");
	assert.equal(getTargetDetail(targetId)!.displayStatus, "active");
	assert.equal(codeOf(() => updateTarget(targetId, { status: "abandoned" })), null, "its status can change");
}

test("a resume while pausing with work in flight ends the pause, and the work in flight runs on as it was", () => {
	const target = createTarget({ name: "resume while pausing", status: "active" });
	const { workflowId: planner, stepIds } = workflowWith("resume while pausing planner", ["running step"]);
	setTargetPlanner(target.id, planner);
	markStepRunning(stepIds[0]);
	pauseTarget(target.id);
	assert.equal(pauseOf(getTarget(target.id)!)!.state, "pausing", "something launched before the pause is still in flight");
	assert.equal(pauseActionOf(getTarget(target.id)!), "resume", "pausing offers Resume");

	assert.equal(resumeTarget(target.id).resumed, true);
	assert.equal(pauseOf(getTarget(target.id)!), null, "nothing is held, so nothing is left to release");
	assert.equal(getStep(stepIds[0])?.status, "running", "the run in flight is not touched");
	assert.equal(pauseActionOf(getTarget(target.id)!), "pause");
});

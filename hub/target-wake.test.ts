/**
 * The hub wakes a Target's planner (target-wake.ts, workflow.ts `appendAndRun`):
 * a milestone that becomes done or failed, or an operator note, queues a
 * durable wake and the hub appends a step to the planner workflow and runs it
 * in the same session, without resetting any earlier step.
 *
 * Same conventions as workflow.test.ts: a throwaway TARGET_HOME, steps driven
 * through `onStepResult` (awb's callback) and a fake awb hook that records each
 * dispatch (its job id and the session it resumes) and never calls back, so a
 * dispatched step simply stays `queued`. The routes (operator note, pause,
 * resume) go through a real server on port 0.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-wake-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const { getStep, getWorkflow, insertStep, insertWorkflow, listSteps, markStepWaiting, setWorkflowStatus } = await import("./db.ts");
const {
	APPENDED_STEP_SETTINGS,
	addStep,
	appendAndRun,
	forceWorkflowStatus,
	onStepResult,
	pauseWorkflow,
	removeWorkflow,
	setSchedule,
	startWorkflow,
	WorkflowError,
} = await import("./workflow.ts");
const {
	addMilestone,
	addTargetLog,
	createTarget,
	getTargetDetail,
	insertTargetWake,
	listTargetLog,
	listTargetWakes,
	recordTargetRelease,
	setTargetPlanner,
	setTargetPlannerPaused,
	setWorkflowMilestone,
	TargetStoreError,
	updateMilestone,
	updateTarget,
} = await import("./targets-store.ts");
const {
	deliverAllPendingWakes,
	installTargetWakes,
	OPERATOR_NOTE_LOOP_GUARD_MESSAGE,
	uninstallTargetWakes,
	WAKE_ACCEPTANCE_CRITERIA,
	whenTargetWakesIdle,
} = await import("./target-wake.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);

// --- fake awb hook ---------------------------------------------------------

const dispatches: { jobId: string; sessionId: string | null }[] = [];
const fakeHook = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		try {
			const parsed = JSON.parse(body) as { jobId?: unknown };
			const session = req.headers.sessionid;
			if (typeof parsed.jobId === "string") {
				dispatches.push({ jobId: parsed.jobId, sessionId: typeof session === "string" ? session : null });
			}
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

const dispatchesOf = (stepId: string) => dispatches.filter((d) => d.jobId === stepId);

// --- hub server for the routes ---------------------------------------------

const server = createServer(cfg, silent);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const serverAddress = server.address();
if (!serverAddress || typeof serverAddress === "string") throw new Error("server did not bind a port");
const baseUrl = `http://127.0.0.1:${serverAddress.port}`;

test.after(() => {
	uninstallTargetWakes();
	server.close();
	fakeHook.close();
});

async function call(
	method: string,
	route: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
	const res = await fetch(`${baseUrl}${route}`, {
		method,
		headers: {
			authorization: `Bearer ${cfg.adminToken}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
			...headers,
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : null };
}

// --- helpers -----------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ACCEPT = '{"ok": true, "reason": "fine"}';

let seq = 0;

/** A workflow on the fake hook with the given steps (description, or description + criteria). */
function hooked(name: string, steps: (string | { description: string; acceptanceCriteria: string })[] = ["work"]) {
	const id = `wf-wake-${++seq}`;
	insertWorkflow({
		id,
		name,
		agentName: `agent-${id}`,
		hookUrl: fakeHookUrl,
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	for (const step of steps) {
		if (typeof step === "string") insertStep(id, step);
		else insertStep(id, step.description, { acceptanceCriteria: step.acceptanceCriteria });
	}
	return id;
}

/** Answers the step's exec run, as awb's callback would (a queued step accepts it too). */
async function answer(stepId: string, ok: boolean, sessionId: string, result = "fine"): Promise<void> {
	await onStepResult(stepId, ok ? { ok: true, result, sessionId } : { ok: false, error: "boom", sessionId }, cfg, silent);
}

/** Answers the exec run and, for a step with criteria, the judge's verdict too. */
async function finish(stepId: string, sessionId: string, result = "fine"): Promise<void> {
	await answer(stepId, true, sessionId, result);
	if (getStep(stepId)?.phase === "judge") {
		await onStepResult(stepId, { ok: true, result: ACCEPT, sessionId }, cfg, silent);
	}
	assert.equal(getStep(stepId)?.status, "done", "the step finished");
}

/** The step in flight (dispatched, not answered yet), if any. */
const inFlight = (workflowId: string) => listSteps(workflowId).find((s) => s.status === "queued" || s.status === "running");

/** Starts a workflow and answers every step it dispatches, successfully, until it is completed. */
async function runToCompletion(workflowId: string, sessionId: string, result = "fine"): Promise<void> {
	await startWorkflow(
		workflowId,
		cfg,
		silent,
		listSteps(workflowId).map((s) => s.id),
	);
	for (let step = inFlight(workflowId); step; step = inFlight(workflowId)) await finish(step.id, sessionId, result);
	assert.equal(getWorkflow(workflowId)?.status, "completed");
}

/** A planner workflow that was started and completed its first step ("READY"), on session `sessionId`. */
async function completedPlanner(sessionId: string): Promise<string> {
	const id = hooked("planner", ["Reply with the word READY"]);
	await runToCompletion(id, sessionId, "READY");
	return id;
}

/** An active Target with a completed planner. */
async function activeTarget(name: string, sessionId: string) {
	const target = createTarget({ name, status: "active" });
	const planner = await completedPlanner(sessionId);
	setTargetPlanner(target.id, planner);
	return { targetId: target.id, planner };
}

/** A workflow linked to `milestoneId`. */
function member(milestoneId: string, name: string, steps?: string[]): string {
	const id = hooked(name, steps);
	setWorkflowMilestone(id, milestoneId);
	return id;
}

const wakeSteps = (plannerId: string) => listSteps(plannerId).filter((s) => s.description.startsWith("Wake:"));
const logMessages = (targetId: string, kind: string) =>
	listTargetLog(targetId)
		.filter((e) => e.kind === kind)
		.map((e) => e.message);

// --- milestone done ------------------------------------------------------------

const done = { targetId: "", planner: "", firstStep: null as ReturnType<typeof getStep> };

test("a milestone that becomes done wakes the planner: exact step text, same session, no reset", async () => {
	const { targetId, planner } = await activeTarget("T-done", "sess-done");
	done.targetId = targetId;
	done.planner = planner;
	const first = listSteps(planner)[0];
	done.firstStep = getStep(first.id);
	const m1 = addMilestone(targetId, { title: "First" });
	const worker = member(m1.id, "M1-work");

	await runToCompletion(worker, "sess-worker");
	await whenTargetWakesIdle();

	const wakes = listTargetWakes(targetId);
	assert.equal(wakes.length, 1, "one transition, one wake");
	assert.equal(wakes[0].reason, "milestone_done");
	assert.equal(wakes[0].status, "delivered");
	assert.equal(wakes[0].milestoneId, m1.id);

	const steps = listSteps(planner);
	assert.equal(steps.length, 2, "the wake is appended after the planner's first step");
	const wake = steps[1];
	assert.equal(wakes[0].plannerStepId, wake.id);
	assert.equal(
		wake.description,
		[
			'Wake: milestone 1 "First" is done.',
			"Workflows: M1-work — completed, 1/1 steps",
			"Release recorded: none",
			"Operator notes since your last step: none",
			"Decide the next move (planner context, point 3) and act on it.",
		].join("\n"),
	);
	assert.equal(wake.acceptanceCriteria, WAKE_ACCEPTANCE_CRITERIA);
	assert.equal(
		WAKE_ACCEPTANCE_CRITERIA,
		"The Target changed accordingly: the next milestone has linked, started workflows, or a failed milestone has a recovery plan running, or the Target is achieved; and a decision note was added to the Target (add_target_note).",
	);
	assert.equal(wake.useSubagent, false);
	assert.equal(wake.maxRetries, 2);
	assert.equal(wake.retryIntervalSeconds, 15);
	assert.equal(wake.recoverOnFailure, true);
	assert.equal(wake.maxRecoveries, 2);

	// It ran: dispatched once, resuming the planner's own session, and the
	// planner is running again — without a restart.
	assert.equal(wake.status, "queued", "the wake step left pending: it was dispatched");
	assert.deepEqual(dispatchesOf(wake.id), [{ jobId: wake.id, sessionId: "sess-done" }]);
	assert.equal(getWorkflow(planner)?.status, "running");
	assert.equal(getWorkflow(planner)?.lastSessionId, "sess-done");
	assert.deepEqual(getStep(first.id), done.firstStep, "the planner's first step is untouched");

	assert.ok(logMessages(targetId, "wake").includes("M1 done → planner (step 2)"));
});

test("startWorkflow still refuses a completed workflow (appendAndRun is the only way to continue one)", async () => {
	const id = hooked("completed normal");
	await runToCompletion(id, "sess-normal");
	await assert.rejects(startWorkflow(id, cfg, silent, []), (err: unknown) => {
		assert.ok(err instanceof WorkflowError);
		assert.match(err.message, /use restart instead/);
		return true;
	});
});

// --- milestone failed, queued behind a running planner ---------------------------

test("a failed milestone wakes the planner with a fail entry; the wake queues behind the step in flight", async () => {
	const { targetId, planner } = done;
	const m2 = addMilestone(targetId, { title: "Second" });
	const worker = member(m2.id, "M2-work");
	await startWorkflow(worker, cfg, silent, listSteps(worker).map((s) => s.id));
	await answer(listSteps(worker)[0].id, false, "sess-worker-2");
	assert.equal(getWorkflow(worker)?.status, "failed");
	await whenTargetWakesIdle();

	const wakes = listTargetWakes(targetId);
	assert.equal(wakes.length, 2);
	assert.equal(wakes[1].reason, "milestone_failed");
	assert.equal(wakes[1].status, "delivered");
	assert.ok(logMessages(targetId, "fail").includes('M2 "Second" failed: workflow M2-work failed.'));
	assert.ok(logMessages(targetId, "wake").includes("M2 failed → planner (step 3)"));

	const steps = listSteps(planner);
	assert.equal(steps.length, 3);
	const [, running, queued] = steps;
	assert.equal(queued.id, wakes[1].plannerStepId);
	assert.ok(queued.description.startsWith('Wake: milestone 2 "Second" is failed.\n'));
	assert.ok(queued.description.includes("Workflows: M2-work — failed, 0/1 steps"));
	// The planner is busy with the first wake: the new step waits, selected, behind it.
	assert.equal(running.status, "queued");
	assert.equal(queued.status, "pending");
	assert.equal(queued.selected, true);
	assert.equal(dispatchesOf(queued.id).length, 0, "not dispatched while another step is in flight");

	// The first wake finishes (exec, then its judge): the engine moves on to the queued one, same session.
	await finish(running.id, "sess-done");
	assert.equal(getStep(queued.id)?.status, "queued");
	assert.deepEqual(dispatchesOf(queued.id), [{ jobId: queued.id, sessionId: "sess-done" }]);
	assert.deepEqual(getStep(steps[0].id), done.firstStep, "the planner's first step is still untouched");
});

// --- one wake per transition -------------------------------------------------------

test("one wake per transition: no wake for a re-written status, a new one after done → running → done", async () => {
	const { targetId, planner } = await activeTarget("T-once", "sess-once");
	const m1 = addMilestone(targetId, { title: "Pair" });
	const a = member(m1.id, "Pair-a");
	const b = member(m1.id, "Pair-b");

	await runToCompletion(a, "sess-a");
	await whenTargetWakesIdle();
	assert.equal(listTargetWakes(targetId).length, 0, "one of two workflows done: the milestone is still running");

	await runToCompletion(b, "sess-b");
	await whenTargetWakesIdle();
	assert.equal(listTargetWakes(targetId).length, 1);

	// The same status written again (an override to what it already is, reads
	// that reconcile the badge) is not a transition.
	forceWorkflowStatus(b, "completed", silent);
	getTargetDetail(targetId);
	await sleep(50);
	await whenTargetWakesIdle();
	assert.equal(listTargetWakes(targetId).length, 1, "the same transition never wakes twice");
	assert.equal(wakeSteps(planner).length, 1);

	// A re-run: b gets a step (back to draft, the milestone is running again) and completes again.
	const again = addStep(b, "one more thing");
	await startWorkflow(b, cfg, silent, [again.id]);
	await finish(again.id, "sess-b");
	assert.equal(getWorkflow(b)?.status, "completed");
	await whenTargetWakesIdle();
	assert.equal(listTargetWakes(targetId).length, 2, "done → running → done wakes again");
	assert.equal(wakeSteps(planner).length, 2);
});

// --- pause and resume ----------------------------------------------------------------

test("while the planner is paused wakes stay pending and are logged; resume delivers them in order", async () => {
	const { targetId, planner } = await activeTarget("T-pause", "sess-pause");
	const m1 = addMilestone(targetId, { title: "A" });
	const m2 = addMilestone(targetId, { title: "B" });
	const a = member(m1.id, "A-work");
	const b = member(m2.id, "B-work");

	assert.equal((await call("POST", `/api/targets/${targetId}/planner/pause`)).status, 200);
	// The operator's status override is a transition like any other.
	forceWorkflowStatus(a, "completed", silent);
	forceWorkflowStatus(b, "completed", silent);
	await whenTargetWakesIdle();

	const pending = listTargetWakes(targetId, "pending");
	assert.deepEqual(
		pending.map((w) => [w.reason, w.milestoneId]),
		[
			["milestone_done", m1.id],
			["milestone_done", m2.id],
		],
	);
	assert.equal(listSteps(planner).length, 1, "nothing reaches a paused planner");
	const queuedLog = logMessages(targetId, "wake");
	assert.ok(queuedLog.includes('wake queued (planner paused): milestone_done (M1 "A")'));
	assert.ok(queuedLog.includes('wake queued (planner paused): milestone_done (M2 "B")'));
	const paused = getTargetDetail(targetId);
	assert.equal(paused?.displayStatus, "paused");
	assert.deepEqual(
		paused?.queuedWakes.map((w) => w.summary),
		['Wake: milestone 1 "A" is done.', 'Wake: milestone 2 "B" is done.'],
	);

	const resumed = await call("POST", `/api/targets/${targetId}/planner/resume`);
	assert.equal(resumed.status, 200);
	assert.deepEqual(resumed.json.target.queuedWakes, [], "the answer no longer lists them as queued");

	const steps = listSteps(planner);
	assert.equal(steps.length, 3);
	const delivered = listTargetWakes(targetId);
	assert.deepEqual(
		delivered.map((w) => [w.status, w.plannerStepId]),
		[
			["delivered", steps[1].id],
			["delivered", steps[2].id],
		],
		"delivered in the order they were queued",
	);
	assert.ok(steps[1].description.startsWith('Wake: milestone 1 "A" is done.'));
	assert.ok(steps[2].description.startsWith('Wake: milestone 2 "B" is done.'));
	assert.equal(steps[1].status, "queued", "the first one runs");
	assert.equal(steps[2].status, "pending", "the second waits behind it");
	assert.equal(steps[2].selected, true);
	assert.ok(logMessages(targetId, "wake").includes("M1 done → planner (step 2)"));
	assert.ok(logMessages(targetId, "wake").includes("M2 done → planner (step 3)"));
});

// --- operator note -------------------------------------------------------------------

test("an operator note wakes the planner; a paused planner queues it; other kinds never wake", async () => {
	const { targetId, planner } = await activeTarget("T-note", "sess-note");

	const noted = await call("POST", `/api/targets/${targetId}/log`, { kind: "operator", message: "Use the small model next." });
	assert.equal(noted.status, 201);
	const steps = listSteps(planner);
	assert.equal(steps.length, 2);
	assert.equal(
		steps[1].description,
		[
			'Wake: operator note on target "T-note".',
			"Note: Use the small model next.",
			"Decide the next move (planner context, point 3) and act on it.",
		].join("\n"),
	);
	assert.equal(steps[1].acceptanceCriteria, WAKE_ACCEPTANCE_CRITERIA);
	assert.equal(steps[1].status, "queued", "dispatched");
	assert.deepEqual(dispatchesOf(steps[1].id), [{ jobId: steps[1].id, sessionId: "sess-note" }]);
	assert.ok(logMessages(targetId, "wake").includes("operator note → planner (step 2)"));
	assert.equal(listTargetWakes(targetId)[0].reason, "operator_note");

	assert.equal((await call("POST", `/api/targets/${targetId}/log`, { kind: "decision", message: "Noted." })).status, 201);
	assert.equal(listSteps(planner).length, 2, "a decision note is the planner's own, not a wake");

	await call("POST", `/api/targets/${targetId}/planner/pause`);
	await call("POST", `/api/targets/${targetId}/log`, { kind: "operator", message: "Second thought." });
	assert.equal(listSteps(planner).length, 2);
	assert.ok(logMessages(targetId, "wake").includes("wake queued (planner paused): operator_note"));
	assert.equal(listTargetWakes(targetId, "pending").length, 1);

	await call("POST", `/api/targets/${targetId}/planner/resume`);
	const after = listSteps(planner);
	assert.equal(after.length, 3);
	assert.ok(after[2].description.includes("Note: Second thought."));
	assert.equal(after[2].status, "pending", "queued behind the first note's step, still in flight");

	// A milestone wake doesn't repeat notes that woke the planner on their own.
	const m1 = addMilestone(targetId, { title: "After notes" });
	forceWorkflowStatus(member(m1.id, "Notes-work"), "completed", silent);
	await whenTargetWakesIdle();
	const milestoneWake = listSteps(planner)[3];
	assert.ok(milestoneWake.description.includes("Operator notes since your last step: none"));
});

test("a planner cannot wake itself in a loop with operator notes sent through the MCP", async () => {
	const { targetId, planner } = await activeTarget("T-loop", "sess-loop");
	const viaMcp = { "x-target-client": "mcp" };
	const note = (message: string, headers: Record<string, string> = {}) =>
		call("POST", `/api/targets/${targetId}/log`, { kind: "operator", message }, headers);

	// The operator's /target note, from any conversation: it wakes the planner.
	await note("Ship it.", viaMcp);
	assert.equal(wakeSteps(planner).length, 1);
	const step = wakeSteps(planner)[0];
	assert.equal(inFlight(planner)?.id, step.id);

	// Sent while the planner answers that note: it may be the planner's own.
	const own = await note("I decided to ship it.", viaMcp);
	assert.equal(own.status, 201);
	assert.ok(
		own.json.target.log.some((e: any) => e.kind === "operator" && e.message === "I decided to ship it."),
		"the note is kept in the log",
	);
	assert.ok(own.json.target.log.some((e: any) => e.kind === "wake" && e.message === OPERATOR_NOTE_LOOP_GUARD_MESSAGE));
	assert.equal(listTargetWakes(targetId, "pending").length, 0);
	await finish(step.id, "sess-loop");
	assert.equal(wakeSteps(planner).length, 1, "no new step: the loop stops here");
	assert.equal(getWorkflow(planner)?.status, "completed");

	// The Targets tab (no MCP header) always wakes, even then; and so does the MCP once that step ended.
	await note("And now the docs.", viaMcp);
	assert.equal(wakeSteps(planner).length, 2);
	await note("From the Targets tab.");
	assert.equal(wakeSteps(planner).length, 3);
	assert.equal(logMessages(targetId, "wake").filter((m) => m === OPERATOR_NOTE_LOOP_GUARD_MESSAGE).length, 1);
});

// --- who wakes ----------------------------------------------------------------------

test("draft, achieved and abandoned targets, and a target without a planner, never wake", async () => {
	for (const status of ["draft", "achieved", "abandoned"] as const) {
		const target = createTarget({ name: `T-${status}`, status });
		const planner = await completedPlanner(`sess-${status}`);
		setTargetPlanner(target.id, planner);
		const milestone = addMilestone(target.id, { title: "Quiet" });
		forceWorkflowStatus(member(milestone.id, `${status}-work`), "completed", silent);
		await call("POST", `/api/targets/${target.id}/log`, { kind: "operator", message: "hello?" });
		await whenTargetWakesIdle();
		assert.equal(getTargetDetail(target.id)?.milestones[0].status, "done");
		assert.equal(listTargetWakes(target.id).length, 0, `a ${status} target queues no wake`);
		assert.equal(listSteps(planner).length, 1, `a ${status} target's planner gets no step`);
	}

	const plannerless = createTarget({ name: "T-no-planner", status: "active" });
	const milestone = addMilestone(plannerless.id, { title: "Alone" });
	forceWorkflowStatus(member(milestone.id, "alone-work"), "completed", silent);
	await whenTargetWakesIdle();
	assert.equal(listTargetWakes(plannerless.id).length, 0, "nobody to wake");
});

test("the planner cannot be linked to a milestone (workflow_is_planner)", () => {
	const milestone = addMilestone(done.targetId, { title: "Not for the planner" });
	assert.throws(
		() => setWorkflowMilestone(done.planner, milestone.id),
		(err: unknown) => err instanceof TargetStoreError && err.code === "workflow_is_planner",
	);
});

// --- boot ---------------------------------------------------------------------------

test("link, delete and skip changes that end a milestone wake the planner too", async () => {
	const { targetId, planner } = await activeTarget("T-links", "sess-links");
	const heads = () => wakeSteps(planner).map((s) => s.description.split("\n")[0]);

	// Unlinking the last running workflow leaves only completed ones: done.
	const m1 = addMilestone(targetId, { title: "Unlink" });
	const m1Done = member(m1.id, "M1-done");
	const m1Running = member(m1.id, "M1-running");
	setWorkflowStatus(m1Done, "completed");
	setWorkflowStatus(m1Running, "running");
	const unlinked = await call("PATCH", `/api/workflows/${m1Running}/milestone`, { milestoneId: null });
	assert.equal(unlinked.status, 200);
	await whenTargetWakesIdle();
	assert.deepEqual(heads(), ['Wake: milestone 1 "Unlink" is done.']);
	assert.ok(!wakeSteps(planner)[0].description.includes("M1-running"), "the wake lists the workflows left in it");

	// Deleting it: the one left is failed, so the milestone is, with its log entry.
	const m2 = addMilestone(targetId, { title: "Delete" });
	const m2Failed = member(m2.id, "M2-failed");
	const m2Running = member(m2.id, "M2-running");
	setWorkflowStatus(m2Failed, "failed");
	setWorkflowStatus(m2Running, "running");
	removeWorkflow(m2Running);
	await whenTargetWakesIdle();
	assert.equal(heads()[1], 'Wake: milestone 2 "Delete" is failed.');
	assert.deepEqual(logMessages(targetId, "fail"), ['M2 "Delete" failed: workflow M2-failed failed.']);

	// Clearing the skip flag uncovers a milestone that is already done.
	const m3 = addMilestone(targetId, { title: "Unskip" });
	const m3Done = member(m3.id, "M3-done");
	updateMilestone(targetId, m3.id, { skipped: true });
	setWorkflowStatus(m3Done, "completed");
	await whenTargetWakesIdle();
	assert.equal(heads().length, 2, "a skipped milestone wakes nobody");
	updateMilestone(targetId, m3.id, { skipped: false });
	await whenTargetWakesIdle();
	assert.equal(heads()[2], 'Wake: milestone 3 "Unskip" is done.');

	// A change that leaves the status alone, or clears it, wakes nobody.
	updateMilestone(targetId, m3.id, { title: "Unskip, renamed" });
	setWorkflowMilestone(m3Done, null);
	await whenTargetWakesIdle();
	assert.equal(heads().length, 3);
	assert.equal(listTargetWakes(targetId).length, 3);
});

test("a planner that refuses the wake holds it: logged once, delivered when it can take steps again", async () => {
	const { targetId, planner } = await activeTarget("T-refused", "sess-refused");
	const refusals = () => logMessages(targetId, "wake").filter((m) => m.startsWith("wake not delivered: "));

	assert.equal((await call("POST", `/api/workflows/${planner}/archive`)).status, 200);
	for (const title of ["One", "Two"]) {
		const m = addMilestone(targetId, { title });
		forceWorkflowStatus(member(m.id, `${title}-work`), "completed", silent);
		await whenTargetWakesIdle();
	}
	await call("PATCH", `/api/targets/${targetId}`, { goal: "Every trigger tries again." });
	await deliverAllPendingWakes();
	assert.equal(listTargetWakes(targetId, "pending").length, 2);
	assert.equal(wakeSteps(planner).length, 0);
	assert.equal(refusals().length, 1, "the same refusal is logged once, not on every try");

	const unarchived = await call("POST", `/api/workflows/${planner}/unarchive`);
	assert.equal(unarchived.status, 200);
	assert.equal(unarchived.json.workflow.archivedAt, null);
	assert.deepEqual(
		wakeSteps(planner).map((s) => s.description.split("\n")[0]),
		['Wake: milestone 1 "One" is done.', 'Wake: milestone 2 "Two" is done.'],
		"unarchiving it delivers what it refused, in order",
	);
	assert.equal(listTargetWakes(targetId, "pending").length, 0);

	// The same for a planner that became the armed instance of a schedule.
	const armed = await activeTarget("T-armed", "sess-armed");
	setSchedule(armed.planner, { spec: { kind: "daily", time: "09:00" }, timezone: "UTC" });
	const m = addMilestone(armed.targetId, { title: "Armed" });
	forceWorkflowStatus(member(m.id, "Armed-work"), "completed", silent);
	await whenTargetWakesIdle();
	assert.equal(listTargetWakes(armed.targetId, "pending").length, 1);
	assert.equal((await call("DELETE", `/api/workflows/${armed.planner}/schedule`)).status, 200);
	assert.equal(listTargetWakes(armed.targetId, "pending").length, 0);
	assert.equal(wakeSteps(armed.planner).length, 1);
});

test("pending wakes are delivered at boot; a paused planner's stay pending", async () => {
	const { targetId, planner } = await activeTarget("T-boot", "sess-boot");
	const milestone = addMilestone(targetId, { title: "Boot" });
	// Queued by the previous process, which stopped before delivering it.
	insertTargetWake({
		targetId,
		milestoneId: milestone.id,
		reason: "milestone_done",
		message: ['Wake: milestone 1 "Boot" is done.', "Workflows: none", "Release recorded: none"].join("\n"),
	});
	const held = await activeTarget("T-boot-paused", "sess-boot-paused");
	setTargetPlannerPaused(held.targetId, true);
	insertTargetWake({ targetId: held.targetId, milestoneId: null, reason: "operator_note", message: "later" });

	assert.equal(await deliverAllPendingWakes(), 1);
	await whenTargetWakesIdle();

	const steps = listSteps(planner);
	assert.equal(steps.length, 2);
	assert.equal(steps[1].description, ['Wake: milestone 1 "Boot" is done.', "Workflows: none", "Release recorded: none", "Operator notes since your last step: none", "Decide the next move (planner context, point 3) and act on it."].join("\n"));
	assert.equal(steps[1].status, "queued");
	assert.deepEqual(dispatchesOf(steps[1].id), [{ jobId: steps[1].id, sessionId: "sess-boot" }]);
	assert.equal(listTargetWakes(targetId, "pending").length, 0);
	assert.equal(listTargetWakes(held.targetId, "pending").length, 1, "paused: still queued");
	assert.equal(listSteps(held.planner).length, 1);
});

// --- the step text --------------------------------------------------------------------

test("the wake lists every workflow, the release, and the notes the planner was not woken for", async () => {
	const target = createTarget({ name: "T-text", status: "draft" });
	const planner = await completedPlanner("sess-text");
	setTargetPlanner(target.id, planner);
	await sleep(5); // after the planner's last finished step
	addTargetLog(target.id, { kind: "operator", message: "Keep the scope\nsmall." }); // a draft target: no wake of its own
	updateTarget(target.id, { status: "active" });
	const milestone = addMilestone(target.id, { title: "Two workflows" });
	const a = member(milestone.id, "W-a");
	const b = member(milestone.id, "W-b", ["one", "two"]);
	recordTargetRelease(target.id, { milestoneId: milestone.id, version: "v0.1.0", tag: "t-v0.1.0" });

	await runToCompletion(a, "sess-a");
	await runToCompletion(b, "sess-b");
	await whenTargetWakesIdle();

	const wake = listSteps(planner)[1];
	assert.equal(
		wake.description,
		[
			'Wake: milestone 1 "Two workflows" is done.',
			"Workflows: W-a — completed, 1/1 steps",
			"  W-b — completed, 2/2 steps",
			"Release recorded: v0.1.0 (t-v0.1.0)",
			"Operator notes since your last step: Keep the scope small.",
			"Decide the next move (planner context, point 3) and act on it.",
		].join("\n"),
	);
});

// --- appendAndRun ------------------------------------------------------------------------

test("appendAndRun on a never-started draft starts it with all its steps", async () => {
	const id = hooked("fresh", ["one", "two"]);
	const result = await appendAndRun(id, { description: "appended", acceptanceCriteria: "says hi" }, cfg, silent);
	assert.equal(result.action, "started");
	assert.equal(result.workflow.status, "running");
	const [one, two, appended] = listSteps(id);
	assert.equal(one.status, "queued", "the first step runs first");
	assert.equal(two.selected, true);
	assert.equal(appended.selected, true);
	assert.equal(appended.status, "pending");
	assert.equal(appended.acceptanceCriteria, "says hi");
	assert.equal(appended.useSubagent, APPENDED_STEP_SETTINGS.useSubagent);
});

test("appendAndRun on a paused workflow appends and selects, and does not run", async () => {
	const id = hooked("paused", ["one"]);
	await startWorkflow(id, cfg, silent, listSteps(id).map((s) => s.id));
	pauseWorkflow(id);
	const result = await appendAndRun(id, { description: "appended" }, cfg, silent);
	assert.equal(result.action, "held");
	assert.equal(getWorkflow(id)?.status, "paused");
	assert.equal(result.step.selected, true);
	assert.equal(result.step.status, "pending");
	assert.equal(dispatchesOf(result.step.id).length, 0);
});

test("appendAndRun on a waiting workflow queues the step behind the gate", async () => {
	const id = hooked("waiting", ["one"]);
	await startWorkflow(id, cfg, silent, listSteps(id).map((s) => s.id));
	assert.ok(markStepWaiting(listSteps(id)[0].id, { result: "held" }));
	setWorkflowStatus(id, "waiting");
	const result = await appendAndRun(id, { description: "appended" }, cfg, silent);
	assert.equal(result.action, "queued");
	assert.equal(getWorkflow(id)?.status, "waiting");
	assert.equal(result.step.selected, true);
	assert.equal(dispatchesOf(result.step.id).length, 0);
});

test("appendAndRun may add to a recovering workflow, which the operator may not", async () => {
	const id = hooked("recovering", ["one"]);
	setWorkflowStatus(id, "recovering");
	assert.throws(() => addStep(id, "by hand", { actor: "operator" }), /recover/i);
	const result = await appendAndRun(id, { description: "appended" }, cfg, silent);
	assert.equal(result.action, "queued");
	assert.equal(getWorkflow(id)?.status, "recovering");
	assert.equal(result.step.selected, true);
	assert.equal(dispatchesOf(result.step.id).length, 0);
});

test("appendAndRun on a failed workflow runs only the pending steps; the failed one stays failed", async () => {
	const id = hooked("failed", ["one", "two"]);
	await startWorkflow(id, cfg, silent, [listSteps(id)[0].id]);
	const [one] = listSteps(id);
	await answer(one.id, false, "sess-failed");
	assert.equal(getWorkflow(id)?.status, "failed");
	const failedOne = getStep(one.id);

	const result = await appendAndRun(id, { description: "appended" }, cfg, silent);
	assert.equal(result.action, "ran");
	const [, two, appended] = listSteps(id);
	// Only the pending steps are selected now; the failed step keeps everything else.
	const unselected = (step: typeof failedOne) => step && { ...step, selected: false };
	assert.deepEqual(unselected(getStep(one.id)), unselected(failedOne), "the failed step is neither reset nor re-run");
	assert.equal(getStep(one.id)?.selected, false);
	assert.equal(dispatchesOf(one.id).length, 1);
	assert.equal(two.status, "queued", "the pending step left before it runs first, in the same session");
	assert.equal(dispatchesOf(two.id)[0].sessionId, "sess-failed");
	assert.equal(appended.selected, true);

	await finish(two.id, "sess-failed");
	assert.equal(getStep(appended.id)?.status, "queued");
	await finish(appended.id, "sess-failed");
	assert.equal(getWorkflow(id)?.status, "failed", "a failed step still makes the run end failed");
});

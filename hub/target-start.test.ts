/**
 * Start Target (target-start.ts): the planner's ticked pending steps launch once,
 * in order and in the planner's conversation; the Target becomes active once the
 * broker accepted the launch; a second request, a Start on the planner's page and
 * a wake all share that one launch; every reason Start does not apply is refused
 * with nothing changed.
 *
 * Same conventions as target-wake.test.ts: a throwaway TARGET_HOME, steps driven
 * through `onStepResult` (awb's callback), and a local HTTP server standing in for
 * the broker. It records each dispatch (job id and the session it resumes) and
 * answers 200, or 500 while `brokerAnswer` says so. Launches are counted from
 * what the broker received, not from what the hub says.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { Step } from "./db.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-start-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const { getStep, getWorkflow, insertStep, insertWorkflow, listSteps, open, selectStep, setWorkflowStatus } = await import("./db.ts");
const { archiveWorkflow, onStepResult, setConversationContext, startWorkflow } = await import("./workflow.ts");
const {
	createTarget,
	getTarget,
	insertTargetWake,
	listTargetLog,
	listTargetWakes,
	setTargetPlanner,
	setTargetPlannerPaused,
	TargetStoreError,
	updateTarget,
} = await import("./targets-store.ts");
const { PlannerLaunchFailed, startStateOf, startTarget, TargetStartBlocked, targetDetailWithStart } = await import(
	"./target-start.ts"
);
const { _quotaLaunchImpl } = await import("./quota-wait.ts");
const { loadConfig } = await import("./config.ts");
type QuotaReading = import("./quota.ts").QuotaReading;

const cfg = loadConfig();
const silent = () => {};

// --- fake broker -----------------------------------------------------------

const dispatches: { jobId: string; sessionId: string | null }[] = [];
/** While "refuse", the broker answers every dispatch with 500 (it took nothing). */
let brokerAnswer: "accept" | "refuse" = "accept";

const fakeBroker = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		let jobId: string | null = null;
		try {
			const parsed = JSON.parse(body) as { jobId?: unknown };
			if (typeof parsed.jobId === "string") jobId = parsed.jobId;
		} catch {
			// Not a dispatch body (a capability probe): answer it like any other request.
		}
		if (jobId !== null) {
			const session = req.headers.sessionid;
			dispatches.push({ jobId, sessionId: typeof session === "string" ? session : null });
			if (brokerAnswer === "refuse") {
				res.writeHead(500, { "content-type": "text/plain" });
				res.end("refused");
				return;
			}
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => fakeBroker.listen(0, "127.0.0.1", resolve));
const brokerAddress = fakeBroker.address();
if (!brokerAddress || typeof brokerAddress === "string") throw new Error("fake broker did not bind a port");
const fakeHookUrl = `http://127.0.0.1:${brokerAddress.port}/hook/agent`;
/** A port that was open and is closed now: the connection is refused, so nothing reaches the broker. */
const deadPort = await new Promise<number>((resolve) => {
	const closed = http.createServer();
	closed.listen(0, "127.0.0.1", () => {
		const { port } = closed.address() as { port: number };
		closed.close(() => resolve(port));
	});
});
const deadHookUrl = `http://127.0.0.1:${deadPort}/hook/agent`;

test.after(() => {
	fakeBroker.close();
});

// --- helpers -----------------------------------------------------------------

const ACCEPT = '{"ok": true, "reason": "fine"}';
let seq = 0;

interface StepSpec {
	text: string;
	selected?: boolean;
}

/** A planner workflow with its context (unless null) and the given steps, on the fake broker (or `hookUrl`). */
function plannerWorkflow(
	name: string,
	steps: (string | StepSpec)[],
	{ context = "The charter of this Target.", hookUrl = fakeHookUrl }: { context?: string | null; hookUrl?: string } = {},
): string {
	const id = `wf-start-${++seq}`;
	insertWorkflow({
		id,
		name,
		agentName: `agent-${id}`,
		hookUrl,
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	if (context !== null) setConversationContext(id, context);
	for (const step of steps) {
		const spec = typeof step === "string" ? { text: step } : step;
		insertStep(id, spec.text, { selected: spec.selected ?? true });
	}
	return id;
}

function draftTarget(name: string, planner?: string): string {
	const target = createTarget({ name, status: "draft" });
	if (planner) setTargetPlanner(target.id, planner);
	return target.id;
}

/** The dispatches the broker received for this workflow's steps, in order. */
function jobsOf(workflowId: string): string[] {
	const own = new Set(listSteps(workflowId).map((s) => s.id));
	return dispatches.filter((d) => own.has(d.jobId)).map((d) => d.jobId);
}

function sessionsOf(workflowId: string): (string | null)[] {
	const own = new Set(listSteps(workflowId).map((s) => s.id));
	return dispatches.filter((d) => own.has(d.jobId)).map((d) => d.sessionId);
}

const contextOf = (workflowId: string): Step => listSteps(workflowId).find((s) => s.kind === "context") as Step;

/** Answers the step's exec run as awb's callback would, and its judge's verdict when it has one. */
async function finish(stepId: string, sessionId: string): Promise<void> {
	await onStepResult(stepId, { ok: true, result: "fine", sessionId }, cfg, silent);
	if (getStep(stepId)?.phase === "judge") {
		await onStepResult(stepId, { ok: true, result: ACCEPT, sessionId }, cfg, silent);
	}
	assert.equal(getStep(stepId)?.status, "done", "the step finished");
}

/** Everything a refused Start must leave as it was. */
function snapshotOf(targetId: string): string {
	const target = getTarget(targetId);
	assert.ok(target);
	const planner = target.plannerWorkflowId ? getWorkflow(target.plannerWorkflowId) : null;
	return JSON.stringify({
		status: target.status,
		plannerPaused: target.plannerPaused,
		log: listTargetLog(targetId).length,
		wakes: listTargetWakes(targetId).length,
		planner: planner
			? {
					status: planner.status,
					archived: planner.archivedAt,
					schedule: planner.scheduleState,
					steps: listSteps(planner.id).map((s) => [s.status, s.selected]),
					dispatched: jobsOf(planner.id).length,
				}
			: null,
	});
}

// --- launch ----------------------------------------------------------------

test("Start launches only the ticked pending steps, in order, in the planner's conversation", async () => {
	const planner = plannerWorkflow("planner: order", ["plan the first milestone", { text: "left unticked", selected: false }, "launch the second step"]);
	const target = draftTarget("T order", planner);
	const context = contextOf(planner);
	const steps = listSteps(planner);
	const first = steps.find((s) => s.description === "plan the first milestone") as NonNullable<ReturnType<typeof getStep>>;
	const skipped = steps.find((s) => s.description === "left unticked") as NonNullable<ReturnType<typeof getStep>>;
	const last = steps.find((s) => s.description === "launch the second step") as NonNullable<ReturnType<typeof getStep>>;

	const outcome = await startTarget(target, cfg, silent);
	assert.equal(outcome.started, true);
	assert.equal(outcome.activated, true);
	assert.equal(outcome.target.status, "active");
	assert.deepEqual(jobsOf(planner), [context.id], "only the context is in flight: the rest waits for its answer");

	await finish(context.id, "conv-order");
	await finish(first.id, "conv-order");
	await finish(last.id, "conv-order");

	assert.deepEqual(jobsOf(planner), [context.id, first.id, last.id], "ticked steps only, in order");
	assert.deepEqual(sessionsOf(planner), [null, "conv-order", "conv-order"], "one conversation: each run resumes the last");
	assert.equal(getStep(skipped.id)?.status, "pending", "the unticked step never runs");
	assert.equal(getStep(skipped.id)?.selected, false, "and it stays unticked");
	// The engine settles a run whose selection drained with a step still pending as draft, not completed.
	assert.equal(getWorkflow(planner)?.status, "draft");

	const started = listTargetLog(target).filter((e) => e.kind === "wake" && e.message.startsWith("Target started"));
	assert.equal(started.length, 1, "one log entry for the Start");
	assert.equal(started[0].message, `Target started → planner (step ${context.orderIndex + 1})`);
});

test("many requests at once, and later ones, launch once: one started, the rest answer false", async () => {
	const planner = plannerWorkflow("planner: double", ["work"]);
	const target = draftTarget("T double", planner);
	const context = contextOf(planner);

	const burst = await Promise.allSettled(Array.from({ length: 10 }, () => startTarget(target, cfg, silent)));
	const answers = burst.map((r) => {
		assert.equal(r.status, "fulfilled", r.status === "rejected" ? String(r.reason) : "");
		return r.value;
	});
	assert.equal(answers.filter((a) => a.started).length, 1, "one launch");
	assert.equal(answers.filter((a) => a.activated).length, 1, "one activation");
	assert.equal(answers.filter((a) => !a.started && !a.activated).length, 9);
	assert.deepEqual(jobsOf(planner), [context.id], "the broker received the context once");

	const later = await startTarget(target, cfg, silent);
	assert.equal(later.started, false);
	assert.equal(later.activated, false);
	assert.deepEqual(jobsOf(planner), [context.id], "a later request launches nothing");
});

test("Start Target with Start on the planner's page, in either order, launches the initial work once", async () => {
	// Target first: Start Target claims and launches; the page's Start joins that launch.
	{
		const planner = plannerWorkflow("planner: target-first", ["work"]);
		const target = draftTarget("T target-first", planner);
		const ticked = listSteps(planner).filter((s) => s.status === "pending" && s.selected).map((s) => s.id);
		const [outcome] = await Promise.all([startTarget(target, cfg, silent), startWorkflow(planner, cfg, silent, ticked)]);
		assert.deepEqual([outcome.started, outcome.activated], [true, true]);
		assert.equal(getTarget(target)?.status, "active");
		assert.deepEqual(jobsOf(planner), [contextOf(planner).id], "the context dispatched once");
	}
	// Page first: its launch is in flight when Start Target arrives; Start Target waits for it, then only activates.
	{
		const planner = plannerWorkflow("planner: page-first", ["work"]);
		const target = draftTarget("T page-first", planner);
		const ticked = listSteps(planner).filter((s) => s.status === "pending" && s.selected).map((s) => s.id);
		const [, outcome] = await Promise.all([startWorkflow(planner, cfg, silent, ticked), startTarget(target, cfg, silent)]);
		assert.deepEqual([outcome.started, outcome.activated], [false, true]);
		assert.equal(getTarget(target)?.status, "active");
		assert.deepEqual(jobsOf(planner), [contextOf(planner).id], "the context dispatched once");
	}
});

test("Start Target with a manual activation launches the initial work once and does not activate it twice", async () => {
	const planner = plannerWorkflow("planner: manual", ["work"]);
	const target = draftTarget("T manual", planner);
	const context = contextOf(planner);

	const launch = startTarget(target, cfg, silent);
	updateTarget(target, { status: "active" });
	const outcome = await launch;

	assert.equal(outcome.started, true, "this request launched the planner");
	assert.equal(outcome.activated, false, "the operator's activation made the Target active, not this request");
	assert.equal(getTarget(target)?.status, "active");
	assert.deepEqual(jobsOf(planner), [context.id]);
});

test("with a wake pending, the wake goes after the initial work, in order", async () => {
	const planner = plannerWorkflow("planner: wake", ["first work"]);
	const target = draftTarget("T wake", planner);
	const context = contextOf(planner);
	const first = listSteps(planner).find((s) => s.description === "first work") as NonNullable<ReturnType<typeof getStep>>;
	insertTargetWake({ targetId: target, milestoneId: null, reason: "operator_note", message: "Please check the plan.", at: new Date().toISOString() });

	const outcome = await startTarget(target, cfg, silent);
	assert.equal(outcome.started, true);
	assert.equal(outcome.activated, true);
	assert.deepEqual(jobsOf(planner), [context.id], "the initial work is in flight; the wake waits behind it");

	await finish(context.id, "conv-wake");
	await finish(first.id, "conv-wake");
	const wakeStep = listSteps(planner).at(-1) as NonNullable<ReturnType<typeof getStep>>;
	assert.match(wakeStep.description, /^Wake: operator note on target/);
	assert.deepEqual(jobsOf(planner), [context.id, first.id, wakeStep.id], "the wake after the initial work");
	assert.equal(listTargetWakes(target, "delivered").length, 1, "the wake is delivered");
});

test("a draft Target whose planner is already at work is only activated", async () => {
	const planner = plannerWorkflow("planner: at work", ["work"]);
	const context = contextOf(planner);
	const ticked = listSteps(planner).filter((s) => s.selected && s.status === "pending").map((s) => s.id);
	await startWorkflow(planner, cfg, silent, ticked);
	assert.deepEqual(jobsOf(planner), [context.id]);

	const target = draftTarget("T at work", planner);
	const state = startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>);
	assert.equal(state?.state, "ready", "pressing Start here is allowed");

	const outcome = await startTarget(target, cfg, silent);
	assert.equal(outcome.started, false, "nothing launched");
	assert.equal(outcome.activated, true, "the Target is made active");
	assert.equal(getTarget(target)?.status, "active");
	assert.deepEqual(jobsOf(planner), [context.id], "no second dispatch");
});

test("a launch the quota gate holds counts as launched: the Target is active and the planner waits in quota_wait", async () => {
	// A reading over the threshold on every runner: the gate defers the launch into a quota wait.
	_quotaLaunchImpl.read = async (runner): Promise<QuotaReading> => ({
		runner,
		accountKey: "fake-account",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [{ kind: "five_hour", scope: null, usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), windowMinutes: 300 }],
	});
	// The planner's hook must be a local claude hook for the gate to read its quota: hooks.json names it.
	const quotaHook = "start-quota-claude";
	fs.writeFileSync(
		path.join(tmpHome, "hooks.json"),
		JSON.stringify({ host: "127.0.0.1", port: brokerAddress.port, hooks: { [quotaHook]: { consumers: ["spawn:claude"] } } }),
	);
	try {
		const planner = plannerWorkflow("planner: quota", ["work"], { hookUrl: `http://127.0.0.1:${brokerAddress.port}/hook/${quotaHook}` });
		const target = draftTarget("T quota", planner);
		const outcome = await startTarget(target, cfg, silent);
		assert.deepEqual([outcome.started, outcome.activated], [true, true], "held by the quota wait: launched");
		assert.equal(getTarget(target)?.status, "active");
		assert.equal(getWorkflow(planner)?.status, "quota_wait");
		assert.deepEqual(jobsOf(planner), [], "nothing was dispatched while the quota holds it");
	} finally {
		_quotaLaunchImpl.read = null;
	}
});

// --- the decision ----------------------------------------------------------

test("an active Target whose planner began, or that has no planner, is not started again", async () => {
	const began = plannerWorkflow("planner: began", ["work"]);
	await startWorkflow(began, cfg, silent, listSteps(began).map((s) => s.id));
	const active = createTarget({ name: "T began", status: "active" });
	setTargetPlanner(active.id, began);
	assert.equal(startStateOf(getTarget(active.id) as NonNullable<ReturnType<typeof getTarget>>), null);
	const dispatchedBefore = jobsOf(began).length;
	const again = await startTarget(active.id, cfg, silent);
	assert.equal(again.started, false);
	assert.equal(again.activated, false);
	assert.equal(jobsOf(began).length, dispatchedBefore, "no launch");

	const bare = createTarget({ name: "T bare", status: "active" });
	assert.equal(startStateOf(getTarget(bare.id) as NonNullable<ReturnType<typeof getTarget>>), null);
	const noop = await startTarget(bare.id, cfg, silent);
	assert.deepEqual([noop.started, noop.activated], [false, false]);
});

test("every reason Start does not apply is refused with 409's reason, and changes nothing", async () => {
	type Case = {
		reason: string;
		setup: () => string;
		fix: ((targetId: string) => void) | null;
	};
	const cases: Case[] = [
		{
			reason: "target_archived",
			setup: () => {
				const target = createTarget({ name: "T archived", status: "draft" });
				updateTarget(target.id, { archived: true });
				setTargetPlanner(target.id, plannerWorkflow("planner: archived target", ["work"]));
				return target.id;
			},
			fix: (t) => updateTarget(t, { archived: false }),
		},
		{
			reason: "no_planner",
			setup: () => draftTarget("T no planner"),
			fix: (t) => setTargetPlanner(t, plannerWorkflow("planner: late", ["work"])),
		},
		{
			reason: "planner_archived",
			setup: () => {
				// Linked first: the store refuses an archived planner as its planner.
				const planner = plannerWorkflow("planner: archived", ["work"]);
				const target = draftTarget("T planner archived", planner);
				setWorkflowStatus(planner, "completed");
				archiveWorkflow(planner);
				return target;
			},
			fix: null,
		},
		{
			reason: "planner_scheduled",
			setup: () => {
				// Linked first: the store refuses an armed schedule instance as its planner.
				const planner = plannerWorkflow("planner: scheduled", ["work"]);
				const target = draftTarget("T scheduled", planner);
				open().prepare("UPDATE workflows SET schedule_state = 'armed' WHERE id = ?").run(planner);
				return target;
			},
			fix: (t) => {
				const planner = getTarget(t)?.plannerWorkflowId as string;
				open().prepare("UPDATE workflows SET schedule_state = 'cancelled' WHERE id = ?").run(planner);
			},
		},
		{
			reason: "planner_paused",
			setup: () => {
				const target = draftTarget("T paused", plannerWorkflow("planner: paused", ["work"]));
				setTargetPlannerPaused(target, true);
				return target;
			},
			fix: (t) => setTargetPlannerPaused(t, false),
		},
		{
			reason: "planner_workflow_paused",
			setup: () => {
				const planner = plannerWorkflow("planner: workflow paused", ["work"]);
				setWorkflowStatus(planner, "paused");
				return draftTarget("T workflow paused", planner);
			},
			fix: (t) => setWorkflowStatus(getTarget(t)?.plannerWorkflowId as string, "draft"),
		},
		{
			reason: "planner_failed",
			setup: () => {
				const planner = plannerWorkflow("planner: failed", ["work"]);
				setWorkflowStatus(planner, "failed");
				return draftTarget("T failed", planner);
			},
			fix: (t) => setWorkflowStatus(getTarget(t)?.plannerWorkflowId as string, "draft"),
		},
		{
			reason: "no_pending_work",
			setup: () => draftTarget("T no work", plannerWorkflow("planner: no work", [])),
			fix: (t) => insertStep(getTarget(t)?.plannerWorkflowId as string, "work"),
		},
		{
			reason: "nothing_selected",
			setup: () => draftTarget("T unticked", plannerWorkflow("planner: unticked", [{ text: "work", selected: false }])),
			fix: (t) => {
				const planner = getTarget(t)?.plannerWorkflowId as string;
				const step = listSteps(planner).find((s) => s.kind !== "context") as Step;
				selectStep(step.id);
			},
		},
		{
			reason: "target_achieved",
			setup: () => createTarget({ name: "T achieved", status: "achieved" }).id,
			fix: null,
		},
		{
			reason: "target_abandoned",
			setup: () => createTarget({ name: "T abandoned", status: "abandoned" }).id,
			fix: null,
		},
	];

	for (const testCase of cases) {
		const targetId = testCase.setup();
		const before = snapshotOf(targetId);
		const state = startStateOf(getTarget(targetId) as NonNullable<ReturnType<typeof getTarget>>);
		if (testCase.reason === "target_achieved" || testCase.reason === "target_abandoned") {
			assert.equal(state, null, testCase.reason);
		} else {
			assert.equal(state?.state, "blocked", testCase.reason);
			assert.equal(state?.reason, testCase.reason);
			assert.ok(state?.message && state.message.length > 0, `${testCase.reason} has a message`);
		}

		await assert.rejects(
			startTarget(targetId, cfg, silent),
			(err: unknown) => {
				assert.ok(err instanceof TargetStartBlocked, `${testCase.reason}: ${String(err)}`);
				assert.equal(err.reason, testCase.reason);
				assert.ok(err.message.length > 0);
				return true;
			},
			testCase.reason,
		);
		assert.equal(snapshotOf(targetId), before, `${testCase.reason} changed nothing`);

		if (testCase.fix) {
			testCase.fix(targetId);
			const fixed = startStateOf(getTarget(targetId) as NonNullable<ReturnType<typeof getTarget>>);
			assert.equal(fixed?.state, "ready", `${testCase.reason} is ready once fixed`);
		}
	}
});

test("a Start refused for unticked steps works once a step is ticked", async () => {
	const planner = plannerWorkflow("planner: fixed", [{ text: "work", selected: false }]);
	const target = draftTarget("T fixed", planner);
	await assert.rejects(startTarget(target, cfg, silent), TargetStartBlocked);
	const step = listSteps(planner).find((s) => s.kind !== "context") as Step;
	selectStep(step.id);
	const outcome = await startTarget(target, cfg, silent);
	assert.equal(outcome.started, true);
	assert.equal(outcome.activated, true);
	assert.deepEqual(jobsOf(planner), [contextOf(planner).id], "the context launches first, then the ticked step waits");
});

test("the detail's start field names the same reason the Start refuses with", async () => {
	const planner = plannerWorkflow("planner: detail", [{ text: "work", selected: false }]);
	const target = draftTarget("T detail", planner);
	const detail = targetDetailWithStart(target);
	assert.equal(detail?.start?.state, "blocked");
	assert.equal(detail?.start?.reason, "nothing_selected");
	assert.equal(targetDetailWithStart("no-such-target"), null);
});

// --- refused launches ------------------------------------------------------

test("a refused launch leaves the Target draft, names the failure, and launches nothing else", async () => {
	const planner = plannerWorkflow("planner: refused", ["work"]);
	const target = draftTarget("T refused", planner);
	brokerAnswer = "refuse";
	try {
		await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => {
			assert.ok(err instanceof PlannerLaunchFailed);
			assert.match(err.message, /did not start/);
			return true;
		});
	} finally {
		brokerAnswer = "accept";
	}
	assert.equal(getTarget(target)?.status, "draft", "never active with nothing started");
	assert.ok(listTargetLog(target).some((e) => e.kind === "fail" && e.message.startsWith("Start refused")));
});

test("a hook that cannot be reached refuses the launch the same way", async () => {
	const planner = plannerWorkflow("planner: unreachable", ["work"], { hookUrl: deadHookUrl });
	const target = draftTarget("T unreachable", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchFailed);
	assert.equal(getTarget(target)?.status, "draft");
});

test("an unknown Target is refused as unknown", async () => {
	await assert.rejects(startTarget("no-such-target", cfg, silent), (err: unknown) => {
		assert.ok(err instanceof TargetStoreError);
		assert.equal(err.code, "unknown_target");
		return true;
	});
});

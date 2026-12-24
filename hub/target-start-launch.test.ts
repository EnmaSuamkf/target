/**
 * Start Target, the launches that do not go through (target-start.ts; the Start
 * attempt in targets-store.ts): a refused launch (a stopped broker, a broker that
 * answers an error), the broker lost between the planner's context and its first
 * real step, an unconfirmed launch (no answer) and its late callbacks, a new Start
 * that asks the broker to cancel first, a hub that stops at each moment of a
 * launch, and the late callbacks that are still dropped.
 *
 * Counts come from what the fake broker received, never from what the hub says.
 * The dispatch time limit is lowered for these tests (`dispatchTiming`); its value
 * in normal use is checked. The stopped-hub case is a child process, killed while
 * its dispatch is held by the broker.
 */
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { Step } from "./db.ts";
import type { StartPlan } from "./targets-store.ts";

const hubDir = path.dirname(fileURLToPath(import.meta.url));
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-start-launch-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const { dispatchFailureKind, dispatchTiming } = await import("./runner.ts");
const TIME_LIMIT_IN_USE = dispatchTiming.timeoutMs;
dispatchTiming.timeoutMs = 200;

const { getStep, getWorkflow, insertStep, insertWorkflow, listSteps, open, rotateStepCallbackToken, setStepSelected } = await import("./db.ts");
const { acceptInFlightRun, onStepResult, pauseWorkflow, rollBackStartAttempt, setConversationContext, startWorkflow } = await import("./workflow.ts");
const { createServer } = await import("./server.ts");
const { loadConfig } = await import("./config.ts");
const {
	beginStartAttempt,
	createTarget,
	getTarget,
	listTargetLog,
	recordTargetLog,
	setStartAttemptPhase,
	setTargetPlanner,
	startAttemptOf,
	updateTarget,
} = await import("./targets-store.ts");
const {
	PlannerLaunchFailed,
	PlannerLaunchUnconfirmed,
	TargetStartBlocked,
	installTargetStart,
	resolveStartAttemptsAtBoot,
	startStateOf,
	startTarget,
} = await import("./target-start.ts");
const { endDispatch, hashRunToken, isDispatchInFlight, markDispatchInFlight, noteRunReportedIn } = await import("./quota-preflight.ts");
const { queueOperatorNoteWake, whenTargetWakesIdle } = await import("./target-wake.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { _quotaLaunchImpl } = await import("./quota-wait.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
const { standaloneHookName } = await import("./awb.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetStart(cfg, silent);

// --- fake broker -------------------------------------------------------------

type Answer = "accept" | "refuse" | "hold";
/** How the broker answers a dispatch from now on: taken (200), refused (500), or never answered. */
let answer: Answer = "accept";
/** How the broker answers a cancel (`/abort`) from now on. */
let abortReply: { status: number; body: unknown } = { status: 200, body: { result: "not_running" } };
/** Every dispatch and cancel the broker received, in order. */
const events: string[] = [];
const dispatched: { jobId: string; sessionId: string | null; answer: Answer }[] = [];
/** The URL of every cancel the broker received (the hook it was sent to). */
const aborts: string[] = [];
/** While set, a cancel's answer is held until the test gives it. */
let abortHold = false;
const heldAborts: http.ServerResponse[] = [];
/** The dispatches the broker holds: their answers never come (the response is kept open). */
const held: http.ServerResponse[] = [];

function parseBody(body: string): { jobId?: unknown } {
	try {
		return JSON.parse(body) as { jobId?: unknown };
	} catch {
		return {};
	}
}

const broker = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		const parsed = parseBody(body);
		if (req.url?.endsWith("/abort")) {
			events.push(`cancel ${String(parsed.jobId)}`);
			aborts.push(req.url);
			if (abortHold) {
				heldAborts.push(res);
				return;
			}
			res.writeHead(abortReply.status, { "content-type": "application/json" });
			res.end(JSON.stringify(abortReply.body));
			return;
		}
		if (typeof parsed.jobId !== "string") {
			// A capability probe, not a dispatch.
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		const session = req.headers.sessionid;
		dispatched.push({ jobId: parsed.jobId, sessionId: typeof session === "string" ? session : null, answer });
		events.push(`dispatch ${parsed.jobId} ${answer}`);
		if (answer === "hold") {
			held.push(res);
			return;
		}
		res.writeHead(answer === "refuse" ? 500 : 200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: answer === "accept" }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
// The hook is local to this hub (so a cancel can reach it) and has no runner, so the quota gate stays out.
fs.writeFileSync(
	path.join(tmpHome, "hooks.json"),
	JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: { "start-d2": {}, "start-gate": { consumers: ["spawn:claude"] } } }),
);
const liveHook = `http://127.0.0.1:${brokerPort}/hook/start-d2`;
/** A hook with a harness: its launches wait for a quota reading, as a real planner's do. */
const gateHook = `http://127.0.0.1:${brokerPort}/hook/start-gate`;

// --- a quota reader the gate hook's launches wait on (the reading is pending, as a real one is) --------------
/** Runs once, during the next quota reading (before it answers): what changes while the quota is read. */
let duringRead: (() => void) | null = null;
const FIVE_HOUR_RESET = new Date(Date.now() + 2 * 3_600_000).toISOString();
const WEEKLY_RESET = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
_quotaLaunchImpl.read = async (runner): Promise<QuotaReading> => {
	const hook = duringRead;
	duringRead = null;
	hook?.();
	return {
		runner,
		accountKey: "0123456789abcdef0123456789abcdef",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [
			{ kind: "five_hour", scope: null, usedPercent: 10, resetsAt: FIVE_HOUR_RESET, windowMinutes: 300 },
			{ kind: "weekly", scope: null, usedPercent: 10, resetsAt: WEEKLY_RESET, windowMinutes: 10080 },
		],
	};
};

const hubServer = createServer(cfg, silent);
await new Promise<void>((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
const hubUrl = `http://127.0.0.1:${(hubServer.address() as { port: number }).port}`;

test.after(() => {
	_quotaLaunchImpl.read = null;
	for (const res of held) res.destroy();
	for (const res of heldAborts) res.destroy();
	hubServer.close();
	broker.closeAllConnections();
	broker.close();
});

// --- helpers -------------------------------------------------------------------

const settle = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > until) throw new Error("timed out waiting");
		await settle(20);
	}
}

/** A port that was open and is closed now: a stopped broker, so the connection is refused. */
async function closedPort(): Promise<number> {
	const probe = http.createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const { port } = probe.address() as { port: number };
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return port;
}

let seq = 0;

interface StepSpec {
	text: string;
	selected?: boolean;
}

/** A planner with its context and the given steps, dispatched to `hookUrl`. */
function plannerOn(hookUrl: string, steps: (string | StepSpec)[], context: string | null = "The charter."): string {
	const id = `wf-launch-${++seq}`;
	insertWorkflow({
		id,
		name: id,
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

const contextOf = (wf: string): Step => listSteps(wf).find((s) => s.kind === "context") as Step;
const inFlight = (wf: string): Step | undefined => listSteps(wf).find((s) => s.status === "queued" || s.status === "running");

/** The dispatches the broker received for this planner's steps. */
function dispatchedFor(wf: string) {
	const own = new Set(listSteps(wf).map((s) => s.id));
	return dispatched.filter((d) => own.has(d.jobId));
}

/** The jobs the broker took (answered 200) for this planner, in order. */
const accepted = (wf: string): string[] => dispatchedFor(wf).filter((d) => d.answer === "accept").map((d) => d.jobId);

/** Everything a refused or unconfirmed launch must leave as it was. */
function snapshotPlanner(wf: string): string {
	const w = getWorkflow(wf);
	return JSON.stringify({
		status: w?.status,
		session: w?.lastSessionId,
		steps: listSteps(wf).map((s) => [s.id, s.status, s.selected, s.error, s.finishedAt]),
	});
}

/** The plan a Start makes for this planner now (what runStart records). */
function planFor(wf: string): StartPlan {
	const steps = listSteps(wf);
	const ticked = steps.filter((s) => s.status === "pending" && s.selected).sort((a, b) => a.orderIndex - b.orderIndex);
	return {
		stepIds: ticked.map((s) => s.id),
		preStatus: getWorkflow(wf)?.status ?? "draft",
	};
}

/** Answers a step's run as awb's result callback would, through the engine. */
async function finishStep(stepId: string, sessionId: string): Promise<void> {
	await onStepResult(stepId, { ok: true, result: "fine", sessionId }, cfg, silent);
	assert.equal(getStep(stepId)?.status, "done", "the step finished");
}

/** Finishes every step the planner runs, one after another, in the same conversation. */
async function runUntilIdle(wf: string, sessionId: string): Promise<void> {
	for (let step = inFlight(wf); step; step = inFlight(wf)) await finishStep(step.id, sessionId);
}

/** The hub's own callback route (awb's `started` or `result`), with the run's token. */
async function callback(stepId: string, which: "started" | "result", body: Record<string, unknown>, token?: string): Promise<number> {
	const t = token ?? getStep(stepId)?.callbackToken ?? "";
	const res = await fetch(`${hubUrl}/api/steps/${stepId}/${which}?token=${t}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return res.status;
}

// --- the time limit and the refusal classes ---------------------------------------

test("the dispatch time limit is 10 s in normal use, and a test can lower it", () => {
	assert.equal(TIME_LIMIT_IN_USE, 10_000);
	assert.equal(dispatchTiming.timeoutMs, 200);
});

test("a dispatch error is refused when the connection never opened, and unconfirmed otherwise, by its code", () => {
	const withCause = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code }) });
	assert.equal(dispatchFailureKind(withCause("ECONNREFUSED")), "refused");
	assert.equal(dispatchFailureKind(withCause("ENOTFOUND")), "refused");
	assert.equal(dispatchFailureKind(withCause("ECONNRESET")), "unconfirmed", "the connection broke after the request went out");
	assert.equal(dispatchFailureKind(Object.assign(new Error("aborted"), { name: "TimeoutError" })), "unconfirmed", "no answer in time");
});

// --- refused launches --------------------------------------------------------------

test("a stopped broker refuses the launch: 502, the planner as it was, state failed; the next Start runs everything once and clears it", async () => {
	const stopped = `http://127.0.0.1:${await closedPort()}/hook/start-d2`;
	const planner = plannerOn(stopped, ["plan the first milestone", { text: "left unticked", selected: false }, "launch the second step"]);
	const target = draftTarget("T stopped", planner);
	const before = snapshotPlanner(planner);

	await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => {
		assert.ok(err instanceof PlannerLaunchFailed, String(err));
		return true;
	});
	assert.equal(getTarget(target)?.status, "draft");
	assert.equal(snapshotPlanner(planner), before, "the pending steps, ticks, session and draft status, context included, are as they were");
	assert.deepEqual(dispatchedFor(planner), [], "a stopped broker received nothing");
	const state = startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>);
	if (!state || state.state !== "failed") assert.fail(`expected failed, got ${JSON.stringify(state)}`);
	assert.match(state.message, /did not start/);
	assert.ok(state.at, "the time of the failure is kept");

	// The broker is back: the next Start launches everything once and clears the failure.
	open().prepare("UPDATE workflows SET hook_url = ? WHERE id = ?").run(liveHook, planner);
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true]);
	assert.equal(startAttemptOf(target)?.phase, "launched", "the failure is cleared; the attempt stays open until the first real step is taken");
	assert.deepEqual(accepted(planner), [contextOf(planner).id]);
	await runUntilIdle(planner, "conv-stopped");
	const stepNamed = (text: string) => listSteps(planner).find((s) => s.description === text) as Step;
	assert.deepEqual(
		accepted(planner),
		[contextOf(planner).id, stepNamed("plan the first milestone").id, stepNamed("launch the second step").id],
		"each ticked step once, in order; the unticked one never",
	);
	assert.equal(getStep(stepNamed("left unticked").id)?.status, "pending");
});

test("a broker that answers an error refuses the launch the same way", async () => {
	answer = "refuse";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T refused", planner);
	const before = snapshotPlanner(planner);
	try {
		await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => err instanceof PlannerLaunchFailed);
	} finally {
		answer = "accept";
	}
	assert.equal(getTarget(target)?.status, "draft");
	assert.equal(snapshotPlanner(planner), before);
	assert.equal(dispatchedFor(planner).length, 1, "the broker received the run once, and answered it with an error");
	assert.equal(accepted(planner).length, 0);
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "failed");
	assert.ok(listTargetLog(target).some((e) => e.kind === "fail" && e.message.startsWith("Start refused")));

	// The next Start runs it once.
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true]);
	assert.equal(accepted(planner).length, 1);
	assert.equal(startAttemptOf(target)?.phase, "launched", "the failure is cleared; the first real step closes the attempt");
});

test("an active Target stays active after a refused launch", async () => {
	answer = "refuse";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T active refused", planner);
	updateTarget(target, { status: "active" });
	try {
		await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => err instanceof PlannerLaunchFailed);
	} finally {
		answer = "accept";
	}
	assert.equal(getTarget(target)?.status, "active", "a refused launch does not take the activation back");
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "failed");
});

test("the broker lost between the context and the first real step: the Target is active, the state failed, and the next Start runs only what never ran", async () => {
	answer = "accept";
	const planner = plannerOn(liveHook, ["plan the first milestone", "launch the second step"]);
	const target = draftTarget("T lost mid-run", planner);
	const started = await startTarget(target, cfg, silent);
	assert.deepEqual([started.started, started.activated], [true, true]);
	const context = contextOf(planner);

	// The context's run finishes, and the broker refuses the next step.
	answer = "refuse";
	try {
		await onStepResult(context.id, { ok: true, result: "READY", sessionId: "conv-lost" }, cfg, silent);
	} finally {
		answer = "accept";
	}
	const [first, second] = listSteps(planner).filter((s) => s.kind !== "context");
	assert.equal(getStep(context.id)?.status, "done");
	assert.equal(getStep(first.id)?.status, "pending", "the step the broker refused goes back to pending");
	assert.equal(getTarget(target)?.status, "active");
	const failed = startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>);
	if (!failed || failed.state !== "failed") assert.fail(`expected failed, got ${JSON.stringify(failed)}`);

	// The next Start runs only what never ran, in the same conversation.
	const retry = await startTarget(target, cfg, silent);
	assert.deepEqual([retry.started, retry.activated], [true, false]);
	await runUntilIdle(planner, "conv-lost");
	assert.deepEqual(accepted(planner), [context.id, first.id, second.id], "the context ran once; each real step once");
	assert.equal(startAttemptOf(target), null);
});

// --- unconfirmed launches ----------------------------------------------------------

test("an answer that never comes is 502 planner_launch_unconfirmed: the state is unconfirmed, the step is failed, nothing is launched again by itself", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T silent", planner);
	try {
		await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => {
			assert.ok(err instanceof PlannerLaunchUnconfirmed, String(err));
			return true;
		});
	} finally {
		answer = "accept";
	}
	assert.equal(getTarget(target)?.status, "draft");
	assert.equal(getStep(contextOf(planner).id)?.status, "failed", "failed, not queued: the stale sweep cannot re-dispatch it");
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "unconfirmed");
	await settle(400);
	assert.equal(dispatchedFor(planner).length, 1, "the broker received it once, and nothing was launched again");
});

test("a late started callback of that run follows it: the Target is active, the planner goes on, nothing is launched again", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T follow started", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
	answer = "accept";
	const context = contextOf(planner);

	assert.equal(await callback(context.id, "started", { started: true }), 200);
	await settle();
	assert.equal(getTarget(target)?.status, "active", "activated");
	assert.equal(getWorkflow(planner)?.status, "running");
	assert.equal(getStep(context.id)?.status, "running", "the run is followed as running");
	assert.equal(startAttemptOf(target), null);
	assert.equal(dispatchedFor(planner).length, 1, "nothing launched");
	assert.ok(listTargetLog(target).some((e) => e.message === "Target started → planner (the earlier launch reported in)"));

	// Its result completes the context, and the next step goes on in the same conversation.
	assert.equal(await callback(context.id, "result", { ok: true, result: "READY", session_id: "conv-follow" }), 200);
	await settle();
	assert.equal(getStep(context.id)?.status, "done");
	const next = listSteps(planner).find((s) => s.kind !== "context") as Step;
	assert.deepEqual(accepted(planner), [next.id], "the context was held; the next step is the run's own, once");
});

test("a late result callback of that run follows it too", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T follow result", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
	answer = "accept";
	const context = contextOf(planner);

	assert.equal(await callback(context.id, "result", { ok: true, result: "READY", session_id: "conv-result" }), 200);
	await settle();
	assert.equal(getStep(context.id)?.status, "done");
	assert.equal(getTarget(target)?.status, "active");
	assert.equal(startAttemptOf(target), null);
	assert.equal(dispatchedFor(planner).length, 2, "the held context, then the next step once");
});

test("the late callbacks of any other failed step are still dropped", async () => {
	answer = "refuse";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	try {
		// A plain run of the workflow (no Start Target): the dispatch is refused, the step fails.
		await startWorkflow(planner, cfg, silent, listSteps(planner).map((s) => s.id));
	} finally {
		answer = "accept";
	}
	const failed = contextOf(planner);
	assert.equal(getStep(failed.id)?.status, "failed");
	assert.equal(await callback(failed.id, "result", { ok: true, result: "late", session_id: "late" }), 200);
	await settle();
	assert.equal(getStep(failed.id)?.status, "failed", "dropped: the step stays failed");
	assert.deepEqual(dispatchedFor(planner).map((d) => d.answer), ["refuse"], "and nothing was dispatched for it");
});

// --- a new Start cancels an unconfirmed run first ----------------------------------

for (const reply of ["not_running", "killed", "cancelled_queued"] as const) {
	test(`a new Start asks the broker to cancel first: "${reply}" launches once, and the old run's token no longer answers`, async () => {
		answer = "hold";
		const planner = plannerOn(liveHook, ["plan the first milestone"]);
		const target = draftTarget(`T cancel ${reply}`, planner);
		await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
		answer = "accept";
		const held = contextOf(planner).id;
		const oldToken = getStep(held)?.callbackToken ?? "";
		abortReply = { status: 200, body: { result: reply } };
		try {
			const outcome = await startTarget(target, cfg, silent);
			assert.deepEqual([outcome.started, outcome.activated], [true, true]);
		} finally {
			abortReply = { status: 200, body: { result: "not_running" } };
		}
		assert.deepEqual(
			events.filter((e) => e.includes(held)),
			[`dispatch ${held} hold`, `cancel ${held}`, `dispatch ${held} accept`],
			"held, cancelled, then launched once",
		);
		assert.equal(startAttemptOf(target)?.phase, "launched", "open until the first real step is taken");
		assert.equal(await callback(held, "started", { started: true }, oldToken), 401, "the old run's token is void");
	});
}

for (const reply of [{ status: 200, body: { result: "kill_failed" } }, { status: 500, body: { error: "boom" } }]) {
	test(`a new Start launches nothing after the broker answers ${reply.status === 200 ? "kill_failed" : "an error"} to the cancel`, async () => {
		answer = "hold";
		const planner = plannerOn(liveHook, ["plan the first milestone"]);
		const target = draftTarget("T cancel unconfirmed", planner);
		await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
		answer = "accept";
		const before = snapshotPlanner(planner);
		abortReply = reply;
		try {
			await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => {
				assert.ok(err instanceof PlannerLaunchUnconfirmed, String(err));
				return true;
			});
		} finally {
			abortReply = { status: 200, body: { result: "not_running" } };
		}
		assert.equal(dispatchedFor(planner).length, 1, "nothing was launched");
		assert.equal(snapshotPlanner(planner), before, "the planner stays as the unconfirmed launch left it");
		assert.equal(getTarget(target)?.status, "draft");
		assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "unconfirmed");
	});
}

// --- a hub that stops at each moment of a launch -------------------------------------

test("a hub that stops before the launch is sent: the boot refuses it, the planner is as it was, and nothing is launched", async () => {
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T before send", planner);
	beginStartAttempt(target, planFor(planner), contextOf(planner).id);
	const before = snapshotPlanner(planner);

	assert.equal(resolveStartAttemptsAtBoot(silent), 1);
	assert.equal(startAttemptOf(target)?.phase, "failed");
	assert.match(startAttemptOf(target)?.cause ?? "", /before the launch was sent/);
	assert.equal(snapshotPlanner(planner), before);
	assert.equal(getTarget(target)?.status, "draft");
	assert.deepEqual(dispatchedFor(planner), [], "the boot dispatched nothing");
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "failed", "never left starting");
});

test("a hub killed while its launch waits for the broker: the boot leaves it unconfirmed, launches nothing, and the next Start cancels before launching", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T killed in flight", planner);
	// A separate hub process starts the launch, and the broker holds the run.
	const child = spawn(
		process.execPath,
		[
			"--import",
			"./test-setup.ts",
			"--input-type=module",
			"-e",
			`const { loadConfig } = await import("./config.ts");
			const { startTarget } = await import("./target-start.ts");
			startTarget(${JSON.stringify(target)}, loadConfig(), () => {}).catch(() => {});
			setInterval(() => {}, 1000);`,
		],
		{ cwd: hubDir, env: process.env, stdio: "ignore" },
	);
	try {
		await waitFor(() => dispatchedFor(planner).length > 0, 20_000);
	} finally {
		child.kill("SIGKILL");
		await once(child, "exit");
		answer = "accept";
	}
	const context = contextOf(planner);
	assert.equal(getStep(context.id)?.status, "pending", "the dead hub left the step as it was");

	assert.equal(resolveStartAttemptsAtBoot(silent), 1);
	assert.equal(startAttemptOf(target)?.phase, "unconfirmed");
	assert.equal(getStep(context.id)?.status, "failed");
	assert.equal(getTarget(target)?.status, "draft");
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "unconfirmed", "never left starting");
	assert.equal(dispatchedFor(planner).length, 1, "the boot launched nothing");

	// The next Start asks the broker to cancel the run it held, then launches once.
	abortReply = { status: 200, body: { result: "not_running" } };
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true]);
	assert.deepEqual(accepted(planner), [context.id]);
	assert.equal(startAttemptOf(target)?.phase, "launched");
});

test("a hub that stops after the broker took the context, before the Target was made active: the boot activates it, and launches nothing", async () => {
	answer = "accept";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T accepted, not activated", planner);
	const plan = planFor(planner);
	beginStartAttempt(target, plan, plan.stepIds[0]);
	await startWorkflow(planner, cfg, silent, plan.stepIds);
	assert.equal(startAttemptOf(target)?.phase, "accepted");
	assert.equal(getTarget(target)?.status, "draft", "the hub stopped before it was activated");

	assert.equal(resolveStartAttemptsAtBoot(silent), 1);
	assert.equal(getTarget(target)?.status, "active");
	assert.deepEqual(accepted(planner), [contextOf(planner).id], "the boot launched nothing");
});

test("a hub stopped while it asks the broker to cancel: the boot leaves the launch unconfirmed, and nothing runs", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T cancelling", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
	answer = "accept";
	setStartAttemptPhase(target, "cancelling");

	assert.equal(resolveStartAttemptsAtBoot(silent), 1);
	assert.equal(startAttemptOf(target)?.phase, "unconfirmed");
	assert.equal(dispatchedFor(planner).length, 1);
});

// --- after a real step was accepted ----------------------------------------------------

test("a failure after the first real step was accepted does not offer Start", async () => {
	answer = "accept";
	const planner = plannerOn(liveHook, ["plan the first milestone", "launch the second step"]);
	const target = draftTarget("T real failure", planner);
	await startTarget(target, cfg, silent);
	const context = contextOf(planner);
	await finishStep(context.id, "conv-real");
	const first = listSteps(planner).find((s) => s.kind !== "context") as Step;
	assert.equal(startAttemptOf(target), null, "the first real step was taken: the attempt is closed");
	assert.equal(getStep(first.id)?.status, "queued");

	// The step's run fails: an ordinary planner failure.
	await onStepResult(first.id, { ok: false, error: "the agent failed", sessionId: "conv-real" }, cfg, silent);
	assert.equal(getWorkflow(planner)?.status, "failed");
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>), null, "Start is not offered");
	const again = await startTarget(target, cfg, silent);
	assert.deepEqual([again.started, again.activated], [false, false]);
	assert.deepEqual(accepted(planner), [context.id, first.id], "nothing was launched again");
});

test("a failed launch belongs to the planner it launched: naming another planner starts afresh", async () => {
	answer = "refuse";
	const first = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T new planner", first);
	try {
		await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchFailed);
	} finally {
		answer = "accept";
	}
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "failed");
	const second = plannerOn(liveHook, ["plan the first milestone"]);
	setTargetPlanner(target, second);
	assert.equal(startAttemptOf(target), null, "the attempt went with the planner it was about");
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "ready");
});

test("a run that reports in while its dispatch still waits for the hook is taken as launched, and the planner goes on", async () => {
	// The time limit is raised so both callbacks land while the dispatch still waits for the broker's answer.
	const limit = dispatchTiming.timeoutMs;
	dispatchTiming.timeoutMs = 1500;
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone", "launch the second step"]);
	const target = draftTarget("T reports in early", planner);
	try {
		const pending = startTarget(target, cfg, silent);
		await waitFor(() => dispatchedFor(planner).length === 1, 10_000);
		answer = "accept";
		const context = contextOf(planner);
		assert.equal(await callback(context.id, "started", { started: true }), 200);
		assert.equal(getStep(context.id)?.status, "running", "the callback is not dropped: the run is followed");
		assert.equal(await callback(context.id, "result", { ok: true, result: "READY", session_id: "conv-early" }), 200);
		const outcome = await pending;
		assert.deepEqual([outcome.started, outcome.activated], [true, true], "the run was taken: the Start answers launched");
		assert.equal(getStep(context.id)?.status, "done");
		assert.equal(getTarget(target)?.status, "active");
		await settle();
		const next = listSteps(planner).find((s) => s.description === "plan the first milestone") as Step;
		assert.equal(getStep(next.id)?.status, "queued", "the planner went on to the next step once the held dispatch returned");
		assert.deepEqual(accepted(planner), [next.id], "the context was launched once; the next step once");
	} finally {
		dispatchTiming.timeoutMs = limit;
		answer = "accept";
	}
});

// --- review fixes: what a late answer, a cancel in progress, or the planner's own work does -----

/** Gives the newest dispatch the broker holds its answer, as a late answer would (the held ones are the test's). */
function answerHeldDispatch(status: number, body: unknown): void {
	const res = held.pop();
	if (!res) throw new Error("no dispatch is held");
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

/** Gives the newest cancel the broker holds its answer. */
function answerHeldAbort(body: unknown): void {
	const res = heldAborts.pop();
	if (!res) throw new Error("no cancel is held");
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

test("a result that arrives while a new Start asks the broker to cancel is followed: nothing is launched again", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T result during cancel", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
	answer = "accept";
	const context = contextOf(planner);
	const cancelsBefore = heldAborts.length;
	abortHold = true;
	let second: Promise<{ started: boolean; activated: boolean }> | null = null;
	try {
		second = startTarget(target, cfg, silent).then((o) => ({ started: o.started, activated: o.activated }));
		await waitFor(() => heldAborts.length === cancelsBefore + 1, 2_000);
		assert.equal(startAttemptOf(target)?.phase, "cancelling", "the cancel is under way");
		// The run finishes while the broker is asked to cancel it: its result is taken, not dropped.
		assert.equal(await callback(context.id, "result", { ok: true, result: "READY", session_id: "conv-cancel" }), 200);
	} finally {
		abortHold = false;
	}
	answerHeldAbort({ result: "not_running" });
	assert.deepEqual(await second, { started: false, activated: false }, "the run was followed: this Start launched nothing");
	await settle();
	assert.equal(getStep(context.id)?.status, "done", "the result was taken");
	assert.equal(getTarget(target)?.status, "active");
	assert.equal(startAttemptOf(target), null);
	assert.equal(dispatchedFor(planner).filter((d) => d.jobId === context.id).length, 1, "the context was dispatched once, never again");
	const next = listSteps(planner).find((s) => s.kind !== "context") as Step;
	assert.deepEqual(accepted(planner), [next.id], "the planner went on with its next step, once");
});

test("a planner whose step waits for its retry is at work: Start only makes the Target active", async () => {
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	open().prepare("UPDATE workflows SET status = 'running' WHERE id = ?").run(planner);
	const step = listSteps(planner).find((s) => s.kind !== "context") as Step;
	open().prepare("UPDATE steps SET retry_at = ? WHERE id = ?").run(new Date(Date.now() + 60_000).toISOString(), step.id);
	const target = draftTarget("T retry wait", planner);
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [false, true]);
	assert.deepEqual(dispatchedFor(planner), [], "nothing is dispatched: the retry dispatches the step itself");
	assert.equal(getTarget(target)?.status, "active");
});

test("after a refused launch, a pause since or no step ticked any more blocks Start with its reason", async () => {
	answer = "refuse";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T blockers after refusal", planner);
	try {
		await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchFailed);
	} finally {
		answer = "accept";
	}
	const current = () => getTarget(target) as NonNullable<ReturnType<typeof getTarget>>;
	assert.equal(startStateOf(current())?.state, "failed");

	// The operator pauses the planner after the refusal: Start says so, and refuses.
	open().prepare("UPDATE workflows SET status = 'paused' WHERE id = ?").run(planner);
	const paused = startStateOf(current());
	assert.deepEqual([paused?.state, paused?.reason], ["blocked", "planner_workflow_paused"]);
	await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => err instanceof TargetStartBlocked && err.reason === "planner_workflow_paused");
	open().prepare("UPDATE workflows SET status = 'draft' WHERE id = ?").run(planner);

	// The operator unticks every step: nothing is left to launch, and Start says so.
	open().prepare("UPDATE steps SET selected = 0 WHERE workflow_id = ? AND kind != 'context'").run(planner);
	const unticked = startStateOf(current());
	assert.deepEqual([unticked?.state, unticked?.reason], ["blocked", "nothing_selected"]);
	await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => err instanceof TargetStartBlocked && err.reason === "nothing_selected");
	assert.equal(dispatchedFor(planner).length, 1, "the refused launch was the only dispatch");
});

test("a late callback of an unconfirmed launch does not restart a planner the operator has paused since", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T paused late", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
	answer = "accept";
	const context = contextOf(planner);
	pauseWorkflow(planner);
	assert.equal(await callback(context.id, "started", { started: true }), 200);
	await settle();
	assert.equal(getWorkflow(planner)?.status, "paused", "the operator's pause holds");
	assert.equal(getTarget(target)?.status, "active", "the run it followed activates the Target");
	assert.equal(dispatchedFor(planner).length, 1, "nothing was launched while the planner is paused");
});

test("a Target set back to draft after its launch was taken stays draft at the next boot", async () => {
	answer = "accept";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T launched, set back", planner);
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true]);
	assert.equal(startAttemptOf(target)?.phase, "launched", "launched: the Target is active and the first real step is open");
	updateTarget(target, { status: "draft" });
	resolveStartAttemptsAtBoot(silent);
	assert.equal(getTarget(target)?.status, "draft", "the boot does not activate a Target whose launch was already taken");
	assert.equal(startAttemptOf(target)?.phase, "launched");
});

test("an unconfirmed launch is written to the Target's log once; a later launch that goes through adds no failure", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T log unconfirmed", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
	const failures = () => listTargetLog(target).filter((e) => e.kind === "fail");
	assert.equal(failures().length, 1, "the unconfirmed launch is in the log");
	assert.match(failures()[0].message, /^Start unconfirmed: /);
	answer = "accept";
	abortReply = { status: 200, body: { result: "not_running" } };
	try {
		assert.equal((await startTarget(target, cfg, silent)).started, true);
	} finally {
		abortReply = { status: 200, body: { result: "not_running" } };
	}
	assert.equal(failures().length, 1, "a launch that goes through adds no failure entry");
});

test("a refused launch puts the pending steps back, but keeps a tick the operator changed since the click", () => {
	const planner = plannerOn(liveHook, ["plan the first milestone", "launch the second step"]);
	const plan = planFor(planner);
	const [first, second] = listSteps(planner).filter((s) => s.kind !== "context");
	// The operator unticks the second step after the click; the first one was refused.
	setStepSelected(second.id, false);
	open().prepare("UPDATE steps SET status = 'failed', error = 'refused' WHERE id = ?").run(first.id);
	rollBackStartAttempt(planner, plan, first.id);
	assert.equal(getStep(first.id)?.status, "pending", "the refused step is pending again");
	assert.equal(getStep(second.id)?.selected, false, "the operator's untick stands: the launch does not tick the step back");
});

test("the dispatch bookkeeping is per dispatch: another dispatch of the step does not end this one, nor drop its reported-in run", () => {
	const stepId = "bookkeeping-step-1";
	markDispatchInFlight(stepId); // the exec dispatch
	markDispatchInFlight(stepId); // a judge pass of the same step
	noteRunReportedIn(stepId, "exec-token");
	assert.equal(endDispatch(stepId, "judge-token"), false, "the judge dispatch had no run of its own reported in");
	assert.equal(isDispatchInFlight(stepId), true, "the exec dispatch is still in flight");
	assert.equal(endDispatch(stepId, "exec-token"), true, "the exec dispatch's run reported in, so the time limit does not fail it");
	assert.equal(isDispatchInFlight(stepId), false);
});

test("a run that reports in before its dispatch answered keeps a ▶ run's manual flag", () => {
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const step = listSteps(planner).find((s) => s.kind !== "context") as Step;
	open().prepare("UPDATE steps SET is_manual_run = 1 WHERE id = ?").run(step.id);
	const runToken = rotateStepCallbackToken(step.id) ?? "";
	markDispatchInFlight(step.id);
	acceptInFlightRun(step.id);
	const queued = getStep(step.id);
	assert.equal(queued?.status, "queued");
	assert.equal(queued?.manualRun, true, "the callback does not turn the ▶ run into an engine run");
	assert.equal(endDispatch(step.id, hashRunToken(runToken)), true);
});

test("the planner's own Start takes over a refused launch: the attempt closes, and the wakes held meanwhile go on", async () => {
	const stopped = `http://127.0.0.1:${await closedPort()}/hook/start-d2`;
	const planner = plannerOn(stopped, ["plan the first milestone"]);
	const target = draftTarget("T page start supersedes", planner);
	updateTarget(target, { status: "active" });
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchFailed);
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "failed");

	// A refused launch holds the Target's wakes: a note waits.
	queueOperatorNoteWake(target, recordTargetLog(target, null, "operator", "a note while the launch failed"));
	await whenTargetWakesIdle();
	await settle();
	assert.equal(listTargetLog(target).filter((e) => e.kind === "wake" && e.message.startsWith("operator note")).length, 0, "held while the launch is refused");

	// The broker is back and the planner's own Start launches it.
	open().prepare("UPDATE workflows SET hook_url = ? WHERE id = ?").run(liveHook, planner);
	const pending = listSteps(planner).filter((s) => s.status === "pending" && s.selected).map((s) => s.id);
	await startWorkflow(planner, cfg, silent, pending);
	assert.equal(startAttemptOf(target), null, "the planner's own launch took the attempt over");
	assert.notEqual(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>)?.state, "failed");
	await whenTargetWakesIdle();
	await settle();
	assert.ok(
		listTargetLog(target).some((e) => e.kind === "wake" && e.message.startsWith("operator note")),
		"the held wake went on once the attempt was closed",
	);
});

test("a wake that arrives while the first real step is being dispatched goes on once that launch is taken", async () => {
	answer = "accept";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T wake during dispatch", planner);
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true]);
	const context = contextOf(planner);
	const step = listSteps(planner).find((s) => s.kind !== "context") as Step;
	// The context's result arrives; the broker holds the first real step's dispatch.
	const heldBefore = held.length;
	answer = "hold";
	let finishing: Promise<void> | null = null;
	try {
		finishing = onStepResult(context.id, { ok: true, result: "READY", sessionId: "conv-wake" }, cfg, silent);
		await waitFor(() => held.length === heldBefore + 1, 2_000);
		assert.equal(startAttemptOf(target)?.phase, "starting", "the first real step is being launched");
		queueOperatorNoteWake(target, recordTargetLog(target, null, "operator", "a note during the launch"));
	} finally {
		answer = "accept";
	}
	await settle();
	assert.equal(listTargetLog(target).filter((e) => e.kind === "wake" && e.message.startsWith("operator note")).length, 0, "held while the launch is under way");
	answerHeldDispatch(200, { ok: true });
	await finishing;
	await whenTargetWakesIdle();
	await settle();
	assert.equal(getStep(step.id)?.status, "queued", "the first real step was taken");
	assert.ok(
		listTargetLog(target).some((e) => e.kind === "wake" && e.message.startsWith("operator note")),
		"the wake went on once the launch was taken",
	);
});

test("a Start whose first launch is a command step counts as launched once its command runs", async () => {
	const pipeline = insertPipeline({ source: "name: plain\nsteps:\n  - run: echo hi\n", approve: true });
	// A hook of its own with a workdir, so the command runs in the throwaway home.
	const hooksFile = path.join(tmpHome, "hooks.json");
	const hooksConfig = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, unknown> };
	hooksConfig.hooks["start-cmd"] = { workdir: tmpHome };
	fs.writeFileSync(hooksFile, JSON.stringify(hooksConfig));
	const planner = plannerOn(`http://127.0.0.1:${brokerPort}/hook/start-cmd`, [], null);
	const command = insertStep(planner, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {}, selected: true });
	const target = draftTarget("T command first", planner);
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true], "the command started: the launch goes through");
	assert.equal(getTarget(target)?.status, "active");
	assert.equal(startAttemptOf(target), null, "the command's start takes the attempt as launched");
	await waitFor(() => ["done", "failed"].includes(getStep(command.id)?.status ?? ""), 15_000);
	assert.equal(getStep(command.id)?.status, "done");
});

test("a new Start cancels an unconfirmed standalone step on the step's own hook, not the planner's", async () => {
	answer = "accept";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	// A standalone step's own hook is named after its workflow's agent: the planner gets a hook of that name.
	const agentName = getWorkflow(planner)?.agentName as string;
	const hooksFile = path.join(tmpHome, "hooks.json");
	const hooksConfig = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, unknown> };
	hooksConfig.hooks[agentName] = { consumers: ["spawn:claude"], workdir: tmpHome };
	fs.writeFileSync(hooksFile, JSON.stringify(hooksConfig));
	open().prepare("UPDATE workflows SET hook_url = ? WHERE id = ?").run(`http://127.0.0.1:${brokerPort}/hook/${agentName}`, planner);
	const target = draftTarget("T standalone cancel", planner);
	assert.equal((await startTarget(target, cfg, silent)).activated, true, "the context launched the planner");
	const context = contextOf(planner);
	const step = listSteps(planner).find((s) => s.kind !== "context") as Step;
	// The step becomes a standalone one (its own hook), and its run is held until the time limit.
	open().prepare("UPDATE steps SET kind = 'standalone' WHERE id = ?").run(step.id);
	answer = "hold";
	try {
		await onStepResult(context.id, { ok: true, result: "READY", sessionId: "conv-standalone" }, cfg, silent);
	} finally {
		answer = "accept";
	}
	assert.equal(startAttemptOf(target)?.phase, "unconfirmed", "the standalone step's launch gave no answer");
	assert.equal(startAttemptOf(target)?.stepId, step.id);

	const siblingHook = standaloneHookName(agentName, step.id);
	abortReply = { status: 200, body: { result: "killed" } };
	const cancelsBefore = aborts.length;
	try {
		const outcome = await startTarget(target, cfg, silent);
		assert.deepEqual([outcome.started, outcome.activated], [true, false]);
	} finally {
		abortReply = { status: 200, body: { result: "not_running" } };
	}
	const sent = aborts.slice(cancelsBefore);
	assert.equal(sent.length, 1, "one cancel was asked");
	assert.ok(sent[0].endsWith(`/hook/${siblingHook}/abort`), `the cancel went to the standalone step's own hook, not ${sent[0]}`);
	assert.equal(dispatchedFor(planner).filter((d) => d.jobId === step.id).length, 2, "the step was dispatched once, then launched again after the cancel");
});

// --- a launch called off while its quota is read, and a late callback of an archived Target -------------

test("a launch called off while its quota is read, after the context was taken, leaves the attempt as it was: nothing runs", async () => {
	answer = "accept";
	const planner = plannerOn(gateHook, ["plan the first milestone", "launch the second step"]);
	const target = draftTarget("T called off after context", planner);
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true]);
	assert.equal(startAttemptOf(target)?.phase, "launched");
	const context = contextOf(planner);
	const [first, second] = listSteps(planner).filter((s) => s.kind !== "context");

	// The context's result arrives; while the first real step's quota is read, the operator unticks every step.
	duringRead = () => {
		setStepSelected(first.id, false);
		setStepSelected(second.id, false);
	};
	await onStepResult(context.id, { ok: true, result: "READY", sessionId: "conv-called-off" }, cfg, silent);
	assert.equal(duringRead, null, "the change happened during the quota read");

	assert.deepEqual(dispatchedFor(planner).map((d) => d.jobId), [context.id], "the steps the operator unticked were never sent");
	assert.equal(getStep(first.id)?.status, "pending");
	assert.equal(getStep(first.id)?.selected, false);
	assert.equal(getWorkflow(planner)?.status, "draft", "nothing is selected any more: the planner is settled");
	assert.equal(startAttemptOf(target)?.phase, "launched", "the context taken stays taken: the attempt is not refused");
	assert.equal(startAttemptOf(target)?.stepId, context.id);
	assert.equal(getTarget(target)?.status, "active");
	const state = startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>);
	assert.deepEqual([state?.state, state?.reason], ["blocked", "nothing_selected"], "Start says why it has nothing to launch");
});

test("a first launch called off while its quota is read is refused: the planner is as it was, and nothing is sent", async () => {
	answer = "accept";
	const planner = plannerOn(gateHook, ["plan the first milestone"], null);
	const target = draftTarget("T called off before send", planner);
	const [step] = listSteps(planner);
	duringRead = () => setStepSelected(step.id, false);
	await assert.rejects(startTarget(target, cfg, silent), (err: unknown) => {
		assert.ok(err instanceof PlannerLaunchFailed, String(err));
		return true;
	});
	assert.equal(duringRead, null, "the change happened during the quota read");
	assert.equal(getTarget(target)?.status, "draft");
	assert.equal(dispatchedFor(planner).length, 0, "nothing was sent");
	assert.equal(getStep(step.id)?.status, "pending");
	assert.equal(getStep(step.id)?.selected, false, "the operator's untick stands");
	assert.equal(getWorkflow(planner)?.status, "draft");
	const attempt = startAttemptOf(target);
	assert.equal(attempt?.phase, "failed");
	assert.match(attempt?.cause ?? "", /called off/);
});

test("a late callback of an unconfirmed launch of an archived Target is followed, and does not activate the Target", async () => {
	answer = "hold";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T archived late", planner);
	await assert.rejects(startTarget(target, cfg, silent), PlannerLaunchUnconfirmed);
	answer = "accept";
	updateTarget(target, { archived: true });
	const context = contextOf(planner);

	assert.equal(await callback(context.id, "started", { started: true }), 200);
	await settle();
	assert.equal(getStep(context.id)?.status, "running", "the run is followed");
	assert.equal(startAttemptOf(target), null, "the attempt is closed");
	assert.equal(getTarget(target)?.status, "draft", "a late callback does not activate an archived Target");
	assert.notEqual(getTarget(target)?.archivedAt, null);
});

test("an active Target whose planner is dispatching its next step has no start state: its planner began its work", async () => {
	answer = "accept";
	const planner = plannerOn(liveHook, ["plan the first milestone"]);
	const target = draftTarget("T dispatching next", planner);
	const outcome = await startTarget(target, cfg, silent);
	assert.deepEqual([outcome.started, outcome.activated], [true, true]);
	const context = contextOf(planner);
	const heldBefore = held.length;

	// The context's result arrives; the broker holds the planner's next step, which is in flight.
	answer = "hold";
	let finishing: Promise<void> | null = null;
	try {
		finishing = onStepResult(context.id, { ok: true, result: "READY", sessionId: "conv-next" }, cfg, silent);
		await waitFor(() => held.length === heldBefore + 1, 2_000);
		const state = startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>);
		assert.equal(state, null, "the planner's own next step is in flight: the Target has nothing to start, and no Starting is shown");
	} finally {
		answer = "accept";
	}
	answerHeldDispatch(200, { ok: true });
	await finishing;
	await whenTargetWakesIdle();
	assert.equal(startStateOf(getTarget(target) as NonNullable<ReturnType<typeof getTarget>>), null, "still nothing once the step is taken");
});

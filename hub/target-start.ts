/**
 * Start Target (docs/targets.md, "Start Target"): one button in a Target's
 * detail that launches its planner's first work and makes the Target active.
 *
 * Two functions carry the rule. `startStateOf` decides whether Start applies and
 * why; `GET /api/targets/:id` (its `start` field) and `POST /api/targets/:id/start`
 * both call it, so they never disagree. `startTarget` is the operation: it claims
 * the Target for one launch, launches the planner's ticked pending steps in the
 * planner's own conversation (what Start on the planner's page does), makes the
 * Target active once the broker accepted that launch, and delivers the wakes still
 * pending, after it.
 *
 * Exactly once: the check and the claim run in one synchronous step, so a second
 * request while the first is under way waits for it and answers with
 * `started: false`. A launch of the planner that is already under way (its own
 * Start, a wake) is waited for before the decision. The engine refuses a second
 * dispatch of the same step on its own (workflow.ts `advance`).
 *
 * Launches that do not go through (the Start attempt, targets-store.ts): a refused
 * launch (the broker certainly did not take it) puts the planner back exactly as
 * it was and leaves state `failed`; an unconfirmed one (the broker may have it)
 * leaves its step for a late callback to follow, and a new Start asks the broker
 * to cancel that run before it launches again. The attempt is stored, so a restart
 * never leaves a Target in `starting`, and the boot launches nothing for it
 * (`resolveStartAttemptsAtBoot`).
 */

import { abortAwbRun } from "./awb.ts";
import type { HubConfig } from "./config.ts";
import { completeStep, getStep, getWorkflow, listSteps, type Step, type Workflow } from "./db.ts";
import { getStepRunRecord, isDispatchInFlight } from "./quota-preflight.ts";
import type { Logger } from "./runner.ts";
import { stepTarget } from "./standalone.ts";
import { pauseActionOf, pauseOf, type PauseAction, type TargetPause } from "./target-pause.ts";
import { deliverPendingWakes } from "./target-wake.ts";
import {
	beginStartAttempt,
	holdsOperationOf,
	clearStartAttempt,
	getTarget,
	getTargetDetail,
	markAttemptLaunched,
	pauseHoldOf,
	recordTargetLog,
	setStartAttemptPhase,
	startAttemptOf,
	targetIdOfPlanner,
	targetsWithStartAttempt,
	TargetStoreError,
	updateTarget,
	type StartAttempt,
	type StartPlan,
	type Target,
	type TargetDetail,
} from "./targets-store.ts";
import {
	engineLaunchInFlight,
	rollBackStartAttempt,
	setAttemptSettledListener,
	setLaunchFollowListener,
	startWorkflow,
} from "./workflow.ts";

// --- Vocabulary ----------------------------------------------------------

/** Why Start does not apply to a Target that is neither achieved nor abandoned. */
export const START_BLOCK_REASONS = [
	"target_archived",
	"no_planner",
	"planner_archived",
	"planner_scheduled",
	"planner_paused",
	"planner_workflow_paused",
	"planner_failed",
	"no_pending_work",
	"nothing_selected",
	"target_paused",
] as const;
export type StartBlockReason = (typeof START_BLOCK_REASONS)[number];

/** The reasons of a Target that is over: the route refuses them with 409, the field is null. */
export type StartRefusal = "target_achieved" | "target_abandoned";

/** `start` of a Target's detail: null when Start does not apply at all. */
export type TargetStart =
	| { state: "ready"; reason: null; message: string; at: null }
	| { state: "blocked"; reason: StartBlockReason; message: string; at: null }
	| { state: "starting"; reason: null; message: string; at: string | null }
	| { state: "failed"; reason: null; message: string; at: string }
	| { state: "unconfirmed"; reason: null; message: string; at: string };

/**
 * A Target's detail as the routes answer it: `start` (what Start would answer), `pause` (the Target pause,
 * target-pause.ts) and `pauseAction` (what the page offers for the pause now: target-pause.ts `pauseActionOf`).
 */
export type TargetDetailWithStart = TargetDetail & {
	start: TargetStart | null;
	pause: TargetPause | null;
	pauseAction: PauseAction | null;
};

export interface StartOutcome {
	target: TargetDetailWithStart;
	/** True only for the request that launched the planner's steps. */
	started: boolean;
	/** True only for the request that made the Target active. */
	activated: boolean;
}

/** Start does not apply, and nothing changed: 409 `target_start_blocked` with this reason. */
export class TargetStartBlocked extends Error {
	readonly reason: StartBlockReason | StartRefusal;

	constructor(reason: StartBlockReason | StartRefusal, message: string) {
		super(message);
		this.name = "TargetStartBlocked";
		this.reason = reason;
	}
}

/** The launch was refused: the broker certainly did not take it. 502 `planner_launch_failed`. The planner is as it was. */
export class PlannerLaunchFailed extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PlannerLaunchFailed";
	}
}

/** The launch may have reached the broker and got no answer. 502 `planner_launch_unconfirmed`. */
export class PlannerLaunchUnconfirmed extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PlannerLaunchUnconfirmed";
	}
}

const BLOCK_MESSAGES: Record<StartBlockReason, string> = {
	target_archived: "This Target is archived. Unarchive it to start it.",
	no_planner: "This Target has no planner. Create the planner with /target, then start the Target.",
	planner_archived: "Its planner workflow is archived. Unarchive the planner to start the Target.",
	planner_scheduled:
		"Its planner is the armed run of a schedule. Cancel the schedule on the planner's page to start the Target.",
	planner_paused: "The planner is paused. Resume the planner first: Start does not lift its pause.",
	planner_workflow_paused: "The planner workflow is paused. Resume it on its page, then start the Target.",
	planner_failed:
		"The planner has a failed step. Open the planner and reopen or restart that step, then start the Target.",
	no_pending_work:
		"The planner has no pending steps to launch. Add the steps of the next milestone on its page, then start the Target.",
	nothing_selected:
		"None of the planner's pending steps is ticked. Tick the steps to run on the planner's page, then start the Target.",
	target_paused: "The Target is paused: nothing new starts until it is resumed.",
};

const REFUSAL_MESSAGES: Record<StartRefusal, string> = {
	target_achieved: "This Target is achieved, so there is nothing to start.",
	target_abandoned: "This Target is abandoned, so there is nothing to start.",
};

const READY_MESSAGE =
	"Start Target launches the planner's ticked steps in its own conversation, then makes the Target active.";
const READY_AT_WORK_MESSAGE = "The planner is already at work. Start Target only makes the Target active.";
const STARTING_MESSAGE = "Starting: the planner's first step is being launched.";

const now = (): string => new Date().toISOString();

// --- The decision ----------------------------------------------------------

/** A launch under way for this Target: its request's claim, until that request answers. */
interface StartClaim {
	at: string;
	/** Settles with the claiming request's launch; a request that waited for it answers from it. */
	done: Promise<LaunchResult> | null;
}

interface LaunchResult {
	started: boolean;
	activated: boolean;
}

const claims = new Map<string, StartClaim>();

/**
 * A planner that is at work: its run is in flight, or it waits for a review or a
 * quota, or it recovers, or a step waits for its retry (or its dispatch is still
 * under way: the retry would dispatch the same step again).
 */
function plannerAtWork(planner: Workflow, steps: readonly Step[]): boolean {
	if (planner.status === "waiting" || planner.status === "recovering" || planner.status === "quota_wait") return true;
	if (planner.status !== "running") return false;
	return steps.some(
		(s) =>
			s.status === "queued" ||
			s.status === "running" ||
			s.status === "waiting" ||
			(s.status === "pending" && (s.retryAt !== null || isDispatchInFlight(s.id))),
	);
}

const blocked = (reason: StartBlockReason): TargetStart => ({
	state: "blocked",
	reason,
	message: BLOCK_MESSAGES[reason],
	at: null,
});

const starting = (at: string | null): TargetStart => ({ state: "starting", reason: null, message: STARTING_MESSAGE, at });

const failedState = (attempt: StartAttempt): TargetStart => ({
	state: "failed",
	reason: null,
	message: `The last launch did not start (${attempt.cause ?? "no reason recorded"}). Start again to launch it.`,
	at: attempt.at,
});

const unconfirmedState = (attempt: StartAttempt): TargetStart => ({
	state: "unconfirmed",
	reason: null,
	message: `The last launch may have reached the broker (${attempt.cause ?? "no reason recorded"}). Start asks the broker to cancel that run, then launches again.`,
	at: attempt.at,
});

/** The blocker that applies to a Target and its planner, before anything about their steps. */
function blockerOf(target: Target, planner: Workflow | null): StartBlockReason | null {
	if (target.archivedAt !== null) return "target_archived";
	if (planner === null) return "no_planner";
	if (planner.archivedAt !== null) return "planner_archived";
	if (planner.scheduleState === "armed") return "planner_scheduled";
	if (target.plannerPaused) return "planner_paused";
	return null;
}

/**
 * The blocker of a planner whose last launch did not go through. It is judged on the
 * planner as it will be once that launch is put back (its failed steps pending again),
 * with the operator's pause and ticks as they are now, so a blocker that appeared since
 * the launch wins over the failure.
 */
function attemptBlockerOf(target: Target, planner: Workflow | null, attempt: StartAttempt): StartBlockReason | null {
	const general = blockerOf(target, planner);
	if (general) return general;
	const workflow = planner as Workflow;
	if (workflow.status === "paused") return "planner_workflow_paused";
	const steps = listSteps(workflow.id);
	// A failed step of its own, other than the one this launch held, is an ordinary planner failure.
	if (steps.some((s) => s.status === "failed" && s.id !== attempt.stepId)) return "planner_failed";
	const launchable = steps.filter((s) => s.kind !== "context" && (s.status === "pending" || s.id === attempt.stepId));
	if (launchable.length === 0) return "no_pending_work";
	if (!launchable.some((s) => s.selected)) return "nothing_selected";
	return null;
}

/**
 * Whether Start applies to `target`, and why not. The first rule that matches
 * wins; `null` means Start does not apply at all (the Target is over, or it is
 * active and its planner already began, or it is active without a planner).
 * A launch that did not go through (`failed`, `unconfirmed`) is shown before the
 * planner's own state, and a blocker that appeared since it still wins.
 */
export function startStateOf(target: Target): TargetStart | null {
	const state = startStateBeforePause(target);
	// A paused Target launches nothing (target-pause.ts): where Start would otherwise be ready, failed or unconfirmed, it is
	// blocked with `target_paused`. A blocker that already applies still says what it is. While the Target resumes, Start goes
	// on as any launch does: a launch the release holds is released in order (P4).
	if (pauseHoldOf(target) === "paused" && state !== null && (state.state === "ready" || state.state === "failed" || state.state === "unconfirmed")) {
		return blocked("target_paused");
	}
	return state;
}

function startStateBeforePause(target: Target): TargetStart | null {
	if (target.status === "achieved" || target.status === "abandoned") return null;
	const claim = claims.get(target.id);
	if (claim) return starting(claim.at);
	const planner = target.plannerWorkflowId ? getWorkflow(target.plannerWorkflowId) : null;
	const launching = planner !== null && engineLaunchInFlight(planner.id) !== null;
	const attempt = startAttemptOf(target.id);
	// An active Target whose planner began its work has no start state while the planner's own next
	// step is dispatched: that launch is the planner's, not a Start Target's (S3). A failed or unconfirmed
	// launch is still shown below.
	const began = target.status === "active" && planner !== null && planner.status !== "draft";
	if (attempt?.phase === "starting" || attempt?.phase === "cancelling") {
		// In flight: starting. With nothing in flight it is a leftover of an interrupted launch,
		// shown as what it resolves to (startTarget settles it before any launch).
		if (launching) return began ? null : starting(attempt.at);
		return attempt.phase === "starting" ? failedState(attempt) : unconfirmedState(attempt);
	}
	if (launching && !began) return starting(null);
	if (attempt?.phase === "failed" || attempt?.phase === "unconfirmed") {
		const blocker = attemptBlockerOf(target, planner, attempt);
		if (blocker) return blocked(blocker);
		return attempt.phase === "failed" ? failedState(attempt) : unconfirmedState(attempt);
	}
	if (target.status === "active" && (planner === null || planner.status !== "draft")) return null;
	const blocker = blockerOf(target, planner);
	if (blocker) return blocked(blocker);
	const steps = listSteps((planner as Workflow).id);
	if (plannerAtWork(planner as Workflow, steps)) return { state: "ready", reason: null, message: READY_AT_WORK_MESSAGE, at: null };
	if (planner?.status === "paused") return blocked("planner_workflow_paused");
	if (planner?.status === "failed") return blocked("planner_failed");
	const pending = steps.filter((s) => s.status === "pending" && s.kind !== "context");
	if (pending.length === 0) return blocked("no_pending_work");
	if (!pending.some((s) => s.selected)) return blocked("nothing_selected");
	return { state: "ready", reason: null, message: READY_MESSAGE, at: null };
}

/** A Target's detail with its `start` field, as `GET /api/targets/:id` answers it. Null when unknown. */
export function targetDetailWithStart(targetId: string): TargetDetailWithStart | null {
	const detail = getTargetDetail(targetId);
	const target = getTarget(targetId);
	if (!detail || !target) return null;
	return { ...detail, start: startStateOf(target), pause: pauseOf(target), pauseAction: pauseActionOf(target) };
}

function detailOf(targetId: string): TargetDetailWithStart {
	const detail = targetDetailWithStart(targetId);
	if (!detail) throw new TargetStoreError("unknown_target");
	return detail;
}

// --- The operation ---------------------------------------------------------

/**
 * Starts a Target: see the file comment. Resolves with the Target's detail and
 * what this request did; rejects with `TargetStartBlocked` (nothing changed),
 * `PlannerLaunchFailed`, `PlannerLaunchUnconfirmed` or `TargetStoreError`.
 */
export async function startTarget(targetId: string, cfg: HubConfig, log: Logger): Promise<StartOutcome> {
	for (;;) {
		const claim = claims.get(targetId);
		if (claim) {
			// Another request is starting this Target: its answer, and nothing started here.
			await claim.done;
			return { target: detailOf(targetId), started: false, activated: false };
		}
		const target = getTarget(targetId);
		if (!target) throw new TargetStoreError("unknown_target");
		const launching = target.plannerWorkflowId ? engineLaunchInFlight(target.plannerWorkflowId) : null;
		if (!launching) {
			settleLeftoverAttempt(targetId);
			return claimStart(target, cfg, log);
		}
		// The planner's own launch (or a wake's) settles first; the decision is taken again then.
		await launching;
	}
}

/**
 * The check and the claim, in one synchronous step: nothing is awaited between
 * reading the Target and setting its claim.
 */
function claimStart(target: Target, cfg: HubConfig, log: Logger): Promise<StartOutcome> {
	if (target.status === "achieved") throw new TargetStartBlocked("target_achieved", REFUSAL_MESSAGES.target_achieved);
	if (target.status === "abandoned") throw new TargetStartBlocked("target_abandoned", REFUSAL_MESSAGES.target_abandoned);
	const state = startStateOf(target);
	if (state === null) return Promise.resolve({ target: detailOf(target.id), started: false, activated: false });
	if (state.state === "blocked") throw new TargetStartBlocked(state.reason, state.message);
	if (state.state === "starting") throw new Error(`Target ${target.id} is starting with nothing in flight`);

	const claim: StartClaim = { at: now(), done: null };
	claims.set(target.id, claim);
	const done = runStart(target.id, cfg, log);
	claim.done = done;
	const release = (): void => {
		if (claims.get(target.id) === claim) claims.delete(target.id);
	};
	done.then(release, release);
	return done.then((launched) => ({ ...launched, target: detailOf(target.id) }));
}

/** A Start attempt no launch is still running for: a refusal, or an unconfirmed launch, as it resolves. */
function settleLeftoverAttempt(targetId: string): void {
	const attempt = startAttemptOf(targetId);
	if (!attempt) return;
	if (attempt.phase === "starting") {
		rollBackStartAttempt(attempt.plannerWorkflowId, attempt.plan, attempt.stepId);
		setStartAttemptPhase(targetId, "failed", { cause: "the launch was interrupted before the broker answered" });
	} else if (attempt.phase === "cancelling") {
		setStartAttemptPhase(targetId, "unconfirmed", { cause: attempt.cause ?? "the cancellation did not finish" });
	}
}

/** Launches what the claim decided on, then activates the Target and delivers its pending wakes. */
async function runStart(targetId: string, cfg: HubConfig, log: Logger): Promise<LaunchResult> {
	try {
		return await launchAndActivate(targetId, cfg, log);
	} catch (err) {
		// Nothing is left in flight by a Start that failed: its attempt is refused, or unconfirmed.
		settleLeftoverAttempt(targetId);
		throw err;
	}
}

const CANCELLED_ANSWERS = new Set(["killed", "cancelled_queued", "not_running"]);

async function launchAndActivate(targetId: string, cfg: HubConfig, log: Logger): Promise<LaunchResult> {
	const target = getTarget(targetId) as Target;
	let planner = getWorkflow(target.plannerWorkflowId as string) as Workflow;
	const previous = startAttemptOf(targetId);
	if (previous?.phase === "unconfirmed" && previous.stepId) {
		// The earlier run may still be on the broker: it is cancelled before anything is launched again.
		// The cancel goes to the hook that run was dispatched to (a standalone step has its own).
		const held = getStep(previous.stepId);
		const hook = held ? stepTarget(held, planner) : planner;
		setStartAttemptPhase(targetId, "cancelling");
		const answer = await abortAwbRun(hook.hookUrl, hook.secret, previous.stepId, log);
		const after = startAttemptOf(targetId);
		if (after?.phase === "cancelling") {
			if (!CANCELLED_ANSWERS.has(answer.result)) {
				setStartAttemptPhase(targetId, "unconfirmed", {
					stepId: previous.stepId,
					cause: `the broker did not confirm that the earlier run was cancelled (${answer.result})`,
				});
				throw new PlannerLaunchUnconfirmed(
					`The broker did not confirm that the earlier run was cancelled (${answer.result}). Nothing was launched.`,
				);
			}
			// Its run is gone: the step it held goes back as it was, and the planner with it.
			rollBackStartAttempt(planner.id, previous.plan, previous.stepId);
		} else if (after?.phase === "failed" || after?.phase === "unconfirmed") {
			// Another launch of this planner was refused or stayed unconfirmed meanwhile: its answer is this one's.
			throw after.phase === "failed"
				? new PlannerLaunchFailed(`The planner's first step did not start (${after.cause ?? "no reason recorded"}). Nothing was launched.`)
				: new PlannerLaunchUnconfirmed(`The planner's first step may have reached the broker (${after.cause ?? "no reason recorded"}). Nothing was launched.`);
		}
		// Otherwise the earlier run reported in while the cancel was asked: it is followed (the Target
		// is active and the planner goes on), and nothing is launched here.
	}
	clearStartAttempt(targetId);
	planner = getWorkflow(planner.id) as Workflow;
	const steps = listSteps(planner.id);
	const launch = !plannerAtWork(planner, steps);
	let launchedStepNo: number | null = null;
	if (launch) {
		const ticked = steps.filter((s) => s.status === "pending" && s.selected).sort((a, b) => a.orderIndex - b.orderIndex);
		if (ticked.length === 0) throw new PlannerLaunchFailed("No pending step is ticked. Nothing was launched.");
		const plan: StartPlan = { stepIds: ticked.map((s) => s.id), preStatus: planner.status };
		beginStartAttempt(targetId, plan, ticked[0].id);
		let failure: string | null = null;
		try {
			// The planner's own Start, with the ticks as they are: its context and the ticked pending steps.
			// The finished steps keep the ticks they have, so the launch changes no tick.
			const kept = steps.filter((s) => s.status !== "pending" && s.selected).map((s) => s.id);
			await startWorkflow(planner.id, cfg, log, [...plan.stepIds, ...kept]);
		} catch (err) {
			failure = err instanceof Error ? err.message : String(err);
		}
		let attempt = startAttemptOf(targetId);
		if (attempt?.phase === "starting") {
			// Nothing reached the broker: the planner goes back, and the launch is refused (the log entry is written by setStartAttemptPhase).
			rollBackStartAttempt(planner.id, plan, ticked[0].id);
			setStartAttemptPhase(targetId, "failed", { cause: failure ?? "the launch was called off" });
			attempt = startAttemptOf(targetId);
		}
		if (attempt?.phase === "failed") {
			throw new PlannerLaunchFailed(
				`The planner's first step did not start (${attempt.cause ?? "no reason recorded"}). Nothing was launched, and the planner is as it was.`,
			);
		}
		if (attempt?.phase === "unconfirmed") {
			throw new PlannerLaunchUnconfirmed(
				`The planner's first step may have reached the broker and gave no answer (${attempt.cause ?? "no reason recorded"}). Start asks the broker to cancel that run before launching again.`,
			);
		}
		launchedStepNo = ticked[0].orderIndex + 1;
	}

	// Accepted: the broker took the launch, or a quota wait holds it, or nothing had to be launched.
	const activated = getTarget(targetId)?.status === "draft";
	if (activated) updateTarget(targetId, { status: "active" });
	// The Target is active now: a restart must not activate it again once the operator has set it back.
	markAttemptLaunched(targetId);
	recordTargetLog(
		targetId,
		null,
		"wake",
		launchedStepNo !== null
			? `Target started → planner (step ${launchedStepNo})`
			: "Target started → planner already at work (no step launched)",
		now(),
	);
	// The wakes that were pending go after the initial work, in order (target-wake.ts).
	await deliverPendingWakes(targetId, { cfg, log }).catch((err: unknown) =>
		log(`target ${targetId}: wake delivery failed: ${String(err)}`, "warning"),
	);
	return { started: launch, activated };
}

// --- Follow and restart ----------------------------------------------------

let startRuntime: { cfg: HubConfig; log: Logger } | null = null;

/**
 * Turns the Start attempts on: the runtime for the wakes a followed launch
 * delivers, and the listener for late callbacks of unconfirmed launches. The
 * daemon calls it at boot, before the restart checks.
 */
export function installTargetStart(cfg: HubConfig, log: Logger): void {
	startRuntime = { cfg, log };
}

// A late callback of an unconfirmed launch (workflow.ts `followUnconfirmedLaunch`)
// has reopened the run: the Target goes active, as a Start that succeeded would make it.
setLaunchFollowListener((targetId) => {
	const target = getTarget(targetId);
	// An archived Target is not activated by a late callback; its attempt is closed all the same.
	if (!target || target.archivedAt !== null) return;
	const activated = target.status === "draft";
	if (activated) updateTarget(targetId, { status: "active" });
	recordTargetLog(targetId, null, "wake", "Target started → planner (the earlier launch reported in)", now());
	if (startRuntime) {
		void deliverPendingWakes(targetId, startRuntime).catch((err: unknown) =>
			startRuntime?.log(`target ${targetId}: wake delivery failed: ${String(err)}`, "warning"),
		);
	}
});

// A planner's Start attempt stopped holding its Target's wakes (the launch it made was taken, or a
// failed or unconfirmed attempt was superseded by the planner's own work): the wakes that waited go on.
// A launch of Start Target itself delivers them when it ends (launchAndActivate), so it is skipped here.
setAttemptSettledListener((workflowId) => {
	const targetId = targetIdOfPlanner(workflowId);
	if (!targetId || claims.has(targetId) || !startRuntime) return;
	void deliverPendingWakes(targetId, startRuntime).catch((err: unknown) =>
		startRuntime?.log(`target ${targetId}: wake delivery failed: ${String(err)}`, "warning"),
	);
});

/**
 * At boot, before anything can launch: a Start attempt the previous process left
 * in flight is resolved from what was stored. A launch whose run record says the
 * dispatch was sent may be on the broker, so it is unconfirmed (its step fails, so
 * no sweep re-dispatches it, and a late callback can still follow it). Otherwise the
 * launch never reached the broker: the planner goes back and the attempt is refused.
 * Nothing is dispatched here. Returns how many attempts were resolved.
 */
export function resolveStartAttemptsAtBoot(log: Logger): number {
	let resolved = 0;
	for (const targetId of targetsWithStartAttempt()) {
		let attempt = startAttemptOf(targetId);
		if (!attempt) continue;
		// A launch the pause held counts as launched, like a quota wait (P5): its hold is stored, so the attempt
		// is accepted here, not rolled back as if nothing had been sent.
		const sentBeforeStop = attempt.stepId !== null && Boolean(getStepRunRecord(attempt.stepId)?.dispatchedAt);
		if (attempt.phase === "starting" && !sentBeforeStop && holdsOperationOf(attempt.plannerWorkflowId)) {
			setStartAttemptPhase(targetId, "accepted", { stepId: attempt.stepId });
			attempt = startAttemptOf(targetId) ?? attempt;
		}
		if (attempt.phase === "accepted") {
			// The broker took the planner's context before the restart, and the Target was not
			// made active yet: it is, as the launch that was accepted would make it.
			if (getTarget(targetId)?.status === "draft") {
				updateTarget(targetId, { status: "active" });
				recordTargetLog(targetId, null, "wake", "Target started → planner (the launch was accepted before the restart)", now());
				log(`target ${targetId}: activated after a restart (its launch was accepted)`, "warning");
				resolved++;
			}
			markAttemptLaunched(targetId);
			continue;
		}
		if (attempt.phase !== "starting" && attempt.phase !== "cancelling") continue;
		const planner = getWorkflow(attempt.plannerWorkflowId);
		const sent = attempt.phase === "cancelling" || (attempt.stepId !== null && Boolean(getStepRunRecord(attempt.stepId)?.dispatchedAt));
		if (sent) {
			const cause = "the hub restarted while the launch was in flight";
			if (attempt.stepId) completeStep(attempt.stepId, { ok: false, error: cause });
			setStartAttemptPhase(targetId, "unconfirmed", { cause });
			log(`target ${targetId}: start attempt unconfirmed after a restart`, "warning");
		} else {
			const cause = "the hub restarted before the launch was sent";
			if (planner) rollBackStartAttempt(attempt.plannerWorkflowId, attempt.plan, attempt.stepId);
			setStartAttemptPhase(targetId, "failed", { cause });
			log(`target ${targetId}: start attempt refused after a restart`, "warning");
		}
		resolved++;
	}
	return resolved;
}

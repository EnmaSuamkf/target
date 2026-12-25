/**
 * The launch guard of a paused Target (docs/targets.md, "Pausing a Target").
 *
 * Work starts in three places: dispatchStep (runner.ts, every agent launch), the
 * start of a command step's pipeline (workflow.ts startCommandStep) and the start of
 * a Failure recovery (workflow.ts beginRecovery). Each of them asks `holdLaunchIfPaused`
 * before the quota is read, again after every await that precedes its first side
 * effect, and before that side effect. When the workflow belongs to a paused Target
 * the launch is held: its operation, its step and its replay data are stored once
 * per workflow and step, and the caller returns having done nothing else. A launch
 * that passed the guard is in flight and finishes.
 *
 * The guard only reads and stores. It adds no await, so a workflow whose Target is
 * not paused goes through its calls in the same order and at the same time as before.
 *
 * This module imports only the Targets store, so the engine modules can use it
 * without an import cycle.
 */

import { atomically, holdStepForQuotaWait } from "./db.ts";
import {
	heldOperationExists,
	heldOperationsOfStep,
	holdOperation,
	holdsOperationOf,
	pauseHoldOf,
	pausedTargetOfWorkflow,
	type HoldOperationInput,
	type HeldOperationKind,
} from "./targets-store.ts";

/** Logs a line for the hub's log (runner.ts Logger, typed here without importing it). */
type GuardLogger = (message: string, type?: "info" | "warning" | "error") => void;

/** A launch the guard holds: what it is, and what launching it again needs. */
export interface HeldLaunch {
	/** The step the launch is about; null for the engine's turn (the next step is chosen again when the turn is taken). */
	stepId: string | null;
	kind: HeldOperationKind;
	/** The replay data the quota wait stores for the same operation (dispatch options, recovery replay, ...). */
	replay: unknown;
}

/** The retry operations: a retry is consumed when it launches, so a held one gives its count back (as a quota wait does). */
export function isRetryHold(kind: HeldOperationKind, replay: unknown): boolean {
	if (kind === "retry" || kind === "timeout_retry") return true;
	return kind === "pipeline" && (replay as { retry?: boolean } | null)?.retry === true;
}

/**
 * Asks whether a launch of `workflowId` may go on. True when the workflow belongs
 * to a paused Target: the launch is held (stored once per workflow and step) and the
 * caller must return without any side effect. False: nothing is stored and the
 * launch goes on as before.
 *
 * A newly held operation takes its step out of flight (a judge, branch agent or
 * pipeline retry was `running`: it goes back to `pending` in its phase, its clocks
 * cleared, so the timeout sweep does not read it), and a held retry gives its count
 * back. A repeated ask changes nothing: the first hold stands.
 */
export function holdLaunchIfPaused(workflowId: string, launch: HeldLaunch, log: GuardLogger): boolean {
	// The release's own launch (workflow.ts, the release of a resumed Target): while its row is still held it goes
	// on, and a row another path took meanwhile means nothing launches. This is read before the Target's pause: the
	// row's removal can settle the Target (no held work left), and the launch must still see that it was taken.
	const release = releases.get(workflowId);
	const own = release !== undefined && releaseMatches(release, launch);
	if (own && release && !heldOperationExists(release.rowId)) {
		release.taken = true;
		log(`${launch.kind} of workflow ${workflowId} was taken by another path while the release waited: not launched`, "info");
		return true;
	}
	const target = pausedTargetOfWorkflow(workflowId);
	if (!target) return false;
	if (own && release) {
		// Still held and the Target still resuming: the release's launch goes on. Paused again: it is held again, its row staying.
		if (pauseHoldOf(target) === "resuming") return false;
		release.heldAgain = true;
	}
	const releaseRetry = isRetryHold(launch.kind, launch.replay);
	const replay = releaseRetry ? { ...(launch.replay as object), retryReleased: true } : launch.replay;
	const hold: HoldOperationInput = { targetId: target.id, workflowId, stepId: launch.stepId, kind: launch.kind, replay };
	// The release's row for this step is still held (its launch is under way, and a result or another operation for the
	// step came before that launch returned): the step's key is the row's, so this operation waits for the row to go, and
	// the release holds it in the row's place (releaseHeldOperation). The first one that waits stands.
	const waitsForRelease = !own && release !== undefined && release.stepId === launch.stepId && heldOperationExists(release.rowId);
	// One transaction: the held operation and the step's move out of flight are stored together, or neither
	// (a stop between the two would leave a step in flight with nothing held for it).
	const stored = atomically(() => {
		if (waitsForRelease && release) {
			if (release.deferred === null) release.deferred = hold;
			if (launch.stepId !== null) holdStepForQuotaWait(launch.stepId, { releaseRetry });
			return true;
		}
		const inserted = holdOperation(hold) !== null;
		if (inserted && launch.stepId !== null) holdStepForQuotaWait(launch.stepId, { releaseRetry });
		return inserted;
	});
	const what = launch.stepId === null ? "the engine's next step" : `step ${launch.stepId}`;
	const note = waitsForRelease ? ", waits for the release of its step" : stored ? "" : ", already held";
	log(`${what} of workflow ${workflowId} held: its Target ${target.id} is paused (${launch.kind}${note})`, "info");
	// A hold taken while the Target resumes is for the release to take in order: it is started (or kept going) here.
	if (!own && pauseHoldOf(target) === "resuming") heldWhileResuming?.(target.id);
	return true;
}

/** The release's listener for a hold taken while its Target resumes (set by workflow.ts). */
let heldWhileResuming: ((targetId: string) => void) | null = null;

export function setHeldWhileResumingListener(listener: ((targetId: string) => void) | null): void {
	heldWhileResuming = listener;
}

/** One held operation the release is launching now, for the workflow it belongs to (at most one per workflow). */
export interface ReleaseClaim {
	rowId: string;
	workflowId: string;
	stepId: string | null;
	kind: HeldOperationKind;
	/** A pause came while the launch was under way: the operation is held again and its row stays. */
	heldAgain: boolean;
	/** The row was taken by another path (an abort, a reset, a deletion) while the launch was under way. */
	taken: boolean;
	/**
	 * The step a pre-start check held the launch of, when that launch was in flight (a run the broker has): the release
	 * puts it back to pending once its launch returns. Null for a launch that was not in flight.
	 */
	heldStepId: string | null;
	/**
	 * A launch of the same step that came while this operation's row was still held (see holdLaunchIfPaused): it takes
	 * the row's place once the row goes (replaceHeldOperation). Null when none came.
	 */
	deferred: HoldOperationInput | null;
}

const releases = new Map<string, ReleaseClaim>();

/** Registers the launch the release is making for its workflow (see `holdLaunchIfPaused`). */
export function beginRelease(claim: ReleaseClaim): void {
	releases.set(claim.workflowId, claim);
}

/** Ends the release's registration for its workflow. */
export function endRelease(workflowId: string): void {
	releases.delete(workflowId);
}

/**
 * Whether a launch is the operation a release claim is making. The engine's turn (no step) is the
 * same launch whichever step its pick chooses, and a queued engine step is launched through it too.
 */
function releaseMatches(claim: ReleaseClaim, launch: HeldLaunch): boolean {
	if (claim.kind !== launch.kind) return false;
	if (claim.kind === "exec" && launch.stepId === null) return true;
	return claim.stepId === launch.stepId;
}

/** The release's claim for the launch given, if the release is making that one (for the workflow's own held row). */
export function ownReleaseOf(workflowId: string, launch: { kind: HeldLaunch["kind"]; stepId: string | null }): ReleaseClaim | null {
	const release = releases.get(workflowId);
	return release !== undefined && releaseMatches(release, { ...launch, replay: null }) ? release : null;
}

/**
 * The launches that passed the guard and have not returned yet, by step. A launch counts from the
 * guard on until its dispatch returns, so the pause detail lists it while it prepares (its image
 * build, its capability check) and before its request is recorded. Returns the end of that launch.
 */
const launchesPastGuard = new Map<string, number>();

export function beginLaunchPastGuard(stepId: string): () => void {
	launchesPastGuard.set(stepId, (launchesPastGuard.get(stepId) ?? 0) + 1);
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		const left = (launchesPastGuard.get(stepId) ?? 0) - 1;
		if (left > 0) launchesPastGuard.set(stepId, left);
		else launchesPastGuard.delete(stepId);
	};
}

/** Whether a launch of this step has passed the guard and has not returned yet. */
export function launchPastGuard(stepId: string): boolean {
	return launchesPastGuard.has(stepId);
}

/** Whether a workflow holds an operation of a paused Target: its status is owned by that hold (see `reconcileStatus`). */
export function holdsOperation(workflowId: string): boolean {
	return holdsOperationOf(workflowId);
}

/** The pre-start check's answer for a run a paused Target holds: the broker does not start it (B1). */
export const TARGET_PAUSED_ANSWER = Object.freeze({ proceed: false as const, reason: "target_paused" });

/** A ▶ run refused because the workflow's Target is paused: 409 `target_paused`. */
export class TargetPausedError extends Error {
	readonly targetId: string;

	constructor(targetId: string, message = "The Target of this workflow is paused: nothing new starts until it is resumed. Nothing was run.") {
		super(message);
		this.name = "TargetPausedError";
		this.targetId = targetId;
	}
}

/**
 * Refuses a ▶ run of a workflow whose Target is paused. Changes nothing. While the Target resumes a ▶ goes on: its launch
 * is held and the release launches it in order (P3). A step that already holds work of the Target is refused as well:
 * its held run goes first, so a second run of it would be the same run twice.
 */
export function refuseIfTargetPaused(workflowId: string, stepId?: string): void {
	const target = pausedTargetOfWorkflow(workflowId);
	if (!target) return;
	if (pauseHoldOf(target) === "paused") throw new TargetPausedError(target.id);
	if (stepId !== undefined && heldOperationsOfStep(stepId).length > 0) {
		throw new TargetPausedError(target.id, "This step has held work of its Target, which the release runs first. Nothing was run.");
	}
}

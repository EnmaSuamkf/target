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
	holdOperation,
	holdsOperationOf,
	pausedTargetOfWorkflow,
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
	const target = pausedTargetOfWorkflow(workflowId);
	if (!target) return false;
	const releaseRetry = isRetryHold(launch.kind, launch.replay);
	const replay = releaseRetry ? { ...(launch.replay as object), retryReleased: true } : launch.replay;
	// One transaction: the held operation and the step's move out of flight are stored together, or neither
	// (a stop between the two would leave a step in flight with nothing held for it).
	const stored = atomically(() => {
		const inserted =
			holdOperation({
				targetId: target.id,
				workflowId,
				stepId: launch.stepId,
				kind: launch.kind,
				replay,
			}) !== null;
		if (inserted && launch.stepId !== null) holdStepForQuotaWait(launch.stepId, { releaseRetry });
		return inserted;
	});
	const what = launch.stepId === null ? "the engine's next step" : `step ${launch.stepId}`;
	log(
		`${what} of workflow ${workflowId} held: its Target ${target.id} is paused (${launch.kind}${stored ? "" : ", already held"})`,
		"info",
	);
	return true;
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

	constructor(targetId: string) {
		super("The Target of this workflow is paused: nothing new starts until it is resumed. Nothing was run.");
		this.name = "TargetPausedError";
		this.targetId = targetId;
	}
}

/** Refuses a ▶ run of a workflow whose Target is paused. Changes nothing. */
export function refuseIfTargetPaused(workflowId: string): void {
	const target = pausedTargetOfWorkflow(workflowId);
	if (target) throw new TargetPausedError(target.id);
}

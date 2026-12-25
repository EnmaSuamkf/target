/**
 * The pause of a whole Target (docs/targets.md, "Pausing a Target").
 *
 * `POST /api/targets/:id/pause` stores the time the operator paused the Target
 * (targets-store.ts `pauseTargetRow`). From then on nothing new is meant to start
 * in its planner or its linked workflows: the launches that would start work are
 * to be held by a guard that asks `pausedTargetOfWorkflow` (targets-store.ts)
 * before any side effect. What was already running finishes and keeps its result.
 * The wakes of the Target are held already (target-wake.ts).
 *
 * This module answers the pause's two questions: what the detail shows (`pauseOf`:
 * the state, what is still in flight, and what the pause holds) and what the
 * operation does (`pauseTarget`). The state is worked out when it is read, never
 * stored: `pausing` while something launched before the pause is still in flight,
 * `paused` when nothing is. A resumed Target whose held work is still to be released
 * reads `resuming` (target-resume.ts); its stored columns are in targets-store.ts.
 */

import { atomically, getStep, getWorkflow, listRunningRecoveries, listSteps, type Step } from "./db.ts";
import { getStepRunRecord, isDispatchInFlight } from "./quota-preflight.ts";
import {
	listHeldOperations,
	pauseHoldOf,
	pauseTargetRow,
	targetWorkflowIds,
	type HeldOperationKind,
	type Target,
	type TargetPauseOutcome,
} from "./targets-store.ts";
import { noteHeldWakes } from "./target-wake.ts";
import {
	cancelBrokerWait,
	engineLaunchInFlight,
	holdRetryWaitsOf,
	recoveryHeldByPause,
	releaseRetryWaits,
	releaseWaitMessage,
	waitHoldingRecovery,
} from "./workflow.ts";
import { launchPastGuard } from "./target-guard.ts";
import { seriesMembersOf } from "./targets-store.ts";

/** What a run in flight is: a step's own work, its judge, a command step's pipeline, its branch agent, or a Failure recovery. */
export type RunningKind = "step" | "judge" | "pipeline" | "branch" | "recovery";

/** One piece of work launched before the pause that has not finished. */
export interface RunningOperation {
	workflowId: string;
	workflowName: string;
	/** The step it belongs to; null for a launch of the engine's turn that has no step yet. */
	stepId: string | null;
	/** The step's place in its workflow, counted from 1 as the pages count it; null for the engine's turn. */
	stepNumber: number | null;
	kind: RunningKind;
}

/** One operation the pause holds, in the order it was held. */
export interface HeldOperationView {
	workflowId: string;
	workflowName: string;
	stepId: string | null;
	/** The step's place in its workflow, counted from 1 as the pages count it; null for the engine's turn. */
	stepNumber: number | null;
	kind: HeldOperationKind;
	at: string;
}

/**
 * `pause` of a Target's detail: null when the Target is not paused by this operation.
 * `resuming` once Resume ended the pause and what it held is still to be released: then
 * `at` is the time of the resume, nothing is running for it, and `message` says why it
 * waits (null here; the release tells it, target-resume.ts).
 */
export interface TargetPause {
	state: "pausing" | "paused" | "resuming";
	/** When the operator paused the Target (the time of the resume while resuming). */
	at: string;
	running: RunningOperation[];
	held: HeldOperationView[];
	message: string | null;
}

/** What the page offers for the Target's pause now: Pause Target, Resume Target, or nothing. */
export type PauseAction = "pause" | "resume";

/**
 * Pauses the Target and, when it was not paused yet, logs the wakes the pause
 * holds (target-wake.ts). Synchronous: once it answers, no launch of the Target
 * can pass the guard.
 */
export function pauseTarget(targetId: string, log: (message: string, type?: "info" | "warning" | "error") => void = () => {}): TargetPauseOutcome {
	// A pause ends the release's wait for the broker: its timer goes with it (the release, if any, ends when it sees the pause).
	cancelBrokerWait(targetId);
	// One transaction: the pause, the held wakes and the retries already waiting are stored together, so a stop
	// leaves either no pause or all of it. The timers of the retries taken are released once the pause is stored.
	const taken: string[] = [];
	const outcome = atomically(() => {
		const result = pauseTargetRow(targetId);
		if (result.paused) {
			noteHeldWakes(targetId);
			taken.push(...holdRetryWaitsOf(targetId, log));
		}
		return result;
	});
	if (outcome.paused) releaseRetryWaits(taken);
	return outcome;
}

/**
 * The kind of a step's launch or run that is in flight, or null when it is not in
 * flight. A launch the broker has not answered yet is read from the run record its
 * dispatch wrote before it sent the request; a run that is going is read from the
 * step's phase (its judge, its branch agent) and kind (a command step runs a pipeline).
 */
function inFlightKindOf(step: Step): RunningKind | null {
	if (isDispatchInFlight(step.id)) {
		const operation = getStepRunRecord(step.id)?.operation.kind;
		if (operation === "judge") return "judge";
		if (operation === "branch") return "branch";
		return "step";
	}
	// A launch that passed the guard and is still preparing (its image build, its capability check) is under way.
	if (launchPastGuard(step.id)) {
		if (step.phase === "judge") return "judge";
		if (step.phase === "on_success" || step.phase === "on_failure") return "branch";
		return "step";
	}
	if (step.status !== "running" && step.status !== "queued") return null;
	if (step.phase === "judge") return "judge";
	if (step.phase === "on_success" || step.phase === "on_failure") return "branch";
	return step.kind === "command" ? "pipeline" : "step";
}

/**
 * Everything launched before the pause that has not finished, over the Target's
 * planner and its linked workflows: steps, judges, pipelines, branch agents, the
 * engine's launch that the broker has not answered, and the recoveries running.
 */
export function runningOperationsOf(targetId: string): RunningOperation[] {
	const running: RunningOperation[] = [];
	// A recovery a pause holds, or a quota wait holds, keeps its running row but no run is going: it is not in flight.
	const recoveries = listRunningRecoveries().filter((r) => !recoveryHeldByPause(r) && waitHoldingRecovery(r) === null);
	// A scheduled run of a linked workflow is a clone in no milestone: the guard covers it through its series, so its detail does too.
	const workflowIds = [...new Set(targetWorkflowIds(targetId).flatMap((id) => [id, ...seriesMembersOf(id)]))];
	for (const workflowId of workflowIds) {
		const workflow = getWorkflow(workflowId);
		if (!workflow) continue;
		const steps = listSteps(workflowId);
		const inFlight = new Set<string>();
		for (const step of steps) {
			const kind = inFlightKindOf(step);
			if (kind === null) continue;
			inFlight.add(step.id);
			running.push({ workflowId, workflowName: workflow.name, stepId: step.id, stepNumber: step.orderIndex + 1, kind });
		}
		// The engine's next step, between its turn and its dispatch (a quota reading, the pre-start
		// check): the first selected pending step is the one that launch sends.
		if (engineLaunchInFlight(workflowId) !== null) {
			const next = steps.find((s) => s.status === "pending" && s.selected && s.kind !== "context") ?? null;
			if (next === null || !inFlight.has(next.id)) {
				running.push({
					workflowId,
					workflowName: workflow.name,
					stepId: next?.id ?? null,
					stepNumber: next ? next.orderIndex + 1 : null,
					kind: "step",
				});
			}
		}
		for (const recovery of recoveries) {
			if (recovery.workflowId === workflowId) {
				running.push({
					workflowId,
					workflowName: workflow.name,
					stepId: recovery.stepId,
					stepNumber: stepNumberOf(recovery.stepId),
					kind: "recovery",
				});
			}
		}
	}
	return running;
}

/** The step's place in its workflow, counted from 1 as the pages count it; null for the engine's turn or a step that is gone. */
function stepNumberOf(stepId: string | null): number | null {
	if (stepId === null) return null;
	const step = getStep(stepId);
	return step ? step.orderIndex + 1 : null;
}

/** The operations the pause holds, with their workflows' names, in the order they were held. */
function heldViewsOf(targetId: string): HeldOperationView[] {
	return listHeldOperations(targetId).map((held) => ({
		workflowId: held.workflowId,
		workflowName: getWorkflow(held.workflowId)?.name ?? "",
		stepId: held.stepId,
		stepNumber: stepNumberOf(held.stepId),
		kind: held.kind,
		at: held.heldAt,
	}));
}

/**
 * `pause` of a Target's detail: null unless the Target is paused or resuming. Paused and
 * pausing come from the operator's pause; resuming (target-resume.ts) is a resumed Target
 * whose held work is still to be released, and it runs nothing of its own.
 */
export function pauseOf(target: Target): TargetPause | null {
	const hold = pauseHoldOf(target);
	if (hold === null) return null;
	if (hold === "resuming") {
		const held = heldViewsOf(target.id);
		// Settled when nothing is held (targets-store.ts settleResumedTargets), so this is only a guard.
		if (held.length === 0) return null;
		return { state: "resuming", at: target.resumedAt as string, running: [], held, message: releaseWaitMessage(target.id) };
	}
	const running = runningOperationsOf(target.id);
	return {
		state: running.length > 0 ? "pausing" : "paused",
		at: target.pausedAt as string,
		running,
		held: heldViewsOf(target.id),
		message: null,
	};
}

/**
 * `pauseAction` of a Target's detail: `resume` while the operator's pause holds (pausing or
 * paused), `pause` when Pause Target applies now (active and not archived, also while
 * resuming), else null. The page shows its buttons from this field alone.
 */
export function pauseActionOf(target: Target): PauseAction | null {
	if (pauseHoldOf(target) === "paused") return "resume";
	return target.status === "active" && target.archivedAt === null ? "pause" : null;
}

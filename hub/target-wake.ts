/**
 * The hub wakes a Target's planner (docs/targets.md, "Planner").
 *
 * A planner is a normal workflow that plans one Target. Between its steps it
 * sits `completed`, with no process alive. When something the plan depends on
 * happens, the hub appends a step to it and runs it again in the same session
 * (workflow.ts `appendAndRun`) — that is a "wake". Three things wake it:
 *
 *  - a milestone whose derived status changes INTO `done`;
 *  - a milestone whose derived status changes INTO `failed` (which also writes
 *    a `fail` log entry naming the failed workflows);
 *  - an operator note (`POST /api/targets/:id/log` with kind `operator`).
 *
 * Only an `active` Target that has a planner and is not archived wakes it;
 * draft, achieved and abandoned Targets never do, and a Target without a
 * planner has nobody to wake.
 *
 * The milestone trigger is the engine's one status choke point: workflow.ts
 * tells `setWorkflowStatusListener`'s listener about every real transition (the
 * engine's, the run controls', the operator's override), and this module
 * recomputes the milestone of the workflow that moved, before and after. Each
 * transition is seen exactly once, so one transition queues one wake; a
 * milestone that goes done → running → done again wakes twice.
 *
 * Link and skip changes move a milestone's derived status too (a running
 * workflow unlinked or deleted, the skip flag cleared): targets-store.ts tells
 * `setMilestoneStatusListener`'s listener, and the same rule applies.
 *
 * Wakes are durable: each is a `target_wakes` row, `pending` until a planner
 * step carries it. The row is written synchronously with the transition (inside
 * whatever transaction the engine is in); delivery happens afterwards, one
 * Target at a time and in queue order. While the planner is paused
 * (`planner_paused`), wakes stay pending and the log says so; resuming delivers
 * them in order. While the whole Target is paused (target-pause.ts), no wake is
 * delivered by any path: each stays pending, in order, and the log says once that
 * it is held. At boot, the hub delivers whatever was left pending.
 */

import type { HubConfig } from "./config.ts";
import { atomically, getWorkflow, listSteps, stepProgress, type WorkflowStatus } from "./db.ts";
import type { Logger } from "./runner.ts";
import {
	deriveMilestoneStatus,
	getMilestone,
	getTarget,
	getTargetWake,
	insertTargetWake,
	latestMilestoneRelease,
	listTargetLog,
	listTargetWakes,
	markTargetWakeDelivered,
	markWakeHeldLogged,
	milestoneWorkflowStatuses,
	operatorNotesSince,
	recordTargetLog,
	setMilestoneStatusListener,
	startAttemptOf,
	targetsWithPendingWakes,
	type Milestone,
	type MilestoneStatus,
	type MilestoneStatusChange,
	type Target,
	type TargetLogEntry,
	type TargetWake,
} from "./targets-store.ts";
import { appendAndRun, setHeldWorkReleasedListener, setWorkflowStatusListener, type WorkflowStatusChange } from "./workflow.ts";

/** The acceptance criteria of every wake step (the judge checks the planner acted on it). */
export const WAKE_ACCEPTANCE_CRITERIA =
	"The Target changed accordingly: the next milestone has linked, started workflows, or a failed milestone has a recovery plan running, or the Target is achieved; and a decision note was added to the Target (add_target_note).";

/** The last line of every wake step. */
export const WAKE_CLOSING_LINE = "Decide the next move (planner context, point 3) and act on it.";

/** The log entry's prefix while the planner is paused (the planner-only pause). */
export const WAKE_QUEUED_PREFIX = "wake queued (planner paused): ";

/** The log entry's prefix while the whole Target is paused (target-pause.ts): each held wake gets one. */
export const WAKE_HELD_BY_TARGET_PAUSE_PREFIX = "wake queued (Target paused): ";

/** Cap on the operator-notes line of a milestone wake, so a chatty Target can't bloat the step. */
const MAX_NOTES_LINE = 2_000;

export interface WakeRuntime {
	cfg: HubConfig;
	log: Logger;
}

let runtime: WakeRuntime | null = null;

/**
 * Turns wakes on: registers the status listener and keeps the hub's config and
 * logger for the deliveries it starts. The daemon calls it once at boot, before
 * anything can change a status.
 */
export function installTargetWakes(cfg: HubConfig, log: Logger): void {
	runtime = { cfg, log };
	setWorkflowStatusListener(onWorkflowStatusChange);
	setMilestoneStatusListener(onMilestoneStatusChange);
	// The held work of a resumed Target is launched first; the wakes queued meanwhile go on once it is released (P4).
	setHeldWorkReleasedListener((targetId) => scheduleDelivery(targetId));
}

/** Turns wakes off again (tests). Pending rows stay pending. */
export function uninstallTargetWakes(): void {
	runtime = null;
	setWorkflowStatusListener(null);
	setMilestoneStatusListener(null);
	setHeldWorkReleasedListener(null);
}

/** Whether this Target wakes its planner at all: active, not archived, with a planner. */
export function wakesPlanner(target: Target): boolean {
	return target.status === "active" && target.plannerWorkflowId !== null && target.archivedAt === null;
}

// --- Trigger ---------------------------------------------------------------

/**
 * The status listener. Never throws into the engine: a failure here is logged
 * and the status change stands.
 */
export function onWorkflowStatusChange(change: WorkflowStatusChange): void {
	if (change.from === null || change.from === change.to) return;
	try {
		milestoneTransition(change.workflowId, change.from);
	} catch (err) {
		runtime?.log(`target wake check for workflow ${change.workflowId} failed: ${String(err)}`, "warning");
	}
}

function milestoneTransition(workflowId: string, from: WorkflowStatus): void {
	const workflow = getWorkflow(workflowId);
	if (!workflow?.milestoneId) return;
	const milestone = getMilestone(workflow.milestoneId);
	if (!milestone) return;
	const workflows = milestoneWorkflowStatuses(milestone.id);
	const after = deriveMilestoneStatus(
		milestone.skipped,
		workflows.map((w) => w.status),
	);
	const before = deriveMilestoneStatus(
		milestone.skipped,
		workflows.map((w) => (w.id === workflowId ? from : w.status)),
	);
	milestoneChanged(milestone, before, after, workflows);
}

/**
 * The milestone listener (targets-store.ts `watchMilestones`): a link or skip
 * change moved a milestone's derived status. Never throws into the store.
 */
export function onMilestoneStatusChange(change: MilestoneStatusChange): void {
	try {
		const milestone = getMilestone(change.milestoneId);
		if (!milestone) return;
		milestoneChanged(milestone, change.from, change.to, milestoneWorkflowStatuses(milestone.id));
	} catch (err) {
		runtime?.log(`target wake check for milestone ${change.milestoneId} failed: ${String(err)}`, "warning");
	}
}

/**
 * A milestone's derived status went from `before` to `after`: one that
 * becomes done or failed writes its `fail` entry (when failed) and wakes the
 * planner of an active Target, whatever moved it.
 */
function milestoneChanged(
	milestone: Milestone,
	before: MilestoneStatus,
	after: MilestoneStatus,
	workflows: readonly { id: string; name: string; status: WorkflowStatus }[],
): void {
	if (before === after || (after !== "done" && after !== "failed")) return;
	const target = getTarget(milestone.targetId);
	if (!target) return;
	const at = new Date().toISOString();
	const queued = atomically((): TargetWake | null => {
		if (after === "failed") {
			const failed = workflows.filter((w) => w.status === "failed").map((w) => w.name);
			recordTargetLog(
				target.id,
				milestone.id,
				"fail",
				`M${milestone.position} "${milestone.title}" failed: ${failed.length === 1 ? "workflow" : "workflows"} ${failed.join(", ")} failed.`,
				at,
			);
		}
		if (!wakesPlanner(target)) return null;
		const wake = insertTargetWake({
			targetId: target.id,
			milestoneId: milestone.id,
			reason: after === "done" ? "milestone_done" : "milestone_failed",
			message: milestoneEvent(milestone, after, workflows),
			at,
		});
		if (holdingPause(target) === "planner") recordTargetLog(target.id, milestone.id, "wake", queuedMessage(wake, milestone), at);
		return wake;
	});
	runtime?.log(`target ${target.id}: M${milestone.position} ${after}${queued ? queuedLine(target) : ""}`);
	// A wake a Target pause holds is logged by the delivery that finds it held (noteHeldWakes).
	if (queued && holdingPause(target) !== "planner") scheduleDelivery(target.id);
}

/** Which pause holds this Target's wakes: the Target pause, or the planner-only one; null when neither. */
function holdingPause(target: Target): "target" | "planner" | null {
	if (target.pausedAt !== null) return "target";
	return target.plannerPaused ? "planner" : null;
}

/** What a wake that was just queued waits for, for the runtime log. */
function queuedLine(target: Target): string {
	const holding = holdingPause(target);
	if (holding === "target") return " — wake queued (Target paused)";
	return holding === "planner" ? " — wake queued (planner paused)" : " — waking the planner";
}

/**
 * Queues the wake an operator note asks for. Null when the entry is not an
 * operator note, or its Target does not wake its planner. The wake carries the
 * entry's own time, so the note and its wake can be told apart from notes that
 * never woke anybody (see `operatorNotesLine`).
 *
 * `viaMcp`: the note came through the Target MCP, so an agent sent it: the
 * operator's own (`/target note`), or the planner itself. One sent while the
 * planner is answering an operator note may be the planner's, and waking it
 * again could go on forever, so it wakes nobody: it stays in the log, followed
 * by an entry that says so. A note from the UI or the API is always the
 * operator's and always wakes.
 */
export function queueOperatorNoteWake(
	targetId: string,
	entry: TargetLogEntry,
	{ viaMcp = false }: { viaMcp?: boolean } = {},
): TargetWake | null {
	if (entry.kind !== "operator") return null;
	const target = getTarget(targetId);
	if (!target || !wakesPlanner(target)) return null;
	if (viaMcp && answeringOperatorNote(target)) {
		recordTargetLog(targetId, entry.milestoneId, "wake", OPERATOR_NOTE_LOOP_GUARD_MESSAGE);
		return null;
	}
	return atomically(() => {
		const wake = insertTargetWake({
			targetId,
			milestoneId: entry.milestoneId,
			reason: "operator_note",
			message: entry.message,
			at: entry.createdAt,
		});
		if (holdingPause(target) === "planner") recordTargetLog(targetId, entry.milestoneId, "wake", queuedMessage(wake, null));
		return wake;
	});
}

/** The log entry of an operator note that did not wake the planner (see `answeringOperatorNote`). */
export const OPERATOR_NOTE_LOOP_GUARD_MESSAGE =
	"operator note did not wake the planner: it came through the MCP while the planner was answering an operator note (loop guard); send it again once that step ends, or from the Targets tab";

/** Whether the planner is running (or about to run) the step an operator note woke it for. */
function answeringOperatorNote(target: Target): boolean {
	if (!target.plannerWorkflowId) return false;
	const current = listSteps(target.plannerWorkflowId).find((s) => s.status === "running" || s.status === "queued");
	if (!current) return false;
	return listTargetWakes(target.id).some((w) => w.reason === "operator_note" && w.plannerStepId === current.id);
}

// --- Text ------------------------------------------------------------------

/**
 * What happened, as it stood at the transition: the headline, the milestone's
 * workflows (one per line) and its release. Stored as the wake's message, so a
 * wake delivered later (after a pause, after a restart) still tells the event.
 */
function milestoneEvent(
	milestone: Milestone,
	status: "done" | "failed",
	workflows: readonly { id: string; name: string; status: WorkflowStatus }[],
): string {
	const lines = workflows.map((w) => {
		const progress = stepProgress(w.id);
		return `${w.name} — ${w.status}, ${progress.done}/${progress.total} steps`;
	});
	const release = latestMilestoneRelease(milestone.id);
	return [
		`Wake: milestone ${milestone.position} "${milestone.title}" is ${status}.`,
		`Workflows: ${lines.length > 0 ? lines.join("\n  ") : "none"}`,
		`Release recorded: ${release ? (release.tag ? `${release.version} (${release.tag})` : release.version) : "none"}`,
	].join("\n");
}

/**
 * The operator notes the planner has not been told about: written after its
 * last finished step, minus the ones that woke it on their own (each of those
 * is, or will be, a step of its own).
 */
function operatorNotesLine(target: Target, plannerId: string): string {
	const finished = listSteps(plannerId)
		.filter((s) => s.kind !== "context" && s.finishedAt)
		.map((s) => s.finishedAt as string)
		.sort();
	const since = finished.at(-1) ?? null;
	const own = new Set(
		listTargetWakes(target.id)
			.filter((w) => w.reason === "operator_note")
			.map((w) => `${w.createdAt}\u0000${w.message}`),
	);
	const notes = operatorNotesSince(target.id, since)
		.filter((n) => !own.has(`${n.createdAt}\u0000${n.message}`))
		.map((n) => n.message.replace(/\s+/g, " ").trim())
		.filter((n) => n !== "");
	if (notes.length === 0) return "none";
	const line = notes.join("; ");
	return line.length > MAX_NOTES_LINE ? `${line.slice(0, MAX_NOTES_LINE)}…` : line;
}

/** The step the hub appends to the planner for `wake`. */
export function wakeStepText(target: Target, wake: TargetWake): string {
	if (wake.reason === "operator_note") {
		return [`Wake: operator note on target "${target.name}".`, `Note: ${wake.message}`, WAKE_CLOSING_LINE].join("\n");
	}
	const notes = target.plannerWorkflowId ? operatorNotesLine(target, target.plannerWorkflowId) : "none";
	return [wake.message, `Operator notes since your last step: ${notes}`, WAKE_CLOSING_LINE].join("\n");
}

/** "M3 done", "M3 failed" or "operator note": how the log names a wake. */
function wakeLabel(wake: TargetWake, milestone: Milestone | null): string {
	if (wake.reason === "operator_note") return "operator note";
	const what = wake.reason === "milestone_done" ? "done" : "failed";
	return milestone ? `M${milestone.position} ${what}` : `milestone ${what}`;
}

function queuedMessage(wake: TargetWake, milestone: Milestone | null, prefix: string = WAKE_QUEUED_PREFIX): string {
	if (wake.reason === "operator_note") return `${prefix}operator_note`;
	return `${prefix}${wake.reason}${milestone ? ` (M${milestone.position} "${milestone.title}")` : ""}`;
}

/**
 * Logs, once for each wake, that the Target pause holds it: a `wake` entry
 * "wake queued (Target paused): <reason>". The wakes stay pending, in order. Returns
 * how many were logged now. Nothing when the Target is not paused.
 */
export function noteHeldWakes(targetId: string): number {
	const target = getTarget(targetId);
	if (!target || target.pausedAt === null) return 0;
	let logged = 0;
	for (const wake of listTargetWakes(targetId, "pending")) {
		const milestone = wake.milestoneId ? getMilestone(wake.milestoneId) : null;
		atomically(() => {
			if (!markWakeHeldLogged(wake.id)) return;
			recordTargetLog(targetId, wake.milestoneId, "wake", queuedMessage(wake, milestone, WAKE_HELD_BY_TARGET_PAUSE_PREFIX));
			logged++;
		});
	}
	return logged;
}

// --- Delivery --------------------------------------------------------------

/** One delivery chain per Target: its wakes go out one at a time, in order. */
const chains = new Map<string, Promise<number>>();
/** Deliveries a status change has scheduled but not started yet. */
const scheduled = new Set<Promise<void>>();

/**
 * Delivers a Target's pending wakes, oldest first, while it wakes its planner
 * and the planner is not paused. Resolves to how many were delivered. Calls for
 * the same Target queue behind each other, so two wakes never race for the
 * planner. Without a runtime (wakes not installed, and none passed) it does nothing.
 */
export function deliverPendingWakes(targetId: string, rt: WakeRuntime | null = runtime): Promise<number> {
	if (!rt) return Promise.resolve(0);
	const previous = chains.get(targetId) ?? Promise.resolve(0);
	const next = previous.then(
		() => drain(targetId, rt),
		() => drain(targetId, rt),
	);
	chains.set(targetId, next);
	const clear = (): void => {
		if (chains.get(targetId) === next) chains.delete(targetId);
	};
	next.then(clear, clear);
	return next;
}

/** Every Target's pending wakes — what the hub left undelivered when it stopped. Called at boot. */
export async function deliverAllPendingWakes(rt: WakeRuntime | null = runtime): Promise<number> {
	let delivered = 0;
	for (const targetId of targetsWithPendingWakes()) delivered += await deliverPendingWakes(targetId, rt);
	return delivered;
}

/** Resolves once no delivery is scheduled or running (tests). */
export async function whenTargetWakesIdle(): Promise<void> {
	while (scheduled.size > 0 || chains.size > 0) {
		await Promise.allSettled([...scheduled, ...chains.values()]);
	}
}

/**
 * Delivery after a status change: on the next turn of the event loop, never
 * inside the engine path (and transaction) that changed the status.
 */
function scheduleDelivery(targetId: string): void {
	const rt = runtime;
	if (!rt) return;
	const pending: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
		.then(() => deliverPendingWakes(targetId, rt))
		.then(
			() => undefined,
			(err: unknown) => rt.log(`target ${targetId}: wake delivery failed: ${String(err)}`, "warning"),
		)
		.finally(() => scheduled.delete(pending));
	scheduled.add(pending);
}

/**
 * The Start attempt phases that hold the wakes: a launch in flight delivers them
 * itself once it is accepted, and a failed or unconfirmed one must not be taken
 * over by a wake (the Start that retries it does).
 */
const WAKE_HOLDING_PHASES = new Set(["starting", "cancelling", "failed", "unconfirmed"]);

async function drain(targetId: string, rt: WakeRuntime): Promise<number> {
	let delivered = 0;
	for (;;) {
		const target = getTarget(targetId);
		if (!target || !wakesPlanner(target)) return delivered;
		// The Target pause holds every wake, whichever path asked for the delivery: they stay queued, in order.
		if (target.pausedAt !== null) {
			noteHeldWakes(targetId);
			return delivered;
		}
		if (target.plannerPaused) return delivered;
		const attempt = startAttemptOf(targetId);
		if (attempt && WAKE_HOLDING_PHASES.has(attempt.phase)) return delivered;
		const wake = listTargetWakes(targetId, "pending")[0];
		if (!wake) return delivered;
		try {
			await deliver(target, wake, rt);
			delivered++;
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			if (getTargetWake(wake.id)?.status === "delivered") {
				// The step is in the planner; only running it failed. The next wake
				// (or the operator) finds the planner as it is and goes on from there.
				rt.log(`target ${targetId}: planner step for a wake appended but not started: ${reason}`, "warning");
				recordTargetLog(targetId, wake.milestoneId, "wake", `planner step appended but not started: ${reason}`);
				delivered++;
				continue;
			}
			// Not appended at all: it stays pending, in front of the queue, for the
			// next delivery (a later wake, a resume, an unarchive, the next boot).
			// A refusal that does not clear on its own (an archived or
			// schedule-armed planner) comes back on every try: the log says it once.
			rt.log(`target ${targetId}: wake not delivered: ${reason}`, "warning");
			const message = `wake not delivered: ${reason}`;
			const last = listTargetLog(targetId).find((e) => e.kind === "wake");
			if (last?.message !== message) recordTargetLog(targetId, wake.milestoneId, "wake", message);
			return delivered;
		}
	}
}

async function deliver(target: Target, wake: TargetWake, rt: WakeRuntime): Promise<void> {
	const plannerId = target.plannerWorkflowId as string;
	const milestone = wake.milestoneId ? getMilestone(wake.milestoneId) : null;
	const description = wakeStepText(target, wake);
	const { step, action } = await appendAndRun(
		plannerId,
		{ description, acceptanceCriteria: WAKE_ACCEPTANCE_CRITERIA },
		rt.cfg,
		rt.log,
		{
			onAppended: (appended) => {
				const at = new Date().toISOString();
				if (!markTargetWakeDelivered(wake.id, appended.id, at)) throw new Error("this wake was already delivered");
				recordTargetLog(
					target.id,
					wake.milestoneId,
					"wake",
					`${wakeLabel(wake, milestone)} → planner (step ${appended.orderIndex + 1})`,
					at,
				);
			},
		},
	);
	rt.log(`target ${target.id}: ${wakeLabel(wake, milestone)} → planner ${plannerId} step ${step.orderIndex + 1} (${action})`);
}

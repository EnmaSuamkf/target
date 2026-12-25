/**
 * Pure helpers behind the Targets tab (views/TargetsView.tsx): the list card's
 * progress line and segment bar, which workflows the Link dialog offers, the
 * milestone reorder, and the small labels. Kept free of React so they can be
 * tested on their own (hub/ui-targets-view.test.ts).
 */
import type { MilestoneStatus, TargetMilestone, TargetPause, TargetStart, TargetStartBlockReason, TargetSummary, Workflow } from "../api/types.ts";
import { relativeTime } from "./format.ts";

/** The list card's progress: skipped milestones are left out, as they are not work to do. */
export function targetProgress(target: Pick<TargetSummary, "milestoneStatuses" | "currentMilestone" | "status">): {
	done: number;
	total: number;
	segments: MilestoneStatus[];
	label: string;
} {
	const segments = target.milestoneStatuses.filter((status) => status !== "skipped");
	const done = segments.filter((status) => status === "done").length;
	const total = segments.length;
	const current = target.currentMilestone;
	const showCurrent = current !== null && target.status !== "achieved" && target.status !== "abandoned";
	const base = total === 0 ? "No milestones yet" : `${done} of ${total} milestone${total === 1 ? "" : "s"}`;
	return {
		done,
		total,
		segments,
		label: showCurrent && current ? `${base} · M${current.position} ${current.title}` : base,
	};
}

/**
 * The workflows the Link dialog offers for a milestone: only those in no Target
 * and planning none (a planner is never in a milestone), matching the search,
 * by name. Moving a workflow out of another Target is done from its own detail.
 */
export function linkableWorkflows<W extends Pick<Workflow, "name" | "target" | "plannerOf">>(
	workflows: readonly W[],
	query: string,
): W[] {
	const q = query.trim().toLowerCase();
	return workflows
		.filter((w) => !w.target && !w.plannerOf)
		.filter((w) => q === "" || w.name.toLowerCase().includes(q))
		.slice()
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** The milestone ids with `milestoneId` swapped with its neighbour, or null at either end. */
export function movedMilestoneOrder(milestoneIds: readonly string[], milestoneId: string, direction: "up" | "down"): string[] | null {
	const index = milestoneIds.indexOf(milestoneId);
	if (index === -1) return null;
	const other = direction === "up" ? index - 1 : index + 1;
	if (other < 0 || other >= milestoneIds.length) return null;
	const next = milestoneIds.slice();
	const a = next[index];
	const b = next[other];
	if (a === undefined || b === undefined) return null;
	next[index] = b;
	next[other] = a;
	return next;
}

/** "2/3 workflows · created by the planner". */
export function milestoneSummary(milestone: Pick<TargetMilestone, "workflows" | "createdBy">): string {
	const total = milestone.workflows.length;
	const done = milestone.workflows.filter((w) => w.status === "completed").length;
	const workflows = total === 0 ? "no workflows" : `${done}/${total} workflow${total === 1 ? "" : "s"}`;
	return `${workflows} · created by ${milestone.createdBy === "planner" ? "the planner" : "you"}`;
}

/** "3/7 steps". */
export function stepsLabel(progress: { done: number; total: number }): string {
	return `${progress.done}/${progress.total} step${progress.total === 1 ? "" : "s"}`;
}

/** The Add milestone dialog's position choices: before each milestone, or at the end (the default). */
export function milestonePositionOptions(
	milestones: readonly Pick<TargetMilestone, "position" | "title">[],
): { value: number; label: string }[] {
	return [
		...milestones.map((m) => ({ value: m.position, label: `Before M${m.position} · ${m.title}` })),
		{ value: milestones.length + 1, label: "At the end" },
	];
}

/** Workdirs typed one per line → the list the API takes. */
export function parseWorkdirs(text: string): string[] {
	return [...new Set(text.split("\n").map((line) => line.trim()).filter((line) => line !== ""))];
}

/** How many workflows each milestone holds, counted over a workflow list (the "k" of a card's i/k). */
export function milestoneSizes(workflows: readonly Pick<Workflow, "milestone">[]): Map<string, number> {
	const sizes = new Map<string, number>();
	for (const w of workflows) {
		const id = w.milestone?.id;
		if (id) sizes.set(id, (sizes.get(id) ?? 0) + 1);
	}
	return sizes;
}

/** The Target a workflow belongs to: the one its milestone is in, or the one it plans. */
export function workflowTargetId(workflow: Pick<Workflow, "target" | "plannerOf">): string | null {
	return workflow.target?.id ?? workflow.plannerOf?.id ?? null;
}

/** Every Target the workflows mention (in a milestone or as planner), by name. */
export function targetsOfWorkflows(workflows: readonly Pick<Workflow, "target" | "plannerOf">[]): { id: string; name: string }[] {
	const byId = new Map<string, string>();
	for (const w of workflows) {
		const target = w.target ?? w.plannerOf;
		if (target) byId.set(target.id, target.name);
	}
	return [...byId.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

// --- Start Target (hub/target-start.ts; the button of the detail's actions) ----

/** The permissions Start Target needs, in the order the hub names them: it changes a Target and runs work. Both are required. */
export const START_PERMISSIONS = ["client.targets.manage", "client.workflows.execute"] as const;

const START_LABEL = "Start Target";
const STARTING_LABEL = "Starting…";

/**
 * The blockers whose way out is the planner's own page: the message gets a link
 * to it. The others are answered on this page (Unarchive, Resume planner) or by
 * the /target hint, which the page already shows.
 */
const PLANNER_WAY_OUT: ReadonlySet<TargetStartBlockReason> = new Set<TargetStartBlockReason>([
	"planner_archived",
	"planner_scheduled",
	"planner_workflow_paused",
	"planner_failed",
	"no_pending_work",
	"nothing_selected",
]);

export interface StartButtonInput {
	/** The detail's `start`: undefined on a hub that predates Start Target, null when Start does not apply. */
	start: TargetStart | null | undefined;
	/** Whether the operator holds each of START_PERMISSIONS. */
	granted: { manage: boolean; execute: boolean };
	/** Whether a planner is linked (the planner link needs one). */
	hasPlanner: boolean;
	/** This Target's Start request is running (the button says Starting… until the answer comes). */
	requesting: boolean;
	/** Another write of the view is running: the button waits for it, without saying Starting…. */
	busy: boolean;
}

export interface StartButtonView {
	/** False: no button and no message (the hub sent no `start`, or Start does not apply). */
	visible: boolean;
	label: string;
	/** The filled button: the one action the Target needs next. */
	primary: boolean;
	/** The start is under way (the button shows its spinner and says Starting…). */
	busy: boolean;
	/** The button cannot be pressed: a launch is under way, another write runs, it is blocked, or a permission is missing. */
	disabled: boolean;
	/** The tooltip: the missing permission, or the hint of a Target without a planner; null otherwise. */
	title: string | null;
	/** The blocker's message, visible on the page; null when there is none to show (no planner: the /target hint says it). */
	message: string | null;
	/** Whether the message links to the planner, because the way out is there. */
	plannerLink: boolean;
	/** A launch that did not go through: its message, and when (`at` and how long ago). */
	alert: { tone: "error" | "warn"; text: string; at: string; when: string } | null;
}

/**
 * The tooltip wording of missing permissions: the same as hooks/usePermissions.ts `requires` for one.
 * Several are joined with "and" when the route needs all of them (Start Target does), else "or".
 */
export function requiresTitle(ids: readonly string[], joiner: "and" | "or"): string {
	return ids.length === 1 ? `Requires ${ids[0]}` : `Requires ${ids.join(` ${joiner} `)}`;
}

/**
 * What the Start Target button shows for a Target's `start`. Pure, so the view
 * and the tests decide the same thing: which button, its text, its tooltip, the
 * message and alert on the page, and whether it can be pressed.
 */
export function startButtonView(input: StartButtonInput): StartButtonView {
	const { start } = input;
	const hidden: StartButtonView = {
		visible: false,
		label: START_LABEL,
		primary: false,
		busy: false,
		disabled: true,
		title: null,
		message: null,
		plannerLink: false,
		alert: null,
	};
	if (!start) return hidden;
	// A paused Target launches nothing, so it offers no Start button: the Target is shown paused and its
	// Queued wakes say why (the route still answers 409 target_paused).
	if (start.state === "blocked" && start.reason === "target_paused") return hidden;

	const missing: string[] = [];
	if (!input.granted.manage) missing.push(START_PERMISSIONS[0]);
	if (!input.granted.execute) missing.push(START_PERMISSIONS[1]);
	const starting = input.requesting || start.state === "starting";
	const blocked = start.state === "blocked";
	// The route needs both permissions (requireAllPermissions): a missing one is named, and both when both are missing.
	const denied = missing.length > 0 ? requiresTitle(missing, "and") : null;

	return {
		visible: true,
		label: starting ? STARTING_LABEL : START_LABEL,
		primary: start.state === "ready" || start.state === "failed" || start.state === "unconfirmed",
		busy: starting,
		disabled: starting || input.busy || blocked || missing.length > 0,
		title: denied ?? (start.state === "blocked" && start.reason === "no_planner" ? "Needs a planner first." : null),
		message: start.state === "blocked" && start.reason !== "no_planner" ? start.message : null,
		plannerLink: start.state === "blocked" && PLANNER_WAY_OUT.has(start.reason) && input.hasPlanner,
		alert:
			start.state === "failed" || start.state === "unconfirmed"
				? {
						tone: start.state === "failed" ? "error" : "warn",
						text: start.message,
						at: start.at,
						when: relativeTime(start.at),
					}
				: null,
	};
}

/**
 * What the Queued wakes block says the wakes wait for. A Target pause holds every
 * wake, whichever pause the planner has; the planner-only pause holds them for the
 * planner; otherwise they are on their way. An older hub sends no `pause`.
 */
export function queuedWakesNote(target: { plannerPaused: boolean; pause?: TargetPause | null }): string {
	if (target.pause) return "The Target is paused: these go out, in order, when it is resumed.";
	return target.plannerPaused ? "The planner is paused: these go out, in order, when you resume it." : "On their way to the planner.";
}

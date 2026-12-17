/**
 * Pure helpers behind the Targets tab (views/TargetsView.tsx): the list card's
 * progress line and segment bar, which workflows the Link dialog offers, the
 * milestone reorder, and the small labels. Kept free of React so they can be
 * tested on their own (hub/ui-targets-view.test.ts).
 */
import type { MilestoneStatus, TargetMilestone, TargetSummary, Workflow } from "../api/types.ts";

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

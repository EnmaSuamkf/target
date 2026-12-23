import type { Workflow, WorkflowOrigin, WorkflowStatus } from "../api/types.ts";
import { filterBySchedule, type ScheduleFilter } from "./scheduleView.ts";

/**
 * Narrowing and ordering for the workflow surfaces (the rail and the "All
 * workflows" page), kept free of React and CSS so the hub test suite can
 * import it directly.
 */

// `waiting` sorts above even `running`: it's the only status that can't move
// until the operator does something, so it's what they need to find first.
export const STATUS_ORDER: Record<WorkflowStatus, number> = {
	waiting: 0,
	// A Failure recovery is fixing a failed step's plan: active work, listed with `running`.
	recovering: 1,
	running: 2,
	// A launch deferred for quota: active (it resumes by itself), listed after running.
	quota_wait: 3,
	paused: 4,
	draft: 5,
	failed: 6,
	completed: 7,
};

export type StatusFilter = "all" | WorkflowStatus;
/** Whether a workflow matches a search (`q` lowercased and trimmed) in a way other than its name or agent. */
export type QueryMatcher = (workflow: Workflow, q: string) => boolean;
export type OriginFilter = "all" | WorkflowOrigin;
/**
 * Which side of the archive a surface shows. `active` (the default) hides
 * archived workflows; `archived` shows ONLY them. There is deliberately no
 * "both": archived work is filed away, and mixing it back into the working
 * list is exactly what archiving is meant to stop.
 */
export type ArchiveFilter = "active" | "archived";

/**
 * Which Target a surface shows: `all`, `none` (workflows in no Target and
 * planning none), or a Target's id. A Target's planner counts as one of its
 * workflows here: it is listed under that Target, never under `none`.
 */
export type TargetFilter = string;
export const TARGET_FILTER_ALL: TargetFilter = "all";
export const TARGET_FILTER_NONE: TargetFilter = "none";

/** The Target a workflow is in (through its milestone) or plans; null when neither. */
export function targetIdOf(workflow: Pick<Workflow, "target" | "plannerOf">): string | null {
	return workflow.target?.id ?? workflow.plannerOf?.id ?? null;
}

export function matchesTarget(workflow: Pick<Workflow, "target" | "plannerOf">, target: TargetFilter): boolean {
	if (target === TARGET_FILTER_ALL) return true;
	const id = targetIdOf(workflow);
	return target === TARGET_FILTER_NONE ? id === null : id === target;
}

export function isArchived(workflow: Pick<Workflow, "archivedAt">): boolean {
	return Boolean(workflow.archivedAt);
}

/** Only finished work can be archived — mirrors the hub's `not_archivable` rule. */
export function isArchivable(workflow: Pick<Workflow, "status">): boolean {
	return workflow.status === "completed" || workflow.status === "failed";
}

/** The workflows on the requested side of the archive. */
export function scopeByArchive<W extends Pick<Workflow, "archivedAt">>(workflows: W[], archive: ArchiveFilter): W[] {
	return workflows.filter((w) => (archive === "archived" ? isArchived(w) : !isArchived(w)));
}

/**
 * Narrows and orders the workflows the same way in every surface, so a search
 * typed in any one ranks identically. The archive scope applies first: with
 * the default `active`, archived workflows never appear. The schedule filter
 * (Scheduled / Scheduled runs) then narrows within that scope, so "Archived" +
 * "Scheduled runs" is the archived runs of every series.
 */
export function filterAndSort(
	workflows: Workflow[],
	query: string,
	filter: StatusFilter,
	originFilter: OriginFilter,
	archive: ArchiveFilter = "active",
	scheduleFilter: ScheduleFilter = "all",
	targetFilter: TargetFilter = TARGET_FILTER_ALL,
	/**
	 * Another way a workflow matches the search (lowercased, trimmed), beside
	 * its name and its agent's: the grouped views pass "its group's name
	 * matches" (lib/workflowGroups.ts `groupNameMatcher`).
	 */
	queryAlsoMatches?: QueryMatcher,
): Workflow[] {
	const q = query.trim().toLowerCase();
	return filterBySchedule(scopeByArchive(workflows, archive), scheduleFilter)
		.filter((w) => (filter === "all" ? true : w.status === filter))
		.filter((w) => (originFilter === "all" ? true : w.origin === originFilter))
		.filter((w) => matchesTarget(w, targetFilter))
		.filter(
			(w) =>
				q === "" ||
				w.name.toLowerCase().includes(q) ||
				w.agentName.toLowerCase().includes(q) ||
				(queryAlsoMatches?.(w, q) ?? false),
		)
		.sort((a, b) => {
			const byStatus = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
			if (byStatus !== 0) return byStatus;
			return b.updatedAt.localeCompare(a.updatedAt);
		});
}

/** Only offer filters that would actually match something. */
export function presentStatuses(workflows: Workflow[]): WorkflowStatus[] {
	const present = new Set(workflows.map((w) => w.status));
	return (Object.keys(STATUS_ORDER) as WorkflowStatus[])
		.filter((s) => present.has(s))
		.sort((a, b) => STATUS_ORDER[a] - STATUS_ORDER[b]);
}

export function presentOrigins(workflows: Workflow[]): WorkflowOrigin[] {
	const present = new Set(workflows.map((w) => w.origin));
	return (["local", "remote"] as WorkflowOrigin[]).filter((o) => present.has(o));
}

/** Title + description for an empty surface, so the rail and the page say the same thing. */
export function emptyListMessage(
	totalCount: number,
	scopedCount: number,
	archive: ArchiveFilter,
): { title: string; description: string } | null {
	if (totalCount === 0) return null; // the "no workflows yet" case each surface renders itself
	if (scopedCount === 0 && archive === "archived") {
		return {
			title: "No archived workflows",
			description: "Completed or failed workflows you archive (or that auto-archive) show up here.",
		};
	}
	if (scopedCount === 0) {
		return {
			title: "No active workflows",
			description: "Every workflow is archived. Open Filters and choose Show: Archived to see them, or create a new one.",
		};
	}
	return { title: "No matches", description: "Try a different search or clear the filters." };
}

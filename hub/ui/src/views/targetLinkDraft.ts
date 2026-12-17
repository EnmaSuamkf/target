/**
 * The workflow's Target link editor (components/TargetFact.tsx) as a draft,
 * by the same rule as `rciDraft.ts`: a draft that differs from what it last
 * agreed with the server (`synced`) has unsaved edits, and the 2 s poll never
 * overwrites it. A draft with no edits follows the server, so a link changed
 * elsewhere (the Targets tab, an agent) shows up while the editor is open.
 */
import type { Workflow } from "../api/types.ts";

/** A link as the editor holds it: "" for "no target" / "no milestone", null order = "at the end". */
export interface TargetLinkValue {
	targetId: string;
	milestoneId: string;
	order: number | null;
}

export interface TargetLinkDraftState {
	/** The workflow this draft belongs to: another workflow starts a fresh one. */
	id: string;
	editing: boolean;
	/** The server's link as last seen by a render. */
	seen: TargetLinkValue;
	draft: TargetLinkValue;
	synced: TargetLinkValue;
}

export function linkValueOf(workflow: Pick<Workflow, "target" | "milestone" | "milestoneOrder">): TargetLinkValue {
	return {
		targetId: workflow.target?.id ?? "",
		milestoneId: workflow.milestone?.id ?? "",
		order: workflow.milestoneOrder ?? null,
	};
}

export function sameLink(a: TargetLinkValue, b: TargetLinkValue): boolean {
	return a.targetId === b.targetId && a.milestoneId === b.milestoneId && a.order === b.order;
}

export function initialTargetLinkDraft(id: string, server: TargetLinkValue): TargetLinkDraftState {
	return { id, editing: false, seen: server, draft: server, synced: server };
}

export function isTargetLinkDirty(state: TargetLinkDraftState): boolean {
	return !sameLink(state.draft, state.synced);
}

/** Returns the *same object* when nothing changes, so the caller can skip the update. */
export function reconcileTargetLinkDraft(state: TargetLinkDraftState, id: string, server: TargetLinkValue): TargetLinkDraftState {
	if (state.id !== id) return initialTargetLinkDraft(id, server);
	if (sameLink(state.seen, server)) return state;
	if (state.editing && isTargetLinkDirty(state)) return { ...state, seen: server };
	return { ...state, seen: server, draft: server, synced: server };
}

/** Change → the editor opens on the link as the server has it now. */
export function startEditing(state: TargetLinkDraftState): TargetLinkDraftState {
	return { ...state, editing: true, draft: state.seen, synced: state.seen };
}

export function cancelEditing(state: TargetLinkDraftState): TargetLinkDraftState {
	return { ...state, editing: false, draft: state.seen, synced: state.seen };
}

/** A new Target resets the milestone and the place (the editor then proposes the first milestone, at the end). */
export function withTarget(state: TargetLinkDraftState, targetId: string): TargetLinkDraftState {
	return { ...state, draft: { targetId, milestoneId: "", order: null } };
}

export function withMilestone(state: TargetLinkDraftState, milestoneId: string): TargetLinkDraftState {
	return { ...state, draft: { ...state.draft, milestoneId, order: null } };
}

export function withOrder(state: TargetLinkDraftState, order: number): TargetLinkDraftState {
	return { ...state, draft: { ...state.draft, order } };
}

/** After a save: closed, and agreeing with what was saved until the poll brings it back. */
export function markTargetLinkSaved(state: TargetLinkDraftState, saved: TargetLinkValue): TargetLinkDraftState {
	return { ...state, editing: false, draft: saved, synced: saved };
}

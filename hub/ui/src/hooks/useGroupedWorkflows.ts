import { useEffect, useMemo, useRef, useState } from "react";
import type { TargetDetail, TargetSummary, Workflow } from "../api/types.ts";
import type { WorkflowFilterState } from "../lib/workflowFilterView.ts";
import {
	areFinishedMilestonesShown,
	buildGroups,
	EMPTY_EXPANSION,
	type ExpansionState,
	FINISHED_FIRST,
	FINISHED_STEP,
	type GroupMatch,
	groupedPage,
	hasTargetGroup,
	isGroupExpanded,
	type KindFilter,
	targetDetailRequests,
	toggleFinishedMilestones,
	toggleGroupExpansion,
	withExpansionDefaults,
	withFilterChoicesCleared,
	type WorkflowsView,
} from "../lib/workflowGroups.ts";
import { useGroupTargetDetails, useGroupTargetSummaries } from "./useTargets.ts";

/**
 * The state behind the Grouped "All workflows" page, owned by the page for as
 * long as it is open (so it survives the 2 s poll, a filter and a switch to
 * Flat and back): the groups, the kind filter, which panels are unfolded, how
 * many finished lines show, and the Target data with its own slow refresh.
 * Everything it decides comes from lib/workflowGroups.ts; this only holds it.
 */
export function useGroupedWorkflows(workflows: Workflow[], filterState: WorkflowFilterState, view: WorkflowsView) {
	const grouped = view === "grouped";
	const [targets, setTargets] = useState<TargetSummary[] | null>(null);
	const [details, setDetails] = useState<ReadonlyMap<string, TargetDetail>>(() => new Map());
	const [kind, setKind] = useState<KindFilter>("all");
	// The operator's own choices (`chosen`, `filtered`); the defaults live in a ref below.
	const [choices, setChoices] = useState<ExpansionState>(EMPTY_EXPANSION);
	const [finishedShown, setFinishedShown] = useState(FINISHED_FIRST);

	const groups = useMemo(
		() => (grouped ? buildGroups(workflows, { archive: filterState.archive, targets, details }) : []),
		[grouped, workflows, filterState.archive, targets, details],
	);
	const page = useMemo(() => groupedPage(groups, filterState, kind), [groups, filterState, kind]);

	// Groups that now have open work start (or stay) unfolded, and a poll never
	// folds one: the defaults only ever turn on, remembered while the page is open.
	const defaultsRef = useRef<ReadonlyMap<string, boolean>>(new Map());
	const expansion = useMemo(() => {
		const next = withExpansionDefaults({ ...choices, defaults: defaultsRef.current }, groups);
		defaultsRef.current = next.defaults;
		return next;
	}, [choices, groups]);
	const withDefaults = (prev: ExpansionState): ExpansionState => ({ ...prev, defaults: defaultsRef.current });

	// A new narrowing: the choices made under the old filter go, and Finished starts at 10 again.
	const { query, status, origin, archive, schedule, target } = filterState;
	useEffect(() => {
		setChoices(withFilterChoicesCleared);
		setFinishedShown(FINISHED_FIRST);
	}, [query, status, origin, archive, schedule, target, kind]);

	// What the page displays: the Open panels and the Finished lines shown so far
	// (the kind filter and the filters applied, Show more not yet pressed). The
	// Target data is asked for these only: none displayed, nothing asked.
	const displayed = useMemo(() => [...page.open, ...page.finished.slice(0, finishedShown)], [page, finishedShown]);
	const expandedKeys = useMemo(
		() => new Set(displayed.filter((m) => isGroupExpanded(m, expansion)).map((m) => m.group.key)),
		[displayed, expansion],
	);
	const detailRequests = useMemo(() => targetDetailRequests(groups, expandedKeys), [groups, expandedKeys]);

	useGroupTargetSummaries({ view, hasTargetGroup: hasTargetGroup(displayed.map((m) => m.group)) }, setTargets);
	useGroupTargetDetails(detailRequests, (detail) => setDetails((prev) => new Map(prev).set(detail.id, detail)));

	return {
		groups,
		page,
		kind,
		setKind,
		finishedShown,
		showMoreFinished: () => setFinishedShown((n) => n + FINISHED_STEP),
		isExpanded: (match: GroupMatch) => isGroupExpanded(match, expansion),
		toggle: (match: GroupMatch) => setChoices((prev) => toggleGroupExpansion(withDefaults(prev), match)),
		isPastShown: (match: GroupMatch) => areFinishedMilestonesShown(match, expansion),
		togglePast: (match: GroupMatch) => setChoices((prev) => toggleFinishedMilestones(withDefaults(prev), match)),
	};
}

export type GroupedWorkflowsModel = ReturnType<typeof useGroupedWorkflows>;

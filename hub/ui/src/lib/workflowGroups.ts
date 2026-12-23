import type { MilestoneStatus, TargetDetail, TargetStatus, TargetSummary, Workflow, WorkflowStatus } from "../api/types.ts";
import { prettyPath } from "./format.ts";
import { filterBySchedule } from "./scheduleView.ts";
import { targetProgress, workflowTargetId } from "./targets.ts";
import {
	type ArchiveFilter,
	isArchived,
	matchesTarget,
	type QueryMatcher,
	scopeByArchive,
	STATUS_ORDER,
	TARGET_FILTER_ALL,
} from "./workflowFilter.ts";
import type { WorkflowFilterState } from "./workflowFilterView.ts";

/**
 * Workflow groups for the two workflow surfaces (the rail and the "All
 * workflows" page): which workflows belong together, in what order, and what
 * each surface shows of them. Kept free of React and CSS, like its neighbours,
 * so hub/ui-workflow-groups.test.ts imports it directly and both views only
 * draw what this module decides.
 *
 * The rule, in order:
 * 1. A workflow in a Target (`target`) or planning one (`plannerOf`) belongs
 *    to that Target's group, whatever its name says. The planner is kept apart.
 * 2. Otherwise a name `<label> <i>/<n>` with n > 1 and 1 <= i <= n belongs to
 *    the program (label, n), the label compared ignoring case and repeated
 *    spaces. The program exists only when at least two workflows share it,
 *    archived ones included: nothing stores that link, so it is read from the
 *    names, and a lone "x 2/5" is a single workflow.
 * 3. Everything else is a single workflow ("1/1" included).
 *
 * The grouping is always worked out over EVERY workflow (archived ones too),
 * so a program does not fall apart when one member is archived; the archive
 * side then decides which members are on the surface.
 */

export type GroupKind = "target" | "program" | "single";

/** Reads every workflow name in use: the label, i, n and what follows. */
export const PROGRAM_NAME_RE = /^(.*?)[\s·:\-–—(\[]*(\d{1,2})\s*\/\s*(\d{1,2})\b(.*)$/;

/** How long finished work stays in the rail with no search and no filter. */
export const RAIL_RECENT_MS = 24 * 60 * 60 * 1000;

/** The Finished list of the page: this many lines first, then this many more per click. */
export const FINISHED_FIRST = 10;
export const FINISHED_STEP = 20;

/** Where the page remembers Grouped / Flat. */
export const WORKFLOWS_VIEW_KEY = "targetWorkflowsView";
export type WorkflowsView = "grouped" | "flat";

export type KindFilter = "all" | GroupKind;

export interface ParsedWorkflowName {
	/** The label, trimmed, its repeated spaces collapsed (case kept, for display). */
	label: string;
	index: number;
	size: number;
	/** What follows `i/n`, without the separators in front of it. */
	rest: string;
}

const collapseSpaces = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The parts of a `<label> <i>/<n> <rest>` name, or null when it has no fraction. */
export function parseWorkflowName(name: string): ParsedWorkflowName | null {
	const m = PROGRAM_NAME_RE.exec(name);
	if (!m) return null;
	// "1/12/2026" is a date, not workflow 1 of 12: a third number after the fraction.
	if (/^\s*\/\s*\d/.test(m[4] ?? "")) return null;
	return {
		label: collapseSpaces(m[1] ?? ""),
		index: Number(m[2]),
		size: Number(m[3]),
		rest: (m[4] ?? "").replace(/^[\s·:\-–—)\]]+/, "").trim(),
	};
}

/**
 * The program a parsed name points at, as a key (label ignoring case and
 * repeated spaces, plus n), or null when it cannot be one: n must be over 1,
 * i between 1 and n, and the label not empty ("Fix 24/7 support", "1/1").
 */
export function programKey(parsed: ParsedWorkflowName | null): string | null {
	if (!parsed) return null;
	const { label, index, size } = parsed;
	if (label === "" || size < 2 || index < 1 || index > size) return null;
	return `program:${label.toLowerCase()}/${size}`;
}

/**
 * A card's title and second line inside a group: the module and the detail in
 * parentheses, from what follows `i/n`. With nothing usable after it (or no
 * fraction at all), the whole name and no detail.
 */
export function memberLabel(name: string, rest: string | null): { title: string; detail: string | null } {
	if (rest === null || !/[\p{L}\p{N}]/u.test(rest)) return { title: name, detail: null };
	const m = /^([^()]+?)\s*\((.*)\)\s*$/.exec(rest);
	if (!m) return { title: rest, detail: null };
	const title = (m[1] ?? "").trim();
	const detail = (m[2] ?? "").trim();
	return { title: title === "" ? rest : title, detail: detail === "" ? null : detail };
}

/** Where one workflow sits: its group and how its card reads inside it. */
export interface Placement {
	groupKey: string;
	kind: GroupKind;
	/** The Target or program name; for a single workflow, its own name. */
	groupName: string;
	/** Its number in the group (place in the milestone, or i); null for the planner and a single one. */
	number: number | null;
	title: string;
	detail: string | null;
	planner: boolean;
}

/** One workflow inside a group, as its card shows it. The full name is `workflow.name` (the tooltip). */
export interface GroupMember {
	workflow: Workflow;
	number: number | null;
	title: string;
	detail: string | null;
	planner: boolean;
}

/** The workflows of one milestone of a Target, as the Target's panel and the rail show them. */
export interface MilestoneGroup {
	/** The milestone id, or `<groupKey>:none` for workflows the hub left without one. */
	key: string;
	id: string | null;
	position: number | null;
	title: string;
	status: MilestoneStatus | null;
	/** Done or skipped: shown folded on the page and only for 24 hours in the rail. */
	finished: boolean;
	members: GroupMember[];
	openWork: boolean;
	updatedAt: string;
}

export interface TargetGroupInfo {
	id: string;
	/** The Target's own status from GET /api/targets; null while that has not loaded (or failed). */
	status: TargetStatus | null;
	plannerPaused: boolean;
	/** One segment per milestone in position order, skipped ones left out. */
	track: MilestoneStatus[];
	done: number;
	total: number;
	/** Milestones with workflows on the surface that are not done (nor skipped), by position. */
	milestones: MilestoneGroup[];
	/** Done (or skipped) milestones with workflows on the surface, latest first. */
	finishedMilestones: MilestoneGroup[];
	/** The first planned milestone without workflows (needs the Target's detail), and how many more are planned. */
	next: { position: number; title: string } | null;
	morePlanned: number;
	/** Whether GET /api/targets says there are planned milestones: only then is the detail worth asking for. */
	hasPlanned: boolean;
	/** The summary's `updatedAt`: the detail is asked again only when it changes. */
	updatedAt: string | null;
}

export interface WorkflowGroup {
	key: string;
	kind: GroupKind;
	name: string;
	/** The members on the surface, in order, the planner left out. */
	members: GroupMember[];
	planner: GroupMember | null;
	/** A program's n; null otherwise. */
	size: number | null;
	/** Members of the group that are archived, over every workflow. */
	archivedCount: number;
	/** A program's numbers 1..n that no workflow carries, archived ones included. */
	missingCount: number;
	/** Whether the group is under Open: it has open work, or it is a Target neither achieved nor abandoned. */
	open: boolean;
	/** A member (or the planner) is not completed: the panel starts expanded. */
	openWork: boolean;
	/** Its most urgent status (STATUS_ORDER) and latest update, over members and planner. */
	status: WorkflowStatus;
	updatedAt: string;
	target: TargetGroupInfo | null;
}

export interface GroupDataOptions {
	archive?: ArchiveFilter;
	/** GET /api/targets, when it has loaded; null or absent builds from the workflows alone. */
	targets?: readonly TargetSummary[] | null;
	/** GET /api/targets/:id of the Targets that were asked for, by id. */
	details?: ReadonlyMap<string, TargetDetail> | null;
	/**
	 * A workflow kept on the surface whatever its archive side: the rail's
	 * selected workflow, which is always there, archived or not.
	 */
	keep?: string | null;
}

const byCreated = (a: Workflow, b: Workflow): number => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
const latest = (dates: readonly string[]): string => dates.reduce((max, d) => (d > max ? d : max), "");
const isOpenStatus = (status: WorkflowStatus): boolean => status !== "completed";

/** The members of a group and its planner, in order. */
export function groupWorkflows(group: Pick<WorkflowGroup, "members" | "planner">): GroupMember[] {
	return group.planner ? [...group.members, group.planner] : group.members;
}

/**
 * Where each workflow sits, by id. Worked out over the whole list given (pass
 * archived workflows too: they count for a program to exist). Every workflow
 * is in exactly one group.
 */
export function classifyWorkflows(workflows: readonly Workflow[]): Map<string, Placement> {
	const placements = new Map<string, Placement>();
	const candidates: { workflow: Workflow; parsed: ParsedWorkflowName; key: string }[] = [];
	const programCount = new Map<string, number>();

	for (const w of workflows) {
		const targetId = workflowTargetId(w);
		const parsed = parseWorkflowName(w.name);
		if (targetId !== null) {
			const target = w.target ?? w.plannerOf;
			const planner = !w.target && Boolean(w.plannerOf);
			const label = planner ? { title: "Planner", detail: null } : memberLabel(w.name, parsed ? parsed.rest : null);
			placements.set(w.id, {
				groupKey: `target:${targetId}`,
				kind: "target",
				groupName: target?.name ?? targetId,
				number: planner ? null : (w.milestoneOrder ?? null),
				title: label.title,
				detail: label.detail,
				planner,
			});
			continue;
		}
		const key = programKey(parsed);
		if (key !== null && parsed) {
			candidates.push({ workflow: w, parsed, key });
			programCount.set(key, (programCount.get(key) ?? 0) + 1);
		}
	}

	// A program's name: the label of its first member (lowest i, then oldest).
	const programName = new Map<string, string>();
	const sorted = candidates.slice().sort((a, b) => a.parsed.index - b.parsed.index || byCreated(a.workflow, b.workflow));
	for (const c of sorted) if (!programName.has(c.key)) programName.set(c.key, c.parsed.label);

	for (const c of candidates) {
		if ((programCount.get(c.key) ?? 0) < 2) continue;
		const label = memberLabel(c.workflow.name, c.parsed.rest);
		placements.set(c.workflow.id, {
			groupKey: c.key,
			kind: "program",
			groupName: programName.get(c.key) ?? c.parsed.label,
			number: c.parsed.index,
			title: label.title,
			detail: label.detail,
			planner: false,
		});
	}

	for (const w of workflows) {
		if (placements.has(w.id)) continue;
		placements.set(w.id, {
			groupKey: `single:${w.id}`,
			kind: "single",
			groupName: w.name,
			number: null,
			title: w.name,
			detail: null,
			planner: false,
		});
	}
	return placements;
}

function compareTargetMembers(a: GroupMember, b: GroupMember): number {
	const pa = a.workflow.milestone?.position ?? Number.POSITIVE_INFINITY;
	const pb = b.workflow.milestone?.position ?? Number.POSITIVE_INFINITY;
	if (pa !== pb) return pa - pb;
	const oa = a.workflow.milestoneOrder ?? Number.POSITIVE_INFINITY;
	const ob = b.workflow.milestoneOrder ?? Number.POSITIVE_INFINITY;
	if (oa !== ob) return oa - ob;
	return byCreated(a.workflow, b.workflow);
}

function compareProgramMembers(a: GroupMember, b: GroupMember): number {
	return (a.number ?? 0) - (b.number ?? 0) || byCreated(a.workflow, b.workflow);
}

type Urgency = { status: WorkflowStatus; updatedAt: string };

/** Most urgent first (STATUS_ORDER), then the latest update, then the key so the order never flickers. */
function compareUrgency(a: Urgency & { key: string }, b: Urgency & { key: string }): number {
	return STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key);
}

/** The same order for single cards (filterAndSort's), the id breaking ties. */
function compareMembersByUrgency(a: GroupMember, b: GroupMember): number {
	const x = a.workflow;
	const y = b.workflow;
	return STATUS_ORDER[x.status] - STATUS_ORDER[y.status] || y.updatedAt.localeCompare(x.updatedAt) || x.id.localeCompare(y.id);
}

function mostUrgent(workflows: readonly Workflow[]): WorkflowStatus {
	let best: WorkflowStatus = "completed";
	for (const w of workflows) if (STATUS_ORDER[w.status] < STATUS_ORDER[best]) best = w.status;
	return best;
}

function milestoneGroups(groupKey: string, members: readonly GroupMember[]): MilestoneGroup[] {
	const byKey = new Map<string, GroupMember[]>();
	for (const m of members) {
		const key = m.workflow.milestone?.id ?? `${groupKey}:none`;
		const list = byKey.get(key);
		if (list) list.push(m);
		else byKey.set(key, [m]);
	}
	const out: MilestoneGroup[] = [];
	for (const [key, list] of byKey) {
		const ref = list[0]?.workflow.milestone ?? null;
		// A card shows its place in the milestone; when the hub gave none, its place in this list.
		const numbered = list.map((m, i) => (m.number === null ? { ...m, number: i + 1 } : m));
		out.push({
			key,
			id: ref?.id ?? null,
			position: ref?.position ?? null,
			title: ref?.title ?? "",
			status: ref?.status ?? null,
			finished: ref?.status === "done" || ref?.status === "skipped",
			members: numbered,
			openWork: list.some((m) => isOpenStatus(m.workflow.status)),
			updatedAt: latest(list.map((m) => m.workflow.updatedAt)),
		});
	}
	return out.sort((a, b) => (a.position ?? Number.POSITIVE_INFINITY) - (b.position ?? Number.POSITIVE_INFINITY));
}

function targetInfo(
	id: string,
	groupKey: string,
	members: readonly GroupMember[],
	summary: TargetSummary | undefined,
	detail: TargetDetail | undefined,
): { info: TargetGroupInfo; members: GroupMember[] } {
	const milestones = milestoneGroups(groupKey, members.slice().sort(compareTargetMembers));
	// The track: GET /api/targets has every milestone; the statuses the 2 s poll
	// brings on each workflow are fresher, so they win for the milestones they cover.
	let statuses: MilestoneStatus[];
	if (summary) {
		statuses = summary.milestoneStatuses.slice();
		for (const m of milestones) {
			if (m.position !== null && m.status !== null && m.position >= 1 && m.position <= statuses.length) {
				statuses[m.position - 1] = m.status;
			}
		}
	} else {
		statuses = milestones.flatMap((m) => (m.status === null ? [] : [m.status]));
	}
	const progress = targetProgress({ milestoneStatuses: statuses, currentMilestone: null, status: summary?.status ?? "active" });

	let next: TargetGroupInfo["next"] = null;
	let morePlanned = 0;
	// A detail is only as current as the Target it was read from: once the
	// summary says the Target changed (a planned milestone removed, say), the
	// old detail is dropped; a new one is asked for when there is still
	// something planned (`targetDetailRequests`).
	const currentDetail = detail && summary && detail.updatedAt === summary.updatedAt ? detail : undefined;
	if (currentDetail) {
		const withWorkflows = new Set(milestones.map((m) => m.id));
		const planned = currentDetail.milestones
			.filter((m) => m.status === "planned" && m.workflows.length === 0 && !withWorkflows.has(m.id))
			.sort((a, b) => a.position - b.position);
		const first = planned[0];
		if (first) {
			next = { position: first.position, title: first.title };
			morePlanned = planned.length - 1;
		}
	}

	const info: TargetGroupInfo = {
		id,
		status: summary?.status ?? null,
		plannerPaused: summary?.plannerPaused ?? false,
		track: progress.segments,
		done: progress.done,
		total: progress.total,
		milestones: milestones.filter((m) => !m.finished),
		// Latest first: the one whose last workflow was updated most recently, then the later position.
		finishedMilestones: milestones
			.filter((m) => m.finished)
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || (b.position ?? 0) - (a.position ?? 0)),
		next,
		morePlanned,
		hasPlanned: summary ? summary.milestoneStatuses.includes("planned") : false,
		updatedAt: summary?.updatedAt ?? null,
	};
	return { info, members: milestones.flatMap((m) => m.members) };
}

/**
 * The groups on one side of the archive. Membership is worked out over every
 * workflow given; only the members on that side are in `members`. A group with
 * no member on that side is not returned. Ordered by most urgent status, then
 * latest update.
 */
export function buildGroups(workflows: readonly Workflow[], options: GroupDataOptions = {}): WorkflowGroup[] {
	const archive = options.archive ?? "active";
	const placements = classifyWorkflows(workflows);
	const summaries = new Map((options.targets ?? []).map((t) => [t.id, t]));
	const details = options.details ?? null;

	const archivedCount = new Map<string, number>();
	const numbersPresent = new Map<string, Set<number>>();
	for (const w of workflows) {
		const p = placements.get(w.id);
		if (!p) continue;
		if (isArchived(w)) archivedCount.set(p.groupKey, (archivedCount.get(p.groupKey) ?? 0) + 1);
		if (p.kind === "program" && p.number !== null) {
			const set = numbersPresent.get(p.groupKey) ?? new Set<number>();
			set.add(p.number);
			numbersPresent.set(p.groupKey, set);
		}
	}

	const buckets = new Map<string, { placement: Placement; members: GroupMember[]; planner: GroupMember | null }>();
	const surface = scopeByArchive([...workflows], archive);
	const kept = options.keep ? workflows.find((w) => w.id === options.keep) : undefined;
	if (kept && !surface.includes(kept)) surface.push(kept);
	for (const w of surface) {
		const p = placements.get(w.id);
		if (!p) continue;
		const member: GroupMember = { workflow: w, number: p.number, title: p.title, detail: p.detail, planner: p.planner };
		const bucket = buckets.get(p.groupKey) ?? { placement: p, members: [], planner: null };
		if (p.planner) bucket.planner = member;
		else bucket.members.push(member);
		buckets.set(p.groupKey, bucket);
	}

	const groups: WorkflowGroup[] = [];
	for (const [key, { placement, members, planner }] of buckets) {
		let ordered: GroupMember[];
		let target: TargetGroupInfo | null = null;
		let size: number | null = null;
		if (placement.kind === "target") {
			const id = key.slice("target:".length);
			const built = targetInfo(id, key, members, summaries.get(id), details?.get(id));
			ordered = built.members;
			target = built.info;
		} else if (placement.kind === "program") {
			ordered = members.slice().sort(compareProgramMembers);
			size = Number(key.slice(key.lastIndexOf("/") + 1));
		} else {
			ordered = members;
		}
		const every = [...ordered, ...(planner ? [planner] : [])].map((m) => m.workflow);
		const openWork = every.some((w) => isOpenStatus(w.status));
		const targetStillGoing = target !== null && target.status !== null && target.status !== "achieved" && target.status !== "abandoned";
		groups.push({
			key,
			kind: placement.kind,
			name: placement.groupName,
			members: ordered,
			planner,
			size,
			archivedCount: archivedCount.get(key) ?? 0,
			missingCount: size === null ? 0 : Math.max(0, size - (numbersPresent.get(key)?.size ?? 0)),
			// With "Show: Archived" everything is finished work, a failed one too.
			open: archive === "active" && (openWork || targetStillGoing),
			openWork,
			status: mostUrgent(every),
			updatedAt: latest(every.map((w) => w.updatedAt)),
			target,
		});
	}
	return groups.sort(compareUrgency);
}

// --- Matching (the page and the rail under a search or a filter) -----------

/**
 * Whether a narrowing other than the archive side is on. The archive side
 * decides which workflows exist on a surface; everything else is a match.
 */
export function hasMatchFilter(state: WorkflowFilterState): boolean {
	return (
		state.query.trim() !== "" ||
		state.status !== "all" ||
		state.origin !== "all" ||
		state.schedule !== "all" ||
		state.target !== TARGET_FILTER_ALL
	);
}

/**
 * The ids of the workflows that match the active filters, or null when none is
 * on. The search looks at the workflow's name, its agent's name and its
 * group's name: when the group's name matches, all its members do.
 */
export function matchingWorkflowIds(groups: readonly WorkflowGroup[], state: WorkflowFilterState): Set<string> | null {
	if (!hasMatchFilter(state)) return null;
	const q = state.query.trim().toLowerCase();
	const surface = groups.flatMap((g) => groupWorkflows(g).map((m) => m.workflow));
	const scheduleOk = new Set(filterBySchedule(surface, state.schedule).map((w) => w.id));
	const ids = new Set<string>();
	for (const g of groups) {
		const groupHit = q !== "" && g.name.toLowerCase().includes(q);
		for (const { workflow: w } of groupWorkflows(g)) {
			if (state.status !== "all" && w.status !== state.status) continue;
			if (state.origin !== "all" && w.origin !== state.origin) continue;
			if (!scheduleOk.has(w.id)) continue;
			if (!matchesTarget(w, state.target)) continue;
			if (q !== "" && !groupHit && !w.name.toLowerCase().includes(q) && !w.agentName.toLowerCase().includes(q)) continue;
			ids.add(w.id);
		}
	}
	return ids;
}

/**
 * The grouped views' search beside a workflow's name and agent: its group's
 * name (a Target's, a program's label). The filter counts of the rail and of
 * the Grouped page pass it to `countFilterOptions`, so a search that shows a
 * group by its name also counts its workflows.
 */
export function groupNameMatcher(workflows: readonly Workflow[]): QueryMatcher {
	const placements = classifyWorkflows(workflows);
	return (workflow, q) => (placements.get(workflow.id)?.groupName ?? workflow.name).toLowerCase().includes(q);
}

/** A group as the page shows it under the filters. */
export interface GroupMatch {
	group: WorkflowGroup;
	/** The members that match; null when no filter is on (nothing is dimmed). */
	matched: ReadonlySet<string> | null;
	/** A filter is on and a member matches: the panel is expanded while the filter stays. */
	forceExpanded: boolean;
	/** A finished milestone holds a match: it unfolds while the filter stays. */
	finishedHasMatch: boolean;
}

export interface GroupedPage {
	/** Target and program panels with open work, the most urgent first. */
	open: GroupMatch[];
	/** Open single workflows, the most urgent first. */
	openSingles: GroupMatch[];
	/** Finished groups and single workflows, latest first. */
	finished: GroupMatch[];
	/** Groups per kind under every other filter (the kind filter left out); `all` is their sum. */
	kindCounts: Record<KindFilter, number>;
	filtered: boolean;
}

/** Whether a card is dimmed: a filter is on and this workflow does not match it. */
export function isDimmed(match: Pick<GroupMatch, "matched">, workflowId: string): boolean {
	return match.matched !== null && !match.matched.has(workflowId);
}

/**
 * The Grouped page: which groups show, in which section and order. A group
 * shows when one of its members matches, and keeps all of them; a single
 * workflow shows only when it matches.
 */
export function groupedPage(groups: readonly WorkflowGroup[], state: WorkflowFilterState, kind: KindFilter = "all"): GroupedPage {
	const matched = matchingWorkflowIds(groups, state);
	const kindCounts: Record<KindFilter, number> = { all: 0, target: 0, program: 0, single: 0 };
	const open: GroupMatch[] = [];
	const openSingles: GroupMatch[] = [];
	const finished: GroupMatch[] = [];
	for (const group of groups) {
		const hit = matched === null || groupWorkflows(group).some((m) => matched.has(m.workflow.id));
		if (!hit) continue;
		kindCounts[group.kind]++;
		kindCounts.all++;
		if (kind !== "all" && group.kind !== kind) continue;
		const finishedMilestones = group.target?.finishedMilestones ?? [];
		const match: GroupMatch = {
			group,
			matched,
			forceExpanded: matched !== null && group.kind !== "single",
			finishedHasMatch: matched !== null && finishedMilestones.some((ms) => ms.members.some((m) => matched.has(m.workflow.id))),
		};
		if (!group.open) finished.push(match);
		else if (group.kind === "single") openSingles.push(match);
		else open.push(match);
	}
	finished.sort((a, b) => b.group.updatedAt.localeCompare(a.group.updatedAt) || a.group.key.localeCompare(b.group.key));
	return { open, openSingles, finished, kindCounts, filtered: matched !== null };
}

// --- The rail ----------------------------------------------------------------

export interface RailSection {
	key: string;
	kind: GroupKind;
	/** The group it comes from; null for the one "Single" section. */
	groupKey: string | null;
	/** The Target or program name; "Single" for the single workflows. */
	name: string;
	/** For a Target's section, its milestone (null for a section with only the Target's name). */
	milestone: { position: number; title: string } | null;
	/** "Target · <name> · M<n>", "Program · <name>", "Single". */
	label: string;
	members: GroupMember[];
	status: WorkflowStatus;
	updatedAt: string;
}

export interface RailView {
	sections: RailSection[];
	/** Workflows on this side of the archive the rail leaves out ("N more in All workflows"); 0 under a filter. */
	leftOut: number;
	/** A search or a filter (the Archived side included) is on: the rail looks through everything. */
	filtered: boolean;
}

/** The rail's line over a section. */
export function railSectionLabel(kind: GroupKind, name: string, milestonePosition: number | null): string {
	if (kind === "single") return "Single";
	if (kind === "program") return `Program · ${name}`;
	return milestonePosition === null ? `Target · ${name}` : `Target · ${name} · M${milestonePosition}`;
}

function section(
	key: string,
	kind: GroupKind,
	groupKey: string | null,
	name: string,
	milestone: RailSection["milestone"],
	members: GroupMember[],
): RailSection {
	const workflows = members.map((m) => m.workflow);
	return {
		key,
		kind,
		groupKey,
		name,
		milestone,
		label: railSectionLabel(kind, name, milestone?.position ?? null),
		members,
		status: mostUrgent(workflows),
		updatedAt: latest(workflows.map((w) => w.updatedAt)),
	};
}

/**
 * The rail. Build `groups` with the rail's own archive side.
 *
 * With no search and no filter it shows only what needs the operator: Target
 * milestones and programs with open work (all their members), single
 * workflows with open work, the planner while it is open, and what finished in
 * the last 24 hours (a milestone's or program's last update). The selected
 * workflow is always there, with its milestone or program. With a search or a
 * filter it looks through everything and shows the matching workflows only.
 * Sections: one per Target milestone or program, and one "Single" for the rest,
 * the most urgent first, then the latest update.
 */
export function railView(
	groups: readonly WorkflowGroup[],
	state: WorkflowFilterState,
	options: { now: number | Date; selectedId: string | null },
): RailView {
	const now = typeof options.now === "number" ? options.now : options.now.getTime();
	const filtered = hasMatchFilter(state) || state.archive === "archived";
	const matched = matchingWorkflowIds(groups, state);
	const recent = (updatedAt: string): boolean => {
		const t = Date.parse(updatedAt);
		return Number.isFinite(t) && t >= now - RAIL_RECENT_MS;
	};
	const has = (members: readonly GroupMember[], id: string | null): boolean => id !== null && members.some((m) => m.workflow.id === id);
	/** Default mode: the whole unit or nothing. Filtered: its matching members. */
	const pick = (members: GroupMember[], keep: boolean): GroupMember[] => {
		if (filtered) return matched === null ? members : members.filter((m) => matched.has(m.workflow.id));
		return keep ? members : [];
	};

	const sections: RailSection[] = [];
	const singles: GroupMember[] = [];
	for (const g of groups) {
		if (g.kind === "single") {
			const m = g.members[0];
			if (!m) continue;
			const keep = isOpenStatus(m.workflow.status) || recent(m.workflow.updatedAt) || m.workflow.id === options.selectedId;
			singles.push(...pick([m], keep));
		} else if (g.kind === "program") {
			const updatedAt = latest(g.members.map((m) => m.workflow.updatedAt));
			const keep = g.members.some((m) => isOpenStatus(m.workflow.status)) || recent(updatedAt) || has(g.members, options.selectedId);
			const members = pick(g.members, keep);
			if (members.length > 0) sections.push(section(g.key, "program", g.key, g.name, null, members));
		} else if (g.target) {
			// Each section, and whether its milestone is still going (where the planner may sit).
			const mine: { section: RailSection; going: boolean }[] = [];
			const units = [
				...g.target.milestones.map((ms) => ({ ms, going: true })),
				...g.target.finishedMilestones.map((ms) => ({ ms, going: false })),
			];
			for (const { ms, going } of units) {
				const keep = ms.openWork || recent(ms.updatedAt) || has(ms.members, options.selectedId);
				const members = pick(ms.members, keep);
				if (members.length === 0) continue;
				const milestone = ms.position === null ? null : { position: ms.position, title: ms.title };
				mine.push({ section: section(`${g.key}:${ms.key}`, "target", g.key, g.name, milestone, members), going: going && milestone !== null });
			}
			const planner = g.planner;
			if (planner) {
				const w = planner.workflow;
				const keep = isOpenStatus(w.status) || recent(w.updatedAt) || w.id === options.selectedId;
				if (pick([planner], keep).length > 0) {
					// Last in the Target's current section (its first milestone still going), or a section of its own.
					const current = mine.find((entry) => entry.going);
					if (current) {
						const s = current.section;
						current.section = section(s.key, "target", g.key, g.name, s.milestone, [...s.members, planner]);
					} else {
						mine.push({ section: section(`${g.key}:planner`, "target", g.key, g.name, null, [planner]), going: false });
					}
				}
			}
			sections.push(...mine.map((entry) => entry.section));
		}
	}
	if (singles.length > 0) {
		const ordered = singles.slice().sort(compareMembersByUrgency);
		sections.push(section("single", "single", null, "Single", null, ordered));
	}
	sections.sort(compareUrgency);

	const total = groups.reduce((n, g) => n + groupWorkflows(g).length, 0);
	const shown = sections.reduce((n, s) => n + s.members.length, 0);
	return { sections, leftOut: filtered ? 0 : Math.max(0, total - shown), filtered };
}

// --- Small labels and choices both views share ------------------------------

/** The rail's last tile: "N more in All workflows". */
export function railMoreLabel(leftOut: number): string {
	return `${leftOut} more in All workflows`;
}


/** How many workflows are in each status, the most urgent first. */
export function statusTally(members: readonly GroupMember[]): { status: WorkflowStatus; count: number }[] {
	const counts = new Map<WorkflowStatus, number>();
	for (const m of members) counts.set(m.workflow.status, (counts.get(m.workflow.status) ?? 0) + 1);
	return [...counts.entries()]
		.map(([status, count]) => ({ status, count }))
		.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
}

/** A panel header's size: "x of y milestones", "k workflows" or "k of n workflows" when some are missing. */
export function groupSizeLabel(group: Pick<WorkflowGroup, "kind" | "members" | "size" | "target" | "missingCount">): string {
	if (group.kind === "target" && group.target) {
		const { done, total } = group.target;
		return total === 0 ? "No milestones yet" : `${done} of ${total} milestone${total === 1 ? "" : "s"}`;
	}
	const k = group.members.length;
	const n = group.size;
	if (group.kind === "program" && n !== null && k < n) return `${k} of ${n} workflows`;
	// As many workflows as n, but a number repeated (a clone) and another one nowhere.
	if (group.kind === "program" && group.missingCount > 0) return `${k} workflows · ${group.missingCount} missing`;
	return `${k} workflow${k === 1 ? "" : "s"}`;
}

/** The "m archived" note of a panel header, or null when none is. */
export function archivedLabel(group: Pick<WorkflowGroup, "archivedCount">): string | null {
	return group.archivedCount > 0 ? `${group.archivedCount} archived` : null;
}

/** A finished line's hint: the modules in order (program), the milestones (Target), the folder (single). */
export function finishedHint(group: Pick<WorkflowGroup, "kind" | "members" | "target">): string {
	if (group.kind === "program") return [...new Set(group.members.map((m) => m.title))].join(" → ");
	if (group.kind === "target" && group.target) {
		const { done, total } = group.target;
		if (total === 0) return "No milestones";
		return done === total ? `${total} milestone${total === 1 ? "" : "s"}` : `${done} of ${total} milestones`;
	}
	return prettyPath(group.members[0]?.workflow.workdir ?? null);
}

/** "k completed" on a finished line. */
export function completedCount(group: Pick<WorkflowGroup, "members" | "planner">): number {
	return groupWorkflows(group).filter((m) => m.workflow.status === "completed").length;
}

/** The link that unfolds a Target's done milestones: "Show k finished milestones · w workflows". */
export function finishedMilestonesLabel(target: Pick<TargetGroupInfo, "finishedMilestones">, shown: boolean): string | null {
	const k = target.finishedMilestones.length;
	if (k === 0) return null;
	const w = target.finishedMilestones.reduce((n, ms) => n + ms.members.length, 0);
	return `${shown ? "Hide" : "Show"} ${k} finished milestone${k === 1 ? "" : "s"} · ${w} workflow${w === 1 ? "" : "s"}`;
}

/** "Next: M<n> title · k more planned", or null without a planned milestone (or before the detail loads). */
export function nextMilestoneLabel(target: Pick<TargetGroupInfo, "next" | "morePlanned">): string | null {
	if (!target.next) return null;
	const more = target.morePlanned > 0 ? ` · ${target.morePlanned} more planned` : "";
	return `Next: M${target.next.position} ${target.next.title}${more}`;
}

/** The button under the Finished list: "Show 20 more of N" (N still hidden), or null when all show. */
export function showMoreLabel(total: number, shown: number): string | null {
	const hidden = total - shown;
	if (hidden <= 0) return null;
	return `Show ${Math.min(FINISHED_STEP, hidden)} more of ${hidden}`;
}

/** Grouped unless "flat" was stored: a missing or unknown value means Grouped. */
export function parseWorkflowsView(value: string | null | undefined): WorkflowsView {
	return value === "flat" ? "flat" : "grouped";
}

type StorageSource<K extends keyof Storage> =
	| Pick<Storage, K>
	| (() => Pick<Storage, K> | null | undefined)
	| null
	| undefined;

/** The storage itself, or what a getter gives: `window.localStorage` can throw on access alone. */
function resolveStorage<K extends keyof Storage>(source: StorageSource<K>): Pick<Storage, K> | null | undefined {
	return typeof source === "function" ? source() : source;
}

/**
 * The stored Grouped / Flat choice. A storage that throws (private mode,
 * blocked cookies; reading `window.localStorage` itself can throw, so pass a
 * getter) means Grouped.
 */
export function readWorkflowsView(storage: StorageSource<"getItem">): WorkflowsView {
	try {
		return parseWorkflowsView(resolveStorage(storage)?.getItem(WORKFLOWS_VIEW_KEY));
	} catch {
		return "grouped";
	}
}

/** Remembers the choice; a storage that throws is ignored (the choice lasts while the page is open). */
export function writeWorkflowsView(storage: StorageSource<"setItem">, view: WorkflowsView): void {
	try {
		resolveStorage(storage)?.setItem(WORKFLOWS_VIEW_KEY, view);
	} catch {
		// nothing to do: Grouped is the default on the next visit
	}
}

// --- When the Grouped page asks for the Target data -------------------------

/** GET /api/targets is asked at most this often, and only by the Grouped page. */
export const TARGETS_REFRESH_MS = 10_000;

/**
 * Whether the page should be asking for GET /api/targets: only while it is
 * Grouped, visible (not a background tab) and shows a Target group. The page
 * being open is implied: the request lives with it. The rail never asks.
 */
export function shouldAskForTargets(input: { view: WorkflowsView; visible: boolean; hasTargetGroup: boolean }): boolean {
	return input.view === "grouped" && input.visible && input.hasTargetGroup;
}

/** How long to wait before the next GET /api/targets: 0 when it was never asked or 10 s have passed. */
export function nextTargetsFetchIn(lastAskedAt: number | null, now: number): number {
	if (lastAskedAt === null) return 0;
	return Math.max(0, lastAskedAt + TARGETS_REFRESH_MS - now);
}

/** The detail requests not asked yet for that Target's `updatedAt` (`asked`: id → the `updatedAt` last asked). */
export function pendingDetailRequests(
	requests: readonly { id: string; updatedAt: string }[],
	asked: ReadonlyMap<string, string>,
): { id: string; updatedAt: string }[] {
	return requests.filter((r) => asked.get(r.id) !== r.updatedAt);
}

// --- Which panels are expanded ------------------------------------------------

/**
 * What the operator unfolded or folded, kept while the page is open. `chosen`
 * holds the choices made with no filter on; `filtered` the ones made under a
 * filter, dropped when the filter changes, so clearing a filter gives the
 * panels back as they were. `defaults` remembers which groups started
 * expanded (a group with open work): a default only ever turns on, so a poll
 * that finishes a group's last workflow never closes its panel.
 */
export interface ExpansionState {
	chosen: ReadonlyMap<string, boolean>;
	filtered: ReadonlyMap<string, boolean>;
	defaults: ReadonlyMap<string, boolean>;
}

export const EMPTY_EXPANSION: ExpansionState = { chosen: new Map(), filtered: new Map(), defaults: new Map() };

/** The key of a Target's "finished milestones" fold in the expansion maps. */
const pastKey = (groupKey: string): string => `past:${groupKey}`;

/** `state` with the groups that now have open work remembered as expanded by default (the same object when nothing changed). */
export function withExpansionDefaults(state: ExpansionState, groups: readonly WorkflowGroup[]): ExpansionState {
	let next: Map<string, boolean> | null = null;
	for (const g of groups) {
		if (!(g.open && g.openWork) || state.defaults.get(g.key) === true) continue;
		next ??= new Map(state.defaults);
		next.set(g.key, true);
	}
	return next ? { ...state, defaults: next } : state;
}

/** Whether a group's panel (or finished line) is unfolded. Under a filter, a group with a match is, unless folded then. */
export function isGroupExpanded(match: Pick<GroupMatch, "group" | "matched" | "forceExpanded">, state: ExpansionState): boolean {
	const key = match.group.key;
	if (match.matched !== null) return state.filtered.get(key) ?? match.forceExpanded;
	return state.chosen.get(key) ?? state.defaults.get(key) ?? false;
}

/**
 * Whether a Target's finished milestones are unfolded: by the operator, under a
 * filter that matches one of them, or when no milestone is still going (there
 * is nothing else to show, so the group does not take a second click).
 */
export function areFinishedMilestonesShown(match: Pick<GroupMatch, "group" | "matched" | "finishedHasMatch">, state: ExpansionState): boolean {
	const key = pastKey(match.group.key);
	if (match.matched !== null) return state.filtered.get(key) ?? match.finishedHasMatch;
	return state.chosen.get(key) ?? match.group.target?.milestones.length === 0;
}

function choose(state: ExpansionState, key: string, value: boolean, filterOn: boolean): ExpansionState {
	const map = new Map(filterOn ? state.filtered : state.chosen);
	map.set(key, value);
	return filterOn ? { ...state, filtered: map } : { ...state, chosen: map };
}

/** `state` after the operator unfolds or folds a group. */
export function toggleGroupExpansion(state: ExpansionState, match: Pick<GroupMatch, "group" | "matched" | "forceExpanded">): ExpansionState {
	return choose(state, match.group.key, !isGroupExpanded(match, state), match.matched !== null);
}

/** `state` after the operator unfolds or folds a Target's finished milestones. */
export function toggleFinishedMilestones(
	state: ExpansionState,
	match: Pick<GroupMatch, "group" | "matched" | "finishedHasMatch">,
): ExpansionState {
	return choose(state, pastKey(match.group.key), !areFinishedMilestonesShown(match, state), match.matched !== null);
}

/** `state` once the filters changed: the choices made under the old filter are dropped. */
export function withFilterChoicesCleared(state: ExpansionState): ExpansionState {
	return state.filtered.size === 0 ? state : { ...state, filtered: new Map() };
}

/** Whether a surface has a Target group (only then is GET /api/targets worth asking for). */
export function hasTargetGroup(groups: readonly Pick<WorkflowGroup, "kind">[]): boolean {
	return groups.some((g) => g.kind === "target");
}

/**
 * The Targets whose detail the page needs: expanded, with planned milestones.
 * `updatedAt` is the summary's, so the detail is asked again only when it changes.
 */
export function targetDetailRequests(
	groups: readonly Pick<WorkflowGroup, "key" | "target">[],
	expanded: ReadonlySet<string>,
): { id: string; updatedAt: string }[] {
	const out: { id: string; updatedAt: string }[] = [];
	for (const g of groups) {
		if (!g.target || !expanded.has(g.key) || !g.target.hasPlanned || g.target.updatedAt === null) continue;
		out.push({ id: g.target.id, updatedAt: g.target.updatedAt });
	}
	return out;
}

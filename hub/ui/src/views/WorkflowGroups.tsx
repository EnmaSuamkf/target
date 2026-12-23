import { Fragment, type RefObject, useEffect, useId, useLayoutEffect, useRef } from "react";
import type { WorkflowStatus } from "../api/types.ts";
import { Badge } from "../components/Badge.tsx";
import type { GroupedWorkflowsModel } from "../hooks/useGroupedWorkflows.ts";
import { relativeTime } from "../lib/format.ts";
import { statusLabel } from "../lib/statusLabel.ts";
import {
	archivedLabel,
	completedCount,
	finishedHint,
	finishedMilestonesLabel,
	type GroupKind,
	type GroupMatch,
	type GroupMember,
	groupSizeLabel,
	groupWorkflows,
	isDimmed,
	type KindFilter,
	type MilestoneGroup,
	nextMilestoneLabel,
	type RailView,
	railMoreLabel,
	showMoreLabel,
	statusTally,
	type WorkflowsView,
} from "../lib/workflowGroups.ts";
import styles from "./WorkflowGroups.module.css";

/**
 * The Grouped "All workflows" page (B2): Open panels (one per Target or
 * program with open work), Open single workflows, then Finished lines, plus the
 * Grouped / Flat switch and the kind filter. What shows and in which order is
 * decided by lib/workflowGroups.ts; these components only draw it. The cards
 * themselves come from the page (`renderCard`), so a workflow looks the same
 * here, in Flat and in the rail.
 */

/** Draws one workflow's card: numbered inside a Target or program, dimmed when a filter leaves it out. */
export type RenderCard = (member: GroupMember, kind: GroupKind, dimmed: boolean) => React.JSX.Element;

const KIND_WORD: Record<GroupKind, string> = { target: "Target", program: "Program", single: "Single" };

/** The kinds are told apart by icon and word, never by colour alone. */
export function KindIcon({ kind, size = 14 }: { kind: GroupKind; size?: number }): React.JSX.Element {
	const common = {
		width: size,
		height: size,
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: 2,
		"aria-hidden": true,
		className: styles.kindIcon,
	} as const;
	if (kind === "target") {
		return (
			<svg {...common}>
				<circle cx="12" cy="12" r="9" />
				<circle cx="12" cy="12" r="4.5" />
				<circle cx="12" cy="12" r="1" fill="currentColor" />
			</svg>
		);
	}
	if (kind === "program") {
		return (
			<svg {...common} strokeLinejoin="round">
				<path d="M12 3 3 8l9 5 9-5zM3 12.5l9 5 9-5M3 17l9 5 9-5" />
			</svg>
		);
	}
	return (
		<svg {...common}>
			<rect x="5" y="5" width="14" height="14" rx="3" />
		</svg>
	);
}

/** "◎ Target", "≋ Program", "▢ Single". */
export function KindLabel({ kind }: { kind: GroupKind }): React.JSX.Element {
	return (
		<span className={`${styles.kind} ${styles[`kind_${kind}`] ?? ""}`} data-kind={kind}>
			<KindIcon kind={kind} />
			{KIND_WORD[kind]}
		</span>
	);
}

function Chevron(): React.JSX.Element {
	return (
		<svg className={styles.chevron} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
			<path d="m9 6 6 6-6 6" />
		</svg>
	);
}

/** The Grouped / Flat switch in the page header. */
export function ViewSwitch({ value, onChange }: { value: WorkflowsView; onChange: (view: WorkflowsView) => void }): React.JSX.Element {
	return (
		<div className={styles.viewSwitch} role="group" aria-label="View" data-workflows-view={value}>
			<button type="button" aria-pressed={value === "grouped"} onClick={() => onChange("grouped")} data-view-option="grouped">
				Grouped
			</button>
			<button type="button" aria-pressed={value === "flat"} onClick={() => onChange("flat")} data-view-option="flat">
				Flat
			</button>
		</div>
	);
}

const KIND_OPTIONS: { value: KindFilter; label: string }[] = [
	{ value: "all", label: "Everything" },
	{ value: "target", label: "Targets" },
	{ value: "program", label: "Programs" },
	{ value: "single", label: "Single workflows" },
];

/** Everything / Targets / Programs / Single workflows, each with its number of groups under the other filters. */
export function KindFilterBar({
	value,
	counts,
	onChange,
}: {
	value: KindFilter;
	counts: Record<KindFilter, number>;
	onChange: (kind: KindFilter) => void;
}): React.JSX.Element {
	return (
		<div className={styles.kindBar} role="group" aria-label="Show groups of kind" data-kind-filter>
			{KIND_OPTIONS.map((option) => (
				<button
					key={option.value}
					type="button"
					className={`${styles.kindTab} ${value === option.value ? styles.kindTabSelected : ""}`}
					aria-pressed={value === option.value}
					onClick={() => onChange(option.value)}
					data-kind-option={option.value}
				>
					{option.value !== "all" && <KindIcon kind={option.value} size={13} />}
					{option.label}
					<span className={styles.kindCount}>{counts[option.value]}</span>
				</button>
			))}
		</div>
	);
}

/** Whether the Grouped page has nothing to show (the page then renders today's empty state). */
export function groupedPageIsEmpty(model: Pick<GroupedWorkflowsModel, "page">): boolean {
	const { open, openSingles, finished } = model.page;
	return open.length === 0 && openSingles.length === 0 && finished.length === 0;
}

/** The three sections of the Grouped page. `data-workflow-list` keeps the focus shortcut working here. */
export function GroupedWorkflows({ model, renderCard, onSelect }: { model: GroupedWorkflowsModel; renderCard: RenderCard; onSelect: (id: string) => void }): React.JSX.Element {
	const { page, finishedShown } = model;
	const more = showMoreLabel(page.finished.length, finishedShown);
	const rootRef = useRef<HTMLDivElement | null>(null);
	useKeepFocus(rootRef);
	return (
		<div ref={rootRef} className={styles.grouped} data-workflow-list data-workflow-groups>
			{page.open.length > 0 && (
				<section className={styles.section} aria-label="Open" data-section="open">
					<h3 className={styles.sectionTitle}>Open</h3>
					{page.open.map((match) => (
						<GroupPanel key={match.group.key} match={match} model={model} renderCard={renderCard} />
					))}
				</section>
			)}

			{page.openSingles.length > 0 && (
				<section className={styles.section} aria-label="Open single workflows" data-section="singles">
					<h3 className={styles.sectionTitle}>Open single workflows</h3>
					<div className={styles.grid}>
						{page.openSingles.map((match) => {
							const member = match.group.members[0];
							return member ? (
								<div key={match.group.key} className={styles.cell}>
									{renderCard(member, "single", isDimmed(match, member.workflow.id))}
								</div>
							) : null;
						})}
					</div>
				</section>
			)}

			{page.finished.length > 0 && (
				<section className={styles.section} aria-label="Finished" data-section="finished">
					<h3 className={styles.sectionTitle}>
						Finished <span className={styles.sectionCount}>{page.finished.length}</span>
					</h3>
					<div className={styles.rows}>
						{page.finished.slice(0, finishedShown).map((match) => (
							<FinishedLine key={match.group.key} match={match} model={model} renderCard={renderCard} onSelect={onSelect} />
						))}
					</div>
					{more && (
						<button type="button" className={styles.link} onClick={model.showMoreFinished} data-show-more>
							{more}
						</button>
					)}
				</section>
			)}
		</div>
	);
}

/**
 * What has the keyboard focus inside the grouped view, as something that
 * survives a re-render: a group's header (`group:<key>`) or a workflow, as a
 * card or a single finished line (`workflow:<id>`).
 */
function focusKeyOf(el: EventTarget | null): string | null {
	if (!(el instanceof HTMLElement)) return null;
	const workflowId = el.getAttribute("data-workflow-id");
	if (workflowId) return `workflow:${workflowId}`;
	const group = el.hasAttribute("data-group-toggle") ? el.closest("[data-group-key]") : null;
	return group ? `group:${group.getAttribute("data-group-key")}` : null;
}

function findFocusKey(root: HTMLElement, key: string): HTMLElement | null {
	if (key.startsWith("workflow:")) {
		const id = key.slice("workflow:".length);
		return [...root.querySelectorAll<HTMLElement>("[data-workflow-id]")].find((el) => el.getAttribute("data-workflow-id") === id) ?? null;
	}
	const groupKey = key.slice("group:".length);
	const group = [...root.querySelectorAll<HTMLElement>("[data-group-key]")].find((el) => el.getAttribute("data-group-key") === groupKey);
	return group?.querySelector<HTMLElement>("[data-group-toggle]") ?? null;
}

/**
 * A poll never takes the focus away. When a group moves between sections
 * (its last open workflow completes: Open → Finished, or back), React mounts
 * its header and cards anew in the other section and the focused element is
 * gone; this puts the focus on the same group's header or the same workflow
 * where it now is. Only when the focus was lost that way: moving it on with
 * the keyboard or a click forgets it.
 */
function useKeepFocus(rootRef: RefObject<HTMLDivElement | null>): void {
	const last = useRef<string | null>(null);
	useEffect(() => {
		const root = rootRef.current;
		if (!root) return;
		const onFocusIn = (ev: FocusEvent): void => {
			last.current = focusKeyOf(ev.target);
		};
		const onFocusOut = (ev: FocusEvent): void => {
			if (ev.relatedTarget) last.current = null; // moved on, on purpose
		};
		const onPointerDown = (): void => {
			last.current = null; // a click decides where the focus goes
		};
		root.addEventListener("focusin", onFocusIn);
		root.addEventListener("focusout", onFocusOut);
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			root.removeEventListener("focusin", onFocusIn);
			root.removeEventListener("focusout", onFocusOut);
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [rootRef]);
	useLayoutEffect(() => {
		const root = rootRef.current;
		const key = last.current;
		if (!root || !key) return;
		const active = document.activeElement;
		if (active && active !== document.body) return; // the focus is somewhere: leave it
		findFocusKey(root, key)?.focus({ preventScroll: true });
	});
}

/** A track: one segment per milestone (Target) or per workflow (program). */
function Track({ segments, label }: { segments: readonly string[]; label: string }): React.JSX.Element | null {
	if (segments.length === 0) return null;
	return (
		<span className={styles.track} role="img" aria-label={label} title={label}>
			{/* A segment's place is its identity: the track never reorders. */}
			{segments.map((status, i) => (
				<i key={i} data-s={status} />
			))}
		</span>
	);
}

function StatusCounts({ statuses }: { statuses: { status: WorkflowStatus; count: number }[] }): React.JSX.Element {
	return (
		<>
			{statuses.map(({ status, count }) => (
				<Badge key={status} status={status} label={`${count} ${statusLabel(status)}`} />
			))}
		</>
	);
}

/** An Open panel: a header button that unfolds the body, and the body. */
function GroupPanel({ match, model, renderCard }: { match: GroupMatch; model: GroupedWorkflowsModel; renderCard: RenderCard }): React.JSX.Element {
	const { group } = match;
	const expanded = model.isExpanded(match);
	const bodyId = useId();
	const target = group.target;
	const sizeLabel = groupSizeLabel(group);
	const archived = archivedLabel(group);
	const segments = target ? target.track : group.members.map((m) => m.workflow.status);
	return (
		<div className={`${styles.panel} ${group.kind === "target" ? styles.panelTarget : ""}`} data-group={group.kind} data-group-key={group.key}>
			<button
				type="button"
				className={styles.panelHead}
				aria-expanded={expanded}
				aria-controls={expanded ? bodyId : undefined}
				onClick={() => model.toggle(match)}
				data-group-toggle
			>
				<KindLabel kind={group.kind} />
				<span className={styles.panelName} title={group.name}>
					{group.name}
				</span>
				<span className={styles.panelStatus}>
					<StatusCounts statuses={statusTally(group.members)} />
					<Chevron />
				</span>
				<span className={styles.panelSub}>
					<Track segments={segments} label={sizeLabel} />
					<span>{sizeLabel}</span>
					{archived && <span data-archived-count>{archived}</span>}
					{target && group.planner && (
						<span>
							Planner: {statusLabel(group.planner.workflow.status)}
							{target.plannerPaused ? ", paused" : ""}
						</span>
					)}
					<span title={new Date(group.updatedAt).toLocaleString()}>{relativeTime(group.updatedAt)}</span>
				</span>
			</button>
			{expanded && (
				<div id={bodyId} className={styles.panelBody}>
					<GroupBody match={match} model={model} renderCard={renderCard} />
				</div>
			)}
		</div>
	);
}

/** A group's workflows: a Target's milestones (with the planner and its folded finished milestones), or a program's chain. */
function GroupBody({ match, model, renderCard }: { match: GroupMatch; model: GroupedWorkflowsModel; renderCard: RenderCard }): React.JSX.Element {
	const { group } = match;
	if (group.kind !== "target" || !group.target) {
		return <Chain members={group.members} match={match} kind={group.kind} renderCard={renderCard} />;
	}
	const target = group.target;
	const pastShown = model.isPastShown(match);
	const pastLabel = finishedMilestonesLabel(target, pastShown);
	const next = nextMilestoneLabel(target);
	return (
		<>
			{target.milestones.map((ms) => (
				<Milestone key={ms.key} milestone={ms} match={match} renderCard={renderCard} />
			))}
			{next && (
				<p className={styles.next} data-next-milestone>
					{next}
				</p>
			)}
			{group.planner && (
				<div className={styles.plannerRow} data-planner>
					<div className={styles.cell}>{renderCard(group.planner, "target", isDimmed(match, group.planner.workflow.id))}</div>
				</div>
			)}
			{pastLabel && (
				<button type="button" className={styles.link} aria-expanded={pastShown} onClick={() => model.togglePast(match)} data-finished-milestones>
					{pastLabel}
				</button>
			)}
			{pastShown && (
				<div className={styles.past}>
					{target.finishedMilestones.map((ms) => (
						<Milestone key={ms.key} milestone={ms} match={match} renderCard={renderCard} />
					))}
				</div>
			)}
		</>
	);
}

function Milestone({ milestone, match, renderCard }: { milestone: MilestoneGroup; match: GroupMatch; renderCard: RenderCard }): React.JSX.Element {
	return (
		<div className={styles.milestone} data-milestone={milestone.position ?? ""}>
			<div className={styles.milestoneHead}>
				{milestone.position !== null && <b>M{milestone.position}</b>}
				<span title={milestone.title}>{milestone.title || "Not in a milestone"}</span>
			</div>
			<Chain members={milestone.members} match={match} kind="target" renderCard={renderCard} />
		</div>
	);
}

/** Cards in order, with an arrow from each to the next on a wide screen. */
function Chain({
	members,
	match,
	kind,
	renderCard,
}: {
	members: GroupMember[];
	match: GroupMatch;
	kind: GroupKind;
	renderCard: RenderCard;
}): React.JSX.Element {
	return (
		<div className={styles.chain}>
			{members.map((member) => (
				<div key={member.workflow.id} className={`${styles.cell} ${styles.step}`}>
					{renderCard(member, kind, isDimmed(match, member.workflow.id))}
				</div>
			))}
		</div>
	);
}

/** A Finished line: a group unfolds in place; a single workflow opens. */
function FinishedLine({
	match,
	model,
	renderCard,
	onSelect,
}: {
	match: GroupMatch;
	model: GroupedWorkflowsModel;
	renderCard: RenderCard;
	onSelect: (id: string) => void;
}): React.JSX.Element {
	const { group } = match;
	const bodyId = useId();
	const hint = finishedHint(group);
	const age = relativeTime(group.updatedAt);
	if (group.kind === "single") {
		const workflow = group.members[0]?.workflow;
		return (
			<div className={styles.row} data-group="single" data-group-key={group.key}>
				<button
					type="button"
					className={`${styles.rowHead} ${workflow && isDimmed(match, workflow.id) ? styles.rowDim : ""}`}
					onClick={() => workflow && onSelect(workflow.id)}
					title={workflow?.name}
					data-workflow-card
					data-workflow-id={workflow?.id}
				>
					<KindLabel kind="single" />
					<span className={styles.rowName}>{group.name}</span>
					<span className={styles.rowHint} title={hint}>
						{hint}
					</span>
					<span className={styles.rowStatus}>{workflow && <Badge status={workflow.status} />}</span>
					<span className={styles.rowAge}>{age}</span>
					<span className={styles.rowEnd} aria-hidden="true" />
				</button>
			</div>
		);
	}
	const expanded = model.isExpanded(match);
	const total = groupWorkflows(group).length;
	const completed = completedCount(group);
	return (
		<div className={styles.row} data-group={group.kind} data-group-key={group.key}>
			<button
				type="button"
				className={styles.rowHead}
				aria-expanded={expanded}
				aria-controls={expanded ? bodyId : undefined}
				onClick={() => model.toggle(match)}
				title={group.name}
				data-group-toggle
			>
				<KindLabel kind={group.kind} />
				<span className={styles.rowName}>{group.name}</span>
				<span className={styles.rowHint} title={hint}>
					{hint}
				</span>
				<span className={styles.rowStatus}>
					{completed === total ? (
						<Badge status="completed" label={`${completed} completed`} />
					) : (
						<StatusCounts statuses={statusTally(groupWorkflows(group))} />
					)}
				</span>
				<span className={styles.rowAge}>{age}</span>
				<Chevron />
			</button>
			{expanded && (
				<div id={bodyId} className={styles.rowBody}>
					{archivedLabel(group) && <p className={styles.rowNote}>{archivedLabel(group)}</p>}
					<GroupBody match={match} model={model} renderCard={renderCard} />
				</div>
			)}
		</div>
	);
}

// --- The rail (B4) -----------------------------------------------------------------

/**
 * The rail's cards in sections, one per Target milestone or program and one
 * "Single" for the rest, each under a line with its kind and name, ordered by
 * urgency (lib/workflowGroups.ts `railView`). Ends with the "N more in All
 * workflows" tile when something was left out. Rendered inside the rail's
 * scroll container, which keeps `data-workflow-list`/`data-workflow-rail`.
 */
export function RailSections({
	rail,
	renderCard,
	onShowAll,
}: {
	rail: RailView;
	renderCard: RenderCard;
	onShowAll?: (() => void) | undefined;
}): React.JSX.Element {
	return (
		<>
			{rail.sections.map((section) => {
				const tooltip = section.milestone ? `${section.label} ${section.milestone.title}` : section.label;
				return (
					<div
						key={section.key}
						className={`${styles.railSection} ${styles[`railSection_${section.kind}`] ?? ""}`}
						role="group"
						aria-label={section.label}
						data-rail-section={section.kind}
						data-section-key={section.key}
					>
						<div className={styles.railLabel} title={tooltip}>
							<KindIcon kind={section.kind} />
							<span>{section.label}</span>
						</div>
						<div className={styles.railCards}>
							{section.members.map((member) => (
								<Fragment key={member.workflow.id}>{renderCard(member, section.kind, false)}</Fragment>
							))}
						</div>
					</div>
				);
			})}
			{rail.leftOut > 0 && <RailMoreTile count={rail.leftOut} onShowAll={onShowAll} />}
		</>
	);
}

/** "N more in All workflows": opens the page. Not a workflow card, so the focus shortcut skips it. */
export function RailMoreTile({ count, onShowAll }: { count: number; onShowAll?: (() => void) | undefined }): React.JSX.Element {
	return (
		<button type="button" className={styles.railMore} onClick={() => onShowAll?.()} data-rail-more>
			<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
				<rect x="3" y="3" width="7" height="7" rx="1.5" />
				<rect x="14" y="3" width="7" height="7" rx="1.5" />
				<rect x="3" y="14" width="7" height="7" rx="1.5" />
				<rect x="14" y="14" width="7" height="7" rx="1.5" />
			</svg>
			{railMoreLabel(count)}
		</button>
	);
}

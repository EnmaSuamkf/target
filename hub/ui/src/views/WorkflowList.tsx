import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Workflow } from "../api/types.ts";
import { ArchivedBadge, Badge, OriginBadge, ScheduleBadge } from "../components/Badge.tsx";
import { quotaWaitBadgeLabel } from "../lib/quotaWait.ts";
import { EmptyState } from "../components/EmptyState.tsx";
import { ProgressBar } from "../components/Progress.tsx";
import { usePermissions } from "../hooks/usePermissions.ts";
import { prettyPath, relativeTime } from "../lib/format.ts";
import { filterBySchedule, type ScheduleFilter } from "../lib/scheduleView.ts";
import { milestoneSizes, targetsOfWorkflows } from "../lib/targets.ts";
import {
	type ArchiveFilter,
	emptyListMessage,
	filterAndSort,
	type OriginFilter,
	scopeByArchive,
	type StatusFilter as Filter,
	TARGET_FILTER_ALL,
	type TargetFilter,
} from "../lib/workflowFilter.ts";
import {
	type AppliedFilterKey,
	appliedFilters,
	countFilterOptions,
	DEFAULT_FILTER_STATE,
	filtersButtonCount,
	type WorkflowFilterState,
} from "../lib/workflowFilterView.ts";
import { AppliedFilterChips, FiltersButton, FiltersPopover, StatusSection, StatusTabs } from "./WorkflowFilters.tsx";
import styles from "./WorkflowList.module.css";

/**
 * The workflows rail: a horizontal strip of cards across the TOP of the
 * workflows view, plus an "All workflows" control that opens the same set as a
 * scannable surface.
 *
 * It used to be a tall left sidebar that listed every workflow in one vertical
 * column — fine at a dozen, and the thing being complained about at sixty. The
 * list moved to the top so a row of cards reads left-to-right and the detail
 * pane gets the full width underneath it.
 *
 * "All workflows" opens a full **page** (`AllWorkflowsPage`, paginated twelve at
 * a time) on every screen — the only way to find one among sixty without
 * scrolling sideways for screen-widths. The page replaces the workflows view,
 * so it gets the whole content area and its own back button, and on a phone it
 * adapts to the narrow width (one card per row, a full-width search, the
 * pagination stacked) rather than being a separate bottom-sheet dialog.
 *
 * Sorting is unchanged: the work that needs you first (waiting on a manual
 * review), then active work (running, then paused), then everything else by
 * recency — so the workflow you're most likely to want is the leftmost card.
 *
 * Archived workflows are hidden from both surfaces by default; each surface's
 * "Show: Archived" filter flips it to show ONLY them. The shell fetches the list with
 * `archived=include` and the narrowing happens here (see lib/workflowFilter.ts).
 */

/** How many cards the "All workflows" page shows per page. */
const PAGE_SIZE = 12;

/**
 * The narrowing state one surface owns (search, status, origin, archive side,
 * schedule), plus what it derives from it. The rail and the page each call
 * this, so narrowing one never silently narrows the other. Archived workflows
 * are hidden unless the surface's "Archived" filter is on, which shows ONLY
 * them; the option counts the toolbar shows are faceted (each count applies
 * every other active filter — see `countFilterOptions`).
 */
function useWorkflowFilters(workflows: Workflow[]) {
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [originFilter, setOriginFilter] = useState<OriginFilter>("all");
	const [archive, setArchiveState] = useState<ArchiveFilter>("active");
	const [scheduleFilter, setScheduleFilter] = useState<ScheduleFilter>("all");
	const [targetFilter, setTargetFilter] = useState<TargetFilter>(TARGET_FILTER_ALL);

	const scoped = useMemo(() => scopeByArchive(workflows, archive), [workflows, archive]);
	const visible = useMemo(
		() => filterBySchedule(filterAndSort(workflows, query, filter, originFilter, archive, "all", targetFilter), scheduleFilter),
		[workflows, query, filter, originFilter, archive, scheduleFilter, targetFilter],
	);
	const state = useMemo<WorkflowFilterState>(
		() => ({ query, status: filter, origin: originFilter, archive, schedule: scheduleFilter, target: targetFilter }),
		[query, filter, originFilter, archive, scheduleFilter, targetFilter],
	);
	// The Targets the workflows belong to, for the popover's Target section and its chip label.
	const targets = useMemo(() => targetsOfWorkflows(workflows), [workflows]);
	const targetNames = useMemo(() => new Map(targets.map((t) => [t.id, t.name])), [targets]);
	// The "k" of a card's "i/k": how many workflows each milestone holds.
	const sizes = useMemo(() => milestoneSizes(workflows), [workflows]);
	const counts = useMemo(() => countFilterOptions(workflows, state), [workflows, state]);
	const applied = useMemo(() => appliedFilters(state, targetNames), [state, targetNames]);

	// Switching sides of the archive changes which statuses exist (archived work
	// is only ever completed/failed), so a status picked on the other side
	// could strand the list on "No matches" with nothing left to clear it.
	const setArchive = (next: ArchiveFilter): void => {
		setArchiveState(next);
		setFilter("all");
	};

	const clearAll = (): void => {
		setQuery(DEFAULT_FILTER_STATE.query);
		setFilter(DEFAULT_FILTER_STATE.status);
		setOriginFilter(DEFAULT_FILTER_STATE.origin);
		setArchiveState(DEFAULT_FILTER_STATE.archive);
		setScheduleFilter(DEFAULT_FILTER_STATE.schedule);
		setTargetFilter(DEFAULT_FILTER_STATE.target);
	};

	const removeApplied = (key: AppliedFilterKey): void => {
		if (key === "query") setQuery("");
		else if (key === "status") setFilter("all");
		else if (key === "origin") setOriginFilter("all");
		else if (key === "archive") setArchive("active");
		else if (key === "target") setTargetFilter(TARGET_FILTER_ALL);
		else setScheduleFilter("all");
	};

	return {
		query,
		setQuery,
		filter,
		setFilter,
		originFilter,
		setOriginFilter,
		scheduleFilter,
		setScheduleFilter,
		targetFilter,
		setTargetFilter,
		targets,
		sizes,
		archive,
		setArchive,
		scoped,
		visible,
		state,
		counts,
		applied,
		clearAll,
		removeApplied,
	};
}

type WorkflowFilters = ReturnType<typeof useWorkflowFilters>;

export function WorkflowList({
	workflows,
	selectedId,
	onSelect,
	onCreate,
	onShowAll,
	railResetKey,
}: {
	workflows: Workflow[];
	selectedId: string | null;
	onSelect: (id: string) => void;
	onCreate: () => void;
	/** Open the paginated "All workflows" page. Called from the "All workflows"
	 * button on every screen — the page adapts to a phone width itself, so
	 * there is no separate mobile picker. */
	onShowAll?: () => void;
	/** Bumped by the owner whenever a workflow has just been created; every
	 * change scrolls the rail fully back to the left so the newly created
	 * workflow is on screen instead of hidden behind however far the operator
	 * had scrolled sideways. */
	railResetKey?: number;
}): React.JSX.Element {
	// The rail's own search + filters. Independent of the
	// "All workflows" page's state, so narrowing one doesn't silently narrow the other.
	const filters = useWorkflowFilters(workflows);
	const { visible, scoped, archive } = filters;
	const railRef = useRef<HTMLDivElement | null>(null);
	const { can } = usePermissions();
	const canCreate = can("client.workflows.create");
	const createTitle = canCreate ? undefined : "Requires client.workflows.create";

	const empty = emptyListMessage(workflows.length, scoped.length, archive);

	// A new workflow: put the rail back at its left edge. `scrollLeft` (not
	// `scrollIntoView`) on purpose — this must never move the *page*, which
	// stays at the top (see the App-level scroll reset).
	useEffect(() => {
		if (railResetKey === undefined) return;
		const rail = railRef.current;
		if (!rail) return;
		rail.scrollLeft = 0;
	}, [railResetKey]);

	return (
		<section className={styles.strip} aria-label="Workflows">
			<div className={styles.toolbar}>
				<h2 className={styles.heading}>
					{archive === "archived" ? "Archived" : "Workflows"}
					{scoped.length > 0 && <span className={styles.count}>{scoped.length}</span>}
				</h2>

				<div className={styles.toolbarTools}>
					{workflows.length > 0 && <FilterToolbar {...filters} variant="rail" />}

					{/* Classed so the phone can give it a row of its own: sharing the
					    line with the horizontally-scrolling status chips left the last
					    chip sliding under it (see `.newBtn` in the media query). */}
					<button
						type="button"
						className={`btn btn--primary btn--sm ${styles.newBtn}`}
						onClick={onCreate}
						disabled={!canCreate}
						title={createTitle}
					>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
							<path d="M12 5v14M5 12h14" />
						</svg>
						New
					</button>

					{/* The rail is for quick access; this opens the SAME workflows as a
					    scannable surface — the full paginated "All workflows" page, on
					    every screen. The page adapts to a phone width itself, so there
					    is no separate mobile picker behind this button. */}
					{workflows.length > 0 && (
						<button
							type="button"
							className={`btn btn--sm ${styles.allBtn}`}
							onClick={() => onShowAll?.()}
							title="Browse every workflow in a grid."
						>
							<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
								<rect x="3" y="3" width="7" height="7" rx="1.5" />
								<rect x="14" y="3" width="7" height="7" rx="1.5" />
								<rect x="3" y="14" width="7" height="7" rx="1.5" />
								<rect x="14" y="14" width="7" height="7" rx="1.5" />
							</svg>
							All workflows
						</button>
					)}
				</div>

				{workflows.length > 0 && <AppliedRow filters={filters} className={styles.railApplied} />}
			</div>

			{/* `data-workflow-list` is the keyboard-shortcut hook's anchor (Alt+W
			    focuses the first card in here, falling back to the search box), so it
			    stays on the scroll container that holds the cards. */}
			<div className={styles.rail} data-workflow-list data-workflow-rail ref={railRef}>
				{visible.length === 0 ? (
					<div className={styles.railEmpty}>
						{workflows.length === 0 ? (
							<EmptyState
								title="No workflows yet"
								description="A workflow creates its own agent and runs its steps in order on one shared session."
								action={
									<button
										type="button"
										className="btn btn--primary btn--sm"
										onClick={onCreate}
										disabled={!canCreate}
										title={createTitle}
									>
										Create your first workflow
									</button>
								}
							/>
						) : (
							empty && <EmptyState title={empty.title} description={empty.description} />
						)}
					</div>
				) : (
					visible.map((workflow) => (
						<WorkflowCard
							key={workflow.id}
							workflow={workflow}
							selected={workflow.id === selectedId}
							onSelect={onSelect}
							milestoneSize={workflow.milestone ? (filters.sizes.get(workflow.milestone.id) ?? null) : null}
						/>
					))
				)}
			</div>

		</section>
	);
}

/**
 * One workflow, as a card. Shared by the rail (a fixed-width tile in a
 * horizontal row), the mobile dialog and the desktop page (cells that fill
 * their column), so a workflow looks the same wherever you pick it.
 *
 * Richer than the old sidebar row: it carries the agent name and the workdir
 * too, because with sixty-odd completed workflows the name alone is rarely
 * enough to tell them apart — the directory is what you actually remember.
 * The progress bar is the headline: bigger and rounder than the thin global
 * bar, with the step count on the left and the percentage pulled out bold on
 * the right, so the card reads as a fill gauge at a glance.
 */
function WorkflowCard({
	workflow,
	selected,
	onSelect,
	milestoneSize,
}: {
	workflow: Workflow;
	selected: boolean;
	onSelect: (id: string) => void;
	/** How many workflows its milestone holds (the "k" of "i/k"); null when it is in none. */
	milestoneSize: number | null;
}): React.JSX.Element {
	// "Quota wait · next check 17:41" while a launch waits for quota; undefined otherwise.
	const quotaLabel = quotaWaitBadgeLabel(workflow);
	return (
		<button
			type="button"
			className={`${styles.card} ${selected ? styles.cardSelected : ""}`}
			onClick={() => onSelect(workflow.id)}
			aria-current={selected ? "true" : undefined}
			title={`${workflow.name} · ${workflow.id}`}
			data-workflow-card
		>
			<span className={styles.cardTop}>
				<span className={styles.cardName}>{workflow.name}</span>
				{/* Only the contained ones are marked: `host` is the default and
				    marking it everywhere would make the badge invisible on the
				    workflows where it actually says something. Marked here too: a
				    status somebody set by hand should be recognisable from the list,
				    not only after opening it. */}
				<span className={styles.cardBadges}>
					<OriginBadge origin={workflow.origin} />
					<ArchivedBadge archivedAt={workflow.archivedAt} />
					{!quotaLabel && (
						<Badge status={workflow.status} manual={workflow.statusManual} manualAt={workflow.statusManualAt} />
					)}
				</span>
			</span>

			{/* Its own line, not beside the status: "Scheduled · next in 14h" or
			    "Run of <series> · <occurrence>" is long enough that sharing the
			    title row squeezed the name down to a few letters. A workflow
			    waiting for quota has its status badge here too, for the same
			    reason: "Quota wait · next check 17:41" would crush the name. */}
			<span className={styles.cardSchedule}>
				{quotaLabel && (
					<span data-quota-wait-badge>
						<Badge
							status={workflow.status}
							label={quotaLabel}
							manual={workflow.statusManual}
							manualAt={workflow.statusManualAt}
						/>
					</span>
				)}
				<ScheduleBadge workflow={workflow} />
			</span>

			<ProgressBar progress={workflow.progress} running={workflow.status === "running"} />

			<span className={styles.cardMeta}>
				<span>
					{workflow.progress.done}/{workflow.progress.total} steps
				</span>
				{workflow.updatedAt && (
					<>
						<span className={styles.dot} aria-hidden="true">
							·
						</span>
						<span>{relativeTime(workflow.updatedAt)}</span>
					</>
				)}
				<span className={styles.cardPct}>{workflow.progress.pct}%</span>
			</span>

			<span className={styles.cardFoot}>
				<span className={styles.cardAgent} title={workflow.agentName}>
					{workflow.agentName}
				</span>
				{workflow.sandbox === "docker" && (
					<span className={styles.sandbox} title={`Steps run in a container (${workflow.image ?? "default image"})`}>
						docker
					</span>
				)}
			</span>

			{/* The directory is what distinguishes sixty completed workflows from
			    each other; show it muted and truncated rather than not at all. */}
			<span className={styles.cardPath} title={workflow.workdir ?? undefined}>
				{prettyPath(workflow.workdir) || "—"}
			</span>

			{/* Its Target, under the directory: the target's name, then the milestone,
			    with its place in the milestone on the right. The planner of a
			    Target has its own violet line. A workflow in no Target is as before. */}
			<TargetChip workflow={workflow} milestoneSize={milestoneSize} />
		</button>
	);
}

/** The card's Target line: two lines (Target; "M<n> · title") with "i/k" on the right, or the planner's line. */
function TargetChip({ workflow, milestoneSize }: { workflow: Workflow; milestoneSize: number | null }): React.JSX.Element | null {
	if (workflow.plannerOf) {
		return (
			<span className={`${styles.targetChip} ${styles.targetChipPlanner}`} title={`Planner of ${workflow.plannerOf.name}`} data-target-chip="planner">
				<TargetChipGlyph />
				<span className={styles.targetChipText}>
					<span className={styles.targetChipName}>{workflow.plannerOf.name}</span>
					<span className={styles.targetChipSub}>Planner of this target</span>
				</span>
			</span>
		);
	}
	if (!workflow.target || !workflow.milestone) return null;
	const position = workflow.milestoneOrder ?? null;
	const milestone = `M${workflow.milestone.position} · ${workflow.milestone.title}`;
	return (
		<span className={styles.targetChip} title={`${workflow.target.name} › ${milestone}`} data-target-chip="linked">
			<TargetChipGlyph />
			<span className={styles.targetChipText}>
				<span className={styles.targetChipName}>{workflow.target.name}</span>
				<span className={styles.targetChipSub}>{milestone}</span>
			</span>
			{position !== null && (
				<span
					className={styles.targetChipPos}
					title={`Workflow ${position}${milestoneSize ? ` of ${milestoneSize}` : ""} in this milestone`}
				>
					{milestoneSize ? `${position}/${milestoneSize}` : position}
				</span>
			)}
		</span>
	);
}

function TargetChipGlyph(): React.JSX.Element {
	return (
		<svg className={styles.targetChipGlyph} viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
			<circle cx="12" cy="12" r="9" />
			<circle cx="12" cy="12" r="4.5" />
			<circle cx="12" cy="12" r="1" fill="currentColor" />
		</svg>
	);
}

/** The "Showing:" row under a surface's controls; nothing when no filter is applied. */
function AppliedRow({ filters, className }: { filters: WorkflowFilters; className?: string | undefined }): React.JSX.Element | null {
	if (filters.applied.length === 0) return null;
	return (
		<div className={className ?? styles.pageApplied}>
			<AppliedFilterChips applied={filters.applied} onRemove={filters.removeApplied} onClearAll={filters.clearAll} />
		</div>
	);
}

/**
 * The shared controls, used by the rail and the page: search, then — on the
 * page only — the status tabs, then one "Filters" button whose popover holds
 * the rest. The rail has no room for the tabs, so its popover gets a Status
 * section instead. Nothing is highlighted at rest.
 */
function FilterToolbar({
	variant,
	query,
	setQuery,
	filter,
	setFilter,
	originFilter,
	setOriginFilter,
	scheduleFilter,
	setScheduleFilter,
	targetFilter,
	setTargetFilter,
	targets,
	archive,
	setArchive,
	state,
	counts,
	clearAll,
	autoFocus,
}: WorkflowFilters & { variant: "rail" | "page"; autoFocus?: boolean }): React.JSX.Element {
	const [open, setOpen] = useState(false);
	const buttonRef = useRef<HTMLButtonElement | null>(null);
	const popoverId = useId();
	const isRail = variant === "rail";
	return (
		<>
			<div className={styles.search}>
				<svg className={styles.searchIcon} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
					<circle cx="11" cy="11" r="7" />
					<path d="m20 20-3.5-3.5" />
				</svg>
				<input
					type="search"
					className={styles.searchInput}
					placeholder="Search workflows…"
					value={query}
					onChange={(ev) => setQuery(ev.target.value)}
					aria-label="Search workflows by name or agent"
					autoFocus={autoFocus}
					data-workflow-search
				/>
			</div>

			{!isRail && <StatusTabs value={filter} counts={counts.status} onChange={setFilter} />}

			<div className={styles.filtersWrap}>
				<FiltersButton
					count={filtersButtonCount(state, { includeStatus: isRail })}
					open={open}
					onClick={() => setOpen((o) => !o)}
					buttonRef={buttonRef}
					controlsId={popoverId}
				/>
				<FiltersPopover
					open={open}
					onClose={() => setOpen(false)}
					anchorRef={buttonRef}
					id={popoverId}
					counts={counts}
					archive={archive}
					onArchiveChange={setArchive}
					origin={originFilter}
					onOriginChange={setOriginFilter}
					schedule={scheduleFilter}
					onScheduleChange={setScheduleFilter}
					target={targetFilter}
					onTargetChange={setTargetFilter}
					targets={targets}
					onClearAll={clearAll}
					leadingSection={isRail ? <StatusSection value={filter} counts={counts.status} onChange={setFilter} /> : undefined}
				/>
			</div>
		</>
	);
}

/**
 * The page numbers to offer for a given `current`/`total`, with ellipses where
 * a run is skipped: always the first and last, plus a three-wide window around
 * the current page. `total <= 7` is short enough to just list every page.
 */
function pageWindow(current: number, total: number): (number | "…")[] {
	if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
	const out: (number | "…")[] = [1];
	const start = Math.max(2, current - 1);
	const end = Math.min(total - 1, current + 1);
	if (start > 2) out.push("…");
	for (let i = start; i <= end; i++) out.push(i);
	if (end < total - 1) out.push("…");
	out.push(total);
	return out;
}

/**
 * The "All workflows" page: the same scannable grid as the rail, but as a full
 * page that paginates twelve cards at a time — the answer to "I have sixty-plus
 * and need to find one", because a single grid of sixty is a wall and a
 * horizontal rail of sixty is screen-widths of sideways scrolling. Its own
 * search and status filter narrow before pagination, so a filter that leaves
 * twenty results is two pages, not one page of twelve plus a clipped remainder.
 * Picking a card selects that workflow and returns to the workflows view (the
 * rail + the detail). On a phone the grid is one card per row and the toolbar
 * and pagination stack to the narrow width (see the media query).
 */
export function AllWorkflowsPage({
	workflows,
	selectedId,
	onSelect,
	onBack,
}: {
	workflows: Workflow[];
	selectedId: string | null;
	onSelect: (id: string) => void;
	onBack: () => void;
}): React.JSX.Element {
	const filters = useWorkflowFilters(workflows);
	const { query, filter, originFilter, archive, scheduleFilter, targetFilter, scoped, visible } = filters;
	const [page, setPage] = useState(1);
	const empty = emptyListMessage(workflows.length, scoped.length, archive);

	const total = visible.length;
	const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
	// A filter that shrinks the list below the current page would otherwise land
	// on an empty page; clamp into range. `Math.min` first so a page beyond the
	// new end drops back, and the lower bound covers the no-results case.
	const safePage = Math.min(Math.max(1, page), totalPages);
	const start = (safePage - 1) * PAGE_SIZE;
	const pageItems = visible.slice(start, start + PAGE_SIZE);
	const end = Math.min(start + PAGE_SIZE, total);

	// Reset to the first page whenever the narrowing changes — page 3 of a
	// search you've just retyped is never the page you want.
	useEffect(() => {
		setPage(1);
	}, [query, filter, originFilter, archive, scheduleFilter, targetFilter]);

	return (
		<section className={styles.page} aria-label="All workflows">
			<div className={styles.pageHeader}>
				<button type="button" className="btn btn--ghost btn--sm" onClick={onBack} title="Back to workflows">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
						<path d="M19 12H5M12 19l-7-7 7-7" />
					</svg>
					Back
				</button>
				<h2 className={styles.pageTitle}>
					{archive === "archived" ? "Archived workflows" : "All workflows"}
					{scoped.length > 0 && <span className={styles.count}>{scoped.length}</span>}
				</h2>
				<span className={styles.pageSpacer} />
			</div>

			{workflows.length > 0 && (
				<div className={styles.pageToolbar}>
					<FilterToolbar {...filters} variant="page" autoFocus />
					<AppliedRow filters={filters} />
				</div>
			)}

			<div className={styles.pageBody}>
				{pageItems.length === 0 ? (
					<div className={styles.pageEmpty}>
						<EmptyState
							title={empty?.title ?? "No workflows yet"}
							description={empty?.description ?? "Create a workflow from the Workflows view to see it here."}
						/>
					</div>
				) : (
					<div className={styles.pageGrid} data-workflow-list>
						{pageItems.map((workflow) => (
							<WorkflowCard
								key={workflow.id}
								workflow={workflow}
								selected={workflow.id === selectedId}
								onSelect={onSelect}
								milestoneSize={workflow.milestone ? (filters.sizes.get(workflow.milestone.id) ?? null) : null}
							/>
						))}
					</div>
				)}
			</div>

			{total > 0 && (
				<div className={styles.pagination}>
					<span className={styles.pageInfo}>
						Showing {start + 1}–{end} of {total}
					</span>
					<nav className={styles.pageNav} aria-label="Pagination">
						<button
							type="button"
							className={styles.pageBtn}
							onClick={() => setPage(safePage - 1)}
							disabled={safePage <= 1}
							aria-label="Previous page"
						>
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
								<path d="M15 18l-6-6 6-6" />
							</svg>
						</button>
						{pageWindow(safePage, totalPages).map((item, idx) =>
							item === "…" ? (
								<span key={`gap-${idx}`} className={styles.pageEllipsis} aria-hidden="true">
									…
								</span>
							) : (
								<button
									key={item}
									type="button"
									className={`${styles.pageBtn} ${item === safePage ? styles.pageBtnActive : ""}`}
									onClick={() => setPage(item)}
									aria-current={item === safePage ? "page" : undefined}
									aria-label={`Page ${item}`}
								>
									{item}
								</button>
							),
						)}
						<button
							type="button"
							className={styles.pageBtn}
							onClick={() => setPage(safePage + 1)}
							disabled={safePage >= totalPages}
							aria-label="Next page"
						>
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
								<path d="M9 18l6-6-6-6" />
							</svg>
						</button>
					</nav>
				</div>
			)}
		</section>
	);
}

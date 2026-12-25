import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	addMilestone,
	ApiError,
	createTarget,
	deleteMilestone,
	deleteTarget,
	getTarget,
	listTargets,
	pauseTarget,
	pauseTargetPlanner,
	reorderMilestones,
	resumeTarget,
	resumeTargetPlanner,
	setWorkflowMilestone,
	startTarget,
	updateMilestone,
	updateTarget,
} from "../api/client.ts";
import type {
	MilestoneStatus,
	TargetDetail,
	TargetLogKind,
	TargetMilestone,
	TargetPauseAction,
	TargetStatus,
	TargetSummary,
	TargetWakeReason,
	Workflow,
} from "../api/types.ts";
import { Badge } from "../components/Badge.tsx";
import { useConfirm } from "../components/ConfirmDialog.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { Field } from "../components/Field.tsx";
import { Modal } from "../components/Modal.tsx";
import { TargetStatusPill as StatusPill } from "../components/TargetStatusPill.tsx";
import { useIsMobile } from "../hooks/useIsMobile.ts";
import { usePermissions, requires } from "../hooks/usePermissions.ts";
import { usePolling } from "../hooks/usePolling.ts";
import { plannerAgentLine } from "../lib/effort.ts";
import { relativeTime } from "../lib/format.ts";
import { milestoneQuotaHint, quotaWaitsById } from "../lib/quotaWait.ts";
import { answerIsShown, pauseBlockView, pauseButtonView, pausePressRequest, pillStatus } from "../lib/targetPause.ts";
import type { PauseButtonView } from "../lib/targetPause.ts";
import {
	linkableWorkflows,
	milestonePositionOptions,
	milestoneSummary,
	movedMilestoneOrder,
	parseWorkdirs,
	queuedWakesNote,
	startButtonView,
	stepsLabel,
	targetProgress,
} from "../lib/targets.ts";
import styles from "./TargetsView.module.css";

/** Same cadence as the rest of the UI: milestone statuses follow their workflows' runs. */
const POLL_INTERVAL_MS = 2000;

const MANAGE = "client.targets.manage";
/** Start Target also runs the planner's work: the hub asks for both (hub/target-start.ts). */
const EXECUTE = "client.workflows.execute";
/** Linking a workflow is both a Targets and a workflow edit: either permission will do. */
const LINK_PERMISSIONS = ["client.targets.manage", "client.workflows.manage"] as const;

const TARGET_STATUSES: readonly TargetStatus[] = ["draft", "active", "achieved", "abandoned"];

type Dialog = { kind: "new" } | { kind: "edit" } | { kind: "addMilestone" } | { kind: "link"; milestoneId: string };

type Message = { tone: "ok" | "error"; text: string };

/** The hub's refusal in words: field errors, the Targets codes, the missing permission. */
function describeError(err: unknown): string {
	if (err instanceof ApiError) {
		if (err.status === 403 && err.permission) return `Your role does not allow this (${err.permission}).`;
		const payload = err.payload as { errors?: { field: string; message: string }[] } | null | undefined;
		switch (err.message) {
			case "invalid_target":
				return (payload?.errors ?? []).map((e) => `${e.field} ${e.message}`).join("; ") || "Check the fields and try again.";
			case "unknown_target":
				return "This target no longer exists.";
			case "unknown_milestone":
				return "That milestone no longer exists.";
			case "unknown_workflow":
				return "That workflow no longer exists.";
			case "milestone_not_empty":
				return "This milestone still has workflows. Take them out of it first.";
			case "workflow_is_planner":
				return "That workflow is a target's planner, and a planner is in no milestone.";
			case "workflow_in_milestone":
				return "That workflow is in a milestone, so it cannot be a planner.";
			default:
				return err.message;
		}
	}
	return err instanceof Error ? err.message : String(err);
}

/** One segment per milestone that is still work to do, coloured by its status. */
function SegmentBar({ statuses }: { statuses: readonly MilestoneStatus[] }): React.JSX.Element | null {
	if (statuses.length === 0) return null;
	return (
		<span className={styles.segments} role="img" aria-label={`Milestones: ${statuses.join(", ")}`}>
			{statuses.map((status, i) => (
				<span key={i} className={`${styles.segment} ${styles[`seg_${status}`] ?? ""}`} title={`M${i + 1}: ${status}`} />
			))}
		</span>
	);
}

/** A Target (and optionally one of its milestones) to open, asked for from outside this view. */
export interface TargetFocus {
	targetId: string;
	milestoneId: string | null;
	/** Bumped on every request, so asking for the same Target twice opens it twice. */
	key: number;
}

export function TargetsView({
	workflows,
	onOpenWorkflow,
	focus = null,
}: {
	/** The workflow list the app already polls: the Link dialog picks from it, the facts read the planner's agent from it. */
	workflows: Workflow[];
	/** Opens a workflow in the Workflows view (switching the view, not just the hash). */
	onOpenWorkflow: (workflowId: string) => void;
	/** Opens this Target, with this milestone expanded (from a workflow's Target links). */
	focus?: TargetFocus | null;
}): React.JSX.Element {
	const [list, setList] = useState<TargetSummary[] | null>(null);
	const [listError, setListError] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [showArchived, setShowArchived] = useState(false);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [detail, setDetail] = useState<TargetDetail | null>(null);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set<string>());
	const [dialog, setDialog] = useState<Dialog | null>(null);
	const [busy, setBusy] = useState(false);
	/** The Start Target request is running. The ref closes the window before React re-renders: a second click sends nothing. */
	const [startBusy, setStartBusy] = useState(false);
	const startInFlight = useRef(false);
	// Pause Target / Resume Target: the request each Target's control is making (its label says so), and the Targets
	// with a request in flight (a press while one runs sends nothing).
	const [pauseRequests, setPauseRequests] = useState<ReadonlyMap<string, TargetPauseAction>>(() => new Map());
	const pauseInFlight = useRef(new Set<string>());
	const [message, setMessage] = useState<Message | null>(null);
	const isMobile = useIsMobile();
	const { can } = usePermissions();
	const canManage = can(MANAGE);
	const canExecute = can(EXECUTE);
	const canLink = can(...LINK_PERMISSIONS);
	const { confirm, dialog: confirmDialog } = useConfirm();
	/** Guards a slow detail read against a target the operator already left. */
	const selectedRef = useRef<string | null>(selectedId);
	selectedRef.current = selectedId;

	const refreshList = useCallback(async (): Promise<void> => {
		try {
			setList(await listTargets({ archived: showArchived ? "include" : "exclude" }));
			setListError(null);
		} catch (err) {
			setListError(describeError(err));
		}
	}, [showArchived]);

	const refreshDetail = useCallback(async (id: string): Promise<void> => {
		try {
			const next = await getTarget(id);
			if (selectedRef.current === id) setDetail(next);
		} catch (err) {
			if (err instanceof ApiError && err.status === 404 && selectedRef.current === id) {
				setSelectedId(null);
				setDetail(null);
			}
		}
	}, []);

	useEffect(() => {
		void refreshList();
	}, [refreshList]);

	usePolling(async () => {
		await refreshList();
		const id = selectedRef.current;
		if (id) await refreshDetail(id);
	}, POLL_INTERVAL_MS);

	const openTarget = async (id: string, milestoneId: string | null = null): Promise<void> => {
		setMessage(null);
		setSelectedId(id);
		selectedRef.current = id;
		setDetail(null);
		try {
			const next = await getTarget(id);
			if (selectedRef.current !== id) return;
			setDetail(next);
			// Open on the milestone asked for, else the one being worked on: the one the operator came for.
			const current = milestoneId
				? next.milestones.find((m) => m.id === milestoneId)
				: next.milestones.find((m) => m.status !== "done" && m.status !== "skipped");
			setExpanded(new Set<string>(current ? [current.id] : []));
		} catch (err) {
			setMessage({ tone: "error", text: describeError(err) });
		}
	};

	// A Target asked for from a workflow's links: opened once per request.
	const handledFocus = useRef<number | null>(null);
	useEffect(() => {
		if (!focus || handledFocus.current === focus.key) return;
		handledFocus.current = focus.key;
		void openTarget(focus.targetId, focus.milestoneId);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- runs per focus request, not per render
	}, [focus]);

	/** Runs a write, shows its result (or why it was refused), and refreshes the list. */
	const act = async (fn: () => Promise<TargetDetail | null>, success?: string): Promise<boolean> => {
		setBusy(true);
		setMessage(null);
		try {
			const result = await fn();
			if (result && selectedRef.current === result.id) setDetail(result);
			await refreshList();
			if (success) setMessage({ tone: "ok", text: success });
			return true;
		} catch (err) {
			setMessage({ tone: "error", text: describeError(err) });
			return false;
		} finally {
			setBusy(false);
		}
	};

	const visible = useMemo(() => {
		const q = query.trim().toLowerCase();
		return (list ?? []).filter((t) => q === "" || t.name.toLowerCase().includes(q));
	}, [list, query]);

	const toggleMilestone = (id: string): void => {
		setExpanded((current) => {
			const next = new Set(current);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const handleCreate = async (input: TargetFormValues): Promise<boolean> => {
		setBusy(true);
		setMessage(null);
		try {
			const created = await createTarget({ ...input, name: input.name });
			setDialog(null);
			await refreshList();
			setSelectedId(created.id);
			selectedRef.current = created.id;
			setDetail(created);
			setExpanded(new Set<string>());
			setMessage({ tone: "ok", text: "Target created. Add its milestones next." });
			return true;
		} catch (err) {
			setMessage({ tone: "error", text: describeError(err) });
			return false;
		} finally {
			setBusy(false);
		}
	};

	const handleDelete = async (target: TargetDetail): Promise<void> => {
		const ok = await confirm({
			title: `Delete “${target.name}”?`,
			description:
				"Its milestones, releases and log are deleted. Its workflows are kept, out of any target, and its planner workflow is archived.",
			confirmLabel: "Delete target",
			danger: true,
		});
		if (!ok) return;
		setBusy(true);
		setMessage(null);
		try {
			const result = await deleteTarget(target.id);
			setSelectedId(null);
			selectedRef.current = null;
			setDetail(null);
			await refreshList();
			const unlinked = result.unlinkedWorkflowIds.length;
			setMessage({
				tone: "ok",
				text: `Deleted. ${unlinked} workflow${unlinked === 1 ? " was" : "s were"} taken out of it${result.archivedPlannerId ? " and its planner was archived" : ""}.`,
			});
		} catch (err) {
			setMessage({ tone: "error", text: describeError(err) });
		} finally {
			setBusy(false);
		}
	};

	/**
	 * Start Target. A refusal (409, 502) is the Target's state now: the detail is read
	 * at once, so the blocker or the failed or unconfirmed launch shows without
	 * waiting for the next poll.
	 */
	const handleStart = async (target: TargetDetail): Promise<void> => {
		if (startInFlight.current) return;
		startInFlight.current = true;
		setStartBusy(true);
		setMessage(null);
		try {
			const result = await startTarget(target.id);
			if (selectedRef.current === result.target.id) setDetail(result.target);
			await refreshList();
			setMessage({
				tone: "ok",
				text: result.started ? "Planner started. The target is active." : "The target is active.",
			});
		} catch (err) {
			if (err instanceof ApiError && (err.status === 409 || err.status === 502)) {
				await refreshDetail(target.id);
			} else {
				setMessage({ tone: "error", text: describeError(err) });
			}
		} finally {
			startInFlight.current = false;
			setStartBusy(false);
		}
	};

	/**
	 * Pause Target / Resume Target. Whether a press sends is decided in lib/targetPause.ts (pausePressRequest), against
	 * the in-flight set, which is current before the page re-renders: a second press sends nothing. The answer, or an
	 * error, is shown only while the page still shows this Target (answerIsShown); after an error the detail is read
	 * again, so the state shown is the hub's.
	 */
	const handlePauseControl = async (target: TargetDetail, control: PauseButtonView): Promise<void> => {
		const action = pausePressRequest(control, pauseInFlight.current, target.id);
		if (action === null) return;
		pauseInFlight.current.add(target.id);
		setPauseRequests((prev) => new Map(prev).set(target.id, action));
		setMessage(null);
		try {
			const result = action === "pause" ? await pauseTarget(target.id) : await resumeTarget(target.id);
			if (answerIsShown(selectedRef.current, target.id)) setDetail(result.target);
			await refreshList();
		} catch (err) {
			if (answerIsShown(selectedRef.current, target.id)) {
				setMessage({ tone: "error", text: describeError(err) });
				await refreshDetail(target.id);
			}
		} finally {
			pauseInFlight.current.delete(target.id);
			setPauseRequests((prev) => {
				const next = new Map(prev);
				next.delete(target.id);
				return next;
			});
		}
	};

	const handleMove = (target: TargetDetail, milestone: TargetMilestone, direction: "up" | "down"): void => {
		const order = movedMilestoneOrder(
			target.milestones.map((m) => m.id),
			milestone.id,
			direction,
		);
		if (!order) return;
		void act(() => reorderMilestones(target.id, order));
	};

	const handleDeleteMilestone = async (target: TargetDetail, milestone: TargetMilestone): Promise<void> => {
		const ok = await confirm({
			title: `Delete M${milestone.position} “${milestone.title}”?`,
			description: "The milestones after it move up one place.",
			confirmLabel: "Delete milestone",
			danger: true,
		});
		if (!ok) return;
		await act(() => deleteMilestone(target.id, milestone.id));
	};

	const handleLink = async (milestoneId: string, workflowId: string): Promise<void> => {
		const target = detail;
		if (!target) return;
		const ok = await act(async () => {
			await setWorkflowMilestone(workflowId, milestoneId);
			return getTarget(target.id);
		}, "Workflow linked.");
		if (ok) {
			setDialog(null);
			setExpanded((current) => new Set([...current, milestoneId]));
		}
	};

	const showList = !isMobile || selectedId === null;
	const showDetail = !isMobile || selectedId !== null;
	const linkMilestone = dialog?.kind === "link" && detail ? detail.milestones.find((m) => m.id === dialog.milestoneId) ?? null : null;

	return (
		<div className={styles.layout}>
			{showList && (
				<aside className={styles.listPanel} aria-label="Targets">
					<div className={styles.head}>
						<div className={styles.headRow}>
							<h2 className={styles.heading}>
								Targets
								{list && list.length > 0 && <span className={styles.count}>{list.length}</span>}
							</h2>
							<button
								type="button"
								className="btn btn--primary btn--sm"
								onClick={() => setDialog({ kind: "new" })}
								disabled={!canManage}
								title={canManage ? "Create a target: a goal with ordered milestones" : requires(MANAGE)}
							>
								New
							</button>
						</div>
						<input
							type="search"
							className="input"
							placeholder="Search targets…"
							aria-label="Search targets"
							value={query}
							onChange={(ev) => setQuery(ev.target.value)}
						/>
						<label className={styles.checkRow}>
							<input type="checkbox" checked={showArchived} onChange={(ev) => setShowArchived(ev.target.checked)} />
							Show archived
						</label>
					</div>
					<div className={styles.list}>
						{listError && <p className={styles.error}>{listError}</p>}
						{list !== null && list.length === 0 ? (
							<EmptyState
								icon={<TargetIcon />}
								title="No targets yet"
								description="A target is a goal with ordered milestones. Each milestone groups workflows and is done when they all complete. Create one here, or let /target plan it with you."
								action={
									<button
										type="button"
										className="btn btn--primary btn--sm"
										onClick={() => setDialog({ kind: "new" })}
										disabled={!canManage}
										title={canManage ? undefined : requires(MANAGE)}
									>
										New target
									</button>
								}
							/>
						) : list !== null && visible.length === 0 ? (
							<EmptyState title="No match" description="No target matches that search." />
						) : (
							visible.map((t) => {
								const progress = targetProgress(t);
								const selected = t.id === selectedId;
								return (
									<button
										key={t.id}
										type="button"
										className={`${styles.card} ${selected ? styles.cardSelected : ""}`}
										onClick={() => void openTarget(t.id)}
										aria-current={selected ? "true" : undefined}
										data-target-card={t.id}
									>
										<span className={styles.cardNameRow}>
											<span className={styles.cardName}>{t.name}</span>
											<StatusPill status={t.displayStatus} />
											{t.archivedAt && <span className={styles.archived}>Archived</span>}
										</span>
										<span className={styles.cardMeta}>{progress.label}</span>
										<SegmentBar statuses={progress.segments} />
									</button>
								);
							})
						)}
					</div>
				</aside>
			)}

			{showDetail && (
				<section className={styles.detailPanel} aria-label="Target">
					{isMobile && (
						<button
							type="button"
							className={`btn btn--sm ${styles.back}`}
							onClick={() => {
								setSelectedId(null);
								setDetail(null);
							}}
						>
							← Targets
						</button>
					)}
					{message && (
						<p className={message.tone === "ok" ? styles.ok : styles.error} role={message.tone === "error" ? "alert" : "status"}>
							{message.text}
						</p>
					)}
					{selectedId === null ? (
						<EmptyState
							icon={<TargetIcon />}
							title="No target selected"
							description="Pick a target to see its goal, its milestones and the workflows in each one."
						/>
					) : detail === null ? (
						<p className={styles.muted}>Loading…</p>
					) : (
						<TargetDetailPane
							target={detail}
							workflows={workflows}
							expanded={expanded}
							busy={busy}
							startBusy={startBusy}
							pauseRequest={pauseRequests.get(detail.id) ?? null}
							canManage={canManage}
							canExecute={canExecute}
							canLink={canLink}
							onToggleMilestone={toggleMilestone}
							onOpenWorkflow={onOpenWorkflow}
							onStart={() => void handleStart(detail)}
							onPauseControl={(control) => void handlePauseControl(detail, control)}
							onPause={() => void act(() => pauseTargetPlanner(detail.id), "Planner paused.")}
							onResume={() => void act(() => resumeTargetPlanner(detail.id), "Planner resumed.")}
							onAddMilestone={() => setDialog({ kind: "addMilestone" })}
							onEdit={() => setDialog({ kind: "edit" })}
							onArchive={(archived) =>
								void act(() => updateTarget(detail.id, { archived }), archived ? "Archived." : "Unarchived.")
							}
							onDelete={() => void handleDelete(detail)}
							onLink={(milestoneId) => setDialog({ kind: "link", milestoneId })}
							onMove={(milestone, direction) => handleMove(detail, milestone, direction)}
							onSkip={(milestone) => void act(() => updateMilestone(detail.id, milestone.id, { skipped: !milestone.skipped }))}
							onDeleteMilestone={(milestone) => void handleDeleteMilestone(detail, milestone)}
						/>
					)}
				</section>
			)}

			{dialog?.kind === "new" && (
				<TargetFormModal mode="new" busy={busy} onClose={() => setDialog(null)} onSubmit={handleCreate} />
			)}
			{dialog?.kind === "edit" && detail && (
				<TargetFormModal
					mode="edit"
					initial={detail}
					busy={busy}
					onClose={() => setDialog(null)}
					onSubmit={async (values) => {
						const ok = await act(() => updateTarget(detail.id, values), "Saved.");
						if (ok) setDialog(null);
						return ok;
					}}
				/>
			)}
			{dialog?.kind === "addMilestone" && detail && (
				<AddMilestoneModal
					milestones={detail.milestones}
					busy={busy}
					onClose={() => setDialog(null)}
					onSubmit={async (values) => {
						const ok = await act(() => addMilestone(detail.id, values), "Milestone added.");
						if (ok) setDialog(null);
						return ok;
					}}
				/>
			)}
			{linkMilestone && (
				<LinkWorkflowModal
					milestone={linkMilestone}
					workflows={workflows}
					busy={busy}
					onClose={() => setDialog(null)}
					onPick={(workflowId) => void handleLink(linkMilestone.id, workflowId)}
				/>
			)}
			{confirmDialog}
		</div>
	);
}

function TargetIcon(): React.JSX.Element {
	return (
		<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
			<circle cx="12" cy="12" r="9" />
			<circle cx="12" cy="12" r="5" />
			<circle cx="12" cy="12" r="1.2" fill="currentColor" />
		</svg>
	);
}

const WAKE_REASON_LABEL: Record<TargetWakeReason, string> = {
	milestone_done: "milestone done",
	milestone_failed: "milestone failed",
	operator_note: "operator note",
};

const LOG_KIND_CLASS: Record<TargetLogKind, string> = {
	wake: "kind_wake",
	decision: "kind_decision",
	release: "kind_release",
	fail: "kind_fail",
	operator: "kind_operator",
};

function TargetDetailPane({
	target,
	workflows,
	expanded,
	busy,
	startBusy,
	pauseRequest,
	canManage,
	canExecute,
	canLink,
	onToggleMilestone,
	onOpenWorkflow,
	onStart,
	onPauseControl,
	onPause,
	onResume,
	onAddMilestone,
	onEdit,
	onArchive,
	onDelete,
	onLink,
	onMove,
	onSkip,
	onDeleteMilestone,
}: {
	target: TargetDetail;
	workflows: Workflow[];
	expanded: ReadonlySet<string>;
	busy: boolean;
	startBusy: boolean;
	/** The pause request this Target's control is making, if any. */
	pauseRequest: TargetPauseAction | null;
	canManage: boolean;
	canExecute: boolean;
	canLink: boolean;
	onToggleMilestone: (milestoneId: string) => void;
	onOpenWorkflow: (workflowId: string) => void;
	onStart: () => void;
	/** Presses the control; the handler decides whether the press sends a request (pausePressRequest). */
	onPauseControl: (control: PauseButtonView) => void;
	onPause: () => void;
	onResume: () => void;
	onAddMilestone: () => void;
	onEdit: () => void;
	onArchive: (archived: boolean) => void;
	onDelete: () => void;
	onLink: (milestoneId: string) => void;
	onMove: (milestone: TargetMilestone, direction: "up" | "down") => void;
	onSkip: (milestone: TargetMilestone) => void;
	onDeleteMilestone: (milestone: TargetMilestone) => void;
}): React.JSX.Element {
	const manageTitle = canManage ? undefined : requires(MANAGE);
	const plannerWorkflow = target.planner ? workflows.find((w) => w.id === target.planner?.workflowId) ?? null : null;
	// Its agent, model and effort: a planner is an ordinary workflow, it runs with its own.
	const agent = plannerAgentLine(plannerWorkflow);
	const counted = target.milestones.filter((m) => !m.skipped);
	const done = counted.filter((m) => m.status === "done").length;
	const milestoneById = new Map(target.milestones.map((m) => [m.id, m]));
	// The milestone rows carry each workflow's status only; a wait the operator
	// paused (status `paused`) is read from the workflow list.
	const quotaWaits = quotaWaitsById(workflows);
	const archived = Boolean(target.archivedAt);
	const queued = target.queuedWakes ?? [];
	// Start Target: what the button shows for the Target's `start` (lib/targets.ts decides it).
	const start = startButtonView({
		start: target.start,
		granted: { manage: canManage, execute: canExecute },
		hasPlanner: target.planner !== null,
		requesting: startBusy,
		busy,
	});
	// Pause Target / Resume Target: the hub says which one applies (pauseAction); never both, none on an older hub.
	const pauseControl = pauseButtonView({
		pauseAction: target.pauseAction,
		granted: { manage: canManage, execute: canExecute },
		requesting: pauseRequest,
		busy,
	});
	const pauseBlock = pauseBlockView(target.pause);

	return (
		<div className={styles.detail}>
			<div className={styles.titleBlock}>
				<h3 className={styles.title}>
					<span className={styles.titleText}>{target.name}</span>
					<StatusPill status={pillStatus(target.displayStatus, target.pause)} />
					{archived && <span className={styles.archived}>Archived</span>}
				</h3>
				<div className={styles.actions}>
					{start.visible && (
						<button
							type="button"
							className={`btn btn--sm${start.primary ? " btn--primary" : ""}${start.busy ? " btn--busy" : ""}`}
							onClick={onStart}
							disabled={start.disabled}
							title={start.title ?? undefined}
							aria-busy={start.busy || undefined}
							data-start-target
						>
							{start.busy && <span className="spinner" aria-hidden="true" />}
							{start.label}
						</button>
					)}
					{pauseControl.visible && (
						<button
							type="button"
							className={`btn btn--sm${pauseControl.primary ? " btn--primary" : ""}${pauseControl.busy ? " btn--busy" : ""}`}
							onClick={() => onPauseControl(pauseControl)}
							disabled={pauseControl.disabled}
							aria-disabled={pauseControl.busy || pauseControl.waiting || undefined}
							aria-busy={pauseControl.busy || undefined}
							title={pauseControl.title ?? undefined}
							data-pause-control={pauseControl.action ?? undefined}
						>
							{pauseControl.busy && <span className="spinner" aria-hidden="true" />}
							{pauseControl.label}
						</button>
					)}
					{target.planner ? (
						target.plannerPaused ? (
							<button type="button" className="btn btn--sm" onClick={onResume} disabled={!canManage || busy} title={manageTitle}>
								Resume planner
							</button>
						) : (
							<button type="button" className="btn btn--sm" onClick={onPause} disabled={!canManage || busy} title={manageTitle}>
								Pause planner
							</button>
						)
					) : (
						<span
							className={styles.plannerHint}
							title="Run /target in an agent session: it creates this target's planner workflow and links it here."
						>
							Create the planner with /target
						</span>
					)}
					<button type="button" className="btn btn--sm" onClick={onAddMilestone} disabled={!canManage || busy} title={manageTitle}>
						Add milestone
					</button>
					<button type="button" className="btn btn--sm" onClick={onEdit} disabled={!canManage || busy} title={manageTitle}>
						Edit goal
					</button>
					<button
						type="button"
						className="btn btn--sm btn--ghost"
						onClick={() => onArchive(!archived)}
						disabled={!canManage || busy}
						title={manageTitle ?? (archived ? "Show it in the list again" : "Hide it from the list; nothing is deleted")}
					>
						{archived ? "Unarchive" : "Archive"}
					</button>
					<button type="button" className="btn btn--sm btn--danger" onClick={onDelete} disabled={!canManage || busy} title={manageTitle}>
						Delete
					</button>
				</div>
				{pauseBlock && (
					<section
						className={`${styles.pauseBlock} ${pauseBlock.tone === "warn" ? styles.pauseWarn : styles.pauseInfo}`}
						aria-label={`Pause: ${pauseBlock.heading}`}
						aria-live="polite"
						data-pause-state={target.pause?.state}
					>
						<b className={styles.pauseHeading}>{pauseBlock.heading}</b>
						{pauseBlock.sentences.map((sentence, i) => (
							<p key={i} className={styles.pauseText}>
								{sentence}
							</p>
						))}
						{pauseBlock.lines.length > 0 && (
							<ul className={styles.pauseLines}>
								{pauseBlock.lines.map((line, i) => (
									<li key={`${i}:${line.workflowId}`} className={styles.pauseLine}>
										<button type="button" className={styles.linkButton} onClick={() => onOpenWorkflow(line.workflowId)}>
											{line.workflowName}
										</button>
										<span className={styles.muted}> · {line.what}</span>
									</li>
								))}
							</ul>
						)}
						{pauseBlock.note && <p className={styles.muted}>{pauseBlock.note}</p>}
					</section>
				)}
				{start.message && (
					<p className="msg msg--warn" data-start-message>
						{start.message}
						{start.plannerLink && target.planner && (
							<>
								{" "}
								<button
									type="button"
									className={styles.linkButton}
									onClick={() => target.planner && onOpenWorkflow(target.planner.workflowId)}
								>
									Open the planner
								</button>
							</>
						)}
					</p>
				)}
				{start.alert && (
					<p className={`msg ${start.alert.tone === "error" ? "msg--error" : "msg--warn"}`} role="alert" data-start-alert={start.alert.tone}>
						{start.alert.text}
						{start.alert.when && (
							<>
								{" · "}
								<time dateTime={start.alert.at}>{start.alert.when}</time>
							</>
						)}
					</p>
				)}
			</div>

			<dl className={styles.facts}>
				<div>
					<dt>Planner</dt>
					<dd>
						{target.planner ? (
							<span className={styles.inlineRow}>
								<button
									type="button"
									className={styles.linkButton}
									onClick={() => target.planner && onOpenWorkflow(target.planner.workflowId)}
								>
									{target.planner.name}
								</button>
								<Badge status={target.planner.status} />
								{target.plannerPaused && (
									<span className={styles.pausedTag}>
										paused{queued.length > 0 ? ` · ${queued.length} queued` : ""}
									</span>
								)}
							</span>
						) : (
							"—"
						)}
					</dd>
				</div>
				<div>
					<dt>Agent</dt>
					<dd>{agent}</dd>
				</div>
				<div>
					<dt>Progress</dt>
					<dd>
						{done} / {counted.length} milestones
					</dd>
				</div>
				<div>
					<dt>Release tags</dt>
					<dd>{target.releaseTagPattern ? <code>{target.releaseTagPattern}</code> : "—"}</dd>
				</div>
			</dl>

			<div className={styles.goal}>
				<div>
					<b>Goal</b>
					<p>{target.goal || "—"}</p>
				</div>
				<div>
					<b>Done when</b>
					<p>{target.doneCriteria || "—"}</p>
				</div>
				<div>
					<b>Instructions (on top of the memory)</b>
					<p>{target.instructions || "—"}</p>
				</div>
				{target.workdirs.length > 0 && (
					<div>
						<b>Workdirs</b>
						<p className={styles.mono}>{target.workdirs.join("\n")}</p>
					</div>
				)}
			</div>

			{queued.length > 0 && (
				<section className={`${styles.section} ${styles.queued}`} aria-label="Queued wakes">
					<div className={styles.sectionHead}>
						<b>Queued wakes ({queued.length})</b>
						<span className={styles.muted}>{queuedWakesNote(target)}</span>
					</div>
					<ul className={styles.log}>
						{queued.map((wake) => {
							const milestone = wake.milestoneId ? milestoneById.get(wake.milestoneId) : undefined;
							return (
								<li key={wake.id}>
									<time className={styles.logTime} dateTime={wake.createdAt} title={new Date(wake.createdAt).toLocaleString()}>
										{relativeTime(wake.createdAt)}
									</time>
									<span className={styles.logBody}>
										<span className={`${styles.kind} ${styles.kind_wake ?? ""}`}>{WAKE_REASON_LABEL[wake.reason]}</span>
										{milestone && <span className={styles.muted}>M{milestone.position} · </span>}
										<span className={styles.message}>{wake.summary}</span>
									</span>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			<section className={styles.section} aria-label="Milestones">
				<div className={styles.sectionHead}>
					<b>Milestones</b>
					<span className={styles.muted}>The plan can grow: the planner adds milestones as it goes.</span>
				</div>
				{target.milestones.length === 0 ? (
					<p className={styles.muted}>No milestones yet. Add the first one with Add milestone.</p>
				) : (
					<div className={styles.milestones}>
						{target.milestones.map((milestone, index) => (
							<MilestoneRow
								key={milestone.id}
								milestone={milestone}
								quotaHint={milestoneQuotaHint(milestone, quotaWaits)}
								first={index === 0}
								last={index === target.milestones.length - 1}
								open={expanded.has(milestone.id)}
								busy={busy}
								canManage={canManage}
								canLink={canLink}
								onToggle={() => onToggleMilestone(milestone.id)}
								onOpenWorkflow={onOpenWorkflow}
								onLink={() => onLink(milestone.id)}
								onMove={(direction) => onMove(milestone, direction)}
								onSkip={() => onSkip(milestone)}
								onDelete={() => onDeleteMilestone(milestone)}
							/>
						))}
					</div>
				)}
			</section>

			<div className={styles.columns}>
				<section className={styles.section} aria-label="Releases">
					<b>Releases</b>
					{target.releases.length === 0 ? (
						<p className={styles.muted}>None yet.</p>
					) : (
						<ul className={styles.log}>
							{target.releases.map((release) => {
								const milestone = milestoneById.get(release.milestoneId);
								return (
									<li key={release.id}>
										<span className={styles.logTime}>{milestone ? `M${milestone.position}` : "—"}</span>
										<span className={styles.logBody}>
											<span className={`${styles.kind} ${styles.kind_release ?? ""}`}>{release.version}</span>
											{release.tag && <code>{release.tag}</code>}
											{milestone && <span> · {milestone.title}</span>}
											{release.links.length > 0 && (
												<span className={styles.links}>
													{release.links.map((link) => (
														<a key={link.url} href={link.url} target="_blank" rel="noreferrer">
															{link.label || link.url}
														</a>
													))}
												</span>
											)}
										</span>
									</li>
								);
							})}
						</ul>
					)}
				</section>
				<section className={styles.section} aria-label="Planner log">
					<b>Planner log</b>
					{target.log.length === 0 ? (
						<p className={styles.muted}>Empty.</p>
					) : (
						<ul className={styles.log}>
							{target.log.map((entry) => {
								const milestone = entry.milestoneId ? milestoneById.get(entry.milestoneId) : undefined;
								return (
									<li key={entry.id}>
										<time className={styles.logTime} dateTime={entry.createdAt} title={new Date(entry.createdAt).toLocaleString()}>
											{relativeTime(entry.createdAt)}
										</time>
										<span className={styles.logBody}>
											<span className={`${styles.kind} ${styles[LOG_KIND_CLASS[entry.kind]] ?? ""}`}>{entry.kind}</span>
											{milestone && <span className={styles.muted}>M{milestone.position} · </span>}
											<span className={styles.message}>{entry.message}</span>
										</span>
									</li>
								);
							})}
						</ul>
					)}
				</section>
			</div>
		</div>
	);
}

function MilestoneRow({
	milestone,
	quotaHint,
	first,
	last,
	open,
	busy,
	canManage,
	canLink,
	onToggle,
	onOpenWorkflow,
	onLink,
	onMove,
	onSkip,
	onDelete,
}: {
	milestone: TargetMilestone;
	/** "waiting for quota" while one of its workflows waits for quota (lib/quotaWait.ts), else null. */
	quotaHint: string | null;
	first: boolean;
	last: boolean;
	open: boolean;
	busy: boolean;
	canManage: boolean;
	canLink: boolean;
	onToggle: () => void;
	onOpenWorkflow: (workflowId: string) => void;
	onLink: () => void;
	onMove: (direction: "up" | "down") => void;
	onSkip: () => void;
	onDelete: () => void;
}): React.JSX.Element {
	const manageTitle = canManage ? undefined : requires(MANAGE);
	return (
		<div className={styles.milestone} data-milestone={milestone.id}>
			<button type="button" className={styles.milestoneRow} onClick={onToggle} aria-expanded={open}>
				<span className={`${styles.num} ${styles[`num_${milestone.status}`] ?? ""}`}>{milestone.position}</span>
				<span className={styles.milestoneMain}>
					<span className={styles.milestoneTitleRow}>
						<span className={styles.milestoneTitle}>{milestone.title}</span>
						<StatusPill status={milestone.status} />
						{/* The hub counts a workflow waiting for quota as active, so the
						    status above reads running, never failed; this says why. */}
						{quotaHint && (
							<span
								className={styles.quotaHint}
								title="A launch in this milestone waits for the account's quota; the hub resumes it by itself."
								data-milestone-quota-hint
							>
								{quotaHint}
							</span>
						)}
						{milestone.release && (
							<span className={styles.releasePill} title={milestone.release.tag || undefined}>
								{milestone.release.version}
							</span>
						)}
					</span>
					<span className={styles.milestoneMeta}>
						{milestoneSummary(milestone)}
						{milestone.description ? ` · ${milestone.description}` : ""}
					</span>
				</span>
				<span className={styles.chevron} aria-hidden="true">
					{open ? "▾" : "▸"}
				</span>
			</button>
			{open && (
				<div className={styles.milestoneBody}>
					{milestone.workflows.length === 0 ? (
						<p className={styles.muted}>No workflows in this milestone yet.</p>
					) : (
						<ul className={styles.workflowRows}>
							{milestone.workflows.map((w) => (
								<li key={w.id} className={styles.workflowRow}>
									<button
										type="button"
										className={styles.linkButton}
										onClick={() => onOpenWorkflow(w.id)}
										title="Open it in Workflows"
									>
										{w.name}
									</button>
									<span className={styles.steps}>{stepsLabel(w.progress)}</span>
									<Badge status={w.status} />
								</li>
							))}
						</ul>
					)}
					<div className={styles.milestoneActions}>
						<button
							type="button"
							className="btn btn--sm"
							onClick={onLink}
							disabled={!canLink || busy}
							title={canLink ? "Add a workflow that is in no target yet" : requires(...LINK_PERMISSIONS)}
						>
							Link workflow
						</button>
						<button
							type="button"
							className="btn btn--sm"
							onClick={() => onMove("up")}
							disabled={!canManage || busy || first}
							title={manageTitle}
						>
							Move up
						</button>
						<button
							type="button"
							className="btn btn--sm"
							onClick={() => onMove("down")}
							disabled={!canManage || busy || last}
							title={manageTitle}
						>
							Move down
						</button>
						<button
							type="button"
							className="btn btn--sm"
							onClick={onSkip}
							disabled={!canManage || busy}
							title={manageTitle ?? (milestone.skipped ? "Count it again" : "Leave it out of the plan without deleting it")}
						>
							{milestone.skipped ? "Unskip" : "Skip"}
						</button>
						{milestone.workflows.length === 0 && (
							<button
								type="button"
								className="btn btn--sm btn--ghost"
								onClick={onDelete}
								disabled={!canManage || busy}
								title={manageTitle}
							>
								Delete
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	);
}

interface TargetFormValues {
	name: string;
	goal: string;
	doneCriteria: string;
	instructions: string;
	releaseTagPattern: string;
	workdirs: string[];
	status?: TargetStatus;
}

/** New target (it starts as a draft) or Edit goal: the same fields, plus the status when editing. */
function TargetFormModal({
	mode,
	initial,
	busy,
	onClose,
	onSubmit,
}: {
	mode: "new" | "edit";
	initial?: TargetDetail;
	busy: boolean;
	onClose: () => void;
	onSubmit: (values: TargetFormValues) => Promise<boolean>;
}): React.JSX.Element {
	const [name, setName] = useState(initial?.name ?? "");
	const [goal, setGoal] = useState(initial?.goal ?? "");
	const [doneCriteria, setDoneCriteria] = useState(initial?.doneCriteria ?? "");
	const [instructions, setInstructions] = useState(initial?.instructions ?? "");
	const [releaseTagPattern, setReleaseTagPattern] = useState(initial?.releaseTagPattern ?? "");
	const [workdirs, setWorkdirs] = useState((initial?.workdirs ?? []).join("\n"));
	const [status, setStatus] = useState<TargetStatus>(initial?.status ?? "draft");

	const submit = (): void => {
		if (name.trim() === "" || busy) return;
		const values: TargetFormValues = {
			name: name.trim(),
			goal: goal.trim(),
			doneCriteria: doneCriteria.trim(),
			instructions: instructions.trim(),
			releaseTagPattern: releaseTagPattern.trim(),
			workdirs: parseWorkdirs(workdirs),
		};
		if (mode === "edit") values.status = status;
		void onSubmit(values);
	};

	return (
		<Modal
			open
			title={mode === "new" ? "New target" : "Edit goal"}
			description={
				mode === "new"
					? "A goal with ordered milestones. It starts as a draft; add milestones once it exists."
					: "What the target is for and how to tell it is done."
			}
			onClose={onClose}
			footer={
				<>
					<button type="button" className="btn" onClick={onClose}>
						Cancel
					</button>
					<button type="button" className="btn btn--primary" onClick={submit} disabled={busy || name.trim() === ""}>
						{mode === "new" ? "Create target" : "Save"}
					</button>
				</>
			}
		>
			<div className={styles.form}>
				<Field label="Name" required>
					{(props) => (
						<input {...props} className="input" value={name} onChange={(ev) => setName(ev.target.value)} placeholder="Shop checkout v2" />
					)}
				</Field>
				<Field label="Goal" hint="What the target achieves.">
					{(props) => <textarea {...props} className="textarea" rows={3} value={goal} onChange={(ev) => setGoal(ev.target.value)} />}
				</Field>
				<Field label="Done when" hint="How to check it is done.">
					{(props) => (
						<textarea {...props} className="textarea" rows={3} value={doneCriteria} onChange={(ev) => setDoneCriteria(ev.target.value)} />
					)}
				</Field>
				<Field label="Instructions" hint="On top of the memory: tools, agents, limits.">
					{(props) => (
						<textarea {...props} className="textarea" rows={3} value={instructions} onChange={(ev) => setInstructions(ev.target.value)} />
					)}
				</Field>
				<Field label="Release tag pattern" hint="For example app-v0.N.0.">
					{(props) => (
						<input {...props} className="input" value={releaseTagPattern} onChange={(ev) => setReleaseTagPattern(ev.target.value)} />
					)}
				</Field>
				<Field label="Workdirs" hint="One directory per line.">
					{(props) => (
						<textarea {...props} className="textarea" rows={2} value={workdirs} onChange={(ev) => setWorkdirs(ev.target.value)} />
					)}
				</Field>
				{mode === "edit" && (
					<Field label="Status" hint="Pausing the planner is its own button, not a status.">
						{(props) => (
							<select {...props} className="select" value={status} onChange={(ev) => setStatus(ev.target.value as TargetStatus)}>
								{TARGET_STATUSES.map((s) => (
									<option key={s} value={s}>
										{s}
									</option>
								))}
							</select>
						)}
					</Field>
				)}
			</div>
		</Modal>
	);
}

function AddMilestoneModal({
	milestones,
	busy,
	onClose,
	onSubmit,
}: {
	milestones: TargetMilestone[];
	busy: boolean;
	onClose: () => void;
	onSubmit: (values: { title: string; description: string; position: number }) => Promise<boolean>;
}): React.JSX.Element {
	const options = milestonePositionOptions(milestones);
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [position, setPosition] = useState(milestones.length + 1);

	const submit = (): void => {
		if (title.trim() === "" || busy) return;
		void onSubmit({ title: title.trim(), description: description.trim(), position });
	};

	return (
		<Modal
			open
			size="sm"
			title="Add milestone"
			onClose={onClose}
			footer={
				<>
					<button type="button" className="btn" onClick={onClose}>
						Cancel
					</button>
					<button type="button" className="btn btn--primary" onClick={submit} disabled={busy || title.trim() === ""}>
						Add
					</button>
				</>
			}
		>
			<div className={styles.form}>
				<Field label="Title" required>
					{(props) => (
						<input {...props} className="input" value={title} onChange={(ev) => setTitle(ev.target.value)} placeholder="Payments in installments" />
					)}
				</Field>
				<Field label="Description" hint="What done looks like.">
					{(props) => (
						<textarea {...props} className="textarea" rows={3} value={description} onChange={(ev) => setDescription(ev.target.value)} />
					)}
				</Field>
				<Field label="Position">
					{(props) => (
						<select {...props} className="select" value={position} onChange={(ev) => setPosition(Number(ev.target.value))}>
							{options.map((option) => (
								<option key={option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					)}
				</Field>
			</div>
		</Modal>
	);
}

function LinkWorkflowModal({
	milestone,
	workflows,
	busy,
	onClose,
	onPick,
}: {
	milestone: TargetMilestone;
	workflows: Workflow[];
	busy: boolean;
	onClose: () => void;
	onPick: (workflowId: string) => void;
}): React.JSX.Element {
	const [query, setQuery] = useState("");
	const candidates = linkableWorkflows(workflows, query);
	return (
		<Modal
			open
			title={`Link a workflow to “${milestone.title}”`}
			description="Only workflows that are in no target are listed. To move one from another target, use Change in its detail."
			onClose={onClose}
			footer={
				<button type="button" className="btn" onClick={onClose}>
					Cancel
				</button>
			}
		>
			<div className={styles.form}>
				<input
					type="search"
					className="input"
					placeholder="Search workflows not in a target…"
					aria-label="Search workflows not in a target"
					value={query}
					onChange={(ev) => setQuery(ev.target.value)}
				/>
				{candidates.length === 0 ? (
					<p className={styles.muted}>{query.trim() ? "No workflow without a target matches." : "Every workflow is already in a target."}</p>
				) : (
					<ul className={styles.pickList}>
						{candidates.map((w) => (
							<li key={w.id}>
								<button type="button" className={styles.pick} onClick={() => onPick(w.id)} disabled={busy} data-link-workflow={w.id}>
									<span className={styles.pickName}>{w.name}</span>
									<Badge status={w.status} />
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
		</Modal>
	);
}

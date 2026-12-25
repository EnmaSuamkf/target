import { useState } from "react";
import type { Workflow } from "../api/types.ts";
import { requires, usePermissions } from "../hooks/usePermissions.ts";
import { usePolling } from "../hooks/usePolling.ts";
import { useTargetDetail, useTargetList } from "../hooks/useTargets.ts";
import { workflowTargetId } from "../lib/targets.ts";
import { workflowPausedLine } from "../lib/targetPause.ts";
import {
	cancelEditing,
	initialTargetLinkDraft,
	linkValueOf,
	markTargetLinkSaved,
	reconcileTargetLinkDraft,
	sameLink,
	startEditing,
	type TargetLinkValue,
	withMilestone,
	withOrder,
	withTarget,
} from "../views/targetLinkDraft.ts";
import { TargetStatusPill } from "./TargetStatusPill.tsx";
import styles from "./TargetFact.module.css";

/** Linking is both a Targets and a workflow edit: either permission will do (docs/hub-permissions.md). */
const LINK_PERMISSIONS = ["client.targets.manage", "client.workflows.manage"] as const;

/** How often the counts and the sibling chips are re-read while the workflow is in a Target. */
const SIBLINGS_POLL_MS = 5000;

function TargetGlyph(): React.JSX.Element {
	return (
		<svg className={styles.glyph} viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
			<circle cx="12" cy="12" r="9" />
			<circle cx="12" cy="12" r="4.5" />
			<circle cx="12" cy="12" r="1" fill="currentColor" />
		</svg>
	);
}

/**
 * The "Target" block of the workflow header, under the facts (like the Model
 * block). Four faces:
 *
 * - **linked**: Target › M<n> · title (both links into the Targets tab) with the
 *   milestone's status, "Milestone n of m · workflow i of k", and a chip per
 *   workflow of the milestone that opens it;
 * - **editing** (Change / Add to a target): Target, Milestone and Position in
 *   milestone, Save / Cancel. The draft follows the RciPanel rule
 *   (`targetLinkDraft.ts`), so the 2 s poll never wipes an unsaved choice;
 * - **not linked**: "Not in a target" + "Add to a target";
 * - **planner**: "Planner of <target>", linking to it. A planner is in no
 *   milestone, so it has no Change.
 */
export function TargetFact({
	workflow,
	busy,
	onOpenWorkflow,
	onOpenTarget,
	onSave,
}: {
	workflow: Workflow;
	busy: boolean;
	/** Opens a sibling workflow (the detail's own selection). */
	onOpenWorkflow?: ((workflowId: string) => void) | undefined;
	/** Opens the Targets tab on this Target, with this milestone expanded. */
	onOpenTarget: (targetId: string, milestoneId?: string) => void;
	/** Puts the workflow in a milestone (at a 1-based order) or, with null, takes it out. */
	onSave: (milestoneId: string | null, order?: number) => Promise<boolean>;
}): React.JSX.Element {
	const { can } = usePermissions();
	const canLink = can(...LINK_PERMISSIONS);
	const linkTitle = canLink ? undefined : requires(...LINK_PERMISSIONS);
	const server = linkValueOf(workflow);

	// Reconciled during render, like RciPanel: the poll adopts a new server link
	// only while the draft has no unsaved change.
	const [state, setState] = useState(() => initialTargetLinkDraft(workflow.id, server));
	const current = reconcileTargetLinkDraft(state, workflow.id, server);
	if (current !== state) setState(current);
	const [saving, setSaving] = useState(false);

	// The Target this workflow is in (or plans): its milestones and their
	// workflows give "n of m", "i of k" and the sibling chips.
	const linkedTargetId = workflowTargetId(workflow);
	const [tick, setTick] = useState(0);
	usePolling(() => setTick((t) => t + 1), SIBLINGS_POLL_MS, linkedTargetId !== null);
	const refreshKey = `${workflow.milestone?.id ?? ""}:${workflow.milestoneOrder ?? ""}:${workflow.milestone?.status ?? ""}:${workflow.updatedAt}:${tick}`;
	const { detail } = useTargetDetail(linkedTargetId, refreshKey);

	// The editor's data: the Targets to choose from, and the chosen one's milestones.
	const editing = current.editing;
	const draft = current.draft;
	const { targets, loading: loadingTargets } = useTargetList(editing);
	const { detail: chosenTarget, loading: loadingChosen } = useTargetDetail(editing && draft.targetId !== "" ? draft.targetId : null);
	const milestones = chosenTarget?.milestones ?? [];
	// A Target just picked has no milestone yet in the draft: propose the one the
	// workflow is in (same Target) or the first.
	const milestoneId =
		draft.milestoneId !== ""
			? draft.milestoneId
			: draft.targetId === server.targetId && server.milestoneId !== ""
				? server.milestoneId
				: (milestones[0]?.id ?? "");
	const chosenMilestone = milestones.find((m) => m.id === milestoneId) ?? null;
	const slots = (chosenMilestone ? chosenMilestone.workflows.filter((w) => w.id !== workflow.id).length : 0) + 1;
	const proposedOrder = milestoneId === server.milestoneId && server.order !== null ? server.order : slots;
	const order = Math.min(draft.order ?? proposedOrder, slots);
	const resolved: TargetLinkValue =
		draft.targetId === "" ? { targetId: "", milestoneId: "", order: null } : { targetId: draft.targetId, milestoneId, order };
	const canSave =
		canLink && !busy && !saving && !sameLink(resolved, server) && (resolved.targetId === "" || resolved.milestoneId !== "");
	const targetOptions = targets.map((t) => ({ id: t.id, name: t.name }));
	if (workflow.target && !targetOptions.some((t) => t.id === workflow.target?.id)) targetOptions.push(workflow.target);

	const save = async (): Promise<void> => {
		if (!canSave) return;
		setSaving(true);
		try {
			const ok =
				resolved.targetId === ""
					? await onSave(null)
					: await onSave(resolved.milestoneId, resolved.order ?? undefined);
			if (ok) setState((prev) => markTargetLinkSaved(prev, resolved));
		} finally {
			setSaving(false);
		}
	};

	if (workflow.plannerOf) {
		const plannerOf = workflow.plannerOf;
		const counted = detail ? detail.milestones.filter((m) => !m.skipped) : [];
		const done = counted.filter((m) => m.status === "done").length;
		const pausedLine = workflowPausedLine(plannerOf.paused);
		return (
			<div className={`${styles.block} ${styles.planner}`} data-target-fact="planner">
				<div className={styles.head}>
					<span className={styles.label}>Target</span>
				</div>
				<div className={styles.crumb}>
					<span>Planner of</span>
					<button type="button" className={styles.link} onClick={() => onOpenTarget(plannerOf.id)}>
						<TargetGlyph />
						{plannerOf.name}
					</button>
					<TargetStatusPill status="planner" />
				</div>
				<p className={styles.note}>
					It plans this target, so it is in no milestone.
					{detail ? ` The target is at ${done} of ${counted.length} milestones.` : ""}
				</p>
				{pausedLine !== null && (
					<p className={styles.note} data-target-paused>
						{pausedLine}{" "}
						<button type="button" className={styles.link} onClick={() => onOpenTarget(plannerOf.id)}>
							Open {plannerOf.name}
						</button>
					</p>
				)}
			</div>
		);
	}

	if (editing) {
		const noTarget = draft.targetId === "";
		return (
			<div className={styles.block} data-target-fact="editing">
				<div className={styles.head}>
					<span className={styles.label}>Target</span>
				</div>
				<div className={styles.editor}>
					<label className={styles.field}>
						<span className={styles.fieldLabel}>Target</span>
						<select
							className="select"
							value={draft.targetId}
							disabled={saving}
							onChange={(ev) => {
								const value = ev.target.value;
								setState((prev) => withTarget(prev, value));
							}}
						>
							<option value="">— none —</option>
							{targetOptions.map((t) => (
								<option key={t.id} value={t.id}>
									{t.name}
								</option>
							))}
						</select>
					</label>
					<label className={styles.field}>
						<span className={styles.fieldLabel}>Milestone</span>
						<select
							className="select"
							value={noTarget ? "" : milestoneId}
							disabled={saving || noTarget || milestones.length === 0}
							onChange={(ev) => {
								const value = ev.target.value;
								setState((prev) => withMilestone(prev, value));
							}}
						>
							{noTarget || milestones.length === 0 ? (
								<option value="">—</option>
							) : (
								milestones.map((m) => (
									<option key={m.id} value={m.id}>
										M{m.position} · {m.title} ({m.status})
									</option>
								))
							)}
						</select>
					</label>
					<label className={styles.field}>
						<span className={styles.fieldLabel}>Position in milestone</span>
						<select
							className="select"
							value={noTarget || !chosenMilestone ? "" : String(order)}
							disabled={saving || noTarget || !chosenMilestone}
							onChange={(ev) => {
								const value = Number(ev.target.value);
								setState((prev) => withOrder(prev, value));
							}}
						>
							{noTarget || !chosenMilestone ? (
								<option value="">—</option>
							) : (
								Array.from({ length: slots }, (_, i) => (
									<option key={i + 1} value={String(i + 1)}>
										{i + 1} of {slots}
									</option>
								))
							)}
						</select>
					</label>
				</div>
				{loadingTargets && <p className={styles.note}>Loading targets…</p>}
				{!noTarget && !loadingChosen && chosenTarget && milestones.length === 0 && (
					<p className={styles.note}>This target has no milestones yet. Add one in the Targets tab first.</p>
				)}
				<div className={styles.actions}>
					<button type="button" className="btn btn--primary btn--sm" onClick={() => void save()} disabled={!canSave} title={linkTitle}>
						{saving ? "Saving…" : "Save"}
					</button>
					<button type="button" className="btn btn--sm" onClick={() => setState(cancelEditing)} disabled={saving}>
						Cancel
					</button>
				</div>
				<p className={styles.note}>
					Saving recalculates the status of the old and the new milestone. — none — takes the workflow out of its target.
				</p>
			</div>
		);
	}

	if (workflow.target && workflow.milestone) {
		const target = workflow.target;
		const milestone = workflow.milestone;
		const inDetail = detail?.milestones.find((m) => m.id === milestone.id) ?? null;
		const siblings = inDetail?.workflows ?? [];
		const position = workflow.milestoneOrder ?? siblings.find((w) => w.id === workflow.id)?.order ?? null;
		return (
			<div className={styles.block} data-target-fact="linked">
				<div className={styles.head}>
					<span className={styles.label}>Target</span>
					<button
						type="button"
						className="btn btn--ghost btn--sm"
						onClick={() => setState(startEditing)}
						disabled={busy || !canLink}
						title={linkTitle ?? "Move it to another milestone or target, or take it out"}
					>
						Change
					</button>
				</div>
				<div className={styles.crumb}>
					<button type="button" className={styles.link} onClick={() => onOpenTarget(target.id)}>
						<TargetGlyph />
						{target.name}
					</button>
					<span className={styles.sep} aria-hidden="true">
						›
					</span>
					<button type="button" className={styles.link} onClick={() => onOpenTarget(target.id, milestone.id)}>
						M{milestone.position} · {milestone.title}
					</button>
					<TargetStatusPill status={milestone.status} />
				</div>
				<p className={styles.note}>
					Milestone {milestone.position}
					{detail ? ` of ${detail.milestones.length}` : ""}
					{position !== null ? ` · workflow ${position}${siblings.length > 0 ? ` of ${siblings.length}` : ""}` : ""}
				</p>
				{workflowPausedLine(target.paused) !== null && (
					<p className={styles.note} data-target-paused>
						{workflowPausedLine(target.paused)}{" "}
						<button type="button" className={styles.link} onClick={() => onOpenTarget(target.id)}>
							Open {target.name}
						</button>
					</p>
				)}
				{siblings.length > 0 && (
					<div className={styles.siblings} aria-label="Workflows in this milestone">
						{siblings.map((w) =>
							w.id === workflow.id ? (
								<span
									key={w.id}
									className={`${styles.sibling} ${styles.siblingSelf} ${styles[`sib_${w.status}`] ?? ""}`}
									aria-current="true"
									title={`${w.name} — ${w.status} (this one)`}
								>
									{w.order}/{siblings.length} · {w.name} (this one)
								</span>
							) : (
								<button
									key={w.id}
									type="button"
									className={`${styles.sibling} ${styles[`sib_${w.status}`] ?? ""}`}
									onClick={() => onOpenWorkflow?.(w.id)}
									title={`${w.name} — ${w.status}`}
								>
									{w.order}/{siblings.length} · {w.name}
								</button>
							),
						)}
					</div>
				)}
			</div>
		);
	}

	return (
		<div className={`${styles.block} ${styles.none}`} data-target-fact="none">
			<div className={styles.head}>
				<span className={styles.label}>Target</span>
			</div>
			<p className={styles.note}>Not in a target.</p>
			<div>
				<button type="button" className="btn btn--sm" onClick={() => setState(startEditing)} disabled={busy || !canLink} title={linkTitle}>
					Add to a target
				</button>
			</div>
		</div>
	);
}

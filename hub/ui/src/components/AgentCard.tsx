import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Workflow } from "../api/types.ts";
import { useHostRunners } from "../hooks/useHostCapabilities.ts";
import { type AgentDraft, agentDraftOf } from "../lib/agent.ts";
import { type Activity, type AgentRowKey, agentCard, modelEffortChanges } from "../lib/agent-controls.ts";
import { AgentEditor } from "./AgentEditor.tsx";
import styles from "./AgentCard.module.css";

/** Below 640 px the editor is a bottom sheet; from 640 px it is drawn inline under the rows (docs/mockups/agent-controls-proposal.html). */
const SHEET_QUERY = "(max-width: 639.98px)";

function subscribeSheet(onChange: () => void): () => void {
	const list = window.matchMedia(SHEET_QUERY);
	list.addEventListener("change", onChange);
	return () => list.removeEventListener("change", onChange);
}

function useSheet(): boolean {
	return useSyncExternalStore(
		subscribeSheet,
		() => window.matchMedia(SHEET_QUERY).matches,
		() => false,
	);
}

/** Each row's Change button, named for what it changes. */
const CHANGE_LABEL: Record<AgentRowKey, string> = {
	agent: "Change agent",
	modelEffort: "Change model and effort",
	recovery: "Change failure recovery",
};

/**
 * The workflow page's agent card (docs/mockups/agent-controls-proposal.html): one card with three rows, Agent, Model and
 * effort, and Failure recovery, each with one Change button. Drawn only on a hub whose answer carries `agentChange` and
 * `recoveryRunner` (`agentCardShown`); an older hub keeps the model blocks it always had.
 *
 * What a row shows and when it is locked or off comes from lib/agent-controls.ts. The card keeps one row open at a time:
 * its editor opens inline under the rows, or as a sheet below 640 px. While a save runs the card is busy: no Change button,
 * Cancel of the pending change or close starts another action, so the answer always finds the editor it belongs to. Closing
 * an editor gives the focus back to that row's Change button. A pending change waits for the work in flight, with its line
 * and a Cancel that deletes it on the hub.
 */
export function AgentCard({
	workflow,
	activity,
	permission,
	busy,
	className,
	onSetAgent,
	onCancelAgent,
	onSaveRecovery,
	onSaveModel,
	onSaveEffort,
}: {
	workflow: Workflow;
	activity: Activity;
	/** The reason every control of the card needs a permission the operator lacks, or null. */
	permission: string | null;
	/** A request of the page is in flight: no Change button starts another action. */
	busy: boolean;
	className?: string | undefined;
	/** Changes the workflow's agent (with its model and effort). Resolves null when the hub took it, else the text to show. */
	onSetAgent: (draft: AgentDraft) => Promise<string | null>;
	/** Cancels the pending change. Resolves null when it was cancelled, else the text to show. */
	onCancelAgent: () => Promise<string | null>;
	/** Saves the Failure recovery's agent, model and effort. Resolves null when saved, else the text to show. */
	onSaveRecovery: (draft: AgentDraft) => Promise<string | null>;
	/** Saves the model (empty = CLI default). Resolves null when saved, else the reason to show next to the editor. */
	onSaveModel: (model: string) => Promise<string | null>;
	/** Saves the effort (empty = CLI default). Resolves null when saved, else the reason to show next to the editor. */
	onSaveEffort: (effort: string) => Promise<string | null>;
}): React.JSX.Element | null {
	const runners = useHostRunners() ?? [];
	const sheet = useSheet();
	const [open, setOpen] = useState<AgentRowKey | null>(null);
	const [saving, setSaving] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const [cancelError, setCancelError] = useState<string | null>(null);
	const cancelBusy = useRef(false);
	const changeButtons = useRef<Partial<Record<AgentRowKey, HTMLButtonElement | null>>>({});
	// The row whose editor closed: its Change button takes the focus back.
	const returnTo = useRef<AgentRowKey | null>(null);
	const headingId = `agent-card-title-${workflow.id}`;

	// Another workflow on this page closes its editor: a draft is for the workflow it was opened on.
	useEffect(() => {
		setOpen(null);
		setCancelError(null);
	}, [workflow.id]);

	useEffect(() => {
		if (open !== null) return;
		const key = returnTo.current;
		returnTo.current = null;
		if (key) changeButtons.current[key]?.focus();
	}, [open]);

	const view = agentCard({
		workflow,
		activity,
		permissions: { agent: permission, modelEffort: permission, recovery: permission },
		busy: busy || cancelling || saving,
	});
	if (!view) return null;

	// Closes one row's editor (only that one: a save answers for the editor it came from).
	const closeRow = (key: AgentRowKey): void => {
		returnTo.current = key;
		setOpen((now) => (now === key ? null : now));
	};

	const cancel = async (): Promise<void> => {
		if (cancelBusy.current) return;
		cancelBusy.current = true;
		setCancelling(true);
		setCancelError(null);
		try {
			const text = await onCancelAgent();
			if (text) setCancelError(text);
		} finally {
			cancelBusy.current = false;
			setCancelling(false);
		}
	};

	// The Model and effort row's Save: the model and the effort that changed, through their own routes.
	const saveModelEffort = async (draft: AgentDraft): Promise<string | null> => {
		const changes = modelEffortChanges(draft, agentDraftOf(workflow));
		if (changes.model !== undefined) {
			const text = await onSaveModel(changes.model);
			if (text) return text;
		}
		if (changes.effort !== undefined) {
			const text = await onSaveEffort(changes.effort);
			if (text) return text;
		}
		return null;
	};

	// A row's save: the card is busy while it runs (see above).
	const saveFor =
		(key: AgentRowKey) =>
		async (draft: AgentDraft): Promise<string | null> => {
			const run = key === "agent" ? onSetAgent : key === "recovery" ? onSaveRecovery : saveModelEffort;
			setSaving(true);
			try {
				return await run(draft);
			} finally {
				setSaving(false);
			}
		};

	return (
		<section className={`${styles.card} ${className ?? ""}`} data-workflow-agent aria-labelledby={headingId}>
			<div className={styles.head}>
				<h3 id={headingId} className={styles.title}>
					Agent
				</h3>
				<span className={`${styles.chip}${view.chip === "Idle" ? "" : ` ${styles.chipRun}`}`}>{view.chip}</span>
			</div>

			{view.pending && (
				<div className={styles.pending}>
					<span role="status" data-pending-agent>
						{view.pending.line}
					</span>
					<button
						type="button"
						className="btn btn--sm"
						disabled={view.pending.cancel.disabled}
						title={view.pending.cancel.reason ?? undefined}
						aria-label="Cancel the pending change of agent"
						onClick={() => void cancel()}
					>
						{cancelling ? "Cancelling…" : "Cancel"}
					</button>
					{view.pending.cancel.reason && <p className="hint">{view.pending.cancel.reason}</p>}
				</div>
			)}
			{cancelError && (
				<p className={`msg msg--error ${styles.wide}`} role="alert" data-agent-error>
					{cancelError}
				</p>
			)}

			{view.rows.map((row) => {
				const reasonId = `agent-card-${workflow.id}-${row.key}-reason`;
				return (
					<div key={row.key} className={styles.row} data-agent-row={row.key}>
						<span className={styles.k}>{row.label}</span>
						<span className={styles.v}>{row.value}</span>
						<span className={`${styles.hint}${row.locked ? ` ${styles.locked}` : ""}`}>{row.hint}</span>
						{row.change.reason && (
							<span className={styles.reasonLine} id={reasonId} data-row-reason>
								{row.change.reason}
							</span>
						)}
						<button
							type="button"
							className={`btn btn--sm ${styles.change}`}
							ref={(el) => {
								changeButtons.current[row.key] = el;
							}}
							disabled={row.change.disabled}
							title={row.change.reason ?? undefined}
							aria-label={CHANGE_LABEL[row.key]}
							aria-expanded={open === row.key}
							aria-describedby={row.change.reason ? reasonId : undefined}
							onClick={() => setOpen(row.key)}
						>
							Change
						</button>
					</div>
				);
			})}

			{open !== null && (
				<AgentEditor
					key={open}
					kind={open}
					placement={sheet ? "sheet" : "inline"}
					workflow={workflow}
					runners={runners}
					activity={activity}
					permission={permission}
					onSave={saveFor(open)}
					onClose={() => closeRow(open)}
				/>
			)}
		</section>
	);
}

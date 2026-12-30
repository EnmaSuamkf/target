import { useEffect, useRef, useState } from "react";
import { listHostCapabilities } from "../api/client.ts";
import type { RunnerAvailability, RunnerModel, Workflow } from "../api/types.ts";
import { type AgentDraft, agentDraftOf, draftAfterStoredChange, recoveryDraftOf, sameDraft } from "../lib/agent.ts";
import {
	type Activity,
	type AgentRowKey,
	agentEditorView,
	draftAfterPick,
	modelChoices,
	modelEffortEditorView,
	modelsOf,
	recoveryEditorView,
	runnersWithModels,
} from "../lib/agent-controls.ts";
import { Modal } from "./Modal.tsx";
import styles from "./AgentCard.module.css";

/** The heading of each editor, as the operator reads it when it opens. */
const EDITOR_TITLE: Record<AgentRowKey, string> = {
	agent: "Change agent",
	modelEffort: "Change model and effort",
	recovery: "Change failure recovery",
};

/**
 * One row's editor: the Agent, the Model and effort, or the Failure recovery agent (AgentCard's Change button opens it).
 *
 * It is drawn inline under the card's rows from 640 px, and as a bottom sheet (the Modal) below that. Its draft is set when
 * it opens and then follows the workflow's stored values only while the operator has not changed it (`draftAfterStoredChange`),
 * so the page's two-second refresh never resets what is being typed. Save runs the row's request once; a second press while it
 * runs does nothing. A refused Save keeps the editor open with the server's text next to it. Save and Cancel are the foot.
 */
export function AgentEditor({
	kind,
	placement,
	workflow,
	runners,
	activity,
	permission,
	onSave,
	onClose,
}: {
	kind: AgentRowKey;
	placement: "inline" | "sheet";
	workflow: Workflow;
	runners: readonly RunnerAvailability[];
	activity: Activity;
	/** The reason the operator lacks the permission for this, or null. */
	permission: string | null;
	/** Runs the row's request with the draft. Resolves null when it was saved, else the text to show next to the editor. */
	onSave: (draft: AgentDraft) => Promise<string | null>;
	onClose: () => void;
}): React.JSX.Element {
	const stored = kind === "recovery" ? recoveryDraftOf(workflow) : agentDraftOf(workflow);
	const [draft, setDraft] = useState<AgentDraft>(stored);
	// The models the operator listed ("List models" reads each CLI's config, so it is never done on its own).
	const [listed, setListed] = useState<Partial<Record<string, RunnerModel[]>> | null>(null);
	const [listing, setListing] = useState(false);
	const [listError, setListError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const busy = useRef(false);
	const listRequest = useRef(0);
	const bodyRef = useRef<HTMLDivElement>(null);
	const lastStored = useRef<AgentDraft>(stored);
	const { runner: storedRunner, model: storedModel, effort: storedEffort } = stored;

	// The stored agent, model or effort changed under the open editor (a refresh, another change made through the API): a
	// draft the operator has not touched follows it; a draft the operator changed stays as it is (lib/agent.ts).
	useEffect(() => {
		const next: AgentDraft = { runner: storedRunner, model: storedModel, effort: storedEffort };
		const previous = lastStored.current;
		lastStored.current = next;
		if (sameDraft(previous, next)) return;
		setDraft((current) => draftAfterStoredChange(current, previous, next));
	}, [storedRunner, storedModel, storedEffort]);

	// Focus moves into the editor when it opens: its first control (the sheet's close button comes before it otherwise).
	useEffect(() => {
		bodyRef.current?.querySelector<HTMLElement>("select:not([disabled]), button:not([disabled])")?.focus();
		// Once per open: a refresh that re-renders the editor must not move the focus.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const runnersNow = runnersWithModels(runners, listed);
	const input = { workflow, runners: runnersNow, activity, permission, saving };
	const view =
		kind === "agent"
			? agentEditorView({ ...input, draft })
			: kind === "recovery"
				? recoveryEditorView({ ...input, draft })
				: modelEffortEditorView({ ...input, draft: { model: draft.model, effort: draft.effort } });
	// The agent whose models and levels the editor lists: the recovery's "" is the workflow's own.
	const listAgent = kind === "modelEffort" ? workflow.harness : draft.runner || workflow.harness;
	const listedModels = modelsOf(runnersNow, listAgent) !== null;
	const models = modelChoices(modelsOf(runnersNow, listAgent), draft.model);
	const agents = "agents" in view ? view.agents : null;
	const workNote = "workNote" in view ? view.workNote : null;

	const prefix = kind === "agent" ? "agent" : kind === "recovery" ? "recovery-agent" : "model-effort";
	const selectId = `${prefix}-${workflow.id}-select`;
	const modelId = `${prefix}-${workflow.id}-model`;
	const effortId = `${prefix}-${workflow.id}-effort`;
	const reasonId = `${prefix}-${workflow.id}-reason`;
	const isRecovery = kind === "recovery";
	const agentLabel = isRecovery ? "Recovery agent" : "Agent";
	const modelLabel = isRecovery ? "Recovery model" : "Model";
	const effortLabel = isRecovery ? "Recovery effort" : "Effort";
	const fieldsDisabled = view.fields.disabled;
	const fieldTitle = view.fields.reason ?? undefined;
	const describedBy = view.fields.reason === null ? undefined : reasonId;

	const listModels = (): void => {
		const request = ++listRequest.current;
		setListing(true);
		setListError(null);
		void listHostCapabilities({ models: true })
			.then((caps) => {
				if (listRequest.current !== request) return;
				const next: Partial<Record<string, RunnerModel[]>> = {};
				for (const entry of caps.runners) next[entry.id] = entry.models ?? [];
				setListed(next);
			})
			.catch(() => {
				if (listRequest.current !== request) return;
				setListError("Couldn't load the models. The current choice is still shown.");
			})
			.finally(() => {
				if (listRequest.current === request) setListing(false);
			});
	};

	const save = async (): Promise<void> => {
		if (busy.current || view.save.disabled) return;
		busy.current = true;
		setSaving(true);
		setError(null);
		try {
			const text = await onSave(draft);
			if (text) setError(text);
			else onClose();
		} finally {
			busy.current = false;
			setSaving(false);
		}
	};

	const body = (
		<div ref={bodyRef} className={styles.body}>
			<div className={styles.fields}>
				{kind !== "modelEffort" && (
					<div className={`${styles.field} ${styles.wide}`}>
						<label className={styles.label} htmlFor={selectId}>
							{agentLabel}
						</label>
						<select
							id={selectId}
							className="select"
							value={draft.runner}
							disabled={fieldsDisabled}
							title={fieldTitle}
							aria-describedby={describedBy}
							onChange={(ev) => setDraft(draftAfterPick(draft, ev.target.value, runnersNow, workflow.harness))}
						>
							{kind === "agent" && draft.runner === "" && <option value="">Choose an agent</option>}
							{(agents ?? []).map((choice) => (
								<option key={choice.value === "" ? "workflow" : choice.value} value={choice.value}>
									{choice.text}
								</option>
							))}
						</select>
					</div>
				)}
				<div className={`${styles.field} ${styles.wide}`}>
					<label className={styles.label} htmlFor={modelId}>
						{modelLabel}
					</label>
					<div className={styles.inline}>
						<select
							id={modelId}
							className="select"
							value={draft.model}
							disabled={fieldsDisabled || !listAgent}
							title={fieldTitle}
							aria-describedby={describedBy}
							onChange={(ev) => setDraft({ ...draft, model: ev.target.value })}
						>
							{models.map((option) => (
								<option key={option.value === "" ? "cli" : option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
						<button
							type="button"
							className={`btn btn--sm${listing ? " btn--busy" : ""}`}
							disabled={fieldsDisabled || !listAgent || listing}
							title={fieldTitle}
							aria-busy={listing}
							aria-describedby={describedBy}
							aria-label={listing ? "Loading models" : isRecovery ? "List models for the recovery agent" : "List models for the agent"}
							onClick={listModels}
						>
							{listing ? <span className="spinner" aria-hidden="true" /> : "List models"}
						</button>
					</div>
				</div>
				{view.effort.kind === "picker" && (
					<div className={styles.field}>
						<label className={styles.label} htmlFor={effortId}>
							{effortLabel}
						</label>
						<select
							id={effortId}
							className="select"
							value={draft.effort}
							disabled={fieldsDisabled}
							title={fieldTitle}
							aria-describedby={describedBy}
							onChange={(ev) => setDraft({ ...draft, effort: ev.target.value })}
						>
							{view.effort.options.map((option) => (
								<option key={option.value === "" ? "cli" : option.value} value={option.value}>
									{option.label}
								</option>
							))}
						</select>
					</div>
				)}
			</div>
			{view.effort.kind === "explain" && (
				<p className="hint" data-agent-effort-explain>
					{view.effort.text}
				</p>
			)}
			{view.notice && (
				<p className="hint" data-agent-sentence>
					{view.notice}
				</p>
			)}
			{workNote && (
				<p className="hint" data-agent-work>
					{workNote}
				</p>
			)}
			{!listedModels && !listError && (
				<p className="hint">List models to choose one enabled in Settings. Until then this stays on the saved value.</p>
			)}
			{listError && (
				<p className="msg msg--error" role="alert">
					{listError}
				</p>
			)}
		</div>
	);

	const footer = (
		<div className={styles.footer}>
			{view.save.reason && (
				<p className="hint" id={reasonId} data-agent-reason>
					{view.save.reason}
				</p>
			)}
			{error && (
				<p className="msg msg--error" role="alert" data-agent-error>
					{error}
				</p>
			)}
			<div className={styles.actions}>
				<button type="button" className="btn btn--sm" onClick={onClose}>
					Cancel
				</button>
				<button
					type="button"
					className="btn btn--sm btn--primary"
					data-agent-save
					disabled={view.save.disabled}
					title={view.save.reason ?? undefined}
					aria-describedby={view.save.reason ? reasonId : undefined}
					onClick={() => void save()}
				>
					{saving ? "Saving…" : view.save.label}
				</button>
			</div>
		</div>
	);

	if (placement === "sheet") {
		return (
			<Modal open title={EDITOR_TITLE[kind]} onClose={onClose} footer={footer}>
				{body}
			</Modal>
		);
	}
	return (
		<div
			className={styles.editor}
			data-editor={kind}
			{...(isRecovery ? { "data-workflow-recovery-agent": true } : {})}
			onKeyDown={(ev) => {
				// Escape closes the editor, and only the editor: the page keeps its own Escape for what is above it.
				if (ev.key !== "Escape") return;
				ev.stopPropagation();
				onClose();
			}}
		>
			<h4 className={styles.heading}>{EDITOR_TITLE[kind]}</h4>
			{body}
			{footer}
		</div>
	);
}

import { useEffect, useRef, useState } from "react";
import { listHostCapabilities } from "../api/client.ts";
import type { RunnerAvailability, RunnerModel, Workflow } from "../api/types.ts";
import { type AgentDraft, agentDraftOf, draftAfterStoredChange, recoveryDraftOf, sameDraft } from "../lib/agent.ts";
import {
	type Activity,
	type AgentRowKey,
	agentEditorView,
	draftAfterPick,
	editorTitle,
	modelChoices,
	modelEffortEditorView,
	modelsOf,
	openingAgentDraft,
	recoveryEditorView,
	runnersWithModels,
} from "../lib/agent-controls.ts";
import { Modal } from "./Modal.tsx";
import styles from "./AgentCard.module.css";

/**
 * One row's editor: the Agent (its agent as radio options, then its model and effort when it changes), the Model and effort,
 * or the Failure recovery agent (the same radio options, with "Workflow's agent" first). AgentCard's Change button opens it.
 *
 * It is drawn inline under the card's rows from 640 px, and as a bottom sheet (the Modal) below that. Its draft is set when it
 * opens (the change waiting for the work in flight, when there is one) and then follows the workflow's stored values only while
 * the operator has not changed it (`draftAfterStoredChange`), so the page's two-second refresh never resets what is typed.
 * Save runs the row's request once; while it runs Cancel and Escape do nothing, so the answer always finds its editor. A refused
 * Save keeps the editor open with the server's text next to it, and the focus goes back to Save.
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
	const [draft, setDraft] = useState<AgentDraft>(() => (kind === "agent" ? openingAgentDraft(workflow) : stored));
	// The models the operator listed ("List models" reads each CLI's config, so it is never done on its own).
	const [listed, setListed] = useState<Partial<Record<string, RunnerModel[]>> | null>(null);
	const [listing, setListing] = useState(false);
	const [listError, setListError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const busy = useRef(false);
	const listRequest = useRef(0);
	const bodyRef = useRef<HTMLDivElement>(null);
	const saveRef = useRef<HTMLButtonElement>(null);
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

	// Focus moves into the editor when it opens: the checked agent (or the first control), not the sheet's close button.
	useEffect(() => {
		const root = bodyRef.current;
		const target =
			root?.querySelector<HTMLElement>("input[type=radio]:checked:not([disabled])") ??
			root?.querySelector<HTMLElement>("select:not([disabled]), input:not([disabled]), button:not([disabled])");
		target?.focus();
		// Once per open: a refresh that re-renders the editor must not move the focus.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// After a refused save the focus goes back to Save: the button was off while the request ran, and the focus left with it.
	useEffect(() => {
		if (error) saveRef.current?.focus();
	}, [error]);

	// Closing is refused while a save runs: its answer must find this editor to show its error.
	const requestClose = (): void => {
		if (!busy.current) onClose();
	};
	const closeRef = useRef(requestClose);
	closeRef.current = requestClose;

	// Escape closes the inline editor wherever the focus is, as the mockup does. The sheet's dialog handles Escape itself.
	useEffect(() => {
		if (placement !== "inline") return;
		const onKey = (ev: KeyboardEvent): void => {
			if (ev.key === "Escape") closeRef.current();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [placement]);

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
	// The Agent's fields (its model and effort) are drawn only for another agent; the other editors always draw theirs.
	const showFields = "changed" in view ? view.changed : true;
	// The draft names another agent than the stored one: its model is cleared until the new agent's list is loaded.
	const switched = draft.runner !== stored.runner;
	const workNote = "workNote" in view ? view.workNote : null;

	const prefix = kind === "agent" ? "agent" : kind === "recovery" ? "recovery-agent" : "model-effort";
	const modelId = `${prefix}-${workflow.id}-model`;
	const effortId = `${prefix}-${workflow.id}-effort`;
	const reasonId = `${prefix}-${workflow.id}-reason`;
	const isRecovery = kind === "recovery";
	const agentLabel = isRecovery ? "Failure recovery agent" : "Agent";
	const modelLabel = isRecovery ? "Recovery model" : "Model";
	const effortLabel = isRecovery ? "Recovery effort" : "Effort";
	const fieldsDisabled = view.fields.disabled;
	const fieldTitle = view.fields.reason ?? undefined;
	const describedBy = view.fields.reason === null ? undefined : reasonId;
	const title = editorTitle(kind, workflow.harness);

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
			{agents && (
				<fieldset className={styles.options} disabled={fieldsDisabled}>
					<legend className={styles.label}>{agentLabel}</legend>
					{agents.map((option) => {
						const optionId = `${prefix}-${workflow.id}-${option.value === "" ? "workflow" : option.value}`;
						const on = draft.runner === option.value;
						return (
							<label
								key={option.value === "" ? "workflow" : option.value}
								htmlFor={optionId}
								className={`${styles.option}${on ? ` ${styles.optionOn}` : ""}`}
							>
								<input
									id={optionId}
									type="radio"
									name={`${prefix}-${workflow.id}`}
									value={option.value}
									checked={on}
									disabled={fieldsDisabled}
									title={fieldTitle}
									onChange={() => setDraft(draftAfterPick(draft, option.value, runnersNow, workflow.harness))}
								/>
								<span className={styles.optionText}>
									<b>{option.text}</b>
									{option.note && <small>{option.note}</small>}
								</span>
							</label>
						);
					})}
				</fieldset>
			)}
			{showFields && (
				<div className={styles.fields}>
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
			)}
			{showFields && view.effort.kind === "explain" && (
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
			{showFields && !listedModels && !listError && (
				<p className="hint">
					{switched
						? "List models to choose one enabled in Settings. Until then the new agent runs with its CLI default."
						: "List models to choose one enabled in Settings. Until then this stays on the saved value."}
				</p>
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
				<button type="button" className="btn btn--sm" disabled={saving} onClick={requestClose}>
					Cancel
				</button>
				<button
					ref={saveRef}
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
			<Modal open title={title} onClose={requestClose} footer={footer}>
				{body}
			</Modal>
		);
	}
	return (
		<div
			className={styles.editor}
			data-editor={kind}
			{...(isRecovery ? { "data-workflow-recovery-agent": true } : {})}
		>
			<h4 className={styles.heading}>{title}</h4>
			{body}
			{footer}
		</div>
	);
}

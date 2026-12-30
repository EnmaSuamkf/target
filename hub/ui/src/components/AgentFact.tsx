import { useEffect, useRef, useState } from "react";
import { listHostCapabilities } from "../api/client.ts";
import type { RunnerModel, Workflow } from "../api/types.ts";
import { useHostRunners } from "../hooks/useHostCapabilities.ts";
import { CLI_DEFAULT_EFFORT, effortControl, effortLevels, effortOptions } from "../lib/effort.ts";
import {
	agentChoiceText,
	agentChoices,
	agentControlView,
	agentDraftOf,
	type AgentDraft,
	draftAfterStoredChange,
	draftForAgent,
	recoveryAgentChoices,
	recoveryDraftOf,
	sameDraft,
	WORKFLOW_AGENT_LABEL,
} from "../lib/agent.ts";
import styles from "./AgentFact.module.css";

/**
 * The Agent control on the workflow page, and the same control for the Failure recovery's agent (`kind="recovery"`).
 *
 * The Agent is chosen with its model and its effort, and saved with them in ONE request (contract B1). The choices are
 * the agents GET /api/runners returns. A change of agent clears the model and the level the new agent does not have.
 * While a change waits for the work in flight, the line says "Changes to <agent> at the next step", with Cancel.
 *
 * The recovery's agent starts with "Workflow's agent" (no agent of its own), then the same choices (contract B5).
 *
 * The draft is set from the workflow only when the page shows ANOTHER workflow: a refresh of the same one (every
 * 2 seconds) never resets a form the operator is filling in. A save reports the workflow through `onSave`; a refused
 * one keeps the draft and shows the server's text next to the control.
 */
export function AgentFact({
	kind = "agent",
	workflow,
	locked,
	permission,
	onSave,
	onCancel,
	className,
}: {
	kind?: "agent" | "recovery";
	workflow: Workflow;
	/**
	 * A step is running or queued. It locks the recovery's agent (as Recovery model is locked); the Agent stays usable and
	 * says that the change is applied at the next step.
	 */
	locked: boolean;
	/** The reason for a missing permission (e.g. "Requires client.workflows.manage"), or null. */
	permission: string | null;
	/** Saves the draft: resolves null when it was saved, else the text to show next to the control. */
	onSave: (draft: AgentDraft) => Promise<string | null>;
	/** Cancels the pending change (agent only). Resolves null when cancelled, else the text to show. */
	onCancel?: (() => Promise<string | null>) | undefined;
	className?: string | undefined;
}): React.JSX.Element {
	const isRecovery = kind === "recovery";
	const runners = useHostRunners();
	const choices = isRecovery ? recoveryAgentChoices(runners ?? []) : agentChoices(runners ?? []);
	const stored = isRecovery ? recoveryDraftOf(workflow) : agentDraftOf(workflow);
	const current = isRecovery ? (workflow.recoveryRunner ?? null) : (workflow.harness ?? null);
	const [draft, setDraft] = useState<AgentDraft>(stored);
	// The model lists the operator asked for ("List models" reads each CLI's config, so it is never done on its own).
	const [models, setModels] = useState<Record<string, RunnerModel[]>>({});
	const [listing, setListing] = useState(false);
	const [listError, setListError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// A second press while a request runs does nothing: the flag is set before the first await.
	const busy = useRef(false);
	const listRequest = useRef(0);
	const { runner: storedRunner, model: storedModel, effort: storedEffort } = stored;
	const lastStored = useRef<AgentDraft>(stored);

	// Another workflow on this page: its own draft and its own list. The same workflow refreshed keeps what is typed.
	useEffect(() => {
		setDraft(isRecovery ? recoveryDraftOf(workflow) : agentDraftOf(workflow));
		setModels({});
		setListError(null);
		setError(null);
		listRequest.current += 1;
		setListing(false);
		// Keyed on the workflow on purpose: a poll that returns the same workflow must not reset the draft.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [workflow.id]);

	// The workflow's stored agent, model or effort changed under the form (a refresh, "From here on", a change made through the
	// API): a draft the operator has not touched follows it; a draft the operator changed stays (lib/agent.ts).
	useEffect(() => {
		const next: AgentDraft = { runner: storedRunner, model: storedModel, effort: storedEffort };
		const previous = lastStored.current;
		lastStored.current = next;
		if (sameDraft(previous, next)) return;
		setDraft((current) => draftAfterStoredChange(current, previous, next));
	}, [storedRunner, storedModel, storedEffort]);

	// The agent whose models and levels the draft uses: the recovery's "" is the workflow's own.
	const effective = isRecovery && draft.runner === "" ? workflow.harness : draft.runner;
	const enabled = effective && models[effective] ? models[effective].map((m) => m.id) : null;
	const control = effective ? effortControl(effortLevels(runners, effective), effective) : ({ kind: "none" } as const);
	const enabledModels = effective ? (models[effective] ?? []) : [];
	// The draft's model when the list does not show it (not listed yet, or no longer enabled): it stays on screen as itself.
	const draftModelShown = draft.model !== "" && !enabledModels.some((m) => m.id === draft.model);

	const listModels = (): void => {
		const request = ++listRequest.current;
		setListing(true);
		setListError(null);
		void listHostCapabilities({ models: true })
			.then((caps) => {
				if (listRequest.current !== request) return;
				const next: Record<string, RunnerModel[]> = {};
				for (const entry of caps.runners) next[entry.id] = entry.models ?? [];
				setModels(next);
			})
			.catch(() => {
				if (listRequest.current !== request) return;
				setListError("Couldn't load the models. The current choice is still shown.");
			})
			.finally(() => {
				if (listRequest.current === request) setListing(false);
			});
	};

	// A change of agent clears the model and the level the new agent does not have (contract B9).
	const changeAgent = (next: string): void => {
		const effectiveNext = isRecovery && next === "" ? workflow.harness : next;
		const enabledNext = effectiveNext && models[effectiveNext] ? models[effectiveNext].map((m) => m.id) : null;
		setDraft(draftForAgent(draft, next, enabledNext, effortLevels(runners, effectiveNext ?? null)));
	};

	// What the control shows in this state: the sentence, the reason Save is off, the pending line (lib/agent.ts).
	const pending = !isRecovery ? (workflow.agentChange ?? null) : null;
	const view = agentControlView({ kind, draft, stored, current, pending, locked, permission, saving, cancelling });
	const idPrefix = `${isRecovery ? "recovery-agent" : "agent"}-${workflow.id}`;
	// The fields are off with their reason (view.fieldsReason), which is also the line they point to.
	const fieldsDisabled = view.fieldsReason !== null;
	const fieldTitle = view.fieldsReason ?? undefined;
	const fieldDescribedBy = view.fieldsReason === null ? undefined : `${idPrefix}-reason`;

	const save = (): void => {
		if (busy.current || !view.saveEnabled) return;
		busy.current = true;
		setSaving(true);
		setError(null);
		void (async () => {
			try {
				const text = await onSave(draft);
				if (text) setError(text);
			} finally {
				busy.current = false;
				setSaving(false);
			}
		})();
	};

	const cancel = (): void => {
		if (busy.current || !onCancel || view.cancelReason !== null) return;
		busy.current = true;
		setCancelling(true);
		setError(null);
		void (async () => {
			try {
				const text = await onCancel();
				if (text) setError(text);
			} finally {
				busy.current = false;
				setCancelling(false);
			}
		})();
	};

	return (
		<div
			className={`${styles.block} ${className ?? ""}`}
			{...(isRecovery ? { "data-workflow-recovery-agent": true } : { "data-workflow-agent": true })}
		>
			<label className={styles.label} htmlFor={`${idPrefix}-select`}>
				{isRecovery ? "Recovery agent" : "Agent"}
			</label>
			<div className={styles.row}>
				<select
					id={`${idPrefix}-select`}
					className="select"
					value={draft.runner}
					disabled={fieldsDisabled}
					title={fieldTitle}
					aria-describedby={[`${idPrefix}-sentence`, fieldDescribedBy].filter(Boolean).join(" ")}
					onChange={(ev) => changeAgent(ev.target.value)}
				>
					{!isRecovery && <option value="">Choose an agent</option>}
					{choices.map((choice) => (
						<option key={choice.value === "" ? "workflow" : choice.value} value={choice.value}>
							{choice.value === "" ? WORKFLOW_AGENT_LABEL : agentChoiceText(choice)}
						</option>
					))}
				</select>
			</div>
			<label className={styles.label} htmlFor={`${idPrefix}-model`}>
				{isRecovery ? "Recovery model" : "Model"}
			</label>
			<div className={styles.row}>
				<select
					id={`${idPrefix}-model`}
					className="select"
					value={draft.model}
					disabled={fieldsDisabled || !effective}
					title={fieldTitle}
					aria-describedby={fieldDescribedBy}
					onChange={(ev) => setDraft({ ...draft, model: ev.target.value })}
				>
					<option value="">CLI default</option>
					{draftModelShown && (
						<option value={draft.model}>{enabled !== null ? `${draft.model} (not enabled in Settings)` : draft.model}</option>
					)}
					{enabledModels.map((m) => (
						<option key={m.id} value={m.id}>
							{m.label === m.id ? m.id : `${m.label} (${m.id})`}
						</option>
					))}
				</select>
				<button
					type="button"
					className={`btn btn--sm${listing ? " btn--busy" : ""}`}
					disabled={fieldsDisabled || !effective}
					title={fieldTitle}
					aria-describedby={fieldDescribedBy}
					aria-busy={listing}
					aria-label={listing ? "Loading models" : isRecovery ? "List models for the recovery agent" : "List models for the agent"}
					onClick={listModels}
				>
					{listing ? <span className="spinner" aria-hidden="true" /> : "List models"}
				</button>
			</div>
			{control.kind === "picker" && (
				<>
					<label className={styles.label} htmlFor={`${idPrefix}-effort`}>
						{isRecovery ? "Recovery effort" : "Effort"}
					</label>
					<div className={styles.row}>
						<select
							id={`${idPrefix}-effort`}
							className="select"
							value={draft.effort}
							disabled={fieldsDisabled}
							title={fieldTitle}
							aria-describedby={fieldDescribedBy}
								onChange={(ev) => setDraft({ ...draft, effort: ev.target.value })}
						>
							<option value="">{CLI_DEFAULT_EFFORT}</option>
							{effortOptions(control.levels, draft.effort).map((level) => (
								<option key={level} value={level}>
									{level}
								</option>
							))}
						</select>
					</div>
				</>
			)}
			{control.kind === "explain" && <p className="hint">{control.text}</p>}
			<div className={styles.row}>
				<button
					type="button"
					className="btn btn--sm btn--primary"
					disabled={!view.saveEnabled}
					title={view.reason ?? undefined}
					aria-describedby={view.reason === null ? undefined : `${idPrefix}-reason`}
					aria-label={isRecovery ? "Save recovery agent" : "Save agent"}
					onClick={save}
				>
					{saving ? "Saving…" : "Save"}
				</button>
				{view.cancelShown && onCancel && (
					<button
						type="button"
						className="btn btn--sm"
						disabled={view.cancelReason !== null}
						title={view.cancelReason ?? undefined}
						aria-describedby={view.cancelReason === null ? undefined : `${idPrefix}-reason`}
						aria-label="Cancel the pending change of agent"
						onClick={cancel}
					>
						{cancelling ? "Cancelling…" : "Cancel"}
					</button>
				)}
			</div>
			{/* Always shown: the sentence about the new conversation and the handoff (the recovery's note for its agent). */}
			<p className="hint" id={`${idPrefix}-sentence`} data-agent-sentence>
				{view.sentence}
			</p>
			{view.workNote && (
				<p className="hint" data-agent-work>
					{view.workNote}
				</p>
			)}
			{/* Why Save is off, on its own line: a missing permission, a running step, nothing to save, the current agent. */}
			{view.reason && (
				<p className="hint" id={`${idPrefix}-reason`} data-agent-reason>
					{view.reason}
				</p>
			)}
			{view.pendingLine && (
				<p className="msg msg--warn" role="status" data-pending-agent>
					{view.pendingLine}
				</p>
			)}
			{listError && (
				<p className="msg msg--error" role="alert">
					{listError}
				</p>
			)}
			{error && (
				<p className="msg msg--error" role="alert" data-agent-error>
					{error}
				</p>
			)}
		</div>
	);
}

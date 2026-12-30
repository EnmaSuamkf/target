import { useEffect, useRef, useState } from "react";
import { listHostCapabilities } from "../api/client.ts";
import type { RunnerModel, Workflow } from "../api/types.ts";
import { useHostRunners } from "../hooks/useHostCapabilities.ts";
import { recoveryAgentOf } from "../lib/agent.ts";
import {
	CLI_DEFAULT_EFFORT,
	effortControl,
	effortLevels,
	effortOptions,
	effortValue,
	workflowHasEffort,
	workflowHasRecoveryEffort,
} from "../lib/effort.ts";
import styles from "./WorkflowModelFact.module.css";

/**
 * The editable "Model" fact on the workflow detail. The agent is changed with the
 * Agent control (contract B9); this changes only the model, from the next spawn on. Options are CLI
 * default + the models Settings has enabled for this workflow's agent, plus the
 * id the workflow already has even if Settings has since disabled it
 * (grandfathered).
 *
 * The catalog is not fetched with the workflow. "List models" loads it: that
 * request reads each CLI's config and used to stall the hub on every open.
 *
 * `kind="recovery"` is the same picker for the "Recovery model": the model the
 * Failure recovery agent runs with (its own `<agentName>-recovery` hook, same
 * runner). Same options, same source; it is saved through the recovery-model
 * route by the caller's `onSave`.
 *
 * Beside the model sits its Effort: "CLI default" and the levels GET
 * /api/runners returns for the workflow's agent (that request is the cheap one,
 * it never reads a CLI's config). For an agent without levels (Cursor,
 * free-code) one line says that the effort goes in the model id. An older hub
 * returns neither the levels nor the workflow's effort: then nothing is drawn.
 * The effort has its own draft and its own Save, so saving one never resets an
 * unsaved choice in the other.
 */
export function WorkflowModelFact({
	className,
	kind = "model",
	workflow,
	locked,
	disabled,
	disabledTitle,
	onSave,
	onSaveEffort,
}: {
	className?: string | undefined;
	/** Which of the workflow's two models this edits. */
	kind?: "model" | "recovery";
	workflow: Workflow;
	/** A step is running or about to be dispatched: the model can't change right now. */
	locked: boolean;
	disabled: boolean;
	disabledTitle?: string | undefined;
	onSave: (model: string) => Promise<boolean>;
	/** Saves this model's effort ("" = CLI default). Absent: no Effort picker. */
	onSaveEffort?: ((effort: string) => Promise<boolean>) | undefined;
}): React.JSX.Element {
	const isRecovery = kind === "recovery";
	const stored = (isRecovery ? workflow.recoveryModel : workflow.model) ?? "";
	const label = isRecovery ? "Recovery model" : "Model";
	const selectId = `${isRecovery ? "recovery-model" : "model"}-${workflow.id}`;
	// The effort beside it: the levels of the workflow's agent, from GET /api/runners.
	const runners = useHostRunners();
	const hasEffort = onSaveEffort !== undefined && (isRecovery ? workflowHasRecoveryEffort(workflow) : workflowHasEffort(workflow));
	const effortStored = effortValue(isRecovery ? workflow.recoveryEffort : workflow.effort);
	// The agent whose models and levels this lists: a recovery's is its own agent (or the workflow's), not always the workflow's.
	const listAgent = isRecovery ? recoveryAgentOf(workflow) : workflow.harness;
	const effort = hasEffort ? effortControl(effortLevels(runners, listAgent), listAgent) : ({ kind: "none" } as const);
	const effortLabel = isRecovery ? "Recovery effort" : "Effort";
	const effortId = `${isRecovery ? "recovery-effort" : "effort"}-${workflow.id}`;
	const [effortDraft, setEffortDraft] = useState(effortStored);
	const [savingEffort, setSavingEffort] = useState(false);
	const [enabled, setEnabled] = useState<RunnerModel[]>([]);
	// Until the list lands, the stored id is shown plainly rather than as "not enabled".
	const [loaded, setLoaded] = useState(false);
	const [listing, setListing] = useState(false);
	const [listError, setListError] = useState<string | null>(null);
	const [draft, setDraft] = useState(stored);
	const [saving, setSaving] = useState(false);
	// Bumped when the workflow changes so a list requested for the previous one
	// cannot land on this one. The first render does not bump it: the button is
	// already on screen, and a mount-time reset would drop a click that landed
	// before the effect ran.
	const listRequest = useRef(0);
	const listedFor = useRef<{ id: string; harness: string | null } | null>(null);

	useEffect(() => {
		const prev = listedFor.current;
		listedFor.current = { id: workflow.id, harness: listAgent };
		if (!prev || (prev.id === workflow.id && prev.harness === listAgent)) return;
		listRequest.current += 1;
		setEnabled([]);
		setLoaded(false);
		setListing(false);
		setListError(null);
	}, [workflow.id, listAgent]);

	const listModels = (): void => {
		const request = ++listRequest.current;
		setListing(true);
		setListError(null);
		void listHostCapabilities({ models: true })
			.then((caps) => {
				if (listRequest.current !== request) return;
				setEnabled(caps.runners.find((r) => r.id === listAgent)?.models ?? []);
				setLoaded(true);
			})
			.catch(() => {
				if (listRequest.current !== request) return;
				setListError("Couldn't load models. The saved model is still shown.");
			})
			.finally(() => {
				if (listRequest.current === request) setListing(false);
			});
	};

	// The draft follows the saved value (a poll or a save lands a new one) but is
	// never reset by a poll that returns the same thing.
	useEffect(() => {
		setDraft(stored);
	}, [workflow.id, stored]);

	// The same for the effort, on its own: a save of the model leaves this draft
	// alone, and the other way round.
	useEffect(() => {
		setEffortDraft(effortStored);
	}, [workflow.id, effortStored]);
	const effortDirty = effortDraft !== effortStored;

	const storedNotEnabled = stored !== "" && !enabled.some((m) => m.id === stored);
	const grandfathered = storedNotEnabled ? stored : null;
	const dirty = draft !== stored;

	return (
		<div
			className={`${styles.block} ${className ?? ""}`}
			{...(isRecovery ? { "data-workflow-recovery-model": true } : { "data-workflow-model": true })}
		>
			<label className={styles.label} htmlFor={selectId}>
				{label}
			</label>
			{isRecovery && (
				<p className="hint">
					Used by Failure recovery: when a step with &ldquo;Recover on failure&rdquo; fails for good, an agent with this
					model fixes the plan and relaunches the workflow.
				</p>
			)}
			<div className={styles.row}>
				<select
					id={selectId}
					className="select"
					value={draft}
					disabled={disabled || locked || saving}
					title={disabledTitle}
					onChange={(ev) => setDraft(ev.target.value)}
				>
					<option value="">CLI default</option>
					{grandfathered && (
						<option value={grandfathered}>{loaded ? `${grandfathered} (not enabled in Settings)` : grandfathered}</option>
					)}
					{enabled.map((m) => (
						<option key={m.id} value={m.id}>
							{m.label === m.id ? m.id : `${m.label} (${m.id})`}
						</option>
					))}
				</select>
				<button
					type="button"
					className={`btn btn--sm${listing ? " btn--busy" : ""}`}
					disabled={disabled || listing}
					title={disabledTitle}
					aria-busy={listing}
					aria-label={listing ? "Loading models" : isRecovery ? "List models for the recovery model" : undefined}
					onClick={listModels}
				>
					{listing ? <span className="spinner" aria-hidden="true" /> : "List models"}
				</button>
				<button
					type="button"
					className="btn btn--sm btn--primary"
					disabled={disabled || locked || saving || !dirty}
					title={disabledTitle}
					aria-label={isRecovery ? "Save recovery model" : undefined}
					onClick={() => {
						void (async () => {
							setSaving(true);
							try {
								await onSave(draft);
							} finally {
								setSaving(false);
							}
						})();
					}}
				>
					{saving ? "Saving…" : "Save"}
				</button>
			</div>
			{listError && (
				<p className="msg msg--error" role="alert">
					{listError}
				</p>
			)}
			{!loaded && !listError && (
				<p className="hint">List models to choose one enabled in Settings. Until then this stays on the saved value.</p>
			)}
			{effort.kind === "picker" && (
				<>
					<label className={styles.label} htmlFor={effortId}>
						{effortLabel}
					</label>
					<div className={styles.row} data-workflow-effort={isRecovery ? "recovery" : "workflow"}>
						<select
							id={effortId}
							className="select"
							value={effortDraft}
							disabled={disabled || locked || savingEffort}
							title={disabledTitle}
							aria-describedby={`${effortId}-hint`}
							onChange={(ev) => setEffortDraft(ev.target.value)}
						>
							<option value="">{CLI_DEFAULT_EFFORT}</option>
							{effortOptions(effort.levels, effortDraft).map((level) => (
								<option key={level} value={level}>
									{level}
								</option>
							))}
						</select>
						<button
							type="button"
							className="btn btn--sm btn--primary"
							disabled={disabled || locked || savingEffort || !effortDirty}
							title={disabledTitle}
							aria-label={isRecovery ? "Save recovery effort" : "Save effort"}
							onClick={() => {
								void (async () => {
									setSavingEffort(true);
									try {
										await onSaveEffort?.(effortDraft);
									} finally {
										setSavingEffort(false);
									}
								})();
							}}
						>
							{savingEffort ? "Saving…" : "Save"}
						</button>
					</div>
					<p className="hint" id={`${effortId}-hint`}>
						{isRecovery
							? "How much the recovery agent reasons. CLI default never takes the workflow's effort: it is what the agent's CLI is configured with."
							: "How much the agent reasons. CLI default is what the agent's CLI is configured with. Applies from the next step."}
					</p>
				</>
			)}
			{effort.kind === "explain" && (
				<p className="hint" data-workflow-effort-explain>
					<span className={styles.label}>{effortLabel}: </span>
					{effort.text}
				</p>
			)}
			{locked && (
				<p className="hint">
					{isRecovery
						? effort.kind === "picker"
							? "A recovery or a step is running. Change the recovery model or effort once it finishes."
							: "A recovery or a step is running. Change the recovery model once it finishes."
						: effort.kind === "picker"
							? "A step is running. Change the model or the effort once it finishes."
							: "A step is running. Change the model once it finishes."}
				</p>
			)}
			{!isRecovery && workflow.lastSessionId && (
				<p className="msg msg--warn" role="note" data-model-session-warning>
					This workflow already has a session. The next step will request this model, but some CLIs keep the
					session&rsquo;s original model when they resume.
				</p>
			)}
		</div>
	);
}

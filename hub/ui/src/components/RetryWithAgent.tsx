import { useRef, useState } from "react";
import { listHostCapabilities } from "../api/client.ts";
import type { RetryStepWithAgentInput } from "../api/client.ts";
import type { RunnerModel, Step } from "../api/types.ts";
import { useHostRunners } from "../hooks/useHostCapabilities.ts";
import { CLI_DEFAULT_EFFORT, effortControl, effortLevels, effortOptions } from "../lib/effort.ts";
import {
	agentChoiceText,
	agentChoices,
	type AgentDraft,
	draftForAgent,
	RETRY_TITLE,
	type RetryScope,
	retryBodyOf,
	retryPanelView,
} from "../lib/agent.ts";
import styles from "./AgentFact.module.css";

/**
 * "Retry with another agent" on a failed step (contract B4, B9): the agent, its model and its level, and the scope —
 * "Only this step" or "From here on", each with what it does. Every control is drawn from `retryPanelView` (lib/agent.ts):
 * it is off with the reason shown in a line next to it, and tied to that line with aria-describedby and its title.
 *
 * The button that opens the panel is off when no scope can be used. A panel that is open stays open with what was
 * typed. A refused retry keeps what was typed and shows the server's text under the form. A second press while the
 * request runs does nothing.
 *
 * It is drawn inside the step's row of actions: its button is one more button of that row, and the panel (or the reason
 * the button is off) takes a full line of its own under it, at any width (`.retry` and `.wide` in AgentFact.module.css).
 */
export function RetryWithAgent({
	step,
	permissionFor,
	onRetry,
}: {
	step: Step;
	/** The reason for a missing permission for this scope (e.g. "Requires client.workflows.execute"), or null. */
	permissionFor: (scope: RetryScope) => string | null;
	/** Retries with that scope and body: resolves null when the hub accepted it, else the text to show. */
	onRetry: (scope: RetryScope, body: RetryStepWithAgentInput) => Promise<string | null>;
}): React.JSX.Element {
	const runners = useHostRunners();
	const choices = agentChoices(runners ?? []);
	const [open, setOpen] = useState(false);
	const [scope, setScope] = useState<RetryScope>(step.kind === "command" ? "workflow" : "step");
	const [draft, setDraft] = useState<AgentDraft>({ runner: "", model: "", effort: "" });
	const [models, setModels] = useState<Record<string, RunnerModel[]>>({});
	const [listing, setListing] = useState(false);
	const [listError, setListError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const busy = useRef(false);
	const idBase = `retry-agent-${step.id}`;

	const view = retryPanelView({ step, scope, draft, open, listing, saving, permissionFor });
	const chosen = models[draft.runner];
	const enabled = draft.runner && chosen ? chosen.map((m) => m.id) : null;
	const control = draft.runner ? effortControl(effortLevels(runners, draft.runner), draft.runner) : ({ kind: "none" } as const);

	// Each distinct reason is one line under the form; each control points at the line of its own reason.
	const lines = [
		...new Set(
			[view.agent.reason, view.model.reason, view.listModels.reason, view.effort.reason, view.retry.reason].filter(
				(reason): reason is string => reason !== null,
			),
		),
	];
	const lineId = (reason: string | null): string | undefined => (reason === null ? undefined : `${idBase}-reason-${lines.indexOf(reason)}`);

	const listModels = (): void => {
		setListing(true);
		setListError(null);
		void listHostCapabilities({ models: true })
			.then((caps) => {
				const next: Record<string, RunnerModel[]> = {};
				for (const entry of caps.runners) next[entry.id] = entry.models ?? [];
				setModels(next);
			})
			.catch(() => setListError("Couldn't load the models. The current choice is still shown."))
			.finally(() => setListing(false));
	};

	const changeAgent = (next: string): void => {
		const nextModels = next && models[next] ? models[next].map((m) => m.id) : null;
		setDraft(draftForAgent(draft, next, nextModels, effortLevels(runners, next || null)));
	};

	const submit = (): void => {
		if (busy.current || view.retry.disabled) return;
		busy.current = true;
		setSaving(true);
		setError(null);
		void (async () => {
			try {
				const text = await onRetry(scope, retryBodyOf(scope, draft));
				if (text) setError(text);
				else setOpen(false);
			} finally {
				busy.current = false;
				setSaving(false);
			}
		})();
	};

	return (
		<div className={styles.retry} data-retry-with-agent>
			<button
				type="button"
				className="btn btn--sm"
				disabled={view.open.disabled}
				title={view.open.reason ?? undefined}
				aria-describedby={!open && view.open.reason ? `${idBase}-open-reason` : undefined}
				aria-expanded={open}
				aria-controls={`${idBase}-panel`}
				onClick={() => setOpen((value) => !value)}
			>
				{RETRY_TITLE}
			</button>
			{!open && view.open.reason && (
				<p className={`hint ${styles.wide}`} id={`${idBase}-open-reason`} data-retry-open-reason>
					{view.open.reason}
				</p>
			)}
			{open && (
				<fieldset id={`${idBase}-panel`} className={`${styles.wide} ${styles.panel}`}>
					<legend className={styles.label}>{RETRY_TITLE}</legend>
					<label className={styles.label} htmlFor={`${idBase}-agent`}>
						Agent
					</label>
					<div className={styles.row}>
						<select
							id={`${idBase}-agent`}
							className="select"
							value={draft.runner}
							disabled={view.agent.disabled}
							title={view.agent.reason ?? undefined}
							aria-describedby={lineId(view.agent.reason)}
							onChange={(ev) => changeAgent(ev.target.value)}
						>
							<option value="">Choose an agent</option>
							{choices.map((choice) => (
								<option key={choice.value} value={choice.value}>
									{agentChoiceText(choice)}
								</option>
							))}
						</select>
					</div>
					<label className={styles.label} htmlFor={`${idBase}-model`}>
						Model
					</label>
					<div className={styles.row}>
						<select
							id={`${idBase}-model`}
							className="select"
							value={draft.model}
							disabled={view.model.disabled}
							title={view.model.reason ?? undefined}
							aria-describedby={lineId(view.model.reason)}
							onChange={(ev) => setDraft({ ...draft, model: ev.target.value })}
						>
							<option value="">CLI default</option>
							{(enabled ?? []).map((id) => (
								<option key={id} value={id}>
									{id}
								</option>
							))}
						</select>
						<button
							type="button"
							className={`btn btn--sm${listing ? " btn--busy" : ""}`}
							disabled={view.listModels.disabled}
							title={view.listModels.reason ?? undefined}
							aria-describedby={lineId(view.listModels.reason)}
							aria-busy={listing}
							onClick={listModels}
						>
							{listing ? <span className="spinner" aria-hidden="true" /> : "List models"}
						</button>
					</div>
					{listError && (
						<p className="msg msg--error" role="alert">
							{listError}
						</p>
					)}
					{control.kind === "picker" && (
						<>
							<label className={styles.label} htmlFor={`${idBase}-effort`}>
								Effort
							</label>
							<div className={styles.row}>
								<select
									id={`${idBase}-effort`}
									className="select"
									value={draft.effort}
									disabled={view.effort.disabled}
									title={view.effort.reason ?? undefined}
									aria-describedby={lineId(view.effort.reason)}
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
					{lines.map((line, index) => (
						<p key={line} id={`${idBase}-reason-${index}`} className="hint" data-retry-reason>
							{line}
						</p>
					))}
					<div role="radiogroup" aria-label="Which steps run on that agent" className={styles.scopes}>
						{view.scopes.map((choice) => (
							<div key={choice.scope} className={styles.scope}>
								<label className={styles.label}>
									<input
										type="radio"
										name={`${idBase}-scope`}
										value={choice.scope}
										checked={scope === choice.scope}
										disabled={choice.disabled}
										title={choice.reason ?? undefined}
										aria-describedby={[`${idBase}-${choice.scope}-hint`, choice.reason ? `${idBase}-${choice.scope}-reason` : null]
											.filter(Boolean)
											.join(" ")}
										onChange={() => setScope(choice.scope)}
									/>{" "}
									{choice.label}
								</label>
								<p className="hint" id={`${idBase}-${choice.scope}-hint`}>
									{choice.explanation}
								</p>
								{choice.reason && (
									<p className="hint" id={`${idBase}-${choice.scope}-reason`}>
										{choice.reason}
									</p>
								)}
							</div>
						))}
					</div>
					<div className={styles.row}>
						<button
							type="button"
							className="btn btn--sm btn--primary"
							disabled={view.retry.disabled}
							title={view.retry.reason ?? undefined}
							aria-describedby={lineId(view.retry.reason)}
							aria-label={`Retry with another agent: ${scope === "step" ? "only this step" : "from here on"}`}
							onClick={submit}
						>
							{saving ? "Retrying…" : "Retry"}
						</button>
					</div>
					{error && (
						<p className="msg msg--error" role="alert" data-retry-error>
							{error}
						</p>
					)}
				</fieldset>
			)}
		</div>
	);
}

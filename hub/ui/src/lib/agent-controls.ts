/**
 * The workflow page's agent card (docs/mockups/agent-controls-proposal.html): one card with three rows, Agent, Model and
 * effort, and Failure recovery, each with one Change button, and the editor each row opens. The rules the editors share
 * (the drafts, the Save reasons, the pending change, the request bodies) stay in agent.ts and effort.ts. This module puts
 * them together into what a row shows, what an editor offers, and the request its Save and Cancel send.
 *
 * Pure functions over plain data, free of React, so the hub's node:test suite (hub/ui-agent-controls.test.ts) loads them
 * without a DOM. Nothing here lists an agent, a model or an effort level: every choice comes from GET /api/runners, in the
 * order the hub gives them (its models come with `?models=1`). The card is drawn only for a workflow whose answer carries
 * `agentChange` and `recoveryRunner`; an older hub gets none of it, and no new field is sent for it.
 */
import type { RunnerAvailability, RunnerModel, Workflow } from "../api/types.ts";
import type { RecoveryAgentInput, WorkflowAgentInput } from "../api/client.ts";
import {
	agentChangeBody,
	agentChoiceText,
	agentChoices,
	agentControlView,
	agentDraftOf,
	draftForAgent,
	isAgentChange,
	pendingAgentLine,
	recoveryAgentBody,
	recoveryAgentChoices,
	recoveryAgentOf,
	recoveryDraftOf,
	SAVING_REASON,
	sameDraft,
	workflowHasAgentChange,
	workflowHasRecoveryAgent,
	WORKFLOW_AGENT_LABEL,
} from "./agent.ts";
import type { AgentChoice, AgentDraft } from "./agent.ts";
import { CLI_DEFAULT_EFFORT, effortControl, effortLevels, effortOptions } from "./effort.ts";
import type { EffortControl } from "./effort.ts";
import { modelLabel, runnerLabel } from "./standalone.ts";

// --- what runs on the workflow ----------------------------------------------------------------

/** What runs on a workflow now: a step (status `running`), a Failure recovery (status `recovering`), or neither. */
export interface Activity {
	stepRunning: boolean;
	recovering: boolean;
}

export function activityOf(workflow: Pick<Workflow, "status">): Activity {
	return { stepRunning: workflow.status === "running", recovering: workflow.status === "recovering" };
}

// --- the card ---------------------------------------------------------------------------------

/** The fields of a workflow's answer the card reads. */
export type AgentCardWorkflow = Pick<
	Workflow,
	"harness" | "model" | "effort" | "agentChange" | "recoveryRunner" | "recoveryModel" | "recoveryEffort" | "lastSessionId"
>;

/** The three rows of the card, in the order the mockup shows them. */
export type AgentRowKey = "agent" | "modelEffort" | "recovery";

export const ROW_LABELS: Record<AgentRowKey, string> = {
	agent: "Agent",
	modelEffort: "Model and effort",
	recovery: "Failure recovery",
};

const AGENT_HINT = "Runs every step. A change starts a new conversation with a handoff.";
const MODEL_EFFORT_HINT = "Applies from the next step.";
const MODEL_EFFORT_LOCKED = "Locked while a step runs.";
const RECOVERY_HINT = "Used when a step fails for good. It relaunches the workflow.";
const RECOVERY_LOCKED = "Locked while a step or a recovery runs.";

/** Why the Model and effort editor's Save and fields are off while a step runs. */
export const MODEL_EFFORT_LOCKED_REASON = "A step is running. Model and effort change once it finishes.";
/** The note under the Model and effort editor: the change applies from the next step. */
export const MODEL_EFFORT_NOTICE = "Applies from the next step.";
/** The same note for a workflow that already has a session: some CLIs keep the session's model when they resume. */
export const MODEL_EFFORT_SESSION_NOTICE =
	"Applies from the next step. This workflow already has a session, and some CLIs keep the model of that session when they resume.";
const NOTHING_TO_SAVE = "Nothing to save.";

/** The text of an agent in a row: its label, or "—" when the workflow has none. */
function agentName(harness: string | null | undefined): string {
	return harness ? runnerLabel(harness) : "—";
}

/** The Failure recovery's agent in its row: the workflow's own when none is set. */
function recoveryAgentName(recoveryRunner: string | null | undefined): string {
	return recoveryRunner ? runnerLabel(recoveryRunner) : WORKFLOW_AGENT_LABEL;
}

/** A row's Change button: off with the missing permission's reason; off without one while locked or busy. */
function changeOf(permission: string | null, locked: boolean, busy: boolean): { disabled: boolean; reason: string | null } {
	return { disabled: permission !== null || locked || busy, reason: permission };
}

export interface AgentCardRow {
	key: AgentRowKey;
	label: string;
	/** What is active now: the agent; the model and the effort; the recovery's agent, model and effort. */
	value: string;
	/** The line under the value. While the row is locked it says why. */
	hint: string;
	locked: boolean;
	/** The Change button. `reason` is set only for a missing permission; a locked row says why in its hint. */
	change: { disabled: boolean; reason: string | null };
}

/** The change waiting for the work in flight, with its Cancel: "Changes to <agent> at the next step". */
export interface PendingChange {
	line: string;
	cancel: { disabled: boolean; reason: string | null };
}

export interface AgentCard {
	/** The chip at the top of the card: "Step running", "Recovery running" or "Idle". */
	chip: string;
	/** The pending change, or null when none waits. */
	pending: PendingChange | null;
	/** Always the three rows, in order. */
	rows: AgentCardRow[];
}

export interface AgentCardInput {
	workflow: AgentCardWorkflow;
	activity: Activity;
	/** The reason each row needs a permission the operator lacks (`missingPermissionText`), per row; Cancel uses the Agent's. */
	permissions: Partial<Record<AgentRowKey, string | null>>;
	/** A request of the card is in flight: no Change starts another one. */
	busy: boolean;
}

/**
 * Whether the card is drawn at all: the answer carries `agentChange` and `recoveryRunner`, as a hub that knows the agent
 * controls always sends both. Without them the page shows none of the new controls and sends none of their fields.
 */
export function agentCardShown(workflow: Pick<Workflow, "agentChange" | "recoveryRunner">): boolean {
	return workflowHasAgentChange(workflow) && workflowHasRecoveryAgent(workflow);
}

/** The card for a workflow, or null when the hub's answer has none of the agent controls. */
export function agentCard(input: AgentCardInput): AgentCard | null {
	const { workflow, activity, busy } = input;
	if (!agentCardShown(workflow)) return null;
	const permission = (row: AgentRowKey): string | null => input.permissions[row] ?? null;
	const modelEffortLocked = activity.stepRunning;
	const recoveryLocked = activity.stepRunning || activity.recovering;
	const rows: AgentCardRow[] = [
		{
			key: "agent",
			label: ROW_LABELS.agent,
			value: agentName(workflow.harness),
			hint: AGENT_HINT,
			locked: false,
			change: changeOf(permission("agent"), false, busy),
		},
		{
			key: "modelEffort",
			label: ROW_LABELS.modelEffort,
			value: `${modelLabel(workflow.model)} · ${workflow.effort || CLI_DEFAULT_EFFORT}`,
			hint: modelEffortLocked ? MODEL_EFFORT_LOCKED : MODEL_EFFORT_HINT,
			locked: modelEffortLocked,
			change: changeOf(permission("modelEffort"), modelEffortLocked, busy),
		},
		{
			key: "recovery",
			label: ROW_LABELS.recovery,
			value: `${recoveryAgentName(workflow.recoveryRunner)} · ${modelLabel(workflow.recoveryModel)} · ${workflow.recoveryEffort || CLI_DEFAULT_EFFORT}`,
			hint: recoveryLocked ? RECOVERY_LOCKED : RECOVERY_HINT,
			locked: recoveryLocked,
			change: changeOf(permission("recovery"), recoveryLocked, busy),
		},
	];
	const pending: PendingChange | null = workflow.agentChange
		? {
				line: pendingAgentLine(workflow.agentChange),
				cancel: { disabled: permission("agent") !== null || busy, reason: permission("agent") },
			}
		: null;
	const chip = activity.stepRunning ? "Step running" : activity.recovering ? "Recovery running" : "Idle";
	return { chip, pending, rows };
}

// --- the pickers ------------------------------------------------------------------------------

/** One choice of a picker: its value ("" = the CLI default, or the workflow's own agent) and its text. */
export interface PickerOption {
	value: string;
	label: string;
}

/** An agent choice as a picker shows it; `text` says "(not installed)" where the agent is not on this host, and `note` is the line beside it. */
export interface AgentOption {
	value: string;
	text: string;
	installed: boolean;
	note: string | null;
}

/** The notes beside the choices of the Agent and the Failure recovery (docs/mockups/agent-controls-proposal.html). */
export const CURRENT_AGENT_NOTE = "Current agent";
export const EFFORT_IN_MODEL_ID_NOTE = "Effort goes in the model id";
export const HANDOFF_NOTE = "New conversation, with a handoff";
export const WORKFLOW_AGENT_NOTE = "Same agent as the workflow";

/** What sits beside a model picker for an agent: nothing, the line that says its effort goes in the model id, or a picker. */
export type EffortPanel = { kind: "none" } | { kind: "explain"; text: string } | { kind: "picker"; options: PickerOption[] };

/** Whether a control is off, and for which visible reason. */
export interface Gate {
	disabled: boolean;
	reason: string | null;
}

function toAgentOption(choice: AgentChoice, note: string | null): AgentOption {
	return { value: choice.value, text: agentChoiceText(choice), installed: choice.installed, note };
}

/** The note of an agent's choice: the current one; an agent that takes its effort in the model id; any other one is a handoff. */
function agentNote(value: string, current: string | null, runners: readonly RunnerAvailability[]): string {
	if (value === current) return CURRENT_AGENT_NOTE;
	const levels = effortLevels(runners, value);
	return levels !== null && levels.length === 0 ? EFFORT_IN_MODEL_ID_NOTE : HANDOFF_NOTE;
}

/** The agents to choose from, in the hub's order, from GET /api/runners. Nothing is listed here. */
export function agentOptions(runners: readonly RunnerAvailability[], current: string | null = null): AgentOption[] {
	return agentChoices(runners).map((choice) => toAgentOption(choice, agentNote(choice.value, current, runners)));
}

/** The Failure recovery's agents: "Workflow's agent" first (value ""), then the agents the hub lists. */
export function recoveryAgentOptions(runners: readonly RunnerAvailability[]): AgentOption[] {
	return recoveryAgentChoices(runners).map((choice) => toAgentOption(choice, choice.value === "" ? WORKFLOW_AGENT_NOTE : null));
}

/** The heading of an editor as the operator reads it: the Model and effort names the agent its models and levels belong to. */
export function editorTitle(kind: AgentRowKey, harness: string | null | undefined): string {
	if (kind === "agent") return "Change agent";
	if (kind === "modelEffort") return `Model and effort · ${agentName(harness)}`;
	return "Failure recovery agent";
}

/** The draft an Agent editor opens with: the change waiting for the work in flight when there is one, else the workflow's own. */
export function openingAgentDraft(workflow: AgentCardWorkflow): AgentDraft {
	const change = workflow.agentChange;
	return change ? { runner: change.runner, model: change.model ?? "", effort: change.effort ?? "" } : agentDraftOf(workflow);
}

/** The models GET /api/runners?models=1 lists for `runner`, in its order; null when not loaded or the agent is unknown. */
export function modelsOf(
	runners: readonly RunnerAvailability[] | null | undefined,
	runner: string | null | undefined,
): RunnerModel[] | null {
	if (!runners || !runner) return null;
	const entry = runners.find((candidate) => candidate.id === runner);
	return entry && Array.isArray(entry.models) ? entry.models : null;
}

/** A model as a picker shows it: its label, then its id in brackets when the label is another word. */
function modelText(model: RunnerModel): string {
	return model.label === model.id ? model.id : `${model.label} (${model.id})`;
}

/**
 * The model picker: "CLI default" first, then the listed models. A stored model the agent no longer lists is kept in the
 * picker, so it never shows a value the draft does not hold. Null until the models are listed.
 */
export function modelOptions(models: readonly RunnerModel[] | null, stored: string): PickerOption[] | null {
	if (models === null) return null;
	const listed = models.map((model) => ({ value: model.id, label: modelText(model) }));
	const kept =
		stored !== "" && !models.some((model) => model.id === stored) ? [{ value: stored, label: stored }, ...listed] : listed;
	return [{ value: "", label: modelLabel(null) }, ...kept];
}

/** The model picker's options as they are drawn: `modelOptions`, or until the list is loaded the CLI default and the stored model alone. */
export function modelChoices(models: readonly RunnerModel[] | null, stored: string): PickerOption[] {
	return modelOptions(models, stored) ?? [{ value: "", label: modelLabel(null) }, ...(stored !== "" ? [{ value: stored, label: stored }] : [])];
}

/**
 * The runners answer with the models a list has loaded merged in: an agent whose models were listed carries them, the others
 * keep what they had. `listed` is null (or has no entry for an agent) until the operator asks for the models.
 */
export function runnersWithModels(
	runners: readonly RunnerAvailability[],
	listed: Partial<Record<string, RunnerModel[]>> | null,
): RunnerAvailability[] {
	return runners.map((runner) => {
		const models = listed?.[runner.id];
		return models === undefined ? runner : { ...runner, models };
	});
}

/** The effort beside a model picker: a picker of the agent's levels, the line for an agent that takes its effort in the model id, or nothing. */
export function effortPanel(levels: string[] | null, runner: string | null | undefined, stored: string): EffortPanel {
	const control: EffortControl = effortControl(levels, runner);
	if (control.kind === "none") return { kind: "none" };
	if (control.kind === "explain") return { kind: "explain", text: control.text };
	const options = [{ value: "", label: CLI_DEFAULT_EFFORT }, ...effortOptions(control.levels, stored).map((level) => ({ value: level, label: level }))];
	return { kind: "picker", options };
}

// --- the editors ------------------------------------------------------------------------------

/** What every editor reads: the workflow, the runners answer, what runs, the missing permission (or null), and a request in flight. */
export interface EditorInput {
	workflow: AgentCardWorkflow;
	runners: readonly RunnerAvailability[];
	activity: Activity;
	permission: string | null;
	saving: boolean;
}

export interface AgentEditorView {
	agents: AgentOption[];
	/** Whether the draft names another agent than the workflow's: the fields and the handoff notice are for that case only. */
	changed: boolean;
	/** The models of the agent the draft names; null until the hub lists them. */
	models: PickerOption[] | null;
	effort: EffortPanel;
	/** The fields are off while a request runs, or for a missing permission. */
	fields: Gate;
	/** The handoff notice: only once the agent is a different one. */
	notice: string | null;
	/** While a step runs: the change applies at the next step, and Save still works. */
	workNote: string | null;
	save: { label: string; disabled: boolean; reason: string | null };
}

/** The Agent editor for a draft (its agent, model and effort, saved together). */
export function agentEditorView(input: EditorInput & { draft: AgentDraft }): AgentEditorView {
	const { workflow, draft, runners, activity } = input;
	const current = workflow.harness;
	const view = agentControlView({
		kind: "agent",
		draft,
		stored: agentDraftOf(workflow),
		current,
		pending: workflow.agentChange ?? null,
		locked: activity.stepRunning,
		permission: input.permission,
		saving: input.saving,
	});
	const changed = isAgentChange(draft, current);
	return {
		agents: agentOptions(runners, current),
		changed,
		models: modelOptions(modelsOf(runners, draft.runner), draft.model),
		effort: effortPanel(effortLevels(runners, draft.runner), draft.runner, draft.effort),
		fields: { disabled: view.fieldsReason !== null, reason: view.fieldsReason },
		notice: changed ? view.sentence : null,
		workNote: view.workNote,
		save: {
			label: changed ? `Switch to ${runnerLabel(draft.runner)}` : "Save",
			disabled: !view.saveEnabled,
			reason: view.reason,
		},
	};
}

export interface ModelEffortEditorView {
	/** The agent the model and the effort belong to: the workflow's own. */
	agent: string;
	models: PickerOption[] | null;
	effort: EffortPanel;
	fields: Gate;
	notice: string;
	save: { label: string; disabled: boolean; reason: string | null };
}

/** The Model and effort editor: the model and the effort of the workflow's own agent, applied from its next step. */
export function modelEffortEditorView(input: EditorInput & { draft: Pick<AgentDraft, "model" | "effort"> }): ModelEffortEditorView {
	const { workflow, draft, runners, activity } = input;
	const stored = agentDraftOf(workflow);
	const fieldsReason =
		input.permission ??
		(activity.stepRunning ? MODEL_EFFORT_LOCKED_REASON : null) ??
		(input.saving ? SAVING_REASON : null);
	const unchanged = sameDraft({ ...stored, model: draft.model, effort: draft.effort }, stored);
	return {
		agent: agentName(workflow.harness),
		models: modelOptions(modelsOf(runners, stored.runner), draft.model),
		effort: effortPanel(effortLevels(runners, stored.runner), stored.runner, draft.effort),
		fields: { disabled: fieldsReason !== null, reason: fieldsReason },
		notice: workflow.lastSessionId ? MODEL_EFFORT_SESSION_NOTICE : MODEL_EFFORT_NOTICE,
		save: {
			label: "Save model and effort",
			disabled: fieldsReason !== null || unchanged,
			reason: fieldsReason ?? (unchanged ? NOTHING_TO_SAVE : null),
		},
	};
}

export interface RecoveryEditorView {
	agents: AgentOption[];
	/** The models of the agent the recovery runs with: its own, or the workflow's when it has none. */
	models: PickerOption[] | null;
	effort: EffortPanel;
	fields: Gate;
	notice: string;
	save: { label: string; disabled: boolean; reason: string | null };
}

/** The Failure recovery editor: the same parts as the Agent editor, with "Workflow's agent" as its first choice. */
export function recoveryEditorView(input: EditorInput & { draft: AgentDraft }): RecoveryEditorView {
	const { workflow, draft, runners, activity } = input;
	const view = agentControlView({
		kind: "recovery",
		draft,
		stored: recoveryDraftOf(workflow),
		current: workflow.harness,
		pending: null,
		locked: activity.stepRunning || activity.recovering,
		permission: input.permission,
		saving: input.saving,
	});
	// The agent the recovery's model and effort are chosen from: its own, else the workflow's.
	const agent = recoveryAgentOf({ recoveryRunner: draft.runner || null, harness: workflow.harness });
	return {
		agents: recoveryAgentOptions(runners),
		models: modelOptions(modelsOf(runners, agent), draft.model),
		effort: effortPanel(effortLevels(runners, agent), agent, draft.effort),
		fields: { disabled: view.fieldsReason !== null, reason: view.fieldsReason },
		notice: view.sentence,
		save: { label: "Save recovery agent", disabled: !view.saveEnabled, reason: view.reason },
	};
}

// --- drafts that follow the agent -------------------------------------------------------------

/**
 * The draft after the operator picks `pick` as its agent: the model and the effort the new agent does not have are cleared
 * (`draftForAgent`), and a pick that is the same agent keeps them. `fallback` is the workflow's agent, which the Failure
 * recovery's "" stands for. A model or effort list not loaded yet clears what it cannot confirm.
 */
export function draftAfterPick(
	draft: AgentDraft,
	pick: string,
	runners: readonly RunnerAvailability[],
	fallback: string | null,
): AgentDraft {
	const before = draft.runner || fallback || "";
	const after = pick || fallback || "";
	if (before === after) return { ...draft, runner: pick };
	const models = modelsOf(runners, after);
	return draftForAgent(
		draft,
		pick,
		models === null ? null : models.map((model) => model.id),
		effortLevels(runners, after),
	);
}

// --- the requests -----------------------------------------------------------------------------

function workflowPath(workflowId: string): string {
	return `/api/workflows/${encodeURIComponent(workflowId)}`;
}

/** PATCH .../agent: the new agent with its model and effort (an empty one is null, the CLI default). Never a recovery field. */
export function agentChangeRequest(workflowId: string, draft: AgentDraft): { method: "PATCH"; path: string; body: WorkflowAgentInput } {
	return { method: "PATCH", path: `${workflowPath(workflowId)}/agent`, body: agentChangeBody(draft) };
}

/** DELETE .../agent: Cancel of the change waiting for the work in flight. */
export function cancelAgentChangeRequest(workflowId: string): { method: "DELETE"; path: string } {
	return { method: "DELETE", path: `${workflowPath(workflowId)}/agent` };
}

/** PATCH .../recovery-agent: the recovery's agent with its model and effort; an empty agent is the workflow's own. */
export function recoveryAgentRequest(workflowId: string, draft: AgentDraft): { method: "PATCH"; path: string; body: RecoveryAgentInput } {
	return { method: "PATCH", path: `${workflowPath(workflowId)}/recovery-agent`, body: recoveryAgentBody(draft) };
}

/**
 * The model and the effort a Model and effort Save changes: only the ones that differ from the workflow's, in the form the
 * existing setters take ("" is the CLI default). Nothing that did not change is sent.
 */
export function modelEffortChanges(
	draft: Pick<AgentDraft, "model" | "effort">,
	stored: Pick<AgentDraft, "model" | "effort">,
): { model?: string; effort?: string } {
	return {
		...(draft.model !== stored.model ? { model: draft.model } : {}),
		...(draft.effort !== stored.effort ? { effort: draft.effort } : {}),
	};
}

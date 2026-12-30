/**
 * The agent controls of the workflow page and of the dialogs that create and clone a workflow (contract B9): the
 * Agent (its agent, model and effort, saved together), the change waiting for the work in flight, "Retry with another
 * agent", the Failure recovery's agent, the agent each step ran with, and the recovery block of the create and clone
 * dialogs.
 *
 * Pure functions over plain data, so the hub's node:test suite (hub/ui-workflow-agent.test.ts) loads them without a
 * DOM. Nothing here lists an agent: every choice comes from GET /api/runners, in the order the hub gives them. And a
 * control is drawn only when the hub's answer has its key (`agentChange`, `recoveryRunner`, `ranWith`, or the
 * `workflowAgents` marker): an older hub gets none of them, and no new field is sent for it.
 */
import type { AgentChange, RanWith, RunnerAvailability, Step, Workflow } from "../api/types.ts";
import type { RecoveryAgentInput, RetryStepWithAgentInput, WorkflowAgentInput } from "../api/client.ts";
import { effortForAgent, plannerAgentLine } from "./effort.ts";
import { runnerLabel } from "./standalone.ts";

/** The first choice of the Failure recovery's agent: no agent of its own, the workflow's. */
export const WORKFLOW_AGENT_LABEL = "Workflow's agent";

/** What the Agent control says about the new conversation (the change starts one, with a handoff). */
export const NEW_CONVERSATION_SENTENCE =
	"The new agent starts a new conversation with a handoff: it gets the workflow's context and the work already done, not the old conversation.";

/** The labels of the two retry choices, and of the button that opens them. */
export const RETRY_TITLE = "Retry with another agent";
export const RETRY_ONLY_LABEL = "Only this step";
export const RETRY_FROM_HERE_LABEL = "From here on";

/** A draft in the Agent, the Failure recovery and the retry forms: an agent ("" = none chosen), a model ("" = CLI default), a level ("" = CLI default). */
export interface AgentDraft {
	runner: string;
	model: string;
	effort: string;
}

// --- what the hub's answer has (an older hub has none of these keys) -------------------------

/** Whether the hub's runners answer says it can change workflow agents. Absent on an older hub. */
export function hubHasWorkflowAgents(caps: { workflowAgents?: boolean } | null | undefined): boolean {
	return caps?.workflowAgents === true;
}

/**
 * The reason a control is disabled for the permissions the operator lacks: "Requires <a> and <b>" (both are needed, as
 * for a retry's scope), or null when none is missing. The same words as hooks/usePermissions.ts's `requires`.
 */
export function missingPermissionText(missing: readonly string[]): string | null {
	return missing.length === 0 ? null : `Requires ${missing.join(" and ")}`;
}

/** Whether a workflow's answer carries the Agent control's field (`agentChange`). */
export function workflowHasAgentChange(workflow: Pick<Workflow, "agentChange">): boolean {
	return workflow.agentChange !== undefined;
}

/** Whether a workflow's answer carries the Failure recovery's agent (`recoveryRunner`). */
export function workflowHasRecoveryAgent(workflow: Pick<Workflow, "recoveryRunner">): boolean {
	return workflow.recoveryRunner !== undefined;
}

/** Whether a step's answer carries the agent its last run used (`ranWith`). */
export function stepHasRanWith(step: Pick<Step, "ranWith">): boolean {
	return step.ranWith !== undefined;
}

// --- the choices ------------------------------------------------------------------------------

export interface AgentChoice {
	value: string;
	label: string;
	installed: boolean;
}

/** The agents GET /api/runners returns, in its order: each with its label and whether it is installed here. */
export function agentChoices(runners: readonly RunnerAvailability[]): AgentChoice[] {
	return runners.map((runner) => ({ value: runner.id, label: runnerLabel(runner.id), installed: runner.installed }));
}

/** The text of one choice in a select: an agent not installed on this host says so. */
export function agentChoiceText(choice: AgentChoice): string {
	return choice.installed ? choice.label : `${choice.label} (not installed)`;
}

/** The Failure recovery's choices: "Workflow's agent" first (value ""), then the agents. */
export function recoveryAgentChoices(runners: readonly RunnerAvailability[]): AgentChoice[] {
	return [{ value: "", label: WORKFLOW_AGENT_LABEL, installed: true }, ...agentChoices(runners)];
}

// --- drafts that follow the agent --------------------------------------------------------------

/** A model the agent does not have is cleared. `enabled` is that agent's enabled model ids, null until the list is loaded: then nothing is kept. */
export function modelForAgent(model: string, enabled: readonly string[] | null): string {
	return model !== "" && enabled !== null && enabled.includes(model) ? model : "";
}

/**
 * The draft after the agent changed to `runner`: its model and its level are kept only when that agent has them
 * (`enabled`: its enabled model ids, null until listed; `levels`: its effort levels, null when unknown). Changing the
 * agent in a form clears what the new one does not have (contract B9).
 */
export function draftForAgent(
	draft: AgentDraft,
	runner: string,
	enabled: readonly string[] | null,
	levels: readonly string[] | null,
): AgentDraft {
	return {
		runner,
		model: modelForAgent(draft.model, enabled),
		effort: effortForAgent(draft.effort, levels === null ? null : [...levels]),
	};
}

/** The Agent control's starting draft: the workflow's own agent, model and effort. The agent is the current one, so Save waits for another. */
export function agentDraftOf(workflow: Pick<Workflow, "harness" | "model" | "effort">): AgentDraft {
	return { runner: workflow.harness ?? "", model: workflow.model ?? "", effort: workflow.effort ?? "" };
}

/** The Failure recovery's draft: its own agent ("" = the workflow's), its model and its effort. */
export function recoveryDraftOf(workflow: Pick<Workflow, "recoveryRunner" | "recoveryModel" | "recoveryEffort">): AgentDraft {
	return { runner: workflow.recoveryRunner ?? "", model: workflow.recoveryModel ?? "", effort: workflow.recoveryEffort ?? "" };
}

// --- the Agent control (the workflow page) ---------------------------------------------------------

/** Whether the draft asks for a change: an agent other than the one the workflow runs. */
export function isAgentChange(draft: AgentDraft, current: string | null): boolean {
	return draft.runner !== "" && draft.runner !== current;
}

/** The body of PATCH .../agent: the agent, its model and its effort, empty = null (the CLI default). Never a recovery field. */
export function agentChangeBody(draft: AgentDraft): WorkflowAgentInput {
	return { runner: draft.runner, model: draft.model === "" ? null : draft.model, effort: draft.effort === "" ? null : draft.effort };
}

/** The reason a Save or a field is off while its request is in flight. */
export const SAVING_REASON = "Saving…";
const CANCELLING_REASON = "Cancelling…";
const RECOVERY_LOCKED_REASON = "A recovery or a step is running. Change the recovery agent once it finishes.";
/** Shown next to the Agent while a step runs: the change is stored and waits for the work in flight (contract B1). */
export const AGENT_RUNNING_NOTE = "A step is running. The change will be applied at the next step.";

/**
 * Why the Agent's Save is disabled, or null when it may be pressed. `permission` is the reason the caller found for a
 * missing permission (e.g. "Requires client.workflows.manage"), or null. A running step does not stop it: the change
 * waits for the next step (contract B1), so it is no reason here. The order is the order the operator meets them.
 */
export function agentSaveBlock(input: {
	draft: AgentDraft;
	current: string | null;
	permission: string | null;
	saving: boolean;
	cancelling?: boolean;
}): string | null {
	if (input.permission) return input.permission;
	if (input.saving) return SAVING_REASON;
	if (input.cancelling) return CANCELLING_REASON;
	if (!isAgentChange(input.draft, input.current)) return "Choose another agent. The model and the effort of the current agent are changed in Model and Effort.";
	return null;
}

/**
 * The draft after the workflow's stored agent, model or effort changed under an open form (a refresh, "From here on", a
 * change made through the API). A draft the operator has not touched (it equals the earlier stored values) takes the
 * new ones; a draft the operator changed stays as it is (contract B9).
 */
export function draftAfterStoredChange(draft: AgentDraft, previous: AgentDraft, next: AgentDraft): AgentDraft {
	return sameDraft(draft, previous) ? { ...next } : draft;
}

/** Whether two drafts hold the same agent, model and level. */
export function sameDraft(a: AgentDraft, b: AgentDraft): boolean {
	return a.runner === b.runner && a.model === b.model && a.effort === b.effort;
}

/** Why the Failure recovery's Save is disabled, or null. Nothing changed is nothing to save. */
export function recoverySaveBlock(input: {
	draft: AgentDraft;
	stored: AgentDraft;
	locked: boolean;
	permission: string | null;
	saving: boolean;
}): string | null {
	if (input.permission) return input.permission;
	if (input.locked) return RECOVERY_LOCKED_REASON;
	if (input.saving) return SAVING_REASON;
	if (sameDraft(input.draft, input.stored)) return "Nothing to save.";
	return null;
}

/** What the Failure recovery's control says about where its agent runs (always shown, like the Agent's sentence). */
export const RECOVERY_NOTE = "The recovery agent runs with this model and effort, in the workflow's permission mode and sandbox.";

/**
 * What an Agent control (or the recovery's) shows in one state. Each part is its own line, so none hides another:
 *  - `sentence` is always shown: the new conversation and its handoff for the Agent, where the recovery runs for its agent;
 *  - `reason` is why Save is off (a missing permission, a request in flight, nothing to save, the current agent), or null;
 *  - `workNote` is shown while a step runs: the change is applied at the next step, and Save still works;
 *  - `pendingLine` is "Changes to <agent> at the next step" while a change waits, and `cancelShown` offers Cancel then;
 *  - `cancelReason` is why Cancel is off (a missing permission, a cancel in flight), or null;
 *  - `fieldsReason` is why the agent, model, List models and effort are off (the recovery's lock included), or null.
 */
export interface AgentControlView {
	sentence: string;
	reason: string | null;
	workNote: string | null;
	pendingLine: string | null;
	cancelShown: boolean;
	cancelReason: string | null;
	fieldsReason: string | null;
	saveEnabled: boolean;
}

/** What one Agent or recovery-agent control shows, given its draft, the stored value, the pending change and the state. */
export function agentControlView(input: {
	kind: "agent" | "recovery";
	draft: AgentDraft;
	stored: AgentDraft;
	current: string | null;
	pending: AgentChange | null;
	/** A step (or a recovery) runs: it locks the recovery's agent; the Agent stays usable and says the change waits. */
	locked: boolean;
	permission: string | null;
	saving: boolean;
	cancelling?: boolean;
}): AgentControlView {
	const recovery = input.kind === "recovery";
	const cancelling = input.cancelling === true;
	const reason = recovery
		? recoverySaveBlock({ draft: input.draft, stored: input.stored, locked: input.locked, permission: input.permission, saving: input.saving })
		: agentSaveBlock({ draft: input.draft, current: input.current, permission: input.permission, saving: input.saving, cancelling });
	const fieldsReason =
		input.permission ??
		(recovery && input.locked ? RECOVERY_LOCKED_REASON : null) ??
		(input.saving ? SAVING_REASON : null) ??
		(cancelling ? CANCELLING_REASON : null);
	const cancelReason = recovery ? null : (input.permission ?? (cancelling ? CANCELLING_REASON : null));
	return {
		sentence: recovery ? RECOVERY_NOTE : NEW_CONVERSATION_SENTENCE,
		reason,
		workNote: !recovery && input.locked ? AGENT_RUNNING_NOTE : null,
		pendingLine: !recovery && input.pending ? pendingAgentLine(input.pending) : null,
		cancelShown: !recovery && input.pending !== null,
		cancelReason,
		fieldsReason,
		saveEnabled: reason === null,
	};
}

/** The line that replaces the Agent's status while a change waits (contract B1): the new agent, named as it is. */
export function pendingAgentLine(change: AgentChange): string {
	return `Changes to ${runnerLabel(change.runner)} at the next step`;
}

/** The line after an answer that applied the change at once. */
export function appliedAgentLine(runner: string): string {
	return `The agent is ${runner} now.`;
}

/** The workflow's agent, model and effort on one line, as the Target page shows a planner's. */
export function currentAgentLine(workflow: Pick<Workflow, "harness" | "model" | "effort">): string {
	return plannerAgentLine(workflow);
}

// --- Retry with another agent (a failed step) ------------------------------------------------------

export type RetryScope = "step" | "workflow";

export interface RetryChoice {
	scope: RetryScope;
	label: string;
	explanation: string;
	disabled: boolean;
	/** Why the choice is disabled, or null when it is not. */
	reason: string | null;
}

/**
 * The two retry choices for a step (contract B4). "Only this step" is disabled on a command step, which has no agent
 * of its own; the reason says to retry it from here on.
 */
export function retryChoicesOf(step: Pick<Step, "kind">): RetryChoice[] {
	const command = step.kind === "command";
	return [
		{
			scope: "step",
			label: RETRY_ONLY_LABEL,
			explanation:
				"Runs this step alone, on that agent, as a standalone step. The workflow keeps its agent and its conversation; the next agent step resumes that conversation with this step's output.",
			disabled: command,
			reason: command ? "A command step has no agent of its own: retry it with From here on." : null,
		},
		{
			scope: "workflow",
			label: RETRY_FROM_HERE_LABEL,
			explanation:
				"The workflow changes to that agent: this step and the steps after it run on it, in a new conversation with a handoff.",
			disabled: false,
			reason: null,
		},
	];
}

/** The body of POST .../retry-agent for a scope and the draft's agent, model and effort. */
export function retryBodyOf(scope: RetryScope, draft: AgentDraft): RetryStepWithAgentInput {
	return { scope, runner: draft.runner, model: draft.model === "" ? null : draft.model, effort: draft.effort === "" ? null : draft.effort };
}

/**
 * Why the retry's Retry button is disabled, or null. `permission` is the caller's reason for a missing permission:
 * a "step" retry needs steps.edit and execute, a "workflow" one needs manage as well.
 */
export function retrySubmitBlock(input: { draft: AgentDraft; scope: RetryScope; permission: string | null; saving: boolean }): string | null {
	if (input.permission) return input.permission;
	if (input.saving) return RETRY_SAVING_REASON;
	if (input.draft.runner === "") return "Choose the agent that retries the step.";
	return null;
}

const RETRY_SAVING_REASON = "Retrying…";
const CHOOSE_AGENT_FIRST = "Choose an agent first.";
const LOADING_MODELS = "Loading models…";

/** One control of the retry panel: off when `disabled`, and then for `reason` (null when it is usable). */
export interface RetryControl {
	disabled: boolean;
	reason: string | null;
}

/** The retry panel in one state: the button that opens it, each scope, and the controls of the form and the Retry button. */
export interface RetryPanelView {
	open: RetryControl;
	scopes: RetryChoice[];
	agent: RetryControl;
	model: RetryControl;
	listModels: RetryControl;
	effort: RetryControl;
	retry: RetryControl;
}

/**
 * What the retry panel shows, from the step's kind, the chosen scope, the draft and the state (contract B4, B9):
 *  - the button that opens it is off when no scope can be used, with the reason of "Only this step" (of "From here on" on
 *    a command step); an open panel can always be closed;
 *  - each scope is off by its own reason only (its kind, or its permissions: `permissionFor`), and by a request in flight;
 *  - the agent, model, List models and effort are off with the reason of the chosen scope, and while a request runs;
 *  - Retry is off with the same reason, or with the missing agent.
 */
export function retryPanelView(input: {
	step: Pick<Step, "kind">;
	scope: RetryScope;
	draft: AgentDraft;
	open: boolean;
	listing: boolean;
	saving: boolean;
	permissionFor: (scope: RetryScope) => string | null;
}): RetryPanelView {
	const scopes: RetryChoice[] = retryChoicesOf(input.step).map((choice) => {
		const reason = choice.reason ?? input.permissionFor(choice.scope);
		return { ...choice, reason, disabled: reason !== null || input.saving };
	});
	const usable = scopes.some((choice) => choice.reason === null);
	const named = input.step.kind === "command" ? "workflow" : "step";
	const namedReason = scopes.find((choice) => choice.scope === named)?.reason ?? null;
	const chosenReason = scopes.find((choice) => choice.scope === input.scope)?.reason ?? null;
	const busy = input.saving ? RETRY_SAVING_REASON : null;
	// The chosen scope's reason first: a scope that is not allowed disables the form and the Retry button with its own reason.
	const formReason = chosenReason ?? busy;
	const noAgent = input.draft.runner === "";
	const retryBlock = retrySubmitBlock({ draft: input.draft, scope: input.scope, permission: chosenReason, saving: input.saving });
	return {
		open: { disabled: !input.open && !usable, reason: usable ? null : namedReason },
		scopes,
		agent: { disabled: formReason !== null, reason: formReason },
		model: {
			disabled: formReason !== null || noAgent,
			reason: formReason ?? (noAgent ? CHOOSE_AGENT_FIRST : null),
		},
		listModels: {
			disabled: formReason !== null || noAgent || input.listing,
			reason: formReason ?? (noAgent ? CHOOSE_AGENT_FIRST : input.listing ? LOADING_MODELS : null),
		},
		effort: { disabled: formReason !== null, reason: formReason },
		retry: { disabled: retryBlock !== null, reason: retryBlock },
	};
}

// --- the Failure recovery's agent -------------------------------------------------------------------

/** The body of PATCH .../recovery-agent: a null agent is the workflow's own (its model and effort then belong to it). */
export function recoveryAgentBody(draft: AgentDraft): RecoveryAgentInput {
	return {
		recoveryRunner: draft.runner === "" ? null : draft.runner,
		recoveryModel: draft.model === "" ? null : draft.model,
		recoveryEffort: draft.effort === "" ? null : draft.effort,
	};
}

// --- each step's agent --------------------------------------------------------------------------------

/**
 * Whether the steps show which agent ran each one: only when more than one agent worked on the workflow (B9). A step
 * with no record (not run yet, or run before the record existed) counts for none.
 */
export function stepAgentsShown(steps: readonly Pick<Step, "ranWith">[]): boolean {
	const agents = new Set(steps.map((step) => step.ranWith?.runner).filter((runner): runner is string => !!runner));
	return agents.size > 1;
}

/** The agent a step ran with, on one line (its agent, model and effort), or null when it has no record. */
export function stepAgentLine(ranWith: RanWith | null | undefined): string | null {
	if (!ranWith) return null;
	return [runnerLabel(ranWith.runner), ranWith.model, ranWith.effort ? `${ranWith.effort} effort` : null]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
}

// --- the create and clone dialogs --------------------------------------------------------------------

/**
 * The recovery fields of a create body (contract B5): nothing on a hub without `workflowAgents`, and nothing for the
 * workflow's own agent ("" in the form) or a CLI default. The model and the effort are sent only when the form has them.
 */
export function createRecoveryFields(supported: boolean, draft: AgentDraft): { recoveryRunner?: string; recoveryModel?: string; recoveryEffort?: string } {
	if (!supported) return {};
	return {
		...(draft.runner !== "" ? { recoveryRunner: draft.runner } : {}),
		...(draft.model !== "" ? { recoveryModel: draft.model } : {}),
		...(draft.effort !== "" ? { recoveryEffort: draft.effort } : {}),
	};
}

/**
 * The recovery fields of a clone body (contract B5). A clone's body is read as the new-workflow form: an absent key
 * inherits the source's, and "" is the clone's own choice (the clone's agent, the CLI default). So the form sends all
 * three whenever the hub supports them.
 */
export function cloneRecoveryFields(
	supported: boolean,
	draft: AgentDraft,
	clone?: { runner: string | null } | null,
	source?: { runner: string | null; recovery: AgentDraft } | null,
): { recoveryRunner?: string; recoveryModel?: string; recoveryEffort?: string } {
	if (!supported) return {};
	// The same Failure recovery agent as the source's (an empty runner is the workflow's own agent, which is the clone's here):
	// its model and level are then the source's, and left out when they are unchanged, so the clone inherits them the way it
	// inherits its own model. A model Settings has since disabled is not re-validated; a changed one is sent and checked.
	const sameAgent =
		clone !== undefined && clone !== null && source !== undefined && source !== null
			? (draft.runner || (clone.runner ?? "")) === (source.recovery.runner || (source.runner ?? ""))
			: false;
	const fields: { recoveryRunner?: string; recoveryModel?: string; recoveryEffort?: string } = { recoveryRunner: draft.runner };
	if (!(sameAgent && source && draft.model === source.recovery.model)) fields.recoveryModel = draft.model;
	if (!(sameAgent && source && draft.effort === source.recovery.effort)) fields.recoveryEffort = draft.effort;
	return fields;
}

/**
 * The agent a Failure recovery's model and level are chosen from: its own agent, or the workflow's when it has none (null
 * recoveryRunner). A hub without the recovery's agent answers no recoveryRunner, so the workflow's agent is that one.
 */
export function recoveryAgentOf(workflow: { recoveryRunner?: string | null; harness?: string | null }): string | null {
	return workflow.recoveryRunner ?? workflow.harness ?? null;
}

// --- errors ----------------------------------------------------------------------------------------------

/**
 * The text to show next to a control for a failed request: the permission the hub names (403), else the hub's own
 * message, else the fallback. The permission reads as the control's own tooltip does ("Requires <id>").
 */
export function failureText(err: unknown, fallback: string): string {
	if (err && typeof err === "object") {
		const body = err as { permission?: unknown; message?: unknown };
		if (typeof body.permission === "string" && body.permission !== "") return `Requires ${body.permission}`;
		if (typeof body.message === "string" && body.message !== "") return body.message;
	}
	return fallback;
}

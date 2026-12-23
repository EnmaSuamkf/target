/**
 * The rules and the words behind standalone steps: a step that runs OUTSIDE its
 * workflow's conversation, in a session of its own, with the agent, model,
 * permissions and sandbox it was given (hub/standalone.ts).
 *
 * Everything here is a pure function over plain data, kept out of the components
 * (views/StandaloneStepFields.tsx, views/StandalonePanel.tsx) so the hub's
 * node:test suite can load it without a DOM — see hub/ui-standalone-steps.test.ts,
 * which also checks that `escalationWarnings` agrees with the hub's own rule.
 */
import type { RunnerModel, StandaloneSettings, Step, StepConfigInput, TemplateStep, Workflow } from "../api/types.ts";

/** What a standalone step inherits from: the facts of its workflow that it can override (its effort is absent on an older hub). */
export type StandaloneWorkflow = Pick<Workflow, "harness" | "model" | "permissionMode" | "sandbox" | "effort">;

/** What a standalone step does, for whoever is about to create or edit one. */
export const STANDALONE_HELP =
	"This step runs outside the main conversation, in one of its own, with the agent you choose here. It doesn't see the chat history, so write everything it needs in the task. Its output is handed to the next agent step.";

/** The same in one line, for a tooltip. */
export const STANDALONE_TITLE =
	"Runs outside the main conversation, with its own agent. Its output is handed to the next agent step.";

/** A step that overrides nothing: it runs with everything its workflow runs with. */
export const INHERIT_ALL: StandaloneSettings = {
	standaloneRunner: null,
	standaloneModel: null,
	standalonePermissionMode: null,
	standaloneSandbox: null,
};

/**
 * The settings of a step or a template step, as the pickers edit them. Its
 * effort only when the hub returned one (null included): a step from an older
 * hub has no `standaloneEffort`, and then no form may send one back.
 */
export function standaloneSettings(step: Partial<StandaloneSettings>): StandaloneSettings {
	return {
		standaloneRunner: step.standaloneRunner ?? null,
		standaloneModel: step.standaloneModel ?? null,
		standalonePermissionMode: step.standalonePermissionMode ?? null,
		standaloneSandbox: step.standaloneSandbox ?? null,
		...(step.standaloneEffort !== undefined ? { standaloneEffort: step.standaloneEffort } : {}),
	};
}

// --- the words ---------------------------------------------------------------

const RUNNER_LABELS: Record<string, string> = {
	claude: "Claude Code",
	"free-code": "free-code",
	cursor: "Cursor Agent",
	copilot: "GitHub Copilot",
	codex: "OpenAI Codex",
};

const SANDBOX_LABELS: Record<string, string> = {
	host: "This machine",
	docker: "Docker container",
};

/** What each permission mode lets a step do, in the words of the new-workflow form. */
const PERMISSION_DESCRIPTIONS: Record<string, string> = {
	readOnly: "The agent can answer but cannot write files or run commands.",
	acceptEdits: "Can write files inside the workflow's working directory.",
	auto: "The agent's CLI decides per action.",
	manual: "The agent's CLI asks before acting, and a step has nobody to answer it.",
	dontAsk: "Never prompts for confirmation.",
	plan: "Planning only — no execution.",
	bypassPermissions: "No restrictions at all — arbitrary command execution.",
};

export function runnerLabel(runner: string | null | undefined): string {
	return runner ? (RUNNER_LABELS[runner] ?? runner) : "unknown";
}

/** A model id, or what running without one means. */
export function modelLabel(model: string | null | undefined): string {
	return model || "CLI default";
}

/** A workflow's `permissionMode` is null for Read-only; a standalone step calls it `readOnly`. */
export function permissionLabel(mode: string | null | undefined): string {
	return !mode || mode === "readOnly" ? "Read-only" : mode;
}

export function permissionDescription(mode: string | null | undefined): string | null {
	return PERMISSION_DESCRIPTIONS[mode ?? "readOnly"] ?? null;
}

export function sandboxLabel(sandbox: string | null | undefined): string {
	return SANDBOX_LABELS[sandbox ?? "host"] ?? String(sandbox);
}

// --- the pickers -------------------------------------------------------------

/**
 * The agent a step with these settings runs on. Null when that is not known:
 * the template editor has no workflow to inherit one from.
 */
export function effectiveRunner(settings: StandaloneSettings, workflow: StandaloneWorkflow | null): string | null {
	return settings.standaloneRunner ?? workflow?.harness ?? null;
}

/**
 * Whether the step runs the workflow's own agent, and so can inherit its model:
 * a model id belongs to one CLI. Null when there is no workflow to compare with.
 */
function runsWorkflowAgent(settings: StandaloneSettings, workflow: StandaloneWorkflow | null): boolean | null {
	if (settings.standaloneRunner === null) return true;
	return workflow?.harness ? settings.standaloneRunner === workflow.harness : null;
}

const INHERITED = "Inherited from the workflow";

/**
 * The text of each picker's first option: what the workflow has right now, and
 * that it is inherited. The value goes first because a closed picker in a narrow
 * form cuts the end of its text. The template editor has no workflow, so there
 * it says only that the value is the workflow's.
 */
export function inheritedLabels(
	settings: StandaloneSettings,
	workflow: StandaloneWorkflow | null,
): Record<keyof StandaloneSettings, string> {
	const now = (value: string): string => (workflow ? `${value} (inherited)` : INHERITED);
	const sameAgent = runsWorkflowAgent(settings, workflow);
	// A level belongs to one agent too, so the same rule as the model.
	const effort =
		sameAgent === true
			? now(workflow?.effort || "CLI default")
			: sameAgent === false
				? "CLI default (not inherited)"
				: "Inherited if the agent matches";
	return {
		standaloneEffort: effort,
		standaloneRunner: workflow?.harness ? now(runnerLabel(workflow.harness)) : INHERITED,
		standaloneModel:
			sameAgent === true
				? now(modelLabel(workflow?.model))
				: sameAgent === false
					? // Another agent's model means nothing to this one, so there is nothing to
						// inherit; `notInheritedModelNote` says why under the picker.
						"CLI default (not inherited)"
					: "Inherited if the agent matches",
		standalonePermissionMode: now(permissionLabel(workflow?.permissionMode)),
		standaloneSandbox: now(sandboxLabel(workflow?.sandbox)),
	};
}

/** Why the step doesn't inherit its workflow's effort, when it doesn't: the level is another agent's. */
export function notInheritedEffortNote(settings: StandaloneSettings, workflow: StandaloneWorkflow | null): string | null {
	return runsWorkflowAgent(settings, workflow) === false && workflow?.effort
		? `The workflow's own effort is for ${runnerLabel(workflow.harness)}.`
		: null;
}

/**
 * `settings` once the agent changed, with its effort kept only when the agent
 * the step now runs on has that level (`levels`, from GET /api/runners). A step
 * whose hub returned no effort is left exactly as it is.
 */
export function keepStandaloneEffort(settings: StandaloneSettings, levels: string[] | null): StandaloneSettings {
	const effort = settings.standaloneEffort;
	if (effort === undefined || effort === null) return settings;
	return levels !== null && levels.includes(effort) ? settings : { ...settings, standaloneEffort: null };
}

/** Why the step doesn't inherit its workflow's model, when it doesn't: it is another agent's. */
export function notInheritedModelNote(settings: StandaloneSettings, workflow: StandaloneWorkflow | null): string | null {
	return runsWorkflowAgent(settings, workflow) === false
		? `The workflow's own model is for ${runnerLabel(workflow?.harness)}.`
		: null;
}

/**
 * `settings` after one picker changed. A model id belongs to one agent, so
 * changing the agent puts the model back to inherited.
 */
export function withStandaloneSetting(
	settings: StandaloneSettings,
	field: keyof StandaloneSettings,
	value: string,
): StandaloneSettings {
	const next: StandaloneSettings = { ...settings, [field]: value === "" ? null : value };
	if (field === "standaloneRunner" && next.standaloneRunner !== settings.standaloneRunner) next.standaloneModel = null;
	return next;
}

/** The models the Model picker offers: the ones Settings has enabled for the agent the step runs on. */
export function modelChoices(
	settings: StandaloneSettings,
	workflow: StandaloneWorkflow | null,
	models: Partial<Record<string, RunnerModel[]>> | null,
): RunnerModel[] {
	const runner = effectiveRunner(settings, workflow);
	return runner ? (models?.[runner] ?? []) : [];
}

// --- asking for more than the workflow has -----------------------------------

/**
 * What a step with these settings would be allowed that its workflow is not, one
 * plain sentence each; empty when nothing is. The hub's own rule
 * (`standaloneEscalation`, hub/standalone.ts) mirrored so the form can ask
 * before sending; the hub still has the last word.
 *
 * Leaving the workflow's container asks for more. So does any permission mode
 * that isn't the workflow's, except the two that can't change anything
 * (`readOnly`, `plan`). A workflow that bypasses every permission has nothing
 * above it.
 */
export function escalationWarnings(settings: StandaloneSettings, workflow: StandaloneWorkflow | null): string[] {
	if (!workflow) return [];
	const warnings: string[] = [];
	if (settings.standaloneSandbox === "host" && workflow.sandbox === "docker") {
		warnings.push("It runs directly on this machine, outside the Docker container the workflow runs in.");
	}
	const mode = settings.standalonePermissionMode;
	const workflowMode = workflow.permissionMode ?? "readOnly";
	if (mode !== null && ![workflowMode, "readOnly", "plan"].includes(mode) && workflowMode !== "bypassPermissions") {
		warnings.push(
			mode === "bypassPermissions"
				? `It can run any command with no permission checks. The workflow runs with ${permissionLabel(workflowMode)}.`
				: `It runs with ${permissionLabel(mode)} permissions, so it may do more than the workflow, which runs with ${permissionLabel(workflowMode)}.`,
		);
	}
	return warnings;
}

/** Whether the form may send these settings: they ask for nothing extra, or the operator agreed to what they do. */
export function standaloneConfirmed(
	settings: StandaloneSettings,
	workflow: StandaloneWorkflow | null,
	accepted: boolean,
): boolean {
	return accepted || escalationWarnings(settings, workflow).length === 0;
}

/** The standalone half of a step create or edit. A standalone step never uses a subagent. */
export function standaloneInput(
	settings: StandaloneSettings,
	workflow: StandaloneWorkflow | null,
	accepted: boolean,
): Pick<StepConfigInput, "kind" | "useSubagent" | "acceptBypassRisk"> & StandaloneSettings {
	const confirmed = accepted && escalationWarnings(settings, workflow).length > 0;
	return { kind: "standalone", ...settings, useSubagent: false, ...(confirmed ? { acceptBypassRisk: true } : {}) };
}

/** The hub's refusal of a step that asks for more than its workflow has, for the operator to confirm. */
export interface PrivilegeRefusal {
	error: "accept_bypass_risk_required";
	message: string;
}

/**
 * The refusal in an API error, or null when it is any other failure. What the
 * hub says is kept word for word, except the last sentence: that one tells an
 * API caller which field to send, and here the checkbox sends it.
 */
export function asPrivilegeRefusal(err: unknown): PrivilegeRefusal | null {
	const payload = (err as { payload?: unknown } | null)?.payload;
	if (!payload || typeof payload !== "object") return null;
	const { code, error } = payload as { code?: unknown; error?: unknown };
	if (code !== "accept_bypass_risk_required" || typeof error !== "string") return null;
	return {
		error: "accept_bypass_risk_required",
		message: error.replace(/\s*Send acceptBypassRisk: true to confirm you want that\.\s*$/, ""),
	};
}

// --- the template editor -----------------------------------------------------

/**
 * What changes in a template step when its kind does: each kind leaves behind
 * what only it has. `current` is the step as it is: its effort is cleared too
 * when it has one, and left out when the hub never returned the field.
 */
export function templateKindPatch(
	kind: "task" | "command" | "standalone",
	from?: string,
	current?: Partial<StandaloneSettings>,
): Partial<TemplateStep> {
	const noPipeline = { pipelineId: null, pipelineInputs: null, onSuccessTask: null, onFailureTask: null };
	const noEffort = current?.standaloneEffort !== undefined ? { standaloneEffort: null } : {};
	switch (kind) {
		case "command":
			// No agent runs, so there is nothing to judge or delegate.
			return { ...INHERIT_ALL, ...noEffort, kind, acceptanceCriteria: null, useSubagent: false };
		case "standalone":
			return { ...noPipeline, kind, useSubagent: false };
		case "task":
			return {
				...noPipeline,
				...INHERIT_ALL,
				...noEffort,
				kind,
				// A standalone step could not delegate; an agent step does unless told otherwise.
				...(from === "standalone" ? { useSubagent: true } : {}),
			};
	}
}

// --- the step card -----------------------------------------------------------

export interface StandaloneFact {
	label: string;
	value: string;
	/** The step sets it; otherwise it comes from the workflow. */
	own: boolean;
}

/** What a standalone step runs with, one fact per setting. Empty for any other kind. */
export function standaloneFacts(step: Pick<Step, "kind" | "standaloneEffective"> & Partial<StandaloneSettings>): StandaloneFact[] {
	if (step.kind !== "standalone") return [];
	const own = standaloneSettings(step);
	const runs = step.standaloneEffective ?? null;
	// No effective settings: the workflow's agent is not on this machine, so what
	// the step inherits isn't known here.
	const value = (mine: string | null, all: string | null | undefined, label: (v: string | null) => string): string =>
		runs ? label(all ?? null) : mine !== null ? label(mine) : "inherited";
	return [
		{
			label: "Agent",
			value: value(own.standaloneRunner, runs?.runner, runnerLabel),
			own: own.standaloneRunner !== null,
		},
		{ label: "Model", value: value(own.standaloneModel, runs?.model, modelLabel), own: own.standaloneModel !== null },
		// Only from a hub that knows efforts: an older one returns neither field.
		...(own.standaloneEffort !== undefined || runs?.effort !== undefined
			? [
					{
						label: "Effort",
						value: value(own.standaloneEffort ?? null, runs?.effort, modelLabel),
						own: own.standaloneEffort != null,
					},
				]
			: []),
		{
			label: "Permissions",
			value: value(own.standalonePermissionMode, runs?.permissionMode, permissionLabel),
			own: own.standalonePermissionMode !== null,
		},
		{
			label: "Sandbox",
			value: value(own.standaloneSandbox, runs?.sandbox, sandboxLabel),
			own: own.standaloneSandbox !== null,
		},
	];
}

/**
 * Whether the main conversation has a standalone step's output yet. Null until
 * the step is done with one, and for any other kind.
 */
export function outputDelivery(step: Pick<Step, "kind" | "outputDelivered">): { delivered: boolean; text: string } | null {
	if (step.kind !== "standalone" || step.outputDelivered == null) return null;
	return step.outputDelivered
		? { delivered: true, text: "Output delivered to the main conversation" }
		: { delivered: false, text: "Output not delivered yet — the next agent step receives it" };
}

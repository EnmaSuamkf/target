/**
 * The agent controls of the hub UI (hub/ui): the Agent on the workflow page, the change waiting for the work in flight,
 * "Retry with another agent" on a failed step, the Failure recovery's agent, the agent each step ran with, the recovery
 * block of the create and clone dialogs, and the Target page's planner line (contract B9).
 *
 * The same layers as the other ui-*.test.ts files, and no DOM:
 *
 *  1. **The rules** (hub/ui/src/lib/agent.ts), called directly: which control a hub gets, the choices, what a change of
 *     agent clears, the labels and the reasons, and what each state sends.
 *  2. **An older hub**: an answer without `agentChange`, `recoveryRunner`, `ranWith` or `workflowAgents` shows no new
 *     control, and no new field is sent.
 *  3. **The wiring**, at source level: each control is drawn from these rules, with its label, and the handlers call
 *     the routes with the methods and paths of the contract.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { RunnerAvailability, Step, Workflow } from "./ui/src/api/types.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-ui-workflow-agent-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
test.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

const {
	agentChangeBody,
	agentChoiceText,
	agentChoices,
	agentControlView,
	agentDraftOf,
	AGENT_RUNNING_NOTE,
	agentSaveBlock,
	appliedAgentLine,
	cloneRecoveryFields,
	createRecoveryFields,
	recoveryAgentOf,
	currentAgentLine,
	draftAfterStoredChange,
	draftForAgent,
	failureText,
	hubHasWorkflowAgents,
	missingPermissionText,
	modelForAgent,
	NEW_CONVERSATION_SENTENCE,
	pendingAgentLine,
	RECOVERY_NOTE,
	recoveryAgentBody,
	recoveryAgentChoices,
	recoverySaveBlock,
	recoveryDraftOf,
	retryBodyOf,
	retryChoicesOf,
	retryPanelView,
	retrySubmitBlock,
	RETRY_FROM_HERE_LABEL,
	RETRY_ONLY_LABEL,
	sameDraft,
	stepAgentLine,
	stepAgentsShown,
	stepHasRanWith,
	workflowHasAgentChange,
	workflowHasRecoveryAgent,
	WORKFLOW_AGENT_LABEL,
} = await import("./ui/src/lib/agent.ts");
const { runnerLabel } = await import("./ui/src/lib/standalone.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string): string => fs.readFileSync(path.join(here, "ui", "src", file), "utf8");

const RUNNERS: RunnerAvailability[] = [
	{ id: "claude", installed: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
	{ id: "codex", installed: true, efforts: ["low", "medium", "high"] },
	{ id: "cursor", installed: false, efforts: [] },
];

/** A workflow as the hub answers it now: every new key present. */
function workflowNow(over: Partial<Workflow> = {}): Workflow {
	return {
		id: "wf-1",
		harness: "claude",
		model: "claude-a",
		effort: "high",
		recoveryRunner: null,
		recoveryModel: null,
		recoveryEffort: null,
		agentChange: null,
		...over,
	} as unknown as Workflow;
}

/** The same workflow as an older hub answers it: none of the new keys. */
function workflowOld(): Workflow {
	const { agentChange: _a, recoveryRunner: _r, ...rest } = workflowNow() as unknown as Record<string, unknown>;
	return rest as unknown as Workflow;
}

// --- what the hub answered ----------------------------------------------------------------------------

test("a hub that says workflowAgents gets the controls; an older one, or one with no answer, gets none", () => {
	assert.equal(hubHasWorkflowAgents({ workflowAgents: true }), true);
	assert.equal(hubHasWorkflowAgents({}), false, "an older hub sends no marker");
	assert.equal(hubHasWorkflowAgents(null), false);
	assert.equal(hubHasWorkflowAgents(undefined), false);
});

test("a workflow shows the Agent only when its answer carries agentChange, and the recovery agent only with recoveryRunner", () => {
	assert.equal(workflowHasAgentChange(workflowNow()), true, "null is an answer: a hub with the field and no change");
	assert.equal(workflowHasAgentChange(workflowOld()), false, "no key: an older hub, no Agent control");
	assert.equal(workflowHasRecoveryAgent(workflowNow()), true);
	assert.equal(workflowHasRecoveryAgent(workflowOld()), false, "no key: an older hub, no recovery agent");
});

test("a step shows its retry and its agent only when its answer carries ranWith", () => {
	const withKey = { ranWith: null } as unknown as Pick<Step, "ranWith">;
	const withoutKey = {} as Pick<Step, "ranWith">;
	assert.equal(stepHasRanWith(withKey), true, "null before the first run is still an answer");
	assert.equal(stepHasRanWith(withoutKey), false);
});

// --- the choices come from the hub -------------------------------------------------------------------------

test("the agent choices are the runners the hub returned, in its order, with the ones not installed here marked", () => {
	const choices = agentChoices(RUNNERS);
	assert.deepEqual(
		choices.map((c) => c.value),
		["claude", "codex", "cursor"],
	);
	assert.equal(choices[0]!.label, runnerLabel("claude"));
	assert.equal(agentChoiceText(choices[2]!), `${runnerLabel("cursor")} (not installed)`);
	assert.equal(agentChoiceText(choices[1]!), runnerLabel("codex"), "an installed agent has no mark");
});

test("the Failure recovery's choices start with \"Workflow's agent\" (value \"\"), then the same agents", () => {
	const choices = recoveryAgentChoices(RUNNERS);
	assert.equal(choices[0]!.value, "");
	assert.equal(choices[0]!.label, WORKFLOW_AGENT_LABEL);
	assert.equal(WORKFLOW_AGENT_LABEL, "Workflow's agent");
	assert.deepEqual(
		choices.slice(1).map((c) => c.value),
		["claude", "codex", "cursor"],
	);
});

// --- a change of agent clears what the new agent does not have ----------------------------------------------

test("changing the agent keeps the model only when the new agent has it, and the level only when it has that level", () => {
	const draft = { runner: "claude", model: "claude-a", effort: "high" };
	// codex lists other models; claude-a is not one of them.
	const toCodex = draftForAgent(draft, "codex", ["codex-x"], ["low", "medium", "high"]);
	assert.deepEqual(toCodex, { runner: "codex", model: "", effort: "high" }, "model cleared, level kept (codex has high)");
	const toCursor = draftForAgent(draft, "cursor", ["cursor-y"], []);
	assert.deepEqual(toCursor, { runner: "cursor", model: "", effort: "" }, "an agent with no levels takes none");
	const kept = draftForAgent({ runner: "claude", model: "claude-a", effort: "max" }, "claude", ["claude-a"], ["max"]);
	assert.deepEqual(kept, { runner: "claude", model: "claude-a", effort: "max" });
});

test("while the agent's model list is not loaded, a change clears the model: nothing is kept that cannot be checked", () => {
	assert.equal(modelForAgent("claude-a", null), "");
	assert.equal(modelForAgent("claude-a", ["claude-a"]), "claude-a");
	assert.equal(modelForAgent("", ["claude-a"]), "", "the CLI default stays the CLI default");
	const draft = draftForAgent({ runner: "claude", model: "claude-a", effort: "" }, "codex", null, ["low"]);
	assert.equal(draft.model, "");
});

test("the drafts of the workflow's own agent and of its recovery agent start from the answer", () => {
	assert.deepEqual(agentDraftOf(workflowNow()), { runner: "claude", model: "claude-a", effort: "high" });
	assert.deepEqual(recoveryDraftOf(workflowNow({ recoveryRunner: "codex", recoveryModel: "codex-x", recoveryEffort: "low" })), {
		runner: "codex",
		model: "codex-x",
		effort: "low",
	});
	assert.deepEqual(recoveryDraftOf(workflowNow()), { runner: "", model: "", effort: "" }, "null is the workflow's own agent");
	assert.equal(currentAgentLine(workflowNow()), "claude · claude-a · high effort", "the Target page's planner line names the current agent");
});

// --- the Agent control: what is sent, and when Save is off ----------------------------------------------

test("the Agent sends exactly the agent, its model and its effort in one body, and never a recovery field", () => {
	const body = agentChangeBody({ runner: "codex", model: "codex-x", effort: "low" });
	assert.deepEqual(body, { runner: "codex", model: "codex-x", effort: "low" });
	assert.deepEqual(agentChangeBody({ runner: "codex", model: "", effort: "" }), { runner: "codex", model: null, effort: null }, "empty is the CLI default");
	assert.equal("recoveryModel" in body, false);
	assert.equal("recoveryEffort" in body, false);
});

test("the Agent's Save is off with the reason: a missing permission first, then a request in flight, then the current agent; a running step is no reason", () => {
	const current = "claude";
	const other = { runner: "codex", model: "", effort: "" };
	assert.equal(agentSaveBlock({ draft: other, current, permission: null, saving: false }), null, "another agent: may save");
	assert.equal(
		agentSaveBlock({ draft: other, current, permission: "Requires client.workflows.manage", saving: false }),
		"Requires client.workflows.manage",
	);
	assert.match(agentSaveBlock({ draft: other, current, permission: null, saving: true }) ?? "", /Saving/);
	assert.match(agentSaveBlock({ draft: other, current, permission: null, saving: false, cancelling: true }) ?? "", /Cancelling/);
	assert.match(
		agentSaveBlock({ draft: { runner: "claude", model: "x", effort: "" }, current, permission: null, saving: false }) ?? "",
		/Choose another agent/,
		"the current agent is changed in Model and Effort, not here",
	);
	// A running step is no reason for the Agent: its change is stored and waits for the next step (contract B1).
	assert.equal(agentSaveBlock({ draft: other, current, permission: null, saving: false }), null, "a step running does not lock the Agent");
});

test("the sentence about the new conversation says it starts one with a handoff, and the pending line names the agent", () => {
	assert.match(NEW_CONVERSATION_SENTENCE, /new conversation/);
	assert.match(NEW_CONVERSATION_SENTENCE, /handoff/);
	assert.equal(pendingAgentLine({ runner: "codex", model: null, effort: null, requestedAt: "t" }), "Changes to OpenAI Codex at the next step");
	assert.equal(appliedAgentLine("codex"), "The agent is codex now.");
});

// --- Retry with another agent ------------------------------------------------------------------------------

test("a failed task step offers both scopes, each with what it does; a command step disables \"Only this step\" with the reason", () => {
	const task = retryChoicesOf({ kind: "task" } as Pick<Step, "kind">);
	assert.deepEqual(
		task.map((c) => [c.scope, c.label, c.disabled]),
		[
			["step", RETRY_ONLY_LABEL, false],
			["workflow", RETRY_FROM_HERE_LABEL, false],
		],
	);
	assert.equal(RETRY_ONLY_LABEL, "Only this step");
	assert.equal(RETRY_FROM_HERE_LABEL, "From here on");
	for (const choice of task) assert.ok(choice.explanation.length > 20, `${choice.label} says what it does`);

	const command = retryChoicesOf({ kind: "command" } as Pick<Step, "kind">);
	assert.equal(command[0]!.disabled, true, "Only this step is off on a command step");
	assert.match(command[0]!.reason ?? "", /command step/);
	assert.match(command[0]!.reason ?? "", /From here on/, "the reason names the other scope");
	assert.equal(command[1]!.disabled, false);
});

test("the retry sends the scope, the agent, its model and its effort; a retry needs an agent, and the permission it lacks", () => {
	const body = retryBodyOf("step", { runner: "codex", model: "", effort: "low" });
	assert.deepEqual(body, { scope: "step", runner: "codex", model: null, effort: "low" });
	assert.deepEqual(Object.keys(body).sort(), ["effort", "model", "runner", "scope"]);
	assert.equal(retrySubmitBlock({ draft: { runner: "", model: "", effort: "" }, scope: "step", permission: null, saving: false }) !== null, true);
	assert.equal(
		retrySubmitBlock({ draft: { runner: "codex", model: "", effort: "" }, scope: "workflow", permission: "Requires client.workflows.manage", saving: false }),
		"Requires client.workflows.manage",
	);
	assert.equal(retrySubmitBlock({ draft: { runner: "codex", model: "", effort: "" }, scope: "step", permission: null, saving: false }), null);
});

// --- the Failure recovery's agent ------------------------------------------------------------------------

test("the recovery's agent sends its agent, model and effort; \"Workflow's agent\" sends null for the agent, and the model and level too", () => {
	assert.deepEqual(recoveryAgentBody({ runner: "codex", model: "codex-x", effort: "low" }), {
		recoveryRunner: "codex",
		recoveryModel: "codex-x",
		recoveryEffort: "low",
	});
	assert.deepEqual(recoveryAgentBody({ runner: "", model: "", effort: "" }), {
		recoveryRunner: null,
		recoveryModel: null,
		recoveryEffort: null,
	});
});

test("the recovery's Save says there is nothing to save when nothing changed, and is off for a permission or a running step", () => {
	const stored = { runner: "codex", model: "codex-x", effort: "low" };
	assert.equal(recoverySaveBlock({ draft: { ...stored }, stored, locked: false, permission: null, saving: false }), "Nothing to save.");
	assert.equal(recoverySaveBlock({ draft: { ...stored, effort: "high" }, stored, locked: false, permission: null, saving: false }), null);
	assert.match(recoverySaveBlock({ draft: stored, stored, locked: true, permission: null, saving: false }) ?? "", /running/);
	assert.equal(recoverySaveBlock({ draft: stored, stored, locked: false, permission: "Requires client.workflows.manage", saving: false }), "Requires client.workflows.manage");
	assert.equal(sameDraft(stored, { ...stored }), true);
});

// --- each step's agent ---------------------------------------------------------------------------------------

test("each step shows its agent only when more than one agent worked on the workflow", () => {
	const ran = (runner: string | null): Pick<Step, "ranWith"> => ({ ranWith: runner === null ? null : { runner, model: null, effort: null } });
	assert.equal(stepAgentsShown([ran("claude"), ran("claude")]), false, "one agent: nothing to tell apart");
	assert.equal(stepAgentsShown([ran("claude"), ran("codex")]), true);
	assert.equal(stepAgentsShown([ran("claude"), ran(null)]), false, "a step with no record counts for none");
	assert.equal(stepAgentsShown([ran(null)]), false);
	assert.equal(stepAgentLine(null), null, "a step with no record shows nothing");
	const line = stepAgentLine({ runner: "codex", model: "codex-x", effort: "low" });
	assert.equal(line, `${runnerLabel("codex")} · codex-x · low effort`);
});

// --- the create and clone dialogs -----------------------------------------------------------------------------

test("the create body sends a recovery field only on a hub with the controls, and never the workflow's own agent as a field", () => {
	assert.deepEqual(createRecoveryFields(false, { runner: "codex", model: "x", effort: "low" }), {}, "an older hub: nothing sent");
	assert.deepEqual(createRecoveryFields(true, { runner: "", model: "", effort: "" }), {}, "the workflow's own agent: nothing sent");
	assert.deepEqual(createRecoveryFields(true, { runner: "codex", model: "x", effort: "" }), { recoveryRunner: "codex", recoveryModel: "x" });
});

test("the clone body leaves out the recovery model and level the source has for the same recovery agent, so a model Settings has since disabled is inherited", () => {
	const source = { runner: "claude", recovery: { runner: "codex", model: "gpt-x", effort: "low" } };
	const same = { runner: "claude" };
	// Unchanged: only the agent is sent; the model and the level are the source's, inherited.
	assert.deepEqual(cloneRecoveryFields(true, { runner: "codex", model: "gpt-x", effort: "low" }, same, source), { recoveryRunner: "codex" });
	// A changed model is sent, so the hub checks it.
	assert.deepEqual(cloneRecoveryFields(true, { runner: "codex", model: "gpt-y", effort: "low" }, same, source), {
		recoveryRunner: "codex",
		recoveryModel: "gpt-y",
	});
	// Another recovery agent: its model and level are not the source's, so both are sent.
	assert.deepEqual(cloneRecoveryFields(true, { runner: "cursor", model: "gpt-x", effort: "low" }, same, source), {
		recoveryRunner: "cursor",
		recoveryModel: "gpt-x",
		recoveryEffort: "low",
	});
	// The workflow's own recovery agent (empty) is the agent the source's own agent was: unchanged, inherited.
	const plain = { runner: "claude", recovery: { runner: "", model: "claude-x", effort: "" } };
	assert.deepEqual(cloneRecoveryFields(true, { runner: "", model: "claude-x", effort: "" }, same, plain), { recoveryRunner: "" });
	// The clone changes its own agent to codex: the empty recovery agent is now codex, not the source's claude: sent.
	assert.deepEqual(cloneRecoveryFields(true, { runner: "", model: "claude-x", effort: "" }, { runner: "codex" }, plain), {
		recoveryRunner: "",
		recoveryModel: "claude-x",
		recoveryEffort: "",
	});
	// Without a source every field is sent, as before.
	assert.deepEqual(cloneRecoveryFields(true, { runner: "codex", model: "gpt-x", effort: "low" }), {
		recoveryRunner: "codex",
		recoveryModel: "gpt-x",
		recoveryEffort: "low",
	});
});

test("the recovery's model and level follow the recovery's agent, which is the workflow's own when it has none", () => {
	assert.equal(recoveryAgentOf({ recoveryRunner: "codex", harness: "claude" }), "codex", "its own agent");
	assert.equal(recoveryAgentOf({ recoveryRunner: null, harness: "claude" }), "claude", "the workflow's agent");
	assert.equal(recoveryAgentOf({ harness: "claude" }), "claude", "an older hub answers no recovery agent: the workflow's");
});

test("the clone body sends all three recovery fields on a hub with the controls, empty meaning the clone's own choice", () => {
	assert.deepEqual(cloneRecoveryFields(false, { runner: "codex", model: "x", effort: "low" }), {}, "an older hub: nothing sent");
	assert.deepEqual(cloneRecoveryFields(true, { runner: "", model: "", effort: "" }), {
		recoveryRunner: "",
		recoveryModel: "",
		recoveryEffort: "",
	});
});

// --- an older hub sends no new field ---------------------------------------------------------------------------

test("an answer without agentChange, recoveryRunner, ranWith or workflowAgents shows no new control and sends no new field", () => {
	const old = workflowOld();
	assert.equal(workflowHasAgentChange(old), false, "no Agent control");
	assert.equal(workflowHasRecoveryAgent(old), false, "no recovery agent");
	assert.equal(stepHasRanWith({} as Pick<Step, "ranWith">), false, "no retry, no step agent");
	assert.equal(hubHasWorkflowAgents({}), false, "the create dialog draws no recovery block");
	assert.deepEqual(createRecoveryFields(false, { runner: "codex", model: "x", effort: "low" }), {}, "create sends no recovery field");
	assert.deepEqual(cloneRecoveryFields(false, { runner: "codex", model: "x", effort: "low" }), {}, "clone sends no recovery field");
	assert.equal(stepAgentsShown([{} as Pick<Step, "ranWith">, {} as Pick<Step, "ranWith">]), false, "no step agent");
});

// --- errors and permissions -----------------------------------------------------------------------------------------

test("a missing permission is named, one or two at a time, as the disabled reason", () => {
	assert.equal(missingPermissionText([]), null);
	assert.equal(missingPermissionText(["client.workflows.manage"]), "Requires client.workflows.manage");
	assert.equal(missingPermissionText(["client.workflows.steps.edit", "client.workflows.execute"]), "Requires client.workflows.steps.edit and client.workflows.execute");
});

test("the text shown next to a control is the permission the hub names, else the hub's own message, else the fallback", () => {
	assert.equal(failureText({ permission: "client.workflows.manage" }, "fallback"), "Requires client.workflows.manage");
	assert.equal(failureText({ message: "model not enabled for codex" }, "fallback"), "model not enabled for codex");
	assert.equal(failureText(new Error(""), "fallback"), "fallback");
	assert.equal(failureText(undefined, "fallback"), "fallback");
});

// --- the wiring ------------------------------------------------------------------------------------------------------

// --- the retry panel, control by control ----------------------------------------------------------------------

const RETRY_TASK = { kind: "task" } as Pick<Step, "kind">;
const RETRY_COMMAND = { kind: "command" } as Pick<Step, "kind">;
const RETRY_WITH_AGENT = { runner: "codex", model: "", effort: "" };
const ALLOWED_ALL = (): string | null => null;
const ONLY_STEP_DENIED_WORKFLOW = (scope: "step" | "workflow"): string | null => (scope === "step" ? null : "Requires client.workflows.manage");
const NOTHING_ALLOWED = (scope: "step" | "workflow"): string | null =>
	scope === "step" ? "Requires client.workflows.steps.edit" : "Requires client.workflows.manage";

/** The retry panel's state for one case; the defaults are a task step, the step scope, an agent chosen, everything allowed. */
function retryState(over: Partial<Parameters<typeof retryPanelView>[0]> = {}): ReturnType<typeof retryPanelView> {
	return retryPanelView({
		step: RETRY_TASK,
		scope: "step",
		draft: RETRY_WITH_AGENT,
		open: true,
		listing: false,
		saving: false,
		permissionFor: ALLOWED_ALL,
		...over,
	});
}

test("with everything allowed, each control of the retry panel is usable and has no reason", () => {
	const view = retryState({ open: false });
	assert.equal(view.open.disabled, false, "the button that opens the panel");
	assert.equal(view.open.reason, null);
	for (const choice of view.scopes) {
		assert.equal(choice.disabled, false, `${choice.scope}: usable`);
		assert.equal(choice.reason, null);
	}
	for (const [name, control] of Object.entries({ agent: view.agent, model: view.model, listModels: view.listModels, effort: view.effort, retry: view.retry })) {
		assert.equal(control.disabled, false, `${name}: usable`);
		assert.equal(control.reason, null, `${name}: no reason`);
	}
});

test("with only \"Only this step\" allowed, the button opens and that scope works; a chosen \"From here on\" turns the form off with its reason", () => {
	const step = retryState({ open: false, permissionFor: ONLY_STEP_DENIED_WORKFLOW });
	assert.equal(step.open.disabled, false, "one usable scope: the button opens");
	assert.equal(step.scopes[0].disabled, false, "Only this step works");
	assert.equal(step.scopes[1].disabled, true, "From here on is off by its own permission");
	assert.equal(step.scopes[1].reason, "Requires client.workflows.manage");
	assert.equal(step.agent.disabled, false, "the chosen scope is Only this step: the form works");
	assert.equal(step.retry.disabled, false);

	const workflow = retryState({ scope: "workflow", open: false, permissionFor: ONLY_STEP_DENIED_WORKFLOW });
	assert.equal(workflow.open.disabled, false, "Only this step is still usable, so the button opens");
	assert.equal(workflow.scopes[0].disabled, false, "each scope by its own reason only");
	for (const [name, control] of Object.entries({ agent: workflow.agent, model: workflow.model, listModels: workflow.listModels, effort: workflow.effort, retry: workflow.retry })) {
		assert.equal(control.disabled, true, `${name}: off for the chosen scope`);
		assert.equal(control.reason, "Requires client.workflows.manage", `${name}: names the reason`);
	}
});

test("with nothing allowed the button is off with the reason of \"Only this step\"; each scope names its own; an open panel can still be closed", () => {
	const closed = retryState({ open: false, permissionFor: NOTHING_ALLOWED });
	assert.equal(closed.open.disabled, true);
	assert.equal(closed.open.reason, "Requires client.workflows.steps.edit", "the reason of Only this step");
	assert.equal(closed.scopes.every((choice) => choice.disabled), true);
	assert.deepEqual(
		closed.scopes.map((choice) => choice.reason),
		["Requires client.workflows.steps.edit", "Requires client.workflows.manage"],
	);
	assert.equal(closed.agent.reason, "Requires client.workflows.steps.edit", "the chosen scope's reason reaches the form");
	assert.equal(closed.retry.disabled, true);
	assert.equal(closed.retry.reason, "Requires client.workflows.steps.edit");

	const opened = retryState({ open: true, permissionFor: NOTHING_ALLOWED });
	assert.equal(opened.open.disabled, false, "an open panel can be closed");
	assert.equal(opened.open.reason, "Requires client.workflows.steps.edit", "its reason stays for when it closes");
});

test("on a command step \"Only this step\" is off with the reason to retry from here on; the button needs From here on, and names its reason", () => {
	const usable = retryState({ step: RETRY_COMMAND, scope: "workflow", open: false });
	assert.equal(usable.scopes[0].disabled, true);
	assert.match(usable.scopes[0].reason ?? "", /retry it with From here on/);
	assert.equal(usable.open.disabled, false, "From here on can be used");
	assert.equal(usable.agent.disabled, false);

	const denied = retryState({ step: RETRY_COMMAND, scope: "workflow", open: false, permissionFor: (scope) => (scope === "workflow" ? "Requires client.workflows.manage" : null) });
	assert.equal(denied.open.disabled, true);
	assert.equal(denied.open.reason, "Requires client.workflows.manage", "the reason is From here on's, not the command's");
	assert.equal(denied.agent.reason, "Requires client.workflows.manage");
});

test("while the retry is saved the form and both scopes wait with \"Retrying…\", and the button that opens the panel is left as it is", () => {
	const view = retryState({ saving: true });
	for (const [name, control] of Object.entries({ agent: view.agent, model: view.model, listModels: view.listModels, effort: view.effort, retry: view.retry })) {
		assert.equal(control.disabled, true, `${name}: off while saving`);
		assert.equal(control.reason, "Retrying…", `${name}: says why`);
	}
	assert.equal(view.scopes.every((choice) => choice.disabled), true, "the scopes wait");
	assert.equal(view.scopes.every((choice) => choice.reason === null), true, "no scope has a reason of its own: it waits");
	assert.equal(view.open.disabled, false);
});

test("the model and List models need an agent first; List models waits while the models load", () => {
	const none = retryState({ draft: { runner: "", model: "", effort: "" } });
	assert.equal(none.agent.disabled, false, "the agent is chosen here");
	assert.equal(none.model.disabled, true);
	assert.equal(none.model.reason, "Choose an agent first.");
	assert.equal(none.listModels.disabled, true);
	assert.equal(none.retry.disabled, true);
	assert.equal(none.retry.reason, "Choose the agent that retries the step.");

	const loading = retryState({ listing: true });
	assert.equal(loading.listModels.disabled, true);
	assert.equal(loading.listModels.reason, "Loading models…");
	assert.equal(loading.model.disabled, false, "the model list is not loading: the model works");
});

// --- the draft: touched or not -----------------------------------------------------------------------------

test("a draft the operator has not touched follows the workflow's new agent, model and effort; a touched one stays", () => {
	const before = { runner: "claude", model: "claude-a", effort: "high" };
	const after = { runner: "codex", model: "", effort: "" };
	assert.deepEqual(draftAfterStoredChange({ ...before }, before, after), after, "untouched: it takes the new values");
	const touched = { ...before, effort: "low" };
	assert.deepEqual(draftAfterStoredChange(touched, before, after), touched, "touched: the operator's value stays");
	assert.deepEqual(draftAfterStoredChange({ ...after }, before, after), after, "already the new values");
});

test("the recovery's form that held a model the hub cleared takes the cleared model with the new agent", () => {
	const before = { runner: "codex", model: "codex-x", effort: "low" };
	const after = { runner: "claude", model: "", effort: "" };
	assert.deepEqual(draftAfterStoredChange({ ...before }, before, after), after);
	assert.deepEqual(draftAfterStoredChange({ ...before, model: "codex-y" }, before, after), { ...before, model: "codex-y" }, "a model the operator picked stays");
});

test("the Agent editor is wired to the state function: the sentence, the reason, the work note, the stored values, the labels and the error", () => {
	const editor = read("components/AgentEditor.tsx");
	assert.match(editor, /agentEditorView\(\{ \.\.\.input, draft \}\)/, "one state for what the Agent editor shows");
	assert.match(editor, /recoveryEditorView\(\{ \.\.\.input, draft \}\)/, "and one for the recovery's");
	assert.match(editor, /modelEffortEditorView\(\{ \.\.\.input, draft: \{ model: draft\.model, effort: draft\.effort \} \}\)/, "and one for the model and effort");
	assert.match(editor, /disabled=\{fieldsDisabled\}/, "the fields are off by the state's reason");
	assert.match(editor, /data-agent-work/, "a running step says the change is applied at the next step");
	assert.match(editor, /draftAfterStoredChange\(current, previous, next\)/, "an untouched draft follows the stored values");
	assert.match(editor, /\}, \[storedRunner, storedModel, storedEffort\]\);/, "keyed on the stored values, not on the whole answer");
	assert.match(editor, /data-agent-sentence/, "the sentence is shown from the state");
	assert.match(editor, /\{view\.save\.reason && \(/, "the reason is a line of its own, shown only when there is one");
	assert.match(editor, /disabled=\{view\.save\.disabled\}/, "Save is off by the state");
	assert.match(editor, /data-agent-error/, "the server's error shows next to the control");
	assert.match(editor, /role="alert"/);
	const card = read("components/AgentCard.tsx");
	assert.match(card, /\{view\.pending\.line\}/, "the pending line comes from the state");
	assert.match(card, /data-pending-agent/);
	assert.match(card, /aria-label="Cancel the pending change of agent"/);
	assert.match(card, /onClick=\{\(\) => void cancel\(\)\}/, "Cancel deletes the pending change through the card's handler");
});

test("the card and its editor refresh without resetting a form: the card closes only for another workflow, the draft follows only the stored values, and a second press does nothing", () => {
	const card = read("components/AgentCard.tsx");
	assert.match(card, /\}, \[workflow\.id\]\);/, "the card's effect is keyed on the workflow only");
	assert.doesNotMatch(card, /\}, \[workflow\]\);/, "never keyed on the whole answer, which every 2-second refresh replaces");
	const editor = read("components/AgentEditor.tsx");
	assert.match(editor, /busy\.current/, "a second press while a request runs does nothing");
	assert.match(editor, /if \(busy\.current \|\| view\.save\.disabled\) return;/, "Save is refused by the same state that disables it");
	assert.doesNotMatch(editor, /\}, \[workflow\]\);/);
});

// --- state by state: what the Agent control shows and sends --------------------------------------------------

/** The Agent control's inputs for one state, from the workflow as the hub answered it. */
function agentState(over: Partial<Parameters<typeof agentControlView>[0]> = {}): Parameters<typeof agentControlView>[0] {
	const stored = { runner: "claude", model: "claude-a", effort: "high" };
	return {
		kind: "agent",
		draft: { ...stored },
		stored,
		current: "claude",
		pending: null,
		locked: false,
		permission: null,
		saving: false,
		...over,
	};
}

const CHANGE = { runner: "codex", model: "", effort: "" };

test("the sentence about the new conversation and the handoff is shown in every state of the Agent control", () => {
	const states: [string, Partial<Parameters<typeof agentControlView>[0]>][] = [
		["the current agent selected (the default)", {}],
		["another agent chosen", { draft: CHANGE }],
		["a change pending", { draft: CHANGE, pending: { runner: "codex", model: null, effort: null, requestedAt: "t" } }],
		["a missing permission", { permission: "Requires client.workflows.manage" }],
		["a step running", { locked: true }],
		["a save in flight", { draft: CHANGE, saving: true }],
	];
	for (const [name, over] of states) {
		const view = agentControlView(agentState(over));
		assert.equal(view.sentence, NEW_CONVERSATION_SENTENCE, `${name}: the sentence is shown`);
	}
});

test("the default state shows the sentence and the reason Save is off: choose another agent, in its own line", () => {
	const view = agentControlView(agentState());
	assert.equal(view.sentence, NEW_CONVERSATION_SENTENCE);
	assert.match(view.reason ?? "", /Choose another agent/, "the reason is separate from the sentence");
	assert.notEqual(view.reason, NEW_CONVERSATION_SENTENCE);
	assert.equal(view.saveEnabled, false);
	assert.equal(view.pendingLine, null);
	assert.equal(view.cancelShown, false);
});

test("another agent chosen: no reason, Save is enabled, and it sends that agent, its model and its effort", () => {
	const view = agentControlView(agentState({ draft: { runner: "codex", model: "codex-x", effort: "low" } }));
	assert.equal(view.reason, null);
	assert.equal(view.saveEnabled, true);
	assert.deepEqual(agentChangeBody({ runner: "codex", model: "codex-x", effort: "low" }), { runner: "codex", model: "codex-x", effort: "low" });
});

test("a pending change shows \"Changes to OpenAI Codex at the next step\" with Cancel, and nothing else pending", () => {
	const pending = { runner: "codex", model: null, effort: null, requestedAt: "t" };
	const view = agentControlView(agentState({ draft: CHANGE, pending }));
	assert.equal(view.pendingLine, "Changes to OpenAI Codex at the next step");
	assert.equal(view.cancelShown, true);
	assert.equal(view.saveEnabled, true, "a second change replaces the pending one");
	const none = agentControlView(agentState({ draft: CHANGE, pending: null }));
	assert.equal(none.pendingLine, null);
	assert.equal(none.cancelShown, false, "no change pending: no Cancel");
});

test("a missing permission disables Save with its reason, and the sentence stays", () => {
	const view = agentControlView(agentState({ draft: CHANGE, permission: "Requires client.workflows.manage" }));
	assert.equal(view.saveEnabled, false);
	assert.equal(view.reason, "Requires client.workflows.manage");
	assert.equal(view.sentence, NEW_CONVERSATION_SENTENCE);
});

test("a running step does not lock the Agent: Save works, the fields stay usable, and the line says the change is applied at the next step", () => {
	const running = agentControlView(agentState({ draft: CHANGE, locked: true }));
	assert.equal(running.saveEnabled, true, "a change can be saved while a step runs (contract B1)");
	assert.equal(running.reason, null);
	assert.equal(running.fieldsReason, null, "the agent, model and effort are usable");
	assert.equal(running.workNote, AGENT_RUNNING_NOTE);
	assert.match(running.workNote ?? "", /applied at the next step/);
	assert.equal(running.sentence, NEW_CONVERSATION_SENTENCE);
	const idle = agentControlView(agentState({ draft: CHANGE, locked: false }));
	assert.equal(idle.workNote, null, "no work in flight: no line about it");
});

test("with a missing permission the Agent's fields, Save and Cancel are off with the reason, while a pending change still shows", () => {
	const denied = "Requires client.workflows.manage";
	const pending = { runner: "codex", model: null, effort: null, requestedAt: "t" };
	const view = agentControlView(agentState({ draft: CHANGE, pending, permission: denied, locked: true }));
	assert.equal(view.fieldsReason, denied, "agent, model, List models and effort");
	assert.equal(view.saveEnabled, false);
	assert.equal(view.reason, denied);
	assert.equal(view.cancelReason, denied, "Cancel needs manage too");
	assert.equal(view.cancelShown, true, "the pending change is still shown");
	assert.equal(view.pendingLine, "Changes to OpenAI Codex at the next step");
	assert.equal(view.sentence, NEW_CONVERSATION_SENTENCE);
	const none = agentControlView(agentState({ draft: CHANGE, pending }));
	assert.equal(none.cancelReason, null, "Cancel is usable with the permission and no cancel in flight");
	assert.equal(none.fieldsReason, null);
});

test("Cancel is off only while it is cancelling or without the permission; while it cancels, Save and the fields wait with its reason", () => {
	const pending = { runner: "codex", model: null, effort: null, requestedAt: "t" };
	const cancelling = agentControlView(agentState({ draft: CHANGE, pending, cancelling: true }));
	assert.equal(cancelling.cancelReason, "Cancelling…");
	assert.equal(cancelling.saveEnabled, false, "a save does not race the cancel");
	assert.equal(cancelling.reason, "Cancelling…");
	assert.equal(cancelling.fieldsReason, "Cancelling…");
	const idle = agentControlView(agentState({ draft: CHANGE, pending }));
	assert.equal(idle.cancelReason, null);
});

test("the recovery's agent keeps its lock while a step or a recovery runs, with the reason on its fields", () => {
	const stored = { runner: "codex", model: "codex-x", effort: "low" };
	const locked = agentControlView({
		kind: "recovery",
		draft: { ...stored, effort: "high" },
		stored,
		current: null,
		pending: null,
		locked: true,
		permission: null,
		saving: false,
	});
	assert.equal(locked.saveEnabled, false);
	assert.equal(locked.fieldsReason, "A recovery or a step is running. Change the recovery agent once it finishes.");
	assert.equal(locked.workNote, null, "the recovery has no work note: it is locked, not applied later");
});

test("a save in flight disables Save a second time: nothing is sent while the request runs", () => {
	const view = agentControlView(agentState({ draft: CHANGE, saving: true }));
	assert.equal(view.saveEnabled, false, "a second press does nothing");
	assert.equal(view.reason, "Saving…");
});

test("the recovery's agent shows its note in every state, and Save says there is nothing to save when nothing changed", () => {
	const stored = { runner: "codex", model: "codex-x", effort: "low" };
	const base = { kind: "recovery" as const, stored, current: null, pending: null, saving: false };
	const same = agentControlView({ ...base, draft: { ...stored }, locked: false, permission: null });
	assert.equal(same.sentence, RECOVERY_NOTE);
	assert.equal(same.reason, "Nothing to save.");
	assert.equal(same.saveEnabled, false);
	assert.equal(same.pendingLine, null, "the recovery has no pending change line");
	assert.equal(same.cancelShown, false);
	const changed = agentControlView({ ...base, draft: { ...stored, effort: "high" }, locked: false, permission: null });
	assert.equal(changed.reason, null);
	assert.equal(changed.saveEnabled, true);
	const denied = agentControlView({ ...base, draft: { ...stored, effort: "high" }, locked: false, permission: "Requires client.workflows.manage" });
	assert.equal(denied.sentence, RECOVERY_NOTE, "the note stays with a missing permission");
	assert.equal(denied.reason, "Requires client.workflows.manage");
	const running = agentControlView({ ...base, draft: { ...stored, effort: "high" }, locked: true, permission: null });
	assert.match(running.reason ?? "", /recovery or a step is running/);
	assert.equal(running.sentence, RECOVERY_NOTE);
});

test("with an answer without agentChange there is no pending line and no Cancel, whatever the draft", () => {
	const view = agentControlView(agentState({ draft: CHANGE, pending: null }));
	assert.equal(view.pendingLine, null);
	assert.equal(view.cancelShown, false);
});

test("the agent card is drawn only when the answer has its keys, and a missing permission is the reason on its controls", () => {
	const detail = read("views/WorkflowDetail.tsx");
	assert.match(detail, /\{agentCardShown\(workflow\) \? \(/, "the card is gated on agentChange and recoveryRunner");
	assert.match(detail, /<AgentCard/);
	assert.match(detail, /permission=\{agentReason\}/, "a missing permission is the reason on the card's controls");
	assert.match(detail, /const agentReason = canManage \? null : requires\("client\.workflows\.manage"\);/);
	assert.match(detail, /agentLine=\{agentsShown \? stepAgentLine\(step\.ranWith\) : null\}/, "each step shows its agent when several worked");
	assert.match(detail, /\{!workflowHasRecoveryAgent\(workflow\) && \(/, "an older hub keeps the recovery model block it always had");
});

test("a failed step gets Retry with another agent only when its answer has ranWith, and the panel is the retry's own", () => {
	const item = read("views/StepItem.tsx");
	assert.match(item, /failed && !isContext && !scheduledArmed && retryWithAgent && stepHasRanWith\(step\)/);
	assert.match(item, /<RetryWithAgent/);
	const panel = read("components/RetryWithAgent.tsx");
	assert.match(panel, /RETRY_TITLE/, "the button and the panel are titled Retry with another agent");
	assert.match(panel, /aria-expanded=\{open\}/);
	assert.match(panel, /<legend className=\{styles\.label\}>\{RETRY_TITLE\}<\/legend>/);
	assert.match(panel, /view\.scopes\.map/, "the two scopes come from the state, which comes from the rules");
	assert.match(panel, /type="radio"/);
	assert.match(panel, /disabled=\{choice\.disabled\}/, "a scope that is not allowed is disabled, by the state");
	assert.match(panel, /retryPanelView\(\{ step, scope, draft, open, listing, saving, permissionFor \}\)/, "every control is drawn from the one state function");
	assert.doesNotMatch(panel, /disabled=\{saving\}/, "no control decides its own disabled state any more");
	assert.match(panel, /aria-describedby=\{lineId\(view\.agent\.reason\)\}/, "a control names the reason line it is off for");
	assert.match(panel, /title=\{view\.agent\.reason \?\? undefined\}/, "and shows the reason in its title");
	assert.match(panel, /aria-describedby=\{!open && view\.open\.reason \? `\$\{idBase\}-open-reason` : undefined\}/, "the open button points to its reason while the panel is closed");
});

test("the create and clone dialogs show the recovery agent with Workflow's agent first, only on a hub that has the controls", () => {
	const dialog = read("views/CreateWorkflowModal.tsx");
	assert.match(dialog, /\{workflowAgents && \(/);
	assert.match(dialog, /recoveryAgentOptions\(runners\)/, "the choices come from the probe, with Workflow's agent first");
	assert.match(dialog, /draftAfterPick\(current, next, withModels, runner\)/, "a change of the recovery agent clears what the new one does not have");
	assert.match(dialog, /label="Recovery agent"/);
	assert.match(dialog, /label="Recovery model"/);
	assert.match(dialog, /createRecoveryFields\(workflowAgents, recovery\)/);
	assert.match(dialog, /cloneRecoveryFields\(workflowAgents, recovery, \{ runner \}, source \? \{ runner: source\.harness, recovery: recoveryDraftOf\(source\) \} : null\)/);
	assert.match(dialog, /setWorkflowAgents\(supportsAgents\)/, "the marker comes from GET /api/runners");
	assert.match(dialog, /hubHasWorkflowAgents\(caps\)/);
});

test("the Target page shows its planner's current agent: the line is read from the planner's workflow in the list", () => {
	const targets = read("views/TargetsView.tsx");
	assert.match(targets, /const agent = plannerAgentLine\(plannerWorkflow\);/);
	assert.match(targets, /const plannerWorkflow = target\.planner \? workflows\.find\(/, "from the workflows the page shows, which refresh");
});

test("the App's handlers call the routes with the contract's methods and paths, and show the server's text next to the control", () => {
	const client = read("api/client.ts");
	assert.match(client, /\/api\/workflows\/\$\{workflowId\}\/agent`, \{\s*method: "PATCH"/);
	assert.match(client, /\/api\/workflows\/\$\{workflowId\}\/agent`, \{ method: "DELETE"/);
	assert.match(client, /\/steps\/\$\{stepId\}\/retry-agent`/);
	assert.match(client, /method: "POST",\s*admin: true,\s*body: json\(input\)/);
	assert.match(client, /\/api\/workflows\/\$\{workflowId\}\/recovery-agent`, \{\s*method: "PATCH"/);
	const app = read("App.tsx");
	assert.match(app, /api\.setWorkflowAgent\(selectedWorkflow\.id, agentChangeBody\(draft\)\)/);
	assert.match(app, /api\.cancelWorkflowAgent\(selectedWorkflow\.id\)/);
	assert.match(app, /api\.updateWorkflowRecoveryAgent\(selectedWorkflow\.id, recoveryAgentBody\(draft\)\)/);
	assert.match(app, /api\.retryStepWithAgent\(selectedWorkflow\.id, stepId, body\)/);
	assert.match(app, /return failureText\(err, "Could not change the agent\."\);/);
});

test("the controls keep to 390 px: long agent and model names wrap inside their select, and the row wraps", () => {
	const css = read("components/AgentFact.module.css");
	assert.match(css, /overflow-wrap: anywhere/);
	assert.match(css, /@media \(max-width: 30rem\)/);
	assert.match(css, /flex: 1 1 100%/, "on a phone each select takes the full row");
	assert.match(css, /flex-wrap: wrap/);
});

test("the retry panel takes a full line of the step's row of actions, as a flex row and as the grid of a phone, and stretches no button", () => {
	const panel = read("components/RetryWithAgent.tsx");
	assert.match(panel, /<div className=\{styles\.retry\} data-retry-with-agent>/, "the wrapper is not a cell of the row");
	assert.match(panel, /<fieldset id=\{`\$\{idBase\}-panel`\} className=\{`\$\{styles\.wide\} \$\{styles\.panel\}`\}>/, "the panel has the full-line class");
	assert.match(panel, /<p className=\{`hint \$\{styles\.wide\}`\} id=\{`\$\{idBase\}-open-reason`\}/, "and so has the reason that the button is off");
	const css = read("components/AgentFact.module.css");
	const rule = (selector: string): string => css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
	assert.match(rule(".retry"), /display: contents;/);
	assert.match(rule(".retry > :global(.btn)"), /grid-column: 1 \/ -1;/, "its long label does not fit in half of a phone's row");
	assert.match(rule(".retry > .wide"), /flex: 1 1 100%;/, "a line of its own in the flex row");
	assert.match(rule(".retry > .wide"), /grid-column: 1 \/ -1;/, "every column of the phone's grid");
	assert.match(rule(".retry > .wide"), /min-width: 0;/, "a fieldset is never wider than its line");
	assert.match(rule(".panel"), /border: 1px solid var\(--border-strong\);/, "one border, not the browser's own for a fieldset");
	assert.doesNotMatch(rule(".scopes") + rule(".scope"), /border/, "no line inside another line");
	const row = read("views/StepItem.module.css");
	assert.match(row, /\n\.actions \{\s*display: flex;\s*flex-wrap: wrap;/, "the row those two rules are for: it wraps");
	assert.match(row, /\n\t\.actions \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/, "and it is a grid on a phone");
});

test("the answer of the planner's and the workflow's agent is read from the answer keys, not a list written in the page", () => {
	const lib = read("lib/agent.ts");
	assert.doesNotMatch(lib, /"claude", "codex"|\["claude", "codex"/, "the choices are never a list of ours");
	const controls = read("lib/agent-controls.ts");
	assert.doesNotMatch(controls, /"claude", "codex"|\["claude", "codex"/, "nor in the card's rules");
	assert.match(controls, /agentChoices\(runners\)/, "the agent choices come from GET /api/runners");
	const card = read("components/AgentCard.tsx");
	assert.match(card, /useHostRunners\(\)/);
	const editor = read("components/AgentEditor.tsx");
	assert.doesNotMatch(editor, /"claude", "codex"|\["claude", "codex"/);
});

test("the old Recovery model and level are drawn only where the Failure recovery agent block is not, and that block lists its own agent's choices", () => {
	const detail = read("views/WorkflowDetail.tsx");
	assert.match(detail, /\{!workflowHasRecoveryAgent\(workflow\) && \(\s*<WorkflowModelFact[\s\S]*?kind="recovery"/, "the old block is hidden when the new one is drawn");
	const model = read("components/WorkflowModelFact.tsx");
	assert.match(model, /const listAgent = isRecovery \? recoveryAgentOf\(workflow\) : workflow\.harness;/, "the recovery's list follows its agent");
	assert.match(model, /effortControl\(effortLevels\(runners, listAgent\), listAgent\)/);
	assert.match(model, /caps\.runners\.find\(\(r\) => r\.id === listAgent\)/);
});

test("the editor is inline from 640 px and a bottom sheet below it; Escape closes it and the focus goes back to its Change button", () => {
	const card = read("components/AgentCard.tsx");
	assert.match(card, /const SHEET_QUERY = "\(max-width: 639\.98px\)";/, "the sheet is below 640 px");
	assert.match(card, /placement=\{sheet \? "sheet" : "inline"\}/, "one editor, drawn as a sheet or inline from the same state");
	const editor = read("components/AgentEditor.tsx");
	assert.match(editor, /<Modal open title=\{title\} onClose=\{requestClose\} footer=\{footer\}>/, "the sheet is the dialog, with Save and Cancel in its foot");
	assert.match(editor, /if \(ev\.key === "Escape"\) closeRef\.current\(\);/, "Escape closes the inline editor, wherever the focus is");
	assert.match(card, /changeButtons\.current\[key\]\?\.focus\(\);/, "closing gives the focus back to the row's Change button");
	assert.match(editor, /input\[type=radio\]:checked:not\(\[disabled\]\)"\)/, "opening moves the focus into the editor, to the checked agent");
});

test("the pending line has its Cancel, which the page sends as DELETE .../agent, and a Change button is off while a request runs", () => {
	const card = read("components/AgentCard.tsx");
	assert.match(card, /aria-label="Cancel the pending change of agent"/);
	assert.match(card, /const text = await onCancelAgent\(\);/);
	assert.match(card, /disabled=\{row\.change\.disabled\}/, "each Change button is off by the card's state");
	const detail = read("views/WorkflowDetail.tsx");
	assert.match(detail, /onCancelAgent=\{onCancelWorkflowAgent\}/, "the page hands the card the Cancel");
	const app = read("App.tsx");
	assert.match(app, /api\.cancelWorkflowAgent\(selectedWorkflow\.id\)/, "and the App sends DELETE .../agent");
});

test("while a save runs, Cancel and Escape do nothing and the card is busy, so the answer always finds its editor", () => {
	const editor = read("components/AgentEditor.tsx");
	assert.match(editor, /const requestClose = \(\): void => \{\s*if \(!busy\.current\) onClose\(\);\s*\};/, "closing is refused while the request runs");
	assert.match(editor, /disabled=\{saving\} onClick=\{requestClose\}/, "Cancel is off while the request runs");
	assert.match(editor, /document\.addEventListener\("keydown", onKey\);/, "Escape is listened to on the page, wherever the focus is");
	const card = read("components/AgentCard.tsx");
	assert.match(card, /busy: busy \|\| cancelling \|\| saving,/, "no Change or Cancel starts while a save runs");
	assert.match(card, /setOpen\(\(now\) => \(now === key \? null : now\)\);/, "a save closes only the editor it came from");
});

test("a refused save keeps the editor open and gives the focus back to Save; the Agent's choices are radio options with their notes", () => {
	const editor = read("components/AgentEditor.tsx");
	assert.match(editor, /\}, \[error\]\);/, "the focus is put back on Save after the answer");
	assert.match(editor, /if \(error\) saveRef\.current\?\.focus\(\);/);
	assert.match(editor, /type="radio"/, "one radio per agent");
	assert.match(editor, /\{option\.note && <small>\{option\.note\}<\/small>\}/, "each with its second line");
	assert.match(editor, /\{showFields && \(/, "the model and effort are drawn for another agent only");
});

test("the Model and effort's save returns its reason, which the card shows next to the editor; the App's card saves do not toast a refusal twice", () => {
	const app = read("App.tsx");
	assert.match(app, /const handleSaveCardModel = async \(model: string\): Promise<string \| null> => \{/);
	assert.match(app, /return failureText\(err, "Could not save the model\."\);/);
	assert.match(app, /onSaveCardModel=\{handleSaveCardModel\}/);
	const detail = read("views/WorkflowDetail.tsx");
	assert.match(detail, /onSaveModel=\{onSaveCardModel\}/);
	const card = read("components/AgentCard.tsx");
	assert.match(card, /const text = await onSaveModel\(changes\.model\);\s*if \(text\) return text;/);
});

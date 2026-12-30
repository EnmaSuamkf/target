/**
 * The workflow page's agent card (hub/ui/src/lib/agent-controls.ts): its three rows, the editor of each row, the draft that
 * follows a new agent, and the request each Save and Cancel sends (docs/mockups/agent-controls-proposal.html).
 *
 * The same layers as the other ui-*.test.ts files, and no DOM:
 *
 *  1. **The rows**: what each of the three rows shows, when a row is locked or off, the pending change, and the chip.
 *  2. **The editors**: the agent options, the models and efforts of the agent the draft names (from the runners answer,
 *     never from a list in the code), the notice, and Save with its reason.
 *  3. **The drafts and the requests**: what a change of agent clears, the bodies and paths each Save and Cancel sends,
 *     and an older hub: no card, and no new field sent.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { RunnerAvailability, RunnerModel } from "./ui/src/api/types.ts";
import type { AgentDraft } from "./ui/src/lib/agent.ts";
import type {
	Activity,
	AgentCard,
	AgentCardInput,
	AgentCardRow,
	AgentCardWorkflow,
	AgentRowKey,
	EditorInput,
} from "./ui/src/lib/agent-controls.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-ui-agent-controls-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
test.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

const {
	activityOf,
	agentCard,
	agentCardShown,
	agentChangeRequest,
	agentEditorView,
	agentOptions,
	cancelAgentChangeRequest,
	draftAfterPick,
	effortPanel,
	MODEL_EFFORT_LOCKED_REASON,
	MODEL_EFFORT_NOTICE,
	modelEffortChanges,
	editorTitle,
	modelChoices,
	modelEffortEditorView,
	modelOptions,
	modelsOf,
	openingAgentDraft,
	recoveryAgentOptions,
	recoveryAgentRequest,
	recoveryEditorView,
	ROW_LABELS,
	runnersWithModels,
} = await import("./ui/src/lib/agent-controls.ts");
const { AGENT_RUNNING_NOTE, NEW_CONVERSATION_SENTENCE, RECOVERY_NOTE, stepAgentLine, stepHasRanWith } = await import(
	"./ui/src/lib/agent.ts"
);

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string): string => fs.readFileSync(path.join(here, "ui", "src", file), "utf8");

const model = (id: string, label = id): RunnerModel => ({ id, label, source: "seed" });

/** GET /api/runners?models=1 as the hub answers it: the agents in its order, with their models and efforts. */
const RUNNERS: RunnerAvailability[] = [
	{
		id: "claude",
		installed: true,
		efforts: ["low", "medium", "high", "xhigh", "max"],
		models: [model("claude-haiku-5-5", "Haiku 5.5"), model("claude-opus-5-6", "Opus 5.6")],
	},
	{ id: "codex", installed: true, efforts: ["low", "high"], models: [model("gpt-5.3-codex")] },
	{ id: "cursor", installed: false, efforts: [], models: [model("claude-opus-4-8[effort=high]")] },
];

const IDLE: Activity = { stepRunning: false, recovering: false };
const RUNNING: Activity = { stepRunning: true, recovering: false };
const RECOVERING: Activity = { stepRunning: false, recovering: true };
const MANAGE = "Requires client.workflows.manage";

/** A workflow as the hub answers it now: every agent key present, on Claude Code with haiku and xhigh, recovery on the workflow's agent. */
function workflow(over: Partial<AgentCardWorkflow> = {}): AgentCardWorkflow {
	return {
		harness: "claude",
		model: "claude-haiku-5-5",
		effort: "xhigh",
		agentChange: null,
		recoveryRunner: null,
		recoveryModel: "claude-opus-5-6",
		recoveryEffort: "high",
		lastSessionId: null,
		...over,
	};
}

function cardWith(
	over: Partial<AgentCardWorkflow> = {},
	activity: Activity = IDLE,
	permissions: AgentCardInput["permissions"] = {},
	busy = false,
): AgentCard {
	const card = agentCard({ workflow: workflow(over), activity, permissions, busy });
	assert.ok(card, "a hub that knows the agent controls draws the card");
	return card;
}

function rowOf(card: AgentCard, key: AgentRowKey): AgentCardRow {
	const found = card.rows.find((row) => row.key === key);
	assert.ok(found, `the card has the ${key} row`);
	return found;
}

/** The editor input for a workflow: nothing in flight, no permission missing, the runners above. */
function editor(over: Partial<EditorInput> = {}): EditorInput {
	return { workflow: workflow(), runners: RUNNERS, activity: IDLE, permission: null, saving: false, ...over };
}

const CLI_DEFAULT = { value: "", label: "CLI default" };

// --- 1. the rows ---------------------------------------------------------------------------------

test("the lib has no React import and no DOM access", () => {
	const source = read("lib/agent-controls.ts");
	assert.doesNotMatch(source, /from ["']react/);
	assert.doesNotMatch(source, /\bdocument\.|\bwindow\./);
});

test("the card has its three rows in the mockup's order, under its labels", () => {
	const card = cardWith();
	assert.deepEqual(
		card.rows.map((row) => row.label),
		["Agent", "Model and effort", "Failure recovery"],
	);
	assert.deepEqual(
		card.rows.map((row) => row.key),
		["agent", "modelEffort", "recovery"],
	);
	assert.equal(ROW_LABELS.modelEffort, "Model and effort");
});

test("the Agent row names the current agent, stays changeable while a step runs, and says a change starts a new conversation", () => {
	const idle = rowOf(cardWith(), "agent");
	assert.equal(idle.value, "Claude Code");
	assert.equal(idle.hint, "Runs every step. A change starts a new conversation with a handoff.");
	assert.deepEqual(idle.change, { disabled: false, reason: null });
	const running = rowOf(cardWith({}, RUNNING), "agent");
	assert.equal(running.locked, false);
	assert.deepEqual(running.change, { disabled: false, reason: null });
	assert.equal(rowOf(cardWith({ harness: null }), "agent").value, "—");
});

test("the Model and effort row shows the model and effort, applies from the next step, and is locked while a step runs", () => {
	const idle = rowOf(cardWith(), "modelEffort");
	assert.equal(idle.value, "claude-haiku-5-5 · xhigh");
	assert.equal(idle.hint, "Applies from the next step.");
	assert.equal(idle.locked, false);
	assert.deepEqual(idle.change, { disabled: false, reason: null });

	assert.equal(rowOf(cardWith({ model: null, effort: null }), "modelEffort").value, "CLI default · CLI default");

	const running = rowOf(cardWith({}, RUNNING), "modelEffort");
	assert.equal(running.locked, true);
	assert.equal(running.hint, "Locked while a step runs.");
	assert.deepEqual(running.change, { disabled: true, reason: null });

	// Only a running step locks the model and effort: a recovery alone does not.
	assert.equal(rowOf(cardWith({}, RECOVERING), "modelEffort").locked, false);
});

test("the Failure recovery row shows Workflow's agent when none is set, and is locked while a step or a recovery runs", () => {
	const none = rowOf(cardWith(), "recovery");
	assert.equal(none.value, "Workflow's agent · claude-opus-5-6 · high");
	assert.equal(none.hint, "Used when a step fails for good. It relaunches the workflow.");
	assert.deepEqual(none.change, { disabled: false, reason: null });

	const named = rowOf(cardWith({ recoveryRunner: "codex", recoveryModel: null, recoveryEffort: null }), "recovery");
	assert.equal(named.value, "OpenAI Codex · CLI default · CLI default");

	for (const activity of [RUNNING, RECOVERING]) {
		const locked = rowOf(cardWith({}, activity), "recovery");
		assert.equal(locked.locked, true);
		assert.equal(locked.hint, "Locked while a step or a recovery runs.");
		assert.equal(locked.change.disabled, true);
	}
});

test("a missing permission turns each row's Change off, with its reason as visible text", () => {
	const card = cardWith({}, IDLE, { agent: MANAGE, modelEffort: MANAGE, recovery: MANAGE });
	for (const key of ["agent", "modelEffort", "recovery"] as const) {
		assert.deepEqual(rowOf(card, key).change, { disabled: true, reason: MANAGE });
	}
});

test("while a request runs, no Change starts another one", () => {
	const card = cardWith({}, IDLE, {}, true);
	for (const key of ["agent", "modelEffort", "recovery"] as const) {
		assert.equal(rowOf(card, key).change.disabled, true);
	}
});

test("a change waiting for the work in flight shows its line and a Cancel, and no change shows neither", () => {
	const waiting = { runner: "codex", model: null, effort: null, requestedAt: "2026-12-30T10:00:00.000Z" };
	assert.deepEqual(cardWith({ agentChange: waiting }, RUNNING).pending, {
		line: "Changes to OpenAI Codex at the next step",
		cancel: { disabled: false, reason: null },
	});
	assert.deepEqual(cardWith({ agentChange: waiting }, RUNNING, { agent: MANAGE }).pending?.cancel, { disabled: true, reason: MANAGE });
	assert.equal(cardWith({}, RUNNING).pending, null);
});

test("the chip says what runs: a step, a recovery, or nothing", () => {
	assert.equal(cardWith({}, RUNNING).chip, "Step running");
	assert.equal(cardWith({}, RECOVERING).chip, "Recovery running");
	assert.equal(cardWith().chip, "Idle");
});

test("the activity comes from the status: a step runs on running, a recovery on recovering, and waiting is neither", () => {
	assert.deepEqual(activityOf({ status: "running" }), RUNNING);
	assert.deepEqual(activityOf({ status: "recovering" }), RECOVERING);
	assert.deepEqual(activityOf({ status: "waiting" }), IDLE);
});

// --- 2. the editors -----------------------------------------------------------------------------

test("the Agent editor lists the agents the hub gives, in its order, and names those not installed here", () => {
	const view = agentEditorView({ ...editor(), draft: { runner: "claude", model: "claude-haiku-5-5", effort: "xhigh" } });
	assert.deepEqual(view.agents, [
		{ value: "claude", text: "Claude Code", installed: true, note: "Current agent" },
		{ value: "codex", text: "OpenAI Codex", installed: true, note: "New conversation, with a handoff" },
		{ value: "cursor", text: "Cursor Agent (not installed)", installed: false, note: "Effort goes in the model id" },
	]);
	// The list is the hub's: an agent it adds is an option too, whatever its name.
	assert.equal(agentOptions([...RUNNERS, { id: "free-code", installed: true, efforts: [] }]).at(-1)?.value, "free-code");
	assert.deepEqual(
		recoveryAgentOptions(RUNNERS).slice(0, 2),
		[
			{ value: "", text: "Workflow's agent", installed: true, note: "Same agent as the workflow" },
			{ value: "claude", text: "Claude Code", installed: true, note: null },
		],
	);
});

test("with the current agent in the draft, Save is off with its reason, no notice is shown, and the lists are that agent's", () => {
	const view = agentEditorView({ ...editor(), draft: { runner: "claude", model: "claude-haiku-5-5", effort: "xhigh" } });
	assert.deepEqual(view.save, {
		label: "Save",
		disabled: true,
		reason: "Choose another agent. The model and the effort of the current agent are changed in Model and Effort.",
	});
	assert.equal(view.notice, null);
	assert.deepEqual(view.models, [CLI_DEFAULT, { value: "claude-haiku-5-5", label: "Haiku 5.5 (claude-haiku-5-5)" }, { value: "claude-opus-5-6", label: "Opus 5.6 (claude-opus-5-6)" }]);
	assert.deepEqual(view.effort, {
		kind: "picker",
		options: [CLI_DEFAULT, ...["low", "medium", "high", "xhigh", "max"].map((level) => ({ value: level, label: level }))],
	});
});

test("a different agent gets the handoff notice, a Switch button, and the models and levels of that agent", () => {
	const view = agentEditorView({ ...editor(), draft: { runner: "codex", model: "gpt-5.3-codex", effort: "high" } });
	assert.equal(view.notice, NEW_CONVERSATION_SENTENCE);
	assert.deepEqual(view.save, { label: "Switch to OpenAI Codex", disabled: false, reason: null });
	assert.deepEqual(view.models, [CLI_DEFAULT, { value: "gpt-5.3-codex", label: "gpt-5.3-codex" }]);
	assert.deepEqual(view.effort, {
		kind: "picker",
		options: [CLI_DEFAULT, { value: "low", label: "low" }, { value: "high", label: "high" }],
	});
	assert.equal(view.workNote, null);
});

test("an agent that takes its effort in the model id gets no effort picker, but a line that says so", () => {
	const view = agentEditorView({ ...editor(), draft: { runner: "cursor", model: "", effort: "" } });
	assert.equal(view.effort.kind, "explain");
	assert.match(view.effort.kind === "explain" ? view.effort.text : "", /takes the effort inside the model id/);
	assert.deepEqual(view.models, [CLI_DEFAULT, { value: "claude-opus-4-8[effort=high]", label: "claude-opus-4-8[effort=high]" }]);
});

test("until the hub lists the models and the efforts, the editor has no model list and no effort picker", () => {
	const bare: RunnerAvailability[] = [{ id: "codex", installed: true }];
	const view = agentEditorView({ ...editor({ runners: bare }), draft: { runner: "codex", model: "", effort: "" } });
	assert.equal(view.models, null);
	assert.deepEqual(view.effort, { kind: "none" });
	assert.equal(modelsOf(bare, "codex"), null);
	assert.equal(modelOptions(null, "anything"), null);
});

test("a stored model or level the agent no longer lists stays in its picker, after the CLI default", () => {
	const view = agentEditorView({ ...editor(), draft: { runner: "codex", model: "gpt-old", effort: "xhigh" } });
	assert.deepEqual(view.models?.slice(0, 2), [CLI_DEFAULT, { value: "gpt-old", label: "gpt-old" }]);
	assert.ok(view.effort.kind === "picker");
	assert.deepEqual(view.effort.options.slice(0, 2), [CLI_DEFAULT, { value: "xhigh", label: "xhigh" }]);
});

test("while a step runs, the Agent editor still saves, and says the change applies at the next step", () => {
	const view = agentEditorView({ ...editor({ activity: RUNNING }), draft: { runner: "codex", model: "", effort: "" } });
	assert.equal(view.workNote, AGENT_RUNNING_NOTE);
	assert.equal(view.save.disabled, false);
	assert.equal(view.fields.disabled, false);
});

test("a missing permission or a request in flight turns the Agent editor's Save and fields off, with the reason", () => {
	const draft = { runner: "codex", model: "", effort: "" };
	const denied = agentEditorView({ ...editor({ permission: MANAGE }), draft });
	assert.deepEqual(denied.save, { label: "Switch to OpenAI Codex", disabled: true, reason: MANAGE });
	assert.deepEqual(denied.fields, { disabled: true, reason: MANAGE });
	const saving = agentEditorView({ ...editor({ saving: true }), draft });
	assert.deepEqual(saving.save, { label: "Switch to OpenAI Codex", disabled: true, reason: "Saving…" });
	assert.deepEqual(saving.fields, { disabled: true, reason: "Saving…" });
});

test("the Model and effort editor offers the workflow's agent's models and levels, and says it applies from the next step", () => {
	const view = modelEffortEditorView({ ...editor(), draft: { model: "claude-opus-5-6", effort: "high" } });
	assert.equal(view.agent, "Claude Code");
	assert.equal(view.notice, MODEL_EFFORT_NOTICE);
	assert.deepEqual(view.save, { label: "Save model and effort", disabled: false, reason: null });
	assert.deepEqual(view.fields, { disabled: false, reason: null });
	assert.deepEqual(
		view.models?.map((option) => option.value),
		["", "claude-haiku-5-5", "claude-opus-5-6"],
	);
});

test("the Model and effort Save says nothing changed, and is off with its reason while a step runs or the permission is missing", () => {
	const same = modelEffortEditorView({ ...editor(), draft: { model: "claude-haiku-5-5", effort: "xhigh" } });
	assert.deepEqual(same.save, { label: "Save model and effort", disabled: true, reason: "Nothing to save." });

	const changed = { model: "claude-opus-5-6", effort: "high" };
	const running = modelEffortEditorView({ ...editor({ activity: RUNNING }), draft: changed });
	assert.equal(MODEL_EFFORT_LOCKED_REASON, "A step is running. Model and effort change once it finishes.");
	assert.deepEqual(running.save, { label: "Save model and effort", disabled: true, reason: MODEL_EFFORT_LOCKED_REASON });
	assert.deepEqual(running.fields, { disabled: true, reason: MODEL_EFFORT_LOCKED_REASON });

	const denied = modelEffortEditorView({ ...editor({ permission: MANAGE }), draft: changed });
	assert.deepEqual(denied.save, { label: "Save model and effort", disabled: true, reason: MANAGE });

	const saving = modelEffortEditorView({ ...editor({ saving: true }), draft: changed });
	assert.deepEqual(saving.save, { label: "Save model and effort", disabled: true, reason: "Saving…" });
});

test("the Failure recovery editor offers Workflow's agent first, and the models and levels of the agent it runs with", () => {
	const draft = { runner: "", model: "claude-opus-5-6", effort: "high" };
	const view = recoveryEditorView({ ...editor(), draft });
	assert.equal(view.notice, RECOVERY_NOTE);
	assert.equal(view.save.label, "Save recovery agent");
	// "" is the workflow's agent (Claude Code here), so its lists are the workflow's.
	assert.deepEqual(
		view.models?.map((option) => option.value),
		["", "claude-haiku-5-5", "claude-opus-5-6"],
	);
	assert.deepEqual(view.effort.kind === "picker" ? view.effort.options.map((option) => option.value) : null, ["", "low", "medium", "high", "xhigh", "max"]);

	const named = recoveryEditorView({ ...editor(), draft: { runner: "codex", model: "gpt-5.3-codex", effort: "high" } });
	assert.deepEqual(named.models, [CLI_DEFAULT, { value: "gpt-5.3-codex", label: "gpt-5.3-codex" }]);
	assert.deepEqual(named.effort, {
		kind: "picker",
		options: [CLI_DEFAULT, { value: "low", label: "low" }, { value: "high", label: "high" }],
	});
});

test("the Failure recovery Save is off while a step or a recovery runs, and nothing changed is nothing to save", () => {
	const changed = { runner: "codex", model: "gpt-5.3-codex", effort: "high" };
	for (const activity of [RUNNING, RECOVERING]) {
		const view = recoveryEditorView({ ...editor({ activity }), draft: changed });
		assert.deepEqual(view.save, {
			label: "Save recovery agent",
			disabled: true,
			reason: "A recovery or a step is running. Change the recovery agent once it finishes.",
		});
		assert.equal(view.fields.disabled, true);
	}
	const same = recoveryEditorView({ ...editor(), draft: { runner: "", model: "claude-opus-5-6", effort: "high" } });
	assert.deepEqual(same.save, { label: "Save recovery agent", disabled: true, reason: "Nothing to save." });
	const denied = recoveryEditorView({ ...editor({ permission: MANAGE }), draft: changed });
	assert.deepEqual(denied.save, { label: "Save recovery agent", disabled: true, reason: MANAGE });
});

// --- 3. the drafts and the requests --------------------------------------------------------------

test("picking another agent clears the model and the effort the new agent does not have", () => {
	const from: AgentDraft = { runner: "claude", model: "claude-haiku-5-5", effort: "xhigh" };
	// codex lists only gpt-5.3-codex and levels low and high: neither the model nor xhigh is kept.
	assert.deepEqual(draftAfterPick(from, "codex", RUNNERS, "claude"), { runner: "codex", model: "", effort: "" });
	// cursor has no levels, and lists another model: both are cleared.
	assert.deepEqual(draftAfterPick(from, "cursor", RUNNERS, "claude"), { runner: "cursor", model: "", effort: "" });
});

test("a level the new agent has is kept, and a model it does not list is cleared", () => {
	const from: AgentDraft = { runner: "codex", model: "gpt-5.3-codex", effort: "high" };
	assert.deepEqual(draftAfterPick(from, "claude", RUNNERS, "codex"), { runner: "claude", model: "", effort: "high" });
});

test("the same agent keeps the draft as it is, and the workflow's agent is the same agent as its own name", () => {
	const from: AgentDraft = { runner: "claude", model: "claude-opus-5-6", effort: "max" };
	assert.deepEqual(draftAfterPick(from, "claude", RUNNERS, "claude"), from);
	const recovery: AgentDraft = { runner: "", model: "claude-opus-5-6", effort: "max" };
	assert.deepEqual(draftAfterPick(recovery, "claude", RUNNERS, "claude"), { runner: "claude", model: "claude-opus-5-6", effort: "max" });
	assert.deepEqual(draftAfterPick(from, "", RUNNERS, "claude"), { runner: "", model: "claude-opus-5-6", effort: "max" });
});

test("moving the Failure recovery to the workflow's agent checks its model and effort against that agent", () => {
	// The workflow runs Claude Code: gpt-5.3-codex is not its model, high is one of its levels.
	assert.deepEqual(draftAfterPick({ runner: "codex", model: "gpt-5.3-codex", effort: "high" }, "", RUNNERS, "claude"), {
		runner: "",
		model: "",
		effort: "high",
	});
});

test("with no list loaded yet the model is cleared, since it cannot be confirmed", () => {
	const bare: RunnerAvailability[] = [
		{ id: "claude", installed: true },
		{ id: "codex", installed: true },
	];
	assert.deepEqual(draftAfterPick({ runner: "claude", model: "claude-haiku-5-5", effort: "xhigh" }, "codex", bare, "claude"), {
		runner: "codex",
		model: "",
		effort: "",
	});
});

test("PATCH .../agent sends the agent with its model and effort, and null for the CLI default, and no recovery field", () => {
	assert.deepEqual(agentChangeRequest("wf-1", { runner: "codex", model: "", effort: "" }), {
		method: "PATCH",
		path: "/api/workflows/wf-1/agent",
		body: { runner: "codex", model: null, effort: null },
	});
	assert.deepEqual(agentChangeRequest("wf-1", { runner: "codex", model: "gpt-5.3-codex", effort: "high" }), {
		method: "PATCH",
		path: "/api/workflows/wf-1/agent",
		body: { runner: "codex", model: "gpt-5.3-codex", effort: "high" },
	});
});

test("Cancel of a pending change is DELETE .../agent, with no body", () => {
	assert.deepEqual(cancelAgentChangeRequest("wf-1"), { method: "DELETE", path: "/api/workflows/wf-1/agent" });
});

test("PATCH .../recovery-agent sends the recovery's agent with its model and effort, and a null agent for the workflow's own", () => {
	assert.deepEqual(recoveryAgentRequest("wf-1", { runner: "", model: "", effort: "" }), {
		method: "PATCH",
		path: "/api/workflows/wf-1/recovery-agent",
		body: { recoveryRunner: null, recoveryModel: null, recoveryEffort: null },
	});
	assert.deepEqual(recoveryAgentRequest("wf-1", { runner: "codex", model: "gpt-5.3-codex", effort: "high" }), {
		method: "PATCH",
		path: "/api/workflows/wf-1/recovery-agent",
		body: { recoveryRunner: "codex", recoveryModel: "gpt-5.3-codex", recoveryEffort: "high" },
	});
});

test("a workflow id is encoded in its path", () => {
	assert.equal(cancelAgentChangeRequest("a b").path, "/api/workflows/a%20b/agent");
});

test("a Model and effort Save sends only what changed, and an empty value for the CLI default", () => {
	const stored = { model: "claude-haiku-5-5", effort: "xhigh" };
	assert.deepEqual(modelEffortChanges({ model: "claude-opus-5-6", effort: "xhigh" }, stored), { model: "claude-opus-5-6" });
	assert.deepEqual(modelEffortChanges({ model: "claude-haiku-5-5", effort: "" }, stored), { effort: "" });
	assert.deepEqual(modelEffortChanges(stored, stored), {});
});

test("an older hub's answer draws no card, so no request is built for it", () => {
	const older = { harness: "claude", model: null, effort: null, lastSessionId: null };
	assert.equal(agentCard({ workflow: older, activity: IDLE, permissions: {}, busy: false }), null);
	assert.equal(agentCardShown({ agentChange: null }), false);
	assert.equal(agentCardShown({ recoveryRunner: null }), false);
	assert.equal(agentCardShown({ agentChange: null, recoveryRunner: null }), true);
});

test("an older hub's step has no agent line: a step without ranWith shows none", () => {
	assert.equal(stepHasRanWith({}), false);
	assert.equal(stepAgentLine(undefined), null);
});

test("the model picker is never empty: until the list is loaded it holds the CLI default and the stored model alone", () => {
	assert.deepEqual(modelChoices(null, ""), [CLI_DEFAULT]);
	assert.deepEqual(modelChoices(null, "gpt-old"), [CLI_DEFAULT, { value: "gpt-old", label: "gpt-old" }]);
	assert.deepEqual(modelChoices(modelsOf(RUNNERS, "codex"), "gpt-5.3-codex"), [CLI_DEFAULT, { value: "gpt-5.3-codex", label: "gpt-5.3-codex" }]);
});

test("the runners answer carries the models a list has loaded, and keeps the others as they were", () => {
	const listed = { codex: [model("gpt-5.3-codex")] };
	const merged = runnersWithModels(RUNNERS, listed);
	assert.deepEqual(merged.find((r) => r.id === "codex")?.models, [model("gpt-5.3-codex")]);
	assert.deepEqual(merged.find((r) => r.id === "claude")?.models, RUNNERS[0]?.models, "an agent not listed keeps its own");
	assert.deepEqual(runnersWithModels(RUNNERS, null), RUNNERS, "nothing listed: the answer as it is");
	assert.equal(modelsOf(runnersWithModels(RUNNERS, { cursor: [] }), "cursor")?.length, 0, "a listed agent with no model lists none");
});

test("the notes beside the choices: the current agent, an agent that takes its effort in the model id, a handoff, and Workflow's agent", () => {
	assert.deepEqual(agentOptions(RUNNERS, "codex").map((option) => option.note), ["New conversation, with a handoff", "Current agent", "Effort goes in the model id"]);
	assert.equal(agentOptions(RUNNERS, "codex")[1]?.note, "Current agent");
	assert.equal(agentOptions(RUNNERS)[0]?.note, "New conversation, with a handoff", "with no current agent, nothing is current");
	assert.equal(agentOptions([{ id: "codex", installed: true }], "claude")[0]?.note, "New conversation, with a handoff", "an agent whose levels are not listed is a handoff");
	assert.deepEqual(recoveryAgentOptions(RUNNERS).map((option) => option.note), ["Same agent as the workflow", null, null, null]);
});

test("the editor's title is the mockup's: the Model and effort names its agent", () => {
	assert.equal(editorTitle("agent", "claude"), "Change agent");
	assert.equal(editorTitle("modelEffort", "codex"), "Model and effort · OpenAI Codex");
	assert.equal(editorTitle("modelEffort", null), "Model and effort · —");
	assert.equal(editorTitle("recovery", "claude"), "Failure recovery agent");
});

test("an Agent editor opens on the change waiting for the work in flight, and on the workflow's agent otherwise", () => {
	const waiting = { runner: "codex", model: "gpt-5.3-codex", effort: null, requestedAt: "t" };
	assert.deepEqual(openingAgentDraft(workflow({ agentChange: waiting })), { runner: "codex", model: "gpt-5.3-codex", effort: "" });
	assert.deepEqual(openingAgentDraft(workflow()), { runner: "claude", model: "claude-haiku-5-5", effort: "xhigh" });
});

test("the Model and effort note says the change applies from the next step; a session adds that the CLI may keep its model", () => {
	const view = modelEffortEditorView({ ...editor(), draft: { model: "claude-opus-5-6", effort: "high" } });
	assert.equal(view.notice, "Applies from the next step.", "a workflow with no session says only that");
	const withSession = modelEffortEditorView({ ...editor({ workflow: workflow({ lastSessionId: "s-1" }) }), draft: { model: "claude-opus-5-6", effort: "high" } });
	assert.match(withSession.notice, /already has a session/);
});

test("the Agent editor draws its fields and the handoff notice only for another agent", () => {
	const same = agentEditorView({ ...editor(), draft: { runner: "claude", model: "claude-haiku-5-5", effort: "xhigh" } });
	assert.equal(same.changed, false);
	const other = agentEditorView({ ...editor(), draft: { runner: "codex", model: "", effort: "" } });
	assert.equal(other.changed, true);
});

test("the model hint: a switched agent says its CLI default is used until a list is loaded, and the saved value is kept otherwise", () => {
	// The editor's hint is the component's; the lib's rule it reads is that a switched model is cleared until the list lands.
	assert.deepEqual(draftAfterPick({ runner: "claude", model: "claude-haiku-5-5", effort: "" }, "codex", [{ id: "codex", installed: true }], "claude"), { runner: "codex", model: "", effort: "" });
});

test("effortPanel of an agent with no levels list is nothing, and of an empty list is the explanation", () => {
	assert.deepEqual(effortPanel(null, "claude", ""), { kind: "none" });
	assert.equal(effortPanel([], "cursor", "").kind, "explain");
});

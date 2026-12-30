/**
 * Reasoning effort in the hub UI (hub/ui): an Effort picker beside every model
 * picker, with the levels GET /api/runners returns for the agent.
 *
 * The same layers as the other ui-*.test.ts files, and no DOM:
 *
 *  1. **The rules** (lib/effort.ts and the effort half of lib/standalone.ts),
 *     called directly: which control an agent gets, what the first option says,
 *     what a change of agent does, and what each form sends.
 *  2. **An older hub**, which returns no `efforts` and no effort fields: no
 *     picker, no error, and no effort field in anything a form sends.
 *  3. **Against the real hub**: the levels the pickers offer are the ones the hub
 *     returns, and what the forms send is what the API takes.
 *  4. **The wiring**, at source level: every place with a model picker really
 *     draws its Effort beside it, with a label, from these rules.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { RunnerAvailability, StandaloneSettings, Step, TemplateStep, Workflow } from "./ui/src/api/types.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-ui-effort-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
test.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

const {
	CLI_DEFAULT_EFFORT,
	CURSOR_EFFORT_EXAMPLE,
	cloneEffortField,
	createEffortField,
	effortControl,
	effortForAgent,
	effortInModelIdText,
	effortLevels,
	effortOptions,
	effortValue,
	hubHasEfforts,
	plannerAgentLine,
	seedEffort,
	workflowHasEffort,
	workflowHasRecoveryEffort,
} = await import("./ui/src/lib/effort.ts");
const {
	INHERIT_ALL,
	inheritedLabels,
	keepStandaloneEffort,
	notInheritedEffortNote,
	standaloneFacts,
	standaloneInput,
	standaloneSettings,
	templateKindPatch,
	withStandaloneSetting,
} = await import("./ui/src/lib/standalone.ts");
const { EFFORT_LEVELS } = await import("./effort.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");

type Json = Record<string, unknown>;
type StandaloneWorkflow = NonNullable<Parameters<typeof inheritedLabels>[1]>;

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui/src");
const read = (rel: string): string => fs.readFileSync(path.join(uiDir, rel), "utf8");

/** What a hub that knows efforts answers on GET /api/runners. */
const RUNNERS: RunnerAvailability[] = [
	{ id: "claude", installed: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
	{ id: "free-code", installed: true, efforts: [] },
	{ id: "cursor", installed: true, efforts: [] },
	{ id: "copilot", installed: true, efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
	{ id: "codex", installed: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
];
/** What an older hub answers: the same agents, no `efforts` at all. */
const OLD_RUNNERS: RunnerAvailability[] = RUNNERS.map(({ id, installed }) => ({ id, installed }));

const set = (fields: Partial<StandaloneSettings>): StandaloneSettings => ({ ...INHERIT_ALL, ...fields });
const workflowOn = (fields: Partial<StandaloneWorkflow> = {}): StandaloneWorkflow => ({
	harness: "claude",
	model: null,
	permissionMode: null,
	sandbox: "host",
	effort: null,
	...fields,
});

// --- 1. the rules -------------------------------------------------------------------

test("the levels come from the hub's answer, per agent, in its order; none from the UI itself", () => {
	assert.equal(hubHasEfforts(RUNNERS), true);
	assert.deepEqual(effortLevels(RUNNERS, "claude"), ["low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(effortLevels(RUNNERS, "copilot"), ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(effortLevels(RUNNERS, "cursor"), [], "an empty list is an answer: no levels");
	assert.equal(effortLevels(RUNNERS, "gemini"), null, "an agent the hub did not name");
	assert.equal(effortLevels(RUNNERS, null), null);
	assert.equal(effortLevels(null, "claude"), null, "no answer yet");
	// A hub with another table is followed as it is: nothing is hard-coded.
	const otherTable: RunnerAvailability[] = [{ id: "claude", installed: true, efforts: ["lite", "full"] }];
	assert.deepEqual(effortLevels(otherTable, "claude"), ["lite", "full"]);
	const effortSource = read("lib/effort.ts");
	assert.doesNotMatch(effortSource, /"xhigh"|"minimal"|\["low"/, "lib/effort.ts writes no level down");
});

test("the control for an agent: a picker with its levels, or for Cursor and free-code the explanation with an example", () => {
	assert.deepEqual(effortControl(effortLevels(RUNNERS, "claude"), "claude"), { kind: "picker", levels: ["low", "medium", "high", "xhigh", "max"] });
	const cursor = effortControl(effortLevels(RUNNERS, "cursor"), "cursor");
	assert.equal(cursor.kind, "explain");
	assert.equal(cursor.kind === "explain" && cursor.text, effortInModelIdText("cursor"));
	assert.match(effortInModelIdText("cursor"), /^Cursor Agent takes the effort inside the model id, for example claude-opus-4-8\[effort=high\]\./);
	assert.match(effortInModelIdText("cursor"), /Add such an id as a custom model in Settings > Agent models, then pick it as the model\.$/);
	assert.equal(CURSOR_EFFORT_EXAMPLE, "claude-opus-4-8[effort=high]");
	const freeCode = effortControl(effortLevels(RUNNERS, "free-code"), "free-code");
	assert.equal(freeCode.kind, "explain");
	assert.match(
		effortInModelIdText("free-code"),
		/^free-code takes the effort inside the model id, in the form each model expects, for example <model-id>\[effort=high\]\. Add such an id as a custom model in Settings > Agent models/,
		"free-code's line has an example too",
	);
	assert.deepEqual(effortControl(null, "claude"), { kind: "none" }, "no levels known: nothing");
	assert.equal(CLI_DEFAULT_EFFORT, "CLI default");
});

test("changing the agent clears a level it does not have, and keeps one it has", () => {
	assert.equal(effortForAgent("minimal", effortLevels(RUNNERS, "claude")), "", "claude has no minimal");
	assert.equal(effortForAgent("high", effortLevels(RUNNERS, "codex")), "high", "codex has high");
	assert.equal(effortForAgent("high", effortLevels(RUNNERS, "cursor")), "", "cursor has none");
	assert.equal(effortForAgent("high", null), "", "an agent with unknown levels keeps none");
	assert.equal(effortForAgent("", effortLevels(RUNNERS, "claude")), "");
	// A stored level the agent no longer lists stays an option, so the picker shows what it holds.
	assert.deepEqual(effortOptions(["low", "high"], "turbo"), ["turbo", "low", "high"]);
	assert.deepEqual(effortOptions(["low", "high"], "high"), ["low", "high"]);
	assert.deepEqual(effortOptions(["low", "high"], ""), ["low", "high"]);
	assert.equal(effortValue(null), "");
	assert.equal(effortValue(undefined), "");
	assert.equal(effortValue("max"), "max");
});

test("what the create dialog sends: a level the picker offered, and nothing for the CLI default", () => {
	const claude = effortControl(effortLevels(RUNNERS, "claude"), "claude");
	assert.deepEqual(createEffortField("high", claude), { effort: "high" });
	assert.deepEqual(createEffortField("", claude), {}, "CLI default: no field, as before");
	assert.deepEqual(createEffortField("minimal", claude), {}, "never a level the agent does not have");
	assert.deepEqual(createEffortField("high", effortControl(effortLevels(RUNNERS, "cursor"), "cursor")), {});
});

test("what the clone dialog sends: nothing while it is still the source's, else the choice, empty when cleared", () => {
	const source = { harness: "claude", effort: "high" } as Pick<Workflow, "harness" | "effort">;
	const claude = effortControl(effortLevels(RUNNERS, "claude"), "claude");
	assert.equal(seedEffort(source, "claude"), "high", "it opens on the source's level");
	assert.equal(seedEffort(source, "codex"), "", "not on another agent");
	assert.equal(seedEffort(null, "claude"), "");
	assert.deepEqual(cloneEffortField("high", claude, source, "claude"), {}, "the source's own: inherited");
	assert.deepEqual(cloneEffortField("low", claude, source, "claude"), { effort: "low" });
	assert.deepEqual(cloneEffortField("", claude, source, "claude"), { effort: "" }, "cleared stays cleared");
	const codex = effortControl(effortLevels(RUNNERS, "codex"), "codex");
	assert.deepEqual(cloneEffortField("high", codex, source, "codex"), { effort: "high" }, "on another agent it is sent");
	const cursor = effortControl(effortLevels(RUNNERS, "cursor"), "cursor");
	assert.deepEqual(cloneEffortField("", cursor, source, "cursor"), {}, "no picker: the hub drops the level with the agent");
});

test("a standalone step: the first option says what it inherits; another agent inherits nothing; the card shows the effort", () => {
	assert.equal(inheritedLabels(INHERIT_ALL, workflowOn({ effort: "high" })).standaloneEffort, "high (inherited)");
	assert.equal(inheritedLabels(INHERIT_ALL, workflowOn()).standaloneEffort, "CLI default (inherited)");
	assert.equal(inheritedLabels(set({ standaloneRunner: "claude" }), workflowOn({ effort: "low" })).standaloneEffort, "low (inherited)");
	assert.equal(
		inheritedLabels(set({ standaloneRunner: "codex" }), workflowOn({ effort: "high" })).standaloneEffort,
		"CLI default (not inherited)",
	);
	assert.equal(notInheritedEffortNote(set({ standaloneRunner: "codex" }), workflowOn({ effort: "high" })), "The workflow's own effort is for Claude Code.");
	assert.equal(notInheritedEffortNote(set({}), workflowOn({ effort: "high" })), null);
	// The template editor has no workflow.
	assert.equal(inheritedLabels(INHERIT_ALL, null).standaloneEffort, "Inherited from the workflow");
	assert.equal(inheritedLabels(set({ standaloneRunner: "codex" }), null).standaloneEffort, "Inherited if the agent matches");

	// Picking a level, and the agent changing under it.
	const chosen = withStandaloneSetting(set({ standaloneRunner: "copilot" }), "standaloneEffort", "minimal");
	assert.equal(chosen.standaloneEffort, "minimal");
	assert.equal(withStandaloneSetting(chosen, "standaloneEffort", "").standaloneEffort, null, "back to the first option = inherited");
	const onClaude = keepStandaloneEffort(withStandaloneSetting(chosen, "standaloneRunner", "claude"), effortLevels(RUNNERS, "claude"));
	assert.equal(onClaude.standaloneEffort, null, "claude has no minimal: cleared");
	const high = withStandaloneSetting(set({ standaloneRunner: "claude" }), "standaloneEffort", "high");
	assert.equal(keepStandaloneEffort(withStandaloneSetting(high, "standaloneRunner", "codex"), effortLevels(RUNNERS, "codex")).standaloneEffort, "high");
	assert.equal(keepStandaloneEffort(withStandaloneSetting(high, "standaloneRunner", "cursor"), effortLevels(RUNNERS, "cursor")).standaloneEffort, null);

	assert.deepEqual(
		standaloneFacts({ kind: "standalone", ...set({ standaloneEffort: "low" }), standaloneEffective: { runner: "claude", model: null, effort: "low", permissionMode: "readOnly", sandbox: "host" } }).find((f) => f.label === "Effort"),
		{ label: "Effort", value: "low", own: true },
	);
	assert.deepEqual(
		standaloneFacts({ kind: "standalone", ...set({ standaloneEffort: null }), standaloneEffective: { runner: "claude", model: null, effort: "high", permissionMode: "readOnly", sandbox: "host" } }).find((f) => f.label === "Effort"),
		{ label: "Effort", value: "high", own: false },
		"inherited: what it runs with",
	);
});

test("the Target page names the planner's effort after its agent and model", () => {
	assert.equal(plannerAgentLine({ harness: "claude", model: "sonnet", effort: "high" }), "claude · sonnet · high effort");
	assert.equal(plannerAgentLine({ harness: "claude", model: null, effort: "max" }), "claude · max effort");
	assert.equal(plannerAgentLine({ harness: "claude", model: "sonnet", effort: null }), "claude · sonnet");
	assert.equal(plannerAgentLine({ harness: "claude", model: "sonnet" }), "claude · sonnet", "an older hub: as before");
	assert.equal(plannerAgentLine(null), "—");
});

// --- 2. an older hub ------------------------------------------------------------------

test("an older hub: no `efforts` and no effort fields mean no picker anywhere and no effort field sent", () => {
	// No picker: the runners answer has no levels, the workflow no effort.
	assert.equal(hubHasEfforts(OLD_RUNNERS), false);
	for (const runner of ["claude", "copilot", "codex", "cursor", "free-code"]) {
		assert.deepEqual(effortControl(effortLevels(OLD_RUNNERS, runner), runner), { kind: "none" }, runner);
	}
	const oldWorkflow = { id: "w", harness: "claude", model: "sonnet" } as Workflow;
	assert.equal(workflowHasEffort(oldWorkflow), false, "the workflow page draws no Effort");
	assert.equal(workflowHasRecoveryEffort(oldWorkflow), false, "nor a Recovery effort");
	assert.equal(workflowHasEffort({ effort: null }), true, "a null effort is an answer: the CLI default");

	// Nothing sent: the create body, the clone body.
	const none = effortControl(effortLevels(OLD_RUNNERS, "claude"), "claude");
	assert.deepEqual(createEffortField("", none), {});
	assert.deepEqual(createEffortField("high", none), {}, "not even a stale choice");
	assert.deepEqual(cloneEffortField("", none, oldWorkflow, "claude"), {});
	assert.deepEqual(cloneEffortField("low", effortControl(effortLevels(RUNNERS, "claude"), "claude"), oldWorkflow, "claude"), {}, "a source without the field: nothing");

	// A step and a template step from an older hub carry no standaloneEffort, and the forms send none.
	const oldStep = { kind: "standalone", standaloneRunner: null, standaloneModel: "opus", standalonePermissionMode: null, standaloneSandbox: null } as Step;
	const settings = standaloneSettings(oldStep);
	assert.equal("standaloneEffort" in settings, false);
	const changed = keepStandaloneEffort(withStandaloneSetting(settings, "standaloneRunner", "copilot"), null);
	assert.equal("standaloneEffort" in changed, false, "changing the agent adds none");
	assert.equal("standaloneEffort" in standaloneInput(changed, workflowOn({ effort: undefined }), false), false, "the add and edit forms send none");
	assert.equal("standaloneEffort" in standaloneInput(INHERIT_ALL, null, false), false, "nor a new step");
	const oldTemplateStep = { description: "x", kind: "standalone", ...settings } as TemplateStep;
	assert.equal("standaloneEffort" in templateKindPatch("task", "standalone", oldTemplateStep), false, "the template editor sends none");
	assert.equal("standaloneEffort" in standaloneFacts({ kind: "standalone", ...settings, standaloneEffective: { runner: "claude", model: "opus", permissionMode: "readOnly", sandbox: "host" } }).reduce<Json>((all, f) => ({ ...all, [f.label]: f.value }), {}), false);
	assert.equal(
		standaloneFacts({ kind: "standalone", ...settings, standaloneEffective: { runner: "claude", model: "opus", permissionMode: "readOnly", sandbox: "host" } }).some((f) => f.label === "Effort"),
		false,
		"the card has no Effort fact",
	);
	// A step from a hub that knows efforts keeps it, so an edit can clear it.
	assert.equal(standaloneSettings({ ...oldStep, standaloneEffort: null }).standaloneEffort, null);
	assert.deepEqual(templateKindPatch("task", "standalone", { standaloneEffort: "high" }).standaloneEffort, null);
});

test("an older hub, at source level: every Effort is drawn only under these rules, and nothing is sent outside them", () => {
	const fact = read("components/WorkflowModelFact.tsx");
	assert.match(fact, /onSaveEffort !== undefined && \(isRecovery \? workflowHasRecoveryEffort\(workflow\) : workflowHasEffort\(workflow\)\)/);
	// The levels follow the agent the picker is for: the recovery's own agent (or the workflow's), set in listAgent.
	assert.match(fact, /effortControl\(effortLevels\(runners, listAgent\), listAgent\)/);
	assert.match(fact, /\{effort\.kind === "picker" && \(/, "the picker only for a picker");
	const create = read("views/CreateWorkflowModal.tsx");
	assert.match(create, /Object\.assign\(input, createEffortField\(effort, effortCtl\)\);/, "create: only what createEffortField gives");
	assert.match(create, /\.\.\.cloneEffortField\(effort, effortCtl, source, runner\),/, "clone: only what cloneEffortField gives");
	assert.doesNotMatch(create, /input\.effort\s*=/, "no other way to send it");
	assert.match(create, /\{effortCtl\.kind === "picker" && \(/);
	const fields = read("views/StandaloneStepFields.tsx");
	assert.match(fields, /const efforts = hubHasEfforts\(host\.runners\);/);
	assert.match(fields, /\{efforts && effort\?\.kind !== "explain" && picker\("standaloneEffort", "Effort"/);
});

// --- 3. against the real hub ----------------------------------------------------------

const cfg = loadConfig();
const server = createServer(cfg, () => {});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
test.after(() => server.close());

let seq = 0;
async function api(method: string, url: string, body?: unknown): Promise<{ status: number; payload: Json }> {
	const res = await fetch(`http://127.0.0.1:${cfg.port}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: res.status, payload: (await res.json()) as Json };
}

test("hub: the pickers offer exactly the levels the hub returns for each agent", async () => {
	for (const url of ["/api/runners", "/api/runners?models=1"]) {
		const runners = (await api("GET", url)).payload.runners as RunnerAvailability[];
		assert.equal(hubHasEfforts(runners), true, url);
		for (const [runner, levels] of Object.entries(EFFORT_LEVELS)) {
			const control = effortControl(effortLevels(runners, runner), runner);
			if (levels.length === 0) assert.equal(control.kind, "explain", `${url} ${runner}`);
			else assert.deepEqual(control, { kind: "picker", levels: [...levels] }, `${url} ${runner}`);
		}
	}
});

test("hub: what the create and clone dialogs send is stored, and what the workflow page saves is read back", async () => {
	const runners = (await api("GET", "/api/runners")).payload.runners as RunnerAvailability[];
	const claude = effortControl(effortLevels(runners, "claude"), "claude");
	const created = await api("POST", "/api/workflows", { name: `QA-ui effort ${++seq}`, workdir: tmpHome, ...createEffortField("high", claude) });
	assert.equal(created.status, 200, JSON.stringify(created.payload));
	const workflow = created.payload.workflow as Workflow;
	assert.equal(workflow.effort, "high");
	assert.equal(workflowHasEffort(workflow), true);
	assert.equal(workflowHasRecoveryEffort(workflow), true);
	assert.equal(seedEffort(workflow, "claude"), "high");

	// The clone dialog left untouched: inherited.
	const kept = await api("POST", `/api/workflows/${workflow.id}/clone`, {
		name: "QA-ui clone kept",
		...cloneEffortField(seedEffort(workflow, "claude"), claude, workflow, "claude"),
	});
	assert.equal((kept.payload.workflow as Workflow).effort, "high");
	// Cleared in the dialog: stays cleared.
	const cleared = await api("POST", `/api/workflows/${workflow.id}/clone`, { name: "QA-ui clone cleared", ...cloneEffortField("", claude, workflow, "claude") });
	assert.equal((cleared.payload.workflow as Workflow).effort, null);
	// Moved to copilot: the level is cleared by the dialog, and a copilot one can be picked.
	const copilot = effortControl(effortLevels(runners, "copilot"), "copilot");
	assert.equal(effortForAgent("high", effortLevels(runners, "copilot")), "high");
	const moved = await api("POST", `/api/workflows/${workflow.id}/clone`, {
		name: "QA-ui clone copilot",
		runner: "copilot",
		...cloneEffortField("minimal", copilot, workflow, "copilot"),
	});
	assert.equal(moved.status, 200, JSON.stringify(moved.payload));
	assert.equal((moved.payload.workflow as Workflow).effort, "minimal");

	// The workflow page: the two routes the client calls, with the client's bodies.
	const effort = await api("PATCH", `/api/workflows/${workflow.id}/effort`, { effort: "low" });
	assert.equal((effort.payload.workflow as Workflow).effort, "low");
	const recovery = await api("PATCH", `/api/workflows/${workflow.id}/recovery-effort`, { recoveryEffort: "max" });
	assert.equal((recovery.payload.workflow as Workflow).recoveryEffort, "max");
	assert.equal((recovery.payload.workflow as Workflow).effort, "low", "saving one leaves the other");
	const back = await api("PATCH", `/api/workflows/${workflow.id}/effort`, { effort: null });
	assert.equal((back.payload.workflow as Workflow).effort, null);
	assert.equal(effortValue((back.payload.workflow as Workflow).effort), "", "the picker is back on CLI default");
});

test("hub: a standalone step's Effort, sent by the form and read back into the editor and the card", async () => {
	const created = await api("POST", "/api/workflows", { name: `QA-ui effort step ${++seq}`, workdir: tmpHome, effort: "high" });
	const workflow = created.payload.workflow as Workflow;
	const own = withStandaloneSetting(set({ standaloneRunner: "copilot" }), "standaloneEffort", "minimal");
	const added = await api("POST", `/api/workflows/${workflow.id}/steps`, { description: "QA-ui on copilot", ...standaloneInput(own, workflow, false) });
	assert.equal(added.status, 200, JSON.stringify(added.payload));
	const step = added.payload.step as Step;
	assert.equal(standaloneSettings(step).standaloneEffort, "minimal");
	assert.deepEqual(standaloneFacts(step).find((f) => f.label === "Effort"), { label: "Effort", value: "minimal", own: true });
	// A step that does not set one: the editor reads null, the card what it runs with.
	const plain = await api("POST", `/api/workflows/${workflow.id}/steps`, { description: "QA-ui inherits", ...standaloneInput(INHERIT_ALL, workflow, false) });
	const inherits = plain.payload.step as Step;
	assert.equal(standaloneSettings(inherits).standaloneEffort, null);
	assert.deepEqual(standaloneFacts(inherits).find((f) => f.label === "Effort"), { label: "Effort", value: "high", own: false });
});

// --- 4. the wiring -------------------------------------------------------------------

test("the workflow page: an Effort beside the Model and a Recovery effort beside the Recovery model, each saved by its own route", () => {
	const fact = read("components/WorkflowModelFact.tsx");
	assert.match(fact, /const effortLabel = isRecovery \? "Recovery effort" : "Effort";/);
	assert.match(fact, /<label className=\{styles\.label\} htmlFor=\{effortId\}>/, "a real label for the select");
	assert.match(fact, /<option value="">\{CLI_DEFAULT_EFFORT\}<\/option>/);
	assert.match(fact, /effortOptions\(effort\.levels, effortDraft\)/);
	assert.match(fact, /useHostRunners\(\)/, "the cheap runners answer, never the model catalog");
	assert.match(fact, /disabled=\{disabled \|\| locked \|\| savingEffort\}/, "locked and saving like the model");
	assert.match(fact, /\{savingEffort \? "Saving…" : "Save"\}/);
	assert.match(fact, /aria-label=\{isRecovery \? "Save recovery effort" : "Save effort"\}/);
	// Two drafts, each following only its own saved value.
	assert.match(fact, /setDraft\(stored\);\s*\}, \[workflow\.id, stored\]\);/);
	assert.match(fact, /setEffortDraft\(effortStored\);\s*\}, \[workflow\.id, effortStored\]\);/);
	assert.match(fact, /\{effort\.kind === "explain" && \(/, "Cursor and free-code: the explanation");
	const detail = read("views/WorkflowDetail.tsx");
	// What a standalone step inherits carries the workflow's effort (QA C13 found
	// it left out, so the add and edit forms said "CLI default (inherited)" for a
	// workflow at "high"); absent on an older hub, so no key then.
	assert.match(detail, /const \{ harness, model, permissionMode, sandbox, effort \} = workflow;/);
	assert.match(
		detail,
		/\(\) => \(\{ harness, model, permissionMode, sandbox, \.\.\.\(effort !== undefined \? \{ effort \} : \{\}\) \}\),\s*\[harness, model, permissionMode, sandbox, effort\],/,
	);
	assert.match(detail, /onSave=\{onSaveModel\}\s*onSaveEffort=\{onSaveEffort\}/);
	assert.match(detail, /onSave=\{onSaveRecoveryModel\}\s*onSaveEffort=\{onSaveRecoveryEffort\}/);
	const app = read("App.tsx");
	assert.match(app, /api\.updateWorkflowEffort\(selectedWorkflow\.id, effort\)/);
	assert.match(app, /api\.updateWorkflowRecoveryEffort\(selectedWorkflow\.id, effort\)/);
	assert.match(app, /onSaveEffort=\{handleSaveWorkflowEffort\}/);
	assert.match(app, /onSaveRecoveryEffort=\{handleSaveWorkflowRecoveryEffort\}/);
	const client = read("api/client.ts");
	assert.match(client, /`\/api\/workflows\/\$\{workflowId\}\/effort`/);
	assert.match(client, /body: json\(\{ effort: effort === "" \? null : effort \}\)/);
	assert.match(client, /`\/api\/workflows\/\$\{workflowId\}\/recovery-effort`/);
	assert.match(client, /body: json\(\{ recoveryEffort: recoveryEffort === "" \? null : recoveryEffort \}\)/);
});

test("the create and clone dialog: a labelled Effort right after the Model, cleared when the agent changes", () => {
	const create = read("views/CreateWorkflowModal.tsx");
	const model = create.indexOf('label="Model"');
	const effort = create.indexOf('label="Effort"');
	assert.ok(model > 0 && effort > model, "the Effort field follows the Model field");
	assert.ok(effort - model < 2500, "…right after it");
	assert.match(create, /const effortCtl = effortControl\(effortLevels\(runners, runner\), runner\);/);
	assert.match(create, /<option value="">\{CLI_DEFAULT_EFFORT\}<\/option>/);
	assert.match(create, /setEffort\(\(current\) => effortForAgent\(current, effortLevels\(runners, next\)\)\);/);
	assert.match(create, /setEffort\(effortForAgent\(seedEffort\(source, chosen\), effortLevels\(avail, chosen\)\)\);/, "a clone opens on the source's level");
	assert.match(create, /data-create-effort-explain/);
	assert.match(create, /disabled=\{runnerDisabled\}\s*onChange=\{\(ev\) => setEffort\(ev\.target\.value\)\}/, "locked like the agent and model");
});

test("the standalone step fields and the template editor: an Effort picker beside the Model, inherited first", () => {
	const fields = read("views/StandaloneStepFields.tsx");
	const model = fields.indexOf('picker("standaloneModel", "Model"');
	const effort = fields.indexOf('picker("standaloneEffort", "Effort"');
	assert.ok(model > 0 && effort > model && effort - model < 200, "right after the Model picker");
	assert.match(fields, /<option value="">\{inherited\[field\]\}<\/option>/, "its first option is what it inherits");
	assert.match(fields, /keepStandaloneEffort\(changed, effortLevels\(host\.runners, effectiveRunner\(changed, workflow\)\)\)/);
	assert.match(fields, /data-standalone-effort-explain/);
	// The forms that use it: add, edit and the template editor.
	assert.match(read("views/AddStepModal.tsx"), /<StandaloneStepFields/);
	assert.match(read("views/StepItem.tsx"), /<StandaloneStepFields/);
	const templates = read("views/TemplatesView.tsx");
	assert.match(templates, /<StandaloneStepFields value=\{value\} onChange=\{onChange\} workflow=\{null\}/);
	assert.match(templates, /\.\.\.\(standaloneEffort !== undefined \? \{ standaloneEffort \} : \{\}\)/, "the template editor passes the effort on");
	assert.match(templates, /templateKindPatch\(ev\.target\.value as "task" \| "command" \| "standalone", step\.kind, step\)/);
	// The grid keeps a narrow form usable: one column at phone width.
	const css = fs.readFileSync(path.join(uiDir, "views/StandaloneStepFields.module.css"), "utf8");
	assert.match(css, /@media \(max-width: 560px\) \{\s*\.grid \{\s*grid-template-columns: minmax\(0, 1fr\);/);
});

test("the Target page shows the planner's effort", () => {
	const view = read("views/TargetsView.tsx");
	assert.match(view, /const agent = plannerAgentLine\(plannerWorkflow\);/);
	assert.match(view, /<dt>Agent<\/dt>\s*<dd>\{agent\}<\/dd>/);
});

/**
 * Standalone steps in the hub UI (hub/ui): a step that runs outside its
 * workflow's conversation, with its own agent, model, permissions and sandbox.
 *
 * The same three layers as the other ui-*.test.ts files, and no DOM:
 *
 *  1. **The rules** (lib/standalone.ts, lib/canvasLayout.ts), called directly:
 *     what the pickers say and offer, when a choice asks for more than the
 *     workflow has, what the card says, how the canvas draws one.
 *  2. **Against the real hub**, because most of those rules are the hub's own
 *     seen from the other side: what the forms send has to be what the API
 *     takes, and the refusal the dialogs look for has to be the one it answers.
 *  3. **The wiring**, at source level: that every form, the card, the canvas and
 *     the dialogs really use them.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { StandaloneSettings, Step, TemplateStep, Workflow } from "./ui/src/api/types.ts";

// A throwaway home, set before anything opens the database: creating a workflow
// writes an awb hook, which must never land in the operator's real broker.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-ui-standalone-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
test.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

const {
	asPrivilegeRefusal,
	effectiveRunner,
	escalationWarnings,
	inheritedLabels,
	INHERIT_ALL,
	modelChoices,
	modelLabel,
	notInheritedModelNote,
	outputDelivery,
	permissionDescription,
	permissionLabel,
	runnerLabel,
	sandboxLabel,
	STANDALONE_HELP,
	standaloneConfirmed,
	standaloneFacts,
	standaloneInput,
	standaloneSettings,
	templateKindPatch,
	withStandaloneSetting,
} = await import("./ui/src/lib/standalone.ts");
const { layoutWorkflow } = await import("./ui/src/lib/canvasLayout.ts");
const { manualReviewWarning } = await import("./ui/src/lib/scheduleForm.ts");
const uiTypes = await import("./ui/src/api/types.ts");

const { standaloneEscalation, STANDALONE_PERMISSION_MODES } = await import("./standalone.ts");
const { completeStep, getStep } = await import("./db.ts");
const { storeStandaloneReport } = await import("./standalone-report.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");

type StandaloneWorkflow = NonNullable<Parameters<typeof escalationWarnings>[1]>;
type CanvasStep = Parameters<typeof layoutWorkflow>[0][number];
type Json = Record<string, unknown>;

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui/src");
const read = (rel: string): string => fs.readFileSync(path.join(uiDir, rel), "utf8");

const set = (fields: Partial<StandaloneSettings>): StandaloneSettings => ({ ...INHERIT_ALL, ...fields });
/** The same settings as a hub that knows efforts returns them: with the step's effort, null when inherited. */
const fromHub = (settings: StandaloneSettings): StandaloneSettings => ({ ...settings, standaloneEffort: settings.standaloneEffort ?? null });
const workflowOn = (fields: Partial<StandaloneWorkflow> = {}): StandaloneWorkflow => ({
	harness: "claude",
	model: null,
	permissionMode: null,
	sandbox: "host",
	...fields,
});

// --- 1. the rules -------------------------------------------------------------

test("the help says what a standalone step does: own conversation and agent, no history, output to the next agent step", () => {
	assert.match(STANDALONE_HELP, /outside the main conversation/);
	assert.match(STANDALONE_HELP, /with the agent you choose/);
	assert.match(STANDALONE_HELP, /doesn't see the chat history/);
	assert.match(STANDALONE_HELP, /output is handed to the next agent step/);
});

test("the pickers know every value the hub takes, and have words for it", () => {
	assert.deepEqual([...uiTypes.STANDALONE_PERMISSION_MODES], [...STANDALONE_PERMISSION_MODES]);
	for (const mode of STANDALONE_PERMISSION_MODES) assert.ok(permissionDescription(mode), mode);
	assert.deepEqual(uiTypes.RUNNERS.map(runnerLabel), ["Claude Code", "free-code", "Cursor Agent", "GitHub Copilot", "OpenAI Codex"]);
	assert.deepEqual(uiTypes.SANDBOXES.map(sandboxLabel), ["This machine", "Docker container"]);
	// Read-only is `null` on a workflow and `readOnly` on a step: the same words for both.
	assert.equal(permissionLabel(null), "Read-only");
	assert.equal(permissionLabel("readOnly"), "Read-only");
	assert.equal(permissionDescription(null), permissionDescription("readOnly"));
	assert.equal(permissionLabel("bypassPermissions"), "bypassPermissions");
	assert.equal(modelLabel(null), "CLI default");
});

test("every picker starts inherited, and says what the workflow has right now", () => {
	assert.deepEqual(inheritedLabels(INHERIT_ALL, workflowOn()), {
		standaloneRunner: "Claude Code (inherited)",
		standaloneModel: "CLI default (inherited)",
		standalonePermissionMode: "Read-only (inherited)",
		standaloneSandbox: "This machine (inherited)",
		standaloneEffort: "CLI default (inherited)",
	});
	assert.deepEqual(
		inheritedLabels(
			INHERIT_ALL,
			workflowOn({ harness: "cursor", model: "sonnet-4", permissionMode: "acceptEdits", sandbox: "docker" }),
		),
		{
			standaloneRunner: "Cursor Agent (inherited)",
			standaloneModel: "sonnet-4 (inherited)",
			standalonePermissionMode: "acceptEdits (inherited)",
			standaloneSandbox: "Docker container (inherited)",
			standaloneEffort: "CLI default (inherited)",
		},
	);
	// The value first: a picker in a narrow form cuts the end of its text, and the value is what it has to show.
	assert.match(inheritedLabels(INHERIT_ALL, workflowOn({ model: "opus" })).standaloneModel, /^opus\b/);
});

test("a step on another agent inherits no model, and the picker says so instead of naming the workflow's", () => {
	const workflow = workflowOn({ model: "opus" });
	assert.equal(
		inheritedLabels(set({ standaloneRunner: "cursor" }), workflow).standaloneModel,
		"CLI default (not inherited)",
	);
	assert.equal(notInheritedModelNote(set({ standaloneRunner: "cursor" }), workflow), "The workflow's own model is for Claude Code.");
	// The workflow's own agent, named: the same CLI, so the model still applies.
	assert.equal(
		inheritedLabels(set({ standaloneRunner: "claude" }), workflow).standaloneModel,
		"opus (inherited)",
	);
	for (const settings of [INHERIT_ALL, set({ standaloneRunner: "claude" })]) {
		assert.equal(notInheritedModelNote(settings, workflow), null);
	}
	// With no workflow nobody knows whether it is another agent's.
	assert.equal(notInheritedModelNote(set({ standaloneRunner: "cursor" }), null), null);
});

test("the template editor, with no workflow to look at, names no value it can't know", () => {
	assert.deepEqual(new Set(Object.values(inheritedLabels(INHERIT_ALL, null))), new Set(["Inherited from the workflow"]));
	assert.equal(
		inheritedLabels(set({ standaloneRunner: "cursor" }), null).standaloneModel,
		"Inherited if the agent matches",
	);
	// Nor, with a workflow whose hook is gone, the agent nobody knows.
	assert.equal(
		inheritedLabels(INHERIT_ALL, workflowOn({ harness: null })).standaloneRunner,
		"Inherited from the workflow",
	);
});

test("the model list follows the agent, and changing the agent drops the model of the one before", () => {
	const models = {
		claude: [{ id: "opus", label: "Opus", source: "seed" as const }],
		cursor: [{ id: "auto", label: "auto", source: "seed" as const }],
	};
	const ids = (settings: StandaloneSettings, workflow: StandaloneWorkflow | null): string[] =>
		modelChoices(settings, workflow, models).map((m) => m.id);
	assert.deepEqual(ids(INHERIT_ALL, workflowOn()), ["opus"], "inherited: the workflow's agent");
	assert.deepEqual(ids(set({ standaloneRunner: "cursor" }), workflowOn()), ["auto"]);
	assert.deepEqual(ids(set({ standaloneRunner: "copilot" }), workflowOn()), [], "an agent with no models enabled");
	assert.deepEqual(ids(INHERIT_ALL, null), [], "a template that inherits its agent: unknown");
	assert.deepEqual(modelChoices(INHERIT_ALL, workflowOn(), null), [], "not loaded yet");
	assert.equal(effectiveRunner(INHERIT_ALL, null), null);

	const before = set({ standaloneModel: "opus", standalonePermissionMode: "plan" });
	const after = withStandaloneSetting(before, "standaloneRunner", "cursor");
	assert.deepEqual(after, set({ standaloneRunner: "cursor", standalonePermissionMode: "plan" }));
	assert.equal(before.standaloneModel, "opus", "the settings before are left alone");
	// Back to the first option of a picker = inherited.
	assert.equal(withStandaloneSetting(after, "standaloneRunner", "").standaloneRunner, null);
	assert.equal(withStandaloneSetting(before, "standaloneModel", "").standaloneModel, null);
	assert.equal(withStandaloneSetting(before, "standaloneSandbox", "docker").standaloneModel, "opus");
});

test("a choice asks for confirmation exactly when the hub would refuse it", () => {
	let refused = 0;
	const modes = [null, ...STANDALONE_PERMISSION_MODES];
	for (const permissionMode of [null, ...STANDALONE_PERMISSION_MODES.filter((m) => m !== "readOnly")]) {
		for (const sandbox of ["host", "docker"] as const) {
			for (const standalonePermissionMode of modes) {
				for (const standaloneSandbox of [null, "host", "docker"]) {
					for (const standaloneRunner of [null, "cursor"]) {
						const fields = set({ standaloneRunner, standalonePermissionMode, standaloneSandbox });
						const hub = standaloneEscalation(fields, { runner: "claude", permissionMode, sandbox });
						const ui = escalationWarnings(fields, workflowOn({ permissionMode, sandbox }));
						assert.equal(ui.length > 0, hub !== null, JSON.stringify({ fields, permissionMode, sandbox, hub, ui }));
						if (hub) refused++;
					}
				}
			}
		}
	}
	assert.ok(refused > 50, "the grid really contains choices the hub refuses");
});

test("the warning says in plain words what the step would be allowed", () => {
	const inDocker = workflowOn({ sandbox: "docker" });
	assert.deepEqual(escalationWarnings(set({ standaloneSandbox: "host" }), inDocker), [
		"It runs directly on this machine, outside the Docker container the workflow runs in.",
	]);
	const [bypass] = escalationWarnings(set({ standalonePermissionMode: "bypassPermissions" }), workflowOn());
	assert.match(String(bypass), /any command with no permission checks.*The workflow runs with Read-only/);
	const [edits] = escalationWarnings(set({ standalonePermissionMode: "acceptEdits" }), workflowOn());
	assert.match(String(edits), /acceptEdits permissions.*more than the workflow, which runs with Read-only/);
	assert.equal(
		escalationWarnings(set({ standaloneSandbox: "host", standalonePermissionMode: "auto" }), inDocker).length,
		2,
		"both reasons, when there are two",
	);
	assert.deepEqual(escalationWarnings(set({ standalonePermissionMode: "bypassPermissions" }), null), [], "a template has no workflow yet");
});

test("what the forms send: the four settings, no subagent, and the confirmation only when there is something to confirm", () => {
	const safe = set({ standaloneRunner: "cursor" });
	assert.deepEqual(standaloneInput(safe, workflowOn(), false), { kind: "standalone", ...safe, useSubagent: false });
	assert.deepEqual(standaloneInput(safe, workflowOn(), true), { kind: "standalone", ...safe, useSubagent: false });
	assert.equal(standaloneConfirmed(safe, workflowOn(), false), true);

	const more = set({ standalonePermissionMode: "bypassPermissions" });
	assert.equal(standaloneConfirmed(more, workflowOn(), false), false, "the form can't be sent yet");
	assert.equal(standaloneConfirmed(more, workflowOn(), true), true);
	assert.equal(standaloneInput(more, workflowOn(), true).acceptBypassRisk, true);
	assert.ok(!("acceptBypassRisk" in standaloneInput(more, workflowOn(), false)));
});

test("standaloneSettings reads any step, one from an older hub included", () => {
	assert.deepEqual(standaloneSettings({}), INHERIT_ALL);
	assert.deepEqual(standaloneSettings({ standaloneRunner: "cursor", standaloneModel: null }), set({ standaloneRunner: "cursor" }));
});

test("the card says what a standalone step runs with, and which of it is inherited", () => {
	const step = {
		kind: "standalone" as const,
		standaloneRunner: "cursor",
		standaloneEffective: { runner: "cursor", model: null, permissionMode: "readOnly", sandbox: "docker" },
	};
	assert.deepEqual(standaloneFacts(step), [
		{ label: "Agent", value: "Cursor Agent", own: true },
		{ label: "Model", value: "CLI default", own: false },
		{ label: "Permissions", value: "Read-only", own: false },
		{ label: "Sandbox", value: "Docker container", own: false },
	]);
	// The workflow's hook is not on this machine: what is inherited isn't known.
	assert.deepEqual(
		standaloneFacts({ ...step, standaloneEffective: null }).map((f) => f.value),
		["Cursor Agent", "inherited", "inherited", "inherited"],
	);
	assert.deepEqual(standaloneFacts({ kind: "task" }), []);
});

test("the card says whether the output was delivered, only once there is one", () => {
	const of = (outputDelivered: boolean | null | undefined) =>
		outputDelivery({ kind: "standalone", ...(outputDelivered === undefined ? {} : { outputDelivered }) });
	assert.equal(of(null), null);
	assert.equal(of(undefined), null);
	assert.deepEqual(of(true), { delivered: true, text: "Output delivered to the main conversation" });
	assert.equal(of(false)?.delivered, false);
	assert.match(String(of(false)?.text), /not delivered yet.*next agent step/);
	assert.equal(outputDelivery({ kind: "command", outputDelivered: true }), null);
});

test("a template step changes kind without taking along what only the old kind has", () => {
	const base: TemplateStep = {
		description: "x",
		acceptanceCriteria: "c",
		manualReview: false,
		useSubagent: true,
		maxRetries: 0,
		retryIntervalSeconds: 0,
	};
	const own = set({ standaloneRunner: "cursor", standaloneModel: "auto" });
	const standalone: TemplateStep = { ...base, ...templateKindPatch("standalone"), ...own };
	assert.equal(standalone.kind, "standalone");
	assert.equal(standalone.useSubagent, false);
	assert.equal(standalone.acceptanceCriteria, "c", "a standalone step is judged like any other");
	const agent: TemplateStep = { ...standalone, ...templateKindPatch("task", standalone.kind) };
	assert.deepEqual(standaloneSettings(agent), INHERIT_ALL);
	assert.equal(agent.useSubagent, true);
	const command: TemplateStep = { ...standalone, ...templateKindPatch("command", standalone.kind) };
	assert.deepEqual(standaloneSettings(command), INHERIT_ALL);
	assert.equal(command.acceptanceCriteria, null);
	assert.deepEqual(
		[templateKindPatch("standalone").pipelineId, templateKindPatch("standalone").onSuccessTask],
		[null, null],
		"nor does a command step leave its pipeline behind",
	);
});

test("a gated standalone step stops a scheduled run, and the schedule dialog warns about it", () => {
	const step = (kind: Step["kind"]) => ({ kind, manualReview: true, description: "x" });
	assert.match(String(manualReviewWarning([step("standalone")])), /1 step has manual review/);
	assert.match(String(manualReviewWarning([step("standalone"), step("task")])), /2 steps have manual review/);
});

// --- the canvas ---

let seq = 0;
function canvasStep(over: Partial<CanvasStep> = {}): CanvasStep {
	const orderIndex = over.orderIndex ?? seq;
	return {
		id: `c${++seq}`,
		kind: "task",
		orderIndex,
		description: `step ${orderIndex + 1}`,
		status: "pending",
		acceptanceCriteria: null,
		manualReview: false,
		useSubagent: true,
		maxRetries: 0,
		retryCount: 0,
		selected: true,
		...over,
	};
}

test("canvas: a standalone step is marked, has no subagent node and isn't called inline", () => {
	// Whatever the row says about a subagent: the hub always says false, an odd
	// payload must not invent one.
	for (const useSubagent of [false, true, undefined]) {
		const step = canvasStep({ kind: "standalone", ...(useSubagent === undefined ? {} : { useSubagent }) });
		if (useSubagent === undefined) delete step.useSubagent;
		const graph = layoutWorkflow([step]);
		const card = graph.nodes.find((n) => n.kind === "step")!;
		assert.equal(card.standalone, true);
		assert.equal(card.subagent, false);
		assert.equal(card.inline, false);
		assert.equal(card.command, false);
		assert.equal(graph.nodes.filter((n) => n.kind === "subagent").length, 0);
		assert.equal(graph.edges.filter((e) => e.kind === "subagent").length, 0);
	}
});

test("canvas: agent and command steps are drawn as before, and not as standalone", () => {
	const graph = layoutWorkflow([
		canvasStep({ orderIndex: 0 }),
		canvasStep({ orderIndex: 1, useSubagent: false }),
		canvasStep({ orderIndex: 2, kind: "command", useSubagent: false }),
		canvasStep({ orderIndex: 3, kind: "standalone", useSubagent: false }),
	]);
	const cards = graph.nodes.filter((n) => n.kind === "step");
	assert.deepEqual(cards.map((n) => n.standalone === true), [false, false, false, true]);
	assert.deepEqual(cards.map((n) => n.inline), [false, true, false, false]);
	assert.deepEqual(cards.map((n) => n.subagent), [true, false, false, false]);
	assert.deepEqual(
		graph.edges.filter((e) => e.kind === "flow").map((e) => [e.from, e.to]),
		cards.slice(1).map((card, i) => [cards[i]!.id, card.id]),
		"a standalone step is still a stop on the run, in its place",
	);
});

test("canvas: a judged standalone step keeps its judge, and nothing overlaps, its frame included", () => {
	const graph = layoutWorkflow([
		canvasStep({ orderIndex: 0, acceptanceCriteria: "a", maxRetries: 2 }),
		canvasStep({ orderIndex: 1, kind: "standalone", useSubagent: false, acceptanceCriteria: "b", maxRetries: 2 }),
		canvasStep({ orderIndex: 2, kind: "command", useSubagent: false, onSuccessTask: "s", onFailureTask: "f", maxRetries: 1 }),
		canvasStep({ orderIndex: 3, kind: "standalone", useSubagent: false }),
		canvasStep({ orderIndex: 4 }),
	]);
	const own = graph.nodes.filter((n) => n.standalone);
	assert.equal(own.length, 2);
	assert.ok(graph.nodes.some((n) => n.kind === "judge" && n.stepId === own[0]!.id));
	// 2px of outline, 4px off the card (WorkflowCanvas.module.css).
	const css = read("views/WorkflowCanvas.module.css");
	assert.match(css, /\.cardStandalone,[\s\S]{0,60}outline: 2px dashed var\(--standalone-500\);\s*outline-offset: 4px;/);
	const box = (n: (typeof graph.nodes)[number]) => {
		const frame = n.standalone ? 6 : 0;
		return { left: n.x - frame, top: n.y - frame, right: n.x + n.width + frame, bottom: n.y + n.height + frame };
	};
	for (const [i, a] of graph.nodes.entries()) {
		const A = box(a);
		assert.ok(A.left >= 0 && A.top >= 0 && A.right <= graph.width && A.bottom <= graph.height, `${a.id} is inside the drawing`);
		for (const b of graph.nodes.slice(i + 1)) {
			const B = box(b);
			const apart = A.right <= B.left || B.right <= A.left || A.bottom <= B.top || B.bottom <= A.top;
			assert.ok(apart, `${a.kind} ${a.id} and ${b.kind} ${b.id} overlap`);
		}
	}
});

// --- 2. against the real hub ----------------------------------------------------

const cfg = loadConfig();
const server = createServer(cfg, () => {});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
test.after(() => server.close());
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind a port");
const base = `http://127.0.0.1:${address.port}`;

/** One API call as the UI makes it. A failure carries what `ApiError` keeps: the parsed body. */
async function api(method: string, url: string, body?: unknown): Promise<{ status: number; payload: Json }> {
	const res = await fetch(`${base}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: res.status, payload: (await res.json()) as Json };
}

async function newWorkflow(body: Json = {}): Promise<Workflow> {
	const created = await api("POST", "/api/workflows", { name: `QA-ui ${++seq}`, workdir: tmpHome, ...body });
	assert.equal(created.status, 200, JSON.stringify(created.payload));
	return created.payload.workflow as Workflow;
}

const MORE = set({ standalonePermissionMode: "bypassPermissions" });

test("hub: the step the form sends is created, and its payload is what the card reads", async () => {
	const workflow = await newWorkflow();
	const own = set({ standaloneModel: "opus", standalonePermissionMode: "plan" });
	assert.deepEqual(escalationWarnings(own, workflow), []);
	const added = await api("POST", `/api/workflows/${workflow.id}/steps`, {
		description: "on its own",
		...standaloneInput(own, workflow, false),
	});
	assert.equal(added.status, 200, JSON.stringify(added.payload));
	const step = added.payload.step as Step;
	assert.equal(step.kind, "standalone");
	assert.equal(step.useSubagent, false);
	assert.deepEqual(standaloneSettings(step), fromHub(own), "read back into the editor as it was chosen");
	assert.deepEqual(standaloneFacts(step), [
		{ label: "Agent", value: "Claude Code", own: false },
		{ label: "Model", value: "opus", own: true },
		{ label: "Effort", value: "CLI default", own: false },
		{ label: "Permissions", value: "plan", own: true },
		{ label: "Sandbox", value: "This machine", own: false },
	]);
	assert.equal(outputDelivery(step), null);

	// Done, with an output nobody has carried yet: what the end of a run leaves
	// behind (standalone-delivery.test.ts covers the run itself).
	completeStep(step.id, { ok: true, result: "the output", sessionId: "own-session" });
	storeStandaloneReport(step.id);
	assert.equal(getStep(step.id)?.status, "done");
	const detail = await api("GET", `/api/workflows/${workflow.id}`);
	const done = (detail.payload.steps as Step[]).find((s) => s.id === step.id)!;
	assert.equal(outputDelivery(done)?.delivered, false);
	assert.equal(done.sessionId, "own-session");
	// The conversation the card reads, and nothing about the main one.
	const conversation = await api("GET", `/api/workflows/${workflow.id}/steps/${step.id}/conversation`);
	assert.equal(conversation.status, 200);
	assert.deepEqual(Object.keys(conversation.payload).sort(), [
		"harness", "image", "model", "preview", "resumeCommand", "sandbox", "sessionId", "usage", "workdir",
	]);
	assert.equal(conversation.payload.sessionId, "own-session");
	const main = await api("GET", `/api/workflows/${workflow.id}/session-info`);
	assert.equal(main.payload.sessionId, null, "the Conversation panel still says the main one has not started");
});

test("hub: a choice that asks for more is refused, recognised by the UI, and taken once confirmed", async () => {
	const workflow = await newWorkflow();
	const url = `/api/workflows/${workflow.id}/steps`;
	const refused = await api("POST", url, { description: "more", ...standaloneInput(MORE, workflow, false) });
	assert.equal(refused.status, 400);
	assert.ok(asPrivilegeRefusal(refused));
	const added = await api("POST", url, { description: "more", ...standaloneInput(MORE, workflow, true) });
	assert.equal(added.status, 200, JSON.stringify(added.payload));

	// Editing only its text asks again, which is why the editor starts unconfirmed.
	const stepUrl = `${url}/${(added.payload.step as Step).id}`;
	const text = { description: "more, reworded", ...standaloneInput(MORE, workflow, false) };
	assert.ok(asPrivilegeRefusal(await api("PATCH", stepUrl, text)));
	assert.equal((await api("PATCH", stepUrl, { ...text, ...standaloneInput(MORE, workflow, true) })).status, 200);
	// And giving up what it asked for needs no yes at all.
	const inherited = await api("PATCH", stepUrl, { description: "x", ...standaloneInput(INHERIT_ALL, workflow, false) });
	assert.equal(inherited.status, 200);
});

test("hub: the editor's kind toggle: agent to standalone and back", async () => {
	const workflow = await newWorkflow();
	const added = await api("POST", `/api/workflows/${workflow.id}/steps`, { description: "a step", useSubagent: true });
	const stepUrl = `/api/workflows/${workflow.id}/steps/${(added.payload.step as Step).id}`;
	const own = set({ standaloneModel: "opus" });
	const standalone = await api("PATCH", stepUrl, { description: "a step", useSubagent: true, ...standaloneInput(own, workflow, false) });
	assert.equal(standalone.status, 200, JSON.stringify(standalone.payload));
	assert.deepEqual(standaloneSettings(standalone.payload.step as Step), fromHub(own));
	const agent = await api("PATCH", stepUrl, { kind: "task", description: "a step", useSubagent: true });
	assert.equal(agent.status, 200, JSON.stringify(agent.payload));
	const step = agent.payload.step as Step;
	assert.deepEqual([step.kind, step.useSubagent], ["task", true]);
	assert.deepEqual(standaloneSettings(step), fromHub(INHERIT_ALL));
});

/** A saved template with one standalone step, as the template editor sends it. */
async function newTemplate(own: StandaloneSettings): Promise<{ id: string; steps: TemplateStep[] }> {
	const blank = {
		description: "from a template",
		acceptanceCriteria: null,
		manualReview: false,
		useSubagent: true,
		maxRetries: 0,
		retryIntervalSeconds: 0,
		recoverOnFailure: false,
		maxRecoveries: 1,
	};
	const saved = await api("POST", "/api/templates", {
		name: `QA-ui template ${++seq}`,
		tags: [],
		steps: [{ ...blank, ...templateKindPatch("standalone"), ...own }, { ...blank, description: "an agent step" }],
	});
	assert.equal(saved.status, 200, JSON.stringify(saved.payload));
	return saved.payload.template as { id: string; steps: TemplateStep[] };
}

test("hub: a template keeps the standalone step its editor sends, in every kind it is switched to", async () => {
	const own = set({ standaloneRunner: "claude", standaloneModel: "opus", standalonePermissionMode: "plan", standaloneSandbox: "host" });
	const template = await newTemplate(own);
	const [first, second] = template.steps;
	assert.equal(first!.kind, "standalone");
	assert.deepEqual(standaloneSettings(first!), fromHub(own));
	assert.deepEqual(standaloneSettings(second!), INHERIT_ALL, "an agent step of a template carries no standalone settings");
	// Read back, changed and saved again, as the editor does it.
	const patched = [
		{ ...first!, ...templateKindPatch("task", first!.kind, first!) },
		{ ...second!, ...templateKindPatch("standalone", second!.kind), ...set({ standaloneModel: "opus" }) },
	];
	const saved = await api("PATCH", `/api/templates/${template.id}`, { name: "QA-ui again", tags: [], steps: patched });
	assert.equal(saved.status, 200, JSON.stringify(saved.payload));
	const steps = (saved.payload.template as { steps: TemplateStep[] }).steps;
	assert.deepEqual(steps.map((s) => s.kind ?? "task"), ["task", "standalone"]);
	assert.deepEqual(standaloneSettings(steps[0]!), INHERIT_ALL);
	assert.deepEqual(standaloneSettings(steps[1]!), fromHub(set({ standaloneModel: "opus" })));
});

test("hub: appending a template, creating from one and cloning are refused in the form the dialogs recognise, and go through once agreed", async () => {
	const template = await newTemplate(MORE);
	const workflow = await newWorkflow();
	const bypassing = await newWorkflow({ permissionMode: "bypassPermissions", acceptBypassRisk: true });
	const append = `/api/workflows/${bypassing.id}/steps/from-template`;
	assert.equal((await api("POST", append, { templateId: template.id })).status, 200, "a workflow with as much");

	const requests: [string, Json][] = [
		[`/api/workflows/${workflow.id}/steps/from-template`, { templateId: template.id }],
		["/api/workflows", { name: `QA-ui ${++seq}`, workdir: tmpHome, templateId: template.id }],
		// The clone dialog sends every field; an empty permission mode is Read-only.
		[
			`/api/workflows/${bypassing.id}/clone`,
			{ name: `QA-ui ${++seq}`, workdir: tmpHome, runner: "claude", sandbox: "host", image: "", permissionMode: "" },
		],
	];
	for (const [url, body] of requests) {
		const answer = await api("POST", url, body);
		const refusal = asPrivilegeRefusal(answer);
		assert.ok(refusal, `${url}: ${JSON.stringify(answer)}`);
		assert.equal(refusal.error, "accept_bypass_risk_required");
		assert.match(refusal.message, /standalonePermissionMode "bypassPermissions" may let this step do more than its workflow/);
		assert.doesNotMatch(refusal.message, /acceptBypassRisk/, "the operator ticks a box; which field that sends is not theirs to know");
		const confirmed = await api("POST", url, { ...body, acceptBypassRisk: true });
		assert.equal(confirmed.status, 200, `${url}: ${JSON.stringify(confirmed.payload)}`);
	}
});

test("asPrivilegeRefusal takes that refusal and nothing else", async () => {
	const workflow = await newWorkflow();
	const invalid = await api("POST", `/api/workflows/${workflow.id}/steps`, {
		...standaloneInput(set({ standaloneRunner: "nope" }), workflow, false),
		description: "x",
	});
	assert.equal(invalid.status, 400);
	for (const other of [invalid, null, undefined, "text", new Error("x"), { payload: null }, { payload: { code: "accept_bypass_risk_required" } }]) {
		assert.equal(asPrivilegeRefusal(other), null);
	}
});

// --- 3. the wiring --------------------------------------------------------------

test("api: the types have the kind and the fields, the client has the calls", () => {
	const types = read("api/types.ts");
	assert.match(types, /export type StepKind = [^;]*"standalone"/);
	const settings = types.slice(types.indexOf("export interface StandaloneSettings"));
	for (const field of ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox"]) {
		assert.match(settings.slice(0, settings.indexOf("\n}")), new RegExp(`${field}: string \\| null;`));
	}
	for (const name of ["Step", "TemplateStep", "StepConfigInput"]) {
		assert.match(types, new RegExp(`export interface ${name} extends Partial<StandaloneSettings>`));
	}
	const step = types.slice(types.indexOf("export interface Step extends"));
	assert.match(step.slice(0, step.indexOf("\n}")), /standaloneEffective\?: StandaloneEffective \| null;/);
	assert.match(step.slice(0, step.indexOf("\n}")), /outputDelivered\?: boolean \| null;/);
	const input = types.slice(types.indexOf("export interface StepConfigInput"));
	assert.match(input.slice(0, input.indexOf("\n}")), /kind\?: "task" \| "command" \| "standalone";[\s\S]*acceptBypassRisk\?: boolean;/);

	const client = read("api/client.ts");
	assert.match(client, /`\/api\/workflows\/\$\{workflowId\}\/steps\/\$\{stepId\}\/conversation`, \{ admin: true \}/);
	assert.match(client, /body: json\(\{ templateId, \.\.\.\(options\?\.acceptBypassRisk \? \{ acceptBypassRisk: true \} : \{\}\) \}\)/);
});

test("the pickers: the four of them, inherited first, only what can run here, the help, and the warning", () => {
	const fields = read("views/StandaloneStepFields.tsx");
	assert.match(fields, /\{STANDALONE_HELP\}/);
	for (const [field, label] of [
		["standaloneRunner", "Agent"],
		["standaloneModel", "Model"],
		["standalonePermissionMode", "Permissions"],
		["standaloneSandbox", "Sandbox"],
	]) {
		assert.match(fields, new RegExp(`picker\\(\\s*"${field}",\\s*"${label}"`));
	}
	assert.match(fields, /<option value="">\{inherited\[field\]\}<\/option>/, "the first option is the inherited one");
	assert.match(fields, /\.filter\(\(r\) => r\.installed\)/, "only installed agents");
	assert.match(fields, /\.filter\(\(s\) => s\.available\)/, "only sandboxes that work");
	assert.match(fields, /modelChoices\(value, workflow, host\.models\)/, "the models of the agent the step runs on");
	assert.match(fields, /\{warnings\.length > 0 && onAccepted && \(\s*<PrivilegeConfirm/);
	assert.match(fields, /onAccepted\?\.\(false\);\s*onChange\(/, "changing a choice drops the yes to the one before");
	assert.match(fields, /export const StandaloneStepFields = memo\(/, "or the poll closes an open dropdown");

	const confirm = read("components/PrivilegeConfirm.tsx");
	assert.match(confirm, /type="checkbox"\s+checked=\{accepted\}/);
	assert.match(confirm, /data-accept-bypass-risk/);
	// Two columns, one on a phone.
	const css = read("views/StandaloneStepFields.module.css");
	assert.match(css, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
	assert.match(css, /@media \(max-width: 560px\) \{\s*\.grid \{\s*grid-template-columns: minmax\(0, 1fr\);/);
});

test("every step form offers Standalone, shows the pickers, hides the subagent switch and sends the settings", () => {
	assert.match(read("components/StepKindToggle.tsx"), /standalone: "Standalone"/);
	for (const [file, label] of [
		["views/WorkflowDetail.tsx", "add-step form"],
		["views/AddStepModal.tsx", "add-step dialog"],
		["views/StepItem.tsx", "step editor"],
	] as const) {
		const src = read(file);
		assert.match(src, /<StepKindToggle/, `${label}: the kind toggle`);
		assert.match(src, /\{isStandalone && \(\s*<StandaloneStepFields\s+value=\{standalone\}\s+onChange=\{setStandalone\}\s+workflow=\{workflow\}\s+accepted=\{acceptRisk\}\s+onAccepted=\{setAcceptRisk\}/, `${label}: the pickers`);
		assert.match(src, /\.\.\.\(isStandalone \? standaloneInput\(standalone, workflow, acceptRisk\) : \{\}\)/, `${label}: sends them`);
		assert.match(src, /const confirmed = !isStandalone \|\| standaloneConfirmed\(standalone, workflow, acceptRisk\);/, `${label}: waits for the yes`);
		// The switch is inside a block a standalone step doesn't render.
		const before = src.slice(0, src.indexOf('<span className="label">Use subagent</span>'));
		assert.match(before.slice(-400), /\{(kind === "agent"|!isStandalone) && \(/, `${label}: hidden for a standalone step`);
	}
	const item = read("views/StepItem.tsx");
	assert.match(item, /\{step\.status === "pending" && \(\s*<StepKindToggle/, "only a pending step changes kind");
	assert.match(item, /useState<StandaloneSettings>\(\(\) => standaloneSettings\(step\)\)/, "the editor loads what is stored");
	assert.match(item, /if \(await onSave\(step\.id, input\)\) setEditing\(false\);/, "a refused edit is not thrown away");
	assert.match(read("views/WorkflowDetail.tsx"), /if \(added\) reset\(\);/, "nor a refused new step");
});

test("the step card: the mark, its settings, the delivery and its own conversation", () => {
	const item = read("views/StepItem.tsx");
	assert.match(item, /\{isStandalone && \(\s*<span className=\{styles\.standaloneBadge\}[\s\S]{0,160}Standalone\s*<\/span>/);
	assert.match(item, /\{isStandalone && <StandalonePanel step=\{step\} onOpenTerminal=\{onOpenConversation\} busy=\{busy\} \/>\}/);
	assert.match(item, /!isStandalone && \(\s*<span[\s\S]{0,120}runs inline in the conversation/, "a standalone step isn't \"inline\"");
	assert.match(read("views/StepItem.module.css"), /\.standaloneBadge \{/);
	assert.match(read("styles/tokens.css"), /--standalone-500:/);

	const panel = read("views/StandalonePanel.tsx");
	assert.match(panel, /standaloneFacts\(step\)\.map/);
	assert.match(panel, /data-output-delivered=\{delivery\.delivered\}/);
	assert.match(panel, /getStepConversation\(step\.workflowId, step\.id\)/, "read into the page, not opened on the desktop");
	assert.match(panel, /\{conversation\.preview\.text\}/);
	assert.match(panel, /onClick=\{\(\) => onOpenTerminal\(step\.id\)\}/, "or opened, on this step's own session");
});

test("the workflow page keeps showing the main conversation while a standalone step runs, and says so", () => {
	const detail = read("views/WorkflowDetail.tsx");
	const panel = detail.slice(detail.indexOf("<SessionPanel"), detail.indexOf("/>", detail.indexOf("<SessionPanel")));
	assert.match(panel, /info=\{sessionInfo\}/);
	assert.match(panel, /canOpen=\{Boolean\(sessionInfo\?\.sessionId \?\? workflow\.lastSessionId\)\}/);
	assert.match(panel, /standaloneStep=\{/);
	assert.match(read("views/SessionPanel.tsx"), /This panel keeps showing the\s+main conversation/);
	// And its pickers aren't rebuilt by the poll.
	assert.match(
		detail,
		/useMemo<StandaloneWorkflow>\(\s*\(\) => \(\{ harness, model, permissionMode, sandbox, \.\.\.\(effort !== undefined \? \{ effort \} : \{\}\) \}\),\s*\[harness, model, permissionMode, sandbox, effort\],/,
	);
	assert.equal((detail.match(/workflow=\{standaloneWorkflow\}/g) ?? []).length, 3, "both step lists and the add-step form");
});

test("the canvas draws a standalone card apart, and the legend says what it is", () => {
	const canvas = read("views/WorkflowCanvas.tsx");
	assert.match(canvas, /node\.standalone && styles\.cardStandalone/);
	assert.match(canvas, /data-canvas-standalone/);
	assert.match(canvas, /\{node\.standalone && \(\s*<span className=\{`\$\{styles\.flag\} \$\{styles\.flagStandalone\}`\}/);
	assert.match(canvas, /node\.standalone \? ", standalone" : ""/, "a screen reader hears it too");
	assert.match(canvas, /swatchStandalone[\s\S]{0,80}standalone: outside the\s+main conversation/);
});

test("the template editor: the third kind, the same pickers, no subagent switch", () => {
	const templates = read("views/TemplatesView.tsx");
	assert.match(templates, /<option value="standalone">Standalone step<\/option>/);
	assert.match(templates, /step\.kind === "command" \|\| step\.kind === "standalone" \? step\.kind : "task"/, "a saved one shows as what it is");
	assert.match(templates, /templateKindPatch\(ev\.target\.value as "task" \| "command" \| "standalone", step\.kind, step\)/);
	assert.match(templates, /\{step\.kind === "standalone" && \(\s*<TemplateStandaloneFields\s+\{\.\.\.standaloneSettings\(step\)\}/);
	assert.match(templates, /<StandaloneStepFields value=\{value\} onChange=\{onChange\} workflow=\{null\}/);
	assert.match(templates, /\{step\.kind !== "command" && step\.kind !== "standalone" && \(\s*<>\s*\{\/\* Carried onto every step[\s\S]{0,400}Use subagent/);
});

test("create from a template, append one and clone: the hub's refusal is shown where it happened, and agreeing resends it", () => {
	const app = read("App.tsx");
	assert.equal((app.match(/asCopilotTokenRequired\(err\) \?\? asPrivilegeRefusal\(err\)/g) ?? []).length, 2, "create and clone");
	assert.match(app, /api\.addStepsFromTemplate\(selectedId, templateId, \{ acceptBypassRisk \}\)/);
	assert.match(app, /refused = asPrivilegeRefusal\(err\);\s*throw refused \? new HandledError/, "no toast on top of it");

	const modal = read("views/CreateWorkflowModal.tsx");
	assert.match(modal, /refused\.error === "accept_bypass_risk_required"/);
	assert.match(modal, /\{privilegeRefusal && \(\s*<PrivilegeConfirm[\s\S]{0,500}reasons=\{\[privilegeRefusal\.message\]\}/);
	assert.match(modal, /\(privilegeRefusal === null \|\| acceptPrivileges\) &&/, "nothing is resent before the yes");
	assert.match(modal, /\.\.\.\(bypass \|\| privilegeRefusal \? \{ acceptBypassRisk: true \} : \{\}\)/, "clone");
	assert.match(modal, /if \(bypass \|\| privilegeRefusal\) input\.acceptBypassRisk = true;/, "create");
	assert.match(modal, /\[open, source\?\.id, templateId, permissionMode, sandbox, runner\]/, "a changed choice is a new question");

	const detail = read("views/WorkflowDetail.tsx");
	assert.match(detail, /\{templateRefusal && \(\s*<PrivilegeConfirm[\s\S]{0,300}reasons=\{\[templateRefusal\.message\]\}/);
	assert.match(detail, /onAddFromTemplate\(templateId, acceptTemplateRisk\)/);
	assert.match(detail, /templateRefusal !== null && !acceptTemplateRisk/);
});

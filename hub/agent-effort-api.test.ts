/**
 * Reasoning effort over HTTP (contract rows E3 and E4): the API, the recovery
 * API and the CLI.
 *
 * - GET /api/runners: `efforts` of row E4 for every agent, with and without
 *   ?models=1.
 * - POST /api/workflows and the clone route take `effort` and `recoveryEffort`;
 *   PATCH /api/workflows/:id/effort and /recovery-effort set and clear them,
 *   with the permission and the "not while a step runs" answers of the two model
 *   routes; workflows return both.
 * - The step routes take `standaloneEffort` on a standalone step only, and
 *   return it with the effort the step really runs with.
 * - A level the agent does not have is a 400 that names the allowed levels; for
 *   Cursor and free-code it says that the effort goes in the model id. Nothing
 *   is stored.
 * - The Failure recovery API takes `standaloneEffort` where it takes
 *   `standaloneModel`, and the recovery prompt names it.
 * - The CLI sends `--effort` where it sends `--model`.
 *
 * Hermetic like the other engine suites: a throwaway HOME, TARGET_HOME and
 * AWB_HOME, a fake awb broker on a random port that records every POST and never
 * calls back (the tests play the agent through `onStepResult`), and the hub's
 * real HTTP server on another one.
 */
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-agent-effort-api-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });

// --- the fake awb broker ---------------------------------------------------------
interface BrokerRequest {
	path: string;
	body: { jobId?: string; input?: string };
}
const brokerRequests: BrokerRequest[] = [];
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		let body = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		} catch {
			body = {};
		}
		brokerRequests.push({ path: req.url ?? "", body });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
const hooksFile = path.join(awbHome, "hooks.json");
fs.writeFileSync(hooksFile, JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const { getStep, getWorkflow, listSteps, listWorkflows, open } = await import("./db.ts");
const { hookRuntime } = await import("./awb.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { addStep, createWorkflow, onStepResult, startWorkflow } = await import("./workflow.ts");

const cfg = loadConfig();
const log = (_message: string) => {};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const hubPort = (server.address() as { port: number }).port;
cfg.port = hubPort;
const hub = `http://127.0.0.1:${hubPort}`;

test.after(() => {
	server.close();
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

type Json = Record<string, unknown>;

function admin(): Record<string, string> {
	return { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` };
}

async function api(method: string, url: string, body?: unknown, headers: Record<string, string> = admin()) {
	const res = await fetch(`${hub}${url}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
	const text = await res.text();
	let json: Json = {};
	try {
		json = JSON.parse(text) as Json;
	} catch {
		json = { raw: text };
	}
	return { status: res.status, json };
}

function hooks(): Record<string, Json> {
	return (JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, Json> }).hooks;
}

const E4 = {
	claude: ["low", "medium", "high", "xhigh", "max"],
	codex: ["low", "medium", "high", "xhigh", "max"],
	copilot: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
	cursor: [],
	"free-code": [],
};
const CLAUDE_ALLOWED = "allowed: low, medium, high, xhigh, max";

let seq = 0;
function freshWorkdir(): string {
	return fs.mkdtempSync(path.join(tmpHome, "wd-"));
}

/** Creates a workflow through the API and returns its public JSON. */
async function created(body: Json = {}): Promise<Json> {
	const { status, json } = await api("POST", "/api/workflows", { name: `QA- effort api ${++seq}`, workdir: freshWorkdir(), runner: "claude", ...body });
	assert.equal(status, 200, JSON.stringify(json));
	return json.workflow as Json;
}

async function workflowJson(id: string): Promise<Json> {
	const { status, json } = await api("GET", `/api/workflows/${id}`);
	assert.equal(status, 200);
	return json.workflow as Json;
}

async function stepsJson(id: string): Promise<Json[]> {
	return (await api("GET", `/api/workflows/${id}`)).json.steps as Json[];
}

// --- GET /api/runners (row E4) ---------------------------------------------------------

test("GET /api/runners returns the efforts of row E4 for every agent, with and without ?models=1", async () => {
	for (const url of ["/api/runners", "/api/runners?models=1"]) {
		const { status, json } = await api("GET", url);
		assert.equal(status, 200, url);
		const runners = json.runners as { id: string; efforts: string[]; models?: unknown }[];
		assert.deepEqual(Object.fromEntries(runners.map((r) => [r.id, r.efforts])), E4, url);
		assert.equal(runners.every((r) => "models" in r), url.endsWith("models=1"), `${url}: models only when asked`);
	}
});

test("GET /api/runners says this hub can change a workflow's agent (workflowAgents), with or without ?models=1", async () => {
	// The page and the create dialog draw the agent controls only on a hub that says so (hub/ui/src/lib/agent.ts).
	for (const url of ["/api/runners", "/api/runners?models=1"]) {
		const { status, json } = await api("GET", url);
		assert.equal(status, 200, url);
		assert.equal(json.workflowAgents, true, `${url}: the hub says it has the agent controls`);
	}
});

// --- POST /api/workflows -----------------------------------------------------------------

test("create stores effort on the hook and recoveryEffort in the database, and returns both; without them both are null", async () => {
	const workflow = await created({ effort: "low", recoveryEffort: "max" });
	assert.equal(workflow.effort, "low");
	assert.equal(workflow.recoveryEffort, "max");
	const id = String(workflow.id);
	const agentName = String(workflow.agentName);
	assert.equal(hooks()[agentName]!.effort, "low");
	assert.equal(getWorkflow(id)!.recoveryEffort, "max");
	assert.equal(hooks()[`${agentName}-recovery`]!.effort, "max");
	const read = await workflowJson(id);
	assert.equal(read.effort, "low");
	assert.equal(read.recoveryEffort, "max");
	const listed = ((await api("GET", "/api/workflows")).json.workflows as Json[]).find((w) => w.id === id)!;
	assert.equal(listed.effort, "low", "the list returns it too");
	assert.equal(listed.recoveryEffort, "max");

	const plain = await created();
	assert.equal(plain.effort, null);
	assert.equal(plain.recoveryEffort, null);
	assert.equal("effort" in hooks()[String(plain.agentName)]!, false, "no effort = no flag, the hook of today");

	const blank = await created({ effort: "", recoveryEffort: null });
	assert.equal(blank.effort, null, "empty = the CLI default");
	assert.equal(blank.recoveryEffort, null);

	const copilot = await created({ runner: "copilot", effort: "minimal" });
	assert.equal(copilot.effort, "minimal", "copilot has levels claude has not");
});

test("create refuses a level the agent does not have, any level for cursor and free-code, and a non-string, and creates nothing", async () => {
	const before = listWorkflows().length;
	const hooksBefore = Object.keys(hooks()).length;
	const cases: [Json, RegExp][] = [
		[{ effort: "minimal" }, new RegExp(`^invalid effort "minimal" for claude \\(${CLAUDE_ALLOWED}\\)$`)],
		[{ recoveryEffort: "turbo" }, new RegExp(`^invalid recoveryEffort "turbo" for claude \\(${CLAUDE_ALLOWED}\\)$`)],
		[{ runner: "codex", effort: "none" }, /^invalid effort "none" for codex \(allowed: low, medium, high, xhigh, max\)$/],
		[{ runner: "cursor", effort: "high" }, /cursor has no effort levels: its effort goes in the model id, for example claude-opus-4-8\[effort=high\]/],
		[{ runner: "free-code", recoveryEffort: "high" }, /free-code has no effort levels: its effort goes in the model id/],
		[{ effort: 3 }, /^invalid effort \(expected a level string, or null\/empty for the CLI default\)$/],
	];
	for (const [body, message] of cases) {
		const { status, json } = await api("POST", "/api/workflows", { name: `QA- refused ${++seq}`, workdir: freshWorkdir(), runner: "claude", ...body });
		assert.equal(status, 400, JSON.stringify(body));
		assert.match(String(json.error), message, JSON.stringify(body));
	}
	assert.equal(listWorkflows().length, before, "no workflow was created");
	assert.equal(Object.keys(hooks()).length, hooksBefore, "no hook was written");
	// The Cursor answer also says where to add such an id.
	const cursor = await api("POST", "/api/workflows", { name: "QA- cursor", workdir: freshWorkdir(), runner: "cursor", effort: "high" });
	assert.match(String(cursor.json.error), /custom model in Settings > Agent models/);
});

// --- PATCH /api/workflows/:id/effort ---------------------------------------------------

test("PATCH /effort sets, changes and clears the workflow's effort on its hook; the model stays", async () => {
	const workflow = await created({ model: "haiku" });
	const id = String(workflow.id);
	const agentName = String(workflow.agentName);

	const set = await api("PATCH", `/api/workflows/${id}/effort`, { effort: "high" });
	assert.equal(set.status, 200, JSON.stringify(set.json));
	assert.equal((set.json.workflow as Json).effort, "high");
	assert.equal(hooks()[agentName]!.effort, "high");
	assert.equal((await workflowJson(id)).effort, "high");

	const model = await api("PATCH", `/api/workflows/${id}/model`, { model: "sonnet" });
	assert.equal(model.status, 200);
	assert.equal((model.json.workflow as Json).effort, "high", "changing the model keeps the effort");

	const changed = await api("PATCH", `/api/workflows/${id}/effort`, { effort: " xhigh " });
	assert.equal((changed.json.workflow as Json).effort, "xhigh");
	assert.equal((changed.json.workflow as Json).model, "sonnet", "changing the effort keeps the model");

	const cleared = await api("PATCH", `/api/workflows/${id}/effort`, { effort: null });
	assert.equal(cleared.status, 200);
	assert.equal((cleared.json.workflow as Json).effort, null);
	assert.equal("effort" in hooks()[agentName]!, false);

	await api("PATCH", `/api/workflows/${id}/effort`, { effort: "low" });
	const empty = await api("PATCH", `/api/workflows/${id}/effort`, { effort: "" });
	assert.equal((empty.json.workflow as Json).effort, null, "empty clears too");
	const omitted = await api("PATCH", `/api/workflows/${id}/effort`, {});
	assert.equal(omitted.status, 200);
	assert.equal((omitted.json.workflow as Json).effort, null, "no effort at all = the CLI default, like the model route");
});

test("PATCH /effort refuses a level the agent does not have and stores nothing; cursor and free-code take none", async () => {
	const workflow = await created({ effort: "medium" });
	const id = String(workflow.id);
	for (const [effort, message] of [
		["minimal", new RegExp(`^invalid effort "minimal" for claude \\(${CLAUDE_ALLOWED}\\)$`)],
		["MAX", /^invalid effort "MAX" for claude/],
		[7, /^invalid effort \(expected a level string/],
	] as const) {
		const { status, json } = await api("PATCH", `/api/workflows/${id}/effort`, { effort });
		assert.equal(status, 400, String(effort));
		assert.match(String(json.error), message);
	}
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).effort, "medium", "unchanged");

	for (const runner of ["cursor", "free-code"]) {
		const other = await created({ runner });
		const { status, json } = await api("PATCH", `/api/workflows/${other.id}/effort`, { effort: "high" });
		assert.equal(status, 400, runner);
		assert.match(String(json.error), new RegExp(`${runner} has no effort levels: its effort goes in the model id`));
		assert.equal(hookRuntime(getWorkflow(String(other.id))!.hookUrl).effort, null);
		const clear = await api("PATCH", `/api/workflows/${other.id}/effort`, { effort: null });
		assert.equal(clear.status, 200, `${runner}: clearing is always fine`);
	}
	assert.equal((await api("PATCH", "/api/workflows/no-such-workflow/effort", { effort: "low" })).status, 404);
});

test("PATCH /effort answers like PATCH /model: the same permission, and refused while a step runs or is queued", async () => {
	const workflow = await created({ effort: "high" });
	const id = String(workflow.id);
	const noToken = { "content-type": "application/json" };
	const [modelAnon, effortAnon] = [
		await api("PATCH", `/api/workflows/${id}/model`, { model: "sonnet" }, noToken),
		await api("PATCH", `/api/workflows/${id}/effort`, { effort: "low" }, noToken),
	];
	assert.equal(effortAnon.status, modelAnon.status);
	assert.deepEqual(effortAnon.json, modelAnon.json);

	const step = addStep(id, "QA- a step");
	for (const status of ["running", "queued"]) {
		open().prepare("UPDATE steps SET status = ? WHERE id = ?").run(status, step.id);
		const model = await api("PATCH", `/api/workflows/${id}/model`, { model: "sonnet" });
		const effort = await api("PATCH", `/api/workflows/${id}/effort`, { effort: "low" });
		assert.equal(effort.status, model.status, status);
		assert.equal(effort.status, 400);
		assert.equal(model.json.error, "a step is running — change the model once it finishes");
		assert.equal(effort.json.error, "a step is running — change the effort once it finishes");
		assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).effort, "high", "nothing changed");
	}
	open().prepare("UPDATE steps SET status = 'pending' WHERE id = ?").run(step.id);
	assert.equal((await api("PATCH", `/api/workflows/${id}/effort`, { effort: "low" })).status, 200);
});

// --- PATCH /api/workflows/:id/recovery-effort -------------------------------------------

test("PATCH /recovery-effort sets and clears Failure recovery's effort, never touching the workflow's", async () => {
	const workflow = await created({ effort: "high" });
	const id = String(workflow.id);
	const recoveryHook = `${workflow.agentName}-recovery`;

	const set = await api("PATCH", `/api/workflows/${id}/recovery-effort`, { recoveryEffort: "max" });
	assert.equal(set.status, 200, JSON.stringify(set.json));
	assert.equal((set.json.workflow as Json).recoveryEffort, "max");
	assert.equal((set.json.workflow as Json).effort, "high", "the workflow keeps its own");
	assert.equal(getWorkflow(id)!.recoveryEffort, "max");
	assert.equal(hooks()[recoveryHook]!.effort, "max");
	assert.equal((await workflowJson(id)).recoveryEffort, "max");

	const model = await api("PATCH", `/api/workflows/${id}/recovery-model`, { recoveryModel: "sonnet" });
	assert.equal((model.json.workflow as Json).recoveryEffort, "max", "changing the recovery model keeps it");
	assert.equal(hooks()[recoveryHook]!.effort, "max");

	const cleared = await api("PATCH", `/api/workflows/${id}/recovery-effort`, { recoveryEffort: null });
	assert.equal(cleared.status, 200);
	assert.equal((cleared.json.workflow as Json).recoveryEffort, null);
	assert.equal("effort" in hooks()[recoveryHook]!, false, "null = the CLI default, not the workflow's high");
	assert.equal(hooks()[workflow.agentName as string]!.effort, "high");

	await api("PATCH", `/api/workflows/${id}/recovery-effort`, { recoveryEffort: "low" });
	const empty = await api("PATCH", `/api/workflows/${id}/recovery-effort`, { recoveryEffort: "" });
	assert.equal((empty.json.workflow as Json).recoveryEffort, null, "empty clears too");
});

test("PATCH /recovery-effort refuses a bad level (nothing stored) and answers like /recovery-model while a recovery runs", async () => {
	const workflow = await created({ recoveryEffort: "high" });
	const id = String(workflow.id);
	const bad = await api("PATCH", `/api/workflows/${id}/recovery-effort`, { recoveryEffort: "minimal" });
	assert.equal(bad.status, 400);
	assert.match(String(bad.json.error), new RegExp(`^invalid recoveryEffort "minimal" for claude \\(${CLAUDE_ALLOWED}\\)$`));
	assert.equal(getWorkflow(id)!.recoveryEffort, "high");

	const cursor = await created({ runner: "cursor" });
	const refused = await api("PATCH", `/api/workflows/${cursor.id}/recovery-effort`, { recoveryEffort: "high" });
	assert.equal(refused.status, 400);
	assert.match(String(refused.json.error), /its effort goes in the model id/);
	assert.equal(getWorkflow(String(cursor.id))!.recoveryEffort, null);

	open().prepare("UPDATE workflows SET status = 'recovering' WHERE id = ?").run(id);
	const model = await api("PATCH", `/api/workflows/${id}/recovery-model`, { recoveryModel: "sonnet" });
	const effort = await api("PATCH", `/api/workflows/${id}/recovery-effort`, { recoveryEffort: "low" });
	assert.equal(effort.status, model.status);
	assert.equal(effort.status, 409);
	assert.equal(effort.json.error, model.json.error);
	assert.equal(effort.json.error, "recovering");
	assert.match(String(effort.json.message), /change the recovery effort once it ends/);
	assert.equal(getWorkflow(id)!.recoveryEffort, "high");
	open().prepare("UPDATE workflows SET status = 'draft' WHERE id = ?").run(id);

	const noToken = { "content-type": "application/json" };
	const anonModel = await api("PATCH", `/api/workflows/${id}/recovery-model`, { recoveryModel: "sonnet" }, noToken);
	const anonEffort = await api("PATCH", `/api/workflows/${id}/recovery-effort`, { recoveryEffort: "low" }, noToken);
	assert.equal(anonEffort.status, anonModel.status);
	assert.equal((await api("PATCH", "/api/workflows/no-such-workflow/recovery-effort", { recoveryEffort: "low" })).status, 404);
});

// --- the clone route ----------------------------------------------------------------------

test("the clone route takes effort and recoveryEffort; omitted, they follow the source while the agent is the same", async () => {
	const source = await created({ effort: "high", recoveryEffort: "low" });
	const id = String(source.id);

	const same = await api("POST", `/api/workflows/${id}/clone`, {});
	assert.equal(same.status, 200, JSON.stringify(same.json));
	assert.equal((same.json.workflow as Json).effort, "high");
	assert.equal((same.json.workflow as Json).recoveryEffort, "low");

	const explicit = await api("POST", `/api/workflows/${id}/clone`, { name: "QA- explicit", effort: "max", recoveryEffort: "" });
	assert.equal((explicit.json.workflow as Json).effort, "max");
	assert.equal((explicit.json.workflow as Json).recoveryEffort, null, "empty = the CLI default");

	const other = await api("POST", `/api/workflows/${id}/clone`, { name: "QA- on copilot", runner: "copilot" });
	assert.equal(other.status, 200, JSON.stringify(other.json));
	assert.equal((other.json.workflow as Json).effort, null, "another agent drops it");
	assert.equal((other.json.workflow as Json).recoveryEffort, null);

	const before = listWorkflows().length;
	const bad = await api("POST", `/api/workflows/${id}/clone`, { name: "QA- bad", effort: "minimal" });
	assert.equal(bad.status, 400);
	assert.match(String(bad.json.error), new RegExp(CLAUDE_ALLOWED));
	const badOther = await api("POST", `/api/workflows/${id}/clone`, { name: "QA- bad cursor", runner: "cursor", recoveryEffort: "high" });
	assert.equal(badOther.status, 400);
	assert.match(String(badOther.json.error), /its effort goes in the model id/);
	assert.equal(listWorkflows().length, before, "no clone was created");
	const copilot = await api("POST", `/api/workflows/${id}/clone`, { name: "QA- copilot level", runner: "copilot", effort: "minimal" });
	assert.equal((copilot.json.workflow as Json).effort, "minimal", "checked against the clone's agent");
});

// --- the step routes ----------------------------------------------------------------------

test("the step routes store, return and clear standaloneEffort, and return the effort the step runs with", async () => {
	const workflow = await created({ effort: "high" });
	const id = String(workflow.id);

	const own = await api("POST", `/api/workflows/${id}/steps`, { description: "QA- own level", kind: "standalone", useSubagent: false, standaloneEffort: "low" });
	assert.equal(own.status, 200, JSON.stringify(own.json));
	const ownStep = own.json.step as Json;
	assert.equal(ownStep.standaloneEffort, "low");
	assert.equal((ownStep.standaloneEffective as Json).effort, "low");
	assert.equal(getStep(String(ownStep.id))!.standaloneEffort, "low");

	const inherits = await api("POST", `/api/workflows/${id}/steps`, { description: "QA- inherits", kind: "standalone", useSubagent: false });
	const inheritsStep = inherits.json.step as Json;
	assert.equal(inheritsStep.standaloneEffort, null);
	assert.equal((inheritsStep.standaloneEffective as Json).effort, "high", "the workflow's, same agent");

	const elsewhere = await api("POST", `/api/workflows/${id}/steps`, { description: "QA- elsewhere", kind: "standalone", useSubagent: false, standaloneRunner: "codex" });
	assert.equal(((elsewhere.json.step as Json).standaloneEffective as Json).effort, null, "another agent: none");

	const edited = await api("PATCH", `/api/workflows/${id}/steps/${ownStep.id}`, { description: "QA- own level", standaloneEffort: "max" });
	assert.equal(edited.status, 200, JSON.stringify(edited.json));
	assert.equal((edited.json.step as Json).standaloneEffort, "max");
	const kept = await api("PATCH", `/api/workflows/${id}/steps/${ownStep.id}`, { description: "QA- own level, new text" });
	assert.equal((kept.json.step as Json).standaloneEffort, "max", "an edit that omits it keeps it");
	const cleared = await api("PATCH", `/api/workflows/${id}/steps/${ownStep.id}`, { description: "QA- own level", standaloneEffort: null });
	assert.equal((cleared.json.step as Json).standaloneEffort, null);
	assert.equal(((cleared.json.step as Json).standaloneEffective as Json).effort, "high", "back to inherited");
	assert.equal(getStep(String(ownStep.id))!.standaloneEffort, null);

	const listed = (await stepsJson(id)).find((s) => s.id === ownStep.id)!;
	assert.equal(listed.standaloneEffort, null);
	const agentStep = (await api("POST", `/api/workflows/${id}/steps`, { description: "QA- agent step" })).json.step as Json;
	assert.equal(agentStep.standaloneEffort, null);
	assert.equal(agentStep.standaloneEffective, null);
});

test("the step routes refuse a level the step's agent does not have, cursor and free-code levels, and standaloneEffort on another kind; nothing is stored", async () => {
	const workflow = await created();
	const id = String(workflow.id);
	const before = listSteps(id).length;
	const cases: [Json, RegExp][] = [
		[{ kind: "standalone", standaloneEffort: "minimal" }, new RegExp(`^invalid standaloneEffort "minimal" for claude \\(${CLAUDE_ALLOWED}\\)$`)],
		[{ kind: "standalone", standaloneRunner: "copilot", standaloneEffort: "turbo" }, /\(allowed: none, minimal, low, medium, high, xhigh, max\)$/],
		[{ kind: "standalone", standaloneRunner: "cursor", standaloneEffort: "high" }, /cursor has no effort levels: its effort goes in the model id, for example claude-opus-4-8\[effort=high\]/],
		[{ kind: "standalone", standaloneRunner: "free-code", standaloneEffort: "low" }, /free-code has no effort levels: its effort goes in the model id/],
		[{ standaloneEffort: "high" }, /^only a standalone step has standaloneEffort$/],
		[{ kind: "task", standaloneEffort: "high" }, /^only a standalone step has standaloneEffort$/],
		[{ kind: "standalone", standaloneEffort: 5 }, /^standaloneEffort must be a string or null$/],
	];
	for (const [body, message] of cases) {
		const { status, json } = await api("POST", `/api/workflows/${id}/steps`, { description: "QA- refused", useSubagent: false, ...body });
		assert.equal(status, 400, JSON.stringify(body));
		assert.match(String(json.error), message, JSON.stringify(body));
	}
	assert.equal(listSteps(id).length, before, "no step was added");

	// A command step refuses it too.
	const pipeline = (await import("./pipeline-store.ts")).insertPipeline({ source: "name: qa-effort\nsteps:\n  - run: echo ok\n" });
	const command = await api("POST", `/api/workflows/${id}/steps`, { description: "QA- command", kind: "command", pipelineId: pipeline.id, standaloneEffort: "high" });
	assert.equal(command.status, 400);
	assert.match(String(command.json.error), /standaloneEffort/);
	assert.equal(listSteps(id).length, before);

	// Edits: refused, and the stored step is unchanged.
	const standalone = addStep(id, "QA- standalone", { kind: "standalone", useSubagent: false, standaloneEffort: "high" });
	const badEdit = await api("PATCH", `/api/workflows/${id}/steps/${standalone.id}`, { description: "QA- standalone", standaloneEffort: "minimal" });
	assert.equal(badEdit.status, 400);
	assert.match(String(badEdit.json.error), new RegExp(CLAUDE_ALLOWED));
	const moved = await api("PATCH", `/api/workflows/${id}/steps/${standalone.id}`, { description: "QA- standalone", standaloneRunner: "cursor" });
	assert.equal(moved.status, 400, "moving it to an agent without its level is refused");
	assert.match(String(moved.json.error), /its effort goes in the model id/);
	assert.equal(getStep(standalone.id)!.standaloneEffort, "high");
	assert.equal(getStep(standalone.id)!.standaloneRunner, null);
	const task = addStep(id, "QA- task");
	const taskEdit = await api("PATCH", `/api/workflows/${id}/steps/${task.id}`, { description: "QA- task", standaloneEffort: "high" });
	assert.equal(taskEdit.status, 400);
	assert.match(String(taskEdit.json.error), /^only a standalone step has standaloneEffort$/);
	assert.equal(getStep(task.id)!.standaloneEffort, null);
});

// --- the Failure recovery API ---------------------------------------------------------------

/** A workflow whose judged step failed for good: a recovery runs, and its token is in the prompt the broker got. */
async function recovering() {
	const workflow = createWorkflow(`QA- recovery ${++seq}`, {
		workdir: freshWorkdir(),
		runner: "claude",
		model: "haiku",
		permissionMode: "bypassPermissions",
		effort: "high",
	});
	const failing = addStep(workflow.id, "Write hello into out.txt", { acceptanceCriteria: "out.txt contains goodbye", maxRetries: 0, recoverOnFailure: true });
	const standalone = addStep(workflow.id, "QA- a standalone step", { kind: "standalone", useSubagent: false });
	const task = addStep(workflow.id, "QA- an agent step");
	await startWorkflow(workflow.id, cfg, log, [failing.id]);
	await onStepResult(failing.id, { ok: true, result: "wrote hello", sessionId: "session-main" }, cfg, log);
	await onStepResult(failing.id, { ok: true, result: JSON.stringify({ ok: false, reason: "hello, not goodbye" }), sessionId: "session-main" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)!.status, "recovering");
	const prompt = brokerRequests.filter((r) => r.path === `/hook/${workflow.agentName}-recovery`).at(-1)!.body.input ?? "";
	const token = /Token: ([0-9a-f]{64})/.exec(prompt)?.[1];
	assert.ok(token, "the prompt carries the recovery token");
	const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
	return { workflow, standalone, task, prompt, headers };
}

test("the recovery prompt names standaloneEffort where it names standaloneModel", async () => {
	const { prompt } = await recovering();
	assert.match(prompt, /for standalone steps also standaloneRunner, standaloneModel, standalonePermissionMode, standaloneSandbox, standaloneEffort\)/);
	assert.match(prompt, /standaloneModel: a model id enabled for that agent\. .* standaloneEffort: a level of that agent \(claude: low, medium, high, xhigh, max; .*cursor: none, its effort goes in the model id/);
});

test("the recovery API sets standaloneEffort where it sets standaloneModel, under the same rules", async () => {
	const { workflow, standalone, task, headers } = await recovering();
	const base = `/api/recovery/${workflow.id}`;

	const view = await api("GET", base, undefined, headers);
	assert.equal(view.status, 200);
	const seen = (view.json.steps as Json[]).find((s) => s.id === standalone.id)!;
	assert.equal(seen.standaloneEffort, null);
	assert.equal((seen.standaloneEffective as Json).effort, "high", "what it runs with: the workflow's, same agent");
	assert.equal((view.json.workflow as Json).recoveryEffort, null);

	const edit = await api("PATCH", `${base}/steps/${standalone.id}`, { standaloneEffort: "low", reason: "QA- a lighter pass" }, headers);
	assert.equal(edit.status, 200, JSON.stringify(edit.json));
	assert.equal((edit.json.step as Json).standaloneEffort, "low");
	assert.deepEqual(edit.json.changes, ['standaloneEffort: (none) → "low"'], "recorded like any other change");
	assert.equal(getStep(standalone.id)!.standaloneEffort, "low");

	const both = await api("PATCH", `${base}/steps/${standalone.id}`, { standaloneModel: "sonnet", standaloneEffort: null, reason: "QA- both" }, headers);
	assert.equal(both.status, 200, JSON.stringify(both.json));
	assert.equal(getStep(standalone.id)!.standaloneModel, "sonnet");
	assert.equal(getStep(standalone.id)!.standaloneEffort, null);

	const bad = await api("PATCH", `${base}/steps/${standalone.id}`, { standaloneEffort: "minimal", reason: "QA- bad" }, headers);
	assert.equal(bad.status, 400);
	assert.match(JSON.stringify(bad.json), new RegExp(CLAUDE_ALLOWED));
	assert.equal(getStep(standalone.id)!.standaloneEffort, null);

	const onTask = await api("PATCH", `${base}/steps/${task.id}`, { standaloneEffort: "high", reason: "QA- wrong kind" }, headers);
	assert.equal(onTask.status, 400);
	assert.equal(onTask.json.error, "field_not_allowed");
	assert.match(JSON.stringify(onTask.json), /standaloneModel, standalonePermissionMode, standaloneSandbox, standaloneEffort belong to standalone steps/);
	assert.equal(getStep(task.id)!.standaloneEffort, null);

	const added = await api(
		"POST",
		`${base}/steps`,
		{ kind: "standalone", description: "QA- added by the recovery", standaloneRunner: "copilot", standaloneEffort: "minimal", useSubagent: false, reason: "QA- add" },
		headers,
	);
	assert.equal(added.status, 200, JSON.stringify(added.json));
	const addedStep = getStep(String((added.json.step as Json).id))!;
	assert.equal(addedStep.standaloneEffort, "minimal");
	assert.equal(addedStep.useSubagent, false);

	const badAdd = await api(
		"POST",
		`${base}/steps`,
		{ kind: "standalone", description: "QA- cursor level", standaloneRunner: "cursor", standaloneEffort: "high", useSubagent: false, reason: "QA- bad add" },
		headers,
	);
	assert.equal(badAdd.status, 400);
	assert.match(JSON.stringify(badAdd.json), /its effort goes in the model id/);
	const taskAdd = await api("POST", `${base}/steps`, { description: "QA- task with a level", standaloneEffort: "high", useSubagent: false, reason: "QA- bad kind" }, headers);
	assert.equal(taskAdd.status, 400);
	assert.equal(taskAdd.json.error, "field_not_allowed");
});

// --- the CLI ---------------------------------------------------------------------------------

/** Runs `target <args>` against a stand-in hub that records what it receives. */
async function runCli(args: string[]): Promise<{ code: number | null; stdout: string; requests: { method: string; url: string; body: Json }[] }> {
	const requests: { method: string; url: string; body: Json }[] = [];
	const standIn = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
		req.on("end", () => {
			requests.push({ method: req.method ?? "", url: req.url ?? "", body: raw ? (JSON.parse(raw) as Json) : {} });
			res.writeHead(200, { "content-type": "application/json" });
			if (req.url?.startsWith("/api/runners")) {
				res.end(JSON.stringify({ runners: [{ id: "claude", installed: true, efforts: E4.claude }], sandboxes: [] }));
				return;
			}
			const sent = raw ? (JSON.parse(raw) as Json) : {};
			res.end(
				JSON.stringify({
					workflow: { id: "wf-cli", name: sent.name, agentName: "qa-cli", sandbox: "host", image: null, mdPath: "/tmp/x.md", model: sent.model ?? null, effort: sent.effort ?? null },
				}),
			);
		});
	});
	await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
	const port = (standIn.address() as { port: number }).port;
	const cliHome = fs.mkdtempSync(path.join(tmpHome, "cli-"));
	fs.writeFileSync(path.join(cliHome, "config.json"), JSON.stringify({ host: "127.0.0.1", port, adminToken: "cli-test-token" }));
	const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.ts");
	try {
		return await new Promise((resolve) => {
			const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, TARGET_HOME: cliHome, HOME: cliHome }, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "";
			child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
			child.on("close", (code) => resolve({ code, stdout, requests }));
		});
	} finally {
		standIn.close();
	}
}

test("the CLI sends --effort where it sends --model, and prints it", async () => {
	const create = await runCli(["create", "QA- cli", "--runner", "claude", "--model", "haiku", "--effort", "high", "--force"]);
	assert.equal(create.code, 0, create.stdout);
	const post = create.requests.find((r) => r.method === "POST" && r.url === "/api/workflows")!;
	assert.equal(post.body.effort, "high");
	assert.equal(post.body.model, "haiku");
	assert.match(create.stdout, /Effort: high/);

	const fromTemplate = await runCli(["create-from-template", "tpl-1", "QA- cli tpl", "--effort", "low", "--force"]);
	assert.equal(fromTemplate.code, 0, fromTemplate.stdout);
	const tplPost = fromTemplate.requests.find((r) => r.method === "POST" && r.url === "/api/workflows")!;
	assert.equal(tplPost.body.effort, "low");
	assert.equal(tplPost.body.templateId, "tpl-1");

	const without = await runCli(["create", "QA- cli plain", "--force"]);
	const plainPost = without.requests.find((r) => r.method === "POST" && r.url === "/api/workflows")!;
	assert.equal("effort" in plainPost.body, false, "no --effort, no field: the CLI default");
	assert.doesNotMatch(without.stdout, /Effort:/);
});

test("the clone route: an empty runner is the default agent, Claude, for the levels it checks and the ones it keeps", async () => {
	// Validated against the agent the clone will run, not the source's.
	const copilot = await created({ runner: "copilot", effort: "minimal" });
	const before = listWorkflows().length;
	const refused = await api("POST", `/api/workflows/${copilot.id}/clone`, { name: "QA- empty runner", runner: "", effort: "minimal" });
	assert.equal(refused.status, 400, JSON.stringify(refused.json));
	assert.match(String(refused.json.error), new RegExp(`^invalid effort "minimal" for claude \\(${CLAUDE_ALLOWED}\\)$`));
	assert.equal(listWorkflows().length, before, "no clone was created");
	const accepted = await api("POST", `/api/workflows/${copilot.id}/clone`, { name: "QA- empty runner high", runner: "", effort: "high" });
	assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
	assert.equal((accepted.json.workflow as Json).harness, "claude");
	assert.equal((accepted.json.workflow as Json).effort, "high");

	// The same agent keeps its efforts, whether the runner is left out or sent empty.
	const claude = await created({ effort: "high", recoveryEffort: "low" });
	const kept = await api("POST", `/api/workflows/${claude.id}/clone`, { name: "QA- empty runner kept", runner: "" });
	assert.equal(kept.status, 200, JSON.stringify(kept.json));
	assert.equal((kept.json.workflow as Json).harness, "claude");
	assert.equal((kept.json.workflow as Json).effort, "high");
	assert.equal((kept.json.workflow as Json).recoveryEffort, "low");
});

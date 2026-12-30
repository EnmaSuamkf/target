/**
 * The Failure recovery's own agent (contract B5) and who ran what (contract B6), read on the broker's requests.
 *
 * - Without a recovery agent of its own the recovery runs the workflow's agent, as before.
 * - With one it runs that agent, with the recovery's own model and effort, the workflow's permission mode and sandbox,
 *   and in docker that agent's default image and token variables (a custom image stays). The workflow keeps its agent.
 * - The create route, the clone and PATCH /api/workflows/:id/recovery-agent store it; a model or a level of another
 *   agent, an unknown or uninstalled agent, a wrong type are refused with the create route's own message, and change
 *   nothing; without client.workflows.manage the answer is a 403.
 * - A change of the workflow's agent keeps or replaces the recovery's model and effort as the operator's rule says; a
 *   Failure recovery running is not touched.
 * - `ranWith` is the agent, model and effort of a step's last run: null before the first run, set for a task step, a
 *   standalone step with its own agent and a command step's branch agent. After a change of agent the step's
 *   conversation, session-info, tokens and compaction are read with the agent that ran them; a step that ran before
 *   this version gets the previous agent when the agent changes.
 *
 * Hermetic like agent-change.test.ts: a throwaway HOME, TARGET_HOME and AWB_HOME, a fake awb broker on a random port
 * that records every call with the agent, model and effort its hook names at that moment.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-recovery-agent-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });

const hooksFile = path.join(awbHome, "hooks.json");

type Json = Record<string, unknown>;

/** The hook of this name in hooks.json at this moment, or undefined. */
function hookNamed(name: string): Json | undefined {
	const hooks = (JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, Json> }).hooks;
	return hooks[name];
}

interface BrokerRequest {
	name: string;
	runner: string | null;
	model: string | null;
	effort: string | null;
	session: string | null;
	input: string;
}
const brokerRequests: BrokerRequest[] = [];
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		let body: { input?: string } = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { input?: string };
		} catch {
			body = {};
		}
		const name = decodeURIComponent((req.url ?? "").split("/")[2] ?? "");
		const hook = hookNamed(name);
		const spawn = ((hook?.consumers as string[] | undefined) ?? []).find((c) => c.startsWith("spawn:"));
		const session = req.headers.sessionid;
		brokerRequests.push({
			name,
			runner: spawn ? spawn.slice("spawn:".length) : null,
			model: typeof hook?.model === "string" ? hook.model : null,
			effort: typeof hook?.effort === "string" ? hook.effort : null,
			session: typeof session === "string" ? session : null,
			input: body.input ?? "",
		});
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(hooksFile, JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const { getRecovery, getStep, getWorkflow, listRecoveries, listSteps, listWorkflows, open, updateStepStandalone } = await import("./db.ts");
const { hookRuntime, refreshAvailableRunners, refreshDockerAvailable } = await import("./awb.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");
const { conversationRuntimeOf, mainConversationOf } = await import("./standalone.ts");
const { probeStepProgress } = await import("./progress.ts");
const { claudeProjectDir } = await import("./transcript.ts");
const { resolve: resolveTokens } = await import("./tokens.ts");
const { addStep, createWorkflow, onRecoveryResult, onStepResult, runStep, startWorkflow } = await import("./workflow.ts");

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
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

afterEach(() => {
	deleteDeviceLink();
});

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

let seq = 0;
function freshWorkdir(): string {
	return fs.mkdtempSync(path.join(tmpHome, "wd-"));
}

/** Creates a workflow through the create route and returns its public JSON. */
async function created(body: Json = {}): Promise<Json> {
	const { status, json } = await api("POST", "/api/workflows", {
		name: `QA- recovery agent ${++seq}`,
		workdir: freshWorkdir(),
		runner: "claude",
		effort: "high",
		...body,
	});
	assert.equal(status, 200, JSON.stringify(json));
	return json.workflow as Json;
}

/** The error the create route answers for these values (a refused create, with nothing created). */
async function createError(body: Json): Promise<string> {
	const { status, json } = await api("POST", "/api/workflows", { name: `QA- refusal ${++seq}`, workdir: freshWorkdir(), runner: "claude", ...body });
	assert.equal(status, 400, `the create route refuses ${JSON.stringify(body)}: ${JSON.stringify(json)}`);
	return String(json.error);
}

/** Everything a refusal must leave as it was: the workflow, its steps, and every hook of the broker (the agent is in hooks.json). */
function snapshotOf(workflowId: string): string {
	return JSON.stringify({ workflow: getWorkflow(workflowId), steps: listSteps(workflowId), hooks: fs.readFileSync(hooksFile, "utf8") });
}

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!check()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** The broker's requests of one workflow's own hook, in order. */
function requestsOf(workflowId: string): BrokerRequest[] {
	const name = getWorkflow(workflowId)!.agentName;
	return brokerRequests.filter((r) => r.name === name);
}

/** The first model the hub has enabled for `runner` (Settings' default: everything known is enabled). */
async function enabledModel(runner: string): Promise<string> {
	const { json } = await api("GET", "/api/runners?models=1");
	const found = (json.runners as { id: string; models: { id: string }[] }[]).find((r) => r.id === runner);
	const id = found?.models[0]?.id;
	assert.ok(id, `${runner} has an enabled model`);
	return id;
}

/** A device credential with exactly these permissions, enforced on every request that carries the admin token. */
function grant(permissions: string[]): void {
	const ORIGIN = "https://server.example";
	deleteDeviceLink();
	beginDeviceLink({ origin: ORIGIN, deviceName: "recovery-agent-gate" });
	activateDeviceCredential({ deviceId: "dev_recovery_agent", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
	recordOwnerSnapshot({ id: "owner_recovery_agent", permissions, granted: { groups: [] } }, "dev_recovery_agent", ORIGIN);
}

/**
 * Drives a workflow into a Failure recovery: a step with `recoverOnFailure` whose judge rejects it. Returns the
 * recovery's hook name and id, once the recovery's run has reached the broker.
 */
async function recoveryRunFor(workflowId: string): Promise<{ recoveryHook: string; recoveryId: string }> {
	const step = addStep(workflowId, "QA- a step that fails its judge", {
		acceptanceCriteria: "the answer says six",
		maxRetries: 0,
		recoverOnFailure: true,
	});
	await startWorkflow(workflowId, cfg, log, [step.id]);
	await until(() => requestsOf(workflowId).length === 1, "the step");
	await onStepResult(step.id, { ok: true, result: "five", sessionId: "sess-rec" }, cfg, log);
	await until(() => requestsOf(workflowId).length === 2, "the judge");
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not six" }), sessionId: "sess-rec" }, cfg, log);
	const recoveryHook = `${getWorkflow(workflowId)!.agentName}-recovery`;
	await until(() => brokerRequests.some((r) => r.name === recoveryHook), "the recovery run");
	await until(() => getWorkflow(workflowId)!.status === "recovering", "the recovery in flight");
	const recovery = listRecoveries(workflowId).find((r) => r.status === "running")!;
	assert.ok(recovery, "a recovery is running");
	return { recoveryHook, recoveryId: recovery.id };
}

async function patchAgent(id: string, body: Json) {
	return api("PATCH", `/api/workflows/${id}/agent`, body);
}

async function patchRecoveryAgent(id: string, body: Json) {
	return api("PATCH", `/api/workflows/${id}/recovery-agent`, body);
}

// --- B5: the recovery's agent -------------------------------------------------------------------

test("without a recovery agent of its own, the recovery runs the workflow's agent, with its recovery model and effort", async () => {
	const model = await enabledModel("claude");
	const id = String((await created({ recoveryModel: model, recoveryEffort: "low" })).id);
	assert.equal(getWorkflow(id)!.recoveryRunner, null, "no recovery agent of its own");
	const { recoveryHook, recoveryId } = await recoveryRunFor(id);
	const run = brokerRequests.find((r) => r.name === recoveryHook)!;
	assert.equal(run.runner, "claude", "the workflow's agent runs the recovery");
	assert.equal(run.model, model, "with the recovery model");
	assert.equal(run.effort, "low", "and the recovery effort");
	await onRecoveryResult(recoveryId, { ok: true, result: "nothing to change" }, log);
});

test("a recovery agent of its own runs that agent with its own model and effort; the workflow's permission mode and sandbox stay; the workflow keeps its agent", async () => {
	const codexModel = await enabledModel("codex");
	const id = String((await created({ permissionMode: "acceptEdits" })).id);
	const workflowHook = hookNamed(getWorkflow(id)!.agentName)!;
	const answer = await patchRecoveryAgent(id, { recoveryRunner: "codex", recoveryModel: codexModel, recoveryEffort: "low" });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.equal((answer.json.workflow as Json).recoveryRunner, "codex");

	const { recoveryHook, recoveryId } = await recoveryRunFor(id);
	const recoveryNow = hookNamed(recoveryHook)!;
	assert.deepEqual(recoveryNow.consumers, ["spawn:codex"], "the recovery hook spawns the recovery's agent");
	assert.equal(recoveryNow.model, codexModel, "its own model");
	assert.equal(recoveryNow.effort, "low", "its own effort");
	assert.equal(recoveryNow.permissionMode, workflowHook.permissionMode, "the workflow's permission mode stays");
	assert.deepEqual(recoveryNow.sandbox, workflowHook.sandbox, "and the workflow's sandbox (host here)");
	const run = brokerRequests.find((r) => r.name === recoveryHook)!;
	assert.equal(run.runner, "codex");
	assert.equal(run.model, codexModel);
	assert.equal(run.effort, "low");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude", "the workflow keeps its agent");
	await onRecoveryResult(recoveryId, { ok: true, result: "nothing to change" }, log);
});

test("in docker the recovery agent's default image and token variables follow it; the workflow's own stay; a custom image stays", async () => {
	const savedToken = process.env.COPILOT_GITHUB_TOKEN;
	process.env.COPILOT_GITHUB_TOKEN = "github_pat_recoveryagenttest";
	try {
		const plainId = String((await created({ sandbox: "docker" })).id);
		const workflowHook = hookNamed(getWorkflow(plainId)!.agentName)!;
		const claudeImage = (workflowHook.sandbox as { image: string }).image;
		assert.equal((await patchRecoveryAgent(plainId, { recoveryRunner: "copilot" })).status, 200);
		const copilotRecovery = hookNamed(`${getWorkflow(plainId)!.agentName}-recovery`)!;
		const copilotSandbox = copilotRecovery.sandbox as { image: string; env?: string[] };
		assert.equal(copilotSandbox.image, "target-agent-copilot:latest", "the recovery's default image");
		assert.ok(copilotSandbox.env?.some((e) => e.startsWith("COPILOT_GITHUB_TOKEN=")), "the copilot token variable");
		assert.equal((hookNamed(getWorkflow(plainId)!.agentName)!.sandbox as { image: string }).image, claudeImage, "the workflow's own image stays");

		assert.equal((await patchRecoveryAgent(plainId, { recoveryRunner: "codex" })).status, 200);
		const codexSandbox = hookNamed(`${getWorkflow(plainId)!.agentName}-recovery`)!.sandbox as { image: string; env?: string[] };
		assert.equal(codexSandbox.image, "target-agent-codex:latest");
		assert.ok(!codexSandbox.env?.some((e) => e.startsWith("COPILOT_GITHUB_TOKEN") || e.startsWith("GH_TOKEN")), "the other agent's variables leave");

		const customId = String((await created({ sandbox: "docker", image: "example.test/custom-agent:1" })).id);
		assert.equal((await patchRecoveryAgent(customId, { recoveryRunner: "codex" })).status, 200);
		const kept = hookNamed(`${getWorkflow(customId)!.agentName}-recovery`)!.sandbox as { image: string };
		assert.equal(kept.image, "example.test/custom-agent:1", "a custom image stays");
	} finally {
		if (savedToken === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
		else process.env.COPILOT_GITHUB_TOKEN = savedToken;
	}
});

test("the create route, the clone and PATCH store the recovery agent; a clone with null takes its own agent and drops the recovery model", async () => {
	const codexModel = await enabledModel("codex");
	const made = await created({ recoveryRunner: "codex", recoveryModel: codexModel, recoveryEffort: "low" });
	assert.equal(made.recoveryRunner, "codex", "created with it");
	assert.equal(made.recoveryModel, codexModel);
	assert.equal(made.recoveryEffort, "low");
	const sourceId = String(made.id);

	const inherits = await api("POST", `/api/workflows/${sourceId}/clone`, {});
	assert.equal(inherits.status, 200, JSON.stringify(inherits.json));
	const inheritingClone = inherits.json.workflow as Json;
	assert.equal(inheritingClone.recoveryRunner, "codex", "a clone inherits the recovery agent");
	assert.equal(inheritingClone.recoveryModel, codexModel, "and its model, on the same agent");

	const own = await api("POST", `/api/workflows/${sourceId}/clone`, { recoveryRunner: null });
	assert.equal(own.status, 200, JSON.stringify(own.json));
	const ownClone = own.json.workflow as Json;
	assert.equal(ownClone.recoveryRunner, null, "null takes the clone's own agent");
	assert.equal(ownClone.recoveryModel, null, "the codex model does not follow to claude");
	assert.equal(ownClone.recoveryEffort, null, "nor the level");

	const patched = await patchRecoveryAgent(sourceId, { recoveryRunner: null });
	assert.equal(patched.status, 200, JSON.stringify(patched.json));
	assert.equal(getWorkflow(sourceId)!.recoveryRunner, null, "PATCH stores null: the workflow's agent");
	assert.equal(getWorkflow(sourceId)!.recoveryModel, null, "and with it the recovery's model and effort are the CLI default");
});

test("a recovery model or level of another agent, an unknown or wrong value is a 400 with the create route's message, and changes nothing", async () => {
	const id = String((await created()).id);
	const before = snapshotOf(id);
	// Each message is also pinned by its own text where it is known; every row is compared with the create route's answer.
	const cases: [Json, string | null][] = [
		[{ recoveryRunner: "gemini" }, "invalid recoveryRunner"],
		[{ recoveryRunner: "codex", recoveryModel: "claude-haiku-5-5" }, "recoveryModel: "],
		[{ recoveryRunner: "cursor", recoveryEffort: "high" }, "cursor has no effort levels"],
		[{ recoveryRunner: "codex", recoveryEffort: "turbo" }, null],
		[{ recoveryRunner: "codex", recoveryModel: 7 }, "invalid recoveryModel (expected a model id string)"],
		[{ recoveryModel: "not a model id" }, "invalid recoveryModel id"],
	];
	for (const [body, expected] of cases) {
		const answer = await patchRecoveryAgent(id, body);
		assert.equal(answer.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(answer.json)}`);
		if (expected !== null) assert.match(String(answer.json.error), new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), JSON.stringify(body));
		// The same body on the create route answers with the same text (the recovery's fields of create and PATCH agree).
		const fromCreate = await createError({ ...body });
		assert.equal(String(answer.json.error), fromCreate, `the create route's own message for ${JSON.stringify(body)}`);
		assert.equal(snapshotOf(id), before, `nothing changed for ${JSON.stringify(body)}`);
	}
	assert.equal(getWorkflow(id)!.recoveryRunner, null);
});

test("a clone refuses a model or level of another agent, and a wrong recovery agent, with the create route's message; nothing is created or changed", async () => {
	const sourceId = String((await created()).id);
	const before = snapshotOf(sourceId);
	const workflowsBefore = JSON.stringify(listWorkflows({ archived: "include" }).map((w) => w.id));
	const cases: Json[] = [
		{ runner: "codex", recoveryModel: "claude-haiku-5-5" },
		{ recoveryRunner: "codex", recoveryModel: "claude-haiku-5-5" },
		{ recoveryRunner: "cursor", recoveryEffort: "high" },
		{ recoveryRunner: "codex", recoveryEffort: "turbo" },
		{ runner: "cursor", recoveryEffort: "high" },
		{ recoveryRunner: "gemini" },
	];
	for (const body of cases) {
		const clone = await api("POST", `/api/workflows/${sourceId}/clone`, body);
		assert.equal(clone.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(clone.json)}`);
		// The same values on the create route answer with the same text (the clone's recovery fields and create's agree).
		const fromCreate = await createError({ ...body });
		assert.equal(String(clone.json.error), fromCreate, `the create route's own message for ${JSON.stringify(body)}`);
		assert.equal(snapshotOf(sourceId), before, `the source is unchanged for ${JSON.stringify(body)}`);
		assert.equal(
			JSON.stringify(listWorkflows({ archived: "include" }).map((w) => w.id)),
			workflowsBefore,
			`no clone was created for ${JSON.stringify(body)}`,
		);
	}
});

test("a recovery agent without client.workflows.manage is a 403, and changes nothing", async () => {
	const id = String((await created()).id);
	const before = snapshotOf(id);
	grant(["client.read", "client.workflows.steps.edit", "client.workflows.execute"]);
	const answer = await patchRecoveryAgent(id, { recoveryRunner: "codex" });
	assert.equal(answer.status, 403, JSON.stringify(answer.json));
	assert.equal(answer.json.permission, "client.workflows.manage");
	deleteDeviceLink();
	assert.equal(snapshotOf(id), before, "nothing changed");
});

// --- a change of the workflow's agent and the recovery's agent ---------------------------------------

test("a change of the workflow's agent without a recovery agent of its own: the recovery's model and effort become the request's, or null", async () => {
	const codexModel = await enabledModel("codex");
	const id = String((await created({ recoveryModel: null })).id);
	const answer = await patchAgent(id, { runner: "codex", model: codexModel, effort: "low", recoveryModel: codexModel, recoveryEffort: "low" });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.equal(answer.json.applied, true);
	const after = getWorkflow(id)!;
	assert.equal(after.recoveryModel, codexModel, "the request's recovery model");
	assert.equal(after.recoveryEffort, "low", "the request's recovery effort");
	const recovery = hookNamed(`${after.agentName}-recovery`)!;
	assert.deepEqual(recovery.consumers, ["spawn:codex"], "the recovery follows the workflow's agent");
	assert.equal(recovery.model, codexModel);
	assert.equal(recovery.effort, "low");

	const second = String((await created({ recoveryModel: null })).id);
	assert.equal((await patchAgent(second, { runner: "codex", model: codexModel, effort: "low" })).json.applied, true);
	assert.equal(getWorkflow(second)!.recoveryModel, null, "no recovery model in the request: null");
	assert.equal(getWorkflow(second)!.recoveryEffort, null, "and no level");
});

test("a change of the workflow's agent keeps the recovery agent's model and effort when the recovery has an agent of its own", async () => {
	const claudeModel = await enabledModel("claude");
	const codexModel = await enabledModel("codex");
	const id = String((await created()).id);
	const own = await patchRecoveryAgent(id, { recoveryRunner: "claude", recoveryModel: claudeModel, recoveryEffort: "high" });
	assert.equal(own.status, 200, JSON.stringify(own.json));
	const answer = await patchAgent(id, { runner: "codex", model: codexModel, effort: "low", recoveryModel: codexModel, recoveryEffort: "low" });
	assert.equal(answer.json.applied, true);
	const after = getWorkflow(id)!;
	assert.equal(after.recoveryRunner, "claude", "the recovery keeps its agent");
	assert.equal(after.recoveryModel, claudeModel, "and its model: the request's recovery model is not read");
	assert.equal(after.recoveryEffort, "high", "and its level");
	const recovery = hookNamed(`${after.agentName}-recovery`)!;
	assert.deepEqual(recovery.consumers, ["spawn:claude"], "the recovery still runs claude");
	assert.equal(recovery.model, claudeModel);
	assert.equal(recovery.effort, "high");
	assert.equal(hookRuntime(after.hookUrl).harness, "codex", "the workflow itself changed");
});

test("a Failure recovery running is not touched: its agent is refused with 409 recovering, and its hook stays the same", async () => {
	const id = String((await created()).id);
	const { recoveryHook, recoveryId } = await recoveryRunFor(id);
	const hookBefore = JSON.stringify(hookNamed(recoveryHook));
	const answer = await patchRecoveryAgent(id, { recoveryRunner: "codex" });
	assert.equal(answer.status, 409, JSON.stringify(answer.json));
	assert.equal(answer.json.error, "recovering");
	assert.equal(JSON.stringify(hookNamed(recoveryHook)), hookBefore, "the recovery's hook is the same");
	assert.equal(getWorkflow(id)!.recoveryRunner, null, "and the recovery agent is not stored");
	await onRecoveryResult(recoveryId, { ok: true, result: "nothing to change" }, log);
});

// --- B6: who ran what ----------------------------------------------------------------------------

test("ranWith is null before the first run, then the agent, model and effort of the last run: a task step, a standalone step with its own agent, a command step's branch agent", async () => {
	const codexModel = await enabledModel("codex");
	const id = String((await created({ effort: "high" })).id);
	const task = addStep(id, "QA- a task step");
	assert.equal(getStep(task.id)!.ranWith, null, "null before its first run");

	await startWorkflow(id, cfg, log, [task.id]);
	await until(() => requestsOf(id).length === 1, "the task step");
	await onStepResult(task.id, { ok: true, result: "one", sessionId: "sess-task" }, cfg, log);
	assert.deepEqual(getStep(task.id)!.ranWith, { runner: "claude", model: null, effort: "high" }, "the agent, model and effort of its run");

	const standalone = addStep(id, "QA- a standalone step on its own agent", { kind: "standalone", useSubagent: false, maxRetries: 0 });
	updateStepStandalone(standalone.id, {
		standaloneRunner: "codex",
		standaloneModel: codexModel,
		standalonePermissionMode: null,
		standaloneSandbox: null,
		standaloneEffort: "low",
	});
	await runStep(id, standalone.id, cfg, log);
	await until(() => brokerRequests.some((r) => r.name.endsWith(standalone.id.slice(0, 8))), "the standalone run");
	await onStepResult(standalone.id, { ok: true, result: "two", sessionId: "sess-standalone" }, cfg, log);
	assert.deepEqual(getStep(standalone.id)!.ranWith, { runner: "codex", model: codexModel, effort: "low" }, "its own agent");

	const pipeline = insertPipeline({ source: "name: ok\nsteps:\n  - name: Ok\n    run: echo ok\n", approve: true });
	const command = addStep(id, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {}, onSuccessTask: "Write the notes." });
	assert.equal(getStep(command.id)!.ranWith, null, "a command step with no run yet");
	await runStep(id, command.id, cfg, log);
	await until(() => requestsOf(id).some((r) => r.input.includes("Write the notes.")), "the branch agent");
	assert.deepEqual(getStep(command.id)!.ranWith, { runner: "claude", model: null, effort: "high" }, "the branch agent's run");
	await onStepResult(command.id, { ok: true, result: "notes", sessionId: "sess-command" }, cfg, log);
});

test("after a change of agent, a step's conversation, the workflow's session-info and tokens, and its transcript's compaction are read with the agent that ran them", async () => {
	const id = String((await created({ effort: "high" })).id);
	const step = addStep(id, "QA- the step that ran on claude");
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the step");
	await onStepResult(step.id, { ok: true, result: "one", sessionId: "sess-read-claude" }, cfg, log);
	const codexModel = await enabledModel("codex");
	const change = await patchAgent(id, { runner: "codex", model: codexModel, effort: "low" });
	assert.equal(change.json.applied, true, "at rest: applied");
	const workflow = getWorkflow(id)!;
	assert.equal(workflow.lastSessionId, null, "the new agent has no conversation yet");
	assert.equal(hookRuntime(workflow.hookUrl).harness, "codex");

	const conversation = await api("GET", `/api/workflows/${id}/steps/${step.id}/conversation`);
	assert.equal(conversation.status, 200, JSON.stringify(conversation.json));
	assert.equal(conversation.json.sessionId, "sess-read-claude");
	assert.equal(conversation.json.harness, "claude", "the step's conversation is read with the agent that ran it");

	const info = await api("GET", `/api/workflows/${id}/session-info`);
	assert.equal(info.status, 200, JSON.stringify(info.json));
	assert.equal(info.json.sessionId, "sess-read-claude", "the workflow's latest conversation is the claude one");
	assert.equal(info.json.harness, "claude", "and session-info names its agent");

	const tokens = resolveTokens(id);
	assert.ok(!("error" in tokens), JSON.stringify(tokens));
	assert.equal((tokens as { harness: string | null }).harness, "claude", "the tokens CLI reads it with claude");

	assert.equal(conversationRuntimeOf(getStep(step.id)!, getWorkflow(id)!).harness, "claude");
	assert.equal(mainConversationOf(getWorkflow(id)!).runtime.harness, "claude");

	// The compaction of that conversation is read with claude: its transcript is claude's, under the workdir's project.
	const transcriptDir = claudeProjectDir(hookRuntime(workflow.hookUrl).workdir!);
	fs.mkdirSync(transcriptDir, { recursive: true });
	const at = "2026-12-29T10:00:00.000Z";
	fs.writeFileSync(
		path.join(transcriptDir, "sess-read-claude.jsonl"),
		`${JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: at, compactMetadata: { trigger: "auto" } })}\n`,
	);
	// The session-info route observes the compaction of the session's agent. The workflow's hook is codex, so a route that
	// read with the hook's agent would look for a codex transcript and find nothing: finding the boundary shows it used claude.
	const observedByRoute = await api("GET", `/api/workflows/${id}/session-info`);
	assert.equal(observedByRoute.json.lastCompactionAt, at, "session-info finds the boundary in claude's transcript");
	assert.equal(getWorkflow(id)!.lastCompactionAt, at, "and records it on the workflow");

	// The progress watchdog reads the step's transcript with claude too: a claude transcript is the signal, not a run log.
	const signal = probeStepProgress(getWorkflow(id)!, getStep(step.id)!, cfg, true);
	assert.equal(signal?.kind, "transcript", "the progress of the step is read from claude's transcript");
});

test("steps that ran before this version get the previous agent when the agent changes; a step that never ran gets none", async () => {
	const id = String((await created({ effort: "high" })).id);
	const ran = addStep(id, "QA- a step from before the record");
	const pending = addStep(id, "QA- a step that never ran");
	await startWorkflow(id, cfg, log, [ran.id]);
	await until(() => requestsOf(id).length === 1, "the step");
	await onStepResult(ran.id, { ok: true, result: "one", sessionId: "sess-legacy" }, cfg, log);
	// A run written by a hub before the record existed: the column is empty.
	open().prepare("UPDATE steps SET ran_with = NULL WHERE id = ?").run(ran.id);
	assert.equal(getStep(ran.id)!.ranWith, null);

	const codexModel = await enabledModel("codex");
	const answer = await patchAgent(id, { runner: "codex", model: codexModel, effort: "low" });
	assert.equal(answer.json.applied, true);
	assert.deepEqual(getStep(ran.id)!.ranWith, { runner: "claude", model: null, effort: "high" }, "the previous agent, with the hook's model and effort");
	assert.equal(getStep(pending.id)!.ranWith, null, "a step that never ran has none");
});

test("the quota gate checks a recovery with its own agent: its runtime is the recovery's CLI and model", async () => {
	const codexModel = await enabledModel("codex");
	const id = String((await created()).id);
	await patchRecoveryAgent(id, { recoveryRunner: "codex", recoveryModel: codexModel, recoveryEffort: "low" });
	const { recoveryHook, recoveryId } = await recoveryRunFor(id);
	const { recoveryRuntime } = await import("./standalone.ts");
	const launch = recoveryRuntime(getWorkflow(id)!);
	assert.equal(launch.runner, "codex", "the quota gate checks the recovery's agent");
	assert.equal(launch.model, codexModel);
	assert.equal(brokerRequests.find((r) => r.name === recoveryHook)!.runner, "codex");
	await onRecoveryResult(recoveryId, { ok: true, result: "nothing to change" }, log);
});

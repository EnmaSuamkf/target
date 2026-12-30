/**
 * Changing a workflow's agent in the middle of the process (contract B1 and B2): the routes, the storage of the
 * pending change, and the function that applies it.
 *
 * - At rest (draft, completed, failed, paused by the operator, waiting for a manual review) the change is applied
 *   at once; the next step runs once, in a new session, with the new agent, model and effort; the old agent is
 *   not called again.
 * - With work in flight (a step running, its judge, a waiting retry, a pipeline, a command step's branch agent, a
 *   Failure recovery) the answer is `applied: false` with the workflow's `agentChange`; the work ends with the old
 *   agent, its judge and its retries included; the next launch uses the new one.
 * - A second PATCH replaces the first; DELETE cancels it, and is a 409 `no_agent_change` when none is pending.
 * - A pending change survives a restart and is applied once: the restart is a real process exit and a new process
 *   (fixtures/agent-change-restart.ts), with the database and the hooks file kept between them.
 * - A quota wait of each kind (first attempt, retry, judge, recovery) ends and goes on once with the new agent.
 * - A paused workflow and a paused Target stay paused and use the new agent when resumed.
 * - Every refusal is a 400 with the create route's own message, and changes nothing; the current agent is a 400;
 *   without client.workflows.manage it is a 403. In docker the default image and the token variable follow the
 *   agent, and a custom image stays.
 *
 * Hermetic like the other engine suites: a throwaway HOME, TARGET_HOME and AWB_HOME, a fake awb broker on a random
 * port that records every request with the agent, model and effort its hook names when it is called (read from
 * hooks.json, as the real broker re-reads it), and the hub's HTTP server on another one. The tests play the agent
 * through `onStepResult`, `onRecoveryResult` and the command steps' own results.
 */
import * as assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-agent-change-"));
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
	/** The hook's name: the workflow's agent name, or its Failure recovery's `<agentName>-recovery`. */
	name: string;
	/** The agent, model and effort the hook named when the broker was called. */
	runner: string | null;
	model: string | null;
	effort: string | null;
	/** The session the run resumes (the `sessionid` header), or null for a new conversation. */
	session: string | null;
	input: string;
}
const brokerRequests: BrokerRequest[] = [];
/** While `on`, the broker takes each dispatch and answers it only when released: a launch under way, as a running broker is. */
const brokerHold = { on: false, pending: [] as http.ServerResponse[] };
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
		if (brokerHold.on) {
			brokerHold.pending.push(res);
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(hooksFile, JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const { getContextStep, getRecovery, getStep, getWorkflow, listRecoveries, listSteps, open } = await import("./db.ts");
const { DEFAULT_SANDBOX_IMAGES, _impl: awbImpl, hookRuntime, refreshAvailableRunners, refreshDockerAvailable } = await import("./awb.ts");
const { readRuntimeOf } = await import("./standalone.ts");
const { failedAttemptOf } = await import("./failed-attempt.ts");
const { getActiveQuotaWait, insertQuotaWait } = await import("./quota-wait.ts");
const { exitingWith, missingBinary } = await import("./awb-probe-fakes.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { _quotaLaunchImpl } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-gate.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const {
	addStep,
	continueStep,
	createWorkflow,
	forceWorkflowStatus,
	onRecoveryResult,
	onStepResult,
	resumeWorkflow,
	runStep,
	setQuotaWaitRuntime,
	settleAgentChange,
	settlePendingAgentChanges,
	startTargetRelease,
	startWorkflow,
} = await import("./workflow.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");
const { createTarget, heldOperationsOfStep, holdOperation, setTargetPlanner } = await import("./targets-store.ts");
const { pauseTarget } = await import("./target-pause.ts");
const { resumeTarget } = await import("./target-resume.ts");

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

// Only the fake broker answers; no quota reading is taken unless a test asks for one.
const restoreRead = _quotaLaunchImpl.read;
test.after(() => {
	_quotaLaunchImpl.read = restoreRead;
	setQuotaWaitRuntime(null);
	server.close();
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

afterEach(() => {
	_quotaLaunchImpl.read = restoreRead;
	saveQuotaSettings({ enabled: false });
	setQuotaWaitRuntime(null);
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

/** Creates a workflow through the API and returns its public JSON. */
async function created(body: Json = {}): Promise<Json> {
	const { status, json } = await api("POST", "/api/workflows", {
		name: `QA- agent change ${++seq}`,
		workdir: freshWorkdir(),
		runner: "claude",
		effort: "high",
		...body,
	});
	assert.equal(status, 200, JSON.stringify(json));
	return json.workflow as Json;
}

/** The message the create route answers for these values: a refused create (400), with nothing created. */
async function createRefusal(body: Json): Promise<Json> {
	const { status, json } = await api("POST", "/api/workflows", { name: `QA- refusal ${++seq}`, workdir: freshWorkdir(), runner: "claude", ...body });
	assert.equal(status, 400, `the create route refuses ${JSON.stringify(body)}: ${JSON.stringify(json)}`);
	return json;
}

/** Waits until `check` holds (the engine launches work asynchronously). */
async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!check()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** The broker's requests of one workflow, in order. */
function requestsOf(workflowId: string): BrokerRequest[] {
	const name = getWorkflow(workflowId)!.agentName;
	return brokerRequests.filter((r) => r.name === name);
}

/** Asserts that the first dispatch after `since` ran on the new agent, model and effort, in a new conversation, and that the old agent was not called after `since`. */
function assertNextRunOnNewAgent(workflowId: string, since: number, model: string | null, effort: string | null): void {
	const name = getWorkflow(workflowId)!.agentName;
	const after = brokerRequests.slice(since).filter((r) => r.name === name);
	assert.ok(after.length >= 1, "a step ran after the change");
	const first = after[0]!;
	assert.equal(first.runner, "codex", "the step runs with the new agent");
	assert.equal(first.model, model, "with the new model");
	assert.equal(first.effort, effort, "and the new effort");
	assert.equal(first.session, null, "in a new conversation");
	assert.ok(
		after.every((r) => r.runner === "codex"),
		"the old agent is not called again",
	);
}

async function patchAgent(id: string, body: Json, headers?: Record<string, string>) {
	return api("PATCH", `/api/workflows/${id}/agent`, body, headers);
}

/** The first model the hub has enabled for `runner` (Settings' default: everything known is enabled). */
async function enabledModel(runner: string): Promise<string> {
	const { json } = await api("GET", "/api/runners?models=1");
	const found = (json.runners as { id: string; models: { id: string }[] }[]).find((r) => r.id === runner);
	const id = found?.models[0]?.id;
	assert.ok(id, `${runner} has an enabled model`);
	return id;
}

const SENTINEL_JUDGE_OK = JSON.stringify({ ok: true, reason: "" });

// --- at rest ------------------------------------------------------------------------------

test("at rest on a draft, the change is applied at once; the next step runs once on the new agent, model and effort, in a new session", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const since = brokerRequests.length;
	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.equal(answer.json.applied, true);
	assert.equal((answer.json.workflow as Json).agentChange, null);
	const runtime = hookRuntime(getWorkflow(id)!.hookUrl);
	assert.equal(runtime.harness, "codex");
	assert.equal(runtime.model, model);
	assert.equal(runtime.effort, "low");

	const step = addStep(id, "QA- first step under codex");
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the first dispatch");
	assertNextRunOnNewAgent(id, since, model, "low");
});

test("at rest on a completed workflow, the change is applied and the next step runs on the new agent; the old agent is not called again", async () => {
	const id = String((await created()).id);
	const first = addStep(id, "QA- step one");
	await startWorkflow(id, cfg, log, [first.id]);
	await until(() => requestsOf(id).length === 1, "step one");
	await onStepResult(first.id, { ok: true, result: "one", sessionId: "sess-claude-1" }, cfg, log);
	assert.equal(getWorkflow(id)!.status, "completed");

	const model = await enabledModel("codex");
	const since = brokerRequests.length;
	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.json.applied, true);
	const after = getWorkflow(id)!;
	assert.equal(after.lastSessionId, null, "the old conversation ends with the change");
	assert.equal(after.handoffFrom, "claude", "a handoff is due from the agent that worked");

	const second = addStep(id, "QA- step two");
	await runStep(id, second.id, cfg, log);
	await until(() => requestsOf(id).length === 2, "step two");
	assertNextRunOnNewAgent(id, since, model, "low");
	assert.equal(requestsOf(id).filter((r) => r.runner === "claude").length, 1, "claude is not called again");
});

test("at rest on a failed workflow, the change is applied at once and the next step runs on the new agent", async () => {
	const id = String((await created()).id);
	const judged = addStep(id, "QA- a judged step", { acceptanceCriteria: "the answer says yes", maxRetries: 0 });
	const next = addStep(id, "QA- the step after the failure");
	await startWorkflow(id, cfg, log, [judged.id]);
	await until(() => requestsOf(id).length === 1, "the step");
	await onStepResult(judged.id, { ok: true, result: "no", sessionId: "sess-f" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	await onStepResult(judged.id, { ok: true, result: JSON.stringify({ ok: false, reason: "no" }), sessionId: "sess-f" }, cfg, log);
	await until(() => getWorkflow(id)!.status === "failed", "the failure");
	assert.equal(getWorkflow(id)!.status, "failed");

	const model = await enabledModel("codex");
	const since = brokerRequests.length;
	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.json.applied, true);
	await runStep(id, next.id, cfg, log);
	await until(() => brokerRequests.slice(since).some((r) => r.name === getWorkflow(id)!.agentName), "the next step");
	assertNextRunOnNewAgent(id, since, model, "low");
});

test("at rest on a workflow the operator paused, the change is applied; the resumed step runs on the new agent", async () => {
	const id = String((await created()).id);
	const step = addStep(id, "QA- a step to resume");
	forceWorkflowStatus(id, "paused", log);
	const model = await enabledModel("codex");
	const since = brokerRequests.length;
	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.json.applied, true);
	assert.equal(getWorkflow(id)!.status, "paused", "a paused workflow stays paused");
	assert.equal(requestsOf(id).length, 0, "nothing ran while paused");
	await resumeWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the resumed step");
	assertNextRunOnNewAgent(id, since, model, "low");
});

test("at rest on a workflow waiting for its manual review, the change is applied; the continued next step runs on the new agent", async () => {
	const id = String((await created()).id);
	const review = addStep(id, "QA- a step held for review", { manualReview: true });
	const next = addStep(id, "QA- the step after the review");
	await startWorkflow(id, cfg, log, [review.id, next.id]);
	await until(() => requestsOf(id).length === 1, "the reviewed step");
	await onStepResult(review.id, { ok: true, result: "reviewed", sessionId: "sess-review" }, cfg, log);
	assert.equal(getWorkflow(id)!.status, "waiting", "held at its manual review");

	const model = await enabledModel("codex");
	const since = brokerRequests.length;
	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.json.applied, true);
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex");
	await continueStep(id, review.id, cfg, log);
	await until(() => requestsOf(id).length === 2, "the next step");
	assertNextRunOnNewAgent(id, since, model, "low");
});

// --- with work in flight -------------------------------------------------------------------

test("with a step running, the change waits; the judge and the retry run on the old agent, and the next step runs on the new one", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const judged = addStep(id, "QA- a judged step", { acceptanceCriteria: "the answer says one", maxRetries: 1 });
	const next = addStep(id, "QA- the next step");
	await startWorkflow(id, cfg, log, [judged.id, next.id]);
	await until(() => requestsOf(id).length === 1, "the step's run");

	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.equal(answer.json.applied, false);
	assert.notEqual((answer.json.workflow as Json).agentChange, null);
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude", "nothing is cut: the hook still names claude");

	await onStepResult(judged.id, { ok: true, result: "one", sessionId: "sess-claude-1" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	assert.equal(requestsOf(id)[1]!.runner, "claude");
	assert.equal(requestsOf(id)[1]!.session, "sess-claude-1", "the judge resumes the run it grades");
	assert.equal(getWorkflow(id)!.agentChange?.runner, "codex", "still pending while the judge runs");

	await onStepResult(judged.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not one" }), sessionId: "sess-claude-1" }, cfg, log);
	await until(() => requestsOf(id).length === 3, "the retry");
	assert.equal(requestsOf(id)[2]!.runner, "claude");
	await onStepResult(judged.id, { ok: true, result: "one again", sessionId: "sess-claude-1" }, cfg, log);
	await until(() => requestsOf(id).length === 4, "the second judge");
	assert.ok(requestsOf(id).slice(1).every((r) => r.runner === "claude"), "the judge and the retry ran on the old agent");
	// The last verdict ends the step: from here on, only the next launch is after the mark.
	const since = brokerRequests.length;
	await onStepResult(judged.id, { ok: true, result: SENTINEL_JUDGE_OK, sessionId: "sess-claude-1" }, cfg, log);

	await until(() => requestsOf(id).length === 5, "the next step");
	assertNextRunOnNewAgent(id, since, model, "low");
	assert.equal(getWorkflow(id)!.agentChange, null, "the change is gone once applied");
	assert.equal(getWorkflow(id)!.handoffFrom, "claude");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).effort, "low");
});

test("a retry waiting for its interval holds the change until the retry has ended; the next step runs on the new agent", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const judged = addStep(id, "QA- a step with a slow retry", { acceptanceCriteria: "the answer says two", maxRetries: 1, retryIntervalSeconds: 1 });
	const next = addStep(id, "QA- the step after the retry");
	await startWorkflow(id, cfg, log, [judged.id, next.id]);
	await until(() => requestsOf(id).length === 1, "the run");
	await onStepResult(judged.id, { ok: true, result: "one", sessionId: "sess-r" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	await onStepResult(judged.id, { ok: true, result: JSON.stringify({ ok: false, reason: "wait" }), sessionId: "sess-r" }, cfg, log);
	// The retry waits its second: the change asked now is not applied.
	assert.equal((await patchAgent(id, { runner: "codex", model, effort: "low" })).json.applied, false);
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude");
	await until(() => requestsOf(id).length === 3, "the retry after its interval");
	assert.equal(requestsOf(id)[2]!.runner, "claude", "the retry runs with the old agent");
	await onStepResult(judged.id, { ok: true, result: "two", sessionId: "sess-r" }, cfg, log);
	await until(() => requestsOf(id).length === 4, "the judge of the retry");
	assert.equal(requestsOf(id)[3]!.runner, "claude", "the judge of the retry runs with the old agent");
	const since = brokerRequests.length;
	await onStepResult(judged.id, { ok: true, result: SENTINEL_JUDGE_OK, sessionId: "sess-r" }, cfg, log);
	await until(() => requestsOf(id).length === 5, "the next step");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex", "applied when the step is done");
	assertNextRunOnNewAgent(id, since, model, "low");
});

test("a pipeline in flight holds the change until the pipeline's step has ended; the next step runs on the new agent", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const gate = path.join(tmpHome, `gate-${++seq}`);
	const pipeline = insertPipeline({
		source: `name: gated\nsteps:\n  - name: Gate\n    run: "until [ -f ${gate} ]; do sleep 0.05; done; echo gated"\n`,
		approve: true,
	});
	const command = addStep(id, "", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {} });
	const next = addStep(id, "QA- the agent step after the pipeline");
	await startWorkflow(id, cfg, log, [command.id, next.id]);
	await until(() => getStep(command.id)?.status === "running", "the pipeline in flight");
	assert.equal(requestsOf(id).length, 0, "the pipeline runs in this hub: no agent has been called");

	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.equal(answer.json.applied, false, "a pipeline in flight holds the change");
	assert.equal((answer.json.workflow as Json).agentChange !== null, true);
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude");
	const since = brokerRequests.length;

	fs.writeFileSync(gate, "go");
	await until(() => requestsOf(id).length === 1, "the next step");
	assert.equal(getStep(command.id)!.status, "done", "the pipeline ended");
	assertNextRunOnNewAgent(id, since, model, "low");
	assert.equal(getWorkflow(id)!.agentChange, null);
});

test("a command step's branch agent in flight holds the change; its answer ends the step, and the next step runs on the new agent", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const pipeline = insertPipeline({ source: "name: ok\nsteps:\n  - name: Ok\n    run: echo ok\n", approve: true });
	const command = addStep(id, "", {
		kind: "command",
		pipelineId: pipeline.id,
		pipelineInputs: {},
		onSuccessTask: "Write the notes.",
	});
	const next = addStep(id, "QA- the agent step after the branch");
	await startWorkflow(id, cfg, log, [command.id, next.id]);
	await until(() => requestsOf(id).length === 1 && getStep(command.id)?.phase === "on_success", "the branch agent in flight");
	assert.equal(requestsOf(id)[0]!.runner, "claude", "the branch agent runs on the old agent");

	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.json.applied, false, "a branch agent in flight holds the change");
	const since = brokerRequests.length;

	await onStepResult(command.id, { ok: true, result: "Notes written.", sessionId: "sess-branch" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the next step");
	assert.equal(getStep(command.id)!.status, "done");
	assertNextRunOnNewAgent(id, since, model, "low");
});

test("a Failure recovery in flight holds the change; its end applies it, and the next step runs on the new agent", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const step = addStep(id, "QA- a step that fails its judge", { acceptanceCriteria: "the answer says six", maxRetries: 0, recoverOnFailure: true });
	const next = addStep(id, "QA- the step after the recovery");
	await startWorkflow(id, cfg, log, [step.id, next.id]);
	await until(() => requestsOf(id).length === 1, "the step");
	await onStepResult(step.id, { ok: true, result: "five", sessionId: "sess-rec" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not six" }), sessionId: "sess-rec" }, cfg, log);

	const recoveryHook = `${getWorkflow(id)!.agentName}-recovery`;
	await until(() => brokerRequests.some((r) => r.name === recoveryHook), "the recovery run");
	assert.equal(brokerRequests.find((r) => r.name === recoveryHook)!.runner, "claude", "the recovery runs on the old agent");
	await until(() => getWorkflow(id)!.status === "recovering", "the recovery in flight");
	const recovery = listRecoveries(id).find((r) => r.status === "running")!;
	assert.ok(recovery, "a recovery is running");

	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.json.applied, false, "a Failure recovery in flight holds the change");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude");
	const since = brokerRequests.length;

	// The recovery's run ends without relaunching the workflow: it gives up, the workflow fails, the change applies.
	await onRecoveryResult(recovery.id, { ok: true, result: "nothing to change" }, log);
	assert.equal(getRecovery(recovery.id)!.status, "gave_up");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex", "applied when the recovery ended");
	assert.equal(getWorkflow(id)!.agentChange, null);

	await runStep(id, next.id, cfg, log);
	await until(() => brokerRequests.slice(since).some((r) => r.name === getWorkflow(id)!.agentName), "the next step");
	assertNextRunOnNewAgent(id, since, model, "low");
});

test("a second PATCH replaces the pending change; DELETE cancels it, and is a 409 no_agent_change when none is pending", async () => {
	const id = String((await created()).id);
	const judged = addStep(id, "QA- a step in flight");
	await startWorkflow(id, cfg, log, [judged.id]);
	await until(() => requestsOf(id).length === 1, "the run");

	assert.equal((await patchAgent(id, { runner: "codex" })).json.applied, false);
	const replaced = await patchAgent(id, { runner: "copilot", effort: "medium" });
	assert.equal(replaced.json.applied, false);
	const pending = (replaced.json.workflow as Json).agentChange as Json;
	assert.equal(pending.runner, "copilot", "the second PATCH wins");
	assert.equal(pending.effort, "medium");
	assert.equal(typeof pending.requestedAt, "string");

	const cancelled = await api("DELETE", `/api/workflows/${id}/agent`);
	assert.equal(cancelled.status, 200);
	assert.equal((cancelled.json.workflow as Json).agentChange, null);
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude", "a cancelled change changes nothing");

	const none = await api("DELETE", `/api/workflows/${id}/agent`);
	assert.equal(none.status, 409);
	assert.equal(none.json.error, "no_agent_change");

	await onStepResult(judged.id, { ok: true, result: "done", sessionId: "sess-1" }, cfg, log);
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude");
	assert.equal(getWorkflow(id)!.status, "completed");
});

// --- a restart: real processes ------------------------------------------------------------

const execFileAsync = promisify(execFile);
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "agent-change-restart.ts");

/** One life of the hub: a process that runs the fixture with `phase`, against the same homes, and returns its RESULT line. */
async function hubLife(phase: string, input: Json = {}): Promise<Json> {
	const { stdout } = await execFileAsync(process.execPath, [fixture, phase, JSON.stringify(input)], {
		env: process.env,
		timeout: 60_000,
	});
	const line = stdout.split("\n").reverse().find((l) => l.startsWith("RESULT "));
	assert.ok(line, `the ${phase} life printed its result: ${stdout}`);
	return JSON.parse(line.slice("RESULT ".length)) as Json;
}

const isAgentChangeLine = (message: unknown) => /agent changed from /.test(String(message));

test("a change whose step ended while no hub ran is applied at the next boot, once, before anything launches", async () => {
	const model = await enabledModel("codex");
	const start = await hubLife("start", { workdir: freshWorkdir(), model, effort: "low" });
	const workflowId = String(start.workflowId);
	const stepId = String(start.stepId);
	assert.equal(start.applied, false);
	// The step ends while no hub runs: its row is settled, and nothing else happens until the next boot.
	open().prepare("UPDATE steps SET status = 'done' WHERE id = ?").run(stepId);
	const boot = await hubLife("boot", { workflowId, stepId });
	assert.equal((boot.state as Json).runner, "codex", "applied by the boot");
	assert.equal((boot.state as Json).agentChange, null);
	assert.equal((boot.state as Json).model, model);
	assert.equal((boot.log as string[]).filter(isAgentChangeLine).length, 1, "applied once");
	const again = await hubLife("boot", { workflowId, stepId });
	assert.equal((again.log as string[]).filter(isAgentChangeLine).length, 0, "the next boot applies nothing");
	assert.equal(requestsOf(workflowId).filter((r) => r.runner === "claude").length, 1, "the old agent ran the one step");
});

test("a pending change survives a restart and is applied once: the boot keeps it while the step runs; the next life applies it when the step ends", async () => {
	const model = await enabledModel("codex");
	const start = await hubLife("start", { workdir: freshWorkdir(), model, effort: "low" });
	const workflowId = String(start.workflowId);
	const stepId = String(start.stepId);
	assert.equal(start.applied, false, "the change waited for the step the first life started");
	assert.equal(requestsOf(workflowId).length, 1, "the first life dispatched the step on claude");
	assert.equal(requestsOf(workflowId)[0]!.runner, "claude");

	// The process exits with the step in flight. The next life boots: the change is still there, nothing applied.
	const boot = await hubLife("boot", { workflowId, stepId });
	assert.equal((boot.state as Json).agentChange !== null, true, "the change survives the restart");
	assert.equal(((boot.state as Json).agentChange as Json).runner, "codex");
	assert.equal((boot.state as Json).runner, "claude", "not applied while its step is in flight");
	assert.equal((boot.log as string[]).filter(isAgentChangeLine).length, 0);

	// The step ends in another life: the change is applied once, at the end.
	const finish = await hubLife("finish", { workflowId, stepId });
	assert.equal((finish.state as Json).runner, "codex");
	assert.equal((finish.state as Json).agentChange, null);
	assert.equal((finish.state as Json).model, model);
	assert.equal((finish.state as Json).effort, "low");
	assert.equal((finish.log as string[]).filter(isAgentChangeLine).length, 1, "applied once");

	// A further restart finds nothing to apply.
	const again = await hubLife("boot", { workflowId, stepId });
	assert.equal((again.state as Json).runner, "codex");
	assert.equal((again.log as string[]).filter(isAgentChangeLine).length, 0, "the next restart applies nothing");
	assert.equal(requestsOf(workflowId).filter((r) => r.runner === "claude").length, 1, "the old agent ran the one step and nothing after");
});

// --- at-rest settle, in one process ----------------------------------------------------------

test("settlePendingAgentChanges applies a change whose step has ended while the hub was down, and only once", async () => {
	const id = String((await created()).id);
	const step = addStep(id, "QA- a step that ends while no hub runs");
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the run");
	assert.equal((await patchAgent(id, { runner: "codex", effort: "low" })).json.applied, false);
	open().prepare("UPDATE steps SET status = 'done' WHERE id = ?").run(step.id);
	assert.equal(settlePendingAgentChanges(log), 1);
	assert.equal(settlePendingAgentChanges(log), 0, "the second pass finds nothing");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex");
	assert.equal(settleAgentChange(id, log), null);
});

// --- quota waits, one per kind ------------------------------------------------------------

/** Sets the five-hour usage the quota reader answers for each agent, and turns usage protection on. */
function quotaUsage(usage: Record<string, number>): void {
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	_quotaLaunchImpl.read = async (runner) =>
		({
			runner,
			accountKey: "0123456789abcdef0123456789abcdef",
			plan: "max",
			status: "ok",
			reason: null,
			source: "simulated",
			fetchedAt: new Date().toISOString(),
			ageSeconds: 0,
			windows: [{ kind: "five_hour", scope: null, usedPercent: usage[runner]!, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), windowMinutes: 300 }],
		}) as never;
	setQuotaWaitRuntime({ cfg, log });
}

test("a quota wait of a first attempt ends with the change and the step goes on once with the new agent", async () => {
	quotaUsage({ claude: 95, codex: 10 });
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const step = addStep(id, "QA- a first attempt held by quota");
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => getWorkflow(id)!.status === "quota_wait", "the quota wait of the first attempt");
	assert.equal(requestsOf(id).length, 0, "nothing reached the broker");

	const since = brokerRequests.length;
	assert.equal((await patchAgent(id, { runner: "codex", model, effort: "low" })).json.applied, true);
	await until(() => requestsOf(id).length === 1, "the step with the new agent");
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(requestsOf(id).length, 1, "the step goes on once");
	assertNextRunOnNewAgent(id, since, model, "low");
});

test("a quota wait of a retry ends with the change and the retry goes on once with the new agent, with the judge's reason", async () => {
	const usage = { claude: 10, codex: 10 };
	quotaUsage(usage);
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const step = addStep(id, "QA- a retried step", { acceptanceCriteria: "the answer says four", maxRetries: 1 });
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the first attempt");
	await onStepResult(step.id, { ok: true, result: "three", sessionId: "sess-retry" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	// Claude is over its limit when the retry is due.
	usage.claude = 95;
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "reason-four" }), sessionId: "sess-retry" }, cfg, log);
	await until(() => getWorkflow(id)!.status === "quota_wait", "the quota wait of the retry");
	assert.equal(requestsOf(id).length, 2, "the retry is held");

	const since = brokerRequests.length;
	assert.equal((await patchAgent(id, { runner: "codex", model, effort: "low" })).json.applied, true);
	await until(() => requestsOf(id).length === 3, "the retry with the new agent");
	const retry = requestsOf(id)[2]!;
	assertNextRunOnNewAgent(id, since, model, "low");
	assert.match(retry.input, /reason-four/, "the retry carries the judge's reason");
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(requestsOf(id).length, 3, "the retry goes on once");
});

// In every permission mode: a judge that may not read the results folder gets the same preamble, with the step's task in it.
for (const permissions of [{ permissionMode: "auto" }, { permissionMode: "bypassPermissions", acceptBypassRisk: true }]) test(`a quota wait of a judge ends with the change: the judge goes on once with the new agent, in a session of its own, reading the task and the saved result (${permissions.permissionMode})`, async () => {
	const usage = { claude: 10, codex: 10 };
	quotaUsage(usage);
	const id = String((await created(permissions)).id);
	const step = addStep(id, "QA- a judged step held by quota", { acceptanceCriteria: "the answer says three", maxRetries: 0 });
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the run");
	// Claude is over its limit when the judge is due: the judge is deferred.
	usage.claude = 95;
	await onStepResult(step.id, { ok: true, result: "the saved answer", sessionId: "sess-q" }, cfg, log);
	await until(() => getWorkflow(id)!.status === "quota_wait", "the quota wait of the judge");
	assert.equal(requestsOf(id).length, 1, "nothing of the judge reached the broker");

	const since = brokerRequests.length;
	const answer = await patchAgent(id, { runner: "codex" });
	assert.equal(answer.json.applied, true);
	await until(() => requestsOf(id).length === 2, "the judge after the change");
	const judge = requestsOf(id)[1]!;
	assert.equal(judge.runner, "codex");
	assert.equal(judge.session, null, "the judge does not resume the session of the old agent");
	assert.match(judge.input, /ran in another session, so you have not seen it/, "the judge is told that it has not seen the step");
	assert.match(judge.input, /QA- a judged step held by quota/, "the judge reads the step's task");
	assert.match(judge.input, /BEGIN STEP RESULT -----\nthe saved answer\n/, "the judge reads the saved result");
	assert.match(judge.input, /the answer says three/, "the judge reads the criterion");
	assert.ok(brokerRequests.slice(since).every((r) => r.runner === "codex"), "the old agent is not called again");
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(requestsOf(id).length, 2, "the judge goes on once");
	assert.equal(getWorkflow(id)!.agentChange, null);
});

test("a quota wait of a Failure recovery ends with the change and the recovery runs once with the new agent", async () => {
	const usage = { claude: 10, codex: 10 };
	quotaUsage(usage);
	const id = String((await created()).id);
	const step = addStep(id, "QA- a failing step", { acceptanceCriteria: "the answer says five", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the first attempt");
	await onStepResult(step.id, { ok: true, result: "four", sessionId: "sess-rec" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	// Claude is over its limit when the recovery is due.
	usage.claude = 95;
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "reason-five" }), sessionId: "sess-rec" }, cfg, log);
	await until(() => getWorkflow(id)!.status === "quota_wait", "the quota wait of the recovery");
	const recoveryHook = `${getWorkflow(id)!.agentName}-recovery`;
	assert.equal(brokerRequests.filter((r) => r.name === recoveryHook).length, 0, "the recovery is held");

	const since = brokerRequests.length;
	assert.equal((await patchAgent(id, { runner: "codex" })).json.applied, true);
	await until(() => brokerRequests.filter((r) => r.name === recoveryHook).length === 1, "the recovery with the new agent");
	const recovery = brokerRequests.filter((r) => r.name === recoveryHook)[0]!;
	assert.equal(recovery.runner, "codex");
	assert.ok(brokerRequests.slice(since).every((r) => r.runner === "codex"), "the old agent is not called again");
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(brokerRequests.filter((r) => r.name === recoveryHook).length, 1, "the recovery goes on once");
});

// --- Targets and pauses ---------------------------------------------------------------------

test("a paused Target: the change is applied at once, the held launch stays held, and the release launches it with the new agent", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const step = addStep(id, "QA- a step held by its Target's pause");
	const target = createTarget({ name: "QA- agent change target", status: "active" });
	setTargetPlanner(target.id, id);
	pauseTarget(target.id);
	await startWorkflow(id, cfg, log, [step.id]);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(requestsOf(id).length, 0, "the launch is held by the pause");

	const since = brokerRequests.length;
	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.json.applied, true, "a held launch is not in flight: the change applies at once");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex");
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(requestsOf(id).length, 0, "the pause still holds the launch");

	resumeTarget(target.id);
	startTargetRelease(target.id, cfg, log);
	await until(() => requestsOf(id).length === 1, "the released launch");
	assertNextRunOnNewAgent(id, since, model, "low");
});

// --- refusals and permissions ----------------------------------------------------------------

test("every refusal the create route also has is answered with exactly its message, and changes nothing; the current agent is a 400", async () => {
	const id = String((await created({ effort: "high" })).id);
	const before = JSON.stringify(getWorkflow(id));
	const cases: Json[] = [
		// an unknown runner
		{ runner: "gemini" },
		// a model the agent does not have, and malformed ids
		{ runner: "codex", model: "claude-haiku-5-5" },
		{ runner: "codex", model: "bad model id" },
		{ runner: "codex", model: "-codex" },
		// a model that is not a string
		{ runner: "codex", model: 7 },
		// a Failure recovery model: not enabled, malformed, not a string
		{ runner: "codex", recoveryModel: "claude-haiku-5-5" },
		{ runner: "codex", recoveryModel: "bad model id" },
		{ runner: "codex", recoveryModel: "-codex" },
		{ runner: "codex", recoveryModel: 7 },
		// an effort the agent does not have, an effort that is not a string, an agent without levels
		{ runner: "codex", effort: "turbo" },
		{ runner: "codex", effort: 5 },
		{ runner: "cursor", effort: "high" },
		// a Failure recovery effort the agent does not have, and one that is not a string
		{ runner: "codex", recoveryEffort: "turbo" },
		{ runner: "codex", recoveryEffort: true },
	];
	for (const body of cases) {
		const fromCreate = await createRefusal(body);
		const patched = await patchAgent(id, body);
		assert.equal(patched.status, 400, JSON.stringify(body));
		assert.equal(patched.json.error, fromCreate.error, `the create route's message for ${JSON.stringify(body)}`);
	}
	assert.equal(JSON.stringify(getWorkflow(id)), before, "nothing changed");
	assert.equal(getWorkflow(id)!.agentChange, null);

	// The three texts a PATCH must not word differently from the create route, checked against their literal text too.
	const literal: [Json, string][] = [
		[{ runner: "codex", model: 7 }, "invalid model (expected a model id string)"],
		[{ runner: "codex", recoveryModel: 7 }, "invalid recoveryModel (expected a model id string)"],
		[{ runner: "codex", recoveryModel: "bad model id" }, "invalid recoveryModel id"],
	];
	for (const [body, text] of literal) {
		const patched = await patchAgent(id, body);
		assert.equal(patched.json.error, text, JSON.stringify(body));
		assert.equal((await createRefusal(body)).error, text, `the create route says the same for ${JSON.stringify(body)}`);
	}
	assert.equal(JSON.stringify(getWorkflow(id)), before, "still nothing changed");

	const current = await patchAgent(id, { runner: "claude" });
	assert.equal(current.status, 400);
	assert.match(String(current.json.error), /already runs claude: change its model and effort with their own controls/);

	const missing = await patchAgent(id, { model: "claude-haiku-5-5" });
	assert.equal(missing.status, 400);
	assert.match(String(missing.json.error), /runner is required/);
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude");
	assert.equal(JSON.stringify(getWorkflow(id)), before, "still nothing changed");
});

test("docker unavailable: a change to a docker workflow is refused with the create route's own message, and changes nothing", async (t) => {
	const id = String((await created({ sandbox: "docker" })).id);
	const original = awbImpl.spawn;
	t.after(async () => {
		awbImpl.spawn = original;
		await refreshDockerAvailable(true);
	});
	awbImpl.spawn = ((command: string) => (command === "docker" ? missingBinary() : exitingWith(0))) as unknown as typeof awbImpl.spawn;
	await refreshDockerAvailable(true);

	const fromCreate = await createRefusal({ sandbox: "docker" });
	assert.match(String(fromCreate.error), /docker is not available on this host/);
	const before = JSON.stringify(getWorkflow(id));
	const patched = await patchAgent(id, { runner: "codex" });
	assert.equal(patched.status, 400);
	assert.equal(patched.json.error, fromCreate.error);
	assert.equal(JSON.stringify(getWorkflow(id)), before, "nothing changed");
});

test("a runner that is not installed here is refused with the create route's own message, and changes nothing", async (t) => {
	const id = String((await created()).id);
	const original = awbImpl.spawn;
	t.after(async () => {
		awbImpl.spawn = original;
		await refreshAvailableRunners();
	});
	awbImpl.spawn = ((command: string) => (command === "codex" ? missingBinary() : exitingWith(0))) as unknown as typeof awbImpl.spawn;
	await refreshAvailableRunners();

	const fromCreate = await createRefusal({ runner: "codex" });
	assert.match(String(fromCreate.error), /runner 'codex' is not installed on this host/);
	const before = JSON.stringify(getWorkflow(id));
	const patched = await patchAgent(id, { runner: "codex" });
	assert.equal(patched.status, 400);
	assert.equal(patched.json.error, fromCreate.error);
	assert.equal(JSON.stringify(getWorkflow(id)), before, "nothing changed");
});

test("copilot in docker without a GitHub token: the create route's own token answer, and nothing changes", async () => {
	const id = String((await created({ sandbox: "docker" })).id);
	const names = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;
	const saved = names.map((name) => [name, process.env[name]] as const);
	const savedSpawn = awbImpl.spawnSync;
	for (const name of names) delete process.env[name];
	// No `gh` login either: the token lookup finds nothing.
	awbImpl.spawnSync = (() => ({ status: 1, stdout: "", stderr: "" })) as unknown as typeof awbImpl.spawnSync;
	try {
		const fromCreate = await api("POST", "/api/workflows", { name: `QA- token ${++seq}`, workdir: freshWorkdir(), runner: "copilot", sandbox: "docker" });
		assert.equal(fromCreate.status, 400, JSON.stringify(fromCreate.json));
		assert.equal(fromCreate.json.error, "copilot_token_required");
		const before = JSON.stringify(getWorkflow(id));
		const patched = await patchAgent(id, { runner: "copilot" });
		assert.equal(patched.status, 400, JSON.stringify(patched.json));
		assert.equal(patched.json.error, fromCreate.json.error);
		assert.equal(patched.json.message, fromCreate.json.message, "the same message");
		assert.equal(JSON.stringify(getWorkflow(id)), before, "nothing changed");
		assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude");
	} finally {
		awbImpl.spawnSync = savedSpawn;
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("without the operator's token the change is refused as every mutation is, and a device without client.workflows.manage gets a 403", async () => {
	const id = String((await created()).id);
	const anon = await fetch(`${hub}/api/workflows/${id}/agent`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ runner: "codex" }),
	});
	assert.equal(anon.status, 401);

	const ORIGIN = "https://server.example";
	const grant = (permissions: string[]) => {
		deleteDeviceLink();
		beginDeviceLink({ origin: ORIGIN, deviceName: "agent-change-gate" });
		activateDeviceCredential({ deviceId: "dev_agent_change", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
		recordOwnerSnapshot({ id: "owner_agent_change", permissions, granted: { groups: [] } }, "dev_agent_change", ORIGIN);
	};
	try {
		grant(["client.read", "client.workflows.execute"]);
		const patch = await patchAgent(id, { runner: "codex" });
		assert.equal(patch.status, 403);
		assert.equal(patch.json.permission, "client.workflows.manage");
		const del = await api("DELETE", `/api/workflows/${id}/agent`);
		assert.equal(del.status, 403);
		assert.equal(getWorkflow(id)!.agentChange, null);
		assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude");
	} finally {
		deleteDeviceLink();
	}
});

// --- docker -----------------------------------------------------------------------------------

test("in docker the default image and the token variables follow the agent; a custom image stays", async () => {
	const savedToken = process.env.COPILOT_GITHUB_TOKEN;
	process.env.COPILOT_GITHUB_TOKEN = "github_pat_agentchangetest";
	try {
		const plainId = String((await created({ sandbox: "docker" })).id);
		assert.equal((await patchAgent(plainId, { runner: "copilot" })).json.applied, true);
		const toCopilot = hookNamed(getWorkflow(plainId)!.agentName)!.sandbox as { image: string; env?: string[] };
		assert.equal(toCopilot.image, "target-agent-copilot:latest");
		assert.ok(toCopilot.env?.some((e) => e.startsWith("COPILOT_GITHUB_TOKEN=")), "the copilot token variable follows the agent");

		assert.equal((await patchAgent(plainId, { runner: "codex" })).json.applied, true);
		const toCodex = hookNamed(getWorkflow(plainId)!.agentName)!.sandbox as { image: string; env?: string[] };
		assert.equal(toCodex.image, "target-agent-codex:latest");
		assert.ok(!toCodex.env?.some((e) => e.startsWith("COPILOT_GITHUB_TOKEN")), "the copilot variable leaves with copilot");

		const customId = String((await created({ sandbox: "docker", image: "example.test/custom-agent:1" })).id);
		assert.equal((await patchAgent(customId, { runner: "codex" })).json.applied, true);
		const kept = hookNamed(getWorkflow(customId)!.agentName)!.sandbox as { image: string };
		assert.equal(kept.image, "example.test/custom-agent:1", "a custom image stays");
	} finally {
		if (savedToken === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
		else process.env.COPILOT_GITHUB_TOKEN = savedToken;
	}
});

// --- the handoff mark and the hook file ------------------------------------------------------

test("a change with no work done leaves no handoff due; the hook file is written whole, with no temporary file left behind", async () => {
	const freshId = String((await created()).id);
	assert.equal((await patchAgent(freshId, { runner: "codex" })).json.applied, true);
	assert.equal(getWorkflow(freshId)!.handoffFrom, null, "a workflow with no finished step starts as any new workflow");
	const leftovers = fs.readdirSync(awbHome).filter((name) => name.endsWith(".tmp"));
	assert.deepEqual(leftovers, [], "the hook file is replaced by a rename, never left half written");
	assert.equal(hookRuntime(getWorkflow(freshId)!.hookUrl).harness, "codex");
});

test("a model and an effort go onto the new agent with it", async () => {
	const id = String((await created({ effort: "high" })).id);
	const model = await enabledModel("codex");
	const answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	const runtime = hookRuntime(getWorkflow(id)!.hookUrl);
	assert.equal(runtime.harness, "codex");
	assert.equal(runtime.model, model);
	assert.equal(runtime.effort, "low");
});

test("the permission, the folder and the docker mounts stay when the agent changes", async () => {
	const id = String((await created({ sandbox: "docker", dockerMounts: ["/tmp"] })).id);
	const before = getWorkflow(id)!;
	const hookBefore = hookNamed(before.agentName)!;
	assert.equal((await patchAgent(id, { runner: "codex" })).json.applied, true);
	const hookAfter = hookNamed(before.agentName)!;
	assert.equal(hookAfter.workdir, hookBefore.workdir, "the folder stays");
	assert.equal(hookAfter.permissionMode, hookBefore.permissionMode, "the permission mode stays");
	assert.deepEqual((hookAfter.sandbox as { mounts?: unknown }).mounts, (hookBefore.sandbox as { mounts?: unknown }).mounts, "the docker mounts stay");
	assert.equal(getWorkflow(id)!.name, before.name);
});

// --- the review of the pull request (R1): each finding has its test here ------------------------

/** A child that exits with the code and closes its output with it, as a finished `docker build` does. */
function closedWith(code: number): ChildProcess {
	const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as unknown as ChildProcess;
	setImmediate(() => {
		child.emit("exit", code, null);
		child.emit("close", code, null);
	});
	return child;
}

/** Answers the broker's held dispatches, and takes no more dispatches as held. */
function releaseBroker(): void {
	brokerHold.on = false;
	for (const res of brokerHold.pending.splice(0)) {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	}
}

/** Runs a step of a workflow up to its judge's rejection, so the step has failed for good (no retries, no recovery). */
async function rejectedStep(id: string, description: string, sessionId: string): Promise<Json> {
	const step = addStep(id, description, { acceptanceCriteria: "the answer says four", maxRetries: 0 });
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, `${description}: the run`);
	await onStepResult(step.id, { ok: true, result: "three", sessionId }, cfg, log);
	await until(() => requestsOf(id).length === 2, `${description}: the judge`);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not four" }), sessionId }, cfg, log);
	await until(() => getStep(step.id)!.status === "failed", `${description}: rejected for good`);
	return step as unknown as Json;
}

test("a judge that ran in a session of its own is not the workflow's conversation: the next step gets the handoff, and the step keeps the agent that did the work", async () => {
	const usage = { claude: 10, codex: 10 };
	quotaUsage(usage);
	const id = String((await created()).id);
	const first = addStep(id, "QA- judged by the new agent", { acceptanceCriteria: "the answer says three", maxRetries: 0 });
	const next = addStep(id, "QA- the step after the judge");
	await startWorkflow(id, cfg, log, [first.id]);
	await until(() => requestsOf(id).length === 1, "the work on claude");
	// Claude is over its limit when the judge is due: the judge waits, and the agent changes.
	usage.claude = 95;
	await onStepResult(first.id, { ok: true, result: "three", sessionId: "sess-claude-work" }, cfg, log);
	await until(() => getWorkflow(id)!.status === "quota_wait", "the judge's quota wait");
	assert.equal((await patchAgent(id, { runner: "codex" })).json.applied, true, "the change ends the wait");
	await until(() => requestsOf(id).length === 2, "the judge on codex");
	assert.equal(requestsOf(id)[1]!.runner, "codex");
	await onStepResult(first.id, { ok: true, result: JSON.stringify({ ok: true, reason: "" }), sessionId: "sess-codex-judge" }, cfg, log);
	await until(() => getStep(first.id)!.status === "done", "the step is done");
	assert.equal(getWorkflow(id)!.lastSessionId, null, "the judge's own session is not chained into the workflow");
	assert.equal(getStep(first.id)!.ranWith?.runner, "claude", "the step's record names the agent that did the work, not its judge");

	// The next step starts a new conversation with the handoff (the work of claude is in it), not the judge's session.
	const before = brokerRequests.length;
	await startWorkflow(id, cfg, log, [next.id]);
	await until(() => brokerRequests.length === before + 1, "the step after the judge");
	const run = brokerRequests[before]!;
	assert.equal(run.runner, "codex");
	assert.equal(run.session, null, "a new conversation");
	assert.match(run.input, /worked on this workflow before this conversation/, "with the handoff");
});

test("a change after the context step has run brings the background to the new agent's first step: the handoff carries the context", async () => {
	const id = createWorkflow(`QA- context and handoff ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "QA- the background of this workflow" }).id;
	const context = getContextStep(id)!;
	const step = addStep(id, "QA- the first step under codex");
	await startWorkflow(id, cfg, log, [context.id]);
	await until(() => requestsOf(id).length === 1, "the context turn on claude");
	await onStepResult(context.id, { ok: true, result: "Acknowledged.", sessionId: "sess-context" }, cfg, log);
	await until(() => getStep(context.id)!.status === "done", "the context step is done");
	const model = await enabledModel("codex");
	assert.equal((await patchAgent(id, { runner: "codex", model, effort: "low" })).json.applied, true, "the change applies at rest");

	const before = brokerRequests.length;
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => brokerRequests.length === before + 1, "the first step on codex");
	const run = brokerRequests[before]!;
	assert.equal(run.runner, "codex");
	assert.equal(run.session, null, "a new conversation");
	assert.match(run.input, /QA- the background of this workflow/, "the handoff brings the background");
	assert.match(run.input, /worked on this workflow before this conversation/, "with the handoff's note");
});

test("a pending standalone step that inherits the agent loses the model it was given for the old agent when the agent changes", async () => {
	const id = String((await created()).id);
	const claudeModel = await enabledModel("claude");
	const sa = addStep(id, "QA- a standalone step with a model of claude", { kind: "standalone", useSubagent: false, standaloneModel: claudeModel, maxRetries: 0 });
	const model = await enabledModel("codex");
	assert.equal((await patchAgent(id, { runner: "codex", model, effort: "low" })).json.applied, true);
	const before = brokerRequests.length;
	await runStep(id, sa.id, cfg, log);
	await until(() => brokerRequests.length === before + 1, "the standalone run");
	const run = brokerRequests[before]!;
	assert.equal(run.runner, "codex", "the step runs on the new agent");
	assert.equal(run.model, model, "with the new agent's own model, the one the workflow now has");
	assert.notEqual(run.model, claudeModel, "not with the model it was given for the old agent");
});

test("a launch the broker has not answered yet holds the change; the change applies once that step has ended", async () => {
	const id = String((await created()).id);
	const model = await enabledModel("codex");
	const step = addStep(id, "QA- a step run by hand while the broker answers");
	brokerHold.on = true;
	const running = runStep(id, step.id, cfg, log);
	let answer: { status: number; json: Json } | null = null;
	try {
		await until(() => brokerHold.pending.length === 1, "the broker holds the dispatch");
		answer = await patchAgent(id, { runner: "codex", model, effort: "low" });
	} finally {
		releaseBroker();
	}
	await running;
	assert.equal(answer!.json.applied, false, "a dispatch under way holds the change");
	assert.equal(getWorkflow(id)!.agentChange?.runner, "codex", "the change is stored");
	await onStepResult(step.id, { ok: true, result: "done", sessionId: "sess-hand" }, cfg, log);
	await until(() => getWorkflow(id)!.agentChange === null, "the change applies once the step has ended");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex");
});

test("a restart starts the steps from zero: the failed attempt kept for an earlier retry is not carried into the new run", async () => {
	const id = String((await created()).id);
	const step = await rejectedStep(id, "QA- a step rejected once", "sess-first");
	const model = await enabledModel("codex");
	const before = brokerRequests.length;
	const retried = await api("POST", `/api/workflows/${id}/steps/${String(step.id)}/retry-agent`, { scope: "step", runner: "codex", model, effort: "low" });
	assert.equal(retried.status, 200, JSON.stringify(retried.json));
	await until(() => brokerRequests.length === before + 1, "the retried run");
	await onStepResult(String(step.id), { ok: true, result: "four" }, cfg, log);
	await until(() => brokerRequests.length === before + 2, "the judge of the retried run");
	await onStepResult(String(step.id), { ok: true, result: JSON.stringify({ ok: true, reason: "" }) }, cfg, log);
	await until(() => getStep(String(step.id))!.status === "done", "the retried step is done");
	assert.ok(getStep(String(step.id))!.failedAttempt, "the attempt is kept on the step");

	const restarted = await api("POST", `/api/workflows/${id}/restart`, { stepIds: [String(step.id)] });
	assert.equal(restarted.status, 200, JSON.stringify(restarted.json));
	assert.equal(getStep(String(step.id))!.failedAttempt, null, "a restart clears the failed attempt");
});

test("a retry from here on clears the step's session: the step records no session of the agent it replaces", async () => {
	const id = String((await created()).id);
	const step = await rejectedStep(id, "QA- a step rejected on claude", "sess-claude-old");
	assert.equal(getStep(String(step.id))!.sessionId, "sess-claude-old", "the step holds claude's session");
	const model = await enabledModel("codex");
	const before = brokerRequests.length;
	const retried = await api("POST", `/api/workflows/${id}/steps/${String(step.id)}/retry-agent`, { scope: "workflow", runner: "codex", model, effort: "low" });
	assert.equal(retried.status, 200, JSON.stringify(retried.json));
	assert.equal(retried.json.applied, true);
	await until(() => brokerRequests.length === before + 1, "the step on codex");
	assert.equal(brokerRequests[before]!.runner, "codex");
	assert.equal(brokerRequests[before]!.session, null, "a new conversation");
	assert.equal(getStep(String(step.id))!.sessionId, null, "the step no longer holds the session of the agent it replaces");
});

test("a retry from here on runs a standalone step on the chosen agent: it is pinned to that agent, not to the one it had", async () => {
	const id = String((await created()).id);
	const sa = addStep(id, "QA- a standalone step pinned to claude", { kind: "standalone", useSubagent: false, standaloneRunner: "claude", acceptanceCriteria: "the answer says four", maxRetries: 0 });
	await runStep(id, sa.id, cfg, log);
	await until(() => brokerRequests.length >= 1 && brokerRequests[brokerRequests.length - 1]!.name !== getWorkflow(id)!.agentName, "the standalone run");
	const first = brokerRequests.length;
	await onStepResult(sa.id, { ok: true, result: "three", sessionId: "sess-sa" }, cfg, log);
	await until(() => brokerRequests.length === first + 1, "its judge");
	await onStepResult(sa.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not four" }), sessionId: "sess-sa" }, cfg, log);
	await until(() => getStep(sa.id)!.status === "failed", "the standalone step failed");

	const model = await enabledModel("codex");
	const before = brokerRequests.length;
	const retried = await api("POST", `/api/workflows/${id}/steps/${sa.id}/retry-agent`, { scope: "workflow", runner: "codex", model, effort: "low" });
	assert.equal(retried.status, 200, JSON.stringify(retried.json));
	await until(() => brokerRequests.length === before + 1, "the retried standalone run");
	assert.equal(brokerRequests[before]!.runner, "codex", "the retried step runs on the chosen agent");
	assert.equal(getStep(sa.id)!.standaloneRunner, "codex", "and its record names it");
});

test("a held operation the usage limit cut drops its session when the agent changes: it goes on in a new conversation", async () => {
	const id = String((await created()).id);
	const step = addStep(id, "QA- a cut step held by its Target's pause");
	const target = createTarget({ name: "QA- cut held target", status: "active" });
	setTargetPlanner(target.id, id);
	holdOperation({
		targetId: target.id,
		workflowId: id,
		stepId: step.id,
		kind: "exec",
		replay: { mode: "exec", cut: { count: 1, sessionId: "sess-held-cut", resetsAt: null } },
	});
	assert.equal((await patchAgent(id, { runner: "codex" })).json.applied, true, "a held launch is not in flight");
	const held = heldOperationsOfStep(step.id)[0]!;
	assert.equal((held.replay as { cut: { sessionId: unknown } }).cut.sessionId, null, "the held run's session belonged to the old agent");
});

test("a Failure recovery's agent changed while its cut run waits for quota drops that run's session: the recovery goes on in a new conversation", async () => {
	const id = String((await created()).id);
	const step = addStep(id, "QA- a step whose recovery waits for quota");
	insertQuotaWait({
		workflowId: id,
		stepId: step.id,
		runner: "claude",
		model: null,
		accountKey: null,
		operation: { kind: "recovery", phase: "exec", manual: false, branch: null },
		reason: "QA recovery waits",
		thresholdPercent: 90,
		blockingWindows: [],
		nextCheckAt: new Date(Date.now() + 3_600_000).toISOString(),
		pausedByOperator: false,
		replay: {
			mode: "exec",
			resumeSession: null,
			retryReason: null,
			timedOut: false,
			manual: false,
			branchTask: null,
			recovery: { failureKind: "judge_rejected", reason: "QA" },
			recoveryId: "recovery-qa-cut",
			stepStatus: "failed",
			workflowStatus: "recovering",
			retryReleased: false,
			cut: { count: 1, sessionId: "sess-recovery-cut", resetsAt: null },
		},
	});
	const answer = await api("PATCH", `/api/workflows/${id}/recovery-agent`, { recoveryRunner: "codex", recoveryModel: null, recoveryEffort: null });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.equal(getActiveQuotaWait(id)!.replay.cut?.sessionId, null, "the waiting recovery's old session is dropped");
});

test("a clone that names a Failure recovery agent which is not installed here is refused with the create route's message, and creates nothing", async (t) => {
	const id = String((await created()).id);
	const original = awbImpl.spawn;
	t.after(async () => {
		awbImpl.spawn = original;
		await refreshAvailableRunners();
	});
	awbImpl.spawn = ((command: string) => (command === "codex" ? missingBinary() : exitingWith(0))) as unknown as typeof awbImpl.spawn;
	await refreshAvailableRunners();

	const fromCreate = await createRefusal({ recoveryRunner: "codex" });
	assert.match(String(fromCreate.error), /runner 'codex' is not installed on this host/);
	const before = listSteps(id).length;
	const cloned = await api("POST", `/api/workflows/${id}/clone`, { name: "QA- clone with a missing recovery agent", recoveryRunner: "codex" });
	assert.equal(cloned.status, 400, JSON.stringify(cloned.json));
	assert.equal(cloned.json.error, fromCreate.error, "the create route's own message");
	assert.equal(listSteps(id).length, before, "nothing was cloned");
});

test("a Failure recovery whose agent's docker image is not on this machine is given up before it is sent: the image is built first, as a step's is", { timeout: 60_000 }, async (t) => {
	const originalSpawn = awbImpl.spawn;
	const originalSpawnSync = awbImpl.spawnSync;
	t.after(async () => {
		awbImpl.spawn = originalSpawn;
		awbImpl.spawnSync = originalSpawnSync;
		await refreshDockerAvailable(true);
	});
	const workflowImage = DEFAULT_SANDBOX_IMAGES.claude;
	// Docker answers; the workflow's image is on the machine, the recovery agent's is not and cannot be built.
	awbImpl.spawn = ((command: string, args: string[] = []) =>
		command === "docker" && args[0] === "build" ? closedWith(1) : exitingWith(0)) as unknown as typeof awbImpl.spawn;
	awbImpl.spawnSync = ((command: string, args: string[] = []) => ({
		status: command === "docker" && args[0] === "image" && args[2] === workflowImage ? 0 : 1,
		stdout: "",
		stderr: "",
		pid: 0,
		output: [],
		signal: null,
	})) as unknown as typeof awbImpl.spawnSync;
	await refreshDockerAvailable(true);

	const id = String((await created({ sandbox: "docker", recoveryRunner: "cursor" })).id);
	const step = addStep(id, "QA- a step whose recovery image is missing", { acceptanceCriteria: "the answer says six", maxRetries: 0, recoverOnFailure: true });
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the step's run");
	await onStepResult(step.id, { ok: true, result: "five", sessionId: "sess-img" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not six" }), sessionId: "sess-img" }, cfg, log);

	const recoveryHook = `${getWorkflow(id)!.agentName}-recovery`;
	await until(() => listRecoveries(id).some((r) => r.status === "gave_up"), "the recovery gives up");
	assert.equal(brokerRequests.filter((r) => r.name === recoveryHook).length, 0, "nothing of the recovery was sent");
});

test("a docker session is read in the image and with the token variables of the agent that ran it, not the hook's agent's", () => {
	const hook = {
		harness: "copilot",
		model: null,
		effort: null,
		sandbox: { kind: "docker", image: DEFAULT_SANDBOX_IMAGES.copilot, env: ["COPILOT_GITHUB_TOKEN"] },
	} as unknown as Parameters<typeof readRuntimeOf>[0];
	const read = readRuntimeOf(hook, { runner: "claude", model: null, effort: null });
	assert.equal(read.harness, "claude");
	assert.equal((read.sandbox as { image: string }).image, DEFAULT_SANDBOX_IMAGES.claude, "the image of the claude session");
	assert.deepEqual((read.sandbox as { env?: string[] }).env, ["GH_TOKEN"], "claude's token variable, and no copilot one");

	const custom = { ...hook, sandbox: { kind: "docker", image: "qa/custom-image:1", env: [] } } as unknown as Parameters<typeof readRuntimeOf>[0];
	assert.equal((readRuntimeOf(custom, { runner: "claude", model: null, effort: null }).sandbox as { image: string }).image, "qa/custom-image:1", "a custom image stays");
	assert.equal(readRuntimeOf(hook, null), hook, "a run with no record reads with the hook as it is");
	assert.equal(readRuntimeOf(hook, { runner: "copilot", model: null, effort: null }).sandbox, hook.sandbox, "the same agent keeps its block");
});

test("a previous attempt's answer is kept only with the agent that gave it: another agent's answer is never shown as this one's", async () => {
	const id = String((await created()).id);
	const workflow = getWorkflow(id)!;
	const step = addStep(id, "QA- an attempt whose last run left no answer");
	const previous = { runner: "claude", model: null, effort: null, answer: "the answer of claude", answerPath: "/qa/claude.md", reason: "not four", forceCarry: false, carried: false };
	const attempt = (run: { runner: string; result: string | null }) =>
		({ ...step, result: run.result, ranWith: { runner: run.runner, model: null, effort: null } }) as unknown as Parameters<typeof failedAttemptOf>[0];

	// The last run is codex's, and it left no answer: claude's answer is not codex's.
	const codex = failedAttemptOf(attempt({ runner: "codex", result: null }), workflow, { forceCarry: true, previous });
	assert.equal(codex.answer, "", "no answer is shown for codex");
	assert.equal(codex.runner, "codex");

	// The last run is still claude's (the step lost its result, not its run): the answer is kept, with claude.
	const kept = failedAttemptOf(attempt({ runner: "claude", result: null }), workflow, { forceCarry: false, previous });
	assert.equal(kept.answer, "the answer of claude");
	assert.equal(kept.runner, "claude");
});

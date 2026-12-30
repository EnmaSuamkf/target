/**
 * Retrying a failed step with another agent (contract B4), read on the prompts the fake broker receives.
 *
 * Scope "step": the failed step is reopened as a standalone step with the agent, model and effort the route is given
 * (inherited permissions and sandbox, no subagent); it runs once, in a session of its own, with the failed attempt in
 * its prompt (its agent, its last answer cut at 8 KiB with the path of its file, the reason of the rejection, delimited
 * and redacted). The workflow keeps its agent and its session, and the next agent step gets the output once.
 *
 * Scope "workflow": the workflow's agent changes first (contract B1), the step is reopened on the new agent, and its
 * prompt carries the handoff and the failed attempt, in one prompt.
 *
 * The broker is a fetch stub on the hook URLs; the API is the hub's own HTTP server.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-retry-agent-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
fs.mkdirSync(process.env.TARGET_HOME, { recursive: true });
fs.mkdirSync(process.env.AWB_HOME, { recursive: true });

const { getContextStep, getStep, getWorkflow, listSteps, open } = await import("./db.ts");
const { hookRuntime } = await import("./awb.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { stepResultPath } = await import("./step-results.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");
const { addStep, createWorkflow, onStepResult, relaunchFromRecovery, runStep, startWorkflow } = await import("./workflow.ts");

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};

// --- the broker: a fetch stub on the hook URLs ------------------------------------------------

interface Attempt {
	name: string;
	runner: string | null;
	session: string | null;
	input: string;
}
const attempts: Attempt[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const at = url.indexOf("/hook/");
	if (at < 0) return realFetch(input, init);
	const name = decodeURIComponent(url.slice(at + "/hook/".length));
	const body = init?.body ? (JSON.parse(String(init.body)) as { input?: string }) : {};
	const headers = (init?.headers ?? {}) as Record<string, string>;
	const hooks = JSON.parse(fs.readFileSync(path.join(process.env.AWB_HOME!, "hooks.json"), "utf8")).hooks as Record<string, { consumers?: string[] }>;
	const spawn = (hooks[name]?.consumers ?? []).find((c) => c.startsWith("spawn:"));
	attempts.push({ name, runner: spawn ? spawn.slice("spawn:".length) : null, session: headers.sessionid ?? null, input: body.input ?? "" });
	return new Response("{}", { status: 200 });
}) as typeof fetch;

afterEach(() => {
	deleteDeviceLink();
});

test.after(() => {
	globalThis.fetch = realFetch;
	server.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const hub = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

function admin(): Record<string, string> {
	return { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` };
}

async function api(method: string, url: string, body?: unknown, headers: Record<string, string> = admin()) {
	const res = await fetch(`${hub}${url}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
	const text = await res.text();
	let json: Record<string, any> = {};
	try {
		json = JSON.parse(text) as Record<string, any>;
	} catch {
		json = { raw: text };
	}
	return { status: res.status, json };
}

let seq = 0;
function freshWorkdir(): string {
	return fs.mkdtempSync(path.join(tmpHome, "wd-"));
}

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!check()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function settle(ms = 30): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

function attemptsOf(workflowId: string): Attempt[] {
	const name = getWorkflow(workflowId)!.agentName;
	return attempts.filter((a) => a.name === name);
}

function standaloneAttemptsOf(workflowId: string, stepId: string): Attempt[] {
	const name = getWorkflow(workflowId)!.agentName;
	return attempts.filter((a) => a.name.startsWith(`${name}-standalone-`) && a.name.endsWith(stepId.slice(0, 8)));
}

const ANSWER_TOKEN = "ghp_abcdefghijklmnop1234";

/** A workflow on claude with one finished step, then a step that fails its judge: scope-step's subject. */
async function failedWorkflow(opts: { answer?: string; reason?: string } = {}): Promise<{ id: string; failed: string; next: string; first: string }> {
	const wf = createWorkflow(`QA- retry agent ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BACKGROUND-OF-RETRY" });
	const first = addStep(wf.id, "QA- the first step");
	const failed = addStep(wf.id, "QA- the step that fails", { acceptanceCriteria: "the answer says the word", maxRetries: 0 });
	const next = addStep(wf.id, "QA- the step after the failed one");
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, first.id, failed.id, next.id]);
	await until(() => attemptsOf(wf.id).length === 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-claude" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 2, "the first step");
	await onStepResult(first.id, { ok: true, result: "one", sessionId: "sess-claude" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 3, "the failed step");
	await onStepResult(failed.id, { ok: true, result: opts.answer ?? "the answer that fails, with the token " + ANSWER_TOKEN, sessionId: "sess-claude" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 4, "its judge");
	await onStepResult(failed.id, { ok: true, result: JSON.stringify({ ok: false, reason: opts.reason ?? "the answer does not say the word" }), sessionId: "sess-claude" }, cfg, log);
	await until(() => getStep(failed.id)?.status === "failed", "the failure");
	await settle();
	return { id: wf.id, failed: failed.id, next: next.id, first: first.id };
}

function enabledModel(): Promise<string> {
	return api("GET", "/api/runners?models=1").then(({ json }) => {
		const found = (json.runners as { id: string; models: { id: string }[] }[]).find((r) => r.id === "codex");
		const id = found?.models[0]?.id;
		assert.ok(id, "codex has an enabled model");
		return id;
	});
}

/** A device credential with exactly these permissions, enforced on every request that carries the admin token. */
function grant(permissions: string[]): void {
	const ORIGIN = "https://server.example";
	deleteDeviceLink();
	beginDeviceLink({ origin: ORIGIN, deviceName: "retry-agent-gate" });
	activateDeviceCredential({ deviceId: "dev_retry_agent", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
	recordOwnerSnapshot({ id: "owner_retry_agent", permissions, granted: { groups: [] } }, "dev_retry_agent", ORIGIN);
}

const retry = (id: string, stepId: string, body: Record<string, unknown>) => api("POST", `/api/workflows/${id}/steps/${stepId}/retry-agent`, body);

/** What a refusal must leave as it was: the workflow, all its steps, and the agent of its hook (hooks.json holds it, not the row). */
function snapshotOf(workflowId: string): string {
	const hooks = fs.readFileSync(path.join(process.env.AWB_HOME!, "hooks.json"), "utf8");
	return JSON.stringify({ workflow: getWorkflow(workflowId), steps: listSteps(workflowId), hooks });
}

// --- scope "step" ---------------------------------------------------------------------------------

test("scope step: a failed agent step is reopened as a standalone step with the chosen agent, and runs once with the failed attempt in its prompt", async () => {
	const { id, failed, next, first } = await failedWorkflow({ answer: "the token " + ANSWER_TOKEN + " early on, then " + "x".repeat(9000) + " at the end" });
	const model = await enabledModel();
	const res = await retry(id, failed, { scope: "step", runner: "codex", model, effort: "low" });
	assert.equal(res.status, 200, JSON.stringify(res.json));
	assert.equal(res.json.applied, null);

	const step = getStep(failed)!;
	assert.equal(step.kind, "standalone", "reopened as a standalone step");
	assert.equal(step.standaloneRunner, "codex");
	assert.equal(step.standaloneModel, model);
	assert.equal(step.standaloneEffort, "low");
	assert.equal(step.standalonePermissionMode, null, "the permissions are inherited");
	assert.equal(step.standaloneSandbox, null, "the sandbox is inherited");
	assert.equal(step.useSubagent, false, "no subagent");
	assert.equal(step.acceptanceCriteria, "the answer says the word", "its criteria are kept");

	// It runs, once: the standalone run, in a session of its own, with the failed attempt in its prompt.
	await until(() => standaloneAttemptsOf(id, failed).length === 1, "the standalone run");
	const run = standaloneAttemptsOf(id, failed)[0]!;
	assert.equal(run.runner, "codex", "on the chosen agent");
	assert.equal(run.session, null, "in a session of its own");
	assert.match(run.input, /The previous attempt at this step failed\. It ran with claude/);
	assert.match(run.input, /----- BEGIN FAILED ATTEMPT: ANSWER -----/);
	assert.match(run.input, /----- END FAILED ATTEMPT: ANSWER -----/);
	assert.match(run.input, /----- BEGIN FAILED ATTEMPT: REASON -----\n[^\n]*does not say the word\n----- END FAILED ATTEMPT: REASON -----/, "the reason");
	assert.ok(!run.input.includes(ANSWER_TOKEN), "the token is redacted");
	assert.ok(run.input.includes("the token *** early on"), "and masked where it was");
	const shown = run.input.split("----- BEGIN FAILED ATTEMPT: ANSWER -----\n")[1]!.split("\n----- END FAILED ATTEMPT: ANSWER -----")[0]!;
	assert.equal(Buffer.byteLength(shown, "utf8"), 8 * 1024, "the answer is cut at exactly 8 KiB");
	assert.match(run.input, /The answer was cut to its first 8 KiB\. The whole text is in `[^`]+`\]/, "the cut says so and names its file");
	const filePath = /The whole text is in `([^`]+)`/.exec(run.input)![1]!;
	assert.equal(filePath, step.failedAttempt!.answerPath, "the path is the file of the failed attempt");
	assert.ok(fs.readFileSync(filePath, "utf8").includes("x".repeat(9000)), "the file holds the whole answer");
	assert.ok(!fs.readFileSync(filePath, "utf8").includes(ANSWER_TOKEN), "and the file holds it redacted");
	await settle();
	assert.equal(standaloneAttemptsOf(id, failed).length, 1, "it runs once: no second run of the step");

	// The judge of the standalone run is its own: no failed-attempt block in it.
	await onStepResult(failed, { ok: true, result: "the answer now says the word", sessionId: "sess-sa" }, cfg, log);
	await until(() => standaloneAttemptsOf(id, failed).length === 2, "the standalone judge");
	assert.ok(!standaloneAttemptsOf(id, failed)[1]!.input.includes("BEGIN FAILED ATTEMPT"), "the judge has none");
	await onStepResult(failed, { ok: true, result: JSON.stringify({ ok: true, reason: "" }), sessionId: "sess-sa" }, cfg, log);

	// The workflow keeps its agent and its session; the next agent step resumes it and gets the output once.
	const after = getWorkflow(id)!;
	assert.equal(hookRuntime(after.hookUrl).harness, "claude", "the workflow keeps its agent");
	assert.equal(after.lastSessionId, "sess-claude", "and its session");
	await until(() => attemptsOf(id).some((a) => a.input.includes("the step after the failed one")), "the next agent step");
	const nextRun = attemptsOf(id).find((a) => a.input.includes("the step after the failed one"))!;
	assert.equal(nextRun.runner, "claude");
	assert.equal(nextRun.session, "sess-claude", "it resumes the session");
	assert.equal(nextRun.input.split("the answer now says the word").length - 1, 1, "the standalone output appears once");
	assert.ok(!nextRun.input.includes("BEGIN FAILED ATTEMPT"), "the next step has no failed attempt");
	assert.equal(getStep(first)!.status, "done");
	assert.ok(["queued", "running", "done"].includes(getStep(next)!.status!), "the workflow went on with its selected steps");
});

test("scope step: a failed standalone step is reopened as a standalone step with the chosen agent, model and effort, inherited permissions and sandbox, no subagent, and runs once with the failed attempt in its prompt", async () => {
	const wf = createWorkflow(`QA- retry standalone ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: null });
	const sa = addStep(wf.id, "QA- the standalone step that fails", { kind: "standalone", useSubagent: false, acceptanceCriteria: "says ok", maxRetries: 0 });
	await runStep(wf.id, sa.id, cfg, log);
	await until(() => standaloneAttemptsOf(wf.id, sa.id).length === 1, "the standalone run");
	const wrong = "STANDALONE-WRONG with the token " + ANSWER_TOKEN + " early on, then " + "x".repeat(9000) + " at the end";
	await onStepResult(sa.id, { ok: true, result: wrong, sessionId: "sess-s" }, cfg, log);
	await until(() => standaloneAttemptsOf(wf.id, sa.id).length === 2, "its judge");
	await onStepResult(sa.id, { ok: true, result: JSON.stringify({ ok: false, reason: "the reason-of-the-standalone" }), sessionId: "sess-s" }, cfg, log);
	await until(() => getStep(sa.id)?.status === "failed", "the failure");
	const model = await enabledModel();

	const res = await retry(wf.id, sa.id, { scope: "step", runner: "codex", model, effort: "low" });
	assert.equal(res.status, 200, JSON.stringify(res.json));
	const step = getStep(sa.id)!;
	assert.equal(step.kind, "standalone", "reopened as a standalone step");
	assert.equal(step.standaloneRunner, "codex");
	assert.equal(step.standaloneModel, model, "on the chosen model");
	assert.equal(step.standaloneEffort, "low", "on the chosen effort");
	assert.equal(step.standalonePermissionMode, null, "the permissions are inherited");
	assert.equal(step.standaloneSandbox, null, "the sandbox is inherited");
	assert.equal(step.useSubagent, false, "no subagent");
	assert.equal(step.acceptanceCriteria, "says ok", "its criteria are kept");

	// It runs, once: the retried standalone run, with the failed attempt in its prompt.
	await until(() => standaloneAttemptsOf(wf.id, sa.id).length === 3, "the retried standalone run");
	const run = standaloneAttemptsOf(wf.id, sa.id)[2]!;
	assert.equal(run.runner, "codex", "on the chosen agent");
	assert.equal(run.session, null, "in a session of its own");
	assert.match(run.input, /It ran with claude/, "the agent of the failed attempt is named");
	assert.match(run.input, /----- BEGIN FAILED ATTEMPT: REASON -----\n[^\n]*the reason-of-the-standalone\n----- END FAILED ATTEMPT: REASON -----/, "the reason of the rejection");
	assert.equal(run.input.split("BEGIN FAILED ATTEMPT: ANSWER").length - 1, 1, "the failed attempt once");
	assert.ok(!run.input.includes(ANSWER_TOKEN), "the token is redacted");
	assert.ok(run.input.includes("the token *** early on"), "and masked where it was");
	const shown = run.input.split("----- BEGIN FAILED ATTEMPT: ANSWER -----\n")[1]!.split("\n----- END FAILED ATTEMPT: ANSWER -----")[0]!;
	assert.equal(Buffer.byteLength(shown, "utf8"), 8 * 1024, "the answer is cut at exactly 8 KiB");
	assert.match(run.input, /The answer was cut to its first 8 KiB\. The whole text is in `[^`]+`\]/, "the cut says so and names its file");
	const filePath = /The whole text is in `([^`]+)`/.exec(run.input)![1]!;
	assert.equal(filePath, getStep(sa.id)!.failedAttempt!.answerPath, "the path is the file of the failed attempt");
	assert.ok(fs.readFileSync(filePath, "utf8").includes("x".repeat(9000)), "the file holds the whole answer");
	await settle(200);
	assert.equal(standaloneAttemptsOf(wf.id, sa.id).length, 3, "it runs once: no further run after the retried one");
});

test("scope step: a command step is a 400 that names scope \"workflow\", and nothing changes", async () => {
	const wf = createWorkflow(`QA- retry command ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG" });
	const pipeline = insertPipeline({ source: "name: failing\nsteps:\n  - name: Fail\n    run: exit 3\n", approve: true });
	const command = addStep(wf.id, "QA- a command that fails", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {} });
	await runStep(wf.id, command.id, cfg, log);
	await until(() => getStep(command.id)?.status === "failed", "the failed command");
	const before = JSON.stringify(getWorkflow(wf.id));
	const res = await retry(wf.id, command.id, { scope: "step", runner: "codex" });
	assert.equal(res.status, 400);
	assert.match(String(res.json.error), /scope "workflow"/);
	assert.equal(getStep(command.id)!.status, "failed");
	assert.equal(getStep(command.id)!.kind, "command");
	assert.equal(JSON.stringify(getWorkflow(wf.id)), before, "nothing changed");
});

// --- scope "workflow" -------------------------------------------------------------------------------

test("scope workflow: the agent changes, and the step runs on it with the handoff and the failed attempt in one prompt; the following steps go on in that session", async () => {
	const { id, failed, next } = await failedWorkflow({ reason: "the reason-to-carry" });
	const model = await enabledModel();
	const since = attempts.length;
	const res = await retry(id, failed, { scope: "workflow", runner: "codex", model, effort: "low" });
	assert.equal(res.status, 200, JSON.stringify(res.json));
	assert.equal(res.json.applied, true, "the change applied at rest");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex");
	assert.equal(getStep(failed)!.kind, "task", "the step keeps its kind");

	await until(() => attempts.slice(since).some((a) => a.name === getWorkflow(id)!.agentName), "the retried step");
	const run = attempts.slice(since).find((a) => a.name === getWorkflow(id)!.agentName)!;
	assert.equal(run.runner, "codex");
	assert.equal(run.session, null, "a new conversation");
	const handoffAt = run.input.indexOf("Another agent (claude) worked on this workflow before");
	const blockAt = run.input.indexOf("BEGIN FAILED ATTEMPT: ANSWER");
	assert.ok(handoffAt >= 0 && blockAt > handoffAt, "the handoff and the failed attempt are in the same prompt, in that order");
	assert.equal(run.input.split("BEGIN FAILED ATTEMPT: ANSWER").length - 1, 1, "the failed attempt once");

	// The retried step is judged, and passes; the following step goes on in the new conversation the retried run started.
	await onStepResult(failed, { ok: true, result: "the answer now says the word", sessionId: "sess-codex" }, cfg, log);
	await until(() => attempts.slice(since).filter((a) => a.name === getWorkflow(id)!.agentName).length === 2, "the judge");
	await onStepResult(failed, { ok: true, result: JSON.stringify({ ok: true, reason: "" }), sessionId: "sess-codex" }, cfg, log);
	await until(() => attempts.slice(since).some((a) => a.input.includes("the step after the failed one")), "the following step");
	const following = attempts.slice(since).find((a) => a.input.includes("the step after the failed one"))!;
	assert.equal(following.runner, "codex");
	assert.equal(following.session, "sess-codex", "in that session");
	assert.ok(!following.input.includes("BEGIN FAILED ATTEMPT"), "no failed attempt for the following step");
	assert.notEqual(getStep(next)!.status, "done", "the following step is still to run");
});

// --- refusals and permissions -----------------------------------------------------------------------

test("a refusal changes nothing and leaves the step failed: an invalid agent, model, effort, scope or runner, with both scopes, and the current agent", async () => {
	const { id, failed } = await failedWorkflow();
	const before = snapshotOf(id);
	const sent = attempts.length;
	const cases: [Record<string, unknown>, RegExp][] = [
		[{ scope: "step", runner: "gemini" }, /invalid runner/],
		[{ scope: "step", runner: "codex", model: "claude-haiku-5-5" }, /not enabled for codex/],
		[{ scope: "step", runner: "codex", effort: "turbo" }, /invalid effort/],
		[{ scope: "step", runner: "cursor", effort: "high" }, /cursor has no effort levels/],
		[{ scope: "step" }, /runner is required/],
		[{ scope: "workflow", runner: "gemini" }, /invalid runner/],
		[{ scope: "workflow", runner: "codex", model: "claude-haiku-5-5" }, /not enabled for codex/],
		[{ scope: "workflow", runner: "codex", effort: "turbo" }, /invalid effort/],
		[{ scope: "workflow", runner: "cursor", effort: "high" }, /cursor has no effort levels/],
		[{ scope: "workflow" }, /runner is required/],
		[{ scope: "sideways", runner: "codex" }, /invalid scope/],
		[{ scope: "workflow", runner: "claude" }, /already runs claude/],
	];
	for (const [body, message] of cases) {
		const res = await retry(id, failed, body);
		assert.equal(res.status, 400, JSON.stringify(body));
		assert.match(String(res.json.error), message, JSON.stringify(body));
		assert.equal(snapshotOf(id), before, `nothing changed for ${JSON.stringify(body)}: the workflow, its steps and the agent of its hook`);
	}
	assert.equal(getStep(failed)!.status, "failed", "the step stays failed");
	assert.equal(attempts.length, sent, "nothing was sent to the broker");
});

test("a step that is not failed is refused with both scopes and keeps the status it had: nothing changes", async () => {
	const { id, first, next } = await failedWorkflow();
	assert.equal(getStep(first)!.status, "done", "a finished step");
	assert.equal(getStep(next)!.status, "pending", "a step still to run");
	const sent = attempts.length;
	for (const stepId of [first, next]) {
		for (const scope of ["step", "workflow"] as const) {
			const before = snapshotOf(id);
			const res = await retry(id, stepId, { scope, runner: "codex", effort: "low" });
			assert.equal(res.status, 400, `${scope} on ${stepId}: ${JSON.stringify(res.json)}`);
			assert.match(String(res.json.error), /only a failed step can be reopened/, `${scope} on ${stepId}`);
			assert.equal(snapshotOf(id), before, `${scope} on ${stepId}: the workflow, its steps and the agent of its hook are as they were`);
		}
	}
	assert.equal(getStep(first)!.status, "done", "the finished step keeps its status");
	assert.equal(getStep(next)!.status, "pending", "the pending step keeps its status");
	assert.equal(attempts.length, sent, "nothing was sent to the broker");
});

test("a workflow the operator pinned to failed or to completed is refused with both scopes, with Start's message, before anything changes", async () => {
	for (const status of ["failed", "completed"] as const) {
		for (const scope of ["step", "workflow"] as const) {
			const { id, failed } = await failedWorkflow();
			const pinned = await api("POST", `/api/workflows/${id}/status`, { status });
			assert.equal(pinned.status, 200, JSON.stringify(pinned.json));
			assert.equal(getWorkflow(id)!.statusManual, true, "the status is pinned by hand");
			const before = snapshotOf(id);
			const sent = attempts.length;
			const res = await retry(id, failed, { scope, runner: "codex", effort: "low" });
			assert.equal(res.status, 400, `${status} with scope ${scope}: ${JSON.stringify(res.json)}`);
			assert.equal(String(res.json.error), `workflow is ${status} — use restart instead`, `${status} with scope ${scope}`);
			assert.equal(snapshotOf(id), before, `${status} with scope ${scope}: the workflow, its steps and the agent of its hook are as they were`);
			assert.equal(getStep(failed)!.status, "failed", "the step stays failed");
			assert.equal(getStep(failed)!.kind, "task", "with its kind");
			assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude", "the workflow keeps its agent");
			assert.equal(attempts.length, sent, "nothing was sent to the broker");
		}
	}
});

test("permissions: without steps.edit or steps.execute a retry is a 403 and changes nothing; scope workflow also needs client.workflows.manage", async () => {
	const { id, failed } = await failedWorkflow();
	const before = snapshotOf(id);
	grant(["client.read", "client.workflows.steps.edit"]);
	const noExecute = await retry(id, failed, { scope: "step", runner: "codex" });
	assert.equal(noExecute.status, 403);
	assert.equal(noExecute.json.permission, "client.workflows.execute");
	grant(["client.read", "client.workflows.execute"]);
	const noEdit = await retry(id, failed, { scope: "step", runner: "codex" });
	assert.equal(noEdit.status, 403);
	assert.equal(noEdit.json.permission, "client.workflows.steps.edit");
	grant(["client.read", "client.workflows.steps.edit", "client.workflows.execute"]);
	const noManage = await retry(id, failed, { scope: "workflow", runner: "codex" });
	assert.equal(noManage.status, 403);
	assert.equal(noManage.json.permission, "client.workflows.manage");
	deleteDeviceLink();
	assert.equal(getStep(failed)!.status, "failed", "the step stays failed");
	assert.equal(snapshotOf(id), before, "the workflow, its steps and the agent of its hook are as they were");
});

// --- the general rule: a reopen carries the failed attempt once, after a change of agent only --------

test("a step reopened by hand without a change of agent carries no failed attempt", async () => {
	const { id, failed } = await failedWorkflow();
	const reopen = await api("POST", `/api/workflows/${id}/steps/${failed}/reopen`);
	assert.equal(reopen.status, 200, JSON.stringify(reopen.json));
	const since = attempts.length;
	const start = await api("POST", `/api/workflows/${id}/start`, { stepIds: [failed] });
	assert.equal(start.status, 200, JSON.stringify(start.json));
	await until(() => attempts.slice(since).some((a) => a.name === getWorkflow(id)!.agentName), "the reopened step");
	const run = attempts.slice(since).find((a) => a.name === getWorkflow(id)!.agentName)!;
	assert.equal(run.runner, "claude");
	assert.ok(!run.input.includes("BEGIN FAILED ATTEMPT"), "the conversation saw it: no block");
});

test("a step reopened by hand after a change of agent carries the failed attempt once", async () => {
	const { id, failed } = await failedWorkflow({ reason: "the reason-by-hand" });
	const change = await api("PATCH", `/api/workflows/${id}/agent`, { runner: "codex" });
	assert.equal(change.status, 200, JSON.stringify(change.json));
	assert.equal(change.json.applied, true);
	const reopen = await api("POST", `/api/workflows/${id}/steps/${failed}/reopen`);
	assert.equal(reopen.status, 200, JSON.stringify(reopen.json));
	const since = attempts.length;
	const start = await api("POST", `/api/workflows/${id}/start`, { stepIds: [failed] });
	assert.equal(start.status, 200, JSON.stringify(start.json));
	await until(() => attempts.slice(since).some((a) => a.name === getWorkflow(id)!.agentName), "the reopened step");
	const run = attempts.slice(since).find((a) => a.name === getWorkflow(id)!.agentName)!;
	assert.equal(run.runner, "codex");
	assert.equal(run.input.split("BEGIN FAILED ATTEMPT: ANSWER").length - 1, 1, "carried once");
	assert.match(run.input, /It ran with claude/);
	assert.match(run.input, /the reason-by-hand/);
});

test("a step relaunched by a recovery after a pending change was applied carries the failed attempt once", async () => {
	const wf = createWorkflow(`QA- retry recovery ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG" });
	const first = addStep(wf.id, "QA- the first step");
	const failed = addStep(wf.id, "QA- the step a recovery relaunches", { acceptanceCriteria: "says six", maxRetries: 0, recoverOnFailure: true });
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, first.id, failed.id]);
	await until(() => attempts.length >= 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-r" }, cfg, log);
	await until(() => attemptsOf(wf.id).length >= 2, "the first step");
	await onStepResult(first.id, { ok: true, result: "one", sessionId: "sess-r" }, cfg, log);
	await until(() => attemptsOf(wf.id).length >= 3, "the failing step");
	await onStepResult(failed.id, { ok: true, result: "five", sessionId: "sess-r" }, cfg, log);
	await until(() => attemptsOf(wf.id).length >= 4, "its judge");
	await onStepResult(failed.id, { ok: true, result: JSON.stringify({ ok: false, reason: "the reason-of-the-recovery" }), sessionId: "sess-r" }, cfg, log);
	const recoveryHook = `${getWorkflow(wf.id)!.agentName}-recovery`;
	await until(() => attempts.some((a) => a.name === recoveryHook), "the recovery run");
	await until(() => getWorkflow(wf.id)!.status === "recovering", "the recovery in flight");
	const recovery = (await import("./db.ts")).listRecoveries(wf.id).find((r) => r.status === "running")!;

	// A change of agent while the recovery runs is pending; the relaunch applies it before the step runs again.
	const change = await api("PATCH", `/api/workflows/${wf.id}/agent`, { runner: "codex" });
	assert.equal(change.json.applied, false, "pending while the recovery runs");
	const since = attempts.length;
	await relaunchFromRecovery(recovery.id, "the summary of the recovery", cfg, log);
	await until(() => attempts.slice(since).some((a) => a.name === getWorkflow(wf.id)!.agentName), "the relaunched step");
	const relaunched = attempts.slice(since).find((a) => a.name === getWorkflow(wf.id)!.agentName)!;
	assert.equal(hookRuntime(getWorkflow(wf.id)!.hookUrl).harness, "codex", "the change applied before the relaunch");
	assert.equal(relaunched.runner, "codex");
	assert.equal(relaunched.input.split("BEGIN FAILED ATTEMPT: ANSWER").length - 1, 1, "the failed attempt, once");
	assert.match(relaunched.input, /It ran with claude/);
});

/**
 * The copies of a workflow and its planner, after a change of agent (contract B8):
 *
 * - A restart starts a brand-new conversation on the current agent, with the context and without a handoff, and never
 *   resumes the adopted conversation (it belongs to the earlier agent).
 * - A clone (the route and the function) and a scheduled instance take the current agent, never a change that is still
 *   pending.
 * - A Target's planner is an ordinary workflow: its agent changes in the same way, and the wake that goes to it runs on
 *   the new agent.
 *
 * Read on the fake awb broker's requests (each records the agent its hook names at that moment), like agent-change.test.ts.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-agent-copies-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });

const hooksFile = path.join(awbHome, "hooks.json");

type Json = Record<string, unknown>;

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

const { addTargetLog, createTarget, setTargetPlanner } = await import("./targets-store.ts");
const { deliverPendingWakes, installTargetWakes, queueOperatorNoteWake, uninstallTargetWakes } = await import("./target-wake.ts");
const { getContextStep, getWorkflow, updateWorkflowSchedule, open } = await import("./db.ts");
const { hookRuntime } = await import("./awb.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { addStep, cloneScheduledInstance, createWorkflow, onStepResult, restartWorkflow, startWorkflow } = await import("./workflow.ts");

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
const hub = `http://127.0.0.1:${cfg.port}`;
installTargetWakes(cfg, log);

afterEach(() => {
	open().prepare("DELETE FROM report_events").run();
});

test.after(() => {
	uninstallTargetWakes();
	server.close();
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

function admin(): Record<string, string> {
	return { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` };
}

async function api(method: string, url: string, body?: unknown) {
	const res = await fetch(`${hub}${url}`, { method, headers: admin(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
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

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!check()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function requestsOf(workflowId: string): BrokerRequest[] {
	const name = getWorkflow(workflowId)!.agentName;
	return brokerRequests.filter((r) => r.name === name);
}

async function enabledModel(runner: string): Promise<string> {
	const { json } = await api("GET", "/api/runners?models=1");
	const found = (json.runners as { id: string; models: { id: string }[] }[]).find((r) => r.id === runner);
	const id = found?.models[0]?.id;
	assert.ok(id, `${runner} has an enabled model`);
	return id;
}

/** A workflow whose context turn and first step have run on claude, with its conversation context set. */
async function ranOnClaude(context: string | null): Promise<{ id: string; first: string }> {
	const wf = createWorkflow(`QA- copies ${++seq}`, { workdir: freshWorkdir(), runner: "claude", effort: "high", conversationContext: context });
	const first = addStep(wf.id, "QA- the first step");
	const ctx = getContextStep(wf.id);
	const selection = ctx ? [ctx.id, first.id] : [first.id];
	await startWorkflow(wf.id, cfg, log, selection);
	if (ctx) {
		await until(() => requestsOf(wf.id).length === 1, "the context turn");
		await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-copies-claude" }, cfg, log);
	}
	await until(() => requestsOf(wf.id).length === (ctx ? 2 : 1), "the first step");
	await onStepResult(first.id, { ok: true, result: "one", sessionId: "sess-copies-claude" }, cfg, log);
	return { id: wf.id, first: first.id };
}

// --- a restart after a change -----------------------------------------------------------------------------

test("a restart after a change starts a new conversation on the current agent, with the context and no handoff", async () => {
	const { id, first } = await ranOnClaude("BACKGROUND-OF-THE-COPY");
	const codexModel = await enabledModel("codex");
	const change = await api("PATCH", `/api/workflows/${id}/agent`, { runner: "codex", model: codexModel, effort: "low" });
	assert.equal(change.json.applied, true, "at rest: applied");
	const since = brokerRequests.length;

	await restartWorkflow(id, cfg, log, [first]);
	await until(() => brokerRequests.slice(since).some((r) => r.name === getWorkflow(id)!.agentName), "the restarted run");
	const after = brokerRequests.slice(since).filter((r) => r.name === getWorkflow(id)!.agentName);
	assert.ok(after.length >= 1, "the restart launched a run");
	assert.ok(after.every((r) => r.runner === "codex"), "every run after the restart is on the new agent: the old one is not called again");
	assert.equal(after[0]!.session, null, "a new conversation: no session of the old agent is resumed");
	assert.match(after[0]!.input, /BACKGROUND-OF-THE-COPY/, "the context is given again");
	assert.ok(
		after.every((r) => !r.input.includes("worked on this workflow before")),
		"no handoff: the restart owes none",
	);
	assert.equal(getWorkflow(id)!.adoptedSessionId, null, "no adopted conversation");
});

test("a restart after a change never resumes an adopted conversation: the change ended it", async () => {
	const wf = createWorkflow(`QA- adopted ${++seq}`, {
		workdir: freshWorkdir(),
		runner: "claude",
		adoptedSessionId: "adopted-claude-session",
	});
	assert.equal(getWorkflow(wf.id)!.adoptedSessionId, "adopted-claude-session", "the workflow runs on an adopted conversation");
	const codexModel = await enabledModel("codex");
	const change = await api("PATCH", `/api/workflows/${wf.id}/agent`, { runner: "codex", model: codexModel });
	assert.equal(change.json.applied, true);
	assert.equal(getWorkflow(wf.id)!.adoptedSessionId, null, "the change ends the adopted conversation");

	const step = addStep(wf.id, "QA- a step after the change");
	await startWorkflow(wf.id, cfg, log, [step.id]);
	await until(() => requestsOf(wf.id).length === 1, "the step");
	assert.equal(requestsOf(wf.id)[0]!.runner, "codex");
	assert.equal(requestsOf(wf.id)[0]!.session, null, "the adopted session is not resumed");
});

// --- a clone and a scheduled instance -------------------------------------------------------------------

test("a clone takes the current agent and no pending change; the source keeps its pending change", async () => {
	const wf = createWorkflow(`QA- clone pending ${++seq}`, { workdir: freshWorkdir(), runner: "claude", effort: "high" });
	const running = addStep(wf.id, "QA- a step that is running");
	await startWorkflow(wf.id, cfg, log, [running.id]);
	await until(() => requestsOf(wf.id).length === 1, "the running step");
	const codexModel = await enabledModel("codex");
	const pending = await api("PATCH", `/api/workflows/${wf.id}/agent`, { runner: "codex", model: codexModel });
	assert.equal(pending.json.applied, false, "a step runs: the change waits");

	const clone = await api("POST", `/api/workflows/${wf.id}/clone`, { name: "QA- clone of a pending change", runner: "claude", sandbox: "host" });
	assert.equal(clone.status, 200, JSON.stringify(clone.json));
	const copy = getWorkflow(String((clone.json.workflow as Json).id))!;
	assert.equal(hookRuntime(copy.hookUrl).harness, "claude", "the clone runs the current agent");
	assert.equal(copy.agentChange, null, "no pending change in the clone");
	assert.ok(getWorkflow(wf.id)!.agentChange, "the source keeps its pending change");
	await onStepResult(running.id, { ok: true, result: "done", sessionId: "sess-clone" }, cfg, log);
});

test("a scheduled instance takes the current agent and no pending change", async () => {
	const wf = createWorkflow(`QA- scheduled ${++seq}`, { workdir: freshWorkdir(), runner: "claude", effort: "high" });
	const running = addStep(wf.id, "QA- a step that is running");
	await startWorkflow(wf.id, cfg, log, [running.id]);
	await until(() => requestsOf(wf.id).length === 1, "the running step");
	const codexModel = await enabledModel("codex");
	assert.equal((await api("PATCH", `/api/workflows/${wf.id}/agent`, { runner: "codex", model: codexModel })).json.applied, false);

	updateWorkflowSchedule(wf.id, {
		seriesId: "series-copies",
		seriesName: "QA- series",
		schedule: { kind: "daily", time: "09:00" },
		scheduleTimezone: "UTC",
		includePrevious: true,
		managedBy: "local",
	});
	const when = new Date(Date.now() + 24 * 3600 * 1000);
	const instance = cloneScheduledInstance(wf.id, when);
	assert.equal(hookRuntime(instance.hookUrl).harness, "claude", "the instance runs the current agent");
	assert.equal(getWorkflow(instance.id)!.agentChange, null, "no pending change in the instance");
	assert.equal(getWorkflow(instance.id)!.seriesId, "series-copies", "it is an instance of the series");
	await onStepResult(running.id, { ok: true, result: "done", sessionId: "sess-scheduled" }, cfg, log);
});

// --- a Target's planner ---------------------------------------------------------------------------------

test("a planner whose agent changed is woken with the new one: the wake runs on codex, in a new conversation", async () => {
	const planner = await ranOnClaude(null);
	const plannerWorkflow = getWorkflow(planner.id)!;
	const codexModel = await enabledModel("codex");
	const change = await api("PATCH", `/api/workflows/${planner.id}/agent`, { runner: "codex", model: codexModel, effort: "low" });
	assert.equal(change.json.applied, true, "the planner is at rest: applied");
	assert.equal(hookRuntime(getWorkflow(planner.id)!.hookUrl).harness, "codex");

	const target = createTarget({ name: "QA- planner target", status: "active" });
	setTargetPlanner(target.id, planner.id);
	const since = brokerRequests.length;
	const wake = queueOperatorNoteWake(target.id, addTargetLog(target.id, { kind: "operator", message: "a note for the planner" }));
	assert.ok(wake, "the note queues a wake for the planner");
	const delivered = await deliverPendingWakes(target.id, { cfg, log });
	assert.equal(delivered, 1, "the wake is delivered once");

	await until(() => brokerRequests.slice(since).some((r) => r.name === plannerWorkflow.agentName), "the planner's wake");
	const woken = brokerRequests.slice(since).filter((r) => r.name === plannerWorkflow.agentName);
	assert.ok(woken.every((r) => r.runner === "codex"), "the planner is woken with the new agent");
	assert.equal(woken[0]!.session, null, "the wake starts a new conversation");
	assert.match(woken[0]!.input, /a note for the planner/, "the wake carries the note");
});

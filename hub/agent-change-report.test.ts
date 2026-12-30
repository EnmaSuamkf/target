/**
 * What the report server is told about the agent of a workflow (contracts A1, A2 and A3) and which agent ran each session
 * (B6), read as the server receives it: the outbox is delivered through `flush` to a fake report server that decodes each
 * batch and records its events.
 *
 * - An applied change sends `workflow.updated` with the new agent, then one `workflow.agent_changed` with exactly
 *   { from, to, model, effort, step_id, step_number } and no `agent` key; a null model or effort is null.
 * - A pending or cancelled change sends neither; a retry with scope "step" sends no `workflow.agent_changed`, a retry
 *   with scope "workflow" is an applied change and sends it once.
 * - The change is reported whatever applied it: the route, the end of the step that ran, the retry, and the start of the
 *   hub (a pending change applied at boot).
 * - `recovery_agent` is in `workflow.created`, `workflow.updated` and `workflow.plan`: null for the workflow's agent.
 * - The usage of each session names the agent that ran it.
 * - A hub that starts on a database that already reported sends nothing again: a null recovery agent is left out of the
 *   digests, so their values are the ones the earlier version stored.
 *
 * Hermetic like agent-change.test.ts: a throwaway HOME, TARGET_HOME and AWB_HOME, and a fake awb broker on a random port.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-agent-change-report-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
// Reporting on: the outbox is filled, and delivered only to the fake server below.
process.env.TARGET_REPORT_URL = "https://ingest.example.com/report";
process.env.TARGET_REPORT_TOKEN = "secret";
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

const { flush } = await import("./reporter.ts");
const { getReportedDigests, getStep, getWorkflow, open, setStepSelection, setWorkflowAgentChange } = await import("./db.ts");
const { hookRuntime } = await import("./awb.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const {
	addStep,
	announceWorkflows,
	onStepResult,
	resetPlanDigestCacheForTests,
	runStep,
	settlePendingAgentChanges,
	startWorkflow,
} = await import("./workflow.ts");

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
const hub = `http://127.0.0.1:${cfg.port}`;

afterEach(() => {
	open().prepare("DELETE FROM report_events").run();
});

test.after(() => {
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

async function created(body: Json = {}): Promise<Json> {
	const { status, json } = await api("POST", "/api/workflows", {
		name: `QA- report ${++seq}`,
		workdir: freshWorkdir(),
		runner: "claude",
		effort: "high",
		...body,
	});
	assert.equal(status, 200, JSON.stringify(json));
	return json.workflow as Json;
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

/** One event as the report server receives it: the wire shape of the reporter. */
interface Wire {
	id: string;
	kind: string;
	workflow_id: string | null;
	session_id: string | null;
	data: Json;
}

/**
 * Delivers the outbox to a fake report server and returns what it received, decoded, in the order it arrived. The
 * server accepts every event, as the real one does.
 */
async function received(): Promise<Wire[]> {
	const got: Wire[] = [];
	await flush({
		config: { enabled: true, url: process.env.TARGET_REPORT_URL!, token: "secret", intervalMs: 30_000, includeConversations: "digest", instanceId: "fixed-instance" },
		fetchImpl: async (_url, init) => {
			const body = JSON.parse(String(init.body)) as { events: Wire[] };
			got.push(...body.events);
			return new Response(JSON.stringify({ accepted: body.events.map((e) => e.id), rejected: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
	});
	return got;
}

/** The events of one workflow among `events`, optionally of one kind. */
function eventsOf(events: Wire[], workflowId: string, kind?: string): Wire[] {
	return events.filter((e) => e.workflow_id === workflowId && (kind === undefined || e.kind === kind));
}

/** The workflow's agent-related events in the order they were queued: its metadata and the change. */
function agentEvents(events: Wire[], workflowId: string): Wire[] {
	return events.filter((e) => e.workflow_id === workflowId && (e.kind === "workflow.agent_changed" || (e.kind === "workflow.updated" && "agent" in e.data)));
}

async function patchAgent(id: string, body: Json) {
	return api("PATCH", `/api/workflows/${id}/agent`, body);
}

/** A workflow whose first step has run and finished on claude, and a second step still to run. */
async function finishedWorkflow(): Promise<{ id: string; first: string; second: string }> {
	const id = String((await created()).id);
	const first = addStep(id, "QA- the first step");
	const second = addStep(id, "QA- the second step");
	await startWorkflow(id, cfg, log, [first.id]);
	await until(() => requestsOf(id).length === 1, "the first step");
	await onStepResult(first.id, { ok: true, result: "one", sessionId: "sess-report-claude" }, cfg, log);
	// The second step is selected for the next run: it is the one that runs with the new agent.
	setStepSelection(id, [second.id]);
	return { id, first: first.id, second: second.id };
}

// --- A1 and A2: an applied change ----------------------------------------------------------------------

test("an applied change sends workflow.updated with the new agent, then one workflow.agent_changed with exactly the contract's fields and no agent key", async () => {
	const { id, second } = await finishedWorkflow();
	const codexModel = await enabledModel("codex");
	await received(); // the outbox so far is not what this test is about
	const answer = await patchAgent(id, { runner: "codex", model: codexModel, effort: "low" });
	assert.equal(answer.json.applied, true, "at rest: applied");

	const got = agentEvents(await received(), id);
	assert.deepEqual(
		got.map((e) => e.kind),
		["workflow.updated", "workflow.agent_changed"],
		"the metadata with the new agent, then the change, once each",
	);
	assert.equal(got[0].data.agent, "codex", "the metadata names the new agent");
	const changed = got[1];
	assert.deepEqual(changed.data, {
		from: "claude",
		to: "codex",
		model: codexModel,
		effort: "low",
		step_id: second,
		step_number: getStep(second)!.orderIndex + 1,
	});
	assert.equal("agent" in changed.data, false, "no agent key: the server reads that key from every event");
});

test("a change with no step pending sends step_id and step_number null; an absent model and effort are null", async () => {
	const id = String((await created({ effort: "high" })).id);
	const only = addStep(id, "QA- the only step");
	await startWorkflow(id, cfg, log, [only.id]);
	await until(() => requestsOf(id).length === 1, "the only step");
	await onStepResult(only.id, { ok: true, result: "one", sessionId: "sess-no-next" }, cfg, log);
	await received();

	const answer = await patchAgent(id, { runner: "codex" });
	assert.equal(answer.json.applied, true);
	const changed = agentEvents(await received(), id).find((e) => e.kind === "workflow.agent_changed")!;
	assert.deepEqual(changed.data, { from: "claude", to: "codex", model: null, effort: null, step_id: null, step_number: null });
});

test("a pending change, a second one and a cancelled one send neither workflow.updated with the agent nor workflow.agent_changed", async () => {
	const id = String((await created()).id);
	const running = addStep(id, "QA- a step that is still running");
	await startWorkflow(id, cfg, log, [running.id]);
	await until(() => requestsOf(id).length === 1, "the running step");
	await received();

	const pending = await patchAgent(id, { runner: "codex" });
	assert.equal(pending.json.applied, false, "a step runs: the change waits");
	const replaced = await patchAgent(id, { runner: "cursor" });
	assert.equal(replaced.json.applied, false);
	const cancelled = await api("DELETE", `/api/workflows/${id}/agent`);
	assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
	assert.deepEqual(agentEvents(await received(), id), [], "nothing was reported for the pending or the cancelled change");

	await onStepResult(running.id, { ok: true, result: "done", sessionId: "sess-pending" }, cfg, log);
});

test("the pending change is reported when the step that ran ends, after the step's own events", async () => {
	const id = String((await created()).id);
	const running = addStep(id, "QA- the step during which the change is asked");
	const next = addStep(id, "QA- the step after it");
	await startWorkflow(id, cfg, log, [running.id, next.id]);
	await until(() => requestsOf(id).length === 1, "the running step");
	await received();
	assert.equal((await patchAgent(id, { runner: "codex" })).json.applied, false);

	await onStepResult(running.id, { ok: true, result: "done", sessionId: "sess-end" }, cfg, log);
	assert.equal(getWorkflow(id)!.agentChange, null, "the change was applied when the step ended");
	const got = agentEvents(await received(), id);
	assert.deepEqual(got.map((e) => e.kind), ["workflow.updated", "workflow.agent_changed"]);
	assert.equal((got[1].data as Json).step_id, next.id, "the next step is the one that runs with the new agent");
});

test("the start of the hub applies a pending change that was left at rest and reports it", async () => {
	const id = String((await created()).id);
	const step = addStep(id, "QA- a step that finished before the hub stopped");
	await startWorkflow(id, cfg, log, [step.id]);
	await until(() => requestsOf(id).length === 1, "the step");
	await onStepResult(step.id, { ok: true, result: "one", sessionId: "sess-boot" }, cfg, log);
	// A change still stored when the hub stopped, with nothing in flight any more.
	setWorkflowAgentChange(id, { runner: "codex", model: null, effort: null, requestedAt: new Date().toISOString(), recoveryModel: null, recoveryEffort: null });
	await received();

	assert.ok(settlePendingAgentChanges(log, cfg) >= 1, "the boot applies it");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "codex");
	const got = agentEvents(await received(), id);
	assert.deepEqual(got.map((e) => e.kind), ["workflow.updated", "workflow.agent_changed"], "reported at the boot, once");
});

// --- a retry: scope "step" sends no change; scope "workflow" is one ------------------------------------

test("a retry with scope step sends no workflow.agent_changed; a retry with scope workflow sends the one change", async () => {
	const id = String((await created()).id);
	const failing = addStep(id, "QA- a step that fails its judge", { acceptanceCriteria: "the answer says six", maxRetries: 0 });
	await startWorkflow(id, cfg, log, [failing.id]);
	await until(() => requestsOf(id).length === 1, "the step");
	await onStepResult(failing.id, { ok: true, result: "five", sessionId: "sess-retry" }, cfg, log);
	await until(() => requestsOf(id).length === 2, "the judge");
	await onStepResult(failing.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not six" }), sessionId: "sess-retry" }, cfg, log);
	await until(() => getStep(failing.id)?.status === "failed", "the failure");
	await received();

	const onlyStep = await api("POST", `/api/workflows/${id}/steps/${failing.id}/retry-agent`, { scope: "step", runner: "codex", effort: "low" });
	assert.equal(onlyStep.status, 200, JSON.stringify(onlyStep.json));
	assert.deepEqual(agentEvents(await received(), id), [], "a retry of one step is not a change of the workflow's agent");
	assert.equal(hookRuntime(getWorkflow(id)!.hookUrl).harness, "claude", "the workflow keeps its agent");

	await onStepResult(failing.id, { ok: true, result: "six", sessionId: "sess-retry-2" }, cfg, log);
	await onStepResult(failing.id, { ok: true, result: JSON.stringify({ ok: true, reason: "" }), sessionId: "sess-retry-2" }, cfg, log);
	await until(() => getStep(failing.id)?.status === "done", "the retried step");
	await received();

	// A second failure, retried from here on: the workflow changes, and that is one change.
	const again = addStep(id, "QA- a second step that fails its judge", { acceptanceCriteria: "the answer says seven", maxRetries: 0 });
	await startWorkflow(id, cfg, log, [again.id]);
	await until(() => requestsOf(id).some((r) => r.input.includes("second step")), "the second step");
	await onStepResult(again.id, { ok: true, result: "five", sessionId: "sess-retry-3" }, cfg, log);
	await until(() => requestsOf(id).some((r) => r.input.includes("judge") || r.input.includes("seven")), "the judge of the second step");
	await onStepResult(again.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not seven" }), sessionId: "sess-retry-3" }, cfg, log);
	await until(() => getStep(again.id)?.status === "failed", "the second failure");
	await received();

	const fromHere = await api("POST", `/api/workflows/${id}/steps/${again.id}/retry-agent`, { scope: "workflow", runner: "codex", effort: "low" });
	assert.equal(fromHere.status, 200, JSON.stringify(fromHere.json));
	const changes = agentEvents(await received(), id);
	assert.deepEqual(changes.map((e) => e.kind), ["workflow.updated", "workflow.agent_changed"], "one change of the workflow's agent");
	assert.equal((changes[1].data as Json).to, "codex");
});

// --- A3: recovery_agent in the three payloads ----------------------------------------------------------

test("recovery_agent is in workflow.created, workflow.updated and workflow.plan: null for the workflow's agent, the recovery's agent otherwise", async () => {
	const { status, json } = await api("POST", "/api/workflows", { name: `QA- recovery report ${++seq}`, workdir: freshWorkdir(), runner: "claude" });
	assert.equal(status, 200, JSON.stringify(json));
	const id = String((json.workflow as Json).id);
	const atCreate = await received();
	const createdEvent = atCreate.find((e) => e.kind === "workflow.created" && e.workflow_id === id);
	assert.ok(createdEvent, "the create is reported");
	assert.equal(createdEvent.data.recovery_agent, null, "created: null for the workflow's agent");
	const planAtCreate = eventsOf(atCreate, id, "workflow.plan");
	assert.ok(planAtCreate.length >= 1, "the plan is reported at the create");
	assert.equal(planAtCreate[planAtCreate.length - 1].data.recovery_agent, null, "plan: null for the workflow's agent");

	const set = await api("PATCH", `/api/workflows/${id}/recovery-agent`, { recoveryRunner: "codex" });
	assert.equal(set.status, 200, JSON.stringify(set.json));
	const sent = await received();
	const updated = eventsOf(sent, id, "workflow.updated");
	assert.ok(updated.length >= 1, "the change of the recovery agent is reported");
	assert.equal(updated[updated.length - 1].data.recovery_agent, "codex", "updated: the recovery's agent");
	const plans = eventsOf(sent, id, "workflow.plan");
	assert.ok(plans.length >= 1, "the plan is reported with it");
	assert.equal(plans[plans.length - 1].data.recovery_agent, "codex", "plan: the recovery's agent");

	await api("PATCH", `/api/workflows/${id}/recovery-agent`, { recoveryRunner: null });
	const back = await received();
	assert.equal(eventsOf(back, id, "workflow.updated").at(-1)!.data.recovery_agent, null, "back to the workflow's agent: null");
});

// --- B6: the usage of each session names its agent ------------------------------------------------------

test("the usage of each session names the agent that ran it: the earlier one after a change, the new one for its own run", async () => {
	await received();
	const { id } = await finishedWorkflow();
	await patchAgent(id, { runner: "codex" });
	const later = addStep(id, "QA- the step on the new agent");
	await runStep(id, later.id, cfg, log);
	await until(() => requestsOf(id).some((r) => r.runner === "codex"), "the step on codex");
	await onStepResult(later.id, { ok: true, result: "two", sessionId: "sess-report-codex" }, cfg, log);

	const usage = (await received()).filter((e) => e.kind === "usage.snapshot" && e.workflow_id === id);
	const bySession = new Map(usage.map((e) => [e.session_id, e.data.agent]));
	assert.equal(bySession.get("sess-report-claude"), "claude", "the session of the earlier agent names claude");
	assert.equal(bySession.get("sess-report-codex"), "codex", "the session of the new agent names codex");
});

// --- a hub that starts on a database that already reported ------------------------------------------------

test("a hub that starts on a database that already reported sends nothing again: a null recovery agent is not in the digests", async () => {
	const { status, json } = await api("POST", "/api/workflows", { name: `QA- digests ${++seq}`, workdir: freshWorkdir(), runner: "claude" });
	assert.equal(status, 200, JSON.stringify(json));
	const id = String((json.workflow as Json).id);

	await received();
	announceWorkflows();
	const first = eventsOf(await received(), id);
	assert.ok(first.some((e) => e.kind === "workflow.updated"), "the first announce sends the workflow");
	const stored = getReportedDigests(id);
	assert.doesNotMatch(stored.meta ?? "", /recovery_agent/, "the metadata digest has no recovery_agent while it is null");
	assert.doesNotMatch(stored.plan ?? "", /recovery_agent/, "the plan digest has no recovery_agent while it is null");

	// A restart: the digests of the earlier version are the ones stored, so nothing goes out again.
	resetPlanDigestCacheForTests();
	await received();
	announceWorkflows();
	assert.deepEqual(eventsOf(await received(), id), [], "a restart sends nothing for it");

	// A recovery agent of its own is a real change: it is reported once, and then the digest holds it.
	const set = await api("PATCH", `/api/workflows/${id}/recovery-agent`, { recoveryRunner: "codex" });
	assert.equal(set.status, 200, JSON.stringify(set.json));
	await received();
	resetPlanDigestCacheForTests();
	announceWorkflows();
	assert.deepEqual(eventsOf(await received(), id), [], "already reported with the new agent");
	assert.match(getReportedDigests(id).meta ?? "", /recovery_agent/, "a set recovery agent is in the digest");
});

/**
 * Standalone steps: the contract with target-server, and every place a step
 * travels to besides the engine. The names here are the contract, spelled out
 * rather than imported: a rename has to fail this file.
 *
 *  1. the plan snapshot (`workflow.plan`) of a standalone step;
 *  2. the remote commands that add and edit one, and what they refuse;
 *  3. `capabilities.step_kinds`, in the sync register and heartbeat;
 *  4. templates and template bundles: save, export, import, catalog sync, apply;
 *  5. clones;
 *  6. the instances of a scheduled series.
 *
 * Hermetic: throwaway HOME, TARGET_HOME and AWB_HOME, the hub's real HTTP server
 * on a random port, and a target-server that is a function. The commands go
 * through whole sync ticks, so what a refusal says is read where the server
 * reads it: in the ack.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { Step, Workflow } from "./db.ts";
import type { FetchLike, SyncCommand } from "./sync.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-standalone-contract-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}

const db = await import("./db.ts");
const { getStep, getSyncStepMap, getTemplate, getWorkflow, getWorkflowByRemoteId, listSteps, listTemplates, listWorkflows, open } = db;
const { syncServerCatalog } = await import("./catalog-sync.ts");
const { loadConfig } = await import("./config.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");
const { getPipeline, insertPipeline, listPipelines } = await import("./pipeline-store.ts");
const { recordServerCapabilities } = await import("./server-capabilities.ts");
const { createServer } = await import("./server.ts");
const { runSyncTick } = await import("./sync.ts");
const { addStep, cloneScheduledInstance, cloneWorkflow, createWorkflow, editStep, setSchedule } = await import("./workflow.ts");

type Json = Record<string, unknown>;

const cfg = loadConfig();
const server = createServer(cfg, () => {});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
test.after(() => {
	server.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// Reporting on, to an address nothing listens on: the events land in
// report_events, which is where the plan snapshots are read.
db.saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- helpers --------------------------------------------------------------------

async function api(method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
	const res = await fetch(`http://127.0.0.1:${cfg.port}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: res.status, json: (await res.json()) as Json };
}

let seq = 0;

/** A local workflow: claude, Read-only and on the host unless told otherwise. */
function workflowWith(options: Parameters<typeof createWorkflow>[1] = {}): Workflow {
	return createWorkflow(`QA contract ${++seq}`, { workdir: fs.mkdtempSync(path.join(tmpHome, "wd-")), ...options });
}

/** The steps somebody wrote, in order: all but the hub's own context step. */
function steps(workflowId: string): Step[] {
	return listSteps(workflowId).filter((s) => s.kind !== "context");
}

/** A step's kind and four settings, in the order of the contract. */
function settings(step: object): unknown[] {
	const s = step as Json;
	return [s.kind, s.standaloneRunner ?? null, s.standaloneModel ?? null, s.standalonePermissionMode ?? null, s.standaloneSandbox ?? null];
}

/** Four settings that any workflow here may give a step: none asks for more than it has. */
const SAFE = { standaloneRunner: "claude", standaloneModel: "opus", standalonePermissionMode: "plan", standaloneSandbox: "docker" };
const SAFE_WIRE = { standalone_runner: "claude", standalone_model: "opus", standalone_permission_mode: "plan", standalone_sandbox: "docker" };
const SAFE_STEP = ["standalone", "claude", "opus", "plan", "docker"];
const INHERITS = ["standalone", null, null, null, null];
const WIRE_KEYS = ["standalone_runner", "standalone_model", "standalone_permission_mode", "standalone_sandbox"];
// A template's standalone step also carries its effort (contract row E3), null when it sets none.
const API_KEYS = ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox", "standaloneEffort"];

function keysNamed(object: Json): string[] {
	return Object.keys(object).filter((k) => k.startsWith("standalone"));
}

const pipeline = insertPipeline({ source: "name: qa-contract\nsteps:\n  - run: echo ok\n" });

// --- the target-server -------------------------------------------------------------

const inbox: SyncCommand[] = [];
const acks = new Map<string, Json>();
const registers: Json[] = [];
const heartbeats: Json[] = [];
const pushed: Json[] = [];

const targetServer: FetchLike = async (url, init) => {
	const { pathname } = new URL(url);
	const body = init.body ? (JSON.parse(String(init.body)) as Json) : {};
	const answer = (value: unknown) =>
		new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
	if (pathname === "/api/sync/register") {
		registers.push(body);
		return answer({ client_id: "qa-client", client_token: "qa-token" });
	}
	if (pathname === "/api/sync/heartbeat") {
		heartbeats.push(body);
		return answer({ ok: true, server_capabilities: { events: ["schedule.instance_created"] } });
	}
	if (pathname === "/api/sync/commands") return answer({ commands: inbox.splice(0) });
	if (pathname === "/api/sync/events") {
		const events = body.events as Json[];
		pushed.push(...events);
		return answer({ accepted: events.map((e) => e.id), rejected: [], duplicates: [] });
	}
	const ack = /^\/api\/sync\/commands\/([^/]+)\/ack$/.exec(pathname);
	if (ack) {
		acks.set(ack[1]!, body);
		return answer({});
	}
	return new Response("{}", { status: 404 });
};

const REMOTE = "https://target-server.example";

async function syncTick(): Promise<void> {
	await runSyncTick({ hubConfig: cfg, fetchImpl: targetServer, config: { enabled: true, url: REMOTE, token: "", intervalMs: 10_000 } });
}

/** One command, sent and acknowledged as target-server sees it: `error` is the message it receives. */
async function send(type: string, remoteId: string, payload: Json): Promise<{ status: unknown; error: string }> {
	const id = `cmd_${++seq}`;
	inbox.push({ id, type, remote_id: remoteId, sequence: seq, payload, status: "delivered" });
	await syncTick();
	const ack = acks.get(id);
	assert.ok(ack, `${type} was acknowledged`);
	return { status: ack.status, error: String((ack.error as Json | undefined)?.message ?? "") };
}

async function apply(type: string, remoteId: string, payload: Json): Promise<void> {
	const ack = await send(type, remoteId, payload);
	assert.equal(ack.status, "applied", ack.error);
}

async function refuse(type: string, remoteId: string, payload: Json, reason: RegExp): Promise<void> {
	const ack = await send(type, remoteId, payload);
	assert.equal(ack.status, "failed", `${type} ${JSON.stringify(payload)} was applied`);
	assert.match(ack.error, reason);
}

/** A workflow target-server may send commands for. */
function remote(options: Parameters<typeof createWorkflow>[1] = {}): { id: string; remoteId: string } {
	const { id } = workflowWith(options);
	const remoteId = `rwf_${++seq}`;
	db.setWorkflowRemoteMeta(id, { origin: "remote", remoteId, remoteSyncedAt: new Date().toISOString() });
	return { id, remoteId };
}

/** The step a step_key names. */
function keyed(remoteId: string, stepKey: string): Step {
	const step = getStep(getSyncStepMap(remoteId)[stepKey] ?? "");
	if (!step) throw new Error(`no step '${stepKey}' in ${remoteId}`);
	return step;
}

/** A standalone step the OPERATOR gave more than its Read-only workflow has, under a step_key. */
function escalated(where: { id: string; remoteId: string }, stepKey = "k_more"): Step {
	const step = addStep(where.id, "does more than the workflow", {
		kind: "standalone",
		standalonePermissionMode: "acceptEdits",
		acceptBypassRisk: true,
	});
	db.setSyncStepKey(where.remoteId, stepKey, step.id);
	return step;
}

// --- 1. the plan snapshot -------------------------------------------------------------

/** The steps of the last `workflow.plan` reported. */
function plan(workflowId: string): Json[] {
	const rows = open()
		.prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = 'workflow.plan' ORDER BY created_at, rowid")
		.all(workflowId) as { payload: string }[];
	const last = rows.at(-1);
	if (!last) throw new Error("no plan was reported");
	return (JSON.parse(last.payload) as { steps: Json[] }).steps;
}

test("plan: a standalone step carries its kind and its four settings as they were set, and no other step does", () => {
	const workflow = workflowWith({ conversationContext: "background", model: "haiku" });
	const own = addStep(workflow.id, "sets all four", { kind: "standalone", ...SAFE });
	const inherits = addStep(workflow.id, "sets none", { kind: "standalone" });
	addStep(workflow.id, "an agent step");
	addStep(workflow.id, "a command step", { kind: "command", pipelineId: pipeline.id });

	const steps = plan(workflow.id);
	const of = (id: string) => steps.find((s) => s.step_id === id)!;
	assert.equal(of(own.id).kind, "standalone");
	assert.equal(of(own.id).use_subagent, false);
	assert.deepEqual(Object.fromEntries(WIRE_KEYS.map((k) => [k, of(own.id)[k]])), SAFE_WIRE);
	// Null, not left out and not the workflow's own value: that is what "inherited" looks like.
	assert.equal(of(inherits.id).kind, "standalone");
	assert.deepEqual(Object.fromEntries(keysNamed(of(inherits.id)).map((k) => [k, of(inherits.id)[k]])), {
		standalone_runner: null,
		standalone_model: null,
		standalone_permission_mode: null,
		standalone_sandbox: null,
		// Agent effort, row E5: wherever standalone_model travels.
		standalone_effort: null,
	});
	const others = steps.filter((s) => s.kind !== "standalone");
	assert.deepEqual(others.map((s) => s.kind), ["context", "task", "command"]);
	for (const step of others) assert.deepEqual(keysNamed(step), [], `a ${step.kind} step has none`);
});

test("plan: editing a setting or the kind is reported", () => {
	const workflow = workflowWith();
	const step = addStep(workflow.id, "a step");
	assert.deepEqual(keysNamed(plan(workflow.id)[0]!), []);
	editStep(workflow.id, step.id, "a step", { kind: "standalone", standaloneSandbox: "docker" });
	assert.equal(plan(workflow.id)[0]!.kind, "standalone");
	assert.equal(plan(workflow.id)[0]!.standalone_sandbox, "docker");
	editStep(workflow.id, step.id, "a step", { standaloneSandbox: null });
	assert.equal(plan(workflow.id)[0]!.standalone_sandbox, null);
	editStep(workflow.id, step.id, "a step", { kind: "task" });
	assert.equal(plan(workflow.id)[0]!.kind, "task");
	assert.deepEqual(keysNamed(plan(workflow.id)[0]!), []);
});

// --- 2. the remote commands --------------------------------------------------------------

test("step.add: a standalone step, with the settings it names and the ones it doesn't", async () => {
	const { id, remoteId } = remote();
	await apply("step.add", remoteId, {
		step_key: "k_own",
		kind: "standalone",
		description: "sets all four",
		...SAFE_WIRE,
		acceptance_criteria: "it works",
		manual_review: true,
		max_retries: 2,
		retry_interval_seconds: 30,
		recover_on_failure: true,
		max_recoveries: 3,
	});
	const own = keyed(remoteId, "k_own");
	assert.deepEqual(settings(own), SAFE_STEP);
	assert.deepEqual(
		[own.description, own.acceptanceCriteria, own.manualReview, own.maxRetries, own.retryIntervalSeconds, own.recoverOnFailure, own.maxRecoveries],
		["sets all four", "it works", true, 2, 30, true, 3],
		"and everything else an agent step has",
	);

	await apply("step.add", remoteId, { step_key: "k_bare", kind: "standalone", description: "names none" });
	assert.deepEqual(settings(keyed(remoteId, "k_bare")), INHERITS);
	const nulls = Object.fromEntries(WIRE_KEYS.map((k) => [k, null]));
	await apply("step.add", remoteId, { step_key: "k_null", kind: "standalone", description: "nulls", ...nulls, order_index: 0 });
	assert.deepEqual(settings(keyed(remoteId, "k_null")), INHERITS);
	assert.equal(steps(id)[0]!.id, keyed(remoteId, "k_null").id, "order_index places it like any other");

	// The server's form turns the subagent on by default. A standalone step has none.
	await apply("step.add", remoteId, { step_key: "k_sub", kind: "standalone", description: "with a subagent", use_subagent: true });
	assert.equal(keyed(remoteId, "k_sub").useSubagent, false);
});

test("step.add: a step of any other kind is what it was", async () => {
	const { remoteId } = remote();
	const nulls = Object.fromEntries(WIRE_KEYS.map((k) => [k, null]));
	await apply("step.add", remoteId, { step_key: "k_old", description: "an older server names no kind" });
	await apply("step.add", remoteId, { step_key: "k_task", kind: "task", description: "an agent step", ...nulls });
	await apply("step.add", remoteId, { step_key: "k_command", kind: "command", description: "", pipeline_id: pipeline.id, ...nulls });
	assert.deepEqual(settings(keyed(remoteId, "k_old")), ["task", null, null, null, null]);
	assert.deepEqual(settings(keyed(remoteId, "k_task")), ["task", null, null, null, null]);
	assert.equal(keyed(remoteId, "k_task").useSubagent, true);
	assert.deepEqual(settings(keyed(remoteId, "k_command")), ["command", null, null, null, null]);
	assert.equal(keyed(remoteId, "k_command").pipelineId, pipeline.id);
});

test("step.add: one that asks for more than its workflow has fails, and the server is told why", async () => {
	const host = remote();
	const docker = remote({ sandbox: "docker" });
	const edits = remote({ permissionMode: "acceptEdits" });
	const cases: [{ id: string; remoteId: string }, Json, RegExp][] = [
		[host, { standalone_permission_mode: "bypassPermissions" }, /standalonePermissionMode "bypassPermissions".*"readOnly".*Only the operator/],
		[host, { standalone_permission_mode: "acceptEdits" }, /standalonePermissionMode "acceptEdits".*Only the operator/],
		[edits, { standalone_permission_mode: "auto" }, /standalonePermissionMode "auto".*"acceptEdits".*Only the operator/],
		[docker, { standalone_sandbox: "host" }, /standaloneSandbox "host".*docker sandbox.*Only the operator/],
		// There is no yes for the server to give.
		[host, { standalone_permission_mode: "auto", acceptBypassRisk: true, accept_bypass_risk: true }, /Only the operator/],
	];
	for (const [where, payload, reason] of cases) {
		await refuse("step.add", where.remoteId, { step_key: "k", kind: "standalone", description: "more", ...payload }, reason);
		assert.deepEqual(steps(where.id), [], "nothing was added");
		assert.deepEqual(getSyncStepMap(where.remoteId), {});
	}
	// As much, or less, is fine; and nothing is above a workflow that bypasses everything.
	await apply("step.add", edits.remoteId, { step_key: "k", kind: "standalone", description: "as much", standalone_permission_mode: "acceptEdits" });
	await apply("step.add", docker.remoteId, { step_key: "k", kind: "standalone", description: "as much", standalone_sandbox: "docker" });
	await apply("step.add", host.remoteId, { step_key: "k", kind: "standalone", description: "less", standalone_permission_mode: "readOnly", standalone_sandbox: "docker" });
	const bypass = remote({ permissionMode: "bypassPermissions" });
	await apply("step.add", bypass.remoteId, { step_key: "k", kind: "standalone", description: "as much", standalone_permission_mode: "bypassPermissions" });
	assert.deepEqual(settings(keyed(bypass.remoteId, "k")), ["standalone", null, null, "bypassPermissions", null]);
});

/** Step payloads that make no sense, whoever sends them. */
const NONSENSE: [Json, RegExp][] = [
	[{ kind: "standalone", standalone_runner: "nope" }, /standaloneRunner/],
	[{ kind: "standalone", standalone_model: "gpt-nine-thousand" }, /standaloneModel.*not enabled/],
	[{ kind: "standalone", standalone_permission_mode: "yolo" }, /standalonePermissionMode/],
	[{ kind: "standalone", standalone_sandbox: "vm" }, /standaloneSandbox/],
	[{ kind: "standalone", standalone_sandbox: true }, /standalone_sandbox must be a string or null/],
	[{ kind: "task", standalone_model: "opus" }, /only a standalone step has standaloneModel/],
	[{ kind: "command", pipeline_id: pipeline.id, standalone_runner: "claude" }, /only a standalone step has standaloneRunner/],
	[{ kind: "wait" }, /unknown step kind "wait"/],
	[{ kind: "context" }, /unknown step kind "context"/],
	[{ kind: 3 }, /unknown step kind 3/],
];

test("step.add: a setting that can't be, or a kind this hub doesn't have, fails instead of becoming an agent step", async () => {
	const { id, remoteId } = remote();
	for (const [payload, reason] of NONSENSE) {
		await refuse("step.add", remoteId, { step_key: "k", description: "nonsense", ...payload }, reason);
		assert.deepEqual(steps(id), []);
	}
});

test("step.edit: what it omits is kept, null means inherited, a value replaces", async () => {
	const { remoteId } = remote();
	await apply("step.add", remoteId, { step_key: "k", kind: "standalone", description: "first", ...SAFE_WIRE });
	const edit = async (payload: Json): Promise<Step> => {
		await apply("step.edit", remoteId, { step_key: "k", ...payload });
		return keyed(remoteId, "k");
	};
	let step = await edit({ description: "second" });
	assert.equal(step.description, "second");
	assert.deepEqual(settings(step), SAFE_STEP, "none of the four was sent");
	step = await edit({ standalone_sandbox: null });
	assert.equal(step.description, "second");
	assert.deepEqual(settings(step), ["standalone", "claude", "opus", "plan", null]);
	step = await edit({ standalone_permission_mode: "readOnly", standalone_model: null });
	assert.deepEqual(settings(step), ["standalone", "claude", null, "readOnly", null]);
	step = await edit({ kind: "standalone", standalone_runner: null, use_subagent: true });
	assert.deepEqual(settings(step), ["standalone", null, null, "readOnly", null]);
	assert.equal(step.useSubagent, false);
});

test("step.edit: an agent step becomes standalone and back, which clears the settings", async () => {
	const { remoteId } = remote();
	await apply("step.add", remoteId, { step_key: "k", description: "an agent step", acceptance_criteria: "done" });
	await apply("step.edit", remoteId, { step_key: "k", kind: "standalone", standalone_model: "opus" });
	let step = keyed(remoteId, "k");
	assert.deepEqual(settings(step), ["standalone", null, "opus", null, null]);
	assert.deepEqual([step.useSubagent, step.acceptanceCriteria], [false, "done"]);
	await apply("step.edit", remoteId, { step_key: "k", kind: "task" });
	step = keyed(remoteId, "k");
	assert.deepEqual(settings(step), ["task", null, null, null, null]);
	assert.equal(step.useSubagent, true);
	await apply("step.edit", remoteId, { step_key: "k", use_subagent: false });
	assert.equal(keyed(remoteId, "k").useSubagent, false, "an agent step's subagent is still the server's to set");
});

test("step.edit: one that would ask for more fails, and changes nothing", async () => {
	const host = remote();
	const docker = remote({ sandbox: "docker" });
	for (const { remoteId } of [host, docker]) {
		await apply("step.add", remoteId, { step_key: "k", kind: "standalone", description: "asks for nothing" });
		await apply("step.add", remoteId, { step_key: "k_task", description: "an agent step" });
	}
	const cases: [string, string, Json][] = [
		[host.remoteId, "k", { standalone_permission_mode: "bypassPermissions" }],
		[host.remoteId, "k", { description: "reworded", standalone_permission_mode: "acceptEdits", acceptBypassRisk: true }],
		[host.remoteId, "k_task", { kind: "standalone", standalone_permission_mode: "auto" }],
		[docker.remoteId, "k", { standalone_sandbox: "host" }],
		[docker.remoteId, "k_task", { kind: "standalone", standalone_sandbox: "host" }],
	];
	for (const [remoteId, stepKey, payload] of cases) {
		const before = keyed(remoteId, stepKey);
		await refuse("step.edit", remoteId, { step_key: stepKey, ...payload }, /Only the operator may create or edit a step like that/);
		assert.deepEqual(keyed(remoteId, stepKey), before);
	}
});

test("step.edit: a step the operator gave more is out of the server's reach, whatever the edit", async () => {
	const where = remote();
	escalated(where);
	const before = keyed(where.remoteId, "k_more");
	for (const payload of [
		{ description: "new orders for a step that can write files" },
		{ acceptance_criteria: "only its criteria" },
		{ max_retries: 5 },
		{ standalone_permission_mode: null },
		{ standalone_permission_mode: "readOnly", description: "asks for less" },
		{ kind: "task" },
	]) {
		await refuse("step.edit", where.remoteId, { step_key: "k_more", ...payload }, /standalonePermissionMode "acceptEdits".*Only the operator/);
		assert.deepEqual(keyed(where.remoteId, "k_more"), before, JSON.stringify(payload));
	}
	// The operator still may, and the server may still take it out of the plan.
	editStep(where.id, before.id, "the operator's text", { acceptBypassRisk: true });
	assert.equal(keyed(where.remoteId, "k_more").description, "the operator's text");
	await apply("step.remove", where.remoteId, { step_key: "k_more" });
	assert.deepEqual(steps(where.id), []);
});

test("step.edit: a setting that can't be, or a kind this hub doesn't have, fails", async () => {
	const { remoteId } = remote();
	await apply("step.add", remoteId, { step_key: "k", kind: "standalone", description: "fine", ...SAFE_WIRE });
	const before = keyed(remoteId, "k");
	for (const [payload, reason] of NONSENSE) {
		if (payload.kind === "command") continue;
		await refuse("step.edit", remoteId, { step_key: "k", ...payload }, reason);
		assert.deepEqual(keyed(remoteId, "k"), before);
	}
});

test("workflow.create_with_steps: its standalone steps are standalone, and one it can't have refuses the whole workflow", async () => {
	const good = `rwf_${++seq}`;
	await apply("workflow.create_with_steps", good, {
		name: "QA with steps",
		steps: [
			{ step_key: "k1", description: "an agent step" },
			{ step_key: "k2", kind: "standalone", description: "standalone", ...SAFE_WIRE },
			{ step_key: "k3", kind: "standalone", description: "inherits" },
		],
	});
	assert.deepEqual(steps(getWorkflowByRemoteId(good)!.id).map(settings), [["task", null, null, null, null], SAFE_STEP, INHERITS]);

	const count = listWorkflows().length;
	for (const [bad, reason] of [
		[{ kind: "standalone", standalone_permission_mode: "acceptEdits" }, /^step "the second": .*Only the operator/],
		[{ kind: "standalone", standalone_model: "gpt-nine-thousand" }, /^step "the second": .*not enabled/],
		[{ kind: "wait" }, /unknown step kind "wait"/],
	] as const) {
		const remoteId = `rwf_${++seq}`;
		await refuse(
			"workflow.create_with_steps",
			remoteId,
			{ name: "QA refused", steps: [{ step_key: "k1", description: "the first" }, { step_key: "k2", description: "the second", ...bad }] },
			reason,
		);
		assert.equal(getWorkflowByRemoteId(remoteId), null);
	}
	assert.equal(listWorkflows().length, count);
});

// --- 3. the capabilities ----------------------------------------------------------------

test("capabilities: the register and the heartbeat say which step kinds this hub has", async () => {
	registers.length = 0;
	heartbeats.length = 0;
	await syncTick();
	assert.equal(registers.length, 1);
	assert.equal(heartbeats.length, 1);
	for (const body of [registers[0]!, heartbeats[0]!]) {
		const capabilities = body.capabilities as Json;
		assert.deepEqual(capabilities.step_kinds, ["task", "command", "standalone"]);
		assert.ok((capabilities.commands as string[]).includes("step.add"), "next to what they said before");
		assert.ok(Array.isArray(capabilities.runners));
	}
});

// --- 4. templates and bundles --------------------------------------------------------------

/** A template's steps as its editor sends them: one of each kind, and a standalone step that sets nothing. */
const TEMPLATE_STEPS = [
	{ description: "an agent step" },
	{ kind: "standalone", description: "sets all four", acceptanceCriteria: "it works", manualReview: true, maxRetries: 2, ...SAFE },
	{ kind: "command", description: "a command step", pipelineId: pipeline.id },
	{ kind: "standalone", description: "sets none" },
];
const TEMPLATE_SETTINGS = [["task", null, null, null, null], SAFE_STEP, ["command", null, null, null, null], INHERITS];

type TemplateJson = { id: string; name: string; steps: Json[] };

async function saveTemplate(steps: Json[] = TEMPLATE_STEPS, name = `QA template ${++seq}`): Promise<TemplateJson> {
	const { status, json } = await api("POST", "/api/templates", { name, steps });
	assert.equal(status, 200, JSON.stringify(json));
	return json.template as TemplateJson;
}

async function readTemplate(id: string): Promise<TemplateJson> {
	return (await api("GET", `/api/templates/${id}`)).json.template as TemplateJson;
}

test("templates: save, read and edit keep the kind and the four settings", async () => {
	const saved = await saveTemplate();
	assert.deepEqual(saved.steps.map(settings), TEMPLATE_SETTINGS);
	const read = await readTemplate(saved.id);
	assert.deepEqual(read.steps, saved.steps);
	assert.deepEqual(read.steps.map(keysNamed), [[], API_KEYS, [], API_KEYS], "null where it sets none, and only on a standalone step");
	assert.deepEqual(
		[read.steps[1]!.acceptanceCriteria, read.steps[1]!.manualReview, read.steps[1]!.maxRetries, read.steps[1]!.useSubagent],
		["it works", true, 2, false],
	);

	// Another name only, then other steps.
	const renamed = await api("PATCH", `/api/templates/${saved.id}`, { name: "QA renamed" });
	assert.deepEqual((renamed.json.template as TemplateJson).steps, saved.steps);
	const edited = [{ ...read.steps[1]!, standaloneModel: null }, { ...read.steps[3]!, kind: "task" }, { ...read.steps[0]!, kind: "standalone", ...SAFE }];
	const answer = await api("PATCH", `/api/templates/${saved.id}`, { steps: edited });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.deepEqual((await readTemplate(saved.id)).steps.map(settings), [["standalone", "claude", null, "plan", "docker"], ["task", null, null, null, null], SAFE_STEP]);
});

test("bundles: export and import keep the kind and the four settings", async () => {
	const saved = await saveTemplate();
	for (const url of [`/api/templates/${saved.id}/export`, "/api/templates/export"]) {
		const { status, json: bundle } = await api("GET", url);
		assert.equal(status, 200);
		const exported = (bundle.templates as TemplateJson[]).find((t) => t.name === saved.name)!;
		assert.deepEqual(exported.steps.map(settings), TEMPLATE_SETTINGS, url);
		assert.deepEqual(exported.steps.map(keysNamed), [[], API_KEYS, [], API_KEYS]);

		const imported = await api("POST", "/api/templates/import", { ...bundle, templates: [exported] });
		assert.equal(imported.status, 200, JSON.stringify(imported.json));
		const [copy] = imported.json.templates as TemplateJson[];
		assert.notEqual(copy!.id, saved.id);
		assert.deepEqual((await readTemplate(copy!.id)).steps, saved.steps);
	}
});

test("bundles: a step a file says little about is an agent step, as always", async () => {
	const { status, json } = await api("POST", "/api/templates/import", [
		{ name: `QA plain ${++seq}`, steps: [{ description: "no kind" }, { kind: null, description: "null" }, { kind: "task", description: "task" }] },
	]);
	assert.equal(status, 200, JSON.stringify(json));
	assert.deepEqual((json.templates as TemplateJson[])[0]!.steps.map((s) => s.kind), ["task", "task", "task"]);
});

test("applying a template gives the workflow its standalone steps", async () => {
	const template = await saveTemplate();
	const workflow = workflowWith();
	const appended = await api("POST", `/api/workflows/${workflow.id}/steps/from-template`, { templateId: template.id });
	assert.equal(appended.status, 200, JSON.stringify(appended.json));
	assert.deepEqual(steps(workflow.id).map(settings), TEMPLATE_SETTINGS);
	assert.deepEqual((appended.json.steps as Json[]).map(settings), TEMPLATE_SETTINGS);

	const created = await api("POST", "/api/workflows", { name: "QA from a template", templateId: template.id });
	assert.equal(created.status, 200, JSON.stringify(created.json));
	const { id } = created.json.workflow as Workflow;
	assert.deepEqual(steps(id).map(settings), TEMPLATE_SETTINGS);

	// target-server's own way of using one.
	const remoteId = `rwf_${++seq}`;
	await apply("workflow.apply_template", remoteId, { template_id: template.id });
	const applied = steps(getWorkflowByRemoteId(remoteId)!.id);
	assert.deepEqual(applied.map(settings), TEMPLATE_SETTINGS);
	assert.deepEqual([applied[1]!.acceptanceCriteria, applied[1]!.maxRetries, applied[2]!.pipelineId], ["it works", 2, pipeline.id]);
});

test("applying a template that asks for more takes the operator's yes, which target-server doesn't have", async () => {
	const template = await saveTemplate([{ description: "first" }, { kind: "standalone", description: "more", standalonePermissionMode: "acceptEdits" }]);
	const count = listWorkflows().length;
	const remoteId = `rwf_${++seq}`;
	await refuse("workflow.apply_template", remoteId, { template_id: template.id }, /template step "more": .*Only the operator/);
	assert.equal(getWorkflowByRemoteId(remoteId), null);
	const refused = await api("POST", "/api/workflows", { name: "QA refused", templateId: template.id });
	assert.equal(refused.status, 400);
	assert.equal(refused.json.code, "accept_bypass_risk_required");
	assert.equal(listWorkflows().length, count, "no workflow was left behind");

	const workflow = workflowWith();
	const url = `/api/workflows/${workflow.id}/steps/from-template`;
	assert.equal((await api("POST", url, { templateId: template.id })).status, 400);
	assert.deepEqual(steps(workflow.id), []);
	assert.equal((await api("POST", url, { templateId: template.id, acceptBypassRisk: true })).status, 200);
	assert.deepEqual(settings(steps(workflow.id)[1]!), ["standalone", null, null, "acceptEdits", null]);
});

const UNKNOWN = { kind: "parallel", description: "a kind from the future" };

test("templates: a kind this hub doesn't have is refused, and says which", async () => {
	const before = listTemplates().length;
	for (const kind of ["parallel", "context", "Standalone", "", 7]) {
		const { status, json } = await api("POST", "/api/templates", { name: "QA unknown", steps: [{ description: "fine" }, { kind, description: "not fine" }] });
		assert.equal(status, 400, String(kind));
		assert.equal(json.code, "unknown_step_kind");
		assert.equal(json.error, `step 2: unknown step kind ${JSON.stringify(kind)} (this hub has: task, command, standalone)`);
	}
	assert.equal(listTemplates().length, before);

	const saved = await saveTemplate();
	const edit = await api("PATCH", `/api/templates/${saved.id}`, { name: "QA not renamed either", steps: [UNKNOWN] });
	assert.equal(edit.status, 400);
	assert.match(String(edit.json.error), /^step 1: unknown step kind "parallel"/);
	const after = await readTemplate(saved.id);
	assert.deepEqual([after.name, after.steps], [saved.name, saved.steps]);
});

test("bundles: a kind this hub doesn't have refuses the whole file, whatever its shape, and creates nothing", async () => {
	const templates = listTemplates().length;
	const pipelines = listPipelines().length;
	const bad = { name: "QA future", steps: [{ description: "fine" }, UNKNOWN] };
	const fine = { name: "QA fine", steps: [{ description: "fine" }] };
	const embedded = [{ ref: "p1", name: "qa-embedded", tags: [], source: "name: qa-embedded\nsteps:\n  - run: echo embedded\n", sourceHash: "x" }];
	for (const file of [
		{ kind: "target.templates", schemaVersion: 2, templates: [fine, bad], pipelines: embedded },
		{ kind: "target.templates", schemaVersion: 1, templates: [bad] },
		[fine, bad],
		bad,
	]) {
		const { status, json } = await api("POST", "/api/templates/import", file);
		assert.equal(status, 400);
		assert.equal(json.error, 'template "QA future", step 2: unknown step kind "parallel" (this hub has: task, command, standalone)');
		assert.equal(json.code, "unknown_step_kind");
	}
	assert.equal(listTemplates().length, templates);
	assert.equal(listPipelines().length, pipelines, "not even the pipeline that came with it");
});

test("a template stored by a newer hub can be listed, but not used as something it isn't", async () => {
	const saved = await saveTemplate([{ description: "fine" }]);
	const stored = JSON.stringify([{ description: "fine" }, UNKNOWN]);
	open().prepare("UPDATE templates SET steps = ? WHERE id = ?").run(stored, saved.id);
	assert.equal((await api("GET", "/api/templates")).status, 200);
	assert.deepEqual((await readTemplate(saved.id)).steps.map((s) => s.kind), ["task", "parallel"]);
	// A new name alone must not lose the step, nor turn it into an agent step.
	assert.equal((await api("PATCH", `/api/templates/${saved.id}`, { name: "QA newer" })).status, 200);
	assert.deepEqual(getTemplate(saved.id)!.steps.map((s) => s.kind), ["task", "parallel"]);

	const count = listWorkflows().length;
	const created = await api("POST", "/api/workflows", { name: "QA refused", templateId: saved.id });
	assert.equal(created.status, 400);
	assert.match(String(created.json.error), /template step "a kind from the future": unknown step kind "parallel"/);
	await refuse("workflow.apply_template", `rwf_${++seq}`, { template_id: saved.id }, /unknown step kind "parallel"/);
	assert.equal(listWorkflows().length, count);
	const workflow = workflowWith();
	assert.equal((await api("POST", `/api/workflows/${workflow.id}/steps/from-template`, { templateId: saved.id })).status, 400);
	assert.deepEqual(steps(workflow.id), []);
	// Nor out of the way it would be written down one step at a time.
	assert.throws(() => addStep(workflow.id, "x", { kind: "parallel" as string as "task" }), /unknown step kind "parallel"/);
	assert.equal((await api("POST", "/api/templates/import", (await api("GET", `/api/templates/${saved.id}/export`)).json)).status, 400);
	db.deleteTemplate(saved.id);
});

/** Links this hub to target-server for as long as `use` runs, with a role that may sync and use its templates. */
async function linked(use: () => Promise<void>): Promise<void> {
	beginDeviceLink({ origin: REMOTE, deviceName: "qa-contract" });
	activateDeviceCredential({ deviceId: "dev_qa", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
	const permissions = ["client.templates.sync", "client.read", "client.workflows.create", "client.workflows.steps.add"];
	recordOwnerSnapshot({ id: "owner_qa", permissions, granted: { groups: [] } }, "dev_qa", REMOTE);
	try {
		await use();
	} finally {
		deleteDeviceLink();
	}
}

async function pullCatalog(templates: Json[]): Promise<Awaited<ReturnType<typeof syncServerCatalog>>> {
	const body = { allowed: { templates: true }, templates };
	return await syncServerCatalog({ fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }) });
}

function catalogTemplate(id: string, steps: Json[]): Json {
	return { id, name: `QA ${id}`, updatedAt: new Date().toISOString(), data: { tags: ["qa"], steps } };
}

test("catalog sync: the server's templates keep the kind and the four settings, all the way into a workflow", async () => {
	await linked(async () => {
		const result = await pullCatalog([catalogTemplate("srv-standalone", TEMPLATE_STEPS)]);
		assert.equal(result.templates.added, 1);
		const copy = getTemplate("srv-standalone")!;
		assert.equal(copy.origin, "server");
		assert.deepEqual(copy.steps.map(settings), TEMPLATE_SETTINGS);
		// A later pull replaces them.
		await pullCatalog([catalogTemplate("srv-standalone", [{ ...TEMPLATE_STEPS[1]!, standaloneSandbox: null }, ...TEMPLATE_STEPS.slice(2)])]);
		assert.deepEqual(settings(getTemplate("srv-standalone")!.steps[0]!), ["standalone", "claude", "opus", "plan", null]);

		const workflow = workflowWith();
		const applied = await api("POST", `/api/workflows/${workflow.id}/steps/from-template`, { templateId: "srv-standalone" });
		assert.equal(applied.status, 200, JSON.stringify(applied.json));
		assert.deepEqual(steps(workflow.id).map(settings), [["standalone", "claude", "opus", "plan", null], ...TEMPLATE_SETTINGS.slice(2)]);
	});
});

test("catalog sync: a template with a kind this hub doesn't have is left out, says so, and holds nothing else back", async (t) => {
	const warnings: string[] = [];
	t.mock.method(console, "warn", (message: string) => warnings.push(message));
	await linked(async () => {
		await pullCatalog([catalogTemplate("srv-old", [{ description: "what it was" }])]);
		const result = await pullCatalog([
			catalogTemplate("srv-future", [UNKNOWN]),
			catalogTemplate("srv-old", [{ description: "what it would become" }, UNKNOWN]),
			catalogTemplate("srv-fine", [{ kind: "standalone", description: "fine" }]),
		]);
		assert.deepEqual([result.templates.added, result.templates.updated, result.templates.skipped], [1, 0, 2]);
		assert.equal(getTemplate("srv-future"), null, "not stored, least of all as an agent step");
		assert.deepEqual(getTemplate("srv-old")!.steps.map((s) => s.description), ["what it was"], "the copy from before stays");
		assert.deepEqual(getTemplate("srv-fine")!.steps.map((s) => s.kind), ["standalone"]);
	});
	assert.equal(warnings.length, 2);
	assert.match(warnings[0]!, /template srv-future .*step 1: unknown step kind "parallel"/);
});

// --- 5. clones -------------------------------------------------------------------------

test("a clone keeps every step's kind and settings", async () => {
	const workflow = workflowWith({ conversationContext: "background" });
	addStep(workflow.id, "an agent step");
	addStep(workflow.id, "sets all four", { kind: "standalone", ...SAFE, acceptanceCriteria: "it works", maxRetries: 2 });
	addStep(workflow.id, "a command step", { kind: "command", pipelineId: pipeline.id });
	addStep(workflow.id, "sets none", { kind: "standalone" });
	assert.deepEqual(steps(workflow.id).map(settings), TEMPLATE_SETTINGS);

	const copy = cloneWorkflow(workflow.id);
	assert.deepEqual(steps(copy.id).map(settings), TEMPLATE_SETTINGS);
	assert.deepEqual(steps(copy.id).map((s) => s.description), steps(workflow.id).map((s) => s.description));
	assert.deepEqual([steps(copy.id)[1]!.acceptanceCriteria, steps(copy.id)[1]!.maxRetries], ["it works", 2]);
	assert.ok(steps(copy.id).every((s) => s.status === "pending" && s.sessionId === null));

	const { status, json } = await api("POST", `/api/workflows/${workflow.id}/clone`, { name: "QA cloned" });
	assert.equal(status, 200, JSON.stringify(json));
	assert.deepEqual(steps((json.workflow as Workflow).id).map(settings), TEMPLATE_SETTINGS);
	assert.deepEqual(plan((json.workflow as Workflow).id).filter((s) => s.kind === "standalone").map((s) => s.standalone_model), ["opus", null]);
});

// --- 6. scheduled instances ------------------------------------------------------------------

const DAILY = { spec: { kind: "daily", time: "09:00" } as const, timezone: "Europe/Madrid" };

/** What the scheduler does when an armed instance fires: it clones the next run and lets this one go. */
function fire(armedId: string): Workflow {
	const armed = getWorkflow(armedId)!;
	const next = cloneScheduledInstance(armedId, new Date(Date.parse(armed.nextRunAt!) + 86_400_000));
	db.updateWorkflowSchedule(armedId, { scheduleState: "fired", nextRunAt: null });
	return next;
}

test("a scheduled series: every next run keeps the kind and the settings, with the edits made meanwhile", () => {
	const workflow = workflowWith();
	addStep(workflow.id, "an agent step");
	addStep(workflow.id, "sets all four", { kind: "standalone", ...SAFE });
	addStep(workflow.id, "a command step", { kind: "command", pipelineId: pipeline.id });
	addStep(workflow.id, "sets none", { kind: "standalone" });
	setSchedule(workflow.id, DAILY);

	const second = fire(workflow.id);
	assert.equal(second.scheduleState, "armed");
	assert.deepEqual(steps(second.id).map(settings), TEMPLATE_SETTINGS);
	const last = steps(second.id)[3]!;
	editStep(second.id, last.id, last.description, { standaloneModel: "opus" });
	const third = fire(second.id);
	assert.deepEqual(steps(third.id).map(settings), [...TEMPLATE_SETTINGS.slice(0, 3), ["standalone", null, "opus", null, null]]);
});

test("a server's series: the next run is announced with its standalone steps, and the server can go on editing them", async () => {
	const where = remote();
	await apply("step.add", where.remoteId, { step_key: "k_task", description: "an agent step" });
	await apply("step.add", where.remoteId, { step_key: "k_own", kind: "standalone", description: "standalone", ...SAFE_WIRE, standalone_model: null });
	await apply("workflow.set_schedule", where.remoteId, { series_id: "series_qa", ...DAILY });
	recordServerCapabilities({ server_capabilities: { events: ["schedule.instance_created"] } });
	const next = fire(where.id);
	const wanted = ["standalone", "claude", null, "plan", "docker"];
	assert.deepEqual(settings(steps(next.id)[1]!), wanted);

	await syncTick();
	await syncTick();
	const announced = pushed.find((e) => e.type === "schedule.instance_created" && e.remote_id === next.remoteId)!;
	const [task, own] = (announced.payload as { steps: Json[] }).steps;
	assert.deepEqual([own!.step_key, own!.kind, own!.use_subagent], ["k_own", "standalone", false]);
	assert.deepEqual(Object.fromEntries(keysNamed(own!).map((k) => [k, own![k]])), { ...SAFE_WIRE, standalone_model: null, standalone_effort: null });
	assert.deepEqual([task!.step_key, ...keysNamed(task!)], ["k_task"], "an agent step is announced as before");

	await apply("step.edit", next.remoteId!, { step_key: "k_own", standalone_model: "opus" });
	assert.deepEqual(settings(keyed(next.remoteId!, "k_own")), SAFE_STEP);
	assert.deepEqual(settings(keyed(where.remoteId, "k_own")), wanted, "the run that fired is history");
	await refuse("step.edit", next.remoteId!, { step_key: "k_own", standalone_permission_mode: "auto" }, /Only the operator/);
});

test("a scheduled series: a step the operator said yes to stays, and stays out of the server's reach", async () => {
	const where = remote();
	escalated(where);
	await apply("workflow.set_schedule", where.remoteId, { series_id: "series_qa_more", ...DAILY });
	const next = fire(where.id);
	assert.deepEqual(settings(steps(next.id)[0]!), ["standalone", null, null, "acceptEdits", null]);
	await refuse("step.edit", next.remoteId!, { step_key: "k_more", description: "reworded" }, /Only the operator/);
	assert.equal(steps(next.id)[0]!.description, "does more than the workflow");
});

// --- 7. agent effort: standalone_effort on the wire, templates and the catalog (rows E3, E5) ---

/** A step's standalone effort, by step_key. */
function effortOf(remoteId: string, stepKey: string): string | null {
	return keyed(remoteId, stepKey).standaloneEffort;
}

test("effort: the plan carries a standalone step's standalone_effort as set, and an explicit null once cleared", () => {
	const workflow = workflowWith();
	const own = addStep(workflow.id, "its own level", { kind: "standalone", standaloneEffort: "high" });
	const inherits = addStep(workflow.id, "inherits", { kind: "standalone" });
	const agent = addStep(workflow.id, "an agent step");
	const of = (id: string) => plan(workflow.id).find((s) => s.step_id === id)!;
	assert.equal(of(own.id).standalone_effort, "high");
	assert.ok("standalone_effort" in of(inherits.id), "null, not left out: that is what inherited looks like");
	assert.equal(of(inherits.id).standalone_effort, null);
	assert.equal("standalone_effort" in of(agent.id), false, "only a standalone step has it");

	editStep(workflow.id, own.id, own.description, { standaloneEffort: null });
	assert.ok("standalone_effort" in of(own.id), "a clear goes out as an explicit null");
	assert.equal(of(own.id).standalone_effort, null);
});

test("effort: step.add and step.edit carry standalone_effort; absent = unchanged, null = cleared; a level its agent lacks is refused", async () => {
	const where = remote();
	await apply("step.add", where.remoteId, { step_key: "k", kind: "standalone", description: "its own level", standalone_effort: "high" });
	assert.equal(effortOf(where.remoteId, "k"), "high");

	await apply("step.edit", where.remoteId, { step_key: "k", description: "new text" });
	assert.equal(effortOf(where.remoteId, "k"), "high", "an edit without it keeps it");
	await apply("step.edit", where.remoteId, { step_key: "k", standalone_model: "opus" });
	assert.equal(effortOf(where.remoteId, "k"), "high", "another setting changes, it stays");
	await apply("step.edit", where.remoteId, { step_key: "k", standalone_effort: null });
	assert.equal(effortOf(where.remoteId, "k"), null, "an explicit null clears it");
	await apply("step.edit", where.remoteId, { step_key: "k", standalone_effort: "low" });
	assert.equal(effortOf(where.remoteId, "k"), "low");

	await refuse("step.edit", where.remoteId, { step_key: "k", standalone_effort: "minimal" }, /invalid standaloneEffort "minimal" for claude \(allowed: low, medium, high, xhigh, max\)/);
	await refuse(
		"step.edit",
		where.remoteId,
		{ step_key: "k", standalone_runner: "cursor", standalone_model: null },
		/cursor has no effort levels: its effort goes in the model id/,
	);
	await refuse("step.edit", where.remoteId, { step_key: "k", standalone_effort: 7 }, /standalone_effort must be a string or null/);
	assert.equal(effortOf(where.remoteId, "k"), "low", "nothing refused changed it");
	assert.equal(keyed(where.remoteId, "k").standaloneRunner, null);

	await refuse("step.add", where.remoteId, { step_key: "t", description: "an agent step", standalone_effort: "high" }, /only a standalone step has standaloneEffort/);
	assert.throws(() => keyed(where.remoteId, "t"), /no step 't'/, "nothing was added");

	const created = `rwf_${++seq}`;
	await apply("workflow.create_with_steps", created, {
		name: "QA effort with steps",
		steps: [{ step_key: "s", kind: "standalone", description: "on copilot", standalone_runner: "copilot", standalone_effort: "minimal" }],
	});
	assert.equal(effortOf(created, "s"), "minimal");
});

test("effort: a server series' next run keeps standalone_effort and is announced with it", async () => {
	const where = remote();
	await apply("step.add", where.remoteId, { step_key: "k_own", kind: "standalone", description: "its own level", standalone_effort: "high" });
	await apply("step.add", where.remoteId, { step_key: "k_inherits", kind: "standalone", description: "inherits" });
	await apply("workflow.set_schedule", where.remoteId, { series_id: "series_effort", ...DAILY });
	recordServerCapabilities({ server_capabilities: { events: ["schedule.instance_created"] } });
	const next = fire(where.id);
	assert.deepEqual(steps(next.id).map((s) => s.standaloneEffort), ["high", null]);

	await syncTick();
	await syncTick();
	const announced = pushed.find((e) => e.type === "schedule.instance_created" && e.remote_id === next.remoteId)!;
	const [own, inherits] = (announced.payload as { steps: Json[] }).steps;
	assert.equal(own!.standalone_effort, "high");
	assert.ok("standalone_effort" in inherits!);
	assert.equal(inherits!.standalone_effort, null);
	await apply("step.edit", next.remoteId!, { step_key: "k_inherits", standalone_effort: "max" });
	assert.equal(effortOf(next.remoteId!, "k_inherits"), "max", "and the server can go on setting it");
});

const EFFORT_TEMPLATE = [
	{ description: "on copilot", kind: "standalone", standaloneRunner: "copilot", standaloneEffort: "minimal" },
	{ description: "the workflow's agent", kind: "standalone", standaloneEffort: "high" },
	{ description: "inherits", kind: "standalone" },
];
const EFFORT_LEVELS_SET = ["minimal", "high", null];

test("effort: a template keeps standaloneEffort through save, use, export and import", async () => {
	const saved = await saveTemplate(EFFORT_TEMPLATE);
	assert.deepEqual(saved.steps.map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);
	assert.deepEqual((await readTemplate(saved.id)).steps.map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);

	// Used: a new workflow from it, its steps appended to one, and the server applying it.
	const created = await api("POST", "/api/workflows", { name: "QA effort from template", workdir: fs.mkdtempSync(path.join(tmpHome, "wd-")), templateId: saved.id });
	assert.equal(created.status, 200, JSON.stringify(created.json));
	assert.deepEqual(steps((created.json.workflow as Workflow).id).map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);
	const workflow = workflowWith();
	assert.equal((await api("POST", `/api/workflows/${workflow.id}/steps/from-template`, { templateId: saved.id })).status, 200);
	assert.deepEqual(steps(workflow.id).map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);
	const applied = `rwf_${++seq}`;
	await apply("workflow.apply_template", applied, { template_id: saved.id, name: "QA effort applied" });
	assert.deepEqual(steps(getWorkflowByRemoteId(applied)!.id).map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);

	// Exported and imported.
	const { json: bundle } = await api("GET", `/api/templates/${saved.id}/export`);
	const exported = (bundle.templates as TemplateJson[])[0]!;
	assert.deepEqual(exported.steps.map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);
	const imported = await api("POST", "/api/templates/import", bundle);
	assert.equal(imported.status, 200, JSON.stringify(imported.json));
	const copy = (imported.json.templates as TemplateJson[])[0]!;
	assert.deepEqual((await readTemplate(copy.id)).steps.map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);

	// A level is the agent's: used in a workflow on another agent it is refused, like a model id.
	const cursor = workflowWith({ runner: "cursor" });
	const refused = await api("POST", `/api/workflows/${cursor.id}/steps/from-template`, { templateId: saved.id });
	assert.equal(refused.status, 400);
	assert.match(String(refused.json.error), /template step "the workflow's agent": invalid standaloneEffort: cursor has no effort levels/);
	assert.deepEqual(steps(cursor.id), [], "nothing was added");
});

test("effort: an older bundle without standaloneEffort still imports, and its steps inherit", async () => {
	const saved = await saveTemplate(EFFORT_TEMPLATE);
	const { json: bundle } = await api("GET", `/api/templates/${saved.id}/export`);
	// What a hub from before efforts wrote: the same file without the field.
	const older = JSON.parse(JSON.stringify(bundle).replace(/,"standaloneEffort":(null|"[a-z]+")/g, "")) as Json;
	const olderSteps = (older.templates as TemplateJson[])[0]!.steps;
	assert.ok(olderSteps.every((s) => !("standaloneEffort" in s)), "the field is really gone");
	const imported = await api("POST", "/api/templates/import", older);
	assert.equal(imported.status, 200, JSON.stringify(imported.json));
	const copy = await readTemplate((imported.json.templates as TemplateJson[])[0]!.id);
	assert.deepEqual(copy.steps.map((s) => s.standaloneEffort), [null, null, null]);
	assert.deepEqual(copy.steps.map((s) => s.standaloneRunner), ["copilot", null, null], "the rest of each step is as it was");
});

test("effort: the catalog sync keeps a server template's standaloneEffort, all the way into a workflow", async () => {
	await linked(async () => {
		const result = await pullCatalog([catalogTemplate("srv-effort", EFFORT_TEMPLATE)]);
		assert.equal(result.templates.added, 1);
		assert.deepEqual(getTemplate("srv-effort")!.steps.map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);
		// An older server, without the field: the copy is replaced, its steps inherit.
		await pullCatalog([catalogTemplate("srv-effort", EFFORT_TEMPLATE.map(({ standaloneEffort: _e, ...rest }) => rest))]);
		assert.deepEqual(getTemplate("srv-effort")!.steps.map((s) => s.standaloneEffort), [null, null, null]);
		await pullCatalog([catalogTemplate("srv-effort", EFFORT_TEMPLATE)]);

		const workflow = workflowWith();
		const applied = await api("POST", `/api/workflows/${workflow.id}/steps/from-template`, { templateId: "srv-effort" });
		assert.equal(applied.status, 200, JSON.stringify(applied.json));
		assert.deepEqual(steps(workflow.id).map((s) => s.standaloneEffort), EFFORT_LEVELS_SET);
	});
});

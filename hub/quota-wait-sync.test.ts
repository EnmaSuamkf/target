/**
 * Usage protection, sync to target-server (milestone 3 D3; contract rows S1,
 * S2, S3 — workflow 2/2 consumes them by these exact names).
 *
 * What is pinned down:
 *  - S1: every change of a quota wait queues exactly ONE `workflow.quota_wait`
 *    event of the unchanged G5 shape: start, a recheck that keeps it, operator
 *    pause and resume, a boot re-arm (an interrupted claim too), and the clear
 *    (resumed, cancelled) — and none for what changes nothing (the same launch
 *    deferred twice, a paused wait forced `paused` again, a tick with nothing due);
 *  - S2: the `workflow.plan` payload carries `quota_wait` (null, or the G5 data
 *    object with state "waiting"), one plan per wait change, and a plan without
 *    a wait digests as it did before the field existed (no re-send of every
 *    workflow's plan on the first boot after the upgrade);
 *  - S3: the remote command `workflow.quota_recheck` ("sync executor:
 *    workflow.quota_recheck …" tests): in SYNC_COMMAND_TYPES and the advertised
 *    capabilities, addressed and permitted like `workflow.resume`, running the G4
 *    recheck, acked with `{ resumed, quota_wait }` or failed with `no_quota_wait`,
 *    and launching once when it races the hub's tick.
 *
 * Fakes only: a fake quota reader and a fake clock injected into
 * `_quotaLaunchImpl`, a local fake awb broker, an in-process mock sync server.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-sync-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");
process.env.CODEX_HOME = path.join(tmpHome, "codex");
delete process.env.TARGET_SYNC_TOKEN;
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}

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
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const { closeDatabase, getReportedDigests, getStep, getWorkflow, open, saveReportSettings, setSyncStepKey, setWorkflowRemoteMeta } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { _quotaLaunchImpl, claimQuotaWait, deferLaunch, getActiveQuotaWait, getQuotaWait, quotaWaitEventData } = await import("./quota-wait.ts");
const {
	addStep,
	announceWorkflows,
	createWorkflow,
	forceWorkflowStatus,
	pauseWorkflow,
	performQuotaRecheck,
	quotaWaitSnapshot,
	rearmQuotaWaits,
	resetPlanDigestCacheForTests,
	resumeWorkflow,
	runQuotaWaitTick,
	setQuotaWaitRuntime,
	startWorkflow,
} = await import("./workflow.ts");
const { SYNC_COMMAND_TYPES, SyncCommandError, executeSyncCommand, resetSyncExecutorState, runSyncTick, syncClientCapabilities } = await import("./sync.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaRunner = import("./quota.ts").QuotaRunner;
type SyncCommand = import("./sync.ts").SyncCommand;
type FetchLike = import("./sync.ts").FetchLike;

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
const hub = `http://127.0.0.1:${cfg.port}`;
setQuotaWaitRuntime({ cfg, log });

// Reporting on, so the events and plans are queued in report_events (never sent: no flusher runs here).
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the fake clock and the fake quota reader --------------------------------------
const BASE = Date.parse("2026-12-19T12:00:00.000Z");
const HOUR = 3_600_000;
const MIN = 60_000;
let clockNow = BASE;
const FIVE_HOUR_RESET = new Date(BASE + 2 * HOUR).toISOString();
const WEEKLY_RESET = new Date(BASE + 72 * HOUR).toISOString();

const usage: Record<QuotaRunner, { five: number; weekly: number; fiveReset?: string }> = {
	claude: { five: 10, weekly: 10 },
	codex: { five: 10, weekly: 10 },
	copilot: { five: 10, weekly: 10 },
};
const reads: { runner: QuotaRunner; refresh: boolean }[] = [];

function fakeReading(runner: QuotaRunner): QuotaReading {
	const u = usage[runner];
	return {
		runner,
		accountKey: "0123456789abcdef0123456789abcdef",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date(clockNow).toISOString(),
		ageSeconds: 0,
		windows: [
			{ kind: "five_hour", scope: null, usedPercent: u.five, resetsAt: u.fiveReset ?? FIVE_HOUR_RESET, windowMinutes: 300 },
			{ kind: "weekly", scope: null, usedPercent: u.weekly, resetsAt: WEEKLY_RESET, windowMinutes: 10080 },
		],
	};
}

_quotaLaunchImpl.clock = () => clockNow;
_quotaLaunchImpl.read = async (runner, options) => {
	reads.push({ runner, refresh: options.refresh === true });
	// A real reading takes a moment: let concurrent callers overlap.
	await new Promise((resolve) => setTimeout(resolve, 5));
	return fakeReading(runner);
};

function setUsage(runner: QuotaRunner, five: number, weekly: number, fiveReset?: string): void {
	usage[runner] = { five, weekly, ...(fiveReset ? { fiveReset } : {}) };
}

beforeEach(() => {
	clockNow = BASE;
	setUsage("claude", 10, 10);
	setUsage("codex", 10, 10);
	reads.length = 0;
	resetSyncExecutorState();
	// No wait an earlier test left behind is counted (or resumed) by this test's ticks.
	open().prepare("UPDATE quota_waits SET cleared_at = ?, outcome = 'cancelled' WHERE cleared_at IS NULL").run(new Date(BASE).toISOString());
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	_quotaLaunchImpl.clock = () => Date.now();
	setQuotaWaitRuntime(null);
	server.close();
	broker.close();
	for (const dir of workdirs) fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- helpers -----------------------------------------------------------------------

let seq = 0;
function agentWorkflow() {
	const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-sync-wd-"));
	workdirs.push(workdir);
	return createWorkflow(`QA-sync wf ${++seq}`, { workdir, runner: "claude", model: "haiku", permissionMode: "bypassPermissions" });
}

async function api(method: string, url: string, body?: unknown) {
	const res = await fetch(`${hub}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	const text = await res.text();
	let json: Record<string, any> = {};
	try {
		json = JSON.parse(text);
	} catch {
		json = { raw: text };
	}
	return { status: res.status, json };
}

const recheck = (workflowId: string) => api("POST", `/api/workflows/${workflowId}/quota-wait/recheck`);

function posts(hookName: string): BrokerRequest[] {
	return brokerRequests.filter((r) => r.path === `/hook/${hookName}`);
}

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open()
		.prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY created_at, rowid")
		.all(workflowId, kind) as { payload: string }[];
	return rows.map((r) => JSON.parse(r.payload) as Record<string, any>);
}

const quotaEvents = (workflowId: string) => events(workflowId, "workflow.quota_wait");
const plans = (workflowId: string) => events(workflowId, "workflow.plan");

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** A claude workflow with one agent step whose engine launch is deferred (five_hour 95). */
async function deferredExec() {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", {});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	return { workflow, step, wait: getActiveQuotaWait(workflow.id)! };
}

/** The G5 event data's fields (docs/quota.md "Report events"), unchanged by milestone 3; milestone 6 adds K3's harness and effective threshold. */
const G5_KEYS = [
	"blocking_windows",
	"checks",
	"effectiveThreshold",
	"effective_threshold",
	"harness",
	"last_check_at",
	"model",
	"next_check_at",
	"operation",
	"outcome",
	"paused_by_operator",
	"reason",
	"runner",
	"since",
	"state",
	"step_id",
	"threshold_percent",
];

/** Maps a local workflow (and its step) to a server's remote id and step key, as a remote-created one is. */
let remoteSeq = 0;
function mapRemote(workflowId: string, stepId?: string): string {
	const remoteId = `rwf_quota_sync_${++remoteSeq}`;
	setWorkflowRemoteMeta(workflowId, { origin: "remote", remoteId });
	if (stepId) setSyncStepKey(remoteId, "s1", stepId);
	return remoteId;
}

function command(remoteId: string, id: string, type: string, payload: Record<string, unknown> = {}): SyncCommand {
	return { id, type, remote_id: remoteId, sequence: 1, payload, status: "delivered" };
}

const quotaRecheckCommand = (remoteId: string, id: string, payload: Record<string, unknown> = {}) =>
	command(remoteId, id, "workflow.quota_recheck", payload);

const isNoQuotaWait = (err: unknown): boolean => err instanceof SyncCommandError && err.code === "no_quota_wait";

// --- an in-process mock sync server (register, heartbeat, commands, ack, events) ----

const MOCK_BASE = "http://127.0.0.1:8901";

function mockSyncServer() {
	const state = {
		token: null as string | null,
		commands: [] as SyncCommand[],
		requests: [] as string[],
		registers: [] as Record<string, any>[],
		heartbeats: [] as Record<string, any>[],
		acks: [] as Array<{ commandId: string; body: Record<string, any> }>,
		events: [] as Record<string, any>[],
	};
	const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const fetchImpl: FetchLike = async (url, init) => {
		const u = new URL(url);
		const method = init?.method ?? "GET";
		state.requests.push(`${method} ${u.pathname}`);
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};
		if (method === "POST" && u.pathname === "/api/sync/register") {
			state.registers.push(body);
			state.token = "sync_quota_mock_token";
			return json(201, { client_id: "client_quota_mock", client_token: state.token, created_at: new Date().toISOString() });
		}
		if (method === "POST" && u.pathname === "/api/sync/heartbeat") {
			state.heartbeats.push(body);
			return json(200, { ok: true, server_time: new Date().toISOString() });
		}
		if (method === "GET" && u.pathname === "/api/sync/commands") return json(200, { commands: state.commands.splice(0) });
		const ack = u.pathname.match(/^\/api\/sync\/commands\/([^/]+)\/ack$/);
		if (method === "POST" && ack) {
			state.acks.push({ commandId: ack[1]!, body });
			return json(200, { command_id: ack[1], status: body.status === "applied" ? "acked" : "failed", already_recorded: false });
		}
		if (method === "POST" && u.pathname === "/api/sync/events") {
			const list = (body.events ?? []) as Array<{ id: string }>;
			state.events.push(...(list as Record<string, any>[]));
			return json(200, { accepted: list.map((e) => e.id), rejected: [], duplicates: [] });
		}
		return json(404, { error: "not_found" });
	};
	return { state, fetchImpl, enqueue: (cmd: SyncCommand) => state.commands.push(cmd) };
}

// =================================================================================
// S1 — one workflow.quota_wait event per change of a wait

test("S1 start: entering a wait queues exactly one workflow.quota_wait (waiting, the G5 shape); the same launch deferred again queues none", async () => {
	const { workflow, step, wait } = await deferredExec();
	const queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 1);
	assert.deepEqual(Object.keys(queued[0]!).sort(), G5_KEYS, "the G5 shape plus K3's fields");
	assert.equal(queued[0]!.state, "waiting");
	assert.equal(queued[0]!.outcome, null);
	assert.equal(queued[0]!.checks, 1);
	assert.deepEqual(queued[0]!.blocking_windows, [{ kind: "five_hour", scope: null, used_percent: 95, resets_at: FIVE_HOUR_RESET }]);
	assert.deepEqual(queued[0], quotaWaitEventData(wait, "waiting", null));

	// Two callers racing for the same launch: the second finds it already held.
	const held = deferLaunch({
		step: getStep(step.id)!,
		workflow: getWorkflow(workflow.id)!,
		check: {
			gate: {
				decision: "wait",
				runner: "claude",
				model: wait.model,
				thresholdPercent: wait.thresholdPercent,
				blockingWindows: wait.blockingWindows,
				reason: wait.reason,
				nextCheckAt: wait.nextCheckAt,
			},
			reading: null,
		},
		operation: wait.operation,
		replay: wait.replay,
		where: "test: the same launch deferred again",
		log,
	});
	assert.equal(held, true, "the operation is held (by the wait that already has it)");
	assert.equal(quotaEvents(workflow.id).length, 1, "no second event for no change");
});

test("S1 recheck: each recheck that keeps the wait (route or tick) queues exactly one updated event; a tick with nothing due queues none", async () => {
	const { workflow } = await deferredExec();
	clockNow += 5 * MIN;
	const viaRoute = await recheck(workflow.id);
	assert.equal(viaRoute.json.resumed, false);
	let queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 2);
	assert.equal(queued[1]!.state, "waiting");
	assert.equal(queued[1]!.checks, 2);
	assert.equal(queued[1]!.last_check_at, new Date(clockNow).toISOString());

	// The tick, once the next check is due (the window now resets later: still blocked).
	clockNow = Date.parse(queued[1]!.next_check_at) + MIN;
	setUsage("claude", 96, 10, new Date(clockNow + 3 * HOUR).toISOString());
	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 3);
	assert.equal(queued[2]!.checks, 3);
	assert.equal(queued[2]!.blocking_windows[0].used_percent, 96);

	// Nothing due: no recheck, no event.
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(quotaEvents(workflow.id).length, 3);
	assert.equal(posts(workflow.agentName).length, 0);
});

test("S1 operator pause and resume: one event each (the resume's recheck is its own); forcing a paused wait paused again queues none", async () => {
	const { workflow, wait } = await deferredExec();
	pauseWorkflow(workflow.id);
	let queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 2);
	assert.equal(queued[1]!.paused_by_operator, true);
	assert.equal(queued[1]!.checks, 1, "a pause is not a check");

	forceWorkflowStatus(workflow.id, "paused", log);
	assert.equal(quotaEvents(workflow.id).length, 2, "already paused: no change, no event");

	// Resume while still blocked: the resume (no longer paused), then its immediate recheck.
	setUsage("claude", 97, 10, new Date(clockNow + 3 * HOUR).toISOString());
	await resumeWorkflow(workflow.id, cfg, log, [wait.stepId]);
	queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 4);
	assert.deepEqual(
		queued.slice(2).map((e) => [e.state, e.paused_by_operator, e.checks]),
		[
			["waiting", false, 1],
			["waiting", false, 2],
		],
	);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");

	// Pause, renew, Resume → the resume and the clear: it runs once.
	pauseWorkflow(workflow.id);
	setUsage("claude", 20, 10);
	await resumeWorkflow(workflow.id, cfg, log, [wait.stepId]);
	queued = quotaEvents(workflow.id);
	assert.deepEqual(
		queued.slice(4).map((e) => [e.state, e.outcome, e.paused_by_operator]),
		[
			["waiting", null, true],
			["waiting", null, false],
			["cleared", "resumed", false],
		],
	);
	assert.equal(posts(workflow.agentName).length, 1);
});

test("S1 boot re-arm: one waiting event per re-armed wait and per boot, also for an interrupted claim; its resume clears once", async () => {
	const { workflow, wait } = await deferredExec();
	closeDatabase();
	assert.ok(rearmQuotaWaits(log).some((w) => w.id === wait.id));
	let queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 2, "start + the re-arm");
	assert.equal(queued[1]!.state, "waiting");
	assert.equal(queued[1]!.checks, 1);

	// The claim committed, then the hub stopped before the launch: the next boot re-arms it.
	setUsage("claude", 20, 10);
	assert.ok(claimQuotaWait(wait.id, new Date(clockNow).toISOString()));
	closeDatabase();
	rearmQuotaWaits(log);
	queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 3, "one event for this re-arm");
	assert.equal(queued[2]!.state, "waiting");
	assert.equal(queued[2]!.next_check_at, new Date(clockNow).toISOString(), "due now");

	assert.equal(await runQuotaWaitTick(cfg, log), 1);
	queued = quotaEvents(workflow.id);
	assert.equal(queued.length, 4);
	assert.equal(queued[3]!.state, "cleared");
	assert.equal(queued[3]!.outcome, "resumed");
	assert.equal(posts(workflow.agentName).length, 1);
});

test("S1 clear (resumed): a renewal seen by several rechecks at once queues exactly one cleared event", async () => {
	const { workflow, wait } = await deferredExec();
	setUsage("claude", 20, 10);
	clockNow = Date.parse(wait.nextCheckAt) + MIN;
	await Promise.all([recheck(workflow.id), recheck(workflow.id), runQuotaWaitTick(cfg, log), performQuotaRecheck(wait.id, cfg, log, "tick")]);
	const cleared = quotaEvents(workflow.id).filter((e) => e.state === "cleared");
	assert.equal(cleared.length, 1);
	assert.equal(cleared[0]!.outcome, "resumed");
	assert.deepEqual(Object.keys(cleared[0]!).sort(), G5_KEYS);
	assert.equal(quotaEvents(workflow.id).length, 2, "start + cleared: the claim itself queues nothing");
	assert.equal(posts(workflow.agentName).length, 1);
});

test("S1 clear (cancelled): abort, restart, archive, an edit, a forced status and delete each queue exactly one cleared event", async () => {
	const actions: Array<[string, (workflowId: string, stepId: string) => Promise<{ status: number }>]> = [
		["abort", (w, s) => api("POST", `/api/workflows/${w}/steps/${s}/abort`)],
		["restart", (w, s) => api("POST", `/api/workflows/${w}/restart`, { stepIds: [s] })],
		["archive", (w) => api("POST", `/api/workflows/${w}/archive`)],
		["edit", (w, s) => api("PATCH", `/api/workflows/${w}/steps/${s}`, { description: "Reply exactly QA-EDITED" })],
		["force status failed", (w) => api("POST", `/api/workflows/${w}/status`, { status: "failed" })],
		["delete", (w) => api("DELETE", `/api/workflows/${w}`)],
	];
	for (const [name, act] of actions) {
		const { workflow, step } = await deferredExec();
		const res = await act(workflow.id, step.id);
		assert.equal(res.status, 200, name);
		// An edit or a restart lets the engine go on: still over, it waits again (a new wait).
		if (name === "edit" || name === "restart") await until(() => getActiveQuotaWait(workflow.id) !== null, `${name}: waits again`);
		const cleared = quotaEvents(workflow.id).filter((e) => e.state === "cleared");
		assert.equal(cleared.length, 1, `${name}: one cleared event`);
		assert.equal(cleared[0]!.outcome, "cancelled", name);
		assert.equal(posts(workflow.agentName).length, 0, `${name}: nothing launched`);
	}
});

// =================================================================================
// S2 — quota_wait in the workflow.plan snapshot, one plan per change

test("S2 plan: quota_wait is null without a wait, the waiting G5 object during one, and null again once it clears", async () => {
	const idle = agentWorkflow();
	addStep(idle.id, "Reply exactly QA-IDLE", {});
	const idlePlan = plans(idle.id).at(-1)!;
	assert.ok(idlePlan, "a plan was reported");
	assert.equal(idlePlan.quota_wait, null);
	assert.deepEqual(Object.keys(idlePlan), [
		"name",
		"status",
		"status_manual",
		"recovery_model",
		"recovery_effort",
		"recovery_agent",
		"steps",
		"quota_wait",
	]);
	assert.equal(quotaWaitSnapshot(idle.id), null);

	const { workflow, wait } = await deferredExec();
	const during = plans(workflow.id).at(-1)!;
	assert.equal(during.status, "quota_wait");
	assert.deepEqual(during.quota_wait, quotaWaitEventData(getActiveQuotaWait(workflow.id)!, "waiting", null));
	assert.deepEqual(during.quota_wait, quotaEvents(workflow.id).at(-1), "the same fields as the event");
	assert.deepEqual(Object.keys(during.quota_wait).sort(), G5_KEYS);

	setUsage("claude", 20, 10);
	await recheck(workflow.id);
	const after = plans(workflow.id).at(-1)!;
	assert.equal(after.quota_wait, null);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.ok(
		plans(workflow.id).every((p) => p.quota_wait === null || p.quota_wait.state === "waiting"),
		"a plan only ever carries a waiting wait",
	);
});

test("S2 one plan per wait change: start, a recheck, pause, the resume and its recheck, the clear — none for no change", async () => {
	setUsage("claude", 95, 10);
	const workflow = agentWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-PLAN", {});
	const before = plans(workflow.id).length;
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const waiting = plans(workflow.id).slice(before).filter((p) => p.quota_wait !== null);
	assert.equal(waiting.length, 1, "start: one plan with the wait");

	const count = () => plans(workflow.id).length;
	let n = count();
	clockNow += 5 * MIN;
	await recheck(workflow.id);
	assert.equal(count(), n + 1, "a recheck that keeps it: one plan");
	assert.equal(plans(workflow.id).at(-1)!.quota_wait.checks, 2);

	n = count();
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(count(), n, "a tick with nothing due: no plan");

	pauseWorkflow(workflow.id);
	assert.equal(count(), n + 1, "pause: one plan");
	assert.equal(plans(workflow.id).at(-1)!.quota_wait.paused_by_operator, true);
	assert.equal(plans(workflow.id).at(-1)!.status, "paused");

	n = count();
	setUsage("claude", 97, 10, new Date(clockNow + 3 * HOUR).toISOString());
	await resumeWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(count(), n + 2, "the resume and its recheck: two changes, two plans");

	n = count();
	closeDatabase();
	rearmQuotaWaits(log);
	assert.equal(count(), n, "a boot that changes nothing re-sends no plan (its event still goes)");

	setUsage("claude", 20, 10);
	await recheck(workflow.id);
	const tail = plans(workflow.id).slice(n);
	assert.ok(tail.length >= 1);
	assert.equal(tail[0]!.quota_wait, null, "the clear: the first plan after it reads null");
	assert.ok(tail.every((p) => p.quota_wait === null), "and no plan brings the wait back");
	const all = plans(workflow.id).map((p) => JSON.stringify(p));
	assert.ok(
		all.every((p, i) => i === 0 || p !== all[i - 1]),
		"never the same plan twice in a row",
	);
});

test("S2 digest: a plan without a wait digests as before the field existed; a restart re-sends none, a wait still goes out", async () => {
	const workflow = agentWorkflow();
	addStep(workflow.id, "Reply exactly QA-DIGEST", {});
	const last = plans(workflow.id).at(-1)!;
	// Neither the null wait, nor the null recovery effort (agent effort, row E5), nor the null recovery agent (contract A3)
	// is in the digest: a plan that never had them digests as the one written before they existed.
	assert.equal(last.recovery_agent, null, "the payload carries the workflow's own agent as null");
	const { quota_wait: _none, recovery_effort: _noEffort, recovery_agent: _noAgent, ...legacy } = last;
	assert.equal(getReportedDigests(workflow.id).plan, JSON.stringify(legacy), "the persisted digest is the pre-M3 one");

	// A restart (empty in-memory cache) with nothing changed: nothing re-sent.
	const n = plans(workflow.id).length;
	resetPlanDigestCacheForTests();
	announceWorkflows();
	assert.equal(plans(workflow.id).length, n);

	// A waiting workflow's digest carries its wait: the same restart re-sends nothing either.
	const { workflow: waiting } = await deferredExec();
	assert.match(getReportedDigests(waiting.id).plan ?? "", /"quota_wait":\{"state":"waiting"/);
	const m = plans(waiting.id).length;
	resetPlanDigestCacheForTests();
	announceWorkflows();
	assert.equal(plans(waiting.id).length, m);
});

// =================================================================================
// S3 — the remote command workflow.quota_recheck (sync executor)

test("sync executor: workflow.quota_recheck is a sync command type and advertised in capabilities.commands", () => {
	assert.ok((SYNC_COMMAND_TYPES as readonly string[]).includes("workflow.quota_recheck"));
	assert.ok(syncClientCapabilities().commands.includes("workflow.quota_recheck"));
	const types = SYNC_COMMAND_TYPES as readonly string[];
	assert.equal(types.indexOf("workflow.quota_recheck"), types.indexOf("workflow.resume") + 1, "listed beside workflow.resume");
});

test("sync executor: workflow.quota_recheck while still over → rechecks with refresh, updates the wait and acks { resumed: false, quota_wait: <G5 waiting data> }", async () => {
	const { workflow, step } = await deferredExec();
	const remoteId = mapRemote(workflow.id, step.id);
	clockNow += 5 * MIN;
	reads.length = 0;
	const applied = await executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_still"), cfg, log);
	assert.equal(applied.noop, false);
	assert.equal(applied.localId, workflow.id);
	const wait = getActiveQuotaWait(workflow.id)!;
	assert.equal(wait.checks, 2);
	assert.equal(wait.lastCheckAt, new Date(clockNow).toISOString());
	assert.deepEqual(reads, [{ runner: "claude", refresh: true }], "one refreshed reading, like the G4 route");
	assert.deepEqual(applied.result, { resumed: false, quota_wait: quotaWaitEventData(wait, "waiting", null) });
	assert.deepEqual(applied.result?.quota_wait, quotaEvents(workflow.id).at(-1), "the G5 data object of the event it queued");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(posts(workflow.agentName).length, 0, "nothing launched");
	assert.ok(logs.some((l) => l.includes("remote recheck")), "logged as the server's recheck");
});

test("sync executor: workflow.quota_recheck after renewal → launches the deferred step once and acks { resumed: true, quota_wait: null }", async () => {
	const { workflow, step, wait } = await deferredExec();
	const remoteId = mapRemote(workflow.id, step.id);
	setUsage("claude", 20, 10);
	const applied = await executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_renewed"), cfg, log);
	assert.deepEqual(applied.result, { resumed: true, quota_wait: null });
	assert.equal(posts(workflow.agentName).length, 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(getActiveQuotaWait(workflow.id), null);
	// A re-delivered command id is a no-op: the handler is not run again, and
	// its ack repeats the first run's result (S3: the first ack may have been lost).
	const again = await executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_renewed"), cfg, log);
	assert.equal(again.noop, true);
	assert.equal(again.localId, workflow.id);
	assert.deepEqual(again.result, { resumed: true, quota_wait: null });
	assert.equal(posts(workflow.agentName).length, 1);
});

test("sync executor: workflow.quota_recheck re-delivered after a lost ack → not run again, acked with the first run's { resumed, quota_wait }", async () => {
	deleteDeviceLink();
	const { workflow, step } = await deferredExec();
	const remoteId = mapRemote(workflow.id, step.id);
	clockNow += 5 * MIN;
	const mock = mockSyncServer();
	const tick = () =>
		runSyncTick({ hubConfig: cfg, fetchImpl: mock.fetchImpl, config: { enabled: true, url: MOCK_BASE, token: "", intervalMs: 10_000 }, log });

	mock.enqueue(quotaRecheckCommand(remoteId, "cmd_qr_lost_ack"));
	await tick();
	const first = mock.state.acks.at(-1)!;
	assert.equal(first.body.status, "applied");
	assert.equal(first.body.result.resumed, false);
	assert.equal(first.body.result.quota_wait.checks, 2);
	const checks = getActiveQuotaWait(workflow.id)!.checks;
	const events = quotaEvents(workflow.id).length;

	// The server never got that ack and sends the same command id again.
	clockNow += 5 * MIN;
	mock.enqueue(quotaRecheckCommand(remoteId, "cmd_qr_lost_ack"));
	await tick();
	const second = mock.state.acks.at(-1)!;
	assert.equal(mock.state.acks.length, 2);
	assert.equal(second.commandId, "cmd_qr_lost_ack");
	assert.deepEqual(second.body, first.body, "the same answer, result included");
	assert.equal(getActiveQuotaWait(workflow.id)!.checks, checks, "not rechecked again");
	assert.equal(quotaEvents(workflow.id).length, events, "no event for a re-delivery");
	assert.equal(posts(workflow.agentName).length, 0, "nothing launched");
});

test("sync executor: workflow.quota_recheck without a wait fails with no_quota_wait; an unmapped remote_id fails like workflow.resume", async () => {
	const idle = agentWorkflow();
	const step = addStep(idle.id, "Reply exactly QA-IDLE", {});
	const remoteId = mapRemote(idle.id, step.id);
	await assert.rejects(executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_none"), cfg, log), (err: unknown) => {
		assert.ok(isNoQuotaWait(err));
		assert.match((err as Error).message, /no quota wait/);
		return true;
	});
	assert.equal(posts(idle.agentName).length, 0);

	const unmapped = (type: string, id: string) =>
		executeSyncCommand(command("rwf_quota_sync_unmapped", id, type, { step_keys: ["s1"] }), cfg, log).then(
			() => "applied",
			(err: Error) => err.message,
		);
	const viaRecheck = await unmapped("workflow.quota_recheck", "cmd_qr_unmapped");
	const viaResume = await unmapped("workflow.resume", "cmd_resume_unmapped");
	assert.match(viaRecheck, /not mapped locally/);
	assert.equal(viaRecheck, viaResume, "the same addressing and the same refusal as workflow.resume");
});

test("sync executor: workflow.quota_recheck takes workflow.resume's payload ({ step_keys? }): with or without step_keys; a step_keys that is not an array is refused", async () => {
	const { workflow, step } = await deferredExec();
	const remoteId = mapRemote(workflow.id, step.id);
	const withKeys = await executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_keys", { step_keys: ["s1"] }), cfg, log);
	assert.equal(withKeys.result?.resumed, false);
	const without = await executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_nokeys"), cfg, log);
	assert.equal(without.result?.resumed, false);
	await assert.rejects(executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_badkeys", { step_keys: "s1" }), cfg, log), /step_keys must be an array/);
	assert.equal(getActiveQuotaWait(workflow.id)?.checks, 3, "two rechecks ran, the refused one did not");
});

test("sync executor: workflow.quota_recheck needs the permission workflow.resume needs — none on the hub beyond the device's sync:write; the local route's client.workflows.execute does not apply", async () => {
	const { workflow, step } = await deferredExec();
	const remoteId = mapRemote(workflow.id, step.id);
	const mock = mockSyncServer();
	try {
		deleteDeviceLink();
		beginDeviceLink({ origin: "https://server.example", deviceName: "quota-sync" });
		activateDeviceCredential({ deviceId: "dev_quota_sync", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
		recordOwnerSnapshot({ id: "owner_quota_sync", permissions: ["client.read"], granted: { groups: [] } }, "dev_quota_sync", "https://server.example");
		assert.equal((await recheck(workflow.id)).status, 403, "the local route needs client.workflows.execute");

		// The server's commands are applied as the server authorized them: recheck, then pause and resume alike.
		const rechecked = await executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_perm"), cfg, log);
		assert.equal(rechecked.result?.resumed, false);
		await executeSyncCommand(command(remoteId, "cmd_pause_perm", "workflow.pause"), cfg, log);
		assert.equal(getWorkflow(workflow.id)?.status, "paused");
		await executeSyncCommand(command(remoteId, "cmd_resume_perm", "workflow.resume", { step_keys: ["s1"] }), cfg, log);
		assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");

		// A device without sync:write runs no command at all: nothing is even polled.
		deleteDeviceLink();
		beginDeviceLink({ origin: "https://server.example", deviceName: "quota-sync-ingest-only" });
		activateDeviceCredential({ deviceId: "dev_quota_sync_2", deviceSecret: "secret", scopes: ["ingest:write"], credentialVersion: 1 });
		mock.enqueue(quotaRecheckCommand(remoteId, "cmd_qr_blocked"));
		await runSyncTick({ hubConfig: cfg, fetchImpl: mock.fetchImpl, config: { enabled: true, url: MOCK_BASE, token: "", intervalMs: 10_000 }, log });
		assert.equal(mock.state.requests.length, 0, "blocked before any request");
		assert.equal(getActiveQuotaWait(workflow.id)?.checks, 3, "the blocked command did not recheck");
	} finally {
		deleteDeviceLink();
	}
	assert.equal(posts(workflow.agentName).length, 0);
});

test("sync executor: workflow.quota_recheck racing the hub's tick, the recheck route and an uncoalesced recheck launches the deferred step once", async () => {
	const { workflow, step, wait } = await deferredExec();
	const remoteId = mapRemote(workflow.id, step.id);
	setUsage("claude", 20, 10);
	clockNow = Date.parse(wait.nextCheckAt) + MIN; // due for the tick as well
	const settled = await Promise.allSettled([
		executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_race_1"), cfg, log),
		runQuotaWaitTick(cfg, log),
		executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_race_2"), cfg, log),
		performQuotaRecheck(wait.id, cfg, log, "tick"),
		recheck(workflow.id),
	]);
	for (const outcome of settled) {
		if (outcome.status === "rejected") assert.ok(isNoQuotaWait(outcome.reason), String(outcome.reason));
	}
	assert.equal(posts(workflow.agentName).length, 1, "one dispatch");
	const cleared = quotaEvents(workflow.id).filter((e) => e.state === "cleared");
	assert.equal(cleared.length, 1);
	assert.equal(cleared[0]!.outcome, "resumed");
	// One that arrives after the resume finds no wait.
	await assert.rejects(executeSyncCommand(quotaRecheckCommand(remoteId, "cmd_qr_race_late"), cfg, log), (err: unknown) => isNoQuotaWait(err));
	assert.equal(posts(workflow.agentName).length, 1);
});

test("sync executor: workflow.quota_recheck on the wire — advertised on register and heartbeat; the ack carries result { resumed, quota_wait } or error { code: no_quota_wait }", async () => {
	deleteDeviceLink();
	const { workflow, step } = await deferredExec();
	const waitingRemote = mapRemote(workflow.id, step.id);
	const idle = agentWorkflow();
	const idleStep = addStep(idle.id, "Reply exactly QA-IDLE", {});
	const idleRemote = mapRemote(idle.id, idleStep.id);

	const mock = mockSyncServer();
	mock.enqueue(quotaRecheckCommand(waitingRemote, "cmd_qr_wire_1"));
	mock.enqueue(quotaRecheckCommand(idleRemote, "cmd_qr_wire_2"));
	await runSyncTick({ hubConfig: cfg, fetchImpl: mock.fetchImpl, config: { enabled: true, url: MOCK_BASE, token: "", intervalMs: 10_000 }, log });

	assert.ok(mock.state.registers[0]?.capabilities?.commands?.includes("workflow.quota_recheck"), "advertised on register");
	assert.ok(mock.state.heartbeats[0]?.capabilities?.commands?.includes("workflow.quota_recheck"), "advertised on heartbeat");

	assert.equal(mock.state.acks.length, 2);
	const [applied, failed] = mock.state.acks;
	assert.equal(applied!.commandId, "cmd_qr_wire_1");
	assert.deepEqual(applied!.body, {
		status: "applied",
		local_id: workflow.id,
		remote_id: waitingRemote,
		result: { resumed: false, quota_wait: quotaWaitEventData(getActiveQuotaWait(workflow.id)!, "waiting", null) },
	});
	assert.equal(failed!.commandId, "cmd_qr_wire_2");
	assert.equal(failed!.body.status, "failed");
	assert.equal(failed!.body.remote_id, idleRemote);
	assert.equal(failed!.body.error.code, "no_quota_wait");
	assert.match(failed!.body.error.message, /no quota wait/);
	assert.equal(failed!.body.result, undefined);

	// The command.ack events: the failure's code rides along; no result data (the server's schema has none).
	const ackEvents = mock.state.events.filter((e) => e.type === "command.ack");
	const appliedEvent = ackEvents.find((e) => e.payload.command_id === "cmd_qr_wire_1")!;
	const failedEvent = ackEvents.find((e) => e.payload.command_id === "cmd_qr_wire_2")!;
	assert.deepEqual(appliedEvent.payload, { command_id: "cmd_qr_wire_1", status: "acked" });
	assert.deepEqual(failedEvent.payload.error, { message: failed!.body.error.message, code: "no_quota_wait" });

	// Nothing secret on the wire: no token, email or account id; the account key is not in the G5 data.
	const wire = JSON.stringify({ acks: mock.state.acks, events: mock.state.events });
	assert.doesNotMatch(wire, /0123456789abcdef0123456789abcdef|accountKey|account_key|@|sk-ant|access_token/);
	assert.equal(posts(workflow.agentName).length, 0);
});

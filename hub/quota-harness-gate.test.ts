/**
 * Usage protection per harness at the launch gate (milestone 6, D2; contract
 * row K3): every agent launch is checked with the settings of its EFFECTIVE
 * harness — the runner it really runs with (a standalone step's own, a ▶
 * run's, the recovery agent's) — its effective enabled flag and threshold.
 *
 * What is pinned down, with simulated readings only:
 *  - the resolver: harness, effectiveEnabled, effectiveThreshold and source of
 *    a launch, for each harness and for a runner without quota readings;
 *  - the default 90 allows and 91 blocks, for claude, codex and copilot;
 *  - a Claude override of 85 blocks 86 and allows 85, while Codex keeps
 *    inheriting 90; Copilot disabled on its own allows 99 without a reading;
 *  - global off: no check and no quota_wait for any harness, the per-harness
 *    values untouched; global on restores them as they were;
 *  - a standalone step on another runner is checked against THAT runner's
 *    effective threshold, not the workflow's;
 *  - a blocked launch enters quota_wait without starting the step, consuming
 *    a retry or triggering Failure recovery; the wait and its event carry the
 *    harness and the effective threshold;
 *  - stale and unavailable readings never block, for any harness and any
 *    effective threshold (a stale reading is "unknown": since milestone 6 a
 *    stale Claude or Codex reading no longer blocks either).
 *
 * Fakes only: the readings come from a fake reader injected into
 * `_quotaLaunchImpl` (no account, CLI or network); the awb broker is a local
 * fake HTTP server.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-harness-gate-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");
process.env.CODEX_HOME = path.join(tmpHome, "codex");
for (const suffix of ["XOXC", "XOXD"]) {
	for (const prefix of ["TARGET_SLACK_", "SLACK_MCP_", "SLACK_"]) delete process.env[`${prefix}${suffix}_TOKEN`];
}

// --- the fake awb broker ---------------------------------------------------------
const brokerPaths: string[] = [];
const broker = http.createServer((req, res) => {
	req.resume();
	req.on("end", () => {
		brokerPaths.push(req.url ?? "");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(req.url?.endsWith("/abort") ? { result: "killed", signal: "SIGTERM" } : { ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
fs.writeFileSync(
	path.join(tmpHome, "hooks.json"),
	JSON.stringify({ host: "127.0.0.1", port: (broker.address() as { port: number }).port, hooks: {} }),
);

const { getStep, getWorkflow, listRecoveries, open, saveReportSettings } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { _quotaLaunchImpl, gateLaunch, getActiveQuotaWait, isPendingGate } = await import("./quota-wait.ts");
const { getQuotaSettings, getQuotaSettingsView, resolveLaunchQuotaSettings, saveQuotaSettings } = await import("./quota-settings.ts");
const { addStep, createWorkflow, onStepResult, runStep, startWorkflow } = await import("./workflow.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaRunner = import("./quota.ts").QuotaRunner;
type QuotaReason = import("./quota.ts").QuotaReason;
type QuotaSettingsUpdate = import("./quota-settings.ts").QuotaSettingsUpdate;

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;
const hub = `http://127.0.0.1:${cfg.port}`;

// Report events are queued where the tests read them; nothing is delivered.
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

// --- the simulated readings -------------------------------------------------------
const RESET = new Date(Date.now() + 2 * 3_600_000).toISOString();
const ACCOUNT_KEY = "0123456789abcdef0123456789abcdef";
const HARNESSES: QuotaRunner[] = ["claude", "codex", "copilot"];

interface Simulated {
	used: number;
	status?: "ok" | "stale" | "unavailable";
	reason?: QuotaReason;
}
const simulated: Record<QuotaRunner, Simulated> = { claude: { used: 10 }, codex: { used: 10 }, copilot: { used: 10 } };
const reads: QuotaRunner[] = [];

/** A reading of `runner` whose one applicable window is at `used`% (Copilot: premium requests, a limited entitlement). */
function simulatedReading(runner: QuotaRunner): QuotaReading {
	const { used, status = "ok", reason = null } = simulated[runner];
	const fetchedAt = new Date().toISOString();
	if (status === "unavailable") {
		return {
			runner,
			accountKey: null,
			plan: null,
			status,
			reason: reason ?? "timeout",
			source: "simulated",
			fetchedAt: null,
			ageSeconds: null,
			windows: [],
			...(runner === "copilot" ? { entitlement: "unknown" as const } : {}),
		};
	}
	const window =
		runner === "copilot"
			? { kind: "premium_requests" as const, scope: null, usedPercent: used, resetsAt: RESET, windowMinutes: null }
			: { kind: "five_hour" as const, scope: null, usedPercent: used, resetsAt: RESET, windowMinutes: 300 };
	return {
		runner,
		accountKey: ACCOUNT_KEY,
		plan: runner === "claude" ? "max" : runner === "codex" ? "plus" : "pro",
		status,
		reason: status === "stale" ? (reason ?? "rate_limited") : null,
		source: "simulated",
		fetchedAt,
		ageSeconds: 0,
		windows: [window],
		...(runner === "copilot" ? { entitlement: "limited" as const } : {}),
	};
}

_quotaLaunchImpl.read = async (runner) => {
	reads.push(runner);
	return simulatedReading(runner);
};

function simulate(runner: QuotaRunner, used: number, extra: Omit<Simulated, "used"> = {}): void {
	simulated[runner] = { used, ...extra };
}

/** Back to the defaults: global on / 90, every harness inheriting. */
function resetSettings(): void {
	saveQuotaSettings({
		enabled: true,
		thresholdPercent: 90,
		harnesses: {
			claude: { enabled: null, threshold: null },
			codex: { enabled: null, threshold: null },
			copilot: { enabled: null, threshold: null },
		},
	});
}

beforeEach(() => {
	for (const runner of HARNESSES) simulate(runner, 10);
	resetSettings();
	reads.length = 0;
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	resetSettings();
	server.close();
	broker.close();
	for (const dir of [...workdirs, tmpHome]) fs.rmSync(dir, { recursive: true, force: true });
});

// --- helpers -----------------------------------------------------------------------

let seq = 0;
function claudeWorkflow() {
	const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-harness-wd-"));
	workdirs.push(workdir);
	return createWorkflow(`harness gate ${++seq}`, { workdir, runner: "claude", model: "haiku", permissionMode: "bypassPermissions" });
}

/** A step that runs on `runner` inside a claude workflow: the workflow's own step for claude, a standalone step otherwise. */
function stepOn(workflowId: string, runner: QuotaRunner, options: Record<string, unknown> = {}) {
	return runner === "claude"
		? addStep(workflowId, "Reply exactly QA-OK", options)
		: addStep(workflowId, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: runner, ...options });
}

/** The hook a step is dispatched to. */
function hookOf(workflow: { agentName: string }, step: { id: string; kind: string }): string {
	return step.kind === "standalone" ? `${workflow.agentName}-standalone-${step.id.slice(0, 8)}` : workflow.agentName;
}

/** The agent runs the broker was asked for on `hookName` (not its /abort calls). */
const launches = (hookName: string): number => brokerPaths.filter((p) => p === `/hook/${hookName}`).length;

function events(workflowId: string, kind: string): Record<string, any>[] {
	const rows = open()
		.prepare("SELECT payload FROM report_events WHERE workflow_id = ? AND kind = ? ORDER BY rowid")
		.all(workflowId, kind) as { payload: string }[];
	return rows.map((row) => JSON.parse(row.payload) as Record<string, any>);
}

async function api(method: string, url: string, body?: unknown) {
	const res = await fetch(`${hub}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	return { status: res.status, json: (await res.json()) as Record<string, any> };
}

/** The gate's decision for a launch on `runner` (the reading is simulated). */
async function decide(runner: string, model: string | null = null) {
	const pending = gateLaunch(runner, model);
	return isPendingGate(pending) ? await pending : pending;
}

/** Saves an update and checks it went through. */
function save(update: QuotaSettingsUpdate): void {
	saveQuotaSettings(update);
}

/** Runs one launch of a step on `runner` and says whether it was dispatched or deferred. */
async function launchOn(runner: QuotaRunner) {
	const workflow = claudeWorkflow();
	const step = stepOn(workflow.id, runner);
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	return { workflow, step, dispatched: launches(hookOf(workflow, step)), wait: getActiveQuotaWait(workflow.id) };
}

// ---------------------------------------------------------------------------------
// The resolver

test("the resolver: each launch's harness, effectiveEnabled, effectiveThreshold and source", () => {
	for (const runner of HARNESSES) {
		assert.deepEqual(resolveLaunchQuotaSettings({ runner, model: " haiku " }), {
			runner,
			model: "haiku",
			harness: runner,
			effectiveEnabled: true,
			effectiveThreshold: 90,
			source: "inherit",
			globalOff: false,
		});
	}
	save({ harnesses: { claude: { threshold: 85 }, copilot: { enabled: false } } });
	assert.deepEqual(resolveLaunchQuotaSettings({ runner: "claude", model: null }), {
		runner: "claude",
		model: null,
		harness: "claude",
		effectiveEnabled: true,
		effectiveThreshold: 85,
		source: "override",
		globalOff: false,
	});
	assert.equal(resolveLaunchQuotaSettings({ runner: "codex" }).effectiveThreshold, 90, "codex keeps inheriting");
	assert.equal(resolveLaunchQuotaSettings({ runner: "codex" }).source, "inherit");
	assert.equal(resolveLaunchQuotaSettings({ runner: "copilot" }).effectiveEnabled, false);
	assert.equal(resolveLaunchQuotaSettings({ runner: "copilot" }).source, "override");
	// A runner without quota readings, or none at all, has no harness and is never checked.
	for (const runner of ["cursor", "free-code", "", null]) {
		const launch = resolveLaunchQuotaSettings({ runner });
		assert.equal(launch.harness, null, String(runner));
		assert.equal(launch.effectiveEnabled, false, String(runner));
	}
	// Global off: every harness off, its own values kept.
	save({ enabled: false });
	for (const runner of HARNESSES) {
		const launch = resolveLaunchQuotaSettings({ runner });
		assert.equal(launch.effectiveEnabled, false, runner);
		assert.equal(launch.globalOff, true, runner);
	}
	assert.equal(resolveLaunchQuotaSettings({ runner: "claude" }).effectiveThreshold, 85);
});

// ---------------------------------------------------------------------------------
// The threshold per harness

test("the default 90 allows and 91 blocks, for claude, codex and copilot alike", async () => {
	for (const runner of HARNESSES) {
		simulate(runner, 90);
		const at = await decide(runner);
		assert.equal(at.gate.decision, "allow", `${runner} 90`);
		assert.equal(at.gate.thresholdPercent, 90);
		simulate(runner, 91);
		const over = await decide(runner);
		assert.equal(over.gate.decision, "wait", `${runner} 91`);
		assert.equal(over.gate.thresholdPercent, 90);
		assert.equal(over.gate.blockingWindows[0]?.usedPercent, 91);
	}
	assert.deepEqual(reads, ["claude", "claude", "codex", "codex", "copilot", "copilot"]);
});

test("the default through a real launch, per harness: 90 is dispatched, 91 waits with harness and effectiveThreshold 90", async () => {
	for (const runner of HARNESSES) {
		simulate(runner, 90);
		const allowed = await launchOn(runner);
		assert.equal(allowed.dispatched, 1, `${runner} at 90 is dispatched`);
		assert.equal(allowed.wait, null);

		simulate(runner, 91);
		const blocked = await launchOn(runner);
		assert.equal(blocked.dispatched, 0, `${runner} at 91 is not dispatched`);
		assert.ok(blocked.wait, `${runner} at 91 waits`);
		assert.equal(blocked.wait.runner, runner);
		assert.equal(blocked.wait.thresholdPercent, 90);
		const quotaWait = (await api("GET", `/api/workflows/${blocked.workflow.id}`)).json.workflow.quotaWait;
		assert.equal(quotaWait.harness, runner);
		assert.equal(quotaWait.effectiveThreshold, 90);
		const event = events(blocked.workflow.id, "workflow.quota_wait")[0]!;
		assert.equal(event.harness, runner);
		assert.equal(event.effective_threshold, 90);
		assert.equal(event.effectiveThreshold, 90);
	}
});

test("a Claude override of 85 blocks 86 and allows 85; Codex keeps inheriting 90", async () => {
	save({ harnesses: { claude: { threshold: 85 } } });
	simulate("claude", 85);
	assert.equal((await decide("claude")).gate.decision, "allow", "85 is not over 85");
	simulate("claude", 86);
	const blocked = await decide("claude");
	assert.equal(blocked.gate.decision, "wait");
	assert.equal(blocked.gate.thresholdPercent, 85);
	assert.equal(blocked.gate.reason, "claude five_hour 86% > 85%");
	// Codex is not touched by Claude's override: 90 allowed, 91 blocked, as before.
	simulate("codex", 90);
	assert.equal((await decide("codex")).gate.decision, "allow");
	simulate("codex", 91);
	assert.equal((await decide("codex")).gate.thresholdPercent, 90);

	// Through the engine: the Claude step waits at 86 with its effective threshold.
	simulate("claude", 86);
	const { workflow, step, dispatched, wait } = await launchOn("claude");
	assert.equal(dispatched, 0);
	assert.ok(wait);
	assert.equal(wait.thresholdPercent, 85);
	assert.equal(wait.reason, "claude five_hour 86% > 85%");
	const quotaWait = (await api("GET", `/api/workflows/${workflow.id}`)).json.workflow.quotaWait;
	assert.equal(quotaWait.harness, "claude");
	assert.equal(quotaWait.effectiveThreshold, 85);
	assert.equal(quotaWait.thresholdPercent, 85);
	const event = events(workflow.id, "workflow.quota_wait")[0]!;
	assert.equal(event.harness, "claude");
	assert.equal(event.effective_threshold, 85);
	assert.equal(event.threshold_percent, 85);
	assert.equal(getStep(step.id)?.status, "pending");

	simulate("claude", 85);
	assert.equal((await launchOn("claude")).dispatched, 1, "85 is dispatched");
});

test("Copilot disabled on its own allows 99 without a reading; Claude and Codex are still checked", async () => {
	save({ harnesses: { copilot: { enabled: false } } });
	for (const runner of HARNESSES) simulate(runner, 99);
	const copilot = await decide("copilot");
	assert.equal(copilot.gate.decision, "allow");
	assert.equal(copilot.gate.reason, "usage protection is off for copilot");
	assert.equal(copilot.reading, null);
	assert.deepEqual(reads, [], "no reading made for a disabled harness");
	assert.equal((await decide("claude")).gate.decision, "wait");
	assert.equal((await decide("codex")).gate.decision, "wait");

	const launched = await launchOn("copilot");
	assert.equal(launched.dispatched, 1, "the Copilot standalone step at 99 is dispatched");
	assert.equal(launched.wait, null);
	assert.equal(events(launched.workflow.id, "workflow.quota_wait").length, 0);
	assert.equal((await launchOn("claude")).dispatched, 0, "Claude at 99 still waits");
});

// ---------------------------------------------------------------------------------
// The global switch

test("global off: no check and no quota_wait for any harness; the per-harness values survive, global on restores them", async () => {
	save({ harnesses: { claude: { threshold: 85 }, copilot: { enabled: false }, codex: { threshold: 95 } } });
	const before = getQuotaSettingsView();
	save({ enabled: false });
	for (const runner of HARNESSES) simulate(runner, 99);

	for (const runner of HARNESSES) {
		const check = await decide(runner);
		assert.equal(check.gate.decision, "allow", runner);
		assert.equal(check.gate.reason, "usage protection is off", runner);
		const launched = await launchOn(runner);
		assert.equal(launched.dispatched, 1, `${runner} at 99 is dispatched with global off`);
		assert.equal(launched.wait, null, `${runner}: no quota_wait`);
		assert.equal(events(launched.workflow.id, "workflow.quota_wait").length, 0, `${runner}: no quota_wait event`);
	}
	assert.deepEqual(reads, [], "nothing is read while protection is off");

	// The stored per-harness values are untouched by the global switch.
	const off = getQuotaSettingsView();
	for (const runner of HARNESSES) {
		assert.equal(off.harnesses[runner].enabled, before.harnesses[runner].enabled, runner);
		assert.equal(off.harnesses[runner].threshold, before.harnesses[runner].threshold, runner);
	}

	// Global on: exactly the preferences of before.
	save({ enabled: true });
	assert.deepEqual(getQuotaSettingsView(), before);
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	simulate("claude", 86);
	assert.equal((await decide("claude")).gate.thresholdPercent, 85, "Claude's 85 is back");
	assert.equal((await decide("claude")).gate.decision, "wait");
	simulate("codex", 94);
	assert.equal((await decide("codex")).gate.decision, "allow", "Codex's 95 is back");
	simulate("copilot", 99);
	assert.equal((await decide("copilot")).gate.decision, "allow", "Copilot is still off on its own");
	assert.equal((await launchOn("claude")).dispatched, 0, "Claude at 86 waits again");
});

// ---------------------------------------------------------------------------------
// Standalone steps on another runner

test("a standalone step on another runner is checked against that runner's effective threshold, not the workflow's", async () => {
	// Claude (the workflow's runner) at 85, Codex inherits 90. Both readings at 88:
	// the workflow's own step would wait, the Codex standalone step runs.
	save({ harnesses: { claude: { threshold: 85 } } });
	simulate("claude", 88);
	simulate("codex", 88);
	const workflow = claudeWorkflow();
	const codexStep = stepOn(workflow.id, "codex");
	await startWorkflow(workflow.id, cfg, log, [codexStep.id]);
	assert.equal(launches(hookOf(workflow, codexStep)), 1, "dispatched: 88 is not over codex's 90");
	assert.deepEqual(reads, ["codex"], "only the step's own runner is read");
	assert.equal(getActiveQuotaWait(workflow.id), null);

	// The other way round: Codex at 80, Claude inherits 90; both at 85.
	resetSettings();
	save({ harnesses: { codex: { threshold: 80 } } });
	simulate("claude", 85);
	simulate("codex", 85);
	reads.length = 0;
	const second = claudeWorkflow();
	const own = stepOn(second.id, "claude");
	const codex = stepOn(second.id, "codex");
	await startWorkflow(second.id, cfg, log, [own.id, codex.id]);
	assert.equal(launches(second.agentName), 1, "the workflow's claude step runs: 85 is not over 90");
	await onStepResult(own.id, { ok: true, result: "QA-OK", sessionId: "sess-own" }, cfg, log);
	const wait = getActiveQuotaWait(second.id);
	assert.ok(wait, "the codex standalone step waits: 85 is over codex's 80");
	assert.equal(wait.stepId, codex.id);
	assert.equal(wait.runner, "codex");
	assert.equal(wait.thresholdPercent, 80);
	assert.equal(launches(hookOf(second, codex)), 0);
	assert.deepEqual(reads, ["claude", "codex"]);
	const quotaWait = (await api("GET", `/api/workflows/${second.id}`)).json.workflow.quotaWait;
	assert.equal(quotaWait.harness, "codex");
	assert.equal(quotaWait.effectiveThreshold, 80);
	const event = events(second.id, "workflow.quota_wait")[0]!;
	assert.equal(event.harness, "codex");
	assert.equal(event.effective_threshold, 80);

	// A Copilot standalone step with Copilot disabled runs at 99 in a workflow whose Claude is over.
	resetSettings();
	save({ harnesses: { copilot: { enabled: false } } });
	simulate("claude", 99);
	simulate("copilot", 99);
	const third = claudeWorkflow();
	const copilotStep = stepOn(third.id, "copilot");
	await startWorkflow(third.id, cfg, log, [copilotStep.id]);
	assert.equal(launches(hookOf(third, copilotStep)), 1);
	assert.equal(getActiveQuotaWait(third.id), null);
});

// ---------------------------------------------------------------------------------
// The wait's semantics, unchanged

test("a blocked launch enters quota_wait without starting the step, consuming a retry or triggering Failure recovery", async () => {
	save({ harnesses: { claude: { threshold: 85 } } });

	// The engine's launch.
	simulate("claude", 86);
	const workflow = claudeWorkflow();
	const step = addStep(workflow.id, "Write QA-OK", { maxRetries: 2, recoverOnFailure: true });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	let after = getStep(step.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.startedAt, null, "not started");
	assert.equal(after.retryCount, 0, "no retry consumed");
	assert.equal(after.recoveryCount, 0);
	assert.equal(listRecoveries(workflow.id).length, 0, "no Failure recovery");
	assert.equal(launches(workflow.agentName), 0);
	assert.equal(events(workflow.id, "step.started").length, 0);
	assert.equal(events(workflow.id, "step.recovery").length, 0);

	// A retry after the judge's rejection, under the override.
	simulate("claude", 10);
	const judged = claudeWorkflow();
	const retried = addStep(judged.id, "Write QA-OK", { acceptanceCriteria: "it says QA-OK", maxRetries: 2, recoverOnFailure: true });
	await startWorkflow(judged.id, cfg, log, [retried.id]);
	await onStepResult(retried.id, { ok: true, result: "wrote QA-NO", sessionId: "sess-r" }, cfg, log);
	assert.equal(launches(judged.agentName), 2, "exec + judge");
	simulate("claude", 86);
	await onStepResult(retried.id, { ok: true, result: JSON.stringify({ ok: false, reason: "it says QA-NO" }), sessionId: "sess-r" }, cfg, log);
	const wait = getActiveQuotaWait(judged.id);
	assert.ok(wait);
	assert.equal(wait.operation.kind, "retry");
	assert.equal(wait.thresholdPercent, 85);
	after = getStep(retried.id)!;
	assert.equal(after.status, "pending");
	assert.equal(after.retryCount, 0, "entering the wait consumes no retry");
	assert.equal(after.recoveryCount, 0);
	assert.equal(listRecoveries(judged.id).length, 0);
	assert.equal(launches(judged.agentName), 2, "the retry was not dispatched");
	assert.equal(getWorkflow(judged.id)?.status, "quota_wait");

	// A ▶ run is gated on the same effective threshold.
	simulate("claude", 86);
	const manual = claudeWorkflow();
	const played = addStep(manual.id, "Reply exactly QA-OK", {});
	await runStep(manual.id, played.id, cfg, log);
	const manualWait = getActiveQuotaWait(manual.id);
	assert.ok(manualWait);
	assert.equal(manualWait.operation.manual, true);
	assert.equal(manualWait.thresholdPercent, 85);
	assert.equal(launches(manual.agentName), 0);
});

// ---------------------------------------------------------------------------------
// Stale and unavailable readings

test("unavailable readings never block, for any harness and any effective threshold", async () => {
	save({ harnesses: { claude: { threshold: 1 }, codex: { threshold: 50 } } });
	for (const runner of HARNESSES) {
		simulate(runner, 99, { status: "unavailable", reason: "timeout" });
		const check = await decide(runner);
		assert.equal(check.gate.decision, "unknown", runner);
		const launched = await launchOn(runner);
		assert.equal(launched.dispatched, 1, `${runner}: an unavailable reading lets the launch start`);
		assert.equal(launched.wait, null);
	}
});

test("stale readings never block, for any harness and any effective threshold", async () => {
	save({ harnesses: { claude: { threshold: 1 }, codex: { threshold: 50 }, copilot: { threshold: 85 } } });
	for (const runner of HARNESSES) {
		simulate(runner, 99, { status: "stale", reason: "rate_limited" });
		const check = await decide(runner);
		assert.equal(check.gate.decision, "unknown", `${runner}: a stale reading is unknown`);
		assert.deepEqual(check.gate.blockingWindows, []);
		assert.equal(check.gate.reason, `${runner} quota unknown (stale: rate_limited)`);
		const launched = await launchOn(runner);
		assert.equal(launched.dispatched, 1, `${runner}: a stale reading lets the launch start`);
		assert.equal(launched.wait, null);
		assert.equal(events(launched.workflow.id, "workflow.quota_wait").length, 0);
		assert.ok(
			logs.some((line) => line.startsWith(`quota unknown: runner=${runner} reason=rate_limited`)),
			`${runner}: one 'quota unknown' line, launching anyway`,
		);
	}
	// The same harnesses with ok readings at 99 do block: only staleness let them through.
	for (const runner of HARNESSES) {
		simulate(runner, 99);
		assert.equal((await decide(runner)).gate.decision, "wait", runner);
	}
});

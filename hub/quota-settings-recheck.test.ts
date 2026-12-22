/**
 * Usage protection, a settings change re-evaluates the pending quota waits it
 * affects (milestone 6, D3; contract row K2's names unchanged: the
 * `workflow.quota_wait` event, the `quota_wait` status, POST
 * /api/workflows/:id/quota-wait/recheck).
 *
 * What is pinned down, with simulated readings only:
 *  - which harnesses a change re-evaluates: those whose EFFECTIVE enabled flag
 *    or threshold changed; none while global protection is off; all of them
 *    once when it comes back on;
 *  - a pending Copilot wait resumes exactly once after its threshold is raised
 *    above its reading (PUT /api/settings/quota), on the same step, phase and
 *    session; one still above keeps waiting with its new threshold and next
 *    check; a harness switched off on its own lets its wait go, once;
 *  - a manual pause stays paused (the change only records the check; Resume
 *    launches it, once);
 *  - waits of other harnesses are untouched (not read, not changed), also
 *    when the global default changes under a harness that overrides it;
 *  - a hub restart between the saved change and its recheck: the waits were
 *    made due with the save, so the boot tick resumes them, once;
 *  - no duplicate launch: the settings recheck racing ticks, API rechecks and
 *    an uncoalesced recheck launches once and records one resume;
 *  - a reading in flight while the settings change is decided with the
 *    settings in force when it ARRIVES: a recheck neither resumes nor keeps a
 *    wait on a superseded threshold, and an initial launch never enters a wait
 *    on one (code review findings, PR #157);
 *  - a manual-review gate stays in force after a settings-triggered resume;
 *  - global off (QA case C8): a pending wait does not resume by itself (the
 *    tick and the boot tick do nothing); switching it back on re-evaluates it
 *    once.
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

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-settings-recheck-"));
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

const { closeDatabase, getStep, getWorkflow, open, saveReportSettings } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { _quotaLaunchImpl, getActiveQuotaWait, getQuotaWait, markQuotaWaitDue } = await import("./quota-wait.ts");
const { quotaHarnessesToRecheck, saveQuotaSettings } = await import("./quota-settings.ts");
const { getStoredQuotaSettings } = await import("./db.ts");
const {
	addStep,
	applyQuotaSettingsUpdate,
	continueStep,
	createWorkflow,
	onStepResult,
	performQuotaRecheck,
	rearmQuotaWaits,
	recheckQuotaWait,
	runQuotaWaitTick,
	saveQuotaSettingsMarkingWaits,
	startWorkflow,
} = await import("./workflow.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaRunner = import("./quota.ts").QuotaRunner;
type StoredQuotaSettings = import("./db.ts").StoredQuotaSettings;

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

const used: Record<QuotaRunner, number> = { claude: 10, codex: 10, copilot: 10 };
const reads: QuotaRunner[] = [];
/** While set, every reading waits for it (a reading in flight). */
let readGate: Promise<void> | null = null;

function simulatedReading(runner: QuotaRunner): QuotaReading {
	const window =
		runner === "copilot"
			? { kind: "premium_requests" as const, scope: null, usedPercent: used[runner], resetsAt: RESET, windowMinutes: null }
			: { kind: "five_hour" as const, scope: null, usedPercent: used[runner], resetsAt: RESET, windowMinutes: 300 };
	return {
		runner,
		accountKey: ACCOUNT_KEY,
		plan: "pro",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [window],
		...(runner === "copilot" ? { entitlement: "limited" as const } : {}),
	};
}

_quotaLaunchImpl.read = async (runner) => {
	reads.push(runner);
	if (readGate) await readGate;
	return simulatedReading(runner);
};

/** Back to the defaults (global on / 90, every harness inheriting), saved directly: no recheck. */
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
	used.claude = 10;
	used.codex = 10;
	used.copilot = 10;
	readGate = null;
	resetSettings();
	// Waits a previous test left pending are set aside: each test counts its own.
	open().prepare("UPDATE quota_waits SET cleared_at = ?, outcome = 'cancelled' WHERE cleared_at IS NULL").run(new Date().toISOString());
	reads.length = 0;
});

const workdirs: string[] = [];
test.after(() => {
	_quotaLaunchImpl.read = null;
	server.close();
	broker.close();
	closeDatabase();
	for (const dir of [...workdirs, tmpHome]) fs.rmSync(dir, { recursive: true, force: true });
});

// --- helpers -----------------------------------------------------------------------

let seq = 0;
function claudeWorkflow() {
	const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-settings-recheck-wd-"));
	workdirs.push(workdir);
	return createWorkflow(`settings recheck ${++seq}`, { workdir, runner: "claude", model: "haiku", permissionMode: "bypassPermissions" });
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

/** The `workflow.quota_wait` events that record a resume. */
const resumes = (workflowId: string) => events(workflowId, "workflow.quota_wait").filter((e) => e.state === "cleared" && e.outcome === "resumed");

async function api(method: string, url: string, body?: unknown) {
	const res = await fetch(`${hub}${url}`, {
		method,
		headers: { "content-type": "application/json", authorization: `Bearer ${cfg.adminToken}` },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/**
 * A pending wait on `runner` at `percent`%: a claude workflow whose step runs on
 * `runner` (its own step for claude, a standalone step otherwise), started and
 * deferred by the gate (default 90).
 */
async function pendingWait(runner: QuotaRunner, percent = 95) {
	used[runner] = percent;
	const workflow = claudeWorkflow();
	const step =
		runner === "claude"
			? addStep(workflow.id, "Reply exactly QA-OK", {})
			: addStep(workflow.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: runner });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const wait = getActiveQuotaWait(workflow.id);
	assert.ok(wait, `a ${runner} wait at ${percent}%`);
	assert.equal(wait.runner, runner);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(launches(hookOf(workflow, step)), 0);
	reads.length = 0;
	return { workflow, step, wait, hook: hookOf(workflow, step) };
}

function stored(over: Partial<StoredQuotaSettings> = {}): StoredQuotaSettings {
	return { ...getStoredQuotaSettings(), ...over };
}

// ---------------------------------------------------------------------------------
// Which harnesses a change re-evaluates

test("a change re-evaluates the harnesses whose effective values changed; none while global is off; all when it comes back on", () => {
	const base = stored({
		enabled: true,
		thresholdPercent: 90,
		harnesses: {
			claude: { enabled: null, threshold: null },
			codex: { enabled: null, threshold: null },
			copilot: { enabled: null, threshold: null },
		},
	});
	const withHarness = (harness: QuotaRunner, override: { enabled: boolean | null; threshold: number | null }) => ({
		...base,
		harnesses: { ...base.harnesses, [harness]: override },
	});
	assert.deepEqual(quotaHarnessesToRecheck(base, base), [], "nothing changed");
	assert.deepEqual(quotaHarnessesToRecheck(base, withHarness("copilot", { enabled: null, threshold: 96 })), ["copilot"]);
	assert.deepEqual(quotaHarnessesToRecheck(base, withHarness("codex", { enabled: false, threshold: null })), ["codex"]);
	assert.deepEqual(
		quotaHarnessesToRecheck(base, withHarness("claude", { enabled: true, threshold: 90 })),
		[],
		"an override equal to what it inherited changes no effective value",
	);
	// The global default moves the inheriting harnesses only.
	const claude80 = withHarness("claude", { enabled: null, threshold: 80 });
	assert.deepEqual(quotaHarnessesToRecheck(claude80, { ...claude80, thresholdPercent: 95 }), ["codex", "copilot"]);
	// Global off: nothing; anything changed while off: nothing; back on: everything, once.
	const off = { ...base, enabled: false };
	assert.deepEqual(quotaHarnessesToRecheck(base, off), []);
	assert.deepEqual(quotaHarnessesToRecheck(off, { ...off, thresholdPercent: 50 }), []);
	assert.deepEqual(quotaHarnessesToRecheck(off, base), ["claude", "codex", "copilot"]);
});

// ---------------------------------------------------------------------------------
// The Copilot wait

test("a pending Copilot wait resumes exactly once after its threshold is raised above its reading (PUT), on the same step, phase and session", async () => {
	const { workflow, step, wait, hook } = await pendingWait("copilot", 95);
	const before = getStep(step.id)!;
	const logStart = logs.length;

	const put = await api("PUT", "/api/settings/quota", { harnesses: { copilot: { threshold: 96 } } });
	assert.equal(put.status, 200);
	assert.equal(put.json.harnesses.copilot.effectiveThreshold, 96);
	await until(() => launches(hook) === 1, "the deferred Copilot step is launched");
	await until(() => getQuotaWait(wait.id)?.clearedAt !== null, "the wait is cleared");

	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(getActiveQuotaWait(workflow.id), null);
	assert.equal(getWorkflow(workflow.id)?.status, "running");
	const after = getStep(step.id)!;
	assert.equal(after.phase, before.phase, "same phase");
	assert.equal(after.sessionId, before.sessionId, "same session");
	assert.equal(after.retryCount, before.retryCount, "no retry consumed");
	assert.equal(resumes(workflow.id).length, 1, "one resume recorded");
	assert.deepEqual(reads, ["copilot"], "one fresh reading, of Copilot only");
	const lines = logs.slice(logStart);
	assert.equal(lines.filter((line) => line.startsWith("quota settings changed for copilot: re-evaluating")).length, 1);
	assert.equal(lines.filter((line) => line.includes("settings recheck") && line.includes("resuming")).length, 1);

	// Nothing launches it again: a tick, an API recheck, the same PUT once more.
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	const again = await api("POST", `/api/workflows/${workflow.id}/quota-wait/recheck`);
	assert.equal(again.status, 409, "no wait to recheck any more");
	await api("PUT", "/api/settings/quota", { harnesses: { copilot: { threshold: 96 } } });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(launches(hook), 1, "launched exactly once");
	assert.equal(resumes(workflow.id).length, 1);

	// The run ends normally.
	await onStepResult(step.id, { ok: true, result: "QA-OK", sessionId: "sess-copilot" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "completed");
});

test("a Copilot wait still above the new threshold keeps waiting, with the new effective threshold and its next check", async () => {
	const { workflow, wait, hook } = await pendingWait("copilot", 95);
	const { settings, recheck } = applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 93 } } }, cfg, log);
	assert.equal(settings.harnesses.copilot.effectiveThreshold, 93);
	const result = await recheck;
	assert.deepEqual(result, { harnesses: ["copilot"], workflowIds: [workflow.id], resumed: 0 });

	const kept = getActiveQuotaWait(workflow.id);
	assert.ok(kept);
	assert.equal(kept.id, wait.id, "the same wait");
	assert.equal(kept.thresholdPercent, 93, "rechecked against the new threshold");
	assert.equal(kept.checks, wait.checks + 1);
	assert.equal(kept.reason, "copilot premium_requests 95% > 93%");
	assert.ok(Date.parse(kept.nextCheckAt) > Date.now(), "its next check is ahead again");
	assert.equal(kept.nextCheckAt, new Date(Date.parse(RESET) + 60_000).toISOString());
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(launches(hook), 0);
	const quotaWait = (await api("GET", `/api/workflows/${workflow.id}`)).json.workflow.quotaWait;
	assert.equal(quotaWait.effectiveThreshold, 93);
	assert.equal(quotaWait.harness, "copilot");
	const last = events(workflow.id, "workflow.quota_wait").at(-1)!;
	assert.equal(last.state, "waiting");
	assert.equal(last.effective_threshold, 93);
	assert.equal(resumes(workflow.id).length, 0);
});

test("switching Copilot's protection off on its own lets its pending wait go, once", async () => {
	const { workflow, hook } = await pendingWait("copilot", 99);
	const { recheck } = applyQuotaSettingsUpdate({ harnesses: { copilot: { enabled: false } } }, cfg, log);
	assert.equal((await recheck).resumed, 1);
	assert.equal(launches(hook), 1);
	assert.deepEqual(reads, [], "no reading needed: Copilot is not checked any more");
	assert.equal(resumes(workflow.id).length, 1);
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(launches(hook), 1);
});

// ---------------------------------------------------------------------------------
// Manual pause

test("a manual pause stays paused: the change only records the check; Resume launches it, once", async () => {
	const { workflow, step, wait, hook } = await pendingWait("copilot", 95);
	const paused = await api("POST", `/api/workflows/${workflow.id}/pause`);
	assert.equal(paused.json.workflow.status, "paused");
	assert.equal(getQuotaWait(wait.id)?.pausedByOperator, true);

	const { recheck } = applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 96 } } }, cfg, log);
	assert.equal((await recheck).resumed, 0, "not resumed by the settings change");
	assert.equal(getWorkflow(workflow.id)?.status, "paused");
	const kept = getActiveQuotaWait(workflow.id);
	assert.ok(kept);
	assert.equal(kept.pausedByOperator, true);
	assert.match(kept.reason, /paused by the operator \(Resume launches it\)$/);
	assert.equal(kept.thresholdPercent, 96, "the check used the new threshold");
	assert.equal(launches(hook), 0);
	// Ticks never touch a paused wait, due or not.
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(launches(hook), 0);
	assert.equal(getWorkflow(workflow.id)?.status, "paused");

	// The operator's Resume launches it, once.
	const resumed = await api("POST", `/api/workflows/${workflow.id}/resume`, { stepIds: [step.id] });
	assert.equal(resumed.status, 200);
	assert.equal(resumed.json.workflow.status, "running");
	assert.equal(launches(hook), 1);
	assert.equal(resumes(workflow.id).length, 1);
});

// ---------------------------------------------------------------------------------
// Other harnesses

test("waits of other harnesses are untouched: not read, not changed", async () => {
	const claude = await pendingWait("claude", 95);
	const codex = await pendingWait("codex", 95);
	const copilot = await pendingWait("copilot", 95);
	const claudeBefore = getQuotaWait(claude.wait.id);
	const codexBefore = getQuotaWait(codex.wait.id);

	const put = await api("PUT", "/api/settings/quota", { harnesses: { copilot: { threshold: 96 } } });
	assert.equal(put.status, 200);
	await until(() => launches(copilot.hook) === 1, "the Copilot wait resumes");
	await new Promise((resolve) => setTimeout(resolve, 50));

	assert.deepEqual(reads, ["copilot"], "only Copilot was read");
	assert.deepEqual(getQuotaWait(claude.wait.id), claudeBefore, "the Claude wait is exactly as it was");
	assert.deepEqual(getQuotaWait(codex.wait.id), codexBefore, "the Codex wait is exactly as it was");
	assert.equal(getWorkflow(claude.workflow.id)?.status, "quota_wait");
	assert.equal(getWorkflow(codex.workflow.id)?.status, "quota_wait");
	assert.equal(launches(claude.hook), 0);
	assert.equal(launches(codex.hook), 0);
	assert.equal(events(claude.workflow.id, "workflow.quota_wait").length, 1, "no new event for Claude");
	assert.equal(events(codex.workflow.id, "workflow.quota_wait").length, 1, "no new event for Codex");
});

test("a new global default re-evaluates the inheriting harnesses only: a Claude override keeps its wait untouched", async () => {
	saveQuotaSettings({ harnesses: { claude: { threshold: 80 } } });
	const claude = await pendingWait("claude", 95);
	const codex = await pendingWait("codex", 95);
	const copilot = await pendingWait("copilot", 95);
	const claudeBefore = getQuotaWait(claude.wait.id);

	const { recheck } = applyQuotaSettingsUpdate({ thresholdPercent: 96 }, cfg, log);
	const result = await recheck;
	assert.deepEqual(result.harnesses, ["codex", "copilot"]);
	assert.equal(result.resumed, 2);
	assert.equal(launches(codex.hook), 1);
	assert.equal(launches(copilot.hook), 1);
	assert.deepEqual([...reads].sort(), ["codex", "copilot"]);
	assert.deepEqual(getQuotaWait(claude.wait.id), claudeBefore, "Claude (override 80) is untouched");
	assert.equal(launches(claude.hook), 0);
});

// ---------------------------------------------------------------------------------
// A restart between the change and the recheck

test("a hub restart between the saved change and its recheck: the boot tick resumes the wait, once", async () => {
	const { workflow, wait, hook } = await pendingWait("copilot", 95);
	assert.ok(Date.parse(wait.nextCheckAt) > Date.now(), "not due on its own for a long while");

	// The hub saves the change (the waits made due in the same transaction) and stops before rechecking.
	const change = saveQuotaSettingsMarkingWaits({ harnesses: { copilot: { threshold: 96 } } });
	assert.deepEqual(change.harnesses, ["copilot"]);
	assert.deepEqual(change.waits.map((w) => w.id), [wait.id]);
	assert.ok(Date.parse(getQuotaWait(wait.id)!.nextCheckAt) <= Date.now(), "due now, persisted with the save");
	assert.equal(launches(hook), 0);

	// The restart: the database closed and reopened, then the daemon's boot path.
	closeDatabase();
	assert.equal(getStoredQuotaSettings().harnesses.copilot.threshold, 96, "the change survived the restart");
	const rearmed = rearmQuotaWaits(log);
	assert.ok(rearmed.some((w) => w.id === wait.id), "re-armed, not cleared");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 1, "the boot tick rechecks it");
	assert.equal(launches(hook), 1, "resumed once");
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
	assert.equal(resumes(workflow.id).length, 1);

	// Nothing runs it a second time.
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(launches(hook), 1);
	assert.equal(resumes(workflow.id).length, 1);
});

// ---------------------------------------------------------------------------------
// No duplicate launch

test("the same resume is not run twice: the settings recheck racing ticks, API rechecks and an uncoalesced recheck launches once", async () => {
	const { workflow, wait, hook } = await pendingWait("copilot", 95);
	const logStart = logs.length;
	const { recheck } = applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 96 } } }, cfg, log);
	const racing = await Promise.all([
		recheck,
		runQuotaWaitTick(cfg, log),
		runQuotaWaitTick(cfg, log),
		recheckQuotaWait(workflow.id, cfg, log, "api"),
		recheckQuotaWait(workflow.id, cfg, log, "tick"),
		performQuotaRecheck(wait.id, cfg, log, "tick"),
		performQuotaRecheck(wait.id, cfg, log, "settings"),
	]);
	assert.ok(racing.length > 0);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(launches(hook), 1, "one launch");
	assert.equal(resumes(workflow.id).length, 1, "one resume recorded");
	assert.equal(logs.slice(logStart).filter((line) => line.includes("the quota allows it — resuming")).length, 1, "one resume logged");
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
});

test("a recheck already in flight when the threshold is raised decides with the new one: the wait resumes once", async () => {
	const { workflow, wait, hook } = await pendingWait("copilot", 95);
	let release!: () => void;
	readGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	// A tick-style recheck starts while the threshold is still 90 and waits for its reading.
	const early = recheckQuotaWait(workflow.id, cfg, log, "tick");
	await until(() => reads.length === 1, "the early reading started");
	// The change lands while that reading is in flight; its own recheck waits for the early one.
	const { recheck } = applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 96 } } }, cfg, log);
	readGate = null;
	release();
	const first = await early;
	assert.equal(first.resumed, true, "the early recheck decided with the 96 in force when its reading arrived");
	const result = await recheck;
	assert.equal(result.resumed, 0, "the settings recheck found nothing left to resume");
	assert.equal(launches(hook), 1, "launched once");
	assert.equal(resumes(workflow.id).length, 1);
	assert.equal(getQuotaWait(wait.id)?.outcome, "resumed");
});

test("a recheck in flight when the threshold is LOWERED does not resume the wait on the superseded one", async () => {
	const { workflow, wait, hook } = await pendingWait("copilot", 95);
	used.copilot = 85; // within the old 90, above the new 80
	let release!: () => void;
	readGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const early = recheckQuotaWait(workflow.id, cfg, log, "tick");
	await until(() => reads.length === 1, "the early reading started");
	const { recheck } = applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 80 } } }, cfg, log);
	readGate = null;
	release();
	assert.equal((await early).resumed, false, "85 is over the 80 in force when the reading arrived");
	assert.equal((await recheck).resumed, 0);
	assert.equal(launches(hook), 0, "nothing launched on the superseded 90");
	const kept = getActiveQuotaWait(workflow.id);
	assert.ok(kept);
	assert.equal(kept.id, wait.id);
	assert.equal(kept.thresholdPercent, 80);
	assert.equal(kept.reason, "copilot premium_requests 85% > 80%");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
});

test("an initial launch whose reading is in flight when the threshold is raised does not enter a wait on the old threshold", async () => {
	used.copilot = 95;
	const workflow = claudeWorkflow();
	const step = addStep(workflow.id, "Reply exactly QA-OK", { kind: "standalone", standaloneRunner: "copilot" });
	let release!: () => void;
	readGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const starting = startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => reads.length === 1, "the launch's reading started");
	// The change finds no wait to re-evaluate: the launch has not decided yet.
	const change = applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 96 } } }, cfg, log);
	assert.deepEqual((await change.recheck).workflowIds, []);
	readGate = null;
	release();
	await starting;
	assert.equal(getActiveQuotaWait(workflow.id), null, "no wait on the superseded 90");
	assert.equal(launches(hookOf(workflow, step)), 1, "launched: 95 is within the 96 in force when the reading arrived");
	assert.equal(events(workflow.id, "workflow.quota_wait").length, 0);
});

test("global protection switched off while a recheck is in flight: neither it nor the queued settings recheck resumes the wait (C8)", async () => {
	const { workflow, wait, hook } = await pendingWait("copilot", 95);
	let release!: () => void;
	readGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const early = recheckQuotaWait(workflow.id, cfg, log, "tick");
	await until(() => reads.length === 1, "the early reading started");
	// Copilot raised (its recheck queued behind the early one), then global protection off.
	const raised = applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 96 } } }, cfg, log);
	const off = applyQuotaSettingsUpdate({ enabled: false }, cfg, log);
	assert.deepEqual((await off.recheck).workflowIds, []);
	readGate = null;
	release();
	assert.equal((await early).resumed, false, "the tick does not resume it with protection off");
	assert.equal((await raised.recheck).resumed, 0, "nor does the queued settings recheck");
	assert.equal(launches(hook), 0);
	assert.equal(getActiveQuotaWait(workflow.id)?.id, wait.id, "still pending");
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");
	// Back on: re-evaluated once against 96, resumed once.
	const on = applyQuotaSettingsUpdate({ enabled: true }, cfg, log);
	assert.equal((await on.recheck).resumed, 1);
	assert.equal(launches(hook), 1);
	assert.equal(resumes(workflow.id).length, 1);
});

test("a manual-review gate stays in force after a settings-triggered resume", async () => {
	used.claude = 95;
	const workflow = claudeWorkflow();
	const gated = addStep(workflow.id, "Reply exactly QA-GATED", { manualReview: true });
	const next = addStep(workflow.id, "Reply exactly QA-NEXT", {});
	await startWorkflow(workflow.id, cfg, log, [gated.id, next.id]);
	assert.equal(getActiveQuotaWait(workflow.id)?.stepId, gated.id, "the gated step waits for quota");

	// The settings change resumes the gated step, once.
	assert.equal((await applyQuotaSettingsUpdate({ harnesses: { claude: { threshold: 96 } } }, cfg, log).recheck).resumed, 1);
	assert.equal(launches(workflow.agentName), 1);
	await onStepResult(gated.id, { ok: true, result: "QA-GATED", sessionId: "s-gate" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "waiting", "stopped at its manual review");
	assert.equal(getStep(gated.id)?.status, "waiting");

	// Another change and a tick never pass the review.
	await applyQuotaSettingsUpdate({ harnesses: { claude: { threshold: 97 } } }, cfg, log).recheck;
	await runQuotaWaitTick(cfg, log);
	assert.equal(getWorkflow(workflow.id)?.status, "waiting");
	assert.equal(getStep(next.id)?.status, "pending");
	assert.equal(launches(workflow.agentName), 1, "the next step did not start");

	// The operator's Continue does; the next step is checked against Claude's 97 and runs.
	await continueStep(workflow.id, gated.id, cfg, log);
	assert.equal(getStep(gated.id)?.status, "done");
	assert.equal(launches(workflow.agentName), 2);
	assert.equal(getActiveQuotaWait(workflow.id), null);
});

// ---------------------------------------------------------------------------------
// Global off and on (QA case C8)

test("global off: a pending wait does not resume by itself (tick and boot tick do nothing); switching it back on re-evaluates it once", async () => {
	const { workflow, wait, hook } = await pendingWait("copilot", 95);
	const off = applyQuotaSettingsUpdate({ enabled: false }, cfg, log);
	assert.deepEqual(await off.recheck, { harnesses: [], workflowIds: [], resumed: 0 });
	assert.equal(getActiveQuotaWait(workflow.id)?.id, wait.id, "still pending");

	// Even due, and with quota available, nothing resumes it while protection is off globally.
	used.copilot = 10;
	markQuotaWaitDue(wait.id, new Date().toISOString());
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(await runQuotaWaitTick(cfg, log, "boot"), 0);
	// A per-harness change while off re-evaluates nothing either.
	assert.deepEqual((await applyQuotaSettingsUpdate({ harnesses: { copilot: { threshold: 99 } } }, cfg, log).recheck).workflowIds, []);
	assert.equal(launches(hook), 0);
	assert.deepEqual(reads, []);
	assert.equal(getWorkflow(workflow.id)?.status, "quota_wait");

	// Back on: every pending wait is re-evaluated, once.
	const on = applyQuotaSettingsUpdate({ enabled: true }, cfg, log);
	const result = await on.recheck;
	assert.deepEqual(result.harnesses, ["claude", "codex", "copilot"]);
	assert.deepEqual(result.workflowIds, [workflow.id]);
	assert.equal(result.resumed, 1);
	assert.equal(launches(hook), 1);
	assert.equal(resumes(workflow.id).length, 1);
	assert.equal(await runQuotaWaitTick(cfg, log), 0);
	assert.equal(launches(hook), 1);
});

test("a bad PUT saves nothing and marks no wait due", async () => {
	const { wait } = await pendingWait("copilot", 95);
	const before = getQuotaWait(wait.id);
	const res = await api("PUT", "/api/settings/quota", { harnesses: { copilot: { threshold: 101 } } });
	assert.equal(res.status, 400);
	assert.throws(() => saveQuotaSettingsMarkingWaits({ harnesses: { copilot: { threshold: 0 } } }), RangeError);
	assert.deepEqual(getQuotaWait(wait.id), before, "the wait is exactly as it was");
	assert.equal(getStoredQuotaSettings().harnesses.copilot.threshold, null);
});

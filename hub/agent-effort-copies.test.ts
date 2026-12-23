/**
 * Reasoning effort, copies and the older bridge (contract rows E2 and E3).
 *
 * - A clone on the same agent keeps the workflow's effort, Failure recovery's
 *   effort and each standalone step's; a clone on another agent drops the ones
 *   that belonged to the old agent, by the rules of the models. A scheduled
 *   instance is a clone on the same agent: it keeps them.
 * - A bridge whose GET /health does not list the capability "effort" ignores a
 *   hook's effort. The run goes on, and the step gets ONE note saying so: a
 *   retry, a judge pass or a recovery of the same step adds no other. With the
 *   capability, or without an effort, there is no note.
 *
 * (Templates, bundles, the catalog and the wire are in standalone-contract.test.ts
 * and failure-recovery-contract.test.ts, next to the model's.)
 *
 * Hermetic: a throwaway HOME, TARGET_HOME and AWB_HOME, and a fake awb broker on
 * a random port that answers GET /health with the capabilities a test gives it,
 * records every run it is sent and never calls back: the tests play the agent
 * through `onStepResult`.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-agent-effort-copies-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });

// --- the fake awb broker ---------------------------------------------------------
/** What GET /health lists; null = an answer without `capabilities` at all (the oldest bridges). */
let capabilities: string[] | null = ["preflight", "failure_kind"];
let healthChecks = 0;
const runs: { path: string; body: { jobId?: string; input?: string; preflightUrl?: string } }[] = [];
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		res.writeHead(200, { "content-type": "application/json" });
		if (req.method === "GET" && req.url === "/health") {
			healthChecks++;
			res.end(JSON.stringify({ ok: true, ...(capabilities ? { capabilities } : {}) }));
			return;
		}
		let body = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		} catch {
			body = {};
		}
		runs.push({ path: req.url ?? "", body });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
const hooksFile = path.join(awbHome, "hooks.json");
fs.writeFileSync(hooksFile, JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

const db = await import("./db.ts");
const { getStep, getWorkflow, listStepNotes, listSteps, updateWorkflowSchedule } = db;
const { hookRuntime } = await import("./awb.ts");
const { _brokerCapabilitiesImpl, CAPABILITY_EFFORT, clearBrokerCapabilitiesCache, probeBrokerHealth } = await import("./awb-capabilities.ts");
const { effortNotAppliedNote } = await import("./effort-note.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { addStep, cloneScheduledInstance, cloneWorkflow, createWorkflow, onStepResult, setSchedule, startWorkflow } = await import("./workflow.ts");

const cfg = loadConfig();
const log = (_message: string) => {};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;

test.after(() => {
	_brokerCapabilitiesImpl.probe = null;
	server.close();
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

function hooks(): Record<string, Record<string, unknown>> {
	return (JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, Record<string, unknown>> }).hooks;
}

function runsTo(hookName: string) {
	return runs.filter((r) => r.path === `/hook/${hookName}`);
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

let seq = 0;
function workflowOn(options: Parameters<typeof createWorkflow>[1] = {}) {
	return createWorkflow(`QA- effort copies ${++seq}`, {
		workdir: fs.mkdtempSync(path.join(tmpHome, "wd-")),
		runner: "claude",
		model: "haiku",
		permissionMode: "bypassPermissions",
		...options,
	});
}

function standaloneEfforts(workflowId: string): (string | null)[] {
	return listSteps(workflowId)
		.filter((s) => s.kind === "standalone")
		.map((s) => s.standaloneEffort);
}

/** A workflow with all three efforts: its own, its recovery's, and two standalone steps'. */
function withThreeEfforts() {
	const workflow = workflowOn({ effort: "high", recoveryEffort: "max" });
	addStep(workflow.id, "QA- an agent step");
	// Its own level on the workflow's agent: it follows the workflow's agent.
	addStep(workflow.id, "QA- own level, workflow's agent", { kind: "standalone", useSubagent: false, standaloneEffort: "low" });
	// Its own level on its own agent: that agent does not change with the clone.
	addStep(workflow.id, "QA- own level, own agent", { kind: "standalone", useSubagent: false, standaloneRunner: "codex", standaloneEffort: "xhigh" });
	return workflow;
}

// --- clones and scheduled instances ------------------------------------------------------

test("a clone on the same agent keeps the workflow's effort, recovery's effort and every standalone step's", () => {
	const source = withThreeEfforts();
	const clone = cloneWorkflow(source.id, { name: "QA- same agent" });
	assert.equal(hookRuntime(clone.hookUrl).effort, "high");
	assert.equal(hooks()[clone.agentName]!.effort, "high");
	assert.equal(getWorkflow(clone.id)!.recoveryEffort, "max");
	assert.equal(hooks()[`${clone.agentName}-recovery`]!.effort, "max");
	assert.deepEqual(standaloneEfforts(clone.id), ["low", "xhigh"]);

	// Overridden on the way out: a level, or empty for the CLI default.
	const changed = cloneWorkflow(source.id, { name: "QA- overridden", effort: "medium", recoveryEffort: null });
	assert.equal(hookRuntime(changed.hookUrl).effort, "medium");
	assert.equal(getWorkflow(changed.id)!.recoveryEffort, null);
	assert.deepEqual(standaloneEfforts(changed.id), ["low", "xhigh"]);
});

test("a clone on another agent drops the efforts that belonged to the old agent, like the models", () => {
	const source = withThreeEfforts();
	const clone = cloneWorkflow(source.id, { name: "QA- on copilot", runner: "copilot" });
	assert.equal(hookRuntime(clone.hookUrl).harness, "copilot");
	assert.equal(hookRuntime(clone.hookUrl).effort, null, "the workflow's level was claude's");
	assert.equal("effort" in hooks()[clone.agentName]!, false);
	assert.equal(hookRuntime(clone.hookUrl).model, null, "exactly like its model");
	assert.equal(getWorkflow(clone.id)!.recoveryEffort, null, "so was recovery's");
	// The step that ran the workflow's agent loses its level; the one on codex keeps its own.
	assert.deepEqual(standaloneEfforts(clone.id), [null, "xhigh"]);
	// A level of the new agent can be given on the way out.
	const given = cloneWorkflow(source.id, { name: "QA- copilot level", runner: "copilot", effort: "minimal", recoveryEffort: "none" });
	assert.equal(hookRuntime(given.hookUrl).effort, "minimal");
	assert.equal(getWorkflow(given.id)!.recoveryEffort, "none");
});

test("a scheduled instance keeps the three efforts, generation after generation", () => {
	const source = withThreeEfforts();
	setSchedule(source.id, { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid" });
	let armed = getWorkflow(source.id)!;
	for (let generation = 1; generation <= 2; generation++) {
		const next = cloneScheduledInstance(armed.id, new Date(Date.parse(armed.nextRunAt!) + 86_400_000));
		updateWorkflowSchedule(armed.id, { scheduleState: "fired", nextRunAt: null });
		assert.equal(next.scheduleState, "armed", `generation ${generation}`);
		assert.equal(hookRuntime(next.hookUrl).effort, "high", `generation ${generation}`);
		assert.equal(getWorkflow(next.id)!.recoveryEffort, "max", `generation ${generation}`);
		assert.equal(hooks()[`${next.agentName}-recovery`]!.effort, "max", `generation ${generation}`);
		assert.deepEqual(standaloneEfforts(next.id), ["low", "xhigh"], `generation ${generation}`);
		armed = getWorkflow(next.id)!;
	}
});

// --- the older bridge -------------------------------------------------------------------------

/** Runs `body` with the hub really asking the fake broker's /health, as it does in production. */
async function withProbing(caps: string[] | null, body: () => Promise<void>): Promise<void> {
	capabilities = caps;
	_brokerCapabilitiesImpl.probe = probeBrokerHealth;
	clearBrokerCapabilitiesCache();
	try {
		await body();
	} finally {
		_brokerCapabilitiesImpl.probe = null;
	}
}

function effortNotes(stepId: string): string[] {
	return listStepNotes(stepId)
		.map((n) => n.content)
		.filter((content) => content.startsWith("Effort "));
}

const PASS = JSON.stringify({ ok: true, reason: "met" });
const REJECT = JSON.stringify({ ok: false, reason: "QA- not yet" });

/**
 * One judged step that the judge rejects once and accepts after its retry: four
 * runs on the workflow's hook (exec, judge, exec again, judge again), each one
 * preceded by a fresh GET /health. Returns it once it is done.
 */
async function runWithRetry(options: Parameters<typeof createWorkflow>[1]) {
	const workflow = workflowOn(options);
	const step = addStep(workflow.id, "QA- a step the judge rejects once", { acceptanceCriteria: "it says done", maxRetries: 1, retryIntervalSeconds: 0 });
	const checksBefore = healthChecks;
	const hook = workflow.agentName;
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await until(() => runsTo(hook).length === 1);
	await onStepResult(step.id, { ok: true, result: "QA- first try", sessionId: "qa-session" }, cfg, log);
	await until(() => runsTo(hook).length === 2);
	await onStepResult(step.id, { ok: true, result: REJECT, sessionId: "qa-session" }, cfg, log);
	await until(() => runsTo(hook).length === 3);
	assert.equal(getStep(step.id)!.retryCount, 1, "the judge's rejection took the retry");
	await onStepResult(step.id, { ok: true, result: "QA- done", sessionId: "qa-session" }, cfg, log);
	await until(() => runsTo(hook).length === 4);
	await onStepResult(step.id, { ok: true, result: PASS, sessionId: "qa-session" }, cfg, log);
	await until(() => getStep(step.id)!.status === "done");
	assert.ok(healthChecks >= checksBefore + 4, "the hub asked the broker what it can do before every run");
	return { workflow, step };
}

test("an older bridge: the step runs and finishes, and has exactly one note after a retry", async () => {
	await withProbing(["preflight", "failure_kind"], async () => {
		const { workflow, step } = await runWithRetry({ effort: "high" });
		assert.equal(getStep(step.id)!.status, "done", "the run went on");
		assert.equal(getStep(step.id)!.retryCount, 1, "and was retried once");
		assert.deepEqual(effortNotes(step.id), [effortNotAppliedNote("high")], "one note, not one per attempt");
		assert.equal(
			effortNotes(step.id)[0],
			'Effort "high" was not applied: the running agent-webhook-bridge does not support it. Update it and restart the hub and the broker.',
		);
		assert.equal(hookRuntime(workflow.hookUrl).effort, "high", "the hook keeps the level for a newer bridge");
		const note = listStepNotes(step.id).find((n) => n.content.startsWith("Effort "))!;
		assert.equal(note.theme, "warning");
	});
});

test("a bridge whose /health has no capabilities field at all counts as an older bridge too", async () => {
	await withProbing(null, async () => {
		const { step } = await runWithRetry({ effort: "low" });
		assert.deepEqual(effortNotes(step.id), [effortNotAppliedNote("low")]);
	});
});

test("a bridge with the capability: the step has no note", async () => {
	assert.equal(CAPABILITY_EFFORT, "effort");
	await withProbing(["preflight", "failure_kind", "effort"], async () => {
		const { step } = await runWithRetry({ effort: "high" });
		assert.deepEqual(effortNotes(step.id), []);
	});
});

test("an older bridge and no effort: no note, the run is the run of today", async () => {
	await withProbing(["preflight", "failure_kind"], async () => {
		const { step } = await runWithRetry({});
		assert.deepEqual(effortNotes(step.id), []);
	});
});

test("an older bridge: a standalone step's effective effort gets the note on that step, once", async () => {
	await withProbing(["preflight", "failure_kind"], async () => {
		const workflow = workflowOn();
		const step = addStep(workflow.id, "QA- standalone with a level", {
			kind: "standalone",
			useSubagent: false,
			standaloneEffort: "max",
			acceptanceCriteria: "it says done",
			maxRetries: 1,
			retryIntervalSeconds: 0,
		});
		const hook = `${workflow.agentName}-standalone-${step.id.slice(0, 8)}`;
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		await until(() => runsTo(hook).length === 1);
		await onStepResult(step.id, { ok: true, result: "QA- first try", sessionId: "qa-own" }, cfg, log);
		await until(() => runsTo(hook).length === 2);
		await onStepResult(step.id, { ok: true, result: REJECT, sessionId: "qa-own" }, cfg, log);
		await until(() => runsTo(hook).length === 3);
		assert.equal(getStep(step.id)!.retryCount, 1);
		assert.deepEqual(effortNotes(step.id), [effortNotAppliedNote("max")], "on the step, once, after its retry");
		assert.equal(runsTo(workflow.agentName).length, 0, "it ran on its own hook");
	});
});

test("an older bridge: a recovery with its own effort notes the failed step once; a recovery without one does not", async () => {
	await withProbing(["preflight", "failure_kind"], async () => {
		for (const [recoveryEffort, expected] of [
			["max", [effortNotAppliedNote("max")]],
			[null, []],
		] as const) {
			const workflow = workflowOn(recoveryEffort ? { recoveryEffort } : {});
			const step = addStep(workflow.id, "Write hello into out.txt", { acceptanceCriteria: "out.txt contains goodbye", maxRetries: 0, recoverOnFailure: true });
			await startWorkflow(workflow.id, cfg, log, [step.id]);
			await until(() => runsTo(workflow.agentName).length === 1);
			await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "qa-main" }, cfg, log);
			await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "hello, not goodbye" }), sessionId: "qa-main" }, cfg, log);
			await until(() => runsTo(`${workflow.agentName}-recovery`).length === 1);
			assert.deepEqual(effortNotes(step.id), expected, String(recoveryEffort));
		}
	});
});

test("an older bridge: the workflow's effort and then its recovery's at another level still leave one note on the step", async () => {
	await withProbing(["preflight", "failure_kind"], async () => {
		const workflow = workflowOn({ effort: "high", recoveryEffort: "max" });
		const step = addStep(workflow.id, "Write hello into out.txt", { acceptanceCriteria: "out.txt contains goodbye", maxRetries: 0, recoverOnFailure: true });
		await startWorkflow(workflow.id, cfg, log, [step.id]);
		await until(() => runsTo(workflow.agentName).length === 1);
		await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "qa-main" }, cfg, log);
		await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "hello, not goodbye" }), sessionId: "qa-main" }, cfg, log);
		await until(() => runsTo(`${workflow.agentName}-recovery`).length === 1);
		// The step's run at high wrote it; the recovery at max finds it and adds none.
		assert.deepEqual(effortNotes(step.id), [effortNotAppliedNote("high")]);
	});
});

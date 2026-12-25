/**
 * The broker's pre-start check (`preflight`, rule H1) while a Target resumes and while it is paused again (P3, P6;
 * docs/targets.md "Resuming a Target"). The fake broker advertises `preflight` and asks the check of every run it
 * is sent: before its answer to the dispatch, right after it, or late. It starts only the runs told to proceed.
 *
 * Same harness as target-resume-wakes.test.ts (the fixtures, the held rows, the quota fakes), with the broker
 * replaced. Counted by what the broker received and started, not by what the hub says.
 */
import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-inflight-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
// --- the fake broker: it advertises `preflight`, and asks the pre-start check of every run it is sent ----------

/** Every dispatch the broker received, in order: the job, its prompt, the session it was sent to, and the check it was given. */
const dispatches: { path: string; jobId: string; input: string; sessionId: string | null; preflightUrl: string | null }[] = [];
/** The pre-start check answers the broker got, in the order it got them. */
const answers: { jobId: string; status: number; json: Record<string, any> }[] = [];
/** The runs the broker started: each dispatch whose check said proceed, in order. */
const starts: string[] = [];
/**
 * When the broker asks the check of a run: `before` its answer to the dispatch, `after` it (right after, not
 * waiting for the hub), or `late`, when the test asks it with flushLateChecks.
 */
const askMode: { mode: "before" | "after" | "late" } = { mode: "before" };
/** The checks `late` mode holds, in the order their runs were sent. */
const lateChecks: { jobId: string; ask: () => Promise<void> }[] = [];
/** Runs while the broker handles a dispatch, before it asks the check: a test can pause the Target there. */
const brokerHooks: { onDispatch: ((jobId: string) => void) | null } = { onDispatch: null };
/** The kills the broker received. */
let aborts = 0;
/** The test's own hub server: the checks the broker asks are answered there, whatever address the hub gave them. */
let httpBase = "";

/** The check's URL on the test's hub server (the same path and token the hub gave the broker). */
function hubCheckUrl(url: string): string {
	const parsed = new URL(url);
	return `${httpBase}${parsed.pathname}${parsed.search}`;
}

async function postJson(url: string, body: unknown): Promise<{ status: number; json: Record<string, any> }> {
	const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const text = await res.text();
	let json: Record<string, any> = {};
	try {
		json = JSON.parse(text);
	} catch {
		json = { raw: text };
	}
	return { status: res.status, json };
}

const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		void (async () => {
			if (req.method === "GET" && req.url === "/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, hooks: [], capabilities: ["preflight"] }));
				return;
			}
			if ((req.url ?? "").endsWith("/abort")) {
				aborts++;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ result: "killed", signal: "SIGTERM" }));
				return;
			}
			let body: { jobId?: unknown; input?: unknown; preflightUrl?: unknown } = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as typeof body;
			} catch {
				body = {};
			}
			const jobId = typeof body.jobId === "string" ? body.jobId : "";
			const sessionHeader = req.headers.sessionid;
			const check = typeof body.preflightUrl === "string" ? hubCheckUrl(body.preflightUrl) : null;
			dispatches.push({
				path: req.url ?? "",
				jobId,
				input: typeof body.input === "string" ? body.input : "",
				sessionId: typeof sessionHeader === "string" ? sessionHeader : null,
				preflightUrl: check,
			});
			brokerHooks.onDispatch?.(jobId);
			const ask = async (): Promise<void> => {
				if (check === null) {
					starts.push(jobId);
					return;
				}
				const answer = await postJson(check, { preflight: true, jobId });
				answers.push({ jobId, status: answer.status, json: answer.json });
				if (answer.json.proceed === true) starts.push(jobId);
			};
			if (check === null) starts.push(jobId);
			else if (askMode.mode === "before") await ask();
			else if (askMode.mode === "late") lateChecks.push({ jobId, ask });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			if (check !== null && askMode.mode === "after") void ask();
		})();
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerAddress = broker.address();
if (!brokerAddress || typeof brokerAddress === "string") throw new Error("fake broker did not bind a port");
const hookBase = `http://127.0.0.1:${brokerAddress.port}/hook`;
// The awb config names the fake broker, so every hook (also the ones createWorkflow writes) goes to it.
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerAddress.port, hooks: {} }));
broker.unref();


fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: brokerAddress.port, hooks: {} }));

const {
	addStep,
	abortStep,
	createWorkflow,
	expireStale,
	forceStepStatus,
	onRecoveryResult,
	onStepResult,
	pauseWorkflow,
	preflightRecoveryRun,
	preflightStepRun,
	reclaimDeferredRun,
	reclaimHeldRecovery,
	recheckQuotaWait,
	recheckQuotaWaitsAfterSettingsChange,
	relaunchFromRecovery,
	removeStep,
	restartWorkflow,
	resumeWorkflow,
	startTargetRelease,
	runQuotaWaitTick,
	saveQuotaSettingsMarkingWaits,
	setWorkflowStepSelection,
	startWorkflow,
	continueStep,
	editStep,
	setSchedule,
} = await import("./workflow.ts");
const { getRecovery, getStep, getWorkflow, insertStep, insertWorkflow, listRecoveries, listSteps, open, saveReportSettings } = await import("./db.ts");
const { getStepRunRecord } = await import("./quota-preflight.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const { _quotaLaunchImpl, getActiveQuotaWait } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-settings.ts");
const {
	addMilestone,
	createTarget,
	getTargetDetail,
	listHeldOperations,
	listTargetWakes,
	setTargetPlanner,
	setWorkflowMilestone,
} = await import("./targets-store.ts");
const { pauseOf, pauseTarget } = await import("./target-pause.ts");
const { resumeTarget } = await import("./target-resume.ts");
const { getTarget, addTargetLog, setTargetPlannerPaused } = await import("./targets-store.ts");
const { failureKindLabel } = await import("./workflow.ts");
const { startStateOf, startTarget, TargetStartBlocked } = await import("./target-start.ts");
const { deliverPendingWakes, installTargetWakes, queueOperatorNoteWake, uninstallTargetWakes, whenTargetWakesIdle } = await import("./target-wake.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { preflightStepRun: preflightStep } = await import("./workflow.ts");
const { _brokerCapabilitiesImpl, clearBrokerCapabilitiesCache } = await import("./awb-capabilities.ts");
const { _impl: awbImpl, refreshDockerAvailable } = await import("./awb.ts");

const cfg = loadConfig();
const silent = () => {};
installTargetWakes(cfg, silent);
// Reporting on for the whole file: the report queue is where the tests read what was stored.
saveReportSettings({ enabled: true, url: "http://127.0.0.1:9/ingest", token: "test", intervalMs: 60_000, includeConversations: "off" });

let seq = 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for the engine");
		await sleep(20);
	}
}

interface Spec {
	description: string;
	options?: Record<string, unknown>;
}

/** A workflow on the fake broker, with its steps inserted directly (command steps and standalone ones need no hook). */
function insertedWorkflow(name: string, specs: Spec[], milestoneId?: string): string {
	const id = `wf-d3-${++seq}`;
	insertWorkflow({ id, name, agentName: `agent-${id}`, hookUrl: `${hookBase}/${id}`, secret: "s3cret", mdPath: path.join(tmpHome, `${id}.md`) });
	for (const spec of specs) insertStep(id, spec.description, (spec.options ?? {}) as never);
	if (milestoneId) setWorkflowMilestone(id, milestoneId);
	return id;
}

/** A workflow made by createWorkflow: its hook names a claude harness, and its failed steps can start a recovery. */
function createdWorkflow(name: string, specs: Spec[], milestoneId?: string): string {
	const workdir = path.join(tmpHome, `workdir-${++seq}`);
	fs.mkdirSync(workdir, { recursive: true });
	const workflow = createWorkflow(name, { workdir, runner: "claude", model: "haiku", permissionMode: "bypassPermissions" });
	for (const spec of specs) addStep(workflow.id, spec.description, (spec.options ?? {}) as never);
	if (milestoneId) setWorkflowMilestone(workflow.id, milestoneId);
	return workflow.id;
}

/**
 * A workflow with a workdir, for command steps: their pipelines run there, so a pipeline that
 * cannot start (no directory) would fail for the wrong reason.
 */
function commandWorkflow(name: string, specs: Spec[], milestoneId?: string): string {
	const workdir = path.join(tmpHome, `workdir-${++seq}`);
	fs.mkdirSync(workdir, { recursive: true });
	const workflow = createWorkflow(name, { workdir });
	for (const spec of specs) addStep(workflow.id, spec.description, (spec.options ?? {}) as never);
	if (milestoneId) setWorkflowMilestone(workflow.id, milestoneId);
	return workflow.id;
}

/** A Target (active, with a planner) and its first milestone. */
function targetFixture(name: string) {
	const target = createTarget({ name, status: "active" });
	const planner = insertedWorkflow(`${name} planner`, [{ description: "plan the next milestone" }]);
	setTargetPlanner(target.id, planner);
	const first = addMilestone(target.id, { title: "First" });
	return { target, planner, first };
}

/** The runs the fake broker received for a workflow: its steps' runs (exec, judge, branch) and its recoveries'. */
function runsOf(workflowId: string): number {
	const jobs = new Set([...listSteps(workflowId).map((s) => s.id), ...listRecoveries(workflowId).map((r) => r.id)]);
	return dispatches.filter((d) => jobs.has(d.jobId)).length;
}

/** The held operations of one workflow of a Target, as (step, kind) pairs, in the order held. */
function heldOf(targetId: string, workflowId: string): [string | null, string][] {
	return listHeldOperations(targetId)
		.filter((h) => h.workflowId === workflowId)
		.map((h) => [h.stepId, h.kind]);
}

function heldRowOf(targetId: string, workflowId: string) {
	const rows = listHeldOperations(targetId).filter((h) => h.workflowId === workflowId);
	assert.equal(rows.length, 1, "exactly one operation is held");
	return rows[0];
}

/** The pipelines the runs of a workflow executed, in the order they ran. */
const pipelineRunsSince = (workflowId: string): string[] =>
	(open().prepare("SELECT pipeline_id FROM pipeline_runs WHERE workflow_id = ? ORDER BY rowid").all(workflowId) as { pipeline_id: string }[]).map((r) => r.pipeline_id);

/** The attempt numbers of the runs of a workflow's pipelines, in the order they ran. */
const pipelineAttemptsOf = (workflowId: string): number[] =>
	(open().prepare("SELECT attempt FROM pipeline_runs WHERE workflow_id = ? ORDER BY rowid").all(workflowId) as { attempt: number }[]).map((r) => r.attempt);

const pipelineRunsOf = (workflowId: string): number =>
	(open().prepare("SELECT COUNT(*) AS n FROM pipeline_runs WHERE workflow_id = ?").get(workflowId) as { n: number }).n;

/** The kinds of the report events a workflow queued (reporting is on for this file). */
const reportKindsOf = (workflowId: string): string[] =>
	(open().prepare("SELECT kind FROM report_events WHERE workflow_id = ?").all(workflowId) as { kind: string }[]).map((r) => r.kind);

const PASS_PIPELINE = `name: pass\nsteps:\n  - run: echo ok\n`;
const FAIL_PIPELINE = `name: fail\nsteps:\n  - run: exit 1\n`;
const passPipeline = insertPipeline({ source: PASS_PIPELINE, approve: true });
const failPipeline = insertPipeline({ source: FAIL_PIPELINE, approve: true });
// Fails its first run and passes its retry: the flag file is in the workflow's directory, where the pipeline runs.
const flakyPipeline = insertPipeline({ source: "name: flaky\nsteps:\n  - run: test -f retry.flag || (touch retry.flag && exit 1)\n", approve: true });

const REJECT = (reason: string) => JSON.stringify({ ok: false, reason });
const ACCEPT = JSON.stringify({ ok: true, reason: "fine" });



// --- the resume, the wakes and the Start attempt ----------------------------------------

/** Resumes a Target the way the route does: the pause ends, then the release launches what it held, then the wakes go out. */
function resume(targetId: string): boolean {
	const outcome = resumeTarget(targetId);
	if (outcome.resumed) startTargetRelease(targetId, cfg, silent);
	return outcome.resumed;
}

/** Waits until the Target's pause is over: nothing is held, and the release has finished. */
const releasedOf = (targetId: string) => until(() => getTarget(targetId)?.pausedAt === null);

/** A quota reading for a runner at this usage (the reader the quota tests inject). */
function quotaReading(runner: string, usedPercent: number) {
	const resetsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
	return {
		runner,
		accountKey: "release-account",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: new Date().toISOString(),
		ageSeconds: 0,
		windows: [{ kind: "five_hour", scope: null, usedPercent, resetsAt, windowMinutes: 300 }],
	} as never;
}

/** The quota readings a launch makes while the next one is held: each waits until the test answers it. */
const heldReads: ((runner: string) => void)[] = [];
let holdNextReads = 0;

/** Holds the next quota reading (true), or lets every reading through at 10% (false). */
function holdQuotaReads(on: boolean): void {
	holdNextReads = on ? 1 : 0;
	_quotaLaunchImpl.read = async (runner) => {
		if (holdNextReads > 0) {
			holdNextReads--;
			return new Promise((resolve) => heldReads.push((r) => resolve(quotaReading(r, 10))));
		}
		return quotaReading(runner as string, 10);
	};
}

/** Answers the readings the launches wait on, so they go on. */
function answerHeldReads(): void {
	for (const answer of heldReads.splice(0)) answer("claude");
}

/** The quota gate on for a race test: readings at 10%, so launches go through unless a test holds one. */
function quotaOn(): void {
	answerHeldReads();
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	holdQuotaReads(false);
}

function quotaOff(): void {
	holdQuotaReads(false);
	saveQuotaSettings({ enabled: false });
}

/** Resumes with the release's next launch held at its quota reading: it waits there until `answerHeldReads`. */
async function resumeAtReading(targetId: string): Promise<void> {
	holdQuotaReads(true);
	assert.equal(resume(targetId), true);
	await until(() => heldReads.length === 1);
}

/** Runs a call and returns the error it threw, or null when it went through. */
async function errorOf(call: () => Promise<unknown>): Promise<unknown> {
	try {
		await call();
		return null;
	} catch (err) {
		return err;
	}
}

holdQuotaReads(false);

/** The runs the broker received for one job. */
const runsOfJob = (jobId: string) => dispatches.filter((d) => d.jobId === jobId);

/** The job ids the broker received, in the order it received them, for one workflow (its steps and recoveries). */
function orderOf(workflowId: string): string[] {
	const jobs = new Set([...listSteps(workflowId).map((s) => s.id), ...listRecoveries(workflowId).map((r) => r.id)]);
	return dispatches.filter((d) => jobs.has(d.jobId)).map((d) => d.jobId);
}

/** The wake entries of a Target's log, oldest first. */
const wakeLog = (targetId: string): string[] =>
	(getTargetDetail(targetId)?.log ?? []).filter((e: { kind: string }) => e.kind === "wake").map((e: { message: string }) => e.message).reverse();

/** A Target with a planner (on the fake broker, two steps) and two milestones. */
function wakeFixture(name: string, plannerKind: "inserted" | "created" = "inserted") {
	const target = createTarget({ name, status: "active" });
	const planner = plannerKind === "created"
		? createdWorkflow(`${name} planner`, [{ description: "plan one" }, { description: "plan two" }])
		: insertedWorkflow(`${name} planner`, [{ description: "plan one" }, { description: "plan two" }]);
	setTargetPlanner(target.id, planner);
	const first = addMilestone(target.id, { title: "First" });
	const second = addMilestone(target.id, { title: "Second" });
	return { target, planner, first, second };
}

/** Answers a step's run, and its judge's verdict when it has one, as awb's callbacks would. */
async function finish(stepId: string, sessionId: string, result = "done"): Promise<void> {
	await onStepResult(stepId, { ok: true, result, sessionId }, cfg, silent);
	if (getStep(stepId)?.phase === "judge") {
		await onStepResult(stepId, { ok: true, result: ACCEPT, sessionId }, cfg, silent);
	}
}

/** The planner's steps that a wake appended, in the order they were appended. */
const wakeStepsOf = (plannerId: string) => listSteps(plannerId).filter((s) => s.description.startsWith("Wake:"));

/** The wake log entries of a Target that say a wake reached the planner, oldest first. */
const reachedPlanner = (targetId: string): string[] =>
	(getTargetDetail(targetId)?.log ?? [])
		.filter((e: { kind: string; message: string }) => e.kind === "wake" && e.message.includes("→ planner"))
		.map((e: { message: string }) => e.message)
		.reverse();


// --- the pre-start check while a Target resumes, and while it is paused again -------------------------------

const httpServer = createServer(cfg, () => {});
await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
httpServer.unref();
httpBase = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;

// The real capability probe answers `preflight` (test-setup.ts switches probing off for the whole process).
_brokerCapabilitiesImpl.probe = () => Promise.resolve(["preflight"]);
clearBrokerCapabilitiesCache();
quotaOff();

/** Flushes the checks the broker holds (`late` mode), in the order their runs were sent. */
async function flushLateChecks(): Promise<void> {
	for (const pending of lateChecks.splice(0)) await pending.ask();
}

/** Where the broker's records stand now: the marks the helpers below count from. */
const marks = () => ({ dispatches: dispatches.length, answers: answers.length, starts: starts.length });
const dispatchedSince = (m: ReturnType<typeof marks>, jobId: string) => dispatches.slice(m.dispatches).filter((d) => d.jobId === jobId);
const answeredSince = (m: ReturnType<typeof marks>, jobId: string) => answers.slice(m.answers).filter((a) => a.jobId === jobId);
const startedSince = (m: ReturnType<typeof marks>, jobId: string) => starts.slice(m.starts).filter((j) => j === jobId).length;
const dispatchOrder = (m: ReturnType<typeof marks>, jobIds: string[]) => dispatches.slice(m.dispatches).map((d) => d.jobId).filter((j) => jobIds.includes(j));
const recoveryIdsOf = (workflowId: string): string[] => listRecoveries(workflowId).map((r) => r.id);

/** The kinds of the held operations of a Target, as the detail names them: a recovery is `queued` once its row names it. */
function heldKindsOf(targetId: string): string[] {
	return listHeldOperations(targetId).map((h) => {
		if (h.kind === "recovery") return (h.replay as { recoveryId?: string | null }).recoveryId ? "queued" : "newRec";
		if (h.kind === "exec") return "turn";
		return h.kind;
	});
}

type Kind = "judge" | "retry" | "branch" | "newRec" | "queued" | "turn";
interface Part {
	wf: string;
	step: string;
}
type Parts = Partial<Record<Kind, Part>>;

const JUDGED: Spec = { description: "write the file", options: { acceptanceCriteria: "the file exists", maxRetries: 1 } };
const RETRYABLE: Spec = { description: "write the file", options: { acceptanceCriteria: "exact", maxRetries: 1 } };
const RECOVERABLE_RUN: Spec = { description: "write the word hello", options: { acceptanceCriteria: "exactly goodbye", maxRetries: 0, recoverOnFailure: true, maxRecoveries: 1 } };
const CHECKED: Spec = { description: "run the checks", options: { kind: "command", pipelineId: passPipeline.id, pipelineInputs: {}, onSuccessTask: "summarize the run" } };

/**
 * A paused Target with held work of the kinds given, held in that order. Before the pause, the runs the broker
 * already has are asked and answered proceed; then each kind is held by its own event. A queued recovery is held
 * by its pre-start check (the broker's check of it is held until the pause). Returns the Target and the parts.
 */
async function pausedWith(name: string, kinds: Kind[]): Promise<{ target: { id: string }; parts: Parts }> {
	const { target, first } = targetFixture(name);
	const parts: Parts = {};
	for (const kind of kinds) {
		if (kind === "judge") {
			const wf = createdWorkflow(`${name} judged`, [JUDGED], first.id);
			const [step] = listSteps(wf);
			await startWorkflow(wf, cfg, silent, [step.id]);
			parts.judge = { wf, step: step.id };
		} else if (kind === "retry") {
			const wf = createdWorkflow(`${name} retried`, [RETRYABLE], first.id);
			const [step] = listSteps(wf);
			await startWorkflow(wf, cfg, silent, [step.id]);
			await onStepResult(step.id, { ok: true, result: "a file", sessionId: `s-${name}-retry` }, cfg, silent);
			parts.retry = { wf, step: step.id };
		} else if (kind === "newRec") {
			const wf = createdWorkflow(`${name} new recovery`, [RECOVERABLE_RUN], first.id);
			const [step] = listSteps(wf);
			await startWorkflow(wf, cfg, silent, [step.id]);
			await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: `s-${name}-rec` }, cfg, silent);
			parts.newRec = { wf, step: step.id };
		} else if (kind === "queued") {
			const wf = createdWorkflow(`${name} queued recovery`, [RECOVERABLE_RUN], first.id);
			const [step] = listSteps(wf);
			await startWorkflow(wf, cfg, silent, [step.id]);
			await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: `s-${name}-queued` }, cfg, silent);
			// The judge's rejection starts the recovery: its check is held by the broker until the pause.
			askMode.mode = "late";
			await onStepResult(step.id, { ok: true, result: REJECT("still hello"), sessionId: `s-${name}-queued` }, cfg, silent);
			await until(() => recoveryIdsOf(wf).length === 1 && dispatches.some((d) => d.jobId === recoveryIdsOf(wf)[0]));
			askMode.mode = "before";
			parts.queued = { wf, step: step.id };
		}
	}
	// The branch agent's pipeline is still running when the pause comes: its pass is held as the on-success agent.
	if (kinds.includes("branch")) {
		const wf = createdWorkflow(`${name} branch`, [CHECKED], first.id);
		const [step] = listSteps(wf);
		await startWorkflow(wf, cfg, silent, [step.id]);
		parts.branch = { wf, step: step.id };
	}
	pauseTarget(target.id);
	// Held in the order of `kinds`: a judge and a retry by their verdicts, a turn by its start.
	for (const kind of kinds) {
		if (kind === "judge") await onStepResult(parts.judge!.step, { ok: true, result: "file written", sessionId: `s-${name}-judge` }, cfg, silent);
		else if (kind === "retry") await onStepResult(parts.retry!.step, { ok: true, result: REJECT("the file is empty"), sessionId: `s-${name}-retry` }, cfg, silent);
		else if (kind === "newRec") await onStepResult(parts.newRec!.step, { ok: true, result: REJECT("it says hello"), sessionId: `s-${name}-rec` }, cfg, silent);
		else if (kind === "queued") await flushLateChecks();
		else if (kind === "branch") await until(() => heldOf(target.id, parts.branch!.wf).length === 1);
		else if (kind === "turn") {
			const wf = createdWorkflow(`${name} turn`, [{ description: "turn work" }], first.id);
			const [step] = listSteps(wf);
			await startWorkflow(wf, cfg, silent, [step.id]);
			parts.turn = { wf, step: step.id };
		}
	}
	return { target, parts };
}

/** The job each kind's launch carries: a step's id, or a recovery's id. */
function jobOf(parts: Parts, kind: Kind): string {
	if (kind === "turn") return parts.turn!.step;
	if (kind === "judge") return parts.judge!.step;
	if (kind === "retry") return parts.retry!.step;
	if (kind === "branch") return parts.branch!.step;
	return recoveryIdsOf(parts[kind]!.wf)[0];
}

// --- 1. no new pause: each held kind gets one request, proceed, one start, and nothing is left ---------------

for (const mode of ["before", "after"] as const) {
	test(`with the pre-start check asked ${mode} the broker's answer, held work of six kinds launches once each: one request, proceed, started once, counts once, pause null`, async () => {
		const kinds: Kind[] = ["judge", "retry", "branch", "newRec", "queued", "turn"];
		const { target, parts } = await pausedWith(`pf all ${mode}`, kinds);
		assert.deepEqual([...heldKindsOf(target.id)].sort(), [...kinds].sort(), "six kinds are held at the same time");
		askMode.mode = mode;
		const m = marks();
		assert.equal(resume(target.id), true);
		await releasedOf(target.id);
		await sleep(400);
		for (const kind of kinds) {
			const job = jobOf(parts, kind);
			assert.equal(dispatchedSince(m, job).length, 1, `${kind}: one request`);
			const answered = answeredSince(m, job);
			assert.equal(answered.length, 1, `${kind}: one check`);
			assert.equal(answered[0].json.proceed, true, `${kind}: answered proceed`);
			assert.equal(startedSince(m, job), 1, `${kind}: started once`);
		}
		assert.equal(getStep(parts.retry!.step)?.retryCount, 1, "the retry counted once");
		assert.equal(getStep(parts.newRec!.step)?.recoveryCount, 1, "the new recovery counted once");
		assert.equal(getStep(parts.queued!.step)?.recoveryCount, 1, "the queued recovery counted once");
		assert.equal(listRecoveries(parts.newRec!.wf).length, 1, "one recovery row for the new recovery");
		assert.equal(listRecoveries(parts.queued!.wf).length, 1, "one recovery row for the queued recovery");
		assert.equal(getTarget(target.id)?.pausedAt, null, "pause is null");
		assert.deepEqual(listHeldOperations(target.id), [], "nothing is left held");
	});
}

// --- 2. over the quota limit at its check while the Target resumes: the quota wait, as any run gets ---------

test("a run over the quota limit at its pre-start check, while the Target resumes, gets its quota wait as any run does", async () => {
	const { target, parts } = await pausedWith("pf quota", ["turn"]);
	quotaOn();
	let reads = 0;
	// The launch reads 10%; the pre-start check, read after it, reads 95%.
	_quotaLaunchImpl.read = async (runner) => {
		reads++;
		return quotaReading(runner as string, reads === 1 ? 10 : 95);
	};
	const m = marks();
	try {
		assert.equal(resume(target.id), true);
		await releasedOf(target.id);
		await sleep(200);
		assert.ok(reads >= 2, "the launch and its check both read the quota");
		const job = parts.turn!.step;
		const answered = answeredSince(m, job);
		assert.equal(answered.length, 1, "one check");
		assert.deepEqual(answered[0].json, { proceed: false, reason: "quota_wait" }, "answered quota_wait");
		assert.equal(startedSince(m, job), 0, "not started");
		assert.equal(getActiveQuotaWait(parts.turn!.wf)?.origin, "queued", "its quota wait is the queued run's");
		assert.deepEqual(listHeldOperations(target.id), [], "the operation is the quota wait's, not held");
		assert.equal(getTarget(target.id)?.pausedAt, null, "pause is null");
	} finally {
		holdQuotaReads(false);
		quotaOff();
	}
});

// --- 3. a pause during the request, the check asked before its answer: held once, in its place ---------------

for (const k of ["turn", "judge", "newRec", "queued"] as const) {
	const label = { turn: "engine's turn", judge: "judge", newRec: "new recovery", queued: "queued recovery" }[k];
	test(`a pause during the request of a held ${label}, its check asked before the answer: held once in its place, nothing running; the next resume launches it once, before the one behind it`, async () => {
		const behind: Kind = k === "turn" ? "judge" : "turn";
		const { target, parts } = await pausedWith(`pf in request ${k}`, [k, behind]);
		const before = listHeldOperations(target.id).map((h) => h.id);
		assert.equal(before.length, 2, "two operations are held");
		const jobK = (): string => (k === "turn" || k === "judge" ? jobOf(parts, k) : recoveryIdsOf(parts[k]!.wf)[0]);
		const jobBehind = jobOf(parts, behind);

		// The broker takes the request of the held operation: the Target is paused there, before the broker asks its check.
		const m = marks();
		let fired = false;
		brokerHooks.onDispatch = (jobId) => {
			const isK = k === "turn" ? jobId === parts.turn!.step : k === "judge" ? jobId === parts.judge!.step : recoveryIdsOf(parts[k]!.wf).includes(jobId);
			if (!fired && isK) {
				fired = true;
				pauseTarget(target.id);
			}
		};
		askMode.mode = "before";
		try {
			assert.equal(resume(target.id), true);
			await until(() => fired);
			await sleep(300);
		} finally {
			brokerHooks.onDispatch = null;
		}
		const job = jobK();
		const answered = answeredSince(m, job);
		assert.equal(answered.length, 1, "its check was asked once");
		assert.deepEqual(answered[0].json, { proceed: false, reason: "target_paused" }, "answered target_paused");
		assert.equal(startedSince(m, job), 0, "it was not started");
		assert.equal(dispatchedSince(m, jobBehind).length, 0, "the operation behind it was not launched");
		assert.deepEqual(listHeldOperations(target.id).map((h) => h.id), before, "held once, in its place in the list");
		assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "the Target is paused");
		assert.deepEqual(pauseOf(getTarget(target.id)!)?.running, [], "nothing is in running");

		if (k === "newRec" || k === "queued") {
			const rows = listRecoveries(parts[k]!.wf);
			assert.equal(rows.length, 1, "one recovery row in all");
			assert.equal(getStep(parts[k]!.step)?.recoveryCount, 0, "its count is given back while it is held");
			const replay = listHeldOperations(target.id).find((h) => h.workflowId === parts[k]!.wf)?.replay as { recoveryId: string; recoveryHeld: boolean; recoveryRelaunchSent: boolean };
			assert.equal(replay.recoveryId, rows[0].id, "the held row names the recovery");
			assert.equal(replay.recoveryHeld, true, "the held row says it is a held recovery");
			assert.equal(replay.recoveryRelaunchSent, false, "the row has no mark that its request was sent");
		}

		const m2 = marks();
		assert.equal(resume(target.id), true);
		await releasedOf(target.id);
		await until(() => dispatchedSince(m2, job).length === 1 && dispatchedSince(m2, jobBehind).length === 1);
		assert.deepEqual(dispatchOrder(m2, [job, jobBehind]), [job, jobBehind], "launched once, before the one behind it");
		assert.equal(dispatchedSince(m2, job).length, 1, "launched once by the next resume");
		assert.equal(startedSince(m2, job), 1, "started once");
		if (k === "newRec" || k === "queued") {
			assert.equal(listRecoveries(parts[k]!.wf).length, 1, "still one recovery row");
			assert.equal(getStep(parts[k]!.step)?.recoveryCount, 1, "counted once in all");
		}
		assert.deepEqual(listHeldOperations(target.id), [], "nothing is left held");
		assert.equal(getTarget(target.id)?.pausedAt, null, "pause is null");
	});
}

// --- 4. a pause after the turn left the list and before its check: held once, at the end of the list ---------

test("a pause that comes after the turn left the list and before its pre-start check holds it once; the next resume launches it once", async () => {
	const { target, parts } = await pausedWith("pf after launch", ["turn"]);
	askMode.mode = "late";
	const m = marks();
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	const job = parts.turn!.step;
	await until(() => dispatchedSince(m, job).length === 1);
	assert.deepEqual(listHeldOperations(target.id), [], "it left the list, its check is still with the broker");
	assert.equal(pauseTarget(target.id).paused, true, "the Target is paused again before the check");
	askMode.mode = "before";
	await flushLateChecks();
	const answered = answeredSince(m, job);
	assert.equal(answered.length, 1, "one check");
	assert.deepEqual(answered[0].json, { proceed: false, reason: "target_paused" }, "answered target_paused");
	assert.equal(startedSince(m, job), 0, "not started");
	assert.equal(listHeldOperations(target.id).length, 1, "held once");
	assert.equal(listHeldOperations(target.id)[0].stepId, job, "the turn's step is held");
	assert.equal(pauseOf(getTarget(target.id)!)?.state, "paused", "the Target is paused");
	assert.deepEqual(pauseOf(getTarget(target.id)!)?.running, [], "nothing is in running");

	const m2 = marks();
	assert.equal(resume(target.id), true);
	await releasedOf(target.id);
	await until(() => dispatchedSince(m2, job).length === 1);
	assert.equal(dispatchedSince(m2, job).length, 1, "launched once by the next resume");
	assert.equal(startedSince(m2, job), 1, "started once");
	assert.deepEqual(listHeldOperations(target.id), [], "nothing is left held");
});


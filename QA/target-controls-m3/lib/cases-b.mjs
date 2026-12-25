/**
 * The Target controls M3 QA, cases C3, C4, C5, C7, C8, C11, C12 and C15. Pairs: B (C3, with its own
 * timeout pair H), C (C4, C5), D (C7's gates and C8's queue), E (C7's quota gate), F (C11), K (C12),
 * N (C15). Each case makes its own real checks on the hub's answers, the fake CLI's records and the
 * pipelines' files. Plain Node, built-ins only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Pair, sleep } from "../../target-controls-m1/lib/stack.mjs";
import { trustedPipeline } from "../../target-controls-m2/lib/api.mjs";
import {
	addStep,
	allRunsOf,
	check,
	CaseFailure,
	detailOf,
	fakeFiles,
	linkWf,
	milestoneOf,
	recoveriesOf,
	release,
	runsOf,
	runsOfId,
	S,
	short,
	startWf,
	stateFile,
	statusOf,
	statusesOf,
	targetDetail,
	targetOf,
	until,
	waitDone,
	workflow,
	planner,
} from "../../target-controls-m2/lib/framework.mjs";
import {
	heldOf,
	logCount,
	logOldestFirst,
	pauseOk,
	pauseStateOf,
	pipelineRuns,
	RESUMED_MSG,
	resumeOk,
	resumeTarget,
	runRecords,
	same,
	stepOf,
	wait,
	waitHeld,
	waitPauseState,
} from "./common.mjs";

/** The replays of a step's held operations, read from the hub's database (the API does not show them). */
function heldReplayOf(pair, stepId) {
	const db = new DatabaseSync(path.join(pair.targetHome, "target.db"), { readOnly: true });
	try {
		return db
			.prepare("SELECT kind, replay FROM target_held WHERE step_id = ?")
			.all(stepId)
			.map((r) => ({ kind: r.kind, replay: JSON.parse(String(r.replay)) }));
	} finally {
		db.close();
	}
}

/** A pipeline that waits for its release file, then runs `after` (its exit decides the outcome). */
function holdingPipeline(name, releaseKey, after) {
	return `name: ${name}\nsteps:\n  - run: "while [ ! -f ${path.join(S.state, `release-${releaseKey}`)} ]; do sleep 0.2; done; echo ran >> runs.txt; ${after}"\n`;
}
const plainPipeline = (name) => `name: ${name}\nsteps:\n  - run: "echo ran >> runs.txt"\n`;
const commandOf = (pipelineId, extra = {}) => ({ kind: "command", pipelineId, pipelineInputs: {}, ...extra });

/** A Target with one milestone and one linked workflow. */
async function linkedWorkflow(c, pair, t, label) {
	const m = await milestoneOf(pair, t, `${label} milestone`);
	const w = await workflow(c, pair, label);
	await linkWf(pair, w.id, m);
	return w;
}

/** Runs of a workflow's judge (the judgements recorded for its folder), oldest first. */
function judgesOfWf(w) {
	return runRecords({ label: w.label, kind: "judge" });
}

// C3 -----------------------------------------------------------------------------------

export async function c3(c, pair) {
	const k = "c3";
	// (a) A held judge judges the saved result once after the resume; the step does not run again.
	{
		const t = await targetOf(c, pair, "C3a target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c3a judged");
		const s = await addStep(pair, w.id, `[[QA-FAKE id=${k}-a hold]] write it`, { acceptanceCriteria: "exact", maxRetries: 1 });
		check((await startWf(pair, w.id, [s])).status === 200, "start the judged step");
		await until("the exec run is in flight", () => runsOfId(`${k}-a`).length >= 1, 60_000);
		await pauseOk(pair, t, "pause while the exec runs");
		release(`${k}-a`);
		await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === w.id && h.stepId === s && h.kind === "judge"), "the judge is held");
		await wait(2000);
		same(judgesOfWf(w).length, 0, "the judge did not run during the pause");
		await resumeOk(pair, t, "resume");
		await waitDone(pair, w.id, [s], "the judged step");
		same(judgesOfWf(w).length, 1, "the judge judged once after the resume");
		same(runsOfId(`${k}-a`).length, 1, "the step did not run again");
		same((await stepOf(pair, w.id, s)).result, `QA-OK ${k}-a`, "the saved result is the one the judge judged");
	}
	// (b) A judge that rejects holds the retry with its reason; the resume launches the retry once, with the reason.
	{
		const t = await targetOf(c, pair, "C3b target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c3b rejected");
		const s = await addStep(pair, w.id, `[[QA-FAKE id=${k}-b]] write the file`, { acceptanceCriteria: "exact", maxRetries: 2 });
		stateFile(`judge-reject-${w.label}`, "1");
		stateFile(`judge-hold-${w.label}`);
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the judge is in flight", () => fakeFiles(`judge-held-${w.label}`).length >= 1, 90_000);
		await pauseOk(pair, t, "pause while the judge runs");
		stateFile(`release-judge-${w.label}`);
		await waitHeld(pair, t, (held) => held.some((h) => h.kind === "retry" && h.stepId === s), "the verdict holds the retry");
		await wait(2000);
		same(runsOfId(`${k}-b`).length, 1, "the retry was not launched during the pause");
		same((await stepOf(pair, w.id, s)).retryCount, 0, "the retry is counted once, and given back while held");
		check(heldReplayOf(pair, s).some((h) => h.kind === "retry" && JSON.stringify(h.replay).includes("QA fake judge rejects on purpose")), "the held retry carries the judge's reason");
		await resumeOk(pair, t, "resume");
		await waitDone(pair, w.id, [s], "the retried step");
		same(runsOfId(`${k}-b`).length, 2, "the retry ran once after the resume");
		same((await stepOf(pair, w.id, s)).retryCount, 1, "the retry is counted once in all");
		same(judgesOfWf(w).length, 2, "the judge ran twice: its rejection and the accepted retry");
	}
	// (c) A retry waiting its interval when the pause came: held at once; the resume launches it without the interval again.
	{
		const t = await targetOf(c, pair, "C3c target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c3c waiting");
		const s = await addStep(pair, w.id, `[[QA-FAKE id=${k}-c]] write the file`, { acceptanceCriteria: "exact", maxRetries: 2, retryIntervalSeconds: 8 });
		stateFile(`judge-reject-${w.label}`, "1");
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the retry is waiting its interval", async () => (await detailOf(pair, w.id)).steps.find((x) => x.id === s)?.retryAt, 60_000);
		await pauseOk(pair, t, "pause during the interval");
		await waitHeld(pair, t, (held) => held.some((h) => h.kind === "retry" && h.stepId === s), "the pause holds the waiting retry at once");
		await wait(9000);
		same(runsOfId(`${k}-c`).length, 1, "the interval's timer launched nothing");
		const before = Date.now();
		await resumeOk(pair, t, "resume");
		await until("the retry runs", () => runsOfId(`${k}-c`).length >= 2, 30_000);
		const retry = runsOfId(`${k}-c`)[1];
		check(Date.parse(retry.at) - before < 6000, `the retry ran without waiting its interval again: ${Date.parse(retry.at) - before} ms after the resume`);
		await waitDone(pair, w.id, [s], "the retried step");
		same(runsOfId(`${k}-c`).length, 2, "the retry ran once");
		same((await stepOf(pair, w.id, s)).retryCount, 1, "counted once");
	}
	// (d) A retry after a timeout: the run is in flight, the timeout's retry is held, and the resume launches it once.
	{
		const h = new Pair("H", S.ctx);
		try {
			await h.setUp();
			const cfgPath = path.join(h.targetHome, "config.json");
			const base = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
			fs.writeFileSync(cfgPath, JSON.stringify({ ...base, stepIdleTimeoutMs: 2000, stepHardTimeoutMs: 2000 }, null, 2));
			await h.up();
			const t = await targetOf(c, h, "C3d target", { status: "active" });
			const w = await linkedWorkflow(c, h, t, "c3d timeout");
			const s = await addStep(h, w.id, `[[QA-FAKE id=${k}-d hold]] runs until it times out`, { maxRetries: 1, retryIntervalSeconds: 0 });
			check((await startWf(h, w.id, [s])).status === 200, "start");
			await until("the run is in flight", () => runsOfId(`${k}-d`).length >= 1, 60_000);
			await pauseOk(h, t, "pause before the run times out");
			await waitHeld(h, t, (held) => held.some((x) => x.kind === "timeout_retry" && x.stepId === s), "the timed-out retry is held", 90_000);
			await wait(2000);
			same(runsOfId(`${k}-d`).length, 1, "no retry was launched during the pause");
			same((await stepOf(h, w.id, s)).retryCount, 0, "the timed-out retry is given back while held");
			await resumeOk(h, t, "resume");
			await until("the timed-out retry runs", () => runsOfId(`${k}-d`).length >= 2, 60_000);
			await wait(3000);
			same(runsOfId(`${k}-d`).length, 2, "the timed-out retry ran once after the resume");
			same((await stepOf(h, w.id, s)).retryCount, 1, "counted once in all");
		} finally {
			release(`${k}-d`);
			await h.stopAll();
		}
	}
}

// C4 -----------------------------------------------------------------------------------

export async function c4(c, pair) {
	if (!pair.cookie) throw new CaseFailure("the pipelines' account is not signed in");
	const okPipe = await trustedPipeline(pair, pair.cookie, plainPipeline("qa-c4-ok"));
	const holdOk = await trustedPipeline(pair, pair.cookie, holdingPipeline("qa-c4-hold-ok", "c4a", "true"));
	const holdRetry = await trustedPipeline(pair, pair.cookie, holdingPipeline("qa-c4-hold-retry", "c4b", "exit 1"));
	const holdFail = await trustedPipeline(pair, pair.cookie, holdingPipeline("qa-c4-hold-fail", "c4c", "exit 1"));

	// (a) A running pipeline finishes; its on-success agent and the next pipeline are held; both run once after the resume.
	{
		const t = await targetOf(c, pair, "C4a target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c4a success");
		const s1 = await addStep(pair, w.id, "run the held checks", commandOf(holdOk, { onSuccessTask: "summarize the run" }));
		const s2 = await addStep(pair, w.id, "run the next checks", commandOf(okPipe));
		check((await startWf(pair, w.id, [s1, s2])).status === 200, "start the pipelines");
		await until("the pipeline is running", async () => (await statusesOf(pair, w.id))[s1] === "running", 60_000);
		await pauseOk(pair, t, "pause while the pipeline runs");
		release("c4a");
		await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === w.id && x.kind === "branch"), "the on-success agent is held");
		const step1 = await stepOf(pair, w.id, s1);
		check(/^The hub ran the pipeline "qa-c4-hold-ok" before this step: success\./.test(step1.result ?? ""), `the pipeline's report opens the step: ${short(step1.result)}`);
		same(pipelineRuns(w), 1, "one pipeline run so far: the next pipeline is held");
		same(allRunsOf(w.label).length, 0, "no agent ran during the pause");
		await resumeOk(pair, t, "resume");
		await waitDone(pair, w.id, [s1, s2], "the pipelines and the on-success agent", 120_000);
		same(pipelineRuns(w), 2, "the held pipeline ran once after the resume");
		same(runsOf(w.label).length, 1, "the on-success agent ran once, with the pipeline's report");
	}
	// (b) A pipeline's retry runs that pipeline once more, and no more.
	{
		const t = await targetOf(c, pair, "C4b target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c4b retry");
		const s = await addStep(pair, w.id, "run the failing checks", commandOf(holdRetry, { maxRetries: 1, retryIntervalSeconds: 0 }));
		check((await startWf(pair, w.id, [s])).status === 200, "start the failing pipeline");
		await until("the pipeline is running", async () => (await statusesOf(pair, w.id))[s] === "running", 60_000);
		await pauseOk(pair, t, "pause while the pipeline runs");
		release("c4b");
		await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === w.id && x.stepId === s && x.kind === "pipeline"), "the pipeline's retry is held");
		await wait(2000);
		same(pipelineRuns(w), 1, "one pipeline run: the retry was not started during the pause");
		await resumeOk(pair, t, "resume");
		await until("the retry ran", () => pipelineRuns(w) >= 2, 90_000);
		await wait(4000);
		same(pipelineRuns(w), 2, "the pipeline ran once more, and no more");
		same((await stepOf(pair, w.id, s)).retryCount, 1, "the retry is counted once in all");
	}
	// (c) The on-failure agent of a final failure is held with the pipeline's report, and runs once after the resume.
	{
		const t = await targetOf(c, pair, "C4c target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c4c failure");
		const s = await addStep(pair, w.id, "run the failing checks", commandOf(holdFail, { onFailureTask: "look at the failure" }));
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the pipeline is running", async () => (await statusesOf(pair, w.id))[s] === "running", 60_000);
		await pauseOk(pair, t, "pause while the pipeline runs");
		release("c4c");
		await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === w.id && x.kind === "branch"), "the on-failure agent is held");
		const step = await stepOf(pair, w.id, s);
		check(/^The hub ran the pipeline "qa-c4-hold-fail" before this step: failure\./.test(step.result ?? ""), `the failure's report: ${short(step.result)}`);
		same(allRunsOf(w.label).length, 0, "no fix agent ran during the pause");
		same(await statusOf(pair, w.id), "running", "the run is not failed while its agent is held");
		await resumeOk(pair, t, "resume");
		await until("the on-failure agent ran", () => runsOf(w.label).length >= 1, 90_000);
		await wait(3000);
		same(runsOf(w.label).length, 1, "the on-failure agent ran once");
	}
}

// C5 -----------------------------------------------------------------------------------

export async function c5(c, pair) {
	// (a) A step that fails for good while paused: its recovery is held; the resume starts it once; the count goes up once.
	{
		const t = await targetOf(c, pair, "C5a target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c5a fails");
		const s = await addStep(pair, w.id, "[[QA-FAKE id=c5a-f]] breaks", { acceptanceCriteria: "exact", recoverOnFailure: true, maxRecoveries: 1, maxRetries: 0 });
		stateFile(`judge-reject-${w.label}`, "1");
		stateFile(`judge-hold-${w.label}`);
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the judge is in flight", () => fakeFiles(`judge-held-${w.label}`).length >= 1, 60_000);
		await pauseOk(pair, t, "pause while the judge is in flight");
		stateFile(`release-judge-${w.label}`);
		await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === w.id && x.kind === "recovery"), "the recovery is held");
		await wait(2000);
		same(recoveriesOf(w.label).length, 0, "no recovery ran during the pause");
		same((await stepOf(pair, w.id, s)).recoveryCount, 0, "no recovery was counted");
		same(await statusOf(pair, w.id), "recovering", "the held recovery keeps its badge");
		await resumeOk(pair, t, "resume");
		await until("the recovery ran", () => recoveriesOf(w.label).length >= 1, 90_000);
		await wait(3000);
		same(recoveriesOf(w.label).length, 1, "the recovery ran once");
		same((await stepOf(pair, w.id, s)).recoveryCount, 1, "its recovery is counted once in all");
	}
	// (b) A recovery in flight when the pause came finishes; its relaunch is held as the turn and runs once after the resume.
	{
		const t = await targetOf(c, pair, "C5b target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c5b recovery");
		const s = await addStep(pair, w.id, "[[QA-FAKE id=c5b-f]] breaks", { acceptanceCriteria: "exact", recoverOnFailure: true, maxRecoveries: 1, maxRetries: 0 });
		stateFile(`judge-reject-${w.label}`, "1");
		stateFile("hold-recovery-c5b-f");
		stateFile("relaunch-recovery-c5b-f");
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the recovery runs", () => recoveriesOf(w.label).length >= 1, 90_000);
		await pauseOk(pair, t, "pause while the recovery runs");
		const taskRuns = runsOf(w.label).length;
		release("recovery-c5b-f");
		await until("the recovery relaunched the workflow", () => fakeFiles("relaunched-recovery-c5b-f").length >= 1, 60_000);
		await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === w.id && x.stepId === null && x.kind === "exec"), "the relaunch is held as the turn");
		same(runsOf(w.label).length, taskRuns, "the relaunch did not run during the pause");
		await resumeOk(pair, t, "resume");
		await waitDone(pair, w.id, [s], "the reopened step", 90_000);
		same(runsOf(w.label).length, taskRuns + 1, "the reopened step ran once after the resume");
		same(recoveriesOf(w.label).length, 1, "the recovery ran once");
		same((await stepOf(pair, w.id, s)).recoveryCount, 1, "its recovery is counted once");
	}
}

// C7 -----------------------------------------------------------------------------------

/**
 * The gates of P5 with a planner-only pause on: a manual review, a workflow paused by the operator
 * before the pause, one paused during it, an unticked step, and the planner's wakes that wait.
 */
export async function c7Gates(c, pair) {
	const t = await targetOf(c, pair, "C7 gates target", { status: "active" });
	const planner = await workflow(c, pair, "c7 planner");
	check((await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: planner.id })).status === 200, "link the planner");
	const pl = await addStep(pair, planner.id, "[[QA-FAKE id=c7-pl]] planner step, not ticked", {});
	const review = await linkedWorkflow(c, pair, t, "c7 review");
	const r = await addStep(pair, review.id, "[[QA-FAKE id=c7-r]] waits for a human", { manualReview: true });
	const before = await linkedWorkflow(c, pair, t, "c7 operator before");
	const ob = await addStep(pair, before.id, "[[QA-FAKE id=c7-ob hold]] running when the operator pauses it");
	const obNext = await addStep(pair, before.id, "[[QA-FAKE id=c7-obn]] the next step of the paused workflow");
	const during = await linkedWorkflow(c, pair, t, "c7 operator during");
	const dg = await addStep(pair, during.id, "[[QA-FAKE id=c7-dg hold]] running when the operator pauses it during the pause");
	const dgNext = await addStep(pair, during.id, "[[QA-FAKE id=c7-dgn]] the next step of the second paused workflow");
	const unticked = await linkedWorkflow(c, pair, t, "c7 unticked");
	const u1 = await addStep(pair, unticked.id, "[[QA-FAKE id=c7-u1 hold]] first");
	const u2 = await addStep(pair, unticked.id, "[[QA-FAKE id=c7-u2]] unticked during the pause");

	check((await startWf(pair, review.id, [r])).status === 200, "start the reviewed step");
	await until("the review waits", async () => (await stepOf(pair, review.id, r)).status === "waiting", 60_000);
	check((await startWf(pair, before.id, [ob])).status === 200, "start the workflow the operator will pause");
	await until("the workflow to pause is running", () => runsOfId("c7-ob").length >= 1, 60_000);
	check((await pair.api("POST", `/api/workflows/${before.id}/pause`, {})).status === 200, "the operator pauses a workflow before the pause");
	check((await startWf(pair, during.id, [dg])).status === 200, "start the workflow the operator will pause during the pause");
	await until("the second workflow is running", () => runsOfId("c7-dg").length >= 1, 60_000);
	check((await startWf(pair, unticked.id, [u1, u2])).status === 200, "start the two steps");
	await until("the first step is in flight", () => runsOfId("c7-u1").length >= 1, 60_000);
	await pauseOk(pair, t, "pause the Target");
	check((await pair.api("POST", `/api/targets/${t}/planner/pause`, {})).status === 200, "the planner-only pause is on");
	check((await pair.api("POST", `/api/workflows/${during.id}/pause`, {})).status === 200, "the operator pauses a workflow during the pause");
	check((await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "C7 note while paused" })).status === 201, "write a note");
	release("c7-u1");
	await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === unticked.id && x.stepId === null), "the unticked workflow's turn is held");
	check((await pair.api("PUT", `/api/workflows/${unticked.id}/selection`, { stepIds: [u1] })).status === 200, "untick the second step");
	await resumeOk(pair, t, "resume with the planner-only pause on");
	release("c7-ob");
	release("c7-dg");
	await wait(6000);

	same((await stepOf(pair, review.id, r)).status, "waiting", "the manual review still waits");
	same(runsOfId("c7-r").length, 1, "the review ran once, before the pause, and still waits for its approval");
	same(await statusOf(pair, before.id), "paused", "the workflow paused before the pause stays paused");
	same(runsOfId("c7-obn").length, 0, "its next step did not run");
	same(await statusOf(pair, during.id), "paused", "the workflow paused during the pause stays paused");
	same(runsOfId("c7-dgn").length, 0, "its next step did not run");
	same(runsOfId("c7-u2").length, 0, "the unticked step did not run");
	same((await stepOf(pair, unticked.id, u2)).status, "pending", "the unticked step stays pending");
	const after = await targetDetail(pair, t);
	same(after.plannerPaused, true, "the planner-only pause stays on");
	same(after.pause, null, "the Target's pause is over");
	const queued = (after.queuedWakes ?? []).map((w) => w.reason);
	same(queued, ["operator_note"], "the note waits for the planner-only pause");
	same(runsOfId("c7-pl").length, 0, "the planner did not wake while its pause holds");
	check((await pair.api("POST", `/api/targets/${t}/planner/resume`, {})).status === 200, "lift the planner-only pause");
	await until("the note is delivered once the planner is resumed", async () => ((await targetDetail(pair, t)).queuedWakes ?? []).length === 0, 90_000);
	void pl;
}

/** The quota gate, on a pair that reads 95% usage: a wait from before stays; a launch over the limit at the resume becomes a wait. */
/**
 * Sets the simulated usage of a pair (docs/quota.md): the five-hour utilization, and, when given, the time the
 * window resets in `resetMs` from now (the hub rechecks a blocking wait a minute after its reset).
 */
function setUsage(pair, utilization, resetMs = null) {
	const file = path.join(pair.targetHome, "quota-simulation.json");
	const sim = JSON.parse(fs.readFileSync(file, "utf8"));
	const window = sim.claude.answer.five_hour;
	window.utilization = utilization;
	window.utilization_precise = utilization;
	if (resetMs !== null) window.resets_at = new Date(Date.now() + resetMs).toISOString().slice(0, 19) + "+00:00";
	fs.writeFileSync(file, JSON.stringify(sim, null, 2) + "\n", { mode: 0o600 });
}

export async function c7Quota(c, pair) {
	// The window resets in two minutes: the wait is rechecked a minute after that, so it resumes by itself when the usage has fallen.
	setUsage(pair, 95, 120_000);
	const before = await targetOf(c, pair, "C7 quota before target", { status: "active" });
	const wq = await linkedWorkflow(c, pair, before, "c7 quota before");
	const q = await addStep(pair, wq.id, "[[QA-FAKE id=c7-q]] waits for quota before the pause");
	check((await startWf(pair, wq.id, [q])).status === 200, "start the launch that waits for quota");
	await until("the launch waits for quota", async () => (await statusOf(pair, wq.id)) === "quota_wait", 90_000);
	await pauseOk(pair, before, "pause the Target with the quota wait");
	await resumeOk(pair, before, "resume the Target: the wait stays");
	same(await statusOf(pair, wq.id), "quota_wait", "the wait from before the pause stays");
	same(runsOfId("c7-q").length, 0, "nothing ran while the usage is over the limit");

	const over = await targetOf(c, pair, "C7 quota over target", { status: "active" });
	const wo = await linkedWorkflow(c, pair, over, "c7 quota over");
	const h = await addStep(pair, wo.id, "[[QA-FAKE id=c7-h]] launched over the limit at the resume");
	await pauseOk(pair, over, "pause before the launch");
	check((await startWf(pair, wo.id, [h])).status === 200, "start while paused: the launch is held");
	await waitHeld(pair, over, (held) => held.some((x) => x.workflowId === wo.id && (x.stepId === h || x.stepId === null)), "the launch is held");
	await resumeOk(pair, over, "resume while the usage is over the limit");
	await until("the released launch becomes a quota wait", async () => (await statusOf(pair, wo.id)) === "quota_wait", 60_000);
	same((await targetDetail(pair, over)).pause, null, "the launch counts as released");
	same(runsOfId("c7-h").length, 0, "it did not run over the limit");
	// The usage falls: both waits resume by themselves, each once.
	setUsage(pair, 10);
	await until("the wait from before resumes by itself", () => runsOfId("c7-q").length >= 1, 300_000);
	await until("the released launch resumes by itself", () => runsOfId("c7-h").length >= 1, 300_000);
	await wait(3000);
	same(runsOfId("c7-q").length, 1, "the wait from before ran once, when the usage fell");
	same(runsOfId("c7-h").length, 1, "the released launch ran once, when the usage fell");
}

export async function c7(c, pair, quotaPair) {
	await c7Gates(c, pair);
	await c7Quota(c, quotaPair);
}

// C8 -----------------------------------------------------------------------------------

export async function c8(c, pair) {
	const t = await targetOf(c, pair, "C8 target", { status: "active" });
	const shared = path.join(S.work, `c8-shared-${Date.now()}`);
	fs.mkdirSync(shared, { recursive: true });
	const a = await workflow(c, pair, "c8 first", { workdir: shared });
	const b = await workflow(c, pair, "c8 second", { workdir: shared });
	const cw = await linkedWorkflow(c, pair, t, "c8 turn");
	await linkWf(pair, a.id, await milestoneOf(pair, t, "C8 milestone a"));
	await linkWf(pair, b.id, await milestoneOf(pair, t, "C8 milestone b"));
	const sa = await addStep(pair, a.id, "[[QA-FAKE id=c8-a hold]] holds the folder");
	const sb = await addStep(pair, b.id, "[[QA-FAKE id=c8-b]] queued behind the first");
	const c1 = await addStep(pair, cw.id, "[[QA-FAKE id=c8-c1 hold]] finishes during the pause");
	const c2 = await addStep(pair, cw.id, "[[QA-FAKE id=c8-c2]] held as the turn");
	check((await startWf(pair, a.id, [sa])).status === 200, "start the first");
	await until("the first holds the folder", () => runsOfId("c8-a").length >= 1, 60_000);
	check((await startWf(pair, b.id, [sb])).status === 200, "start the second, queued behind the first");
	await until("the second is queued on the broker", async () => (await statusesOf(pair, b.id))[sb] === "queued", 60_000);
	check((await startWf(pair, cw.id, [c1, c2])).status === 200, "start the third");
	await until("the third's first step is in flight", () => runsOfId("c8-c1").length >= 1, 60_000);
	await pauseOk(pair, t, "pause with one run in flight, one queued and one in flight in a third workflow");
	release("c8-a");
	await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === b.id && x.stepId === sb), "the queued run is held: its pre-start check stopped it");
	release("c8-c1");
	await waitHeld(pair, t, (held) => held.some((x) => x.workflowId === cw.id && x.stepId === null), "the third workflow's turn is held");
	await wait(2000);
	same(runsOfId("c8-b").length, 0, "the queued run did not start during the pause");
	const staleToken = stepTokenOf(pair, sb);
	const heldBeforeC8 = (await heldOf(pair, t)).map((h) => `${h.workflowId}|${h.stepId ?? "turn"}|${h.kind}`);
	await resumeOk(pair, t, "resume");
	await waitDone(pair, b.id, [sb], "the queued run", 90_000);
	await waitDone(pair, cw.id, [c2], "the held turn", 90_000);
	await wait(3000);
	same(runsOfId("c8-b").length, 1, "the queued run ran once");
	same(runsOfId("c8-c2").length, 1, "the held turn ran once");
	same(heldBeforeC8, [`${b.id}|${sb}|exec`, `${cw.id}|turn|exec`], "the held order: the queued run first, then the third workflow's turn");
	same(runsOfId("c8-a").length, 1, "the first run ran once");
	// The old run's callbacks change nothing: its token, replayed after the new launch, is refused; the step keeps its result.
	const before = await stepOf(pair, b.id, sb);
	for (const route of ["started", "result"]) {
		const res = await pair.api("POST", `/api/steps/${sb}/${route}?token=${staleToken}`, { ok: false, error: "stale callback", result: "STALE", session_id: "stale-session" });
		check(res.status !== 200, `the old run's ${route} callback is refused: ${res.status} ${short(res.json)}`);
	}
	const after = await stepOf(pair, b.id, sb);
	same([after.status, after.result], [before.status, before.result], "the old run's callbacks change nothing");
	same(after.result, "QA-OK c8-b", "the step keeps the new run's result");
}

// C11 ----------------------------------------------------------------------------------

/** A turn and a judge held by a pause on this pair: returns the two workflows and their steps. */
async function heldTurnAndJudge(c, pair, t, tag) {
	const wt = await linkedWorkflow(c, pair, t, `${tag} turn`);
	const ta = await addStep(pair, wt.id, `[[QA-FAKE id=${tag}-a hold]] first`);
	const tb = await addStep(pair, wt.id, `[[QA-FAKE id=${tag}-b]] second, held as the turn`);
	const wj = await linkedWorkflow(c, pair, t, `${tag} judge`);
	const ja = await addStep(pair, wj.id, `[[QA-FAKE id=${tag}-j hold]] judged`, { acceptanceCriteria: "exact" });
	check((await startWf(pair, wt.id, [ta, tb])).status === 200, "start the turn");
	check((await startWf(pair, wj.id, [ja])).status === 200, "start the judged step");
	await until("both runs are in flight", () => runsOfId(`${tag}-a`).length >= 1 && runsOfId(`${tag}-j`).length >= 1, 60_000);
	return { wt, ta, tb, wj, ja };
}

export async function c11(c, pair) {
	// (a) The hub is killed while paused; after the boot the held list is the same, nothing runs, and the resume launches each once.
	{
		const t = await targetOf(c, pair, "C11a target", { status: "active" });
		const planner11 = await planner(c, pair, "c11a planner", []);
		check((await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: planner11.id })).status === 200, "link the planner of the Target");
		const { wt, ta, tb, wj, ja } = await heldTurnAndJudge(c, pair, t, "c11a");
		await pauseOk(pair, t, "pause");
		check((await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "C11 note queued while paused" })).status === 201, "queue an operator note while paused");
		release("c11a-a");
		release("c11a-j");
		const held = await waitHeld(pair, t, (h) => h.some((x) => x.workflowId === wt.id && x.kind === "exec") && h.some((x) => x.workflowId === wj.id && x.kind === "judge"), "the turn and the judge are held");
		const keysBefore = held.map((x) => `${x.workflowId}|${x.stepId ?? "turn"}|${x.kind}`);
		await pair.killHub();
		await pair.startHub();
		await pair.waitHub();
		await wait(3000);
		const after = (await heldOf(pair, t)).map((x) => `${x.workflowId}|${x.stepId ?? "turn"}|${x.kind}`);
		same(after, keysBefore, "after the boot the held list is the same, in the same order");
		same(runsOfId("c11a-b").length, 0, "nothing ran after the boot");
		same((await targetDetail(pair, t)).pause?.state, "paused", "the Target is still paused after the boot");
		same((await targetDetail(pair, t)).queuedWakes.map((w) => w.reason), ["operator_note"], "the note stays queued through the boot, while paused");
		await resumeOk(pair, t, "resume after the boot");
		await waitDone(pair, wt.id, [tb], "the held turn", 90_000);
		await until("the held judge is accepted", async () => (await statusesOf(pair, wj.id))[ja] === "done", 90_000);
		await wait(2000);
		same(runsOfId("c11a-b").length, 1, "the held turn ran once");
		same(judgesOfWf(wj).length, 1, "the judge ran once");
		same(runsOfId("c11a-a").length, 1, "the first step ran once");
		// The wake goes out once, after the held work and the resume; a second boot adds none.
		const deliveries = async () => logOldestFirst(pair, t, (m) => / → planner \(step /.test(m));
		const before = await deliveries();
		same(before.filter((e) => /operator note/.test(e.message)).length, 1, "the operator note went out once, after the resume");
		same((await targetDetail(pair, t)).queuedWakes.length, 0, "no wake is left queued");
		await pair.restartHub();
		await wait(3000);
		same((await deliveries()).length, before.length, "a second boot adds no wake: the same deliveries as before it");
	}
	// (b) The hub is killed right after the resume answered, with operations left; after the boot each runs once.
	{
		const t = await targetOf(c, pair, "C11b target", { status: "active" });
		const { wt, tb, wj, ja } = await heldTurnAndJudge(c, pair, t, "c11b");
		await pauseOk(pair, t, "pause");
		release("c11b-a");
		release("c11b-j");
		await waitHeld(pair, t, (h) => h.length >= 2, "two operations are held");
		await resumeOk(pair, t, "resume");
		await pair.killHub();
		await pair.startHub();
		await pair.waitHub();
		await waitDone(pair, wt.id, [tb], "the turn after the boot", 90_000);
		await until("the judge is accepted after the boot", async () => (await statusesOf(pair, wj.id))[ja] === "done", 90_000);
		await wait(2000);
		same(runsOfId("c11b-b").length, 1, "the turn ran once after the boot");
		same(judgesOfWf(wj).length, 1, "the judge ran once after the boot");
		same((await targetDetail(pair, t)).pause, null, "nothing is left");
	}
	// (c) The hub is killed while a request to the broker is under way: the run is followed after the boot, never sent twice.
	{
		const t = await targetOf(c, pair, "C11c target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c11c in flight");
		const s1 = await addStep(pair, w.id, "[[QA-FAKE id=c11c-a hold]] first");
		const s2 = await addStep(pair, w.id, "[[QA-FAKE id=c11c-c]] second, its request is under way at the kill");
		check((await startWf(pair, w.id, [s1, s2])).status === 200, "start");
		await until("the first step is in flight", () => runsOfId("c11c-a").length >= 1, 60_000);
		await pauseOk(pair, t, "pause");
		release("c11c-a");
		await waitHeld(pair, t, (h) => h.some((x) => x.workflowId === w.id && x.stepId === null), "the turn is held");
		pair.setMode("delay");
		await resumeOk(pair, t, "resume: the broker answers late");
		await until("the broker took the request", async () => pair.marks("delayed") >= 1 && runsOfId("c11c-c").length >= 1, 60_000);
		await pair.killHub();
		pair.setMode("normal");
		await pair.startHub();
		await pair.waitHub();
		await waitDone(pair, w.id, [s2], "the followed run", 120_000);
		await wait(3000);
		same(runsOfId("c11c-c").length, 1, "the run that the broker had is followed, never sent twice");
		same((await stepOf(pair, w.id, s2)).result, "QA-OK c11c-c", "its result is kept");
	}
}

// C12 ----------------------------------------------------------------------------------

export async function c12(c, pair) {
	const t = await targetOf(c, pair, "C12 target", { status: "active" });
	// A planner, so that clearing or replacing it is a change (naming the planner a Target has is not one).
	const planner12 = await workflow(c, pair, "c12 planner");
	const other12 = await workflow(c, pair, "c12 other planner");
	check((await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: planner12.id })).status === 200, "link the planner");
	const w = await linkedWorkflow(c, pair, t, "c12 broker");
	const s1 = await addStep(pair, w.id, "[[QA-FAKE id=c12-a hold]] first");
	const s2 = await addStep(pair, w.id, "[[QA-FAKE id=c12-b]] second, held while the broker does not answer");
	check((await startWf(pair, w.id, [s1, s2])).status === 200, "start");
	await until("the first step is in flight", () => runsOfId("c12-a").length >= 1, 60_000);
	await pauseOk(pair, t, "pause");
	release("c12-a");
	await waitHeld(pair, t, (h) => h.some((x) => x.workflowId === w.id && x.stepId === null), "the turn is held");
	await pair.stopBroker();

	const res = await resumeTarget(pair, t);
	check(res.status === 200 && res.json?.resumed === true, `the resume answers 200 resumed:true with the broker down: ${res.status} ${short(res.json)}`);
	const waiting = await until("the Target waits for the broker", async () => {
		const p = (await targetDetail(pair, t)).pause;
		return p?.state === "resuming" && typeof p.message === "string" && p.message.length > 0 ? p : null;
	}, 60_000);
	check(/broker/i.test(waiting.message), `the message says why it waits: ${short(waiting.message)}`);
	// P2: a resuming Target still offers Pause Target (pauseAction pause), and it is not shown as paused.
	same((await targetDetail(pair, t)).pauseAction, "pause", "a resuming Target offers Pause Target");
	await wait(5000);
	same(runsOfId("c12-b").length, 0, "nothing was launched while the broker does not answer");
	same((await stepOf(pair, w.id, s2)).status, "pending", "the step is not failed: it waits");
	same(await statusOf(pair, w.id), "running", "the workflow is not failed");
	same((await stepOf(pair, w.id, s2)).retryCount, 0, "no retry was counted");

	// P8: while resuming, the archive, the planner and the workflow links are refused with target_resuming, and the status
	// can change: the change is stored, and the resume still stands until the held work is released.
	const archived = await pair.api("PATCH", `/api/targets/${t}`, { archived: true });
	check(archived.status === 409 && archived.json?.error === "target_resuming", `archiving is refused while resuming: ${archived.status} ${short(archived.json)}`);
	check(typeof archived.json?.message === "string" && archived.json.message.length > 0, "the refusal has a message");
	const unplanned = await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: null });
	check(unplanned.status === 409 && unplanned.json?.error === "target_resuming", `clearing the planner is refused while resuming: ${unplanned.status} ${short(unplanned.json)}`);
	const replanned = await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: other12.id });
	check(replanned.status === 409 && replanned.json?.error === "target_resuming", `replacing the planner is refused while resuming: ${replanned.status} ${short(replanned.json)}`);
	same((await targetDetail(pair, t)).status, "active", "the refused changes left the status as it was");
	const changed = await pair.api("PATCH", `/api/targets/${t}`, { status: "abandoned" });
	check(changed.status === 200 && changed.json?.target?.status === "abandoned", `a status change is accepted while resuming: ${changed.status} ${short(changed.json)}`);
	same((await targetDetail(pair, t)).pause?.state, "resuming", "the status change did not end the resume");
	same((await targetDetail(pair, t)).status, "abandoned", "the status changed");
	const back = await pair.api("PATCH", `/api/targets/${t}`, { status: "active" });
	check(back.status === 200 && back.json?.target?.status === "active", `the status changes back: ${back.status}`);
	same((await targetDetail(pair, t)).status, "active", "the Target is active again");

	// A pause works while the broker is down; the next resume waits again.
	const again = await pauseOk(pair, t, "pause while the broker is down");
	same(again.target.pause.state, "paused", "the pause works meanwhile");
	same(again.target.pause.message, null, "a paused Target has no message");
	same(again.target.pauseAction, "resume", "a paused Target offers Resume Target");
	await resumeOk(pair, t, "resume again while the broker is down");
	await until("it waits again", async () => (await targetDetail(pair, t)).pause?.state === "resuming", 60_000);

	await pair.restartBroker();
	await waitDone(pair, w.id, [s2], "the held step, once the broker answers", 120_000);
	await wait(3000);
	same(runsOfId("c12-b").length, 1, "the work went on by itself, once");
	same((await targetDetail(pair, t)).pause, null, "nothing is left");
	same((await targetDetail(pair, t)).status, "active", "the Target is active");
}

// C15 ----------------------------------------------------------------------------------

/**
 * The whole life of one plan: a planner (judged, plus a second step), two milestones (a judged agent, a
 * pipeline, a reviewed step, and a step that fails once and is retried). `mode` is `plain` (no pause) or
 * `paused` (a Start, a pause with work in flight, a hub restart, a resume, a second pause and resume).
 * Returns the counts, results, statuses and wakes, which the case compares between the two modes.
 */
async function wholeLife(c, pair, tag, mode) {
	const t = await targetOf(c, pair, `C15 ${tag} target`, { status: "active" });
	const planner = await workflow(c, pair, `c15 ${tag} planner`);
	check((await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: planner.id })).status === 200, "link the planner");
	const p1 = await addStep(pair, planner.id, `[[QA-FAKE id=${tag}-p1]] planner one`, { acceptanceCriteria: "exact" });
	const p2 = await addStep(pair, planner.id, `[[QA-FAKE id=${tag}-p2]] planner two`);
	const m1 = await milestoneOf(pair, t, `C15 ${tag} first milestone`);
	const w1 = await workflow(c, pair, `c15 ${tag} first`);
	await linkWf(pair, w1.id, m1);
	const pipe = await trustedPipeline(pair, pair.cookie, plainPipeline(`qa-c15-${tag}`));
	const a = await addStep(pair, w1.id, `[[QA-FAKE id=${tag}-a hold]] judged`, { acceptanceCriteria: "exact" });
	const b = await addStep(pair, w1.id, "run the checks", commandOf(pipe));
	const r = await addStep(pair, w1.id, `[[QA-FAKE id=${tag}-r]] reviewed by hand`, { manualReview: true });
	const m2 = await milestoneOf(pair, t, `C15 ${tag} second milestone`);
	const w2 = await workflow(c, pair, `c15 ${tag} second`);
	await linkWf(pair, w2.id, m2);
	stateFile(`judge-reject-${w2.label}`, "1");
	const x = await addStep(pair, w2.id, `[[QA-FAKE id=${tag}-x]] judged, rejected once, then accepted`, { acceptanceCriteria: "exact", maxRetries: 1, retryIntervalSeconds: 0 });

	const start = await pair.api("POST", `/api/targets/${t}/start`, {});
	check(start.status === 200 && start.json?.started === true, `Start Target: ${start.status} ${short(start.json)}`);
	check((await startWf(pair, w1.id, [a, b, r])).status === 200, "start the first milestone");
	check((await startWf(pair, w2.id, [x])).status === 200, "start the second milestone");

	if (mode === "paused") {
		await until("the judged step of the first milestone is in flight", () => runsOfId(`${tag}-a`).length >= 1, 180_000);
		await pauseOk(pair, t, "pause with work in flight");
		release(`${tag}-a`);
		// The work in flight reports first: a hub restart while a broker callback is still pending loses that callback (a
		// pre-existing gap, reported in the QA notes), so the restart comes once the in-flight run has reported.
		await waitPauseState(pair, t, "paused", "the work in flight has reported", 240_000);
		await waitHeld(pair, t, (h) => h.length >= 1, "held work before the restart", 120_000);
		await pair.restartHub();
		await waitHeld(pair, t, (h) => h.length >= 1, "the held work survives the restart", 120_000);
		await resumeOk(pair, t, "resume");
		await pauseOk(pair, t, "a second pause");
		await wait(3000);
		await resumeOk(pair, t, "a second resume");
	} else {
		await until("the judged step of the first milestone is in flight", () => runsOfId(`${tag}-a`).length >= 1, 180_000);
		release(`${tag}-a`);
	}
	// The operator approves the review when it waits; the Target is marked achieved when its milestones are done.
	await until("the review waits", async () => (await stepOf(pair, w1.id, r)).status === "waiting", 240_000);
	const approve = await pair.api("POST", `/api/workflows/${w1.id}/steps/${r}/continue`, {});
	check(approve.status === 200, `the review is approved: ${approve.status}`);
	await waitDone(pair, w1.id, [a, b, r], "the first milestone", 240_000);
	await waitDone(pair, w2.id, [x], "the second milestone", 240_000);
	await until("the planner's steps are done", async () => {
		const statuses = await statusesOf(pair, planner.id);
		return statuses[p1] === "done" && statuses[p2] === "done" ? true : null;
	}, 240_000);
	await until("the wakes are delivered", async () => ((await targetDetail(pair, t)).queuedWakes ?? []).length === 0, 120_000);
	await wait(3000);
	const achieved = await pair.api("PATCH", `/api/targets/${t}`, { status: "achieved" });
	check(achieved.status === 200, `mark the Target achieved: ${achieved.status}`);

	// The sessions, numbered in the order the steps first used them (the ids differ between runs), and every step's status.
	const sessionOrder = new Map();
	const sessions = [];
	const stepStatuses = [];
	for (const [wfId, stepId] of [[planner.id, p1], [planner.id, p2], [w1.id, a], [w1.id, b], [w1.id, r], [w2.id, x]]) {
		const st = await stepOf(pair, wfId, stepId);
		stepStatuses.push(st.status);
		if (!st.sessionId) sessions.push("none");
		else {
			if (!sessionOrder.has(st.sessionId)) sessionOrder.set(st.sessionId, sessionOrder.size);
			sessions.push(`session ${sessionOrder.get(st.sessionId)}`);
		}
	}
	const target = await targetDetail(pair, t);
	const wakes = (target.log ?? []).filter((e) => / → planner \(step /.test(String(e.message))).map((e) => String(e.message).replace(/ \(step \d+\)$/, ""));
	return {
		tag,
		runs: {
			p1: runsOfId(`${tag}-p1`).length,
			p2: runsOfId(`${tag}-p2`).length,
			a: runsOfId(`${tag}-a`).length,
			r: runsOfId(`${tag}-r`).length,
			x: runsOfId(`${tag}-x`).length,
			judges: runRecords({ label: planner.label, kind: "judge" }).length + judgesOfWf(w1).length,
			pipeline: pipelineRuns(w1),
		},
		results: {
			p1: (await stepOf(pair, planner.id, p1)).result,
			a: (await stepOf(pair, w1.id, a)).result,
			r: (await stepOf(pair, w1.id, r)).result,
			x: (await stepOf(pair, w2.id, x)).result,
		},
		statuses: {
			a: (await stepOf(pair, w1.id, a)).status,
			b: (await stepOf(pair, w1.id, b)).status,
			r: (await stepOf(pair, w1.id, r)).status,
			x: (await stepOf(pair, w2.id, x)).status,
			w1: await statusOf(pair, w1.id),
			w2: await statusOf(pair, w2.id),
			target: target.status,
		},
		counts: { retry: (await stepOf(pair, w2.id, x)).retryCount },
		sessions,
		stepStatuses,
		wakes,
		pauseLeft: target.pause ?? null,
	};
}

export async function c15(c, pair) {
	const plain = await wholeLife(c, pair, "plain", "plain");
	const paused = await wholeLife(c, pair, "paused", "paused");
	same(paused.runs, plain.runs, "the number of runs of each step is the same");
	const shape = (run) => Object.fromEntries(Object.entries(run.results).map(([k, v]) => [k, String(v).replace(run.tag, "TAG")]));
	same(shape(paused), shape(plain), "the results are the same, by step");
	same(paused.statuses.target, "achieved", "the Target is achieved");
	same(plain.statuses.target, "achieved", "the plain Target is achieved");
	same(paused.statuses.w1, plain.statuses.w1, "the first milestone's status is the same");
	same(paused.statuses.w2, plain.statuses.w2, "the second milestone's status is the same");
	same(paused.counts, plain.counts, "the retry count is the same");
	same(paused.sessions, plain.sessions, "the sessions are the same: each step's session, numbered by first use");
	same(paused.stepStatuses, plain.stepStatuses, "every step's status is the same");
	same(paused.wakes.length, plain.wakes.length, "the wakes are the same in number");
	same(paused.wakes, plain.wakes, "the wakes are the same, in order");
	same(paused.pauseLeft, null, "nothing is left held");
	c.details.plain = plain.runs;
	c.details.paused = paused.runs;
	c.details.sessions = { plain: plain.sessions, paused: paused.sessions, stepStatuses: paused.stepStatuses };
}


/** The per-step callback token the hub stores for a step (the broker presents it; it rotates at each launch). */
function stepTokenOf(pair, stepId) {
	const db = new DatabaseSync(path.join(pair.targetHome, "target.db"), { readOnly: true });
	try {
		return db.prepare("SELECT callback_token FROM steps WHERE id = ?").get(stepId)?.callback_token ?? null;
	} finally {
		db.close();
	}
}

// C5, the queued recovery -----------------------------------------------------------------

/**
 * A recovery the broker queued (its folder busy) when the pause came: the pre-start check stops it, so it is held with
 * its row and gives its count back; the resume goes on as the same recovery, once. The queue sets the order: holder 1
 * runs; the judged step (its run) queues behind it; holder 2 queues behind the judged step; holder 1's release lets
 * the judged step run, and its judge queues behind holder 2; holder 3 queues behind the judge; holder 2's release
 * lets the judge reject, and the recovery queues behind holder 3. The pause comes then; holder 3's release stops the
 * recovery at its pre-start check.
 */
export async function c5Queued(c, pair) {
	const t = await targetOf(c, pair, "C5c target", { status: "active" });
	const shared = path.join(S.work, `c5c-shared-${Date.now()}`);
	fs.mkdirSync(shared, { recursive: true });
	const w2 = await workflow(c, pair, "c5c recovering", { workdir: shared });
	await linkWf(pair, w2.id, await milestoneOf(pair, t, "C5c milestone"));
	const holder = async (label, key) => {
		const w = await workflow(c, pair, label, { workdir: shared });
		const id = await addStep(pair, w.id, `[[QA-FAKE id=${key} hold]] holds the folder`);
		return { w, id };
	};
	const h1 = await holder("c5c first holder", "c5c-h1");
	const h2 = await holder("c5c second holder", "c5c-h3");
	const h3 = await holder("c5c third holder", "c5c-h4");
	stateFile(`judge-reject-${w2.label}`, "1");
	const s = await addStep(pair, w2.id, "[[QA-FAKE id=c5c-s]] the step the judge rejects", { acceptanceCriteria: "exact", recoverOnFailure: true, maxRecoveries: 1, maxRetries: 0 });
	check((await startWf(pair, h1.w.id, [h1.id])).status === 200, "start the first holder");
	await until("the first holder runs", () => runsOfId("c5c-h1").length >= 1, 60_000);
	check((await startWf(pair, w2.id, [s])).status === 200, "start the judged step: queued behind the holder");
	await until("the judged step is queued", async () => (await statusesOf(pair, w2.id))[s] === "queued", 60_000);
	check((await startWf(pair, h2.w.id, [h2.id])).status === 200, "start the second holder: queued behind the judged step");
	release("c5c-h1");
	await until("the judged step runs, and its judge waits behind the second holder", () => runsOfId("c5c-h3").length >= 1, 120_000);
	check((await startWf(pair, h3.w.id, [h3.id])).status === 200, "start the third holder: queued behind the judge");
	release("c5c-h3");
	await until("the judge rejects, so the recovery starts", async () => (await statusOf(pair, w2.id)) === "recovering", 120_000);
	const rowsBefore = await recoveryRows(pair, w2.id);
	same(rowsBefore.length, 1, "one recovery row exists before the pause");
	await until("the third holder runs, and the recovery waits behind it", () => runsOfId("c5c-h4").length >= 1, 120_000);
	const paused = await pauseOk(pair, t, "pause while the recovery is queued on the broker");
	check(paused.target.pause.running.some((r) => r.workflowId === w2.id && r.kind === "recovery"), `the queued recovery is in flight for the pause: ${short(paused.target.pause.running)}`);
	release("c5c-h4");
	await waitHeld(pair, t, (h) => h.some((x) => x.workflowId === w2.id && x.kind === "recovery"), "the queued recovery is held by its pre-start check", 120_000);
	same(recoveriesOf(w2.label).length, 0, "no recovery run started under the pause");
	same((await stepOf(pair, w2.id, s)).recoveryCount, 0, "the held recovery gave its count back");
	await resumeOk(pair, t, "resume");
	await until("the same recovery runs", () => recoveriesOf(w2.label).length >= 1, 120_000);
	await wait(3000);
	same(recoveriesOf(w2.label).length, 1, "the same recovery ran once");
	same((await stepOf(pair, w2.id, s)).recoveryCount, 1, "its count is taken once in all");
	same(await recoveryIds(pair, w2.id), rowsBefore.map((r) => r.id), "the released recovery is the same row as the one held, not a new one");
	same((await targetDetail(pair, t)).pause, null, "nothing is left held");
}

/** The recovery rows of a workflow now (admin API: GET /api/workflows/:id/recoveries). */
async function recoveryRows(pair, wfId) {
	const r = await pair.api("GET", `/api/workflows/${wfId}/recoveries`);
	check(r.status === 200, `the recovery history of ${wfId} answers 200 (got ${r.status})`);
	return r.json?.recoveries ?? [];
}

async function recoveryIds(pair, wfId) {
	return (await recoveryRows(pair, wfId)).map((r) => r.id);
}

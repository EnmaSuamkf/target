/**
 * The Target controls M3 QA, cases C1, C2, C6, C9, C10 and C13 (pair A: one hub and one broker).
 * Each case makes its own real checks: the hub's answers, the fake CLI's records (runs, the session
 * each run resumed), the pipelines' files, the Target's log and the report's events. Plain Node.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { waitFor } from "../../target-controls-m1/lib/stack.mjs";
import { ALL_PERMISSIONS } from "./owner-server.mjs";
import { trustedPipeline } from "../../target-controls-m2/lib/api.mjs";
import {
	addStep,
	check,
	CaseFailure,
	detailOf,
	linkWf,
	milestoneOf,
	release,
	runsOfId,
	S,
	short,
	startWf,
	statusOf,
	statusesOf,
	targetDetail,
	targetOf,
	until,
	waitDone,
	workflow,
} from "../../target-controls-m2/lib/framework.mjs";
import {
	heldKeys,
	heldOf,
	logCount,
	logOldestFirst,
	pauseActionOf,
	pauseOk,
	pauseStateOf,
	pauseTarget,
	pipelineRuns,
	RESUMED_MSG,
	resumeOk,
	resumeTarget,
	runRecords,
	same,
	stepOf,
	targetFacts,
	wait,
	waitHeld,
	writeRelinkRequired,
} from "./common.mjs";

const FORBIDDEN_TARGET = "00000000-0000-4000-8000-000000000000";
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The planner or linked workflow of a Target for a case: one step that holds, then the others. */
async function linkedWorkflow(c, pair, t, label) {
	const m = await milestoneOf(pair, t, `${label} milestone`);
	const w = await workflow(c, pair, label);
	await linkWf(pair, w.id, m);
	return w;
}

// C1 -----------------------------------------------------------------------------------

export async function c1(c, pair) {
	const t = await targetOf(c, pair, "C1 target", { status: "active" });
	const w = await linkedWorkflow(c, pair, t, "c1 running");
	const s = await addStep(pair, w.id, "[[QA-FAKE id=c1-a hold]] runs until released");
	same(await pauseActionOf(pair, t), "pause", "an active Target offers Pause Target");
	check((await startWf(pair, w.id, [s])).status === 200, "start the run");
	await until("the run is in flight", () => runsOfId("c1-a").length >= 1, 60_000);

	// Pausing: the state and the offer are right; a resume while pausing ends the pause, and the run goes on.
	const paused = await pauseOk(pair, t, "pause with a run in flight");
	same(paused.target.pause.state, "pausing", "the state is pausing");
	same(paused.target.pauseAction, "resume", "a pausing Target offers Resume Target");
	const first = await resumeOk(pair, t, "resume while pausing");
	same(first.resumed, true, "a resume while pausing ends the pause");
	same((await targetDetail(pair, t)).pause, null, "nothing was held, so no pause is left");
	same(await logCount(pair, t, RESUMED_MSG), 1, "one log entry of kind wake for the resume");
	release("c1-a");
	await waitDone(pair, w.id, [s], "the run that was in flight");
	same(runRecords({ id: "c1-a" }).length, 1, "the run ran once, and went on as an ordinary run");

	// Ten resumes at the same time, after a pause: one ends it; one later changes nothing.
	await pauseOk(pair, t, "pause again");
	const before = await logCount(pair, t, RESUMED_MSG);
	const answers = await Promise.all(Array.from({ length: 10 }, () => resumeTarget(pair, t)));
	check(answers.every((a) => a.status === 200), `ten concurrent resumes all answer 200: ${short(answers.map((a) => a.status))}`);
	same(answers.filter((a) => a.json?.resumed === true).length, 1, "exactly one of the ten ends the pause");
	same(await logCount(pair, t, RESUMED_MSG), before + 1, "one resume log entry for the ten");
	same((await resumeTarget(pair, t)).json.resumed, false, "a later resume changes nothing");
	same(await logCount(pair, t, RESUMED_MSG), before + 1, "and writes no log entry");
	same(await pauseActionOf(pair, t), "pause", "an active Target that is not paused offers Pause Target");

	// The Targets that are not paused: resume answers 200 false and changes nothing; the offer is right.
	const others = {
		draft: await targetOf(c, pair, "C1 draft", { status: "draft" }),
		achieved: await targetOf(c, pair, "C1 achieved", { status: "achieved" }),
		abandoned: await targetOf(c, pair, "C1 abandoned", { status: "abandoned" }),
		archived: await targetOf(c, pair, "C1 archived", { status: "active" }),
	};
	check((await pair.api("PATCH", `/api/targets/${others.archived}`, { archived: true })).status === 200, "archive a Target");
	for (const [name, id] of Object.entries(others)) {
		const before = await targetFacts(pair, id);
		const res = await resumeTarget(pair, id);
		check(res.status === 200 && res.json?.resumed === false, `${name}: resume answers 200 resumed:false, got ${res.status} ${short(res.json)}`);
		const after = await targetFacts(pair, id);
		same(after.status, before.status, `${name}: the status is unchanged`);
		same(after.pause, null, `${name}: no pause appears`);
		same(after.pauseAction, null, `${name}: no pause button is offered`);
		same(await logCount(pair, id, RESUMED_MSG), 0, `${name}: no resume log entry`);
	}
	const unknown = await resumeTarget(pair, FORBIDDEN_TARGET);
	check(unknown.status === 404 && unknown.json?.error === "unknown_target", `an unknown Target answers 404 unknown_target: ${unknown.status} ${short(unknown.json)}`);
	c.details.ten = answers.map((a) => a.json?.resumed);
}

// C2 -----------------------------------------------------------------------------------

/**
 * The engine's turn of a linked workflow or of the planner: the first step runs during the pause and
 * finishes; the turn is held; while paused the second step is unticked and a third one is added and
 * ticked. After the resume the turn takes the ticks of now: the unticked step does not run, the added
 * one runs once, in the same session as the first step.
 */
async function turnScenario(c, pair, host, next) {
	const tag = `${host}-${next}`;
	const k = `c2-${tag}`;
	const t = await targetOf(c, pair, `C2 ${tag} target`, { status: "active" });
	const w = await workflow(c, pair, `c2 ${tag}`);
	if (host === "linked") {
		await linkWf(pair, w.id, await milestoneOf(pair, t, `C2 ${tag} milestone`));
	} else {
		check((await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: w.id })).status === 200, "make the workflow the planner");
	}
	const a = await addStep(pair, w.id, `[[QA-FAKE id=${k}-a hold]] first`);
	const b = await addStep(pair, w.id, `[[QA-FAKE id=${k}-b]] second, unticked during the pause`);
	check((await startWf(pair, w.id, [a, b])).status === 200, "start the two steps");
	await until("the first step is in flight", () => runRecords({ id: `${k}-a` }).length >= 1, 60_000);
	await pauseOk(pair, t, "pause while the first step runs");
	release(`${k}-a`);
	await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === w.id && h.stepId === null && h.kind === "exec"), `${tag}: the engine's turn is held`);
	const aRun = runRecords({ id: `${k}-a` })[0];
	check(aRun, "the first step ran");
	// Unticked during the pause, and a new step ticked.
	check((await pair.api("PUT", `/api/workflows/${w.id}/selection`, { stepIds: [a] })).status === 200, "untick the second step");
	let third;
	if (next === "agent") {
		third = await addStep(pair, w.id, `[[QA-FAKE id=${k}-c]] third, added during the pause`);
	} else if (next === "standalone") {
		// A standalone step of its own (its own hook and its own session), added and ticked during the pause.
		third = await addStep(pair, w.id, `[[QA-FAKE id=${k}-c]] third, a standalone step added during the pause`, { kind: "standalone", standaloneRunner: "claude", standaloneSandbox: "host" });
	} else {
		const pipeline = await trustedPipeline(pair, pair.cookie, `name: qa-c2-${tag}\nsteps:\n  - run: "echo ran >> runs.txt"\n`);
		third = await addStep(pair, w.id, "run the checks", { kind: "command", pipelineId: pipeline, pipelineInputs: {} });
	}
	check((await pair.api("PUT", `/api/workflows/${w.id}/selection`, { stepIds: [a, third] })).status === 200, "tick the added step");
	same((await stepOf(pair, w.id, b)).status, "pending", "the unticked step waits while paused");
	check(runRecords({ id: `${k}-b` }).length === 0, "the unticked step did not run during the pause");

	const resumed = await resumeOk(pair, t, `${tag}: resume`);
	same(resumed.resumed, true, "the resume ended the pause");
	await waitDone(pair, w.id, [third], `${tag}: the added step`);
	await wait(1500);
	same(runRecords({ id: `${k}-b` }).length, 0, "the unticked step never ran");
	same((await stepOf(pair, w.id, b)).status, "pending", "the unticked step stays pending");
	same((await stepOf(pair, w.id, a)).result, `QA-OK ${k}-a`, "the first step kept its result");
	same(await pauseStateOf(pair, t), null, "the pause is over");
	if (next === "agent") {
		const cRuns = runRecords({ id: `${k}-c` });
		same(cRuns.length, 1, "the added step ran once");
		same(cRuns[0].resume, aRun.session, "the added step resumed the first step's session");
	} else if (next === "pipeline") {
		same(pipelineRuns(w), 1, "the added pipeline step ran once");
	} else {
		// A standalone step runs on its own session (docs/targets.md), so only its count is checked here.
		same(runRecords({ id: `${k}-c` }).length, 1, "the added standalone step ran once");
	}
	return { host, next };
}

export async function c2(c, pair) {
	const done = [];
	for (const host of ["linked", "planner"]) {
		for (const next of ["agent", "pipeline", "standalone"]) done.push(await turnScenario(c, pair, host, next));
	}
	c.details.scenarios = done;
}

// C6 -----------------------------------------------------------------------------------

export async function c6(c, pair) {
	// (a) A Start of a workflow during the pause stores its ticks and runs nothing; it is held and runs once.
	{
		const t = await targetOf(c, pair, "C6a target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c6a start");
		const s = await addStep(pair, w.id, "[[QA-FAKE id=c6-s]] started during the pause");
		await pauseOk(pair, t, "pause with nothing in flight");
		const res = await startWf(pair, w.id, [s]);
		check(res.status === 200, `a Start during the pause is answered as it is without it: ${res.status} ${short(res.json)}`);
		await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === w.id && (h.stepId === s || h.stepId === null) && h.kind === "exec"), "the Start's launch is held");
		same(runRecords({ id: "c6-s" }).length, 0, "nothing ran during the pause");
		await resumeOk(pair, t, "resume");
		await waitDone(pair, w.id, [s], "the started step");
		same(runRecords({ id: "c6-s" }).length, 1, "the started step ran once after the resume");
	}
	// (b) An approval of a manual review during the pause: its launch is held, and it runs once after the resume.
	{
		const t = await targetOf(c, pair, "C6b target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c6b review");
		// A reviewed step runs first, then waits for its approval; the approval completes it, and the engine's next
		// step (its turn) is what the pause holds.
		const r = await addStep(pair, w.id, "[[QA-FAKE id=c6-r]] reviewed by hand", { manualReview: true });
		const nx = await addStep(pair, w.id, "[[QA-FAKE id=c6-nx]] the step after the review");
		check((await startWf(pair, w.id, [r, nx])).status === 200, "start the reviewed step and the next one");
		await until("the step waits for its review", async () => (await stepOf(pair, w.id, r)).status === "waiting", 60_000);
		await pauseOk(pair, t, "pause while the review waits");
		const res = await pair.api("POST", `/api/workflows/${w.id}/steps/${r}/continue`, {});
		check(res.status === 200, `the approval during the pause is answered as it is without it: ${res.status} ${short(res.json)}`);
		same((await stepOf(pair, w.id, r)).status, "done", "the approval is stored: the step is done");
		await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === w.id && h.stepId === null && h.kind === "exec"), "the next step's turn is held");
		same(runRecords({ id: "c6-nx" }).length, 0, "the next step did not run during the pause");
		await resumeOk(pair, t, "resume");
		await waitDone(pair, w.id, [nx], "the next step");
		same(runRecords({ id: "c6-nx" }).length, 1, "the next step ran once after the resume");
		same(runRecords({ id: "c6-r" }).length, 1, "the reviewed step ran once, before the pause");
	}
	// (c) An operator's Resume of a workflow the operator paused, during the pause: its launch is held; it runs once after the resume.
	{
		const t = await targetOf(c, pair, "C6c target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c6c operator");
		// The operator pauses a running workflow (the pause route refuses one that is not running); its running step
		// finishes, and the workflow then waits, paused.
		const s0 = await addStep(pair, w.id, "[[QA-FAKE id=c6-s0 hold]] running when the operator pauses it");
		const x = await addStep(pair, w.id, "[[QA-FAKE id=c6-x]] after the operator's resume");
		check((await startWf(pair, w.id, [s0])).status === 200, "start the workflow the operator will pause");
		await until("the workflow is running", () => runRecords({ id: "c6-s0" }).length >= 1, 60_000);
		check((await pair.api("POST", `/api/workflows/${w.id}/pause`, {})).status === 200, "the operator pauses the workflow");
		release("c6-s0");
		await until("the paused workflow's step is done", async () => (await stepOf(pair, w.id, s0)).status === "done", 60_000);
		await pauseOk(pair, t, "pause the Target");
		const res = await pair.api("POST", `/api/workflows/${w.id}/resume`, { stepIds: [x] });
		check(res.status === 200, `the operator's Resume of the workflow answers 200: ${res.status} ${short(res.json)}`);
		await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === w.id && (h.stepId === x || h.stepId === null)), "the operator's launch is held");
		same(runRecords({ id: "c6-x" }).length, 0, "nothing ran during the pause");
		await resumeOk(pair, t, "resume");
		await waitDone(pair, w.id, [x], "the operator's step");
		same(runRecords({ id: "c6-x" }).length, 1, "the operator's step ran once after the resume");
	}
	// (d) A scheduled run that comes due during the pause is held through its series, and runs once after the resume.
	{
		const t = await targetOf(c, pair, "C6d target", { status: "active" });
		const w = await linkedWorkflow(c, pair, t, "c6d scheduled");
		const z = await addStep(pair, w.id, "[[QA-FAKE id=c6-z]] scheduled");
		// A daily schedule at the next minute (UTC): it comes due within a minute, while the Target is paused.
		const due = new Date(Date.now() + 60_000);
		const hhmm = `${String(due.getUTCHours()).padStart(2, "0")}:${String(due.getUTCMinutes()).padStart(2, "0")}`;
		const sched = await pair.api("PUT", `/api/workflows/${w.id}/schedule`, { spec: { kind: "daily", time: hhmm }, timezone: "UTC", includePrevious: false });
		check(sched.status === 200, `schedule the workflow: ${sched.status} ${short(sched.json)}`);
		await pauseOk(pair, t, "pause before the schedule comes due");
		await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === w.id), "the scheduled run that came due is held", 150_000);
		same(runRecords({ id: "c6-z" }).length, 0, "the scheduled run did not run during the pause");
		await pair.api("DELETE", `/api/workflows/${w.id}/schedule`);
		await resumeOk(pair, t, "resume");
		await until("the scheduled run ran", () => runRecords({ id: "c6-z" }).length >= 1, 90_000);
		await wait(2000);
		same(runRecords({ id: "c6-z" }).length, 1, "the scheduled run ran once after the resume");
		void z;
	}
}

// C9 -----------------------------------------------------------------------------------

export async function c9(c, pair) {
	const t = await targetOf(c, pair, "C9 target", { status: "active" });
	const planner = await workflow(c, pair, "c9 planner");
	await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: planner.id });
	const p1 = await addStep(pair, planner.id, "[[QA-FAKE id=c9-p1 hold]] the planner's first step");
	const p2 = await addStep(pair, planner.id, "[[QA-FAKE id=c9-p2]] the planner's second step");
	const m1 = await milestoneOf(pair, t, "C9 done milestone");
	const w1 = await workflow(c, pair, "c9 done");
	await linkWf(pair, w1.id, m1);
	const s1 = await addStep(pair, w1.id, "[[QA-FAKE id=c9-w1 hold]] finishes the first milestone");
	const m2 = await milestoneOf(pair, t, "C9 failed milestone");
	const w2 = await workflow(c, pair, "c9 failed");
	await linkWf(pair, w2.id, m2);
	const s2 = await addStep(pair, w2.id, "[[QA-FAKE id=c9-w2 hold fail=1]] fails the second milestone");
	check((await startWf(pair, planner.id, [p1, p2])).status === 200, "start the planner");
	check((await startWf(pair, w1.id, [s1])).status === 200, "start the first milestone's work");
	check((await startWf(pair, w2.id, [s2])).status === 200, "start the second milestone's work");
	await until("the three runs are in flight", () => runsOfId("c9-p1").length + runsOfId("c9-w1").length + runsOfId("c9-w2").length === 3, 60_000);
	await pauseOk(pair, t, "pause while the planner and two milestones run");
	release("c9-p1");
	await waitDone(pair, planner.id, [p1], "the planner's first step");
	release("c9-w1");
	await waitDone(pair, w1.id, [s1], "the first milestone's work");
	release("c9-w2");
	await until("the second milestone's work fails", async () => (await statusesOf(pair, w2.id))[s2] === "failed", 60_000);
	await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === planner.id && h.stepId === null && h.kind === "exec"), "the planner's turn is held");
	// The operator's note, while paused.
	check((await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "C9 operator note" })).status === 201, "write the operator note");
	await until("three wakes are queued", async () => ((await targetDetail(pair, t)).queuedWakes ?? []).length >= 3, 60_000);
	const queued = (await targetDetail(pair, t)).queuedWakes.map((w) => w.reason);
	same(queued, ["milestone_done", "milestone_failed", "operator_note"], "the wakes are queued in the order they came");
	same(runRecords({ id: "c9-p2" }).length, 0, "the planner's next step did not run during the pause");
	const beforeWakes = (await logOldestFirst(pair, t, (m) => / → planner \(step /.test(m))).length;
	same(beforeWakes, 0, "no wake was delivered while paused");

	await resumeOk(pair, t, "resume");
	await waitDone(pair, planner.id, [p2], "the planner's held step");
	await until("the wakes are delivered", async () => ((await targetDetail(pair, t)).queuedWakes ?? []).length === 0, 90_000);
	await wait(1500);
	const delivered = await logOldestFirst(pair, t, (m) => / → planner \(step /.test(m));
	same(delivered.length, 3, "one delivery entry per wake");
	const labels = delivered.map((e) => e.message.replace(/ \(step \d+\)$/, ""));
	same(labels, ["M1 done → planner", "M2 failed → planner", "operator note → planner"], "the wakes go out in their order, once each");
	const steps = delivered.map((e) => Number(/\(step (\d+)\)/.exec(e.message)?.[1]));
	const p2Place = (await detailOf(pair, planner.id)).steps.findIndex((s) => s.id === p2) + 1;
	check(steps[0] > p2Place, `the first wake reaches a step after the planner's held step: wake step ${steps[0]}, held step ${p2Place}`);
	same(runRecords({ id: "c9-p2" }).length, 1, "the planner's held step ran once");

	// A repeated resume sends none again; a restart adds none.
	same((await resumeTarget(pair, t)).json.resumed, false, "a repeated resume changes nothing");
	await pair.restartHub();
	await wait(3000);
	const after = await logOldestFirst(pair, t, (m) => / → planner \(step /.test(m));
	same(after.length, 3, "a repeated resume and a restart add no wake");
	c.details.wakeSteps = steps;
}

// C10 -----------------------------------------------------------------------------------

export async function c10(c, pair) {
	const t = await targetOf(c, pair, "C10 target", { status: "active" });
	// A turn (a step that finishes, then the next one) and a judge (a finished step waiting for its judge).
	const wt = await linkedWorkflow(c, pair, t, "c10 turn");
	const ta = await addStep(pair, wt.id, "[[QA-FAKE id=c10-a hold]] first");
	const tb = await addStep(pair, wt.id, "[[QA-FAKE id=c10-b]] second, held as the turn");
	const wj = await linkedWorkflow(c, pair, t, "c10 judge");
	const ja = await addStep(pair, wj.id, "[[QA-FAKE id=c10-j hold]] judged", { acceptanceCriteria: "exact" });
	check((await startWf(pair, wt.id, [ta, tb])).status === 200, "start the turn");
	check((await startWf(pair, wj.id, [ja])).status === 200, "start the judged step");
	await until("both runs are in flight", () => runsOfId("c10-a").length >= 1 && runsOfId("c10-j").length >= 1, 60_000);
	await pauseOk(pair, t, "pause with two runs in flight");
	release("c10-a");
	release("c10-j");
	await waitHeld(pair, t, (held) => held.some((h) => h.workflowId === wt.id && h.kind === "exec") && held.some((h) => h.workflowId === wj.id && h.kind === "judge"), "the turn and the judge are held");
	// A pause while resuming: the broker does not answer, so the release waits in the resuming state, and a pause holds what is left.
	const keyOf = (list) => list.map((h) => `${h.workflowId}|${h.stepId ?? "turn"}|${h.kind}`);
	const heldBeforeResume = keyOf(await heldOf(pair, t));
	await pair.stopBroker();
	const resuming = await resumeOk(pair, t, "resume with the broker down");
	same(resuming.resumed, true, "the resume ends the pause while the broker does not answer");
	await until("the release waits for the broker", async () => (await targetDetail(pair, t)).pause?.state === "resuming", 60_000);
	const pausedWhileResuming = await pauseOk(pair, t, "pause while resuming");
	same(pausedWhileResuming.target.pause.state, "paused", "a pause while resuming holds the Target again");
	same(keyOf(await heldOf(pair, t)), heldBeforeResume, "what was held is held again, in the same order");
	await pair.restartBroker();

	// Five quick turns of pause and resume, with the work held.
	for (let i = 1; i <= 5; i++) {
		await resumeOk(pair, t, `turn ${i}: resume`);
		const p = await pauseTarget(pair, t);
		check(p.status === 200, `turn ${i}: pause answered ${p.status}`);
	}
	await resumeOk(pair, t, "the last resume");
	await waitDone(pair, wt.id, [tb], "the held turn");
	await until("the held judge is accepted", async () => (await statusesOf(pair, wj.id))[ja] === "done", 90_000);
	await wait(2000);
	same(runsOfId("c10-a").length, 1, "the first step ran once");
	same(runsOfId("c10-b").length, 1, "the held turn ran once");
	same(runRecordsOfJudge(wj.label), 1, "the judge ran once");
	same(runsOfId("c10-j").length, 1, "the judged step ran once");
	same((await targetDetail(pair, t)).pause, null, "nothing is left behind: no pause");
	c.details.turns = 5;
}

function runRecordsOfJudge(label) {
	return runRecords({ label, kind: "judge" }).length;
}

// C13 -----------------------------------------------------------------------------------

/** The report's events: the snapshot keys are the documented ones, and no new kind appears. */
export function baselineKinds() {
	const repo = path.resolve(HERE, "..", "..", "..");
	const out = execFileSync("git", ["-C", repo, "grep", "-h", "-o", "-E", '"[a-z][a-z_.]*"', "main", "--", "hub/*.ts", ":!hub/*.test.ts"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	return new Set(out.split("\n").map((x) => x.replace(/^main:/, "").replace(/"/g, "").trim()).filter(Boolean));
}

/** The documented keys of target.snapshot: the first JSON example under its heading in docs/targets.md. */
export function documentedSnapshotKeys() {
	const docs = fs.readFileSync(path.resolve(HERE, "..", "..", "..", "docs", "targets.md"), "utf8");
	const at = docs.indexOf("### target.snapshot");
	const block = docs.slice(at).match(/```json\n([\s\S]*?)```/);
	if (!block) throw new CaseFailure("docs/targets.md has no target.snapshot example");
	return Object.keys(JSON.parse(block[1])).sort();
}

export async function c13(c, pair) {
	const cap = S.capture;
	const t = await targetOf(c, pair, "C13 target", { status: "active" });
	const other = await targetOf(c, pair, "C13 other target", { status: "active" });
	const snapshots = (id) => cap.events.filter((e) => e.kind === "target.snapshot" && e.data?.target_id === id);
	const latest = (id, predicate = () => true) => snapshots(id).filter(predicate).at(-1);
	const seen = await until("a target.snapshot reaches the report", () => latest(t), 60_000);
	const keys = Object.keys(seen.data).sort();
	same(keys, documentedSnapshotKeys(), "the snapshot has exactly the keys docs/targets.md documents");
	same([seen.data.status, seen.data.planner_paused], ["active", false], "active and planner_paused false before the pause");
	await pauseOk(pair, t, "pause the Target");
	await until("a snapshot with planner_paused true reaches the report", () => latest(t, (e) => e.data.planner_paused === true), 60_000);
	const paused = latest(t, (e) => e.data.planner_paused === true);
	same([paused.data.status, paused.data.planner_paused], ["active", true], "active and planner_paused true while paused");
	await resumeOk(pair, t, "resume the Target");
	await until("a snapshot after the resume reaches the report", () => latest(t, (e) => e.data.planner_paused === false && snapshots(t).indexOf(e) > snapshots(t).indexOf(paused)), 60_000);
	const resumed = latest(t, (e) => e.data.planner_paused === false && snapshots(t).indexOf(e) > snapshots(t).indexOf(paused));
	same([resumed.data.status, resumed.data.planner_paused], ["active", false], "active and planner_paused false after the resume");
	same(Object.keys(resumed.data).sort(), keys, "the same keys after the resume");
	// Isolation: another active Target and a workflow of no Target go on to their end through a pause of this Target and its
	// resume; another paused Target stays paused and keeps the work it holds.
	const wo = await workflow(c, pair, "c13 other target work");
	await linkWf(pair, wo.id, await milestoneOf(pair, other, "C13 other milestone"));
	const o1 = await addStep(pair, wo.id, "[[QA-FAKE id=c13-o1 hold]] the other Target's first step");
	const o2 = await addStep(pair, wo.id, "[[QA-FAKE id=c13-o2]] the other Target's second step");
	const wn = await workflow(c, pair, "c13 no target work");
	const n1 = await addStep(pair, wn.id, "[[QA-FAKE id=c13-n1 hold]] the first step of a workflow in no Target");
	const n2 = await addStep(pair, wn.id, "[[QA-FAKE id=c13-n2]] the second step of a workflow in no Target");
	const tp = await targetOf(c, pair, "C13 paused other target", { status: "active" });
	const wp = await workflow(c, pair, "c13 paused other work");
	await linkWf(pair, wp.id, await milestoneOf(pair, tp, "C13 paused milestone"));
	const p1 = await addStep(pair, wp.id, "[[QA-FAKE id=c13-p1 hold]] the paused Target's first step");
	const p2 = await addStep(pair, wp.id, "[[QA-FAKE id=c13-p2]] the paused Target's second step");
	const wm = await workflow(c, pair, "c13 this target work");
	await linkWf(pair, wm.id, await milestoneOf(pair, t, "C13 isolation milestone"));
	const m1 = await addStep(pair, wm.id, "[[QA-FAKE id=c13-m1 hold]] this Target's first step");
	const m2 = await addStep(pair, wm.id, "[[QA-FAKE id=c13-m2]] this Target's second step");
	// The other paused Target: its first step finishes, and its turn is held.
	check((await startWf(pair, wp.id, [p1, p2])).status === 200, "start the other paused Target's work");
	await until("the other paused Target's first step runs", () => runsOfId("c13-p1").length >= 1, 60_000);
	await pauseOk(pair, tp, "pause the other paused Target");
	release("c13-p1");
	await waitHeld(pair, tp, (h) => h.some((x) => x.workflowId === wp.id && x.stepId === null && x.kind === "exec"), "the other paused Target holds its turn");
	const tpHeld = heldKeys((await targetDetail(pair, tp)).pause);
	// The other active Target and the workflow in no Target start; this Target starts its first step, then pauses.
	check((await startWf(pair, wo.id, [o1, o2])).status === 200, "start the other active Target's work");
	check((await startWf(pair, wn.id, [n1, n2])).status === 200, "start the workflow in no Target");
	await until("the other Target's and the no-Target first steps run", () => runsOfId("c13-o1").length >= 1 && runsOfId("c13-n1").length >= 1, 60_000);
	check((await startWf(pair, wm.id, [m1, m2])).status === 200, "start this Target's work");
	await until("this Target's first step runs", () => runsOfId("c13-m1").length >= 1, 60_000);
	await pauseOk(pair, t, "pause this Target while the others run");
	release("c13-o1");
	release("c13-n1");
	await waitDone(pair, wo.id, [o1, o2], "the other active Target goes on to its end through the pause", 120_000);
	await waitDone(pair, wn.id, [n1, n2], "the workflow in no Target goes on to its end through the pause", 120_000);
	const pausing = (await targetDetail(pair, t)).pause;
	same(pausing?.state, "pausing", "this Target is still pausing when the others have ended: its first step is in flight");
	same(pausing.running.some((r) => r.workflowId === wm.id), true, "and that step is listed as in flight");
	release("c13-m1");
	await waitHeld(pair, t, (h) => h.some((x) => x.workflowId === wm.id && x.stepId === null && x.kind === "exec"), "this Target holds its turn");
	await resumeOk(pair, t, "resume this Target");
	await waitDone(pair, wm.id, [m2], "this Target's held step", 120_000);
	await wait(2000);
	same(runsOfId("c13-m2").length, 1, "this Target's held step ran once, after the resume");
	same(runsOfId("c13-o2").length, 1, "the other Target's second step ran once");
	same(runsOfId("c13-n2").length, 1, "the no-Target workflow's second step ran once");
	same(runsOfId("c13-p2").length, 0, "the other paused Target's held step did not run");
	same((await targetDetail(pair, tp)).pause?.state, "paused", "the other paused Target stays paused");
	same(heldKeys((await targetDetail(pair, tp)).pause), tpHeld, "the other paused Target keeps exactly what it holds, in order");
	const kinds = [...new Set(cap.events.map((e) => e.kind))].sort();
	const known = baselineKinds();
	const unknown = kinds.filter((k) => !known.has(k));
	check(unknown.length === 0, `every event kind is one the hub named on main before this change: unknown ${short(unknown)}`);
	check(!kinds.some((k) => /pause|resume/i.test(k)), `no pause or resume kind: ${short(kinds)}`);
	c.details.kinds = kinds.length;
}


// C1, the permission part -----------------------------------------------------------------

/**
 * Without the permission: the resume and the pause of a Target answer 403, naming the permission, and change nothing.
 * The pair's owner mode is read-only (relink required): it grants no permission, so the hub's own guard refuses the
 * two routes. The guard names the first permission the route needs (client.targets.manage); the mode is read back.
 */
export async function c1Permission(c, pair) {
	const t = await targetOf(c, pair, "C1 permission target", { status: "active" });
	const other = await targetOf(c, pair, "C1 permission other target", { status: "active" });
	await pauseOk(pair, t, "pause before the permission is lost");
	const logsBefore = (await logCount(pair, t, RESUMED_MSG)) + (await logCount(pair, t, "Target paused: nothing new starts until it is resumed"));
	writeRelinkRequired(pair);
	const res = await resumeTarget(pair, t);
	check(res.status === 403, `resume without the permission answers 403: ${res.status} ${short(res.json)}`);
	same(res.json?.error, "forbidden", "the refusal is forbidden");
	same(res.json?.permission, "client.targets.manage", "the refusal names the permission");
	same(res.json?.mode, "read_only", "the owner mode is read back");
	const pres = await pair.api("POST", `/api/targets/${other}/pause`, {});
	check(pres.status === 403 && pres.json?.permission === "client.targets.manage", `pause without the permission answers 403 naming it: ${pres.status} ${short(pres.json)}`);
	const after = await targetFacts(pair, t);
	same(after.pause?.state, "paused", "the paused Target is still paused");
	same(await pauseStateOf(pair, other), null, "the other Target is not paused");
	same((await logCount(pair, t, RESUMED_MSG)) + (await logCount(pair, t, "Target paused: nothing new starts until it is resumed")), logsBefore, "nothing was logged by the refused requests");
}

/**
 * Without client.workflows.execute only (the owner keeps client.targets.manage, see owner-server.mjs): resume and pause
 * answer 403 naming that permission and change nothing; with the permission back, the resume goes on.
 */
export async function c1ExecutePermission(c, pair) {
	const owner = pair.owner;
	const readPermissions = async () => {
		const res = await pair.api("GET", "/api/permissions");
		return res.status === 200 ? res.json : null;
	};
	await waitFor("the hub reads the owner's permissions", async () => {
		const state = await readPermissions();
		return state?.mode === "enforced" && state.permissions.includes("client.workflows.execute") ? state : null;
	}, 90_000, 1000);
	const paused = await targetOf(c, pair, "C1 execute target", { status: "active" });
	const other = await targetOf(c, pair, "C1 execute other target", { status: "active" });
	await pauseOk(pair, paused, "pause before the permission is lost");
	const logsBefore = (await logCount(pair, paused, RESUMED_MSG)) + (await logCount(pair, paused, "Target paused: nothing new starts until it is resumed"));
	owner.set(ALL_PERMISSIONS.filter((id) => id !== "client.workflows.execute"));
	await waitFor("the hub reads the owner without client.workflows.execute", async () => {
		const state = await readPermissions();
		return state?.mode === "enforced" && !state.permissions.includes("client.workflows.execute") && state.permissions.includes("client.targets.manage") ? state : null;
	}, 90_000, 1000);
	const res = await resumeTarget(pair, paused);
	check(res.status === 403, `resume without client.workflows.execute answers 403: ${res.status} ${short(res.json)}`);
	same(res.json?.permission, "client.workflows.execute", "the refusal names the missing permission");
	const pres = await pair.api("POST", `/api/targets/${other}/pause`, {});
	check(pres.status === 403 && pres.json?.permission === "client.workflows.execute", `pause without client.workflows.execute answers 403 naming it: ${pres.status} ${short(pres.json)}`);
	const after = await targetFacts(pair, paused);
	same(after.pause?.state, "paused", "the paused Target is still paused");
	same(await pauseStateOf(pair, other), null, "the other Target is not paused");
	same((await logCount(pair, paused, RESUMED_MSG)) + (await logCount(pair, paused, "Target paused: nothing new starts until it is resumed")), logsBefore, "nothing was logged by the refused requests");
	owner.set(ALL_PERMISSIONS);
	await waitFor("the permission is back", async () => {
		const state = await readPermissions();
		return state?.permissions.includes("client.workflows.execute") ? state : null;
	}, 90_000, 1000);
	await resumeOk(pair, paused, "resume once the permission is back");
}

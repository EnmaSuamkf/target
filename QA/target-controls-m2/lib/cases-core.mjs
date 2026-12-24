/**
 * The Target controls M2 QA cases C1 to C13 (every case except the browser's C14, in
 * cases-browser.mjs). Each case makes its own real checks: the hub's answers, the fake
 * CLIs' records (runs, judgements, recovery runs), the pipelines' files, the report's events.
 * Plain Node, built-ins only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Capture, Pair, sleep } from "../../target-controls-m1/lib/stack.mjs";
import { alive, countRuns, pidsOf, stopFakes } from "./fakes.mjs";
import { trustedPipeline } from "./api.mjs";
import {
	addStep,
	allRunsOf,
	check,
	CaseFailure,
	detailOf,
	eqJson,
	fakeFiles,
	linkWf,
	logLines,
	milestoneOf,
	pauseOf,
	pauseTarget,
	planner,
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
	waitStatus,
	workflow,
} from "./framework.mjs";

const FORBIDDEN_TARGET = "00000000-0000-4000-8000-000000000000";

/** The held operations of a Target, as `workflowId|stepId|kind` in the order held. */
const heldKeys = (pause) => (pause?.held ?? []).map((h) => `${h.workflowId}|${h.stepId ?? "turn"}|${h.kind}`);
/** The held operations of one workflow, as (step, kind) pairs. */
const heldOfWf = (pause, wfId) => (pause?.held ?? []).filter((h) => h.workflowId === wfId).map((h) => [h.stepId ?? null, h.kind]);

/** A pipeline that waits for its release file, then runs `after` (its exit decides the outcome). */
const holdingPipelineYaml = (name, release, after) =>
	`name: ${name}\nsteps:\n  - run: "while [ ! -f ${path.join(S.state, release)} ]; do sleep 0.2; done; echo ran >> runs.txt; ${after}"\n`;
/** A command step that runs a saved pipeline. */
const commandOf = (pipelineId, extra = {}) => ({ kind: "command", pipelineId, pipelineInputs: {}, ...extra });
/** The runs a workflow's pipelines wrote: one line each in runs.txt of its folder. */
const linesOf = (wf) => {
	const file = path.join(wf.dir, "runs.txt");
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
};
/** `true` once a wake of this reason is queued on the Target (for `until`), else `null`. */
const wakeQueued = async (pair, targetId, reason) => ((await targetDetail(pair, targetId)).queuedWakes.some((w) => w.reason === reason) ? true : null);
/** The hub's database of a pair, read only. */
function hubDb(pair) {
	return new DatabaseSync(path.join(pair.targetHome, "target.db"), { readOnly: true });
}
/** The replays of the operations a step holds, read from the hub's database (the API does not show them). */
function heldReplayOf(pair, stepId) {
	const db = hubDb(pair);
	try {
		return db.prepare("SELECT kind, replay FROM target_held WHERE step_id = ?").all(stepId).map((r) => ({ kind: r.kind, replay: JSON.parse(String(r.replay)) }));
	} finally {
		db.close();
	}
}
/** The event kinds the hub's source named on main, before this change (lowercase literals): a kind outside them is new. */
function baselineKinds() {
	const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
	const out = execFileSync("git", ["-C", repo, "grep", "-h", "-o", "-E", '"[a-z][a-z_.]*"', "main", "--", "hub/*.ts", ":!hub/*.test.ts"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	return new Set(out.split("\n").map((x) => x.replace(/^main:/, "").replace(/"/g, "").trim()).filter(Boolean));
}
/**
 * C9's timed-out retry: its own pair, with short time limits (the hub reads them from its config
 * file). Its run is in flight and the pause is stored before the timeout ends it.
 */
async function startTimeoutPair(c, kp) {
	await kp.setUp();
	const cfgPath = path.join(kp.targetHome, "config.json");
	const base = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
	fs.writeFileSync(cfgPath, JSON.stringify({ ...base, stepIdleTimeoutMs: 3000, stepHardTimeoutMs: 3000 }, null, 2));
	await kp.up();
	const tk = await targetOf(c, kp, "C9 timeout target", { status: "active" });
	const mk = await milestoneOf(kp, tk, "C9 timeout milestone");
	const wk = await workflow(c, kp, "c9 timeout");
	await linkWf(kp, wk.id, mk);
	const sk = await addStep(kp, wk.id, "[[QA-FAKE id=c9-k hold]] runs until it times out", { maxRetries: 1, retryIntervalSeconds: 0 });
	check((await startWf(kp, wk.id, [sk])).status === 200, "start the timeout workflow");
	await until("the timeout run is in flight", () => runsOfId("c9-k").length >= 1, 60_000);
	eqJson((await pauseTarget(kp, tk)).json.paused, true, "pause the timeout Target before its run times out");
	return { tk, sk, wk };
}

// C1 -----------------------------------------------------------------------------------

export async function c1(c, pair) {
	const p = await planner(c, pair, "c1 planner", [`[[QA-FAKE id=c1-hold hold]] the planner's step in flight`]);
	const t = await targetOf(c, pair, "C1 target", { status: "active", planner: p.id });
	const step = p.steps[0];
	check((await startWf(pair, p.id, [step.id])).status === 200, "start the planner's step");
	await until("the run is in flight", () => runsOfId("c1-hold").length >= 1, 60_000);
	await until("the held run's process is up", () => pidsOf(S.state, "c1-hold").length >= 1, 30_000);
	const pids = pidsOf(S.state, "c1-hold");

	const first = await pauseTarget(pair, t);
	eqJson([first.status, first.json?.paused], [200, true], "the pause of an active Target with a run in flight");
	eqJson(first.json.target.status, "active", "the Target stays active");
	const pause = first.json.target.pause;
	check(pause && pause.state === "pausing", `the state is pausing while the run is in flight: ${short(pause)}`);
	check(pause.running.some((r) => r.stepId === step.id && r.kind === "step"), `the run in flight is listed: ${short(pause.running)}`);
	eqJson((await logLines(pair, t, "Target paused")).length, 1, "one log entry for the pause");
	check(pids.length > 0 && pids.every(alive), "the run's process is still alive: nothing was killed");
	c.details.pausing = { running: pause.running.length, state: pause.state };

	// Ten requests at once, and one later: one true, the same time.
	const b = await targetOf(c, pair, "C1 burst", { status: "active" });
	const burst = await Promise.all(Array.from({ length: 10 }, () => pauseTarget(pair, b)));
	for (const r of burst) check(r.status === 200, `a request of the burst: HTTP ${r.status} ${short(r.json)}`);
	eqJson(burst.filter((r) => r.json.paused === true).length, 1, "one paused:true among ten");
	const at = burst.find((r) => r.json.paused === true).json.target.pause.at;
	for (const r of burst) eqJson(r.json.target.pause.at, at, "every answer carries the same time");
	const later = await pauseTarget(pair, b);
	eqJson([later.status, later.json.paused], [200, false], "a later request answers paused:false");
	eqJson(later.json.target.pause.at, at, "the later request keeps the time");
	eqJson((await logLines(pair, b, "Target paused")).length, 1, "one log entry for the burst");

	// The refusals: draft, achieved, abandoned, archived, and an unknown Target.
	const draft = await targetOf(c, pair, "C1 draft");
	const achieved = await targetOf(c, pair, "C1 achieved", { status: "active" });
	check((await pair.api("PATCH", `/api/targets/${achieved}`, { status: "achieved" })).status === 200, "make it achieved");
	const abandoned = await targetOf(c, pair, "C1 abandoned", { status: "active" });
	check((await pair.api("PATCH", `/api/targets/${abandoned}`, { status: "abandoned" })).status === 200, "make it abandoned");
	const archived = await targetOf(c, pair, "C1 archived", { status: "active" });
	check((await pair.api("PATCH", `/api/targets/${archived}`, { archived: true })).status === 200, "archive it");
	for (const [id, reason] of [
		[draft, "target_draft"],
		[achieved, "target_achieved"],
		[abandoned, "target_abandoned"],
		[archived, "target_archived"],
	]) {
		const before = await targetDetail(pair, id);
		const res = await pauseTarget(pair, id);
		eqJson([res.status, res.json.error, res.json.reason], [409, "target_pause_blocked", reason], `the refusal of ${reason}`);
		check(typeof res.json.message === "string" && res.json.message.length > 0, "the refusal has a message");
		const after = await targetDetail(pair, id);
		eqJson([after.status, after.pause, after.updatedAt], [before.status, null, before.updatedAt], `${reason}: nothing changed`);
	}
	const unknown = await pauseTarget(pair, FORBIDDEN_TARGET);
	eqJson([unknown.status, unknown.json.error], [404, "unknown_target"], "an unknown Target answers 404");

	// The run finishes: its result is kept and the Target stays paused.
	stateFile("release-c1-hold");
	await waitDone(pair, p.id, [step.id], "the planner's step");
	check((await targetDetail(pair, t)).pause?.state === "paused", "the Target is paused once the run has finished");
}

// C2 -----------------------------------------------------------------------------------

export async function c2(c, pair) {
	const t = await targetOf(c, pair, "C2 target", { status: "active" });
	const m = await milestoneOf(pair, t, "C2 milestone");
	const work = await planner(c, pair, "c2 work", [`[[QA-FAKE id=c2-w1 hold]] first`, `[[QA-FAKE id=c2-w2]] second`]);
	await linkWf(pair, work.id, m);
	const plan = await planner(c, pair, "c2 planner", [`[[QA-FAKE id=c2-p1 hold]] plan first`, `[[QA-FAKE id=c2-p2]] plan second`]);
	check((await pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: plan.id })).status === 200, "link the planner");
	check((await startWf(pair, work.id, work.steps.map((s) => s.id)) ).status === 200, "start the linked workflow");
	check((await startWf(pair, plan.id, plan.steps.map((s) => s.id))).status === 200, "start the planner");
	await until("both first steps run", () => runsOfId("c2-w1").length >= 1 && runsOfId("c2-p1").length >= 1, 60_000);
	const pause = await pauseTarget(pair, t);
	eqJson([pause.status, pause.json.paused], [200, true], "pause the Target with two runs in flight");
	stateFile("release-c2-w1");
	stateFile("release-c2-p1");
	const [w1, p1] = [work.steps[0].id, plan.steps[0].id];
	await waitDone(pair, work.id, [w1], "the linked workflow's first step");
	await waitDone(pair, plan.id, [p1], "the planner's first step");
	const workDetail = await detailOf(pair, work.id);
	const result = workDetail.steps.find((s) => s.id === w1);
	eqJson(result.result, "QA-OK c2-w1", "the result is saved");
	check(result.sessionId, "the session is saved");
	await sleep(2500);
	eqJson(runsOfId("c2-w2").length, 0, "the next step of the linked workflow did not run");
	eqJson(runsOfId("c2-p2").length, 0, "the next step of the planner did not run");
	const pauseNow = (await targetDetail(pair, t)).pause;
	check(pauseNow.held.some((h) => h.workflowId === work.id && h.kind === "exec" && h.stepId === null), "the linked workflow's turn is held");
	check(pauseNow.held.some((h) => h.workflowId === plan.id && h.kind === "exec" && h.stepId === null), "the planner's turn is held");
	c.details.held = heldKeys(pauseNow);

	// The last step of a workflow: it completes, its milestone is done, and its wake is queued.
	const t2plan = await planner(c, pair, "c2 last planner", [`[[QA-FAKE id=c2-lp]] the planner of the last milestone`]);
	const t2 = await targetOf(c, pair, "C2 last", { status: "active", planner: t2plan.id });
	const m2 = await milestoneOf(pair, t2, "C2 last milestone");
	const m3 = await milestoneOf(pair, t2, "C2 failed milestone");
	const last = await workflow(c, pair, "c2 last");
	await linkWf(pair, last.id, m2);
	const lastStep = await addStep(pair, last.id, `[[QA-FAKE id=c2-last hold]] the last step`);
	const bad = await workflow(c, pair, "c2 bad");
	await linkWf(pair, bad.id, m3);
	const badStep = await addStep(pair, bad.id, `[[QA-FAKE id=c2-bad hold fail=1]] breaks`);
	check((await startWf(pair, last.id, [lastStep])).status === 200, "start the last step");
	check((await startWf(pair, bad.id, [badStep])).status === 200, "start the failing step");
	await until("both steps run", () => runsOfId("c2-last").length >= 1 && runsOfId("c2-bad").length >= 1, 60_000);
	eqJson((await pauseTarget(pair, t2)).json.paused, true, "pause the Target while both steps run");
	stateFile("release-c2-last");
	stateFile("release-c2-bad");
	await waitStatus(pair, last.id, lastStep, ["done"], "the last step");
	eqJson(await statusOf(pair, last.id), "completed", "the last step completes its workflow");
	await until("the milestone_done wake is queued", () => wakeQueued(pair, t2, "milestone_done"), 30_000);
	eqJson((await targetDetail(pair, t2)).milestones.find((x) => x.id === m2)?.status, "done", "its milestone is done");
	await waitStatus(pair, bad.id, badStep, ["failed"], "the failing step", 60_000);
	eqJson(await statusOf(pair, bad.id), "failed", "a final failure fails the workflow");
	await until("the milestone_failed wake is queued", () => wakeQueued(pair, t2, "milestone_failed"), 30_000);
	const t2d = await targetDetail(pair, t2);
	eqJson(t2d.milestones.find((x) => x.id === m3)?.status, "failed", "the failing workflow's milestone is failed");
}

// C6 -----------------------------------------------------------------------------------

export async function c6(c, pair) {
	const t = await targetOf(c, pair, "C6 target", { status: "active" });
	const m = await milestoneOf(pair, t, "C6 milestone");
	// (a) a Start on a linked workflow, as a chain agent sends it: its ticks are stored, nothing runs.
	const chain = await planner(c, pair, "c6 chain", [{ text: `[[QA-FAKE id=c6-a1]] one`, selected: false }, { text: `[[QA-FAKE id=c6-a2]] two`, selected: false }]);
	await linkWf(pair, chain.id, m);
	// (b) a manual review: the step waits, the operator approves it while paused.
	const review = await planner(c, pair, "c6 review", [{ text: `[[QA-FAKE id=c6-m]] needs a person`, options: { manualReview: true } }, `[[QA-FAKE id=c6-m2]] after the review`]);
	await linkWf(pair, review.id, m);
	// (c) an operator pause of a linked workflow, resumed while the Target is paused.
	const opPaused = await planner(c, pair, "c6 op paused", [`[[QA-FAKE id=c6-o1 hold]] first`, `[[QA-FAKE id=c6-o2]] second`]);
	await linkWf(pair, opPaused.id, m);
	// (d) a ▶ run of a step of a linked workflow.
	const run = await planner(c, pair, "c6 run", [`[[QA-FAKE id=c6-r]] run me`]);
	await linkWf(pair, run.id, m);

	// The review runs first, before the pause: it waits for its approval.
	check((await startWf(pair, review.id, review.steps.map((s) => s.id))).status === 200, "start the review workflow");
	await waitStatus(pair, review.id, review.steps[0].id, ["waiting"], "the manual review", 90_000);
	// The operator pauses a running workflow by hand (its step is in flight), before the Target is paused.
	check((await startWf(pair, opPaused.id, opPaused.steps.map((s) => s.id))).status === 200, "start the workflow the operator will pause");
	c.details.opSelectedAfterStart = (await detailOf(pair, opPaused.id)).steps.map((s) => [s.description.slice(0, 20), s.selected, s.status]);
	await until("its step runs", () => runsOfId("c6-o1").length >= 1, 60_000);
	check((await pair.api("POST", `/api/workflows/${opPaused.id}/pause`, {})).status === 200, "pause the workflow by hand");
	c.details.opSelectedAfterPause = (await detailOf(pair, opPaused.id)).steps.map((s) => [s.description.slice(0, 20), s.selected, s.status]);
	const pause = await pauseTarget(pair, t);
	eqJson(pause.json.paused, true, "pause the Target");

	// (a) the chain's Start: 200, the ticks stored, the turn held, no run.
	const chainStart = await startWf(pair, chain.id, chain.steps.map((s) => s.id));
	eqJson(chainStart.status, 200, "Start on the linked workflow answers as today");
	const chainDetail = await detailOf(pair, chain.id);
	eqJson(chainDetail.steps.map((s) => s.selected), [true, true], "the ticks of the Start are stored");
	eqJson(chainDetail.steps.map((s) => s.status), ["pending", "pending"], "nothing is running for it");
	eqJson(runsOfId("c6-a1").length + runsOfId("c6-a2").length, 0, "nothing launched for the chain");
	check(heldOfWf((await targetDetail(pair, t)).pause, chain.id).some(([s, k]) => s === null && k === "exec"), "the chain's turn is held");

	// (b) the approval: stored, the step is done, the next step is held, nothing runs.
	const cont = await pair.api("POST", `/api/workflows/${review.id}/steps/${review.steps[0].id}/continue`, {});
	eqJson(cont.status, 200, "the approval answers as today");
	await waitStatus(pair, review.id, review.steps[0].id, ["done"], "the approved review", 30_000);
	await sleep(2000);
	eqJson(runsOfId("c6-m2").length, 0, "the step after the approval did not run");
	check(heldOfWf((await targetDetail(pair, t)).pause, review.id).some(([s, k]) => s === null && k === "exec"), "the review's next step is the held turn");

	// (c) its step in flight finishes; a Resume while paused: answered as today, the turn held, nothing runs.
	stateFile("release-c6-o1");
	await waitDone(pair, opPaused.id, [opPaused.steps[0].id], "the operator's paused workflow's step in flight");
	eqJson(await statusOf(pair, opPaused.id), "paused", "the operator's pause is still there");
	// Resume sends the run selection it means to keep: an empty selection runs nothing (the checkboxes' sync).
	const resumed = await pair.api("POST", `/api/workflows/${opPaused.id}/resume`, { stepIds: opPaused.steps.map((s) => s.id) });
	eqJson(resumed.status, 200, "Resume answers as today");
	eqJson(await statusOf(pair, opPaused.id), "running", "the workflow is running again");
	await sleep(2000);
	eqJson(runsOfId("c6-o2").length, 0, "nothing ran for the resumed workflow");
	check(heldOfWf((await targetDetail(pair, t)).pause, opPaused.id).length === 1, "its turn is held once");

	// (d) ▶ refused: 409 target_paused, nothing changed.
	const before = await detailOf(pair, run.id);
	const step = run.steps[0].id;
	const refused = await pair.api("POST", `/api/workflows/${run.id}/steps/${step}/run`, {});
	eqJson([refused.status, refused.json.error], [409, "target_paused"], "▶ refused while paused");
	const after = await detailOf(pair, run.id);
	eqJson([after.workflow.status, after.steps[0].status], [before.workflow.status, before.steps[0].status], "▶ changes nothing");
	eqJson(runsOfId("c6-r").length, 0, "▶ launched nothing");

	// (e) a scheduled run that comes due while paused: nothing runs, its turn is held once.
	const sched = await planner(c, pair, "c6 schedule", [`[[QA-FAKE id=c6-s]] scheduled work`]);
	await linkWf(pair, sched.id, m);
	// The next whole minute, in UTC, as the schedule takes it (YYYY-MM-DDTHH:mm).
	const at = new Date(Math.ceil((Date.now() + 30_000) / 60_000) * 60_000).toISOString().slice(0, 16);
	const set = await pair.api("PUT", `/api/workflows/${sched.id}/schedule`, { spec: { kind: "once", at }, timezone: "UTC", includePrevious: false });
	check(set.status === 200, `schedule the workflow: HTTP ${set.status} ${short(set.json)}`);
	// The occurrence comes due at its minute; the scheduler ticks every 30 s.
	const due = await until("the scheduled run is held", async () => ((await targetDetail(pair, t)).pause?.held ?? []).some((h) => h.kind === "exec" && h.workflowId !== run.id && h.workflowId !== chain.id && h.workflowId !== opPaused.id && h.workflowId !== review.id) || null, 150_000).catch(() => null);
	check(due, "the due scheduled run is held by the Target");
	eqJson(allRunsOf(sched.label).length, 0, "the due scheduled run launched nothing");
	c.details.scheduled = "held";
}

// C3 -----------------------------------------------------------------------------------

export async function c3(c, pair) {
	const k = "c3";
	// (a) a finished step's judge is held: the exec result is stored, the judge does not run.
	{
		const t = await targetOf(c, pair, "C3a target", { status: "active" });
		const m = await milestoneOf(pair, t, "C3a milestone");
		const w = await workflow(c, pair, "c3a judged");
		await linkWf(pair, w.id, m);
		const s = await addStep(pair, w.id, `[[QA-FAKE id=${k}-a hold]] write it`, { acceptanceCriteria: "exact", maxRetries: 1 });
		check((await startWf(pair, w.id, [s])).status === 200, "start the judged step");
		await until("the exec run is in flight", () => runsOfId(`${k}-a`).length >= 1, 60_000);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the exec runs");
		stateFile(`release-${k}-a`);
		await until("the judge is held", async () => (await statusOf(pair, w.id)) !== "running" || ((await targetDetail(pair, t)).pause?.held ?? []).some((h) => h.kind === "judge"), 60_000);
		await sleep(2000);
		eqJson(allRunsOf(w.label).filter((r) => r.kind === "judge").length, 0, "the judge did not run");
		check(((await targetDetail(pair, t)).pause?.held ?? []).some((h) => h.workflowId === w.id && h.stepId === s && h.kind === "judge"), "the judge is held for its step");
		const step = (await detailOf(pair, w.id)).steps.find((x) => x.id === s);
		eqJson([step.result, step.status], ["QA-OK " + `${k}-a`, "pending"], "the exec result is saved, and the step waits for its judge");
	}
	// (b) a judge that rejects holds the retry with its reason; the retry is not launched.
	{
		const t = await targetOf(c, pair, "C3b target", { status: "active" });
		const m = await milestoneOf(pair, t, "C3b milestone");
		const w = await workflow(c, pair, "c3b rejected");
		await linkWf(pair, w.id, m);
		const s = await addStep(pair, w.id, `[[QA-FAKE id=${k}-b]] write the file`, { acceptanceCriteria: "exact", maxRetries: 2 });
		stateFile(`judge-reject-${w.label}`, "1");
		stateFile(`judge-hold-${w.label}`);
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the judge is in flight", () => fakeFiles(`judge-held-${w.label}`).length >= 1, 90_000);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the judge runs");
		stateFile(`release-judge-${w.label}`);
		await until("the verdict holds the retry", async () => ((await targetDetail(pair, t)).pause?.held ?? []).some((h) => h.kind === "retry" && h.stepId === s), 60_000);
		await sleep(2000);
		eqJson(runsOfId(`${k}-b`).length, 1, "the exec ran once: the retry was not launched");
		eqJson(allRunsOf(w.label).filter((r) => r.kind === "judge").length, 1, "the judge ran once");
		const step = (await detailOf(pair, w.id)).steps.find((x) => x.id === s);
		eqJson(step.retryCount, 0, "the retry is counted once, and given back while held");
		check(fakeFiles(`judge-rejected-${w.label}`).length === 1, "the judge rejected");
		// The held retry keeps the judge's reason in its replay, which the API does not show: read it from the hub's database.
		check(heldReplayOf(pair, s).some((h) => h.kind === "retry" && JSON.stringify(h.replay).includes("QA fake judge rejects on purpose")), "the held retry keeps the judge's reason");
	}
	// (c) a retry already waiting its interval when the pause came is held by the pause, and its timer does nothing.
	{
		const t = await targetOf(c, pair, "C3c target", { status: "active" });
		const m = await milestoneOf(pair, t, "C3c milestone");
		const w = await workflow(c, pair, "c3c waiting");
		await linkWf(pair, w.id, m);
		const s = await addStep(pair, w.id, `[[QA-FAKE id=${k}-c]] write the file`, { acceptanceCriteria: "exact", maxRetries: 2, retryIntervalSeconds: 3 });
		stateFile(`judge-reject-${w.label}`, "1");
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the retry is waiting its interval", async () => (await detailOf(pair, w.id)).steps.find((x) => x.id === s)?.retryAt, 60_000);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause during the interval");
		check(((await targetDetail(pair, t)).pause?.held ?? []).some((h) => h.kind === "retry" && h.stepId === s), "the pause holds the waiting retry at once");
		await sleep(4000);
		eqJson(runsOfId(`${k}-c`).length, 1, "the timer that ended launched nothing");
		eqJson((await detailOf(pair, w.id)).steps.find((x) => x.id === s).retryCount, 0, "counted once");
	}
	// (d) a retry after a timeout: the run is held in flight, the pause is stored, the timeout's retry is held.
	{
		const h = new Pair("H", S.ctx);
		try {
			await h.setUp();
			// Short idle and hard limits for this pair only (the hub reads them from its config file).
			const cfgPath = path.join(h.targetHome, "config.json");
			const base = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
			fs.writeFileSync(cfgPath, JSON.stringify({ ...base, stepIdleTimeoutMs: 2000, stepHardTimeoutMs: 2000 }, null, 2));
			await h.up();
			const t = await targetOf(c, h, "C3d target", { status: "active" });
			const m = await milestoneOf(h, t, "C3d milestone");
			const w = await workflow(c, h, "c3d timeout");
			await linkWf(h, w.id, m);
			const s = await addStep(h, w.id, `[[QA-FAKE id=${k}-d hold]] runs forever`, { maxRetries: 1, retryIntervalSeconds: 0 });
			check((await startWf(h, w.id, [s])).status === 200, "start");
			await until("the run is in flight", () => runsOfId(`${k}-d`).length >= 1, 60_000);
			eqJson((await pauseTarget(h, t)).json.paused, true, "pause before the run times out");
			await until("the timed-out retry is held", async () => ((await targetDetail(h, t)).pause?.held ?? []).some((x) => x.kind === "timeout_retry" && x.stepId === s), 60_000);
			await sleep(2000);
			eqJson(runsOfId(`${k}-d`).length, 1, "no retry was launched after the timeout");
			eqJson((await detailOf(h, w.id)).steps.find((x) => x.id === s).retryCount, 0, "the timed-out retry is counted once, given back while held");
		} finally {
			stateFile(`release-${k}-d`);
			await h.stopAll();
		}
	}
}

// C4 -----------------------------------------------------------------------------------

export async function c4(c, pair) {
	if (!pair.cookie) throw new CaseFailure("the pipelines' account is not signed in");
	// A holding pipeline waits for its own release file, then appends a line to runs.txt of its folder (its runs).
	const holding = holdingPipelineYaml;
	const plain = (name) => `name: ${name}\nsteps:\n  - run: "echo ran >> runs.txt"\n`;
	const okPipe = await trustedPipeline(pair, pair.cookie, plain("qa-ok"));
	const holdOk = await trustedPipeline(pair, pair.cookie, holding("qa-hold-ok", "release-c4a", "true"));
	const holdRetry = await trustedPipeline(pair, pair.cookie, holding("qa-hold-retry", "release-c4b", "exit 1"));
	const holdFail = await trustedPipeline(pair, pair.cookie, holding("qa-hold-fail", "release-c4c", "exit 1"));

	const lines = linesOf;
	const cmd = commandOf;

	// (a) a running pipeline finishes; its on-success agent and the next pipeline are held.
	{
		const t = await targetOf(c, pair, "C4a target", { status: "active" });
		const m = await milestoneOf(pair, t, "C4a milestone");
		const w = await workflow(c, pair, "c4a success");
		await linkWf(pair, w.id, m);
		const s1 = await addStep(pair, w.id, "run the held checks", cmd(holdOk, { onSuccessTask: "summarize the run" }));
		const s2 = await addStep(pair, w.id, "run the next checks", cmd(okPipe));
		check((await startWf(pair, w.id, [s1, s2])).status === 200, "start the pipelines");
		await until("the pipeline is running", async () => (await statusesOf(pair, w.id))[s1] === "running", 60_000);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the pipeline runs");
		release("c4a");
		await until("the on-success agent is held", async () => ((await targetDetail(pair, t)).pause?.held ?? []).some((x) => x.workflowId === w.id && x.kind === "branch"), 60_000);
		const step1 = (await detailOf(pair, w.id)).steps.find((x) => x.id === s1);
		check(/^The hub ran the pipeline "qa-hold-ok" before this step: success\./.test(step1.result ?? ""), `the pipeline's report opens the step: ${short(step1.result)}`);
		eqJson(lines(w), 1, "exactly one pipeline run was written: the next pipeline did not run");
		eqJson(allRunsOf(w.label).length, 0, "no agent reached the fake CLI");
		eqJson((await statusesOf(pair, w.id))[s2], "pending", "the next pipeline stays pending");
	}
	// (b) a retry of a pipeline is held once, and no second run exists.
	{
		const t = await targetOf(c, pair, "C4b target", { status: "active" });
		const m = await milestoneOf(pair, t, "C4b milestone");
		const w = await workflow(c, pair, "c4b retry");
		await linkWf(pair, w.id, m);
		const s = await addStep(pair, w.id, "run the failing checks", cmd(holdRetry, { maxRetries: 1, retryIntervalSeconds: 0 }));
		check((await startWf(pair, w.id, [s])).status === 200, "start the failing pipeline");
		await until("the pipeline is running", async () => (await statusesOf(pair, w.id))[s] === "running", 60_000);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the pipeline runs");
		release("c4b");
		await until("the retry is held", async () => ((await targetDetail(pair, t)).pause?.held ?? []).some((x) => x.workflowId === w.id && x.stepId === s && x.kind === "pipeline"), 60_000);
		await sleep(2000);
		eqJson(lines(w), 1, "one pipeline run: the retry was not started");
		eqJson((await detailOf(pair, w.id)).steps.find((x) => x.id === s).retryCount, 0, "the retry is counted once, given back while held");
	}
	// (c) the on-failure agent of a final failure is held with the pipeline's report.
	{
		const t = await targetOf(c, pair, "C4c target", { status: "active" });
		const m = await milestoneOf(pair, t, "C4c milestone");
		const w = await workflow(c, pair, "c4c failure");
		await linkWf(pair, w.id, m);
		const s = await addStep(pair, w.id, "run the failing checks", cmd(holdFail, { onFailureTask: "look at the failure" }));
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the pipeline is running", async () => (await statusesOf(pair, w.id))[s] === "running", 60_000);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the pipeline runs");
		release("c4c");
		await until("the on-failure agent is held", async () => ((await targetDetail(pair, t)).pause?.held ?? []).some((x) => x.workflowId === w.id && x.kind === "branch"), 60_000);
		const step = (await detailOf(pair, w.id)).steps.find((x) => x.id === s);
		check(/^The hub ran the pipeline "qa-hold-fail" before this step: failure\./.test(step.result ?? ""), `the failure's report: ${short(step.result)}`);
		eqJson(allRunsOf(w.label).length, 0, "no fix agent reached the fake CLI");
		eqJson(await statusOf(pair, w.id), "running", "the run is not failed while its agent is held");
	}
}

// C5 -----------------------------------------------------------------------------------

export async function c5(c, pair) {
	// (a) a step that fails for good, while paused: its recovery is held and no recovery run starts.
	{
		const t = await targetOf(c, pair, "C5a target", { status: "active" });
		const m = await milestoneOf(pair, t, "C5a milestone");
		const w = await workflow(c, pair, "c5a fails");
		await linkWf(pair, w.id, m);
		const s = await addStep(pair, w.id, "[[QA-FAKE id=c5a-f]] breaks", { acceptanceCriteria: "exact", recoverOnFailure: true, maxRecoveries: 1, maxRetries: 0 });
		stateFile(`judge-reject-${w.label}`, "1");
		stateFile(`judge-hold-${w.label}`);
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the judge is in flight", () => fakeFiles(`judge-held-${w.label}`).length >= 1, 60_000);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the judge is in flight");
		stateFile(`release-judge-${w.label}`);
		await until("the recovery is held", async () => ((await targetDetail(pair, t)).pause?.held ?? []).some((x) => x.workflowId === w.id && x.kind === "recovery"), 60_000);
		await sleep(2000);
		eqJson(recoveriesOf(w.label).length, 0, "no recovery run started");
		const step = (await detailOf(pair, w.id)).steps.find((x) => x.id === s);
		eqJson(step.recoveryCount, 0, "no recovery was counted");
		eqJson(await statusOf(pair, w.id), "recovering", "the held recovery keeps its badge");
	}
	// (b) a recovery in flight when the pause came finishes, and the relaunch of its step does not run.
	{
		const t = await targetOf(c, pair, "C5b target", { status: "active" });
		const m = await milestoneOf(pair, t, "C5b milestone");
		const w = await workflow(c, pair, "c5b recovery");
		await linkWf(pair, w.id, m);
		const s = await addStep(pair, w.id, "[[QA-FAKE id=c5b-f]] breaks", { acceptanceCriteria: "exact", recoverOnFailure: true, maxRecoveries: 1, maxRetries: 0 });
		stateFile(`judge-reject-${w.label}`, "1");
		// The recovery run is held under its own name (recovery-<step id>), so it is in flight at the pause.
		stateFile("hold-recovery-c5b-f");
		stateFile("relaunch-recovery-c5b-f"); // and, once released, it relaunches the workflow as its prompt asks
		check((await startWf(pair, w.id, [s])).status === 200, "start");
		await until("the recovery runs", () => recoveriesOf(w.label).length >= 1, 90_000);
		eqJson(await statusOf(pair, w.id), "recovering", "the recovery is in flight before the pause");
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the recovery runs");
		const taskRuns = runsOf(w.label).length;
		release("recovery-c5b-f");
		await until("the recovery relaunched the workflow", () => fakeFiles("relaunched-recovery-c5b-f").length >= 1, 60_000);
		const [answerFile] = fakeFiles("relaunched-recovery-c5b-f");
		const answer = answerFile ? fs.readFileSync(path.join(S.state, answerFile), "utf8") : "";
		check(answer.startsWith("200 "), `the recovery's relaunch answered 200: ${short(answer)}`);
		await sleep(3000);
		eqJson(runsOf(w.label).length, taskRuns, "the relaunch of the step did not run");
		eqJson(recoveriesOf(w.label).length, 1, "the recovery ran once");
		eqJson((await detailOf(pair, w.id)).steps.find((x) => x.id === s).recoveryCount, 1, "its recovery is counted once");
		// The recovery reopened its step: it waits, and the relaunch is the engine's turn, held, not run.
		eqJson((await detailOf(pair, w.id)).steps.find((x) => x.id === s).status, "pending", "the recovery reopened its step");
		const heldAfterRelaunch = heldOfWf((await targetDetail(pair, t)).pause, w.id);
		check(heldAfterRelaunch.some(([st, k]) => st === null && k === "exec"), `the relaunch is held as the engine's turn: ${short(heldAfterRelaunch)}`);
	}
}

// C7 -----------------------------------------------------------------------------------

export async function c7(c, pair) {
	const t = await targetOf(c, pair, "C7 target", { status: "active" });
	const m = await milestoneOf(pair, t, "C7 milestone");
	const shared = path.join(S.work, `c7-shared-${++S.seq}`);
	fs.mkdirSync(shared, { recursive: true });
	const a = await workflow(c, pair, "c7 first", { workdir: shared });
	const b = await workflow(c, pair, "c7 second", { workdir: shared });
	await linkWf(pair, a.id, m);
	await linkWf(pair, b.id, m);
	const sa = await addStep(pair, a.id, "[[QA-FAKE id=c7-a hold]] holds the folder");
	const sb = await addStep(pair, b.id, "[[QA-FAKE id=c7-b]] waits for the folder");
	check((await startWf(pair, a.id, [sa])).status === 200, "start the first");
	await until("the first holds the folder", () => runsOfId("c7-a").length >= 1, 60_000);
	check((await startWf(pair, b.id, [sb])).status === 200, "start the second (queued behind the first)");
	await until("the second is queued on the broker", async () => (await statusesOf(pair, b.id))[sb] === "queued", 60_000);
	const pause = await pauseTarget(pair, t);
	eqJson(pause.json.paused, true, "pause with one run in flight and one queued");
	check(pause.json.target.pause.running.some((r) => r.stepId === sb), "the queued run is listed as running");
	eqJson(pause.json.target.pause.state, "pausing", "pausing while the first run is in flight");
	stateFile("release-c7-a");
	await waitDone(pair, a.id, [sa], "the first run");
	await sleep(5000);
	eqJson(runsOfId("c7-b").length, 0, "the queued run did not start when the folder was free");
	eqJson((await statusesOf(pair, b.id))[sb], "pending", "the queued run is out of flight");
	const after = await targetDetail(pair, t);
	eqJson(after.pause.state, "paused", "the state goes from pausing to paused");
	check(after.pause.held.some((h) => h.workflowId === b.id && h.stepId === sb && h.kind === "exec"), "the queued run is held");
	c.details.queued = after.pause.held.length;
}

// C8 -----------------------------------------------------------------------------------

export async function c8(c, pair) {
	const p = await planner(c, pair, "c8 planner", [`[[QA-FAKE id=c8-p hold]] the planner's step in flight`]);
	const t = await targetOf(c, pair, "C8 target", { status: "active", planner: p.id });
	const ma = await milestoneOf(pair, t, "C8 done");
	const mb = await milestoneOf(pair, t, "C8 failed");
	const la = await workflow(c, pair, "c8 done");
	await linkWf(pair, la.id, ma);
	const sa = await addStep(pair, la.id, "[[QA-FAKE id=c8-a hold]] finishes");
	const lb = await workflow(c, pair, "c8 failed");
	await linkWf(pair, lb.id, mb);
	const sb = await addStep(pair, lb.id, "[[QA-FAKE id=c8-b hold fail=1]] fails");
	check((await startWf(pair, p.id, [p.steps[0].id])).status === 200, "start the planner's step");
	check((await startWf(pair, la.id, [sa])).status === 200, "start the done workflow");
	check((await startWf(pair, lb.id, [sb])).status === 200, "start the failing workflow");
	await until("the three runs are in flight", () => runsOfId("c8-p").length >= 1 && runsOfId("c8-a").length >= 1 && runsOfId("c8-b").length >= 1, 60_000);
	eqJson((await pauseTarget(pair, t)).json.paused, true, "pause the Target");
	await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "Check the second milestone." });
	// In order: the note was queued while paused; then the milestones end one after the other.
	stateFile("release-c8-a");
	await waitDone(pair, la.id, [sa], "the done workflow");
	await until("the done milestone's wake is queued", () => wakeQueued(pair, t, "milestone_done"), 30_000);
	stateFile("release-c8-b");
	await waitStatus(pair, lb.id, sb, ["failed"], "the failing workflow", 60_000);
	await until("the failed milestone's wake is queued", () => wakeQueued(pair, t, "milestone_failed"), 30_000);
	stateFile("release-c8-p");
	await waitDone(pair, p.id, [p.steps[0].id], "the planner's step in flight");
	await sleep(2000);
	const d = await targetDetail(pair, t);
	const reasons = d.queuedWakes.map((w) => w.reason);
	eqJson(reasons, ["operator_note", "milestone_done", "milestone_failed"], "the wakes are queued in order: the note, then the milestones as they ended");
	eqJson(runsOfId("c8-p").length, 1, "the planner's run was not repeated");
	eqJson(allRunsOf(p.label).filter((r) => r.kind === "task").length, 1, "the planner did not wake (no run of its folder but the step)");
	const logLinesQueued = await logLines(pair, t, "wake queued (Target paused)");
	eqJson(logLinesQueued.length, 3, "one log entry per queued wake");
	const pNow = await detailOf(pair, p.id);
	check(pNow.steps[0].result === "QA-OK c8-p", "the planner's step in flight kept its result");
	// Edits, a Resume planner and the wakes' order: nothing is delivered.
	eqJson((await pair.api("PATCH", `/api/targets/${t}`, { goal: "QA edit while paused" })).status, 200, "an edit is allowed");
	eqJson((await pair.api("POST", `/api/targets/${t}/planner/pause`)).status, 200, "pause the planner");
	eqJson((await pair.api("POST", `/api/targets/${t}/planner/resume`)).status, 200, "resume the planner");
	await sleep(2000);
	const d2 = await targetDetail(pair, t);
	eqJson(d2.queuedWakes.map((w) => w.reason), reasons, "no wake was delivered by the edit or the resume, and they stay in order");
	eqJson(allRunsOf(p.label).filter((r) => r.kind === "task").length, 1, "the planner did not run again");
	c.details.wakes = reasons;
}

// C9 -----------------------------------------------------------------------------------

export async function c9(c, pair) {
	const t = await targetOf(c, pair, "C9 target", { status: "active" });
	const m = await milestoneOf(pair, t, "C9 milestone");
	if (!pair.cookie) throw new CaseFailure("the pipelines' account is not signed in");
	// Held before the stop, one operation of each kind: a turn (exec), a judge, a waiting retry, a
	// pipeline's retry, a branch agent and a recovery; a timed-out retry (its own pair, below) and a run
	// in flight are there too; and a queued wake.
	const turn = await workflow(c, pair, "c9 turn");
	await linkWf(pair, turn.id, m);
	const st1 = await addStep(pair, turn.id, "[[QA-FAKE id=c9-t1 hold]] first");
	const st2 = await addStep(pair, turn.id, "[[QA-FAKE id=c9-t2]] second");
	const judge = await workflow(c, pair, "c9 judge");
	await linkWf(pair, judge.id, m);
	const sj = await addStep(pair, judge.id, "[[QA-FAKE id=c9-j hold]] judged", { acceptanceCriteria: "exact", maxRetries: 2 });
	const retry = await workflow(c, pair, "c9 retry");
	await linkWf(pair, retry.id, m);
	const sr = await addStep(pair, retry.id, "[[QA-FAKE id=c9-r]] retried later", { acceptanceCriteria: "exact", maxRetries: 2, retryIntervalSeconds: 600 });
	stateFile(`judge-reject-${retry.label}`, "1");
	const flight = await workflow(c, pair, "c9 flight");
	await linkWf(pair, flight.id, m);
	const sf1 = await addStep(pair, flight.id, "[[QA-FAKE id=c9-f1 hold]] in flight at the stop");
	const sf2 = await addStep(pair, flight.id, "[[QA-FAKE id=c9-f2]] after it");
	const failing = await trustedPipeline(pair, pair.cookie, holdingPipelineYaml("qa-c9-failing", "release-c9-pipe", "exit 1"));
	const passing = await trustedPipeline(pair, pair.cookie, holdingPipelineYaml("qa-c9-passing", "release-c9-ok", "true"));
	const pipe = await workflow(c, pair, "c9 pipeline");
	await linkWf(pair, pipe.id, m);
	const sp = await addStep(pair, pipe.id, "run the failing checks", commandOf(failing, { maxRetries: 1, retryIntervalSeconds: 0 }));
	const branch = await workflow(c, pair, "c9 branch");
	await linkWf(pair, branch.id, m);
	const sbr = await addStep(pair, branch.id, "run the passing checks", commandOf(passing, { onSuccessTask: "summarize the run" }));
	const rec = await workflow(c, pair, "c9 recovery");
	await linkWf(pair, rec.id, m);
	const srec = await addStep(pair, rec.id, "[[QA-FAKE id=c9-rc]] breaks", { acceptanceCriteria: "exact", recoverOnFailure: true, maxRecoveries: 1, maxRetries: 0 });
	stateFile(`judge-reject-${rec.label}`, "1");
	stateFile(`judge-hold-${rec.label}`);

	const kp = new Pair("K", S.ctx);
	try {
		check((await startWf(pair, turn.id, [st1, st2])).status === 200, "start the turn");
		check((await startWf(pair, judge.id, [sj])).status === 200, "start the judged step");
		check((await startWf(pair, retry.id, [sr])).status === 200, "start the retried step");
		check((await startWf(pair, flight.id, [sf1, sf2])).status === 200, "start the step in flight");
		check((await startWf(pair, pipe.id, [sp])).status === 200, "start the failing pipeline");
		check((await startWf(pair, branch.id, [sbr])).status === 200, "start the passing pipeline");
		check((await startWf(pair, rec.id, [srec])).status === 200, "start the step that will recover");
		await until("the retry is waiting its interval", async () => (await detailOf(pair, retry.id)).steps.find((x) => x.id === sr)?.retryAt, 90_000);
		await until("the step in flight runs", () => runsOfId("c9-f1").length >= 1, 60_000);
		await until("the first turn step runs", () => runsOfId("c9-t1").length >= 1, 60_000);
		await until("the judged exec runs", () => runsOfId("c9-j").length >= 1, 60_000);
		await until("the recovering step's judge is in flight", () => fakeFiles(`judge-held-${rec.label}`).length >= 1, 90_000);
		await until("the failing pipeline runs", async () => (await statusesOf(pair, pipe.id))[sp] === "running", 60_000);
		await until("the passing pipeline runs", async () => (await statusesOf(pair, branch.id))[sbr] === "running", 60_000);
		const kt = await startTimeoutPair(c, kp);
		eqJson((await pauseTarget(pair, t)).json.paused, true, "pause the Target");
		release("c9-t1");
		release("c9-j");
		release("c9-pipe");
		release("c9-ok");
		stateFile(`release-judge-${rec.label}`);
		await waitDone(pair, turn.id, [st1], "the first turn step");
		await until("the judge is held", async () => ((await targetDetail(pair, t)).pause?.held ?? []).some((h) => h.workflowId === judge.id && h.kind === "judge"), 60_000);
		await until("the pipeline's retry, the branch agent and the recovery are held", async () => {
			const kinds = new Set(((await targetDetail(pair, t)).pause?.held ?? []).map((h) => h.kind));
			return ["retry", "pipeline", "branch", "recovery"].every((k) => kinds.has(k)) ? true : null;
		}, 90_000);
		await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "Queued while paused." });
		await sleep(1500);
		const before = await targetDetail(pair, t);
		const keysBefore = heldKeys(before.pause);
		const kindsBefore = [...new Set(before.pause.held.map((h) => h.kind))].sort();
		eqJson(kindsBefore, ["branch", "exec", "judge", "pipeline", "recovery", "retry"], "one operation of each kind is held");
		const wakesBefore = before.queuedWakes.map((w) => w.reason);
		check(before.pause.at, "the pause has its time");
		eqJson((await detailOf(pair, pipe.id)).steps.find((x) => x.id === sp).retryCount, 0, "the pipeline's retry is counted once, given back while held");
		const countsNow = () => ({
			turn: allRunsOf(turn.label).length,
			judge: allRunsOf(judge.label).length,
			retry: allRunsOf(retry.label).length,
			flight: allRunsOf(flight.label).length,
			pipelineRuns: linesOf(pipe),
			branchRuns: linesOf(branch),
			branchAgent: allRunsOf(branch.label).length,
			recovery: allRunsOf(rec.label).length,
			recoveries: recoveriesOf(rec.label).length,
		});
		const countsBefore = countsNow();

		// The stop: the hub is killed with the work in flight, and started again.
		await pair.restartHub();
		const after = await targetDetail(pair, t);
		eqJson(after.pause?.at, before.pause.at, "the pause keeps its time after the restart");
		eqJson(heldKeys(after.pause), keysBefore, "the same held operations, in the same order, after the restart");
		eqJson(after.queuedWakes.map((w) => w.reason), wakesBefore, "the queued wakes are the same after the restart");
		eqJson(countsNow(), countsBefore, "nothing launched by the restart");
		for (const wf of [turn, judge, retry, pipe, branch, rec]) check((await statusOf(pair, wf.id)) !== "paused", `${wf.label} is not paused by the restart`);

		// The run that was in flight reports in after the restart: its result is stored and what follows is held.
		release("c9-f1");
		await waitDone(pair, flight.id, [sf1], "the step in flight after the restart");
		await sleep(1500);
		eqJson((await detailOf(pair, flight.id)).steps.find((x) => x.id === sf1).result, "QA-OK c9-f1", "its result is stored after the restart");
		check(heldKeys((await targetDetail(pair, t)).pause).some((k) => k.startsWith(`${flight.id}|`)), "what follows it is held");

		// A second restart: the same held list again, nothing launched.
		const second = (await targetDetail(pair, t)).pause;
		const countsSecond = countsNow();
		await pair.restartHub();
		eqJson(heldKeys((await targetDetail(pair, t)).pause), heldKeys(second), "the same held list after a second restart");
		eqJson(countsNow(), countsSecond, "nothing launched by the second restart");

		// The timed-out retry is held by its own hub, and a restart of that hub changes nothing either.
		await until("the timed-out retry is held", async () => ((await targetDetail(kp, kt.tk)).pause?.held ?? []).some((x) => x.kind === "timeout_retry" && x.stepId === kt.sk), 60_000);
		eqJson((await detailOf(kp, kt.wk.id)).steps.find((x) => x.id === kt.sk).retryCount, 0, "the timed-out retry is counted once, given back while held");
		const kKeys = heldKeys((await targetDetail(kp, kt.tk)).pause);
		const kRuns = runsOfId("c9-k").length;
		await kp.restartHub();
		eqJson(heldKeys((await targetDetail(kp, kt.tk)).pause), kKeys, "the timed-out retry is held after the restart of its hub");
		eqJson(runsOfId("c9-k").length, kRuns, "nothing launched by the restart of the timed-out run's hub");
		check((await statusOf(kp, kt.wk.id)) !== "paused", "the timed-out workflow is not paused by the restart");
		c.details.held = keysBefore.length;
		c.details.kinds = kindsBefore;
	} finally {
		stateFile("release-c9-k");
		await kp.stopAll().catch(() => {});
	}
}

// C10 ----------------------------------------------------------------------------------

export async function c10(c, pair) {
	const t = await targetOf(c, pair, "C10 target", { status: "active" });
	const m = await milestoneOf(pair, t, "C10 milestone");
	const w = await workflow(c, pair, "c10 quota");
	await linkWf(pair, w.id, m);
	const s = await addStep(pair, w.id, "[[QA-FAKE id=c10-q]] the work");
	check((await startWf(pair, w.id, [s])).status === 200, "start");
	await waitFor2(pair, w.id, "quota_wait", 90_000);
	eqJson((await pauseTarget(pair, t)).json.paused, true, "pause while the launch waits for quota");
	const waitingBefore = (await detailOf(pair, w.id)).workflow.status;
	eqJson(waitingBefore, "quota_wait", "the workflow keeps its quota wait");
	eqJson(runsOfId("c10-q").length, 0, "nothing ran while the quota holds it");
	// The usage falls, and the wait is rechecked now: nothing runs and the wait stays.
	pair.utilization = 10;
	pair.writeSimulation();
	const recheck = await pair.api("POST", `/api/workflows/${w.id}/quota-wait/recheck`);
	check(recheck.status === 200 || recheck.status === 409, `the recheck answers: HTTP ${recheck.status}`);
	// Longer than the quota tick (30 s): the hub's own tick has its turn too, and must launch nothing.
	await sleep(35_000);
	eqJson(runsOfId("c10-q").length, 0, "nothing ran when the usage fell, on the tick or on Recheck now");
	eqJson((await detailOf(pair, w.id)).workflow.status, "quota_wait", "the wait is still there");
	c.details.recheck = recheck.status;
}

/** Waits until the workflow has a status (quota waits: the planner waits for quota). */
async function waitFor2(pair, wfId, status, timeoutMs) {
	return until(`the workflow is ${status}`, async () => ((await detailOf(pair, wfId)).workflow.status === status ? true : null), timeoutMs);
}

// C11 ----------------------------------------------------------------------------------

export async function c11(c, pair) {
	const paused11 = await planner(c, pair, "c11 planner", [`[[QA-FAKE id=c11-pp]] the planner`]);
	const paused = await targetOf(c, pair, "C11 paused", { status: "active", planner: paused11.id });
	const m = await milestoneOf(pair, paused, "C11 milestone");
	const held = await workflow(c, pair, "c11 held");
	await linkWf(pair, held.id, m);
	const hs = await addStep(pair, held.id, "[[QA-FAKE id=c11-h hold]] in flight");
	check((await startWf(pair, held.id, [hs])).status === 200, "start the held workflow");
	await until("its run is in flight", () => runsOfId("c11-h").length >= 1, 60_000);
	eqJson((await pauseTarget(pair, paused)).json.paused, true, "pause the Target");

	// Another active Target, its planner, and a workflow of no Target go on to the end.
	const other = await planner(c, pair, "c11 other planner", [`[[QA-FAKE id=c11-o1]] other`, `[[QA-FAKE id=c11-o2]] other second`]);
	const otherT = await targetOf(c, pair, "C11 other", { status: "active", planner: other.id });
	const free = await planner(c, pair, "c11 free", [`[[QA-FAKE id=c11-f1]] free`]);
	check((await startWf(pair, other.id, other.steps.map((s) => s.id))).status === 200, "start the other Target's planner");
	check((await startWf(pair, free.id, free.steps.map((s) => s.id))).status === 200, "start the workflow of no Target");
	await waitDone(pair, other.id, other.steps.map((s) => s.id), "the other Target's planner");
	await waitDone(pair, free.id, free.steps.map((s) => s.id), "the workflow of no Target");
	eqJson((await targetDetail(pair, otherT)).pause, null, "the other Target is not paused");

	// A workflow linked during the pause does not run.
	const late = await planner(c, pair, "c11 late", [`[[QA-FAKE id=c11-late]] linked during the pause`]);
	await linkWf(pair, late.id, m);
	const lateStart = await startWf(pair, late.id, late.steps.map((s) => s.id));
	eqJson(lateStart.status, 200, "a start of the late workflow answers as today");
	await sleep(2000);
	eqJson(runsOfId("c11-late").length, 0, "the workflow linked during the pause did not run");
	check(heldOfWf2((await targetDetail(pair, paused)).pause, late.id).length >= 1, "its turn is held");

	// The changes of P7 are refused and change nothing.
	const refusedBefore = await targetDetail(pair, paused);
	const replacement = await workflow(c, pair, "c11 replacement planner");
	const attempts = [
		["PATCH", `/api/targets/${paused}`, { status: "abandoned" }],
		["PATCH", `/api/targets/${paused}`, { status: "draft" }],
		["PATCH", `/api/targets/${paused}`, { status: "achieved" }],
		["PUT", `/api/targets/${paused}/planner`, { workflowId: replacement.id }],
		["PATCH", `/api/targets/${paused}`, { archived: true }],
		["DELETE", `/api/targets/${paused}`, undefined],
		["PUT", `/api/targets/${paused}/planner`, { workflowId: null }],
		["PATCH", `/api/workflows/${held.id}/milestone`, { milestoneId: null }],
		["PATCH", `/api/workflows/${held.id}/milestone`, { milestoneId: await milestoneOf(pair, otherT, "C11 elsewhere") }],
	];
	for (const [method, url, body] of attempts) {
		const res = await pair.api(method, url, body);
		eqJson([res.status, res.json?.error], [409, "target_paused"], `${method} ${url} is refused while paused`);
	}
	const refusedAfter = await targetDetail(pair, paused);
	eqJson([refusedAfter.status, refusedAfter.archivedAt, refusedAfter.milestones.length], [refusedBefore.status, refusedBefore.archivedAt, refusedBefore.milestones.length], "the refusals changed nothing");
	eqJson(refusedAfter.planner ?? null, refusedBefore.planner ?? null, "the planner is as it was");
	// The allowed edits work while paused.
	eqJson((await pair.api("PATCH", `/api/targets/${paused}`, { goal: "QA goal while paused" })).status, 200, "an edit of the texts works");
	eqJson((await pair.api("POST", `/api/targets/${paused}/milestones`, { title: "Added while paused" })).status, 201, "a milestone can be added");
	stateFile("release-c11-h");
	await waitDone(pair, held.id, [hs], "the held workflow's step in flight");
}

function heldOfWf2(pause, wfId) {
	return (pause?.held ?? []).filter((h) => h.workflowId === wfId);
}

// C12 ----------------------------------------------------------------------------------

export async function c12(c, pair) {
	const p = await planner(c, pair, "c12 planner", [`[[QA-FAKE id=c12-p]] planner work`]);
	const t = await targetOf(c, pair, "C12 target", { status: "active", planner: p.id });
	const m = await milestoneOf(pair, t, "C12 milestone");
	const opw = await planner(c, pair, "c12 operator paused", [`[[QA-FAKE id=c12-o hold]] paused by hand`, `[[QA-FAKE id=c12-o2]] after it`]);
	await linkWf(pair, opw.id, m);
	check((await startWf(pair, opw.id, opw.steps.map((s) => s.id))).status === 200, "start the workflow the operator will pause");
	await until("its step runs", () => runsOfId("c12-o").length >= 1, 60_000);
	check((await pair.api("POST", `/api/workflows/${opw.id}/pause`, {})).status === 200, "pause one workflow by hand");
	const review = await planner(c, pair, "c12 review", [{ text: `[[QA-FAKE id=c12-m]] manual review`, options: { manualReview: true } }]);
	await linkWf(pair, review.id, m);
	check((await startWf(pair, review.id, [review.steps[0].id])).status === 200, "start the review");
	await waitStatus(pair, review.id, review.steps[0].id, ["waiting"], "the review waits", 90_000);
	eqJson((await pair.api("POST", `/api/targets/${t}/planner/pause`)).status, 200, "the planner-only pause, before the Target pause");

	eqJson((await pauseTarget(pair, t)).json.paused, true, "pause the Target");
	const d = await targetDetail(pair, t);
	eqJson(d.plannerPaused, true, "the planner-only pause is still on");
	check(!d.pause.held.some((h) => h.workflowId === opw.id || h.workflowId === review.id || h.workflowId === p.id), `none of them is held by the Target: ${short(d.pause.held)}`);
	eqJson(await statusOf(pair, opw.id), "paused", "the operator's pause of one workflow is still there");
	stateFile("release-c12-o");
	await waitDone(pair, opw.id, [opw.steps[0].id], "the operator's paused workflow's step");
	eqJson(await statusOf(pair, opw.id), "paused", "the operator's pause stays after its step finishes");
	eqJson(runsOfId("c12-o2").length, 0, "the operator's paused workflow ran nothing after its step");
	eqJson((await statusesOf(pair, review.id))[review.steps[0].id], "waiting", "the manual review still waits");
	// The planner-only pause can change and is kept as the operator left it.
	eqJson((await pair.api("POST", `/api/targets/${t}/planner/resume`)).status, 200, "resume the planner while paused");
	const resumed = await targetDetail(pair, t);
	eqJson([resumed.plannerPaused, resumed.pause !== null], [false, true], "the planner is resumed and the Target stays paused");
	eqJson((await pair.api("POST", `/api/targets/${t}/planner/pause`)).status, 200, "pause the planner again");
	eqJson((await targetDetail(pair, t)).plannerPaused, true, "the planner-only pause is back");
	c.details.gates = "kept";
}

// C13 ----------------------------------------------------------------------------------

export async function c13(c, pair) {
	const cap = S.capture;
	const t = await targetOf(c, pair, "C13 target", { status: "active" });
	const snapshots = (id) => cap.events.filter((e) => e.kind === "target.snapshot" && e.data?.target_id === id);
	const latestFor = (id, predicate = () => true) => snapshots(id).filter(predicate).at(-1);
	const seen = await until("a target.snapshot reaches the report", () => latestFor(t), 60_000);
	const keys = Object.keys(seen.data).sort();
	eqJson(keys, ["done_criteria", "goal", "milestones", "name", "planner_paused", "planner_workflow_id", "release_tag_pattern", "status", "target_id", "updated_at"], "the snapshot has exactly the documented keys");
	eqJson([seen.data.status, seen.data.planner_paused], ["active", false], "active and planner_paused false before the pause");
	const pause = await pauseTarget(pair, t);
	eqJson(pause.json.paused, true, "pause the Target");
	await until("a snapshot after the pause reaches the report", () => latestFor(t, (e) => e.data.planner_paused === true), 60_000);
	const after = latestFor(t, (e) => e.data.planner_paused === true);
	eqJson([after.data.status, after.data.planner_paused], ["active", true], "active and planner_paused true after the pause");
	eqJson(Object.keys(after.data).sort(), keys, "the same keys after the pause");
	const kinds = [...new Set(cap.events.map((e) => e.kind))].sort();
	const known = baselineKinds();
	check(kinds.every((k) => known.has(k)), `every event kind is one the hub named on main before this change: ${short(kinds.filter((k) => !known.has(k)))}`);
	check(!kinds.some((k) => /pause|resume/i.test(k)), `no pause or resume kind: ${short(kinds)}`);
	c.details.kinds = kinds;
}

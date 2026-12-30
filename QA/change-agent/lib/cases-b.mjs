/**
 * Cases C5 and C6 of the change-agent QA. C5: the handoff is sent once and never lost (a broker that is down or refuses,
 * a quota deferral, a hub killed before the broker accepts, a run that gives back no session), and standalone steps,
 * judges and recoveries never carry it. C6: a change ends a quota wait and each kind of held launch goes on once with
 * the right agent; a workflow paused by the operator and one of a paused Target stay paused until they are resumed.
 */
import * as fs from "node:fs";
import { CaseFailure, check, same, short, until, wait } from "./check.mjs";
import { CODEX, addStep, callsOf, calls, createWorkflow, detailOf, inputOf, patchAgent, release, settle, startSteps, stepOf, waitDone, waitHeld, waitStep, waitWorkflow } from "./flow.mjs";
import { CODEX_MODEL } from "./stack.mjs";

/** The handoff's note (handoff.ts, part 2): whichever agent worked before, the sentence is the same. */
const NOTE = "worked on this workflow before this conversation.";
const handoffsIn = (text) => inputOf(text).split(NOTE).length - 1;
const since = (pair, count) => calls(pair).slice(count);
const countOf = (list, as, kind = "task") => list.filter((c) => c.as === as && c.kind === kind).length;

/** Waits until the step is not running any more: a retry or a reopen can then take it again. */
async function reopenIfFailed(pair, wf, stepId) {
	const step = await stepOf(pair, wf, stepId);
	if (step.status === "failed") {
		const res = await pair.api("POST", `/api/workflows/${wf.id}/steps/${stepId}/reopen`, {});
		check(res.status === 200, `reopen the step: HTTP ${res.status} ${short(res.json)}`);
	}
}

/** Makes a workflow with one finished step on an agent (its handoff owed later), returning the workflow. */
async function finishedClaude(pair, label, runner = "claude") {
	const wf = await createWorkflow(pair, label, runner === "codex" ? { runner: "codex", model: CODEX_MODEL, effort: "high" } : {});
	const first = await addStep(pair, wf, `QA-CA-${label} finished first: answer in one word`);
	await startSteps(pair, wf, [first]);
	await waitDone(pair, wf, [first], `${label} the first step`);
	return wf;
}

// --- C5 ----------------------------------------------------------------------------------------------------

/** A standalone step, a judge and a recovery never carry the handoff; the first main-conversation run carries it once. */
async function c5Never(pair) {
	const wf = await finishedClaude(pair, "c5-never");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, "C5 never: the change at rest is applied");
	const standalone = await addStep(pair, wf, "QA-CA-C5 never standalone: answer in one word", {
		kind: "standalone",
		standaloneRunner: "codex",
		standaloneModel: CODEX_MODEL,
		standaloneEffort: "high",
	});
	await startSteps(pair, wf, [standalone]);
	await waitDone(pair, wf, [standalone], "C5 never: the standalone step", 90_000);
	await settle();
	const standaloneRuns = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C5 never standalone"));
	same(standaloneRuns.map((c) => c.as), ["codex"], "C5 never: the standalone step runs on codex");
	same(handoffsIn(standaloneRuns[0].text), 0, "C5 never: a standalone step carries no handoff");

	const judged = await addStep(pair, wf, "QA-CA-C5 never judged: answer in one word [[QA-FAKE id=c5-judged hold]]", {
		acceptanceCriteria: "QA-CA-C5 never the answer is a word [[QA-JUDGE id=c5-judged reject=1]]",
		maxRetries: 1,
		retryIntervalSeconds: 1,
	});
	await startSteps(pair, wf, [judged]);
	await waitHeld(pair, "c5-judged", "C5 never: the judged step");
	release(pair, "c5-judged");
	await waitDone(pair, wf, [judged], "C5 never: the judged step ends", 120_000);
	await settle();
	const judgedRuns = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C5 never judged") && c.kind === "task");
	same(handoffsIn(judgedRuns[0].text), 1, "C5 never: the first run of the first agent step carries the handoff once");
	const judges = callsOf(pair, wf, "judge");
	check(judges.length >= 2, `C5 never: the judge ran twice: ${judges.length}`);
	for (const judge of judges) same(handoffsIn(judge.text), 0, "C5 never: a judge carries no handoff");
	for (const run of judgedRuns.slice(1)) same(handoffsIn(run.text), 0, "C5 never: the retry carries no handoff again");
}

/** A recovery never carries it either: the recovery run has none, and the relaunched run has none (it was delivered). */
async function c5Recovery(pair) {
	const wf = await finishedClaude(pair, "c5-recovery");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, "C5 recovery: the change at rest is applied");
	const failing = await addStep(pair, wf, "QA-CA-C5 recovery failing: answer in one word [[QA-FAKE id=c5-recovery hold]]", {
		acceptanceCriteria: "QA-CA-C5 recovery the answer is a word [[QA-JUDGE id=c5-recovery reject=1]]",
		recoverOnFailure: true,
		maxRecoveries: 1,
	});
	await startSteps(pair, wf, [failing]);
	await waitHeld(pair, "c5-recovery", "C5 recovery: the first run");
	release(pair, "c5-recovery");
	await waitStep(pair, wf, failing, ["failed"], "C5 recovery: the step is rejected", 120_000);
	await waitWorkflow(pair, wf, ["recovering"], "C5 recovery: its recovery runs", 90_000);
	await waitHeld(pair, "c5-recovery", "C5 recovery: the recovery");
	release(pair, "c5-recovery");
	await waitDone(pair, wf, [failing], "C5 recovery: the relaunched step", 120_000);
	await settle();
	const recoveries = callsOf(pair, wf, "recovery");
	same(recoveries.map((c) => c.as), ["codex"], "C5 recovery: the recovery runs once, on codex");
	same(handoffsIn(recoveries[0].text), 0, "C5 recovery: the recovery carries no handoff");
	const firstRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C5 recovery failing") && c.kind === "task");
	same(handoffsIn(firstRun.text), 1, "C5 recovery: the step's first run on codex carries the handoff once");
	const relaunched = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C5 recovery failing") && c.kind === "task");
	for (const run of relaunched.slice(1)) same(handoffsIn(run.text), 0, "C5 recovery: the relaunched run carries it no more: it was delivered");
}

/** The handoff is marked delivered only when the broker accepts the run: a broker that is down or refuses keeps it owed. */
async function c5Broker(pair, mode) {
	const wf = await finishedClaude(pair, `c5-${mode}`);
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C5 ${mode}: the change at rest is applied`);
	const next = await addStep(pair, wf, `QA-CA-C5 ${mode} next: answer in one word`);
	if (mode === "down") await pair.stopBroker();
	if (mode === "refuses") pair.setMode("error");
	await startSteps(pair, wf, [next]);
	await settle(4000);
	same(callsOf(pair, wf).filter((c) => c.as === "codex").length, 0, `C5 ${mode}: nothing reached codex while the broker did not take the run`);
	// A refused start fails the step, as on main (runner.ts: a refused dispatch is completed as failed, with its reason).
	const refused = await stepOf(pair, wf, next);
	same(refused.status, "failed", `C5 ${mode}: a refused start FAILS the step`);
	check(String(refused.error ?? "").includes(mode === "refuses" ? "hook answered 500" : "hook unreachable"), `C5 ${mode}: the step says why it was refused: ${short(refused.error)}`);
	if (mode === "down") {
		pair.startBroker();
		await pair.waitBroker();
	}
	if (mode === "refuses") pair.setMode("normal");
	// The operator reopens the failed step and starts it again, once the broker takes runs.
	await startAgain(pair, wf, next);
	await waitDone(pair, wf, [next], `C5 ${mode}: the step runs once the broker takes it`, 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes(`QA-CA-C5 ${mode} next`) && c.as === "codex");
	same(runs.length, 1, `C5 ${mode}: the step's run is accepted once`);
	same(handoffsIn(runs[0].text), 1, `C5 ${mode}: the accepted run carries the handoff once`);
	const again = await addStep(pair, wf, `QA-CA-C5 ${mode} after: answer in one word`);
	await startSteps(pair, wf, [again]);
	await waitDone(pair, wf, [again], `C5 ${mode}: the step after`);
	await settle();
	const afterRuns = callsOf(pair, wf).filter((c) => c.text.includes(`QA-CA-C5 ${mode} after`));
	same(handoffsIn(afterRuns[0].text), 0, `C5 ${mode}: the next run after an accepted one has no handoff`);
}

/** Starts a step again as the operator does: a failed step is reopened first; a pending one is started. */
async function startAgain(pair, wf, stepId) {
	const step = await stepOf(pair, wf, stepId);
	if (step.status === "failed") {
		const reopened = await pair.api("POST", `/api/workflows/${wf.id}/steps/${stepId}/reopen`, {});
		check(reopened.status === 200, `reopen the step: HTTP ${reopened.status} ${short(reopened.json)}`);
	}
	if ((await stepOf(pair, wf, stepId)).status === "pending") {
		const started = await startSteps(pair, wf, [stepId]);
		check(started.status === 200, `start the step again: HTTP ${started.status} ${short(started.json)}`);
	}
}

/** A quota deferral: the launch waits with no run, the handoff is still owed, and the first accepted run carries it. */
async function c5Quota(pair) {
	const wf = await finishedClaude(pair, "c5-quota");
	pair.setUsage("codex", 99);
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, "C5 quota: the change at rest is applied");
	const next = await addStep(pair, wf, "QA-CA-C5 quota next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitWorkflow(pair, wf, ["quota_wait"], "C5 quota: the launch waits for codex's quota", 60_000);
	await settle(2000);
	same(callsOf(pair, wf).filter((c) => c.as === "codex").length, 0, "C5 quota: the deferred launch does not run");
	pair.setUsage("codex", 10);
	const recheck = await pair.api("POST", `/api/workflows/${wf.id}/quota-wait/recheck`, {});
	check(recheck.status === 200, `C5 quota: recheck: HTTP ${recheck.status} ${short(recheck.json)}`);
	await waitDone(pair, wf, [next], "C5 quota: the step after the wait", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C5 quota next") && c.as === "codex");
	same(runs.length, 1, "C5 quota: the step runs once after the wait");
	same(handoffsIn(runs[0].text), 1, "C5 quota: the first accepted run carries the handoff once");
}

/** A hub killed before the broker accepts the run: the handoff is not marked delivered, so the next run carries it. */
async function c5Killed(pair) {
	const wf = await finishedClaude(pair, "c5-killed");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, "C5 killed: the change at rest is applied");
	const next = await addStep(pair, wf, "QA-CA-C5 killed next: answer in one word");
	pair.setMode("hold");
	// The start is not awaited: its answer may only come once the step has failed. The kill goes by the broker's mark: the
	// broker has taken the run (it holds the request), and the hub has not yet been told that the run was refused.
	const started = startSteps(pair, wf, [next]).catch((err) => err);
	await until("C5 killed: the broker holds the run", async () => (pair.marks("held") > 0 ? true : null), 60_000, 100);
	const before = fs.readFileSync(pair.logFiles.hub, "utf8");
	check(!before.split("\n").some((line) => line.includes(`step ${next} `) && line.includes("unreachable")), "C5 killed: the hub has no unreachable line for the step before the kill");
	check((await stepOf(pair, wf, next)).status !== "failed", "C5 killed: the step has not failed before the kill");
	await pair.killHub();
	void started;
	pair.setMode("normal");
	await pair.startHub();
	await pair.waitHub();
	await settle(3000);
	await startAgain(pair, wf, next);
	await waitDone(pair, wf, [next], "C5 killed: the step after the restart", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C5 killed next") && c.as === "codex");
	same(runs.length, 1, "C5 killed: the accepted run is the only one");
	same(handoffsIn(runs[0].text), 1, "C5 killed: the handoff is in that run, once");
}

/**
 * A run that gives back no session owes the handoff again: the next run carries it, and the one after resumes. Codex's
 * adapter refuses a turn with no thread id, so the run that gives back none is a claude run (its answer has no session).
 */
async function c5NoSession(pair) {
	const wf = await finishedClaude(pair, "c5-nosession", "codex");
	const patched = await patchAgent(pair, wf, { runner: "claude" });
	check(patched.json?.applied === true, `C5 no session: the change at rest to claude is applied: ${short(patched.json)}`);
	const a = await addStep(pair, wf, "QA-CA-C5 nosession a: answer in one word [[QA-FAKE id=c5-a nosession]]");
	await startSteps(pair, wf, [a]);
	await waitDone(pair, wf, [a], "C5 no session: a");
	await settle();
	const runA = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C5 nosession a"));
	same(runA.as, "claude", "C5 no session: a ran on claude");
	same(handoffsIn(runA.text), 1, "C5 no session: a carries the handoff");
	const b = await addStep(pair, wf, "QA-CA-C5 nosession b: answer in one word");
	await startSteps(pair, wf, [b]);
	await waitDone(pair, wf, [b], "C5 no session: b");
	await settle();
	const runB = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C5 nosession b"));
	same(handoffsIn(runB.text), 1, "C5 no session: b carries the handoff again, since a gave back no session");
	const c = await addStep(pair, wf, "QA-CA-C5 nosession c: answer in one word");
	await startSteps(pair, wf, [c]);
	await waitDone(pair, wf, [c], "C5 no session: c");
	await settle();
	const runC = callsOf(pair, wf).find((x) => x.text.includes("QA-CA-C5 nosession c"));
	same(handoffsIn(runC.text), 0, "C5 no session: c has no handoff: b gave a session");
	check(runC.resume !== null && runC.resume === runB.session, "C5 no session: c resumes b's session");
}

// --- C6 ----------------------------------------------------------------------------------------------------

/** A quota wait of the first attempt: the change ends it, and the attempt runs once on the new agent. */
async function c6First(pair) {
	const wf = await createWorkflow(pair, "c6-first");
	pair.setUsage("claude", 99);
	const step = await addStep(pair, wf, "QA-CA-C6 first attempt: answer in one word");
	await startSteps(pair, wf, [step]);
	await waitWorkflow(pair, wf, ["quota_wait"], "C6 first: the first attempt waits for claude's quota", 60_000);
	await settle(2000);
	same(callsOf(pair, wf).length, 0, "C6 first: nothing ran during the wait");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C6 first: the change ends the wait: ${short(patched.json)}`);
	await waitDone(pair, wf, [step], "C6 first: the attempt after the change", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 first attempt"));
	same(runs.map((c) => c.as), ["codex"], "C6 first: the attempt runs once, on codex");
	check(runs[0].resume === null, "C6 first: a new conversation");
	pair.setUsage("claude", 10);
}

/**
 * A retry held by a quota wait: the first attempt's judge rejects it, so its retry is set for later; claude's quota
 * goes over before the retry launches; the change ends the wait, and the retry runs once on the new agent, in a new
 * conversation (the first attempt ran on claude once).
 */
async function c6Retry(pair) {
	const wf = await createWorkflow(pair, "c6-retry");
	const step = await addStep(pair, wf, "QA-CA-C6 retried answer [[QA-FAKE id=c6-retry]]", {
		acceptanceCriteria: "QA-CA-C6 the answer is a word [[QA-JUDGE id=c6-retry reject=1]]",
		maxRetries: 1,
		retryIntervalSeconds: 6,
	});
	await startSteps(pair, wf, [step]);
	await until("C6 retry: the first attempt is rejected and its retry is set", async () => {
		const s = await stepOf(pair, wf, step);
		return s.retryAt && s.retryCount === 1 ? s : null;
	}, 60_000);
	pair.setUsage("claude", 99);
	await waitWorkflow(pair, wf, ["quota_wait"], "C6 retry: the retry waits for claude's quota", 60_000);
	await settle(2000);
	same(callsOf(pair, wf).filter((c) => c.as === "claude" && c.kind === "task").length, 1, "C6 retry: the retry has not run on claude");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C6 retry: the change ends the wait: ${short(patched.json)}`);
	await waitDone(pair, wf, [step], "C6 retry: the retry on codex", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 retried answer") && c.kind === "task");
	same(runs.map((c) => c.as), ["claude", "codex"], "C6 retry: the first attempt on claude, the retry once on codex");
	check(runs[1].resume === null, "C6 retry: the retry is in a new conversation");
}

/** A judge held by a quota wait: the change ends the wait, and the judge runs on the new agent in its own session. */
async function c6Judge(pair) {
	const wf = await createWorkflow(pair, "c6-judge");
	const step = await addStep(pair, wf, "QA-CA-C6 judged answer [[QA-FAKE id=c6-judge hold]]", {
		acceptanceCriteria: "QA-CA-C6 the answer is a word [[QA-JUDGE id=c6-judge reject=0]]",
	});
	await startSteps(pair, wf, [step]);
	await waitHeld(pair, "c6-judge", "C6 judge: the task");
	pair.setUsage("claude", 99);
	await settle(2000);
	release(pair, "c6-judge");
	await waitWorkflow(pair, wf, ["quota_wait"], "C6 judge: the judge waits for claude's quota", 60_000);
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C6 judge: the change ends the wait: ${short(patched.json)}`);
	await waitDone(pair, wf, [step], "C6 judge: the judge on codex", 120_000);
	await settle();
	same(callsOf(pair, wf).filter((c) => c.as === "claude" && c.kind === "task").length, 1, "C6 judge: the task ran once, on claude");
	const judges = callsOf(pair, wf, "judge");
	same(judges.map((c) => c.as), ["codex"], "C6 judge: the judge ran once, on codex");
	// A session of its own, which has seen nothing: its prompt has the step's task, the saved result and the criterion (B2).
	const [judge] = judges;
	same(judge.resume, null, "C6 judge: the judge runs in a session of its own");
	const input = inputOf(judge.text);
	check(input.includes("a step that ran in another session, so you have not seen it"), "C6 judge: its prompt says that it has not seen the step");
	check(input.includes("QA-CA-C6 judged answer"), "C6 judge: its prompt has the step's task");
	check(input.includes("----- BEGIN STEP RESULT -----\nQA-OK c6-judge\n----- END STEP RESULT -----"), "C6 judge: its prompt has the saved result");
	check(input.includes("QA-CA-C6 the answer is a word"), "C6 judge: its prompt has the criterion");
	same(handoffsIn(judge.text), 0, "C6 judge: a judge carries no handoff");
	pair.setUsage("claude", 10);
	// The judge's session is not the workflow's conversation: the next step starts one, with the handoff.
	const next = await addStep(pair, wf, "QA-CA-C6 judge next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C6 judge: the next step");
	const run = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C6 judge next: answer"));
	same([run.as, run.resume, handoffsIn(run.text)], ["codex", null, 1], "C6 judge: the next step starts codex's conversation, with the handoff");
}

/**
 * A recovery held by a quota wait: claude goes over its limit while its judge runs, the judge rejects the step for good, and
 * the recovery is the launch that waits (a run that fails by itself starts no recovery, docs/failure-recovery.md). The change
 * ends the wait: the recovery runs once with the recovery's agent (the workflow's, so the new one), and the step that it
 * relaunches runs once on the new agent.
 */
async function c6Recovery(pair) {
	const wf = await createWorkflow(pair, "c6-recovery");
	const step = await addStep(pair, wf, "QA-CA-C6 recovered answer [[QA-FAKE id=c6-recovery]]", {
		acceptanceCriteria: "QA-CA-C6 the answer is a word [[QA-JUDGE id=c6-recovery reject=1 hold]]",
		recoverOnFailure: true,
		maxRecoveries: 1,
	});
	await startSteps(pair, wf, [step]);
	await waitHeld(pair, "c6-recovery", "C6 recovery: the judge");
	pair.setUsage("claude", 99);
	await settle(2000);
	release(pair, "c6-recovery");
	const waiting = await waitWorkflow(pair, wf, ["quota_wait"], "C6 recovery: the recovery waits for claude's quota", 60_000);
	same(waiting.quotaWait?.operation?.kind ?? null, "recovery", `C6 recovery: what waits is the recovery: ${short(waiting.quotaWait)}`);
	same((await stepOf(pair, wf, step)).status, "failed", "C6 recovery: the step has failed for good");
	same(callsOf(pair, wf, "judge").map((c) => c.as), ["claude"], "C6 recovery: its judge ran on claude");
	same(callsOf(pair, wf, "recovery").length, 0, "C6 recovery: the recovery has not run");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C6 recovery: the change ends the wait: ${short(patched.json)}`);
	await waitDone(pair, wf, [step], "C6 recovery: the relaunched step", 150_000);
	await settle();
	same(callsOf(pair, wf, "recovery").map((c) => c.as), ["codex"], "C6 recovery: the recovery ran once, on the new agent");
	same(callsOf(pair, wf).map((c) => c.as), ["claude", "codex"], "C6 recovery: the step ran on claude, then once on codex after its recovery");
	pair.setUsage("claude", 10);
}

/** The new agent is over its own limit: the change is applied, and what was waiting waits again, as any launch; then it runs once. */
async function c6Both(pair) {
	const wf = await createWorkflow(pair, "c6-both");
	pair.setUsage("claude", 99);
	pair.setUsage("codex", 99);
	const step = await addStep(pair, wf, "QA-CA-C6 both limits: answer in one word");
	await startSteps(pair, wf, [step]);
	await waitWorkflow(pair, wf, ["quota_wait"], "C6 both: the first attempt waits for claude's quota", 60_000);
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C6 both: the change is applied: ${short(patched.json)}`);
	const again = await until("C6 both: a new wait, for codex's quota", async () => {
		const { workflow } = await detailOf(pair, wf);
		return workflow.status === "quota_wait" && workflow.harness === "codex" && JSON.stringify(workflow.quotaWait ?? "").includes("codex") ? workflow : null;
	}, 60_000);
	check(again, "C6 both: an ordinary new wait");
	await settle(2000);
	same(callsOf(pair, wf).length, 0, "C6 both: nothing ran while both are over their limits");
	pair.setUsage("codex", 10);
	const recheck = await pair.api("POST", `/api/workflows/${wf.id}/quota-wait/recheck`, {});
	check(recheck.status === 200, `C6 both: recheck: HTTP ${recheck.status} ${short(recheck.json)}`);
	await waitDone(pair, wf, [step], "C6 both: the attempt on codex", 120_000);
	await settle();
	same(callsOf(pair, wf).map((c) => c.as), ["codex"], "C6 both: the attempt runs once, on codex");
	pair.setUsage("claude", 10);
}

/** A workflow the operator paused stays paused through a change, and runs what it holds on the new agent when resumed. */
async function c6Paused(pair) {
	const wf = await createWorkflow(pair, "c6-paused");
	const first = await addStep(pair, wf, "QA-CA-C6 paused first [[QA-FAKE id=c6-paused hold]]");
	const held = await addStep(pair, wf, "QA-CA-C6 paused held: answer in one word");
	// Both are started: the workflow goes on to the second one after the first, unless the operator paused it meanwhile.
	await startSteps(pair, wf, [first, held]);
	await waitHeld(pair, "c6-paused", "C6 paused: the step");
	const paused = await pair.api("POST", `/api/workflows/${wf.id}/pause`, {});
	check(paused.status === 200, `C6 paused: pause while the step runs: HTTP ${paused.status} ${short(paused.json)}`);
	release(pair, "c6-paused");
	await waitWorkflow(pair, wf, ["paused"], "C6 paused: the workflow is paused", 60_000);
	await waitStep(pair, wf, first, ["done"], "C6 paused: the step ends under the pause");
	await settle(2000);
	same(callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 paused held")).length, 0, "C6 paused: the held step did not launch");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C6 paused: the change at rest is applied: ${short(patched.json)}`);
	const still = await detailOf(pair, wf);
	check(still.workflow.status === "paused", `C6 paused: stays paused after the change: ${still.workflow.status}`);
	await settle(2000);
	same(callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 paused held")).length, 0, "C6 paused: still nothing ran while paused");
	// Resume takes the selection the page sends with it: the held step is ticked, so the workflow goes on to it.
	const resumed = await pair.api("POST", `/api/workflows/${wf.id}/resume`, { stepIds: [held] });
	check(resumed.status === 200, `C6 paused: resume: HTTP ${resumed.status} ${short(resumed.json)}`);
	await waitDone(pair, wf, [held], "C6 paused: the held step on the new agent", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 paused held"));
	same(runs.map((c) => c.as), ["codex"], "C6 paused: the held step runs once, on the new agent");
}

/** A paused Target: its planner's next step is held; a change is applied at once; the release launches it on the new agent. */
async function c6Target(pair) {
	const created = await pair.api("POST", "/api/targets", { name: "QA-CA-C6 target", status: "active" });
	check(created.status === 201 && created.json?.target?.id, `create the Target: HTTP ${created.status} ${short(created.json)}`);
	const targetId = created.json.target.id;
	const wf = await createWorkflow(pair, "c6-target");
	const linked = await pair.api("PUT", `/api/targets/${targetId}/planner`, { workflowId: wf.id });
	check(linked.status === 200, `link the planner: HTTP ${linked.status} ${short(linked.json)}`);
	const first = await addStep(pair, wf, "QA-CA-C6 target first [[QA-FAKE id=c6-target hold]]");
	const second = await addStep(pair, wf, "QA-CA-C6 target second: answer in one word");
	await startSteps(pair, wf, [first, second]);
	await waitHeld(pair, "c6-target", "C6 target: the planner's step");
	const paused = await pair.api("POST", `/api/targets/${targetId}/pause`, {});
	check(paused.status === 200 && paused.json?.paused === true, `pause the Target: HTTP ${paused.status} ${short(paused.json)}`);
	release(pair, "c6-target");
	await waitStep(pair, wf, first, ["done"], "C6 target: the step ends under the pause");
	await settle(3000);
	same(callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 target second")).length, 0, "C6 target: the held step did not launch under the pause");
	const patched = await patchAgent(pair, wf, CODEX);
	check(patched.json?.applied === true, `C6 target: the change at rest under a paused Target: ${short(patched.json)}`);
	const target = await pair.api("GET", `/api/targets/${targetId}`);
	same(target.json?.target?.pause?.state ?? null, "paused", "C6 target: the Target stays paused");
	await settle(2000);
	same(callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 target second")).length, 0, "C6 target: still nothing ran while the Target is paused");
	const resumed = await pair.api("POST", `/api/targets/${targetId}/resume`, {});
	check(resumed.status === 200, `resume the Target: HTTP ${resumed.status} ${short(resumed.json)}`);
	await waitDone(pair, wf, [second], "C6 target: the held step after the resume", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C6 target second"));
	same(runs.map((c) => c.as), ["codex"], "C6 target: the held step runs once, on the new agent, after the resume");
}

export const CASES_B = {
	// Each check has a pair of its own: a quota or a pause one check leaves behind must not reach the next one.
	c5: async (ctx) => {
		await ctx.isolated("standalone steps, judges and recoveries never carry it", c5Never);
		await ctx.isolated("a recovery never carries it; the relaunched run does not repeat it", c5Recovery);
		await ctx.isolated("a broker that is down keeps it owed", (pair) => c5Broker(pair, "down"));
		await ctx.isolated("a broker that refuses keeps it owed", (pair) => c5Broker(pair, "refuses"));
		await ctx.isolated("a quota deferral keeps it owed", c5Quota);
		await ctx.isolated("a hub killed before the broker accepts keeps it owed", c5Killed);
		await ctx.isolated("a run that gives back no session owes it again", c5NoSession);
	},
	c6: async (ctx) => {
		await ctx.isolated("a quota wait of the first attempt ends and runs once on the new agent", c6First);
		await ctx.isolated("a quota wait of a retry ends and runs once on the new agent", c6Retry);
		await ctx.isolated("a quota wait of a judge ends and the judge runs once on the new agent", c6Judge);
		await ctx.isolated("a quota wait of a recovery ends and the recovery runs once on the new agent", c6Recovery);
		await ctx.isolated("a new agent that is over its own limit is an ordinary new wait, and the held launch runs once after it", c6Both);
		await ctx.isolated("a workflow the operator paused stays paused and runs its held step on the new agent when resumed", c6Paused);
		await ctx.isolated("a paused Target stays paused and runs its held step on the new agent when resumed", c6Target);
	},
};

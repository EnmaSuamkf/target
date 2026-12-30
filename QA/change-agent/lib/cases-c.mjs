/**
 * Cases C7 to C11 of the change-agent QA: the retry of a failed step with another agent (only this step, from here on,
 * and the refusals), the Failure recovery's own agent, the back-and-again chain of agents, and who ran what. Each check
 * reads what the fake CLIs recorded, the hub's answers and its database; nothing is taken from the QA's own memory.
 */
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import { check, same, short, until } from "./check.mjs";
import { CLAUDE, CODEX, addStep, attemptOf, callsOf, calls, createWorkflow, detailOf, inputOf, makePipeline, patchAgent, recordOf, release, settle, snapshotOf, startSteps, stepOf, textOf, waitDone, waitHeld, waitStep, waitWorkflow } from "./flow.mjs";
import { CODEX_MODEL } from "./stack.mjs";

/** The handoff's note (handoff.ts, part 2) and the failed attempt's delimiters (failed-attempt.ts). */
const NOTE = "worked on this workflow before this conversation.";
const ATTEMPT_BEGIN = "----- BEGIN FAILED ATTEMPT: ANSWER -----";
const handoffsIn = (text) => inputOf(text).split(NOTE).length - 1;
const attemptsIn = (text) => inputOf(text).split(ATTEMPT_BEGIN).length - 1;
const countIn = (text, needle) => inputOf(text).split(needle).length - 1;
/** The fake runs of a pair made after a point of its record. */
const since = (pair, count) => calls(pair).slice(count);

/** A workflow with one finished step on claude (its session known), then a failed step that a judge rejects for good. */
async function failedClaudeStep(pair, label, { criteriaRejects = 1, runner = "claude" } = {}) {
	const wf = await createWorkflow(pair, label);
	const earlier = await addStep(pair, wf, `QA-CA-${label} earlier: answer in one word`);
	await startSteps(pair, wf, [earlier]);
	await waitDone(pair, wf, [earlier], `${label} the earlier step`);
	const failed = await addStep(pair, wf, `QA-CA-${label} failed answer [[QA-FAKE id=${label}]]`, {
		acceptanceCriteria: `QA-CA-${label} the answer is a word [[QA-JUDGE id=${label} reject=${criteriaRejects}]]`,
		maxRetries: 0,
	});
	await startSteps(pair, wf, [failed]);
	await waitStep(pair, wf, failed, ["failed"], `${label} the step is rejected for good`, 120_000);
	return { wf, earlier, failed };
}

// --- C7: retry only this step ---------------------------------------------------------------------------------

/**
 * scope "step": the failed agent step is reopened as a standalone step on the chosen agent, runs once with the failed
 * attempt in its prompt, the workflow keeps its agent and conversation, and the next agent step resumes the first
 * agent's session and gets the output once.
 */
async function c7Step(pair) {
	const { wf, failed } = await failedClaudeStep(pair, "c7-step");
	const earlierRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c7-step earlier"));
	const claudeSession = earlierRun.session;
	const retried = await pair.api("POST", `/api/workflows/${wf.id}/steps/${failed}/retry-agent`, { scope: "step", runner: "codex", model: CODEX_MODEL, effort: "high" });
	check(retried.status === 200, `retry only this step: HTTP ${retried.status} ${short(retried.json)}`);
	await waitDone(pair, wf, [failed], "C7 step: the retried step", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-c7-step failed answer"));
	same(runs.map((c) => c.as), ["claude", "codex"], "C7 step: the failed attempt on claude, then one run on codex");
	const retry = runs[1];
	check(retry.resume === null, "C7 step: the standalone retry runs in its own session");
	same(retry.model, CODEX_MODEL, "C7 step: the chosen model");
	same(retry.effort, "high", "C7 step: the chosen level");
	const attempt = attemptOf(retry.text);
	same(attempt.count, 1, "C7 step: the failed attempt is in the prompt once");
	same(attempt.agent, "claude", "C7 step: the attempt names claude as the agent that made it");
	same(attempt.answer, "QA-OK c7-step", "C7 step: the attempt's ANSWER is the failed run's answer");
	same(attempt.reason, "rejected by the judge after 0 retry(ies): QA fake judge rejects run 1", "C7 step: the attempt's REASON is the judge's words");
	const back = await detailOf(pair, wf);
	check(back.workflow.harness === "claude", `C7 step: the workflow keeps its agent: ${back.workflow.harness}`);

	const next = await addStep(pair, wf, "QA-CA-c7-step next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C7 step: the next agent step");
	await settle();
	const nextRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c7-step next"));
	same(nextRun.as, "claude", "C7 step: the next agent step runs on the workflow's agent");
	same(nextRun.resume, claudeSession, "C7 step: it resumes the first agent's session");
	same(countIn(nextRun.text, "QA-OK c7-step"), 1, "C7 step: the output of the retried step is given once");
}

/** A failed standalone step: the same scope, with the same rules, on a standalone step. */
async function c7Standalone(pair) {
	const wf = await createWorkflow(pair, "c7-standalone");
	const earlier = await addStep(pair, wf, "QA-CA-c7-sa earlier: answer in one word");
	await startSteps(pair, wf, [earlier]);
	await waitDone(pair, wf, [earlier], "C7 standalone: the earlier step");
	const standalone = await addStep(pair, wf, "QA-CA-c7-sa standalone answer [[QA-FAKE id=c7-sa]]", {
		kind: "standalone",
		standaloneRunner: "claude",
		acceptanceCriteria: "QA-CA-c7-sa the answer is a word [[QA-JUDGE id=c7-sa reject=1]]",
		maxRetries: 0,
	});
	await startSteps(pair, wf, [standalone]);
	await waitStep(pair, wf, standalone, ["failed"], "C7 standalone: rejected for good", 120_000);
	const retried = await pair.api("POST", `/api/workflows/${wf.id}/steps/${standalone}/retry-agent`, { scope: "step", runner: "codex", model: CODEX_MODEL, effort: "high" });
	check(retried.status === 200, `C7 standalone: retry: HTTP ${retried.status} ${short(retried.json)}`);
	await waitDone(pair, wf, [standalone], "C7 standalone: the retried step", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-c7-sa standalone answer"));
	same(runs.map((c) => c.as), ["claude", "codex"], "C7 standalone: the failed run on claude, then one run on codex");
	const retry = runs[1];
	check(retry.resume === null, "C7 standalone: the standalone retry runs in its own session");
	same(retry.model, CODEX_MODEL, "C7 standalone: the chosen model");
	same(retry.effort, "high", "C7 standalone: the chosen level");
	const attempt = attemptOf(retry.text);
	same(attempt.count, 1, "C7 standalone: the failed attempt is in the prompt once");
	same(attempt.agent, "claude", "C7 standalone: the attempt names claude as the agent that made it");
	same(attempt.answer, "QA-OK c7-sa", "C7 standalone: the attempt's ANSWER is the failed run's answer");
	same(attempt.reason, "rejected by the judge after 0 retry(ies): QA fake judge rejects run 1", "C7 standalone: the attempt's REASON is the judge's words");
	const step = await stepOf(pair, wf, standalone);
	same(step.standaloneRunner, "codex", "C7 standalone: the step is standalone on the chosen agent");
	check(step.kind === "standalone", "C7 standalone: the step is standalone");
	const { workflow } = await detailOf(pair, wf);
	same(workflow.harness, "claude", "C7 standalone: the workflow keeps its agent");

	// The next agent step resumes the workflow's session (the earlier step's claude session) and gets the output once.
	const earlierRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c7-sa earlier"));
	const next = await addStep(pair, wf, "QA-CA-c7-sa next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C7 standalone: the next agent step");
	await settle();
	const nextRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c7-sa next"));
	same(nextRun.as, "claude", "C7 standalone: the next agent step runs on the workflow's agent");
	same(nextRun.resume, earlierRun.session, "C7 standalone: it resumes the workflow's session");
	same(countIn(nextRun.text, "QA-OK c7-sa"), 1, "C7 standalone: the output of the retried step is given once");
}

/** A command step has no agent of its own: scope "step" is a 400 that names scope "workflow", and nothing changes. */
async function c7Command(pair) {
	const pipeline = await makePipeline(pair, "qa-ca-c7-fail", "name: qa-ca-c7-fail\ndescription: \"QA fails on purpose.\"\nsteps:\n  - name: Fail\n    run: exit 3\n");
	const wf = await createWorkflow(pair, "c7-command");
	const command = await addStep(pair, wf, "QA-CA-c7-command pipeline", { kind: "command", pipelineId: pipeline.id });
	await startSteps(pair, wf, [command]);
	await waitStep(pair, wf, command, ["failed"], "C7 command: the pipeline fails", 120_000);
	const before = await detailOf(pair, wf);
	const beforeStep = JSON.stringify(await stepOf(pair, wf, command));
	const res = await pair.api("POST", `/api/workflows/${wf.id}/steps/${command}/retry-agent`, { scope: "step", runner: "codex", model: null, effort: null });
	check(res.status === 400, `C7 command: scope step is refused: HTTP ${res.status} ${short(res.json)}`);
	// The text the refusal must have, written here: it says that a command step is retried with scope "workflow".
	const said = String(res.json?.message ?? res.json?.error ?? "");
	check(said.includes('a command step has no agent of its own to retry with: retry it with scope "workflow"'), `C7 command: the answer names scope "workflow": ${short(said)}`);
	const after = await detailOf(pair, wf);
	same(JSON.stringify(await stepOf(pair, wf, command)), beforeStep, "C7 command: the step's whole record is unchanged, and it stays failed");
	same(after.workflow.harness, before.workflow.harness, "C7 command: the workflow keeps its agent");
	same(after.workflow.agentChange, before.workflow.agentChange, "C7 command: nothing is pending");
	same(callsOf(pair, wf).filter((c) => c.as === "codex").length, 0, "C7 command: nothing ran on codex");
}

// --- C8: retry from here on -----------------------------------------------------------------------------------

/**
 * scope "workflow": the change applies at once, the failed step runs on the new agent with the handoff and the failed
 * attempt in one prompt, and the following steps go on in that session.
 */
async function c8Workflow(pair) {
	const { wf, failed } = await failedClaudeStep(pair, "c8-workflow", { criteriaRejects: 1 });
	const retried = await pair.api("POST", `/api/workflows/${wf.id}/steps/${failed}/retry-agent`, { scope: "workflow", runner: "codex", model: CODEX_MODEL, effort: "high" });
	check(retried.status === 200 && retried.json?.applied === true, `C8 workflow: HTTP ${retried.status} ${short(retried.json)}`);
	same(retried.json.workflow.harness, "codex", "C8 workflow: the workflow changes at once");
	await waitDone(pair, wf, [failed], "C8 workflow: the step on codex", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-c8-workflow failed answer") && c.kind === "task");
	same(runs.map((c) => c.as), ["claude", "codex"], "C8 workflow: the failed attempt on claude, the run on codex");
	const run = runs[1];
	check(run.resume === null, "C8 workflow: a new conversation");
	same(handoffsIn(run.text), 1, "C8 workflow: the handoff is in the prompt once");
	const attempt = attemptOf(run.text);
	same(attempt.count, 1, "C8 workflow: the failed attempt is in the same prompt once");
	same(attempt.agent, "claude", "C8 workflow: the attempt names claude as the agent that made it");
	same(attempt.answer, "QA-OK c8-workflow", "C8 workflow: the attempt's ANSWER is the failed run's answer");
	same(attempt.reason, "rejected by the judge after 0 retry(ies): QA fake judge rejects run 1", "C8 workflow: the attempt's REASON is the judge's words");
	const handoffAt = inputOf(run.text).indexOf(NOTE);
	const attemptAt = inputOf(run.text).indexOf(ATTEMPT_BEGIN);
	check(handoffAt < attemptAt, "C8 workflow: the handoff comes before the failed attempt");

	const next = await addStep(pair, wf, "QA-CA-c8-workflow next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C8 workflow: the following step");
	await settle();
	const nextRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c8-workflow next"));
	same(nextRun.as, "codex", "C8 workflow: the following step runs on codex");
	same(nextRun.resume, run.session, "C8 workflow: it goes on in the session of the retried step");
	same(handoffsIn(nextRun.text), 0, "C8 workflow: the following step has no handoff");
}

/**
 * The agents the hub allows, written here and not taken from an answer: the five ids, in the order the hub lists them.
 * They are the words a refusal must name when it says what is allowed.
 */
export const AGENT_IDS = "claude, free-code, cursor, copilot, codex";
/** The levels codex has (effort.ts): a refusal of another level names them. */
export const CODEX_LEVELS = "low, medium, high, xhigh, max";

/**
 * The refusals of a retry of a FAILED step (B4), each with both scopes. `must` are the texts the refusal has, written here;
 * `exact` is the one answer that is main's own text (a malformed model id, kept as it was). A refused retry changes nothing:
 * the workflow, its hook and the step's whole record are as they were before the call.
 */
export const RETRY_REFUSALS = [
	{ name: "an unknown agent", body: { runner: "nope", model: null, effort: null }, must: ["invalid runner", AGENT_IDS] },
	{ name: "a missing agent", body: { model: null, effort: null }, must: ["runner is required", AGENT_IDS] },
	{ name: "an agent that is not installed", body: { runner: "free-code", model: null, effort: null }, must: ["is not installed", "install it", "docker"] },
	{ name: "a model that is not enabled", body: { runner: "codex", model: "not-a-model", effort: null }, must: ["is not enabled", "Settings > Agent models"] },
	{ name: "a malformed model id", body: { runner: "codex", model: "bad model!", effort: null }, exact: "invalid model id" },
	{ name: "a level the agent does not have", body: { runner: "codex", model: CODEX_MODEL, effort: "turbo" }, must: [`allowed: ${CODEX_LEVELS}`] },
	{ name: "a level that is not a string", body: { runner: "codex", model: CODEX_MODEL, effort: 3 }, must: ["expected a level string"] },
	{ name: "a model that is not a string", body: { runner: "codex", model: 5, effort: null }, must: ["expected a model id string"] },
];

/** Checks one refusal's answer: its status, its texts and, when given, its exact error. */
function refusalText(res, row, what) {
	check(res.status === 400, `${what}: HTTP ${res.status} ${short(res.json)}`);
	const said = textOf(res);
	for (const part of row.must ?? []) check(said.includes(part), `${what}: the refusal says ${JSON.stringify(part)}: ${short(said)}`);
	if (row.exact !== undefined) same(res.json?.error, row.exact, `${what}: main's own text`);
}

/** A refused retry (B4) of a failed step changes nothing and says what is allowed, with both scopes. */
async function c8Invalid(pair) {
	const { wf, failed } = await failedClaudeStep(pair, "c8-invalid", { criteriaRejects: 1 });
	for (const scope of ["step", "workflow"]) {
		for (const row of RETRY_REFUSALS) {
			const before = await snapshotOf(pair, wf);
			const beforeStep = await recordOf(pair, wf, failed);
			const res = await pair.api("POST", `/api/workflows/${wf.id}/steps/${failed}/retry-agent`, { scope, ...row.body });
			refusalText(res, row, `C8 invalid, scope ${scope}, ${row.name}`);
			same(await snapshotOf(pair, wf), before, `C8 invalid, scope ${scope}, ${row.name}: the workflow and its hook are unchanged`);
			same(await recordOf(pair, wf, failed), beforeStep, `C8 invalid, scope ${scope}, ${row.name}: the step's whole record is unchanged`);
		}
		// An invalid scope, and the current agent with scope "workflow" (its own controls change its model and level).
		const scoped = await pair.api("POST", `/api/workflows/${wf.id}/steps/${failed}/retry-agent`, { scope: "everywhere", runner: "codex", model: null, effort: null });
		refusalText(scoped, { must: ['invalid scope (allowed: "step", "workflow")'] }, `C8 invalid, scope ${scope}: an invalid scope`);
	}
	const beforeCurrent = { workflow: await snapshotOf(pair, wf), step: await recordOf(pair, wf, failed) };
	const current = await pair.api("POST", `/api/workflows/${wf.id}/steps/${failed}/retry-agent`, { scope: "workflow", runner: "claude", model: null, effort: null });
	refusalText(current, { must: ["change its model and effort with their own controls"] }, "C8 invalid, scope workflow, the current agent");
	same({ workflow: await snapshotOf(pair, wf), step: await recordOf(pair, wf, failed) }, beforeCurrent, "C8 invalid, scope workflow, the current agent: nothing changed");
	const after = await detailOf(pair, wf);
	same((await stepOf(pair, wf, failed)).status, "failed", "C8 invalid: the step stays failed");
	same(after.workflow.agentChange, null, "C8 invalid: nothing is pending");
	same(callsOf(pair, wf).filter((c) => c.as === "codex").length, 0, "C8 invalid: nothing ran on codex");
}

/** A step reopened by hand after a change of agent carries the failed attempt, once; reopened with no change it does not. */
async function c8Reopen(pair) {
	const { wf, failed } = await failedClaudeStep(pair, "c8-reopen", { criteriaRejects: 1 });
	const sameAgent = await pair.api("POST", `/api/workflows/${wf.id}/steps/${failed}/reopen`, {});
	check(sameAgent.status === 200, `C8 reopen: reopen with no change: HTTP ${sameAgent.status} ${short(sameAgent.json)}`);
	await startSteps(pair, wf, [failed]);
	await waitDone(pair, wf, [failed], "C8 reopen: the step on claude", 120_000);
	await settle();
	const claudeRun = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-c8-reopen failed answer")).pop();
	same(attemptsIn(claudeRun.text), 0, "C8 reopen: reopened with no change of agent: no failed attempt in the prompt");
	const again = await addStep(pair, wf, "QA-CA-c8-reopen after: answer in one word");
	await startSteps(pair, wf, [again]);
	await waitDone(pair, wf, [again], "C8 reopen: a step after it");
	await settle();
	const other = await createWorkflow(pair, "c8-reopen-b");
	const first = await addStep(pair, other, "QA-CA-c8-reopen-b first [[QA-FAKE id=c8-reopen-b fail=1]]");
	await startSteps(pair, other, [first]);
	await waitStep(pair, other, first, ["failed"], "C8 reopen: the second workflow's step fails", 120_000);
	// What the failed run left on the step: its error (the reason) and its result (the answer), read before the reopen clears them.
	const failedBefore = await stepOf(pair, other, first);
	const changed = await patchAgent(pair, other, CODEX);
	check(changed.json?.applied === true, `C8 reopen: the change at rest: ${short(changed.json)}`);
	const reopened = await pair.api("POST", `/api/workflows/${other.id}/steps/${first}/reopen`, {});
	check(reopened.status === 200, `C8 reopen: reopen by hand after the change: HTTP ${reopened.status}`);
	await startSteps(pair, other, [first]);
	await waitDone(pair, other, [first], "C8 reopen: the reopened step on codex", 120_000);
	await settle();
	const reopenedRun = callsOf(pair, other).filter((c) => c.text.includes("QA-CA-c8-reopen-b first")).pop();
	same(reopenedRun.as, "codex", "C8 reopen: the reopened step runs on the new agent");
	const attempt = attemptOf(reopenedRun.text);
	same(attempt.count, 1, "C8 reopen: after a change of agent it carries the failed attempt, once");
	same(attempt.agent, "claude", "C8 reopen: the attempt names claude as the agent that made it");
	check(String(failedBefore.error ?? "").trim() !== "", "C8 reopen: the failed run left its error");
	same(attempt.reason, String(failedBefore.error).trim(), "C8 reopen: the attempt's REASON is that run's error");
	same(attempt.answer, String(failedBefore.result ?? "").trim() === "" ? "(it reported no answer)" : String(failedBefore.result).trim(), "C8 reopen: the attempt's ANSWER is that run's answer");
}

// --- C9: the Failure recovery's own agent --------------------------------------------------------------------

/** Waits for the recovery to run and returns its invocation (the one of its own folder), once it has started. */
async function recoveryRun(pair, wf) {
	return until("C9: the recovery runs", async () => callsOf(pair, wf, "recovery")[0] ?? null, 120_000);
}

/**
 * A step whose judge rejects once, on a workflow with recovery on: the recovery runs, then the step passes. With `hold`,
 * the first run and the recovery's run are held (the directive holds each kind's first run) until released.
 */
async function recoverable(pair, label, options, { hold = false } = {}) {
	const wf = await createWorkflow(pair, label, options);
	const step = await addStep(pair, wf, `QA-CA-${label} recovered answer [[QA-FAKE id=${label}${hold ? " hold" : ""}]]`, {
		acceptanceCriteria: `QA-CA-${label} the answer is a word [[QA-JUDGE id=${label} reject=1]]`,
		recoverOnFailure: true,
		maxRecoveries: 1,
	});
	await startSteps(pair, wf, [step]);
	return { wf, step };
}

/** No recoveryRunner: the recovery runs the workflow's agent, with the workflow's recovery model and level. */
async function c9Workflows(pair) {
	const { wf, step } = await recoverable(pair, "c9-own", { body: { recoveryModel: "claude-opus-5-6", recoveryEffort: "high" } });
	const recovery = await recoveryRun(pair, wf);
	same(recovery.as, "claude", "C9 default: the recovery runs the workflow's agent");
	same(recovery.model, "claude-opus-5-6", "C9 default: the workflow's recovery model");
	same(recovery.effort, "high", "C9 default: the workflow's recovery level");
	check(recovery.args.includes("--permission-mode"), "C9 default: the workflow's permission mode is on the recovery");
	await waitDone(pair, wf, [step], "C9 default: the step after the recovery", 150_000);
}

/** A recoveryRunner of its own: the recovery runs that agent with its own model and level; the workflow keeps its agent. */
async function c9Own(pair) {
	const { wf, step } = await recoverable(pair, "c9-runner", {
		body: { recoveryRunner: "codex", recoveryModel: CODEX_MODEL, recoveryEffort: "high" },
	});
	const recovery = await recoveryRun(pair, wf);
	same(recovery.as, "codex", "C9 own: the recovery runs its own agent");
	same(recovery.model, CODEX_MODEL, "C9 own: its own model");
	same(recovery.effort, "high", "C9 own: its own level");
	const { workflow } = await detailOf(pair, wf);
	same(workflow.harness, "claude", "C9 own: the workflow keeps its own agent");
	same(workflow.recoveryRunner, "codex", "C9 own: the recovery agent is stored");
	await waitDone(pair, wf, [step], "C9 own: the step after the recovery", 150_000);
}

/** A change of the workflow's agent: with no recoveryRunner the recovery's model and level become the request's (or null); with one they stay. */
async function c9Change(pair) {
	const own = await createWorkflow(pair, "c9-change-plain", { body: { recoveryModel: "claude-opus-5-6", recoveryEffort: "high" } });
	const plain = await patchAgent(pair, own, { runner: "codex", model: CODEX_MODEL, effort: "high", recoveryModel: CODEX_MODEL, recoveryEffort: "low" });
	check(plain.json?.applied === true, `C9 change: applied at rest: ${short(plain.json)}`);
	same(plain.json.workflow.recoveryModel, CODEX_MODEL, "C9 change: the request's recovery model");
	same(plain.json.workflow.recoveryEffort, "low", "C9 change: the request's recovery level");
	const back = await patchAgent(pair, own, { runner: "claude" });
	check(back.json?.applied === true, `C9 change back: ${short(back.json)}`);
	same(back.json.workflow.recoveryModel, null, "C9 change: no recovery model in the request: null");
	same(back.json.workflow.recoveryEffort, null, "C9 change: no recovery level in the request: null");

	const mine = await createWorkflow(pair, "c9-change-own", { body: { recoveryRunner: "codex", recoveryModel: CODEX_MODEL, recoveryEffort: "high" } });
	const kept = await patchAgent(pair, mine, { runner: "cursor" });
	check(kept.json?.applied === true, `C9 change own: applied: ${short(kept.json)}`);
	same(kept.json.workflow.recoveryRunner, "codex", "C9 change own: the recovery agent stays");
	same(kept.json.workflow.recoveryModel, CODEX_MODEL, "C9 change own: the recovery model stays with its own agent");
	same(kept.json.workflow.recoveryEffort, "high", "C9 change own: the recovery level stays with its own agent");
}

/** A running recovery is not touched: the recovery agent refuses to change, and the pending change waits for the recovery to end. */
async function c9Running(pair) {
	const { wf, step } = await recoverable(pair, "c9-running", { body: { recoveryModel: "claude-opus-5-6", recoveryEffort: "high" } }, { hold: true });
	await waitHeld(pair, "c9-running", "C9 running: the step's first run");
	release(pair, "c9-running");
	await waitWorkflow(pair, wf, ["recovering"], "C9 running: the recovery runs", 120_000);
	await until("C9 running: the recovery holds", async () => (callsOf(pair, wf, "recovery").length ? true : null), 60_000);
	const refused = await pair.api("PATCH", `/api/workflows/${wf.id}/recovery-agent`, { recoveryRunner: "codex", recoveryModel: CODEX_MODEL, recoveryEffort: "low" });
	check(refused.status === 409, `C9 running: a running recovery is not changed: HTTP ${refused.status} ${short(refused.json)}`);
	const { workflow } = await detailOf(pair, wf);
	same(workflow.recoveryModel, "claude-opus-5-6", "C9 running: its model is unchanged");
	same(workflow.recoveryRunner, null, "C9 running: its agent is unchanged");
	release(pair, "c9-running");
	await waitDone(pair, wf, [step], "C9 running: the step after the recovery", 150_000);
}

// --- C10: back and again, restart, adoption, clone and schedule -------------------------------------------

/** claude, codex, claude: three sessions and two handoffs; the old conversation of claude is never resumed. */
async function c10Back(pair) {
	const wf = await createWorkflow(pair, "c10-back");
	const one = await addStep(pair, wf, "QA-CA-c10 one: answer in one word");
	await startSteps(pair, wf, [one]);
	await waitDone(pair, wf, [one], "C10 back: step one on claude");
	const toCodex = await patchAgent(pair, wf, CODEX);
	check(toCodex.json?.applied === true, "C10 back: to codex");
	const two = await addStep(pair, wf, "QA-CA-c10 two: answer in one word");
	await startSteps(pair, wf, [two]);
	await waitDone(pair, wf, [two], "C10 back: step two on codex");
	const toClaude = await patchAgent(pair, wf, { runner: "claude" });
	check(toClaude.json?.applied === true, "C10 back: back to claude");
	const three = await addStep(pair, wf, "QA-CA-c10 three: answer in one word");
	await startSteps(pair, wf, [three]);
	await waitDone(pair, wf, [three], "C10 back: step three on claude again");
	await settle();
	const runOne = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c10 one"));
	const runTwo = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c10 two"));
	const runThree = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c10 three"));
	same(handoffsIn(runTwo.text), 1, "C10 back: the codex conversation has one handoff");
	same(handoffsIn(runThree.text), 1, "C10 back: the claude conversation again has one handoff");
	same(runTwo.resume, null, "C10 back: codex starts a new conversation");
	same(runThree.resume, null, "C10 back: claude starts a new conversation, never resuming its old one");
	check(new Set([runOne.session, runTwo.session, runThree.session]).size === 3, "C10 back: three different sessions");
	check(runThree.session !== runOne.session, "C10 back: the old claude conversation is not reused");
}

/** A restart starts from zero on the current agent: the context, no handoff, no adopted session. */
async function c10Restart(pair) {
	const wf = await createWorkflow(pair, "c10-restart");
	await pair.api("PATCH", `/api/workflows/${wf.id}/context`, { conversationContext: "QA-CA-C10 restart context: keep it short." });
	const one = await addStep(pair, wf, "QA-CA-c10-restart one: answer in one word");
	await startSteps(pair, wf, [one]);
	await waitDone(pair, wf, [one], "C10 restart: step one");
	await patchAgent(pair, wf, CODEX);
	const two = await addStep(pair, wf, "QA-CA-c10-restart two: answer in one word");
	await startSteps(pair, wf, [two]);
	await waitDone(pair, wf, [two], "C10 restart: step two on codex");
	const oldSession = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c10-restart two: answer"))?.session;
	const mark = calls(pair).length;
	// The restart resets the steps it is given (the page sends the selection with it), so both are named.
	const restarted = await pair.api("POST", `/api/workflows/${wf.id}/restart`, { stepIds: [one, two] });
	check(restarted.status === 200, `C10 restart: HTTP ${restarted.status} ${short(restarted.json)}`);
	same((await stepOf(pair, wf, one)).status, "pending", "C10 restart: the step is back to pending");
	same((await stepOf(pair, wf, two)).status, "pending", "C10 restart: the second step is back to pending");
	await startSteps(pair, wf, [one, two]);
	await waitDone(pair, wf, [one, two], "C10 restart: the restarted steps", 150_000);
	await settle();
	const after = since(pair, mark).filter((c) => c.kind === "task");
	// The context step opens the new conversation (it has no session to resume); step one continues that session.
	const opened = after.find((c) => inputOf(c.text).includes("QA-CA-C10 restart context"));
	check(opened, "C10 restart: the context step ran again");
	same(opened.as, "codex", "C10 restart: the restart runs the current agent");
	same(opened.resume, null, "C10 restart: a new conversation starts");
	const first = after.find((c) => c.text.includes("QA-CA-c10-restart one: answer"));
	check(first, "C10 restart: step one ran again");
	same(first.as, "codex", "C10 restart: step one runs on the current agent");
	same(first.resume, opened.session, "C10 restart: step one continues the new conversation");
	check(first.resume !== oldSession, "C10 restart: the old conversation is not resumed");
	same(handoffsIn(first.text), 0, "C10 restart: no handoff");
	check(inputOf(opened.text).includes("QA-CA-C10 restart context"), "C10 restart: the new conversation opens with the context");
	const { workflow } = await detailOf(pair, wf);
	same(workflow.adoptedSessionId, null, "C10 restart: no adopted session");
}

/** An adopted conversation is not used again once the agent changes. */
async function c10Adopted(pair) {
	const wf = await createWorkflow(pair, "c10-adopted");
	const db = new DatabaseSync(path.join(pair.targetHome, "target.db"));
	const adopted = "00000000-0000-4000-8000-00000000c10a";
	try {
		db.prepare("UPDATE workflows SET adopted_session_id = ?, last_session_id = ? WHERE id = ?").run(adopted, adopted, wf.id);
	} finally {
		db.close();
	}
	const before = await detailOf(pair, wf);
	same(before.workflow.adoptedSessionId, adopted, "C10 adopted: the workflow carries the adopted conversation");
	const changed = await patchAgent(pair, wf, CODEX);
	check(changed.json?.applied === true, `C10 adopted: applied: ${short(changed.json)}`);
	same(changed.json.workflow.adoptedSessionId, null, "C10 adopted: the change ends the adopted conversation");
	const step = await addStep(pair, wf, "QA-CA-c10-adopted step: answer in one word");
	await startSteps(pair, wf, [step]);
	await waitDone(pair, wf, [step], "C10 adopted: the step on codex");
	await settle();
	const run = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c10-adopted step"));
	same(run.resume, null, "C10 adopted: the adopted conversation is not resumed");
	check(run.session !== adopted, "C10 adopted: the run is not in the adopted conversation");
}

/** A clone takes the workflow's current agent and no change that is still waiting. */
async function c10Clone(pair) {
	const wf = await createWorkflow(pair, "c10-clone");
	const held = await addStep(pair, wf, "QA-CA-c10-clone held [[QA-FAKE id=c10-clone hold]]");
	await startSteps(pair, wf, [held]);
	await waitHeld(pair, "c10-clone", "C10 clone: the step");
	const pending = await patchAgent(pair, wf, CODEX);
	check(pending.json?.applied === false, "C10 clone: the change waits");
	const cloned = await pair.api("POST", `/api/workflows/${wf.id}/clone`, {});
	check(cloned.status === 200 && cloned.json?.workflow?.id, `clone: HTTP ${cloned.status} ${short(cloned.json)}`);
	same(cloned.json.workflow.harness, "claude", "C10 clone: the clone takes the current agent");
	same(cloned.json.workflow.agentChange ?? null, null, "C10 clone: no change is pending on the clone");
	release(pair, "c10-clone");
	await waitDone(pair, wf, [held], "C10 clone: the source step ends");
}

/** A scheduled instance takes the workflow's current agent (a schedule is for a workflow at rest, so nothing waits). */
async function c10Schedule(pair) {
	const wf = await createWorkflow(pair, "c10-schedule");
	const changed = await patchAgent(pair, wf, CODEX);
	check(changed.json?.applied === true, "C10 schedule: the change at rest to codex");
	// The step is held when it runs, so the fire can be seen while it is still in flight.
	const step = await addStep(pair, wf, "QA-CA-c10-schedule scheduled: answer in one word [[QA-FAKE id=c10-sched hold]]");
	// A daily series at the next whole minute (UTC). A series fires its own workflow, and the occurrence it makes next is
	// another instance: that one is cloned at the fire and takes the agent the workflow has then (codex).
	const ahead = new Date(Math.ceil((Date.now() + 60_000) / 60_000) * 60_000);
	const time = ahead.toISOString().slice(11, 16);
	const scheduled = await pair.api("PUT", `/api/workflows/${wf.id}/schedule`, { spec: { kind: "daily", time }, timezone: "UTC", includePrevious: false });
	check(scheduled.status === 200, `schedule: HTTP ${scheduled.status} ${short(scheduled.json)}`);
	await waitHeld(pair, "c10-sched", "C10 schedule: the fired step runs and is held", 200_000);
	const fired = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c10-schedule scheduled"));
	check(fired, "C10 schedule: the fired run is recorded");
	same(fired.as, "codex", "C10 schedule: the fired step ran on codex, the agent the workflow had at the fire");
	const instanceId = await until("C10 schedule: the occurrence it makes is another instance", async () => {
		const res = await pair.api("GET", `/api/workflows/${wf.id}/schedule`);
		const others = (res.json?.instances ?? res.json?.schedule?.instances ?? []).filter((i) => (i.id ?? i.workflowId) !== wf.id);
		return others.length ? (others[0].id ?? others[0].workflowId) : null;
	}, 60_000);
	check(instanceId !== wf.id, "C10 schedule: the instance has an id of its own");
	const made = await detailOf(pair, { id: instanceId, label: "instance" });
	same(made.workflow.harness, "codex", "C10 schedule: the new instance has codex");
	same(made.workflow.agentChange ?? null, null, "C10 schedule: the new instance has no change pending");
	// While the fired one runs held, the operator changes it: the change waits for the step, and the new instance is not touched.
	const during = await patchAgent(pair, wf, CLAUDE);
	same(during.json?.applied, false, "C10 schedule: a change while the fired step runs waits");
	same(during.json?.workflow?.agentChange?.runner ?? null, "claude", "C10 schedule: the pending change is claude");
	release(pair, "c10-sched");
	await waitDone(pair, wf, [step], "C10 schedule: the fired step ends");
	await settle();
	const madeAfter = await detailOf(pair, { id: instanceId, label: "instance" });
	same(madeAfter.workflow.harness, "codex", "C10 schedule: the new instance still has codex after the change");
	same(madeAfter.workflow.agentChange ?? null, null, "C10 schedule: and no change pending");
	const firedAfter = await detailOf(pair, wf);
	same(firedAfter.workflow.harness, "claude", "C10 schedule: the fired workflow changes to claude once the step has ended");
}

// --- C11: who ran what -----------------------------------------------------------------------------------------

/** The workflow's context step (kind "context"): the hub's own first step, which carries the background into the session. */
async function contextStepOf(pair, wf) {
	const { steps } = await detailOf(pair, wf);
	const context = steps.find((s) => s.kind === "context") ?? null;
	check(context, "C11: the workflow has a context step once it has a conversation context");
	return context;
}

async function c11(pair) {
	const wf = await createWorkflow(pair, "c11");
	// A conversation context gives the workflow its context step, which runs first, with the first step's session.
	const context = await pair.api("PATCH", `/api/workflows/${wf.id}/context`, { conversationContext: "QA-CA-c11 the background of the workflow." });
	check(context.status === 200, `C11: set the context: HTTP ${context.status} ${short(context.json)}`);
	const task = await addStep(pair, wf, "QA-CA-c11 task: answer in one word [[QA-FAKE id=c11-task compact]]");
	const standalone = await addStep(pair, wf, "QA-CA-c11 standalone: answer in one word", { kind: "standalone", standaloneRunner: "codex", standaloneModel: CODEX_MODEL, standaloneEffort: "high" });
	check((await stepOf(pair, wf, task)).ranWith === null, "C11: a step never run has no record");
	await startSteps(pair, wf, [task, standalone]);
	await waitDone(pair, wf, [task, standalone], "C11 the first steps");
	const contextBefore = await contextStepOf(pair, wf);
	same(contextBefore.status, "done", "C11: the context step has run before the first step");
	same(contextBefore.ranWith?.runner, "claude", "C11: the context step records the agent of its run");
	same(contextBefore.ranWith?.model, null, "C11: the context step records its model (null: the CLI default)");
	const ok = await makePipeline(pair, "qa-ca-c11-ok", "name: qa-ca-c11-ok\ndescription: \"QA succeeds.\"\nsteps:\n  - name: Ok\n    run: \"true\"\n");
	const command = await addStep(pair, wf, "QA-CA-c11 command step", { kind: "command", pipelineId: ok.id, onSuccessTask: "QA-CA-c11 command branch: answer in one word" });
	await startSteps(pair, wf, [command]);
	await waitDone(pair, wf, [command], "C11 the command step with its on-success agent", 120_000);
	const commandStep = await stepOf(pair, wf, command);
	same(commandStep.ranWith?.runner, "claude", "C11: a command step records the agent of its on-success run");
	const taskStep = await stepOf(pair, wf, task);
	same(taskStep.ranWith, { runner: "claude", model: null, effort: null }, "C11: a task step records its agent");
	const standaloneStep = await stepOf(pair, wf, standalone);
	same(standaloneStep.ranWith, { runner: "codex", model: CODEX_MODEL, effort: "high" }, "C11: a standalone step records its own agent and level");

	const changed = await patchAgent(pair, wf, CODEX);
	check(changed.json?.applied === true, "C11: the change at rest");
	// Before the new agent has run, the workflow's conversation is still the last one that ran: read with that run's agent.
	const lastClaude = callsOf(pair, wf).filter((c) => c.as === "claude").pop();
	const infoBefore = await pair.api("GET", `/api/workflows/${wf.id}/session-info`);
	same([infoBefore.json?.sessionId, infoBefore.json?.harness], [lastClaude.session, "claude"], "C11: session-info reads the last conversation with claude, not with the hook's new agent");
	check((infoBefore.json?.usage?.outputTokens ?? 0) > 0, `C11: session-info has that conversation's tokens: ${short(infoBefore.json?.usage)}`);
	const later = await addStep(pair, wf, "QA-CA-c11 later: answer in one word [[QA-FAKE id=c11-later compact]]");
	await startSteps(pair, wf, [later]);
	await waitDone(pair, wf, [later], "C11 the later step");
	await settle();
	same((await stepOf(pair, wf, later)).ranWith.runner, "codex", "C11: the later step records codex");
	same((await stepOf(pair, wf, task)).ranWith.runner, "claude", "C11: the earlier step still records claude");
	const contextAfter = await contextStepOf(pair, wf);
	same(contextAfter.ranWith?.runner, "claude", "C11: the context step, one of the kinds, still records claude after the change");
	const convContext = await pair.api("GET", `/api/workflows/${wf.id}/steps/${contextAfter.id}/conversation`);
	same(convContext.json?.harness, "claude", "C11: the context step's conversation is read with claude, its own agent");

	const conv = await pair.api("GET", `/api/workflows/${wf.id}/steps/${task}/conversation`);
	check(conv.status === 200, `C11: the earlier step's conversation: HTTP ${conv.status} ${short(conv.json)}`);
	// The step's conversation names its agent as `harness` (the session's own agent, read from the step's record).
	const agentOfConv = conv.json?.harness ?? null;
	same(agentOfConv, "claude", "C11: the earlier step's conversation is read with its own agent");
	const later2 = await pair.api("GET", `/api/workflows/${wf.id}/steps/${later}/conversation`);
	const laterAgent = later2.json?.harness ?? null;
	same(laterAgent, "codex", "C11: the later step's conversation is read with codex");
	const codexRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c11 later: answer"));
	usageMatches(later2.json?.usage, codexTranscriptOf(pair, codexRun.session), "C11 codex step");
	// The resume command is built from the session's own agent: the earlier step's is claude's, the later step's is codex's.
	check(String(conv.json?.resumeCommand ?? "").startsWith("claude --resume"), `C11: the earlier step's resume command is claude's: ${short(conv.json?.resumeCommand)}`);
	check(String(later2.json?.resumeCommand ?? "").startsWith("codex"), `C11: the later step's resume command is codex's: ${short(later2.json?.resumeCommand)}`);
	// The tokens and the compaction are read from the session's own transcript: the QA reads the same file and counts it itself.
	const claudeRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-c11 task: answer"));
	const expectedClaude = claudeTranscriptOf(pair, wf, claudeRun.session);
	usageMatches(conv.json?.usage, expectedClaude, "C11 claude step");
	// The workflow's own reading (session-info) follows its current session: the later step's codex run.
	const info = await pair.api("GET", `/api/workflows/${wf.id}/session-info`);
	check(info.status === 200, `C11: session-info: HTTP ${info.status}`);
	same([info.json?.sessionId, info.json?.harness], [codexRun.session, "codex"], "C11: session-info names codex's session and codex");
	const codexSays = codexTranscriptOf(pair, codexRun.session);
	usageMatches(info.json?.usage, codexSays, "C11 session-info");
	same(info.json?.lastCompactionAt, codexSays.lastCompactionAt, "C11: session-info's last compaction is codex's");
}

/** The usage of claude's session as its transcript says it (the QA's own count of the file the fake wrote). */
function claudeTranscriptOf(pair, wf, session) {
	const slug = wf.dir.replace(/[^a-zA-Z0-9-]/g, "-");
	const file = path.join(pair.homeDir, ".claude", "projects", slug, `${session}.jsonl`);
	const usage = { inputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0, turns: 0, compactions: 0, lastCompactionAt: null, transcript: file };
	const ids = new Set();
	for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
		const obj = JSON.parse(line);
		if (obj.type === "system" && obj.subtype === "compact_boundary") {
			usage.compactions += 1;
			usage.lastCompactionAt = obj.timestamp;
		}
		const msg = obj.message;
		if (!msg?.usage) continue;
		if (!ids.has(msg.id)) {
			ids.add(msg.id);
			usage.turns += 1;
		}
		usage.inputTokens += msg.usage.input_tokens;
		usage.cacheCreationTokens += msg.usage.cache_creation_input_tokens;
		usage.cacheReadTokens += msg.usage.cache_read_input_tokens;
		usage.outputTokens += msg.usage.output_tokens;
	}
	return usage;
}

/** The usage of codex's session as its rollout file says it (the last cumulative token count, the compactions, the turns). */
function codexTranscriptOf(pair, session) {
	const dir = path.join(pair.root, "codex-home", "sessions", "2026", "12", "29");
	const name = fs.readdirSync(dir).find((n) => n.endsWith(`-${session}.jsonl`));
	check(name, `codex's rollout file for the session ${session} exists`);
	const file = path.join(dir, name);
	let total = null;
	const usage = { inputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0, turns: 0, compactions: 0, lastCompactionAt: null, transcript: file };
	for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
		const obj = JSON.parse(line);
		if (obj.type === "compacted") {
			usage.compactions += 1;
			usage.lastCompactionAt = obj.timestamp;
		}
		if (obj.type === "event_msg" && obj.payload?.type === "task_complete") usage.turns += 1;
		if (obj.type === "event_msg" && obj.payload?.type === "token_count" && obj.payload.info?.total_token_usage) total = obj.payload.info.total_token_usage;
	}
	check(total, "codex's rollout file has a token count");
	usage.cacheReadTokens = total.cached_input_tokens;
	usage.inputTokens = total.input_tokens - total.cached_input_tokens;
	usage.outputTokens = total.output_tokens;
	return usage;
}

/** The conversation's usage equals the transcript's count, field by field, and the counts are real (not zero). */
function usageMatches(actual, expected, what) {
	check(actual && typeof actual === "object", `${what}: the conversation reports its usage`);
	check(expected.turns >= 1 && expected.outputTokens > 0 && expected.compactions === 1, `${what}: the transcript carries real counts (${short(expected)})`);
	for (const field of ["inputTokens", "cacheCreationTokens", "cacheReadTokens", "outputTokens", "turns", "compactions", "lastCompactionAt"]) {
		same(actual[field] ?? null, expected[field] ?? null, `${what}: ${field} is the transcript's`);
	}
	same(actual.totalInputTokens, expected.inputTokens + expected.cacheCreationTokens + expected.cacheReadTokens, `${what}: totalInputTokens is the transcript's`);
}

/** A step from before this version (no record) gets the previous agent when the agent changes. */
async function c11Legacy(pair) {
	const wf = await createWorkflow(pair, "c11-legacy");
	const old = await addStep(pair, wf, "QA-CA-c11-legacy old: answer in one word");
	await startSteps(pair, wf, [old]);
	await waitDone(pair, wf, [old], "C11 legacy: the step before the change");
	const db = new DatabaseSync(path.join(pair.targetHome, "target.db"));
	try {
		db.prepare("UPDATE steps SET ran_with = NULL WHERE id = ?").run(old);
	} finally {
		db.close();
	}
	same((await stepOf(pair, wf, old)).ranWith, null, "C11 legacy: the step has no record now");
	const changed = await patchAgent(pair, wf, CODEX);
	check(changed.json?.applied === true, "C11 legacy: the change at rest");
	same((await stepOf(pair, wf, old)).ranWith?.runner, "claude", "C11 legacy: the step gets the previous agent when the agent changes");
}

export const CASES_C = {
	c7: async (ctx) => {
		await ctx.isolated("only this step: a failed agent step is retried on another agent, once, and the workflow goes on", c7Step);
		await ctx.isolated("only this step: a failed standalone step is retried on another agent, once", c7Standalone);
		await ctx.isolated("only this step: a command step is a 400 that names scope workflow", c7Command);
	},
	c8: async (ctx) => {
		await ctx.isolated("from here on: the change, the handoff and the failed attempt in one prompt, then the next steps on that session", c8Workflow);
		await ctx.isolated("an invalid value is refused and nothing changes", c8Invalid);
		await ctx.isolated("a step reopened by hand carries the failed attempt once after a change, and not without one", c8Reopen);
	},
	c9: async (ctx) => {
		await ctx.isolated("the recovery runs the workflow's agent with its model and level when it has no agent of its own", c9Workflows);
		await ctx.isolated("the recovery runs its own agent with its own model and level", c9Own);
		await ctx.isolated("a change of the workflow's agent clears or keeps the recovery's model and level", c9Change);
		await ctx.isolated("a running recovery is not touched by a change", c9Running);
	},
	c10: async (ctx) => {
		await ctx.isolated("claude, codex, claude: three sessions and two handoffs", c10Back);
		await ctx.isolated("a restart starts from zero on the current agent, with no handoff", c10Restart);
		await ctx.isolated("an adopted conversation is not used again after a change", c10Adopted);
		await ctx.isolated("a clone takes the current agent and no pending change", c10Clone);
		await ctx.isolated("a scheduled instance takes the current agent", c10Schedule);
	},
	c11: async (ctx) => {
		await ctx.isolated("who ran what: the record of every kind of step, the conversations read with their own agent", c11);
		await ctx.isolated("a step from before this version gets the previous agent when the agent changes", c11Legacy);
	},
};

export { calls, release, settle, waitWorkflow, makePipeline };

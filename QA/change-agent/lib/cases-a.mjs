/**
 * Cases C1 to C4 of the change-agent QA: the change at rest, the change while work runs, the cancel, replace and
 * restart of a pending change, and the handoff's prompt. Each case builds its own workflows in its own pair, and its
 * checks read what the fake CLIs recorded, the hub's answers, hooks.json and the workflow's files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CaseFailure, check, same, short, until, wait } from "./check.mjs";
import { CODEX, addStep, callsOf, calls, createWorkflow, detailOf, hookOf, inputOf, makePipeline, patchAgent, release, settle, startSteps, triplePf, waitDone, waitHeld, waitHeldCount, waitStep, waitWorkflow } from "./flow.mjs";

/** The calls of a pair made after a point of its record (a count of invocations seen before). */
const since = (pair, count) => calls(pair).slice(count);
const countOf = (list, as, kind = "task") => list.filter((c) => c.as === as && c.kind === kind).length;

/** The workflow's fake task runs on codex, with the model and level the case gave it, oldest first. */
function codexRunsOf(pair, wf) {
	return callsOf(pair, wf).filter((c) => c.as === "codex");
}

/** Checks the run of a step on the new agent: once, in a new session, with its model and its level. */
function checkNewAgentRun(runs, what) {
	same(runs.length, 1, `${what}: runs on codex`);
	const [run] = runs;
	check(run.resume === null, `${what}: a new session (no --resume), got ${short(run.resume)}`);
	check(run.model === CODEX.model, `${what}: model ${CODEX.model}, got ${short(run.model)}`);
	check(run.effort === CODEX.effort, `${what}: effort ${CODEX.effort}, got ${short(run.effort)}`);
}

// --- C1: a change at rest ----------------------------------------------------------------------------------

/**
 * One state of C1: a workflow with a finished step, put in the state, then changed. The next step runs once on codex
 * with its model and level, in a new session; the old CLI is not called again.
 */
async function c1State(pair, state) {
	const wf = await createWorkflow(pair, `c1-${state}`);
	const first = await addStep(pair, wf, `QA-CA-C1 ${state} first: answer in one word`);
	await startSteps(pair, wf, [first]);
	await waitDone(pair, wf, [first], `C1 ${state} first step`);
	let next = null;
	let beforeChange = null;
	// A paused workflow must be running: a second step waits, not started, so the workflow still has work to do.
	const later = state === "paused" ? await addStep(pair, wf, `QA-CA-C1 ${state} later: answer in one word`) : null;
	if (later) {
		const ticked = await pair.api("PUT", `/api/workflows/${wf.id}/selection`, { stepIds: [first, later] });
		check(ticked.status === 200, `tick the later step: HTTP ${ticked.status} ${short(ticked.json)}`);
	}
	if (state === "draft") {
		const res = await pair.api("POST", `/api/workflows/${wf.id}/status`, { status: "draft" });
		check(res.status === 200 && res.json.workflow.status === "draft", `force draft: HTTP ${res.status} ${short(res.json)}`);
	} else if (state === "completed") {
		await waitWorkflow(pair, wf, ["completed"], "C1 completed after its only step");
	} else if (state === "paused") {
		// The operator's status (POST /status) pins it paused: a workflow with work left is "draft" when it is not running.
		const res = await pair.api("POST", `/api/workflows/${wf.id}/status`, { status: "paused" });
		check(res.status === 200 && res.json.workflow.status === "paused", `force paused: HTTP ${res.status} ${short(res.json)}`);
	} else if (state === "failed") {
		next = await addStep(pair, wf, `QA-CA-C1 failed step: [[QA-FAKE id=c1-failed fail=1]]`);
		await startSteps(pair, wf, [next]);
		await waitWorkflow(pair, wf, ["failed"], "C1 failed");
	} else if (state === "manual-review") {
		next = await addStep(pair, wf, `QA-CA-C1 review second: answer in one word`, { manualReview: true });
		await startSteps(pair, wf, [next]);
		await waitStep(pair, wf, next, ["waiting"], "C1 waiting for its review");
	}
	beforeChange = calls(pair).length;
	const answer = await patchAgent(pair, wf, CODEX);
	check(answer.status === 200 && answer.json?.applied === true, `change at rest (${state}): HTTP ${answer.status} ${short(answer.json)}`);
	check(answer.json.workflow.harness === "codex", `the workflow runs codex at once: ${short(answer.json.workflow.harness)}`);
	check(answer.json.workflow.agentChange === null, "nothing waits after an applied change");

	// The old CLI is not called again after the change: checked here and again after the next step.
	let stepId = null;
	if (state === "draft") {
		stepId = await addStep(pair, wf, `QA-CA-C1 ${state} next: answer in one word`);
	} else if (state === "completed") {
		stepId = await addStep(pair, wf, `QA-CA-C1 ${state} next: answer in one word`);
	} else if (state === "paused") {
		const res = await pair.api("POST", `/api/workflows/${wf.id}/resume`, {});
		check(res.status === 200, `resume: HTTP ${res.status} ${short(res.json)}`);
		stepId = later;
	} else if (state === "failed") {
		const reopened = await pair.api("POST", `/api/workflows/${wf.id}/steps/${next}/reopen`, {});
		check(reopened.status === 200, `reopen the failed step: HTTP ${reopened.status} ${short(reopened.json)}`);
		stepId = next;
	} else if (state === "manual-review") {
		const cont = await pair.api("POST", `/api/workflows/${wf.id}/steps/${next}/continue`, {});
		check(cont.status === 200, `continue the review: HTTP ${cont.status} ${short(cont.json)}`);
		await waitDone(pair, wf, [next], `C1 ${state} the reviewed step`);
		stepId = await addStep(pair, wf, `QA-CA-C1 ${state} next: answer in one word`);
	}
	const started = await startSteps(pair, wf, [stepId]);
	check(started.status === 200, `start the next step (${state}): HTTP ${started.status} ${short(started.json)}`);
	await waitDone(pair, wf, [stepId], `C1 ${state} next step`);
	await settle();

	const after = since(pair, beforeChange);
	same(countOf(after, "claude"), 0, `C1 ${state}: the old CLI was not called after the change`);
	const marker = { failed: "QA-CA-C1 failed step", paused: "QA-CA-C1 paused later" }[state] ?? `QA-CA-C1 ${state} next`;
	checkNewAgentRun(codexRunsOf(pair, wf).filter((c) => c.text.includes(marker)), `C1 ${state} next step`);
}

async function c1(ctx) {
	const pair = ctx.run.pair("c1");
	await pair.setUp();
	await pair.up();
	for (const state of ["draft", "manual-review", "paused", "failed", "completed"]) {
		await ctx.sub(`at rest, ${state}`, () => c1State(pair, state));
	}
}

// --- C2: a change while work runs -------------------------------------------------------------------------

/**
 * The step in flight ends with the old agent, its judge and one retry included; the next step starts with the new one.
 * A judge rejects once (the retry runs on claude, in its session), the judge accepts the retry, the step is done,
 * the change is applied at that point, and the next step runs on codex.
 */
async function c2Judge(pair) {
	const wf = await createWorkflow(pair, "c2-judge");
	const held = await addStep(pair, wf, `QA-CA-C2 judged answer [[QA-FAKE id=c2-judge hold]]`, {
		acceptanceCriteria: "QA-CA-C2 the answer is a word [[QA-JUDGE id=c2-judge reject=1]]",
		maxRetries: 1,
		retryIntervalSeconds: 1,
	});
	await startSteps(pair, wf, [held]);
	await waitHeld(pair, "c2-judge", "C2 judged step");
	const answer = await patchAgent(pair, wf, CODEX);
	check(answer.status === 200 && answer.json?.applied === false, `a change while the step runs waits: ${short(answer.json)}`);
	check(answer.json.workflow.agentChange?.runner === "codex", `agentChange names codex: ${short(answer.json.workflow.agentChange)}`);
	check(answer.json.workflow.harness === "claude", "the running step keeps the old agent");
	release(pair, "c2-judge");
	await waitDone(pair, wf, [held], "C2 judged step finishes");
	await settle();

	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C2 judged answer"));
	same(runs.filter((c) => c.as === "claude").length, 2, "C2: the step ran on claude twice (the run and its retry)");
	same(runs.filter((c) => c.as === "codex").length, 0, "C2: the running step never ran on codex");
	const judges = callsOf(pair, wf, "judge");
	same(judges.map((j) => j.as), ["claude", "claude"], "C2: its judge ran twice on claude (reject, then accept)");
	const retry = runs.find((c) => c.n === 2) ?? runs[1];
	check(retry.resume !== null, "C2: the retry resumes the step's session on claude");
	const after = await detailOf(pair, wf);
	check(after.workflow.agentChange === null, `C2: the change is applied when the step ends: ${short(after.workflow.agentChange)}`);
	check(after.workflow.harness === "codex", `C2: the workflow runs codex after the step: ${short(after.workflow.harness)}`);

	const next = await addStep(pair, wf, "QA-CA-C2 judged next: answer in one word");
	const mark = calls(pair).length;
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C2 next step");
	await settle();
	checkNewAgentRun(callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C2 judged next")), "C2 the next step");
	same(countOf(since(pair, mark), "claude"), 0, "C2: nothing ran on claude after the change");
}

/**
 * A recovery in flight: the step's judge rejects it with no retries left, so it fails for good and its Failure recovery
 * runs on claude. The change asked for meanwhile waits for the recovery to end; the recovery relaunches the step, and the
 * relaunched run is on codex (the change is applied before it launches). Its judge then accepts.
 */
async function c2Recovery(pair) {
	const wf = await createWorkflow(pair, "c2-recovery");
	// The directive holds the first run, and the recovery's run too: the recovery's prompt carries the step's text.
	const failing = await addStep(pair, wf, `QA-CA-C2 recovered answer [[QA-FAKE id=c2-recovery hold]]`, {
		acceptanceCriteria: "QA-CA-C2 the answer is a word [[QA-JUDGE id=c2-recovery reject=1]]",
		recoverOnFailure: true,
		maxRecoveries: 1,
	});
	await startSteps(pair, wf, [failing]);
	await waitHeld(pair, "c2-recovery", "C2 recovery: the step's first run");
	const answer = await patchAgent(pair, wf, CODEX);
	check(answer.status === 200 && answer.json?.applied === false, `C2 recovery: a change while the step runs waits: ${short(answer.json)}`);
	release(pair, "c2-recovery");
	await waitWorkflowRecovering(pair, wf);
	await waitHeldCount(pair, "c2-recovery", 2, "C2 recovery: the recovery of the step", 90_000);
	const during = await detailOf(pair, wf);
	check(during.workflow.agentChange?.runner === "codex", "C2 recovery: the change waits while the recovery runs");
	check(during.workflow.harness === "claude", "C2 recovery: the workflow still runs claude while its recovery runs");
	same(callsOf(pair, wf, "recovery").map((c) => c.as), ["claude"], "C2 recovery: the recovery runs once, on claude");
	const mark = calls(pair).length;
	release(pair, "c2-recovery");
	await waitDone(pair, wf, [failing], "C2 recovery: the relaunched step", 120_000);
	await settle();
	const runs = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C2 recovered answer") && c.as === "codex" && c.kind === "task");
	same(runs.length, 1, "C2 recovery: the relaunched step runs once, on codex");
	check(runs[0].resume === null, "C2 recovery: the relaunched run is a new session");
	same(countOf(since(pair, mark), "claude"), 0, "C2 recovery: the old agent is not called after the recovery ends");
	const after = await detailOf(pair, wf);
	check(after.workflow.agentChange === null && after.workflow.harness === "codex", "C2 recovery: the change is applied after the recovery ends");
}

/**
 * A command step in flight: its pipeline runs (a sleep), the change is asked for while it runs and waits; the step's
 * on-success agent (claude) runs and ends the step; the change is applied then, and the next step runs on codex.
 */
async function c2Pipeline(pair) {
	const pipeline = await makePipeline(pair, "qa-ca-c2-wait", "name: qa-ca-c2-wait\ndescription: \"QA waits, then succeeds.\"\nsteps:\n  - name: Wait\n    run: sleep 4\n");
	const wf = await createWorkflow(pair, "c2-pipeline");
	const command = await addStep(pair, wf, "QA-CA-C2 pipeline step", {
		kind: "command",
		pipelineId: pipeline.id,
		onSuccessTask: "QA-CA-C2 pipeline on success [[QA-FAKE id=c2-pipeline hold]]",
	});
	await startSteps(pair, wf, [command]);
	await waitStep(pair, wf, command, ["running"], "C2 pipeline: the command step runs");
	const answer = await patchAgent(pair, wf, CODEX);
	check(answer.status === 200 && answer.json?.applied === false, `C2 pipeline: a change while the pipeline runs waits: ${short(answer.json)}`);
	await waitHeld(pair, "c2-pipeline", "C2 pipeline: the command step's agent");
	const onSuccess = callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C2 pipeline on success"));
	same(onSuccess.map((c) => c.as), ["claude"], "C2 pipeline: the command step's agent runs on the old agent");
	const mark = calls(pair).length;
	release(pair, "c2-pipeline");
	await waitDone(pair, wf, [command], "C2 pipeline: the command step ends", 120_000);
	await settle();
	const after = await detailOf(pair, wf);
	check(after.workflow.agentChange === null && after.workflow.harness === "codex", "C2 pipeline: the change is applied when the command step ends");
	same(countOf(since(pair, mark), "claude"), 0, "C2 pipeline: the old agent is not called after the step ends");
	const next = await addStep(pair, wf, "QA-CA-C2 pipeline next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C2 pipeline: the next step");
	await settle();
	checkNewAgentRun(callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C2 pipeline next")), "C2 pipeline: the next step");
}

async function waitWorkflowRecovering(pair, wf) {
	const end = Date.now() + 90_000;
	let last = null;
	while (Date.now() < end) {
		const { workflow, steps } = await detailOf(pair, wf);
		last = { status: workflow.status, steps: steps.map((st) => ({ status: st.status, error: String(st.error ?? "").slice(0, 160), recoveryCount: st.recoveryCount })) };
		if (workflow.status === "recovering") return workflow;
		await wait(200);
	}
	throw new CaseFailure(`the workflow is not recovering: ${short(last, 800)}`);
}

async function c2(ctx) {
	const pair = ctx.run.pair("c2");
	await pair.setUp();
	await pair.up();
	await ctx.sub("while a judged step runs: the step, its judge and its retry end with the old agent", () => c2Judge(pair));
	await ctx.sub("while a Failure recovery runs: the change waits, and the relaunched step runs on the new agent", () => c2Recovery(pair));
	await ctx.sub("while a command step's pipeline runs and then its agent: the step ends with the old agent", () => c2Pipeline(pair));
}

// --- C3: cancel, replace and restart --------------------------------------------------------------------------

async function c3Cancel(pair) {
	const wf = await createWorkflow(pair, "c3-cancel");
	const held = await addStep(pair, wf, `QA-CA-C3 cancelled first [[QA-FAKE id=c3-cancel hold]]`);
	await startSteps(pair, wf, [held]);
	await waitHeld(pair, "c3-cancel", "C3 cancel: the step");
	const pending = await patchAgent(pair, wf, CODEX);
	check(pending.json?.applied === false, "C3 cancel: the change waits");
	const cancel = await pair.api("DELETE", `/api/workflows/${wf.id}/agent`, undefined);
	check(cancel.status === 200 && cancel.json?.workflow?.agentChange === null, `cancel: HTTP ${cancel.status} ${short(cancel.json)}`);
	release(pair, "c3-cancel");
	await waitDone(pair, wf, [held], "C3 cancel: the step ends");
	await settle();
	const after = await detailOf(pair, wf);
	check(after.workflow.harness === "claude" && after.workflow.agentChange === null, "C3 cancel: nothing changed");
	const next = await addStep(pair, wf, "QA-CA-C3 cancelled next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C3 cancel: next step");
	await settle();
	same(codexRunsOf(pair, wf).length, 0, "C3 cancel: no codex run");
	same(callsOf(pair, wf).filter((c) => c.as === "claude" && c.text.includes("QA-CA-C3 cancelled next")).length, 1, "C3 cancel: the next step ran on claude");
	const none = await pair.api("DELETE", `/api/workflows/${wf.id}/agent`, undefined);
	same(none.status, 409, "C3 cancel: DELETE with nothing pending");
	same(none.json?.error, "no_agent_change", "C3 cancel: 409 no_agent_change");
}

async function c3Replace(pair) {
	const wf = await createWorkflow(pair, "c3-replace");
	const held = await addStep(pair, wf, `QA-CA-C3 replaced first [[QA-FAKE id=c3-replace hold]]`);
	await startSteps(pair, wf, [held]);
	await waitHeld(pair, "c3-replace", "C3 replace: the step");
	const first = await patchAgent(pair, wf, { runner: "codex", model: "gpt-5.3-codex", effort: "low" });
	check(first.json?.applied === false, "C3 replace: the first change waits");
	const second = await patchAgent(pair, wf, { runner: "codex", model: "gpt-5.3-codex", effort: "high" });
	check(second.status === 200 && second.json?.applied === false, `C3 replace: the second change waits: ${short(second.json)}`);
	same(second.json.workflow.agentChange.effort, "high", "C3 replace: the second change replaces the first");
	release(pair, "c3-replace");
	await waitDone(pair, wf, [held], "C3 replace: the step ends");
	await settle();
	const next = await addStep(pair, wf, "QA-CA-C3 replaced next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C3 replace: next step");
	await settle();
	checkNewAgentRun(codexRunsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C3 replaced next")), "C3 replace: the second change won (level high)");
}

/** The change of agent is pending at the moment the hub is killed: it survives the restart and is applied once. */
async function c3Restart(pair) {
	const wf = await createWorkflow(pair, "c3-restart");
	const held = await addStep(pair, wf, `QA-CA-C3 restarted first [[QA-FAKE id=c3-restart hold]]`);
	await startSteps(pair, wf, [held]);
	await waitHeld(pair, "c3-restart", "C3 restart: the step");
	const pending = await patchAgent(pair, wf, CODEX);
	check(pending.json?.applied === false, "C3 restart: the change waits");
	await pair.restartHub();
	const survived = await detailOf(pair, wf);
	check(survived.workflow.agentChange?.runner === "codex", `C3 restart: the pending change survives the restart: ${short(survived.workflow.agentChange)}`);
	release(pair, "c3-restart");
	await waitStep(pair, wf, held, ["done", "failed"], "C3 restart: the step ends after the boot", 120_000);
	await settle();
	const after = await detailOf(pair, wf);
	check(after.workflow.agentChange === null && after.workflow.harness === "codex", `C3 restart: applied after the step ended: ${short(after.workflow.harness)}`);
	// Applied once: the hub logs exactly one application of the change for this workflow, across the restart.
	const applications = fs.readFileSync(pair.logFiles.hub, "utf8").split("\n").filter((line) => line.includes(`workflow ${wf.id} agent changed from`));
	same(applications.length, 1, "C3 restart: the change is applied exactly once, across the restart");
	const hook = triplePf(await hookOf(pair, wf));
	same(hook, CODEX, "C3 restart: the hook names codex, with its model and its level");
	// The change is real for the next launch: the next step runs once on codex, in a new session.
	const next = await addStep(pair, wf, "QA-CA-C3 restarted next: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C3 restart: the next step");
	await settle();
	checkNewAgentRun(codexRunsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C3 restarted next: answer")), "C3 restart: the next step");
}

/**
 * The hook never has half of a change: each change writes the agent, its model and its effort in one write. The hub is
 * killed at a random moment of a change, and the hook is read after the restart: it always spells one of the triples
 * that were asked for, never a mix.
 */
async function c3Atomic(pair) {
	const wf = await createWorkflow(pair, "c3-atomic");
	// The kill moment is spread (a few milliseconds up to a fifth of a second) until both results have been seen: a kill before
	// the change reaches the hook (the old triple), and a kill after it (the new one). Each round changes the agent, so no
	// round is a same-agent refusal: codex and cursor alternate, and codex's model and level change between its rounds.
	const delays = [0, 3, 7, 15, 30, 50, 80, 120, 200, 320];
	const outcomes = new Set();
	for (let round = 0; round < delays.length && !(outcomes.has("before") && outcomes.has("after")); round++) {
		const hookBefore = triplePf(await hookOf(pair, wf));
		const target = hookBefore.runner === "codex" ? { runner: "cursor", model: null, effort: null } : { runner: "codex", model: "gpt-5.3-codex", effort: round % 2 ? "high" : "low" };
		const pending = patchAgent(pair, wf, target).catch(() => null);
		await wait(delays[round]);
		await pair.killHub();
		await pending;
		await pair.startHub();
		await pair.waitHub();
		// A change at rest is applied at the boot: the workflow is read once nothing is pending.
		const settled = await until(`C3 atomic round ${round}: the boot has settled the change`, async () => {
			const { workflow } = await detailOf(pair, wf);
			return workflow.agentChange ? null : workflow;
		}, 60_000, 300);
		const hook = triplePf(await hookOf(pair, wf));
		const asked = [hookBefore, target];
		const which = asked.findIndex((t) => t.runner === hook.runner && t.model === hook.model && t.effort === hook.effort);
		check(which >= 0, `C3 atomic round ${round}: the hook spells the old or the asked triple, got ${short(hook)}`);
		outcomes.add(which === 0 ? "before" : "after");
		// The workflow's own answer agrees with the hook: its agent, model and level are the hook's, whole.
		same(settled.harness, hook.runner, `C3 atomic round ${round}: the workflow's agent is the hook's`);
		same(settled.model ?? null, hook.model, `C3 atomic round ${round}: the workflow's model is the hook's`);
		same(settled.effort ?? null, hook.effort, `C3 atomic round ${round}: the workflow's level is the hook's`);
	}
	check(outcomes.has("before") && outcomes.has("after"), `C3 atomic: both results seen, a kill before and a kill after the change: ${[...outcomes].join(", ")}`);
}

async function c3(ctx) {
	const pair = ctx.run.pair("c3");
	await pair.setUp();
	await pair.up();
	await ctx.sub("a cancelled change changes nothing, and a cancel with none pending is 409", () => c3Cancel(pair));
	await ctx.sub("a second change replaces the first", () => c3Replace(pair));
	await ctx.sub("a hub killed with a change pending: the change survives, is applied once after the boot", () => c3Restart(pair));
	await ctx.sub("a hub killed while a change is applied: the hook never has half of it", () => c3Atomic(pair));
}

// --- C4: the handoff's prompt --------------------------------------------------------------------------------

/** A 1x1 PNG: the smallest real image a context can carry. */
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const RESOURCE_TEXT = "QA-CA-C4 guide: the report has one page.";
const CONTEXT = "QA-CA-C4 context: the workflow builds a small report; keep the report in the folder.";

async function c4(ctx) {
	const pair = ctx.run.pair("c4");
	await pair.setUp();
	await pair.up();
	await ctx.sub("the prompt has the six parts in order, the index, the last three results, the cut, the redaction and the pending output once", async () => {
		const wf = await createWorkflow(pair, "c4");
		await pair.api("PATCH", `/api/workflows/${wf.id}/context`, { conversationContext: CONTEXT });
		// The context's image and a resource: a first step gets both, so the handoff brings both.
		const image = await pair.api("POST", `/api/workflows/${wf.id}/attachments`, { field: "context", filename: "qa-ca-c4.png", mime: "image/png", data: ONE_PIXEL_PNG });
		check(image.status === 200 && image.json?.attachment?.id, `C4: pin the context's image: HTTP ${image.status} ${short(image.json)}`);
		const set = await pair.api("POST", "/api/resourcesets", { name: "QA-CA-C4 set", resources: [{ name: "qa-ca-c4-guide", kind: "doc", description: "QA guide", content: RESOURCE_TEXT }] });
		check(set.status < 300 && set.json?.resourceSet?.id, `C4: create the resource set: HTTP ${set.status} ${short(set.json)}`);
		const attached = await pair.api("PATCH", `/api/workflows/${wf.id}/resourcesets`, { resourceSelections: [{ resourceSetId: set.json.resourceSet.id }] });
		check(attached.status === 200, `C4: attach the resource set: HTTP ${attached.status} ${short(attached.json)}`);
		const one = await addStep(pair, wf, "QA-CA-C4 one: answer in one word");
		const two = await addStep(pair, wf, "QA-CA-C4 two: a long answer [[QA-FAKE id=c4-two big=40000]]");
		const three = await addStep(pair, wf, "QA-CA-C4 three: a secret answer [[QA-FAKE id=c4-three secret]]");
		const four = await addStep(pair, wf, "QA-CA-C4 four: answer in one word");
		const standalone = await addStep(pair, wf, "QA-CA-C4 standalone output [[QA-FAKE id=c4-standalone]]", {
			kind: "standalone",
			standaloneRunner: "claude",
		});
		await startSteps(pair, wf, [one, two, three, four, standalone]);
		await waitDone(pair, wf, [one, two, three, four, standalone], "C4 the finished work");
		await settle();
		const answer = await patchAgent(pair, wf, CODEX);
		check(answer.json?.applied === true, `C4: the change at rest is applied: ${short(answer.json)}`);
		const next = await addStep(pair, wf, "QA-CA-C4 six: the step's own prompt");
		await startSteps(pair, wf, [next]);
		await waitDone(pair, wf, [next], "C4 the next step");
		const run = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C4 six: the step's own prompt"));
		check(run && run.as === "codex", "C4: the handoff run is on codex");
		const text = inputOf(run.text);
		await checkHandoff(text, { wf, pair, one, two, three, four, standalone, next });
		// Part 1 is what a first step gets: the image's file, as the context step got it, and the resource, before the note.
		const noteAt = text.indexOf("Another agent (claude) worked on this workflow before this conversation.");
		const contextRun = callsOf(pair, wf).find((c) => inputOf(c.text).includes(CONTEXT) && c.as === "claude");
		const imagePath = inputOf(contextRun.text).match(/(\/\S+\.png)/)?.[1];
		check(imagePath && fs.existsSync(imagePath), `C4: the context step names the image's file: ${short(imagePath)}`);
		check(text.includes(imagePath) && text.indexOf(imagePath) < noteAt, "C4: the handoff's context names the same image file, before the note");
		same(text.split(RESOURCE_TEXT).length - 1, 1, "C4: the resource is in the prompt once");
		check(text.indexOf(RESOURCE_TEXT) < noteAt, "C4: the resource comes with the context, before the note");
	});
	await ctx.sub("the second step of the new agent resumes its session, with no handoff", async () => {
		const wf = await createWorkflow(pair, "c4-second");
		const first = await addStep(pair, wf, "QA-CA-C4 second-first: answer in one word");
		await startSteps(pair, wf, [first]);
		await waitDone(pair, wf, [first], "C4 second: the first step");
		await patchAgent(pair, wf, CODEX);
		const a = await addStep(pair, wf, "QA-CA-C4 second-a: answer in one word");
		await startSteps(pair, wf, [a]);
		await waitDone(pair, wf, [a], "C4 second: a");
		const b = await addStep(pair, wf, "QA-CA-C4 second-b: answer in one word");
		await startSteps(pair, wf, [b]);
		await waitDone(pair, wf, [b], "C4 second: b");
		await settle();
		const runB = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C4 second-b"));
		const runA = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C4 second-a"));
		check(runB.resume !== null && runB.resume === runA.session, "C4 second: step b resumes the session of step a");
		check(!runB.text.includes("Another agent ("), "C4 second: step b has no handoff");
	});
}

/** Checks the six parts of the handoff, in order, and its details (see handoff.ts for the wording). */
async function checkHandoff(text, { wf, pair, one, two, three, four, standalone, next }) {
	const at = (needle) => {
		const i = text.indexOf(needle);
		check(i >= 0, `the prompt has "${needle.slice(0, 60)}"`);
		return i;
	};
	const p1 = at(CONTEXT);
	const p2 = at("Another agent (claude) worked on this workflow before this conversation.");
	const p3 = at("The steps of this workflow that have finished, with their number, title, status, the agent");
	const p4 = at("The results of the last three finished steps, newest first.");
	const p5 = at("The results of every step of this workflow are in the folder");
	const p6 = at("QA-CA-C4 six: the step's own prompt");
	check(p1 < p2 && p2 < p3 && p3 < p4 && p4 < p5 && p5 < p6, `the six parts are in order: ${[p1, p2, p3, p4, p5, p6].join(",")}`);
	const separator = text.indexOf("\n\n---\n\n", p5);
	check(separator > p5 && separator < p6, "the step's own prompt follows the separator after the folder part");

	// Part 3: one index line per finished step (the standalone step too), with number, title, status, agent and path.
	const { steps } = await detailOf(pair, wf);
	// The index names the finished work steps; the hub's context step is not one of them (handoff.ts: a context step never counts).
	// Only the steps finished BEFORE the handoff was built: the step the handoff is for is not one of them.
	const finished = steps.filter((s) => s.status === "done" && s.kind !== "context" && s.id !== next);
	for (const step of finished) {
		const title = step.description.split("\n")[0].slice(0, 120);
		const agent = step.ranWith?.runner ?? "";
		const line = `- Step ${step.orderIndex + 1}: ${title} — done — agent: ${agent} — \``;
		check(text.includes(line), `the index has a line for step ${step.orderIndex + 1} (${agent})`);
		const pathMatch = text.slice(text.indexOf(line) + line.length).match(/^([^`]+)`/);
		check(pathMatch && fs.existsSync(pathMatch[1]), `the index names an existing result file for step ${step.orderIndex + 1}`);
	}

	// Part 4: the last three finished steps (not the pending standalone output), newest first, between delimiters.
	const block = (n) => {
		const label = `STEP ${n} (`;
		const begin = text.indexOf(`----- BEGIN RESULT OF ${label}`);
		const end = text.indexOf(`----- END RESULT OF ${label}`);
		check(begin >= 0 && end > begin, `the results of step ${n} sit between BEGIN and END`);
		return text.slice(begin, end);
	};
	const b4 = text.indexOf("----- BEGIN RESULT OF STEP 4 (");
	const b3 = text.indexOf("----- BEGIN RESULT OF STEP 3 (");
	const b2 = text.indexOf("----- BEGIN RESULT OF STEP 2 (");
	check(b4 >= 0 && b3 > b4 && b2 > b3, "the last three results are there, newest first");
	check(text.indexOf("----- BEGIN RESULT OF STEP 1 (") < 0, "the first step, which is not among the last three, is not carried");
	const total = ["STEP 4", "STEP 3", "STEP 2"].reduce((sum, label) => {
		const begin = text.indexOf(`----- BEGIN RESULT OF ${label} (`);
		const bodyStart = text.indexOf("\n", begin) + 1;
		const bodyEnd = text.indexOf(`\n----- END RESULT OF ${label} (`, bodyStart);
		return sum + Buffer.byteLength(text.slice(bodyStart, bodyEnd), "utf8");
	}, 0);
	check(total <= 16 * 1024, `the three results are within 16 KiB: ${total} bytes`);
	const cut = text.match(/\[The result was cut to its first (\d+) bytes[^\]]*`([^`]+)`\]/);
	check(cut, "the 40 KB result says it is cut and names its file");
	check(fs.existsSync(cut[2]), "the cut result names a file that exists");
	check(fs.statSync(cut[2]).size >= 40000, "the file it names holds the whole answer");
	check(!text.includes("ghp_QAFAKESECRET"), "the secret of a result is not in the prompt");
	check(block(3).includes("QA-OK c4-three"), "step three is carried, with its answer, redacted");

	// The pending standalone output: once in the prompt, and not among the last three.
	const marker = "QA-OK c4-standalone";
	const count = text.split(marker).length - 1;
	same(count, 1, "the pending standalone output appears once in the prompt");
	void one; void two; void three; void four; void standalone; void next;
}

export const CASES_A = { c1, c2, c3, c4 };

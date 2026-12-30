/**
 * Cases C12 to C14 of the change-agent QA: the report to a fake target-server (rows A1 to A3, the usage of each session,
 * and a second start that sends nothing again), the validation, the permissions and the MCP tools, and the upgrade from a
 * copy of main (its database and its hooks.json, its workflows' arguments and prompts, and a start that sends nothing).
 */
import * as cp from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { check, same, short, until, wait } from "./check.mjs";
import { CODEX, addStep, callsOf, calls, createWorkflow, detailOf, inputOf, makePipeline, patchAgent, recordOf, release, settle, snapshotOf, startSteps, stepOf, textOf, waitDone, waitHeld, waitStep, waitWorkflow } from "./flow.mjs";
import { OwnerServer, WORKFLOW_PERMISSIONS } from "./owner.mjs";
import { CODEX_MODEL, HUB_DIR, NODE, REPO, invocationsOf } from "./stack.mjs";
import { AGENT_IDS, CODEX_LEVELS } from "./cases-c.mjs";
import { CaseFailure } from "./check.mjs";

// --- helpers --------------------------------------------------------------------------------------------------

/** The report events a capture stored, oldest first. */
const eventsOf = (capture) => capture.events;
/**
 * How many events about a workflow, a step or a usage snapshot the capture holds: a start on a database that has reported
 * sends none of them, so the count is the same before and after it.
 */
const workEventsOf = (capture) => eventsOf(capture).filter((e) => /^(workflow|step|usage)\./.test(e.kind)).length;
/** The events of one kind for a workflow, in the order the capture got them. */
const kindOf = (capture, kind, workflowId) => eventsOf(capture).filter((e) => e.kind === kind && (workflowId === undefined || e.workflow_id === workflowId));

/** Lets the reporter send what it has queued (its interval is short in this QA). */
const flushed = () => wait(2500);

/** The fake runs' session → agent map of a pair (what each session ran with). */
function agentOfSession(pair) {
	const map = new Map();
	for (const inv of invocationsOf(pair.state)) if (inv.session) map.set(inv.session, inv.as);
	return map;
}

// --- C12: the report -------------------------------------------------------------------------------------------

async function c12(ctx, capture) {
	const pair = ctx.run.pair("c12", { report: capture, reportInterval: 200 });
	await pair.setUp();
	await pair.up();

	await ctx.sub("a change applied at rest: workflow.updated with the new agent, then workflow.agent_changed with exactly its keys", async () => {
		const wf = await createWorkflow(pair, "c12-applied");
		const one = await addStep(pair, wf, "QA-CA-c12 applied one: answer in one word");
		await startSteps(pair, wf, [one]);
		await waitDone(pair, wf, [one], "C12 applied: step one");
		const later = await addStep(pair, wf, "QA-CA-c12 applied later: answer in one word");
		await pair.api("PUT", `/api/workflows/${wf.id}/selection`, { stepIds: [one, later] });
		const answer = await patchAgent(pair, wf, CODEX);
		check(answer.json?.applied === true, `C12 applied: the change at rest: ${short(answer.json)}`);
		await flushed();
		const mine = eventsOf(capture).filter((e) => e.workflow_id === wf.id && (e.kind === "workflow.updated" || e.kind === "workflow.agent_changed"));
		const updatedAt = mine.findIndex((e) => e.kind === "workflow.updated" && e.data?.agent === "codex");
		const changedAt = mine.findIndex((e) => e.kind === "workflow.agent_changed");
		check(updatedAt >= 0 && changedAt === updatedAt + 1, `C12 applied: workflow.agent_changed comes right after workflow.updated: ${mine.map((e) => e.kind).join(",")}`);
		const changed = mine[changedAt];
		same(Object.keys(changed.data).sort(), ["effort", "from", "model", "step_id", "step_number", "to"], "C12 applied: exactly the six keys");
		same(changed.data.from, "claude", "C12 applied: from");
		same(changed.data.to, "codex", "C12 applied: to");
		same(changed.data.model, CODEX_MODEL, "C12 applied: model");
		same(changed.data.effort, "high", "C12 applied: effort");
		same(changed.data.step_id, later, "C12 applied: the first step that will run with the new agent");
		// The number is the step's own: its order in the workflow, one more than its index (the hub's stepNumber).
		const laterStep = await stepOf(pair, wf, later);
		check(typeof laterStep.orderIndex === "number", `C12 applied: the step has its order: ${short(laterStep.orderIndex)}`);
		same(changed.data.step_number, laterStep.orderIndex + 1, "C12 applied: step_number is that step's number");
		same(changed.data.step_number, 2, "C12 applied: the second step of the workflow is number 2");
		check(!("agent" in changed.data), "C12 applied: no agent key");
		check(!("agent" in changed), "C12 applied: no agent key on the event");
	});

	await ctx.sub("a change with no model, no level and no pending step: null where the contract says", async () => {
		const wf = await createWorkflow(pair, "c12-nulls");
		const answer = await patchAgent(pair, wf, { runner: "codex" });
		check(answer.json?.applied === true, `C12 nulls: applied: ${short(answer.json)}`);
		await flushed();
		const changed = kindOf(capture, "workflow.agent_changed", wf.id)[0];
		check(changed, "C12 nulls: the change is reported");
		same(changed.data.model, null, "C12 nulls: model is null");
		same(changed.data.effort, null, "C12 nulls: effort is null");
		same(changed.data.step_id, null, "C12 nulls: no step is pending");
		same(changed.data.step_number, null, "C12 nulls: no step number");
	});

	await ctx.sub("a pending or a cancelled change sends neither event", async () => {
		const wf = await createWorkflow(pair, "c12-pending");
		const held = await addStep(pair, wf, "QA-CA-c12 pending held [[QA-FAKE id=c12-pending hold]]");
		await startSteps(pair, wf, [held]);
		await waitHeld(pair, "c12-pending", "C12 pending: the step");
		const pending = await patchAgent(pair, wf, CODEX);
		check(pending.json?.applied === false, "C12 pending: waits");
		await flushed();
		// Silence only means something once the capture has the workflow's own events: it has its creation.
		check(kindOf(capture, "workflow.created", wf.id).length === 1, "C12 pending: the capture receives this workflow's events");
		same(kindOf(capture, "workflow.agent_changed", wf.id).length, 0, "C12 pending: no workflow.agent_changed while it waits");
		same(eventsOf(capture).filter((e) => e.workflow_id === wf.id && e.kind === "workflow.updated" && e.data?.agent === "codex").length, 0, "C12 pending: no workflow.updated with the new agent while it waits");
		const cancel = await pair.api("DELETE", `/api/workflows/${wf.id}/agent`, undefined);
		check(cancel.status === 200, `C12 cancelled: DELETE: HTTP ${cancel.status}`);
		await flushed();
		check(kindOf(capture, "step.started", wf.id).length >= 1, "C12 cancelled: the capture still receives this workflow's events");
		release(pair, "c12-pending");
		await waitDone(pair, wf, [held], "C12 pending: the step ends");
		await flushed();
		same(kindOf(capture, "workflow.agent_changed", wf.id).length, 0, "C12 cancelled: no workflow.agent_changed for a cancelled change");
		same(eventsOf(capture).filter((e) => e.workflow_id === wf.id && e.kind === "workflow.updated" && e.data?.agent === "codex").length, 0, "C12 cancelled: no workflow.updated with the cancelled agent");
	});

	await ctx.sub("a change that waited is reported when it is applied, at the end of the step, once and in order", async () => {
		const wf = await createWorkflow(pair, "c12-waited");
		const held = await addStep(pair, wf, "QA-CA-c12 waited held [[QA-FAKE id=c12-waited hold]]");
		const next = await addStep(pair, wf, "QA-CA-c12 waited next: answer in one word");
		await startSteps(pair, wf, [held, next]);
		await waitHeld(pair, "c12-waited", "C12 waited: the step");
		const pending = await patchAgent(pair, wf, CODEX);
		check(pending.json?.applied === false, "C12 waited: the change waits");
		await flushed();
		same(kindOf(capture, "workflow.agent_changed", wf.id).length, 0, "C12 waited: nothing is reported while it waits");
		release(pair, "c12-waited");
		await waitDone(pair, wf, [held, next], "C12 waited: both steps end", 120_000);
		await flushed();
		const mine = eventsOf(capture).filter((e) => e.workflow_id === wf.id && (e.kind === "workflow.updated" || e.kind === "workflow.agent_changed"));
		const at = mine.findIndex((e) => e.kind === "workflow.agent_changed");
		same(mine.filter((e) => e.kind === "workflow.agent_changed").length, 1, "C12 waited: workflow.agent_changed once");
		same([mine[at - 1]?.kind, mine[at - 1]?.data?.agent], ["workflow.updated", "codex"], "C12 waited: right after workflow.updated with codex");
		same(mine[at].data, { from: "claude", to: "codex", model: CODEX_MODEL, effort: "high", step_id: next, step_number: 2 }, "C12 waited: the change's own data, with the next step");
		// The report came with the change, not with the next start of the hub: the next step's own events come after it.
		const all = eventsOf(capture).filter((e) => e.workflow_id === wf.id);
		const started = all.findIndex((e) => e.kind === "step.started" && (e.step_id === next || e.data?.step_id === next));
		check(started > all.findIndex((e) => e.kind === "workflow.agent_changed"), "C12 waited: the change is reported before the next step starts");
	});

	await ctx.sub("a retry with scope step sends no workflow.agent_changed; a retry from here on sends one", async () => {
		const wf = await createWorkflow(pair, "c12-retry");
		const failing = await addStep(pair, wf, "QA-CA-c12 retry failing [[QA-FAKE id=c12-retry]]", {
			acceptanceCriteria: "QA-CA-c12 the answer is a word [[QA-JUDGE id=c12-retry reject=1]]",
			maxRetries: 0,
		});
		await startSteps(pair, wf, [failing]);
		await waitStep(pair, wf, failing, ["failed"], "C12 retry: rejected", 120_000);
		const only = await pair.api("POST", `/api/workflows/${wf.id}/steps/${failing}/retry-agent`, { scope: "step", runner: "codex", model: CODEX_MODEL, effort: "high" });
		check(only.status === 200, `C12 retry: scope step: HTTP ${only.status} ${short(only.json)}`);
		await waitDone(pair, wf, [failing], "C12 retry: the step on codex", 120_000);
		await flushed();
		same(kindOf(capture, "workflow.agent_changed", wf.id).length, 0, "C12 retry: a retry with scope step sends no workflow.agent_changed");
		const again = await createWorkflow(pair, "c12-retry-wf");
		const failing2 = await addStep(pair, again, "QA-CA-c12 retry wf failing [[QA-FAKE id=c12-retry-wf]]", {
			acceptanceCriteria: "QA-CA-c12 the answer is a word [[QA-JUDGE id=c12-retry-wf reject=1]]",
			maxRetries: 0,
		});
		await startSteps(pair, again, [failing2]);
		await waitStep(pair, again, failing2, ["failed"], "C12 retry wf: rejected", 120_000);
		const whole = await pair.api("POST", `/api/workflows/${again.id}/steps/${failing2}/retry-agent`, { scope: "workflow", runner: "codex", model: CODEX_MODEL, effort: "high" });
		check(whole.status === 200 && whole.json?.applied === true, `C12 retry: scope workflow: HTTP ${whole.status} ${short(whole.json)}`);
		await waitDone(pair, again, [failing2], "C12 retry wf: the step on codex", 120_000);
		await flushed();
		same(kindOf(capture, "workflow.agent_changed", again.id).length, 1, "C12 retry: a retry from here on sends workflow.agent_changed once");
	});

	await ctx.sub("recovery_agent is in workflow.created, workflow.updated and workflow.plan: null for the workflow's agent", async () => {
		const own = await createWorkflow(pair, "c12-recovery-own");
		const agented = await createWorkflow(pair, "c12-recovery-agent", { body: { recoveryRunner: "codex", recoveryModel: CODEX_MODEL, recoveryEffort: "high" } });
		await flushed();
		const createdOwn = kindOf(capture, "workflow.created", own.id)[0];
		const createdAgent = kindOf(capture, "workflow.created", agented.id)[0];
		check(createdOwn && "recovery_agent" in createdOwn.data, "C12 recovery: workflow.created carries recovery_agent");
		same(createdOwn.data.recovery_agent, null, "C12 recovery: null for the workflow's own agent");
		same(createdAgent.data.recovery_agent, "codex", "C12 recovery: the recovery's agent at creation");
		const set = await pair.api("PATCH", `/api/workflows/${own.id}/recovery-agent`, { recoveryRunner: "codex", recoveryModel: CODEX_MODEL, recoveryEffort: "high" });
		check(set.status === 200, `C12 recovery: set the recovery agent: HTTP ${set.status} ${short(set.json)}`);
		await flushed();
		const updated = kindOf(capture, "workflow.updated", own.id).filter((e) => e.data?.recovery_agent === "codex");
		check(updated.length >= 1, "C12 recovery: workflow.updated carries the recovery agent after it is set");
		// The value, not only the key: the workflow's own recovery agent is codex in its plan, and a workflow with no recovery
		// agent of its own sends null. A plain workflow gets a step, so that its plan is reported.
		const plan = kindOf(capture, "workflow.plan", agented.id);
		check(plan.length >= 1 && plan.every((e) => "recovery_agent" in e.data), `C12 recovery: every workflow.plan carries recovery_agent (${plan.length})`);
		same(plan.map((e) => e.data.recovery_agent).filter((v) => v !== "codex"), [], "C12 recovery: every workflow.plan of the codex recovery says codex");
		const plain = await createWorkflow(pair, "c12-recovery-plain");
		await addStep(pair, plain, "QA-CA-c12 plain step: answer in one word");
		await flushed();
		const plainPlan = kindOf(capture, "workflow.plan", plain.id);
		check(plainPlan.length >= 1, "C12 recovery: the plain workflow's plan is reported");
		same(plainPlan.map((e) => e.data.recovery_agent).filter((v) => v !== null), [], "C12 recovery: a workflow plan with no recovery agent of its own says null");
	});

	await ctx.sub("the usage of each session names the agent that ran it", async () => {
		const usage = eventsOf(capture).filter((e) => e.kind === "usage.snapshot");
		check(usage.length >= 1, `C12 usage: the usage events of the runs are reported (${usage.length})`);
		const sessions = agentOfSession(pair);
		for (const event of usage) {
			const expected = sessions.get(event.session_id);
			if (!expected) continue;
			same(event.data?.agent, expected, `C12 usage: session ${String(event.session_id).slice(0, 8)} names its agent`);
		}
		const named = new Set(usage.map((e) => sessions.get(e.session_id)).filter(Boolean));
		check(named.has("claude") && named.has("codex"), `C12 usage: both agents' sessions are reported: ${[...named].join(",")}`);
	});

	await ctx.sub("a hub that starts on a database that already reported sends nothing again", async () => {
		// The first start announces what was never announced (a workflow's creation sends only its own event): that is the
		// normal announce. The database has then reported, so the second start, and the one after it, send no workflow event.
		await flushed();
		await pair.restartHub();
		await wait(4000);
		await flushed();
		const reported = workEventsOf(capture);
		await pair.restartHub();
		await wait(4000);
		await flushed();
		const again = workEventsOf(capture);
		same(again, reported, "C12 restart: a start on a database that already reported sends no workflow event");
	});
	return pair;
}

// --- C13: validation, permissions and MCP ----------------------------------------------------------------------

/**
 * Each refusal of PATCH /agent is the create route's own answer for the same value, and it changes nothing. A missing runner
 * is the one refusal the create route does not make: it keeps its own message.
 */
async function c13Refusals(pair) {
	const wf = await createWorkflow(pair, "c13-refusals");
	// Each row: the agent body, the create route's body for the same value, and the texts the refusal must have (written
	// here, not taken from the answer). `exact` is main's own text, kept as it is (B1 asks for the create route's messages).
	const rows = [
		{ name: "unknown runner", agent: { runner: "nope" }, create: { runner: "nope" }, must: ["invalid runner", AGENT_IDS] },
		{ name: "agent not installed", agent: { runner: "free-code" }, create: { runner: "free-code" }, must: ["is not installed", "install it", "docker"] },
		{ name: "model not enabled", agent: { runner: "codex", model: "not-enabled-model" }, create: { runner: "codex", model: "not-enabled-model" }, must: ["is not enabled", "Settings > Agent models"] },
		{ name: "non-string model", agent: { runner: "codex", model: 5 }, create: { runner: "codex", model: 5 }, must: ["expected a model id string"] },
		{ name: "malformed model id", agent: { runner: "codex", model: "bad model!" }, create: { runner: "codex", model: "bad model!" }, exact: "invalid model id" },
		{ name: "level the agent does not have", agent: { runner: "codex", effort: "turbo" }, create: { runner: "codex", effort: "turbo" }, must: [`allowed: ${CODEX_LEVELS}`] },
		{ name: "level on an agent without levels", agent: { runner: "cursor", effort: "high" }, create: { runner: "cursor", effort: "high" }, must: ["its effort goes in the model id"] },
		{ name: "non-string level", agent: { runner: "codex", effort: 3 }, create: { runner: "codex", effort: 3 }, must: ["expected a level string"] },
		{ name: "another agent's recovery model", agent: { runner: "codex", recoveryModel: "claude-opus-5-6" }, create: { runner: "codex", recoveryModel: "claude-opus-5-6" }, must: ["recoveryModel:", "is not enabled", "Settings > Agent models"] },
		{ name: "recovery level that does not exist", agent: { runner: "codex", recoveryEffort: "turbo" }, create: { runner: "codex", recoveryEffort: "turbo" }, must: ["invalid recoveryEffort", `allowed: ${CODEX_LEVELS}`] },
		{ name: "copilot in docker without its token", agent: { runner: "copilot" }, create: { runner: "copilot", sandbox: "docker" }, docker: true, must: ["copilot_token_required", "paste a token"] },
	];
	const docker = await createWorkflow(pair, "c13-docker", { body: { sandbox: "docker" } });
	for (const row of rows) {
		const before = await snapshotOf(pair, wf);
		const dockerRow = row.docker === true;
		const target = dockerRow ? docker : wf;
		const beforeTarget = dockerRow ? await snapshotOf(pair, docker) : before;
		const answer = await patchAgent(pair, target, row.agent);
		const created = await pair.api("POST", "/api/workflows", { name: "QA-CA-c13-create", workdir: wf.dir, permissionMode: "auto", ...row.create });
		check(answer.status === 400, `C13 ${row.name}: PATCH is a 400: HTTP ${answer.status} ${short(answer.json)}`);
		check(created.status === 400, `C13 ${row.name}: the create route refuses it too: HTTP ${created.status} ${short(created.json)}`);
		same(answer.json?.error, created.json?.error, `C13 ${row.name}: the same message as the create route`);
		if (row.exact !== undefined) same(answer.json?.error, row.exact, `C13 ${row.name}: main's own text`);
		for (const part of row.must ?? []) check(textOf(answer).includes(part), `C13 ${row.name}: the refusal says ${JSON.stringify(part)}: ${short(textOf(answer))}`);
		const after = await snapshotOf(pair, target);
		same(after, dockerRow ? beforeTarget : before, `C13 ${row.name}: nothing changed`);
	}
	// Docker unavailable: the same refusal the create route gives, and nothing changes on the docker workflow.
	// Docker goes down while the hub runs: the hub refreshes its docker answer every 60 s (daemon.ts), main's behaviour and
	// the same for the create route, so the agent change is refused within that period, with the create route's own message.
	// This is not a bug, so the hub is not changed; the check waits for that refresh and needs no restart.
	fs.writeFileSync(path.join(pair.state, "docker-down"), "1");
	try {
		const beforeDown = await snapshotOf(pair, docker);
		// The probe is a copilot change: while docker still looks up it is refused for the missing token, and changes nothing.
		const refused = await until("C13 docker not available: the agent change is refused within one refresh (60 s)", async () => {
			const probe = await patchAgent(pair, docker, { runner: "copilot" });
			return /docker is not available/.test(String(probe.json?.error ?? "")) ? probe : null;
		}, 100_000, 3000);
		check(refused, "C13 docker not available: refused with the docker message");
		check(textOf(refused).includes("Start Docker"), `C13 docker not available: the refusal says to start Docker: ${short(textOf(refused))}`);
		const down = await patchAgent(pair, docker, { runner: "codex" });
		same(down.status, 400, "C13 docker not available: the agent change is a 400");
		const createDown = await pair.api("POST", "/api/workflows", { name: "QA-CA-c13-docker-down", workdir: wf.dir, permissionMode: "auto", runner: "codex", sandbox: "docker" });
		check(createDown.status === 400, `C13 docker not available: the create route refuses it: HTTP ${createDown.status}`);
		same(down.json?.error, createDown.json?.error, "C13 docker not available: the same message as the create route");
		same(await snapshotOf(pair, docker), beforeDown, "C13 docker not available: nothing changed");
	} finally {
		fs.rmSync(path.join(pair.state, "docker-down"), { force: true });
	}
	// The current agent: a 400 of its own (its model and level have their own controls).
	const current = await patchAgent(pair, wf, { runner: "claude" });
	check(current.status === 400, `C13 current agent: HTTP ${current.status}`);
	// A missing runner: the create route takes claude, so its message is the change's own.
	const missing = await patchAgent(pair, wf, { model: "claude-opus-5-6" });
	check(missing.status === 400 && /runner is required/.test(String(missing.json?.error ?? "")), `C13 missing runner: its own message: ${short(missing.json)}`);
	same((await snapshotOf(pair, wf)).agentChange, null, "C13 missing runner: nothing is pending");
}

/** Refusals of the retry and the recovery's agent change nothing either. */
async function c13Retry(pair) {
	const wf = await createWorkflow(pair, "c13-retry");
	const done = await addStep(pair, wf, "QA-CA-c13 done: answer in one word");
	await startSteps(pair, wf, [done]);
	await waitDone(pair, wf, [done], "C13 retry: done");
	const before = await snapshotOf(pair, wf);
	const notFailed = await pair.api("POST", `/api/workflows/${wf.id}/steps/${done}/retry-agent`, { scope: "workflow", runner: "codex", model: null, effort: null });
	check(notFailed.status === 400, `C13 retry: a step that is not failed is refused: HTTP ${notFailed.status}`);
	const badScope = await pair.api("POST", `/api/workflows/${wf.id}/steps/${done}/retry-agent`, { scope: "everywhere", runner: "codex", model: null, effort: null });
	check(badScope.status === 400, `C13 retry: an invalid scope is refused: HTTP ${badScope.status}`);
	same(await snapshotOf(pair, wf), before, "C13 retry: nothing changed");

	// B5: the Failure recovery's own agent. Each refusal is the create route's answer for the same value, says what is
	// allowed (the texts are written here), and changes nothing. `exact` is main's own text.
	const recoveryRows = [
		{ name: "an unknown recoveryRunner", body: { recoveryRunner: "nope" }, must: ["invalid recoveryRunner", AGENT_IDS] },
		{ name: "a recoveryRunner that is not a string", body: { recoveryRunner: 7 }, must: ["invalid recoveryRunner", AGENT_IDS] },
		{ name: "a recovery agent that is not installed", body: { recoveryRunner: "free-code" }, must: ["is not installed", "install it", "docker"] },
		{ name: "another agent's recovery model", body: { recoveryRunner: "codex", recoveryModel: "claude-opus-5-6" }, must: ["recoveryModel:", "is not enabled", "Settings > Agent models"] },
		{ name: "a malformed recovery model id", body: { recoveryRunner: "codex", recoveryModel: "bad model!" }, exact: "invalid recoveryModel id" },
		{ name: "a recovery model that is not a string", body: { recoveryRunner: "codex", recoveryModel: 5 }, must: ["invalid recoveryModel (expected a model id string)"] },
		{ name: "a recovery level the agent does not have", body: { recoveryRunner: "codex", recoveryEffort: "turbo" }, must: ["invalid recoveryEffort", `allowed: ${CODEX_LEVELS}`] },
		{ name: "a recovery level that is not a string", body: { recoveryRunner: "codex", recoveryEffort: 3 }, must: ["expected a level string"] },
	];
	for (const row of recoveryRows) {
		const beforeRecovery = await snapshotOf(pair, wf);
		const answer = await pair.api("PATCH", `/api/workflows/${wf.id}/recovery-agent`, { recoveryModel: null, recoveryEffort: null, ...row.body });
		const created = await pair.api("POST", "/api/workflows", { name: "QA-CA-c13-recovery", workdir: wf.dir, permissionMode: "auto", runner: "claude", recoveryModel: null, recoveryEffort: null, ...row.body });
		check(answer.status === 400, `C13 B5 ${row.name}: PATCH is a 400: HTTP ${answer.status} ${short(answer.json)}`);
		check(created.status === 400, `C13 B5 ${row.name}: the create route refuses it too: HTTP ${created.status} ${short(created.json)}`);
		same(answer.json?.error, created.json?.error, `C13 B5 ${row.name}: the same message as the create route`);
		if (row.exact !== undefined) same(answer.json?.error, row.exact, `C13 B5 ${row.name}: main's own text`);
		for (const part of row.must ?? []) check(textOf(answer).includes(part), `C13 B5 ${row.name}: the refusal says ${JSON.stringify(part)}: ${short(textOf(answer))}`);
		same(await snapshotOf(pair, wf), beforeRecovery, `C13 B5 ${row.name}: nothing changed`);
	}
	same(await snapshotOf(pair, wf), before, "C13 recovery: nothing changed");
}

/** Waits until the hub enforces exactly these permissions (its owner's answers arrive on the sync heartbeat). */
async function waitPermissions(pair, list) {
	await until(`C13 owner: the hub enforces ${list.join(", ") || "no permission"}`, async () => {
		const res = await pair.api("GET", "/api/permissions");
		const got = [...(res.json?.permissions ?? [])].sort();
		const want = [...list].sort();
		return res.json?.mode === "enforced" && JSON.stringify(got) === JSON.stringify(want) ? true : null;
	}, 60_000, 500);
}

/** A refusal names the missing permission, and nothing of the workflow changed. */
function refusedFor(res, permission, what) {
	same(res.status, 403, `${what}: HTTP 403`);
	same(res.json?.permission, permission, `${what}: names ${permission}`);
}

/**
 * Each permission removed alone: the routes that need it answer 403 naming it, and the others still answer. The hub is
 * linked to an owner server whose answers carry the permissions the case sets (the hub enforces them from the next heartbeat).
 */
async function c13Owner(ctx) {
	const owner = new OwnerServer();
	await owner.start(ctx.run.used);
	const pair = ctx.run.pair("c13o", { owner });
	try {
		await pair.setUp();
		await pair.up();
		await waitPermissions(pair, WORKFLOW_PERMISSIONS);
		// Set-up with every permission: the workflows the checks use, each with a pending step (not failed, not run).
		const names = ["c13o-a", "c13o-b", "c13o-c", "c13o-d"];
		const wfs = {};
		for (const name of names) {
			const wf = await createWorkflow(pair, name);
			const step = await addStep(pair, wf, `QA-CA-${name} pending step: answer in one word`);
			wfs[name] = { wf, step };
		}
		const setPermissions = async (list) => {
			owner.setPermissions(list);
			await waitPermissions(pair, list);
		};
		const all = WORKFLOW_PERMISSIONS;
		const without = (permission) => all.filter((id) => id !== permission);

		await ctx.sub("without client.workflows.manage: the agent, its cancel and the recovery's agent are 403 naming it, and nothing changes", async () => {
			await setPermissions(without("client.workflows.manage"));
			const { wf, step } = wfs["c13o-a"];
			const before = await snapshotOf(pair, wf);
			refusedFor(await patchAgent(pair, wf, { runner: "codex", model: CODEX_MODEL, effort: "high" }), "client.workflows.manage", "C13 owner: PATCH agent");
			refusedFor(await pair.api("DELETE", `/api/workflows/${wf.id}/agent`, undefined), "client.workflows.manage", "C13 owner: DELETE agent");
			refusedFor(await pair.api("PATCH", `/api/workflows/${wf.id}/recovery-agent`, { recoveryRunner: "codex", recoveryModel: null, recoveryEffort: null }), "client.workflows.manage", "C13 owner: PATCH recovery-agent");
			refusedFor(await pair.api("POST", `/api/workflows/${wf.id}/steps/${step}/retry-agent`, { scope: "workflow", runner: "codex", model: null, effort: null }), "client.workflows.manage", "C13 owner: retry from here on");
			// This step's retry needs only steps.edit and execute: it is past the permission and refused for being not failed.
			const onlyStep = await pair.api("POST", `/api/workflows/${wf.id}/steps/${step}/retry-agent`, { scope: "step", runner: "codex", model: null, effort: null });
			same(onlyStep.status, 400, "C13 owner: retry of this step is not refused by manage: it is not failed");
			same(await snapshotOf(pair, wf), before, "C13 owner: nothing changed");
		});

		await ctx.sub("without client.workflows.steps.edit: the retry is 403 naming it, and the agent change still works with manage", async () => {
			await setPermissions(without("client.workflows.steps.edit"));
			const { wf, step } = wfs["c13o-b"];
			refusedFor(await pair.api("POST", `/api/workflows/${wf.id}/steps/${step}/retry-agent`, { scope: "step", runner: "codex", model: null, effort: null }), "client.workflows.steps.edit", "C13 owner: retry without steps.edit");
			const applied = await patchAgent(pair, wf, { runner: "codex", model: CODEX_MODEL, effort: "high" });
			same(applied.status, 200, "C13 owner: the agent change needs only manage");
			same(applied.json?.applied, true, "C13 owner: applied at rest");
		});

		await ctx.sub("without client.workflows.execute: the retry is 403 naming it", async () => {
			await setPermissions(without("client.workflows.execute"));
			const { wf, step } = wfs["c13o-c"];
			refusedFor(await pair.api("POST", `/api/workflows/${wf.id}/steps/${step}/retry-agent`, { scope: "step", runner: "codex", model: null, effort: null }), "client.workflows.execute", "C13 owner: retry without execute");
		});

		await ctx.sub("with no workflow permission: the first one missing is named, and nothing changes", async () => {
			await setPermissions([]);
			const { wf, step } = wfs["c13o-d"];
			const before = await snapshotOf(pair, wf);
			refusedFor(await patchAgent(pair, wf, { runner: "codex" }), "client.workflows.manage", "C13 owner: PATCH agent with nothing granted");
			refusedFor(await pair.api("POST", `/api/workflows/${wf.id}/steps/${step}/retry-agent`, { scope: "step", runner: "codex", model: null, effort: null }), "client.workflows.steps.edit", "C13 owner: retry with nothing granted");
			same(await snapshotOf(pair, wf), before, "C13 owner: nothing changed");
		});

		await ctx.sub("with every permission: the routes are not refused by the owner", async () => {
			await setPermissions(all);
			const { wf, step } = wfs["c13o-d"];
			const changed = await patchAgent(pair, wf, { runner: "codex" });
			same(changed.status, 200, "C13 owner: PATCH agent with every permission");
			const noChange = await pair.api("DELETE", `/api/workflows/${wf.id}/agent`, undefined);
			same(noChange.status, 409, "C13 owner: DELETE with nothing pending is 409, not 403");
			same(noChange.json?.error, "no_agent_change", "C13 owner: 409 no_agent_change");
			const retry = await pair.api("POST", `/api/workflows/${wf.id}/steps/${step}/retry-agent`, { scope: "step", runner: "codex", model: null, effort: null });
			same(retry.status, 400, "C13 owner: retry with every permission is refused only for being not failed");
		});
	} finally {
		owner.stop();
	}
}

/** Starts the MCP server of this repository, and calls one of its tools by JSON-RPC over stdio. */
function mcpClient(pair) {
	const child = cp.spawn(NODE, [path.join(REPO, "mcp", "target-mcp.mjs")], {
		env: { ...pair.env(), TARGET_HUB_URL: pair.hub, TARGET_ADMIN_TOKEN: pair.token },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const pending = new Map();
	let buffer = "";
	child.stdout.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		let index;
		while ((index = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (!line) continue;
			const msg = JSON.parse(line);
			const resolve = pending.get(msg.id);
			if (resolve) {
				pending.delete(msg.id);
				resolve(msg);
			}
		}
	});
	let id = 0;
	const send = (method, params) =>
		new Promise((resolve) => {
			id += 1;
			pending.set(id, resolve);
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	return {
		child,
		async init() {
			await send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qa", version: "0" } });
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
		},
		call: (name, args) => send("tools/call", { name, arguments: args }),
		list: () => send("tools/list", {}),
		stop: () => child.kill("SIGTERM"),
	};
}

/** Every MCP tool of this change reaches the hub with its method, path and body. */
async function c13Mcp(pair) {
	const mcp = mcpClient(pair);
	try {
		await mcp.init();
		const listed = await mcp.list();
		const names = (listed.result?.tools ?? []).map((t) => t.name);
		for (const name of ["set_workflow_agent", "cancel_workflow_agent_change", "retry_step_with_agent", "set_recovery_agent"]) {
			check(names.includes(name), `C13 MCP: ${name} is listed`);
		}
		const created = await mcp.call("create_workflow", {
			name: "QA-CA-c13-mcp-create",
			workdir: pair.workRoot,
			runner: "claude",
			permissionMode: "auto",
			recoveryRunner: "codex",
			recoveryModel: CODEX_MODEL,
		});
		check(!created.result?.isError, `C13 MCP create_workflow: ${short(created.result)}`);
		const mcpWf = JSON.parse(created.result.content[0].text);
		const wf = { id: mcpWf.workflow?.id ?? mcpWf.id, label: "mcp-create", folder: "mcp" };
		same((await detailOf(pair, wf)).workflow.recoveryRunner, "codex", "C13 MCP create_workflow reaches the hub with recoveryRunner");

		const clone = await mcp.call("clone_workflow", { workflowId: wf.id, recoveryRunner: "claude" });
		check(!clone.result?.isError, `C13 MCP clone_workflow: ${short(clone.result)}`);
		const cloned = JSON.parse(clone.result.content[0].text);
		const cloneId = cloned.workflow?.id ?? cloned.id;
		same((await detailOf(pair, { id: cloneId, label: "clone" })).workflow.recoveryRunner, "claude", "C13 MCP clone_workflow reaches the hub with recoveryRunner");

		const held = await createWorkflow(pair, "c13-mcp-held");
		const step = await addStep(pair, held, "QA-CA-c13 mcp held [[QA-FAKE id=c13-mcp hold]]");
		await startSteps(pair, held, [step]);
		await waitHeld(pair, "c13-mcp", "C13 MCP: the held step");
		const set = await mcp.call("set_workflow_agent", { workflowId: held.id, runner: "codex", model: CODEX_MODEL, effort: "high" });
		check(!set.result?.isError, `C13 MCP set_workflow_agent: ${short(set.result)}`);
		same((await detailOf(pair, held)).workflow.agentChange?.runner, "codex", "C13 MCP set_workflow_agent reaches the hub: pending");
		const cancel = await mcp.call("cancel_workflow_agent_change", { workflowId: held.id });
		check(!cancel.result?.isError, `C13 MCP cancel_workflow_agent_change: ${short(cancel.result)}`);
		same((await detailOf(pair, held)).workflow.agentChange, null, "C13 MCP cancel reaches the hub: cancelled");
		release(pair, "c13-mcp");
		await waitDone(pair, held, [step], "C13 MCP: the held step ends");

		const recovery = await mcp.call("set_recovery_agent", { workflowId: held.id, recoveryRunner: "codex", recoveryModel: CODEX_MODEL, recoveryEffort: "low" });
		check(!recovery.result?.isError, `C13 MCP set_recovery_agent: ${short(recovery.result)}`);
		same((await detailOf(pair, held)).workflow.recoveryRunner, "codex", "C13 MCP set_recovery_agent reaches the hub");

		const failing = await createWorkflow(pair, "c13-mcp-retry");
		const failed = await addStep(pair, failing, "QA-CA-c13 mcp retry [[QA-FAKE id=c13-mcp-retry]]", {
			acceptanceCriteria: "QA-CA-c13 the answer is a word [[QA-JUDGE id=c13-mcp-retry reject=1]]",
			maxRetries: 0,
		});
		await startSteps(pair, failing, [failed]);
		await waitStep(pair, failing, failed, ["failed"], "C13 MCP retry: rejected", 120_000);
		const retry = await mcp.call("retry_step_with_agent", { workflowId: failing.id, stepId: failed, scope: "step", runner: "codex", model: CODEX_MODEL, effort: "high" });
		check(!retry.result?.isError, `C13 MCP retry_step_with_agent: ${short(retry.result)}`);
		await waitDone(pair, failing, [failed], "C13 MCP retry: the step on codex", 120_000);
	} finally {
		mcp.stop();
	}
}

async function c13(ctx) {
	const pair = ctx.run.pair("c13");
	await pair.setUp();
	await pair.up();
	await ctx.sub("every refusal of the agent change is the create route's answer, and changes nothing", () => c13Refusals(pair));
	await ctx.sub("the retry and the recovery's agent refuse what the create route refuses, and change nothing", () => c13Retry(pair));
	await c13Owner(ctx);
	await ctx.sub("every MCP tool of this change reaches the hub", () => c13Mcp(pair));
}

// --- C14: the upgrade from main ----------------------------------------------------------------------------------

/** A copy of main in a folder of the run: its hub, with the dependencies of this checkout linked in. */
function copyOfMain(root) {
	const dir = path.join(root, "main-src");
	fs.mkdirSync(dir, { recursive: true });
	const tar = cp.spawnSync("sh", ["-c", `git -C "${REPO}" archive main | tar -x -C "${dir}"`], { encoding: "utf8" });
	if (tar.status !== 0) throw new CaseFailure(`copy main: ${tar.stderr}`);
	const deps = path.join(REPO, "hub", "node_modules");
	if (fs.existsSync(deps)) fs.symlinkSync(deps, path.join(dir, "hub", "node_modules"));
	// The broker checkout is gitignored, so git archive leaves it out: main's hub looks for the runners' adapters in it.
	fs.symlinkSync(path.join(REPO, "vendor"), path.join(dir, "vendor"));
	return path.join(dir, "hub");
}

/** The prompt of a run with its identities made stable, so two runs of the same step can be compared. */
function stable(text, names) {
	let out = text;
	for (const name of names) if (name) out = out.split(name).join("<folder>");
	return out
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
		.replace(/qa-ca-c14-[0-9a-f]{6,}/g, "qa-ca-c14-<agent>")
		.replace(/c14-[a-z0-9]{6}/g, "c14-<folder>")
		.replace(/-[0-9a-f]{8}(?=\/)/g, "-<id8>");
}

async function c14(ctx, capture) {
	const mainHub = copyOfMain(ctx.run.root);
	const pair = ctx.run.pair("c14", { report: capture, reportInterval: 200, hubDir: mainHub });
	await pair.setUp();
	await pair.up();
	// The hub probes which agents are installed at its start: the workflows are created once it has the answer.
	await until("C14: the hub sees claude installed", async () => {
		const res = await pair.api("GET", "/api/runners");
		return (res.json?.runners ?? []).some((r) => r.id === "claude" && r.installed) ? true : null;
	}, 60_000);
	// Two equal workflows on main, the same context and the same first step done on main. The second step of one runs on
	// main, the second step of the other runs on the current hub, from main's database and hooks.json.
	const SECOND = "QA-CA-C14 second step: answer in one word";
	const state = {};
	await ctx.sub("a database and a hooks.json made by main: the workflows load and run", async () => {
		for (const label of ["c14a", "c14b"]) {
			const wf = await createWorkflow(pair, label);
			await pair.api("PATCH", `/api/workflows/${wf.id}/context`, { conversationContext: "QA-CA-C14 the context of the main run." });
			const first = await addStep(pair, wf, "QA-CA-C14 first step: answer in one word");
			await startSteps(pair, wf, [first]);
			await waitDone(pair, wf, [first], `C14 main: the first step of ${label}`);
			const firstRun = callsOf(pair, wf).find((c) => c.text.includes("QA-CA-C14 first step"));
			check(firstRun, `C14 main: the first run of ${label} is recorded`);
			state[label] = { wf, first, session: firstRun.session };
		}
		await settle();
		// The second step of A runs on main: its arguments and prompt are the reference.
		const a = state.c14a;
		const secondA = await addStep(pair, a.wf, SECOND);
		await startSteps(pair, a.wf, [secondA]);
		await waitDone(pair, a.wf, [secondA], "C14 main: the second step of A");
		await settle();
		const runA = callsOf(pair, a.wf).find((c) => c.text.includes("QA-CA-C14 second step"));
		check(runA, "C14 main: the run of A's second step is recorded");
		same(runA.resume, a.session, "C14 main: A's second step resumes A's first session");
		state.runA = { args: runA.args, prompt: stable(inputOf(runA.text), [a.wf.folder, a.wf.label]), session: runA.session };
		// Main's own start announces what it has not sent yet: after it, main's database has reported.
		await pair.restartHub();
		await wait(4000);
		await flushed();
		// Silence means something only when the capture holds main's own workflow events.
		check(kindOf(capture, "workflow.created").length >= 1, "C14: the capture received main's workflow events");
		const workBefore = workEventsOf(capture);
		await pair.stopHub();
		pair.hubDir = HUB_DIR;
		pair.startHub();
		await pair.waitHub();
		await wait(4000);
		await flushed();
		same(workEventsOf(capture), workBefore, "C14 start: the current hub sends no event about a workflow, a step or usage on a database main has reported");
		const back = await detailOf(pair, state.c14b.wf);
		same(back.steps.find((s) => s.id === state.c14b.first)?.status, "done", "C14 start: the workflow of main loads with its steps");
		same(back.workflow.harness, "claude", "C14 start: its agent is read from main's hook");
	});

	await ctx.sub("the current hub runs the second step of the other workflow with the same arguments and prompt as main", async () => {
		check(state.runA && state.c14b, "C14 current: main's run and workflow are known");
		const b = state.c14b;
		const secondB = await addStep(pair, b.wf, SECOND);
		await startSteps(pair, b.wf, [secondB]);
		await waitDone(pair, b.wf, [secondB], "C14 current: the second step of B");
		await settle();
		const runB = callsOf(pair, b.wf).find((c) => c.text.includes("QA-CA-C14 second step"));
		check(runB, "C14 current: the run of B's second step is recorded");
		same(runB.args.map((x) => stable(x, [b.wf.folder, b.wf.label])), state.runA.args.map((x) => stable(x, [state.c14a.wf.folder, state.c14a.wf.label])), "C14: the arguments are the same as main's run");
		same(stable(inputOf(runB.text), [b.wf.folder, b.wf.label]), state.runA.prompt, "C14: the prompt is the same as main's run");
		same(runB.resume, b.session, "C14 current: B's second step resumes B's own first session");
		check(b.session !== state.c14a.session, "C14: the two workflows have their own sessions");
	});

	await ctx.sub("a workflow of main's database goes on in its own session", async () => {
		check(state.runA, "C14 continue: main's run of A is known");
		const a = state.c14a;
		const next = await addStep(pair, a.wf, "QA-CA-C14 continued: answer in one word");
		await startSteps(pair, a.wf, [next]);
		await waitDone(pair, a.wf, [next], "C14 continue: the next step of A");
		await settle();
		const run = callsOf(pair, a.wf).find((c) => c.text.includes("QA-CA-C14 continued"));
		check(run, "C14 continue: the step ran");
		same(run.resume, state.runA.session, "C14 continue: it resumes the session main left");
	});
	return pair;
}

export const CASES_D = {
	c12: async (ctx) => {
		const capture = await ctx.run.capture();
		await c12(ctx, capture);
	},
	c13,
	c14: async (ctx) => {
		const capture = await ctx.run.capture();
		await c14(ctx, capture);
	},
};

export { detailOf, same, until };

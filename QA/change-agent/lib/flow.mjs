/**
 * Workflow helpers of the change-agent QA: workflows, steps, starts, reads of a workflow's state, the fake CLIs'
 * records and holds. Every call is the hub's own route with the pair's admin token; the QA answers nothing itself.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CODEX_MODEL, invocationsOf, promptOf } from "./stack.mjs";
import { CaseFailure, check, short, until, wait } from "./check.mjs";

/** The model and level the cases give a codex workflow and a codex step (enabled by the hub's default allowlist). */
export const CODEX = { runner: "codex", model: CODEX_MODEL, effort: "high" };
export const CLAUDE = { runner: "claude", model: null, effort: null };

/** A workflow of a pair with its own folder (the fake CLIs name each run by its folder). */
export async function createWorkflow(pair, label, options = {}) {
	const dir = path.join(pair.workRoot, `${label}-${Math.random().toString(36).slice(2, 8)}`);
	fs.mkdirSync(dir, { recursive: true });
	const body = {
		name: `QA-CA-${label}`,
		workdir: dir,
		runner: options.runner ?? "claude",
		sandbox: "host",
		permissionMode: "auto",
		...(options.model !== undefined ? { model: options.model } : {}),
		...(options.effort !== undefined ? { effort: options.effort } : {}),
		...(options.body ?? {}),
	};
	const res = await pair.api("POST", "/api/workflows", body);
	check(res.status === 200 && res.json?.workflow?.id, `create workflow ${label}: HTTP ${res.status} ${short(res.json)}`);
	return { id: res.json.workflow.id, dir, folder: path.basename(dir), label };
}

/** A step of a workflow: its description and options (manualReview, acceptanceCriteria, maxRetries, …). */
export async function addStep(pair, wf, description, options = {}) {
	const body = { description, useSubagent: false, maxRetries: 0, recoverOnFailure: false, ...options };
	const res = await pair.api("POST", `/api/workflows/${wf.id}/steps`, body);
	check(res.status === 200 && res.json?.step?.id, `add a step: HTTP ${res.status} ${short(res.json)}`);
	return res.json.step.id;
}

export async function detailOf(pair, wf) {
	const res = await pair.api("GET", `/api/workflows/${wf.id}`);
	check(res.status === 200, `GET workflow ${wf.label}: HTTP ${res.status}`);
	return { workflow: res.json.workflow, steps: res.json.steps ?? [] };
}

export async function stepOf(pair, wf, stepId) {
	const { steps } = await detailOf(pair, wf);
	const step = steps.find((s) => s.id === stepId);
	check(step, `step ${stepId} is in ${wf.label}`);
	return step;
}

export async function waitStep(pair, wf, stepId, statuses, what, timeoutMs = 90_000) {
	return until(`${what}: the step is ${statuses.join(" or ")}`, async () => {
		const step = await stepOf(pair, wf, stepId);
		return statuses.includes(step.status) ? step : null;
	}, timeoutMs);
}

/** Waits until the workflow shows one of the statuses. */
export async function waitWorkflow(pair, wf, statuses, what, timeoutMs = 90_000) {
	return until(`${what}: the workflow is ${statuses.join(" or ")}`, async () => {
		const { workflow } = await detailOf(pair, wf);
		return statuses.includes(workflow.status) ? workflow : null;
	}, timeoutMs);
}

export async function startSteps(pair, wf, stepIds) {
	return pair.api("POST", `/api/workflows/${wf.id}/start`, { stepIds });
}

/** Waits until every step of the list is done; a failed one fails the wait at once. A timeout says where the steps stand. */
export async function waitDone(pair, wf, stepIds, what, timeoutMs = 90_000) {
	const end = Date.now() + timeoutMs;
	let last = null;
	while (Date.now() < end) {
		const { workflow, steps } = await detailOf(pair, wf);
		const mine = steps.filter((s) => stepIds.includes(s.id));
		const failed = mine.find((s) => s.status === "failed");
		// A failed step of a recovering workflow is on its way back (the recovery relaunches it): not a failure yet.
		check(!failed || workflow.status === "recovering", `${what}: step ${String(failed?.description ?? "").slice(0, 60)} failed: ${short(failed?.error ?? "")}`);
		if (mine.length === stepIds.length && mine.every((s) => s.status === "done")) return mine;
		last = { workflow: workflow.status, steps: mine.map((s) => ({ status: s.status, error: String(s.error ?? "").slice(0, 120) })) };
		await wait(200);
	}
	throw new CaseFailure(`${what}: the steps finish: timed out at ${short(last, 600)}`);
}

/** Every fake CLI invocation of a pair, oldest first, with its prompt (`text`). */
export function calls(pair) {
	return invocationsOf(pair.state).map((inv) => ({ ...inv, text: promptOf(pair.state, inv) }));
}

/** The fake invocations of one workflow (its folder), of a kind (task by default), oldest first. */
export function callsOf(pair, wf, kind = "task") {
	return calls(pair).filter((c) => c.label === wf.folder && c.kind === kind);
}

/** The invocations of one agent, in one run of the pair, oldest first. */
export function callsAs(pair, agent) {
	return calls(pair).filter((c) => c.as === agent);
}

/** How many times a hold of an id has stopped a run (its held marker files). */
export function heldCount(pair, id) {
	return fs.readdirSync(pair.state).filter((name) => name.startsWith(`held-${id}-`)).length;
}

/** Waits until a run of the id is held (its marker is written), then returns the count. */
export function waitHeld(pair, id, what, timeoutMs = 60_000) {
	return until(`${what}: the run ${id} is held`, async () => (heldCount(pair, id) > 0 ? heldCount(pair, id) : null), timeoutMs);
}

/** Waits until `count` holds of an id have happened (a run and its recovery, say). */
export function waitHeldCount(pair, id, count, what, timeoutMs = 60_000) {
	return until(`${what}: ${count} holds of ${id}`, async () => (heldCount(pair, id) >= count ? heldCount(pair, id) : null), timeoutMs);
}

/** Releases the held run of an id (the fake takes its release file away again once it goes on). */
export function release(pair, id) {
	fs.writeFileSync(path.join(pair.state, `release-${id}`), "1");
}

/** Holds the next run of an id: the file is taken away when that run starts, and the run waits for release(id). */
export function holdNext(pair, id) {
	fs.writeFileSync(path.join(pair.state, `hold-${id}`), "1");
}

/** The workflow's hook entry, read from the broker's hooks.json: the hook is keyed by the workflow's agentName. */
export async function hookOf(pair, wf) {
	const { workflow } = await detailOf(pair, wf);
	const file = JSON.parse(fs.readFileSync(path.join(pair.awbHome, "hooks.json"), "utf8"));
	return file.hooks?.[workflow.agentName] ?? null;
}

/** The triple (runner, model, effort) the hook spells: the consumer's runner, and its model and effort fields. */
export function triplePf(hook) {
	if (!hook) return null;
	const runner = String((hook.consumers ?? [])[0] ?? "").replace(/^spawn:/, "");
	return { runner, model: hook.model ?? null, effort: hook.effort ?? null };
}

/** The workflow's agent as the hub reports it now (harness), with its model and effort. */
export async function agentOf(pair, wf) {
	const { workflow } = await detailOf(pair, wf);
	return { runner: workflow.harness, model: workflow.model ?? null, effort: workflow.effort ?? null, agentChange: workflow.agentChange ?? null };
}

/**
 * A snapshot of what a refused change can touch: the workflow's agent, model, level, pending change, its Failure recovery's
 * fields, and the workflow's hook in the broker's hooks.json. A refusal leaves it as it was.
 */
export async function snapshotOf(pair, wf) {
	const { workflow } = await detailOf(pair, wf);
	const file = JSON.parse(fs.readFileSync(path.join(pair.awbHome, "hooks.json"), "utf8"));
	const hook = file.hooks?.[workflow.agentName] ?? null;
	return {
		harness: workflow.harness,
		model: workflow.model ?? null,
		effort: workflow.effort ?? null,
		agentChange: workflow.agentChange ?? null,
		recoveryRunner: workflow.recoveryRunner ?? null,
		recoveryModel: workflow.recoveryModel ?? null,
		recoveryEffort: workflow.recoveryEffort ?? null,
		hook: { consumers: hook?.consumers ?? null, model: hook?.model ?? null, effort: hook?.effort ?? null, sandbox: hook?.sandbox ?? null },
	};
}

/** The whole record of a step as the hub reports it: a refused retry must leave it byte for byte the same. */
export async function recordOf(pair, wf, stepId) {
	return JSON.stringify(await stepOf(pair, wf, stepId));
}

/** The text an answer carries: its error and its message, both, so a check reads what the operator reads. */
export const textOf = (res) => [res.json?.error, res.json?.message].filter((part) => part !== undefined && part !== null).join("\n");

/** PATCH /api/workflows/:id/agent with a body (raw answer). */
export function patchAgent(pair, wf, body) {
	return pair.api("PATCH", `/api/workflows/${wf.id}/agent`, body);
}

/** Lets the hub settle for a while: the ticks and retry intervals that could launch a thing have had time to run. */
export const settle = (ms = 3000) => wait(ms);

/**
 * A pipeline of a pair: saved through the hub's own route (untrusted, as the admin token saves it), then trusted the way
 * an operator's approval records it: its trusted hash is its source hash. The approval route needs a browser session, so
 * the QA writes that one column in its own temporary database.
 */
export async function makePipeline(pair, name, source) {
	const saved = await pair.api("POST", "/api/pipelines", { source });
	check(saved.status === 200 && saved.json?.pipeline?.id, `save pipeline ${name}: HTTP ${saved.status} ${short(saved.json)}`);
	const id = saved.json.pipeline.id;
	const detail = await pair.api("GET", `/api/pipelines/${id}`);
	check(detail.status === 200 && detail.json?.pipeline?.sourceHash, `read pipeline ${name}: HTTP ${detail.status}`);
	const db = new DatabaseSync(path.join(pair.targetHome, "target.db"));
	try {
		db.prepare("UPDATE pipelines SET trusted_hash = source_hash WHERE id = ?").run(id);
	} finally {
		db.close();
	}
	const trusted = await pair.api("GET", `/api/pipelines/${id}`);
	check(trusted.json?.pipeline?.trusted === true, `pipeline ${name} is trusted: ${short(trusted.json?.pipeline?.trusted)}`);
	return { id, name };
}

/**
 * The text an agent is given: the hub wraps the step's text in a JSON payload inside the prompt template ("input"). The
 * checks of a prompt read that text, decoded, so its line breaks are real ones. A prompt with no payload is its own text.
 */
export function inputOf(text) {
	const start = text.indexOf('{\n  "input": ');
	const end = text.indexOf("\n}\n\nCarry out");
	if (start < 0 || end < 0) return text;
	try {
		return JSON.parse(text.slice(start, end + 2)).input ?? text;
	} catch {
		return text;
	}
}

/**
 * The failed attempt a prompt carries (hub/failed-attempt.ts, failedAttemptBlock): the agent that made it, the text between
 * its ANSWER delimiters, the text between its REASON delimiters, and how many ANSWER blocks the prompt has. Every check of a
 * failed attempt reads through this one helper, so the delimiters are read the same way everywhere.
 */
export function attemptOf(text) {
	const input = inputOf(text);
	const between = (name) => {
		const found = input.match(new RegExp(`----- BEGIN FAILED ATTEMPT: ${name} -----\\n([\\s\\S]*?)\\n----- END FAILED ATTEMPT: ${name} -----`));
		return found ? found[1].trim() : null;
	};
	const agent = input.match(/The previous attempt at this step failed\. It ran with (\S+) \(model: /);
	return {
		count: input.split("----- BEGIN FAILED ATTEMPT: ANSWER -----").length - 1,
		agent: agent ? agent[1] : null,
		answer: between("ANSWER"),
		reason: between("REASON"),
	};
}

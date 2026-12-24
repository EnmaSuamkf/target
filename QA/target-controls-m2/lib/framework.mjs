/**
 * The framework of the Target controls M2 QA: the checks, the redaction of tokens, the
 * workflow and Target calls of a pair, the waits, and what the fake CLIs recorded.
 * Plain Node, built-ins only. The cases (cases-core.mjs, cases-browser.mjs) use only these.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sleep } from "../../target-controls-m1/lib/stack.mjs";
import { invocationsOf } from "./fakes.mjs";

/** The run's folders and secrets, set once by cases.mjs. */
export const S = { state: "", bin: "", work: "", tokens: new Set(), seq: 0, ctx: null, capture: null };

export function init({ state, bin, work, tokens, ctx, capture }) {
	S.state = state;
	S.bin = bin;
	S.work = work;
	S.tokens = tokens;
	S.ctx = ctx;
	S.capture = capture;
}

export class CaseFailure extends Error {}

export function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

export function redact(text) {
	let out = String(text);
	for (const token of S.tokens) if (token) out = out.split(token).join("<redacted>");
	return out.replace(/token=[A-Za-z0-9._~-]+/g, "token=<redacted>").replace(/Bearer\s+\S+/gi, "Bearer <redacted>");
}

export const short = (value, max = 240) => redact(JSON.stringify(value)).slice(0, max);

export function eqJson(actual, expected, message) {
	check(JSON.stringify(actual) === JSON.stringify(expected), `${message}: expected ${short(expected)}, got ${short(actual)}`);
}

export { sleep };

/** Waits until `probe` is truthy (or the deadline passes), returning its value. */
export async function until(what, probe, timeoutMs = 30_000, step = 200) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		let value = null;
		try {
			value = await probe();
		} catch {
			value = null;
		}
		if (value) return value;
		if (Date.now() >= end) throw new CaseFailure(`timed out waiting: ${what}`);
		await sleep(step);
	}
}

// --- the fake CLIs' records ----------------------------------------------------------

const recordsOf = () => invocationsOf(S.state);
/** The task runs recorded for a folder (its label), oldest first. */
export const runsOf = (label) => recordsOf().filter((r) => r.label === label && r.kind === "task");
/** The task runs recorded for an id (the prompt's [[QA-FAKE id=…]]). */
export const runsOfId = (id) => recordsOf().filter((r) => r.id === id && r.kind === "task");
/** The judgements recorded for a folder. */
export const judgesOf = (label) => recordsOf().filter((r) => r.label === label && r.kind === "judge");
/** The recovery agent's runs recorded for a folder. */
export const recoveriesOf = (label) => recordsOf().filter((r) => r.label === label && r.kind === "recovery");
/** Every run of any kind the fakes recorded, for a folder. */
export const allRunsOf = (label) => recordsOf().filter((r) => r.label === label);

/** Writes a file of the fakes' folder: a hold, a release, a reject count. */
export function stateFile(name, content = "1") {
	fs.writeFileSync(path.join(S.state, name), content);
}
/** Lets the fake run a held key on (writes its release file). */
export const release = (key) => stateFile(`release-${key}`);

/** Whether the fakes recorded a file of the given kind (e.g. "held-<key>-…"). */
export function fakeFiles(prefix) {
	return fs.readdirSync(S.state).filter((name) => name.startsWith(prefix));
}

// --- workflows, steps and Targets of a pair -----------------------------------------

/** A workflow of the pair with its own folder (named for the fake's records) unless one is given. */
export async function workflow(c, pair, label, { workdir, body } = {}) {
	const dir = workdir ?? path.join(S.work, `${c.id.toLowerCase()}-${label}-${++S.seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const res = await pair.api("POST", "/api/workflows", { name: `QA-TC-${c.id}-${label}`, workdir: dir, runner: "claude", permissionMode: "auto", ...(body ?? {}) });
	check(res.status === 200 && res.json?.workflow?.id, `create workflow ${label}: HTTP ${res.status} ${short(res.json)}`);
	return { id: res.json.workflow.id, label: path.basename(dir), dir };
}

/** A step of a workflow: its description and its options (the POST body's fields). */
export async function addStep(pair, wfId, text, options = {}) {
	const body = { description: text, useSubagent: false, maxRetries: 0, recoverOnFailure: false, ...options };
	const res = await pair.api("POST", `/api/workflows/${wfId}/steps`, body);
	check(res.status === 200 && res.json?.step?.id, `add a step: HTTP ${res.status} ${short(res.json)}`);
	return res.json.step.id;
}

/**
 * A planner or any workflow with a context and steps. A spec is a text, or { text, selected: false,
 * options: {…} } (unticked, or with step options such as acceptanceCriteria or manualReview).
 */
export async function planner(c, pair, label, specs, { context = null, workdir } = {}) {
	const wf = await workflow(c, pair, label, { workdir });
	if (context !== null) {
		const res = await pair.api("PATCH", `/api/workflows/${wf.id}/context`, { conversationContext: context });
		check(res.status === 200, `set the context of ${label}: HTTP ${res.status}`);
	}
	const steps = [];
	for (const spec of specs) {
		const s = typeof spec === "string" ? { text: spec } : spec;
		const id = await addStep(pair, wf.id, s.text, s.options ?? {});
		steps.push({ id, text: s.text, selected: s.selected !== false });
	}
	if (steps.some((s) => !s.selected)) {
		const ticked = steps.filter((s) => s.selected).map((s) => s.id);
		const res = await pair.api("PUT", `/api/workflows/${wf.id}/selection`, { stepIds: ticked });
		check(res.status === 200, `set the ticks of ${label}: HTTP ${res.status} ${short(res.json)}`);
	}
	return { ...wf, steps };
}

/** A Target of the pair; with a planner it is linked. */
export async function targetOf(c, pair, name, { status, planner: plannerId, goal } = {}) {
	const res = await pair.api("POST", "/api/targets", { name: `QA-TC-${c.id}-${name}`, ...(status ? { status } : {}), ...(goal ? { goal } : {}) });
	check(res.status === 201 && res.json?.target?.id, `create target ${name}: HTTP ${res.status} ${short(res.json)}`);
	const id = res.json.target.id;
	if (plannerId) {
		const link = await pair.api("PUT", `/api/targets/${id}/planner`, { workflowId: plannerId });
		check(link.status === 200, `link the planner of ${name}: HTTP ${link.status} ${short(link.json)}`);
	}
	return id;
}

/** A milestone of a Target; returns its id. */
export async function milestoneOf(pair, targetId, title) {
	const res = await pair.api("POST", `/api/targets/${targetId}/milestones`, { title });
	check(res.status === 201, `add the milestone ${title}: HTTP ${res.status} ${short(res.json)}`);
	return res.json.milestone?.id ?? res.json.id;
}

/** Links a workflow to a milestone (it joins the Target). */
export async function linkWf(pair, wfId, milestoneId) {
	const res = await pair.api("PATCH", `/api/workflows/${wfId}/milestone`, { milestoneId });
	check(res.status === 200, `link the workflow: HTTP ${res.status} ${short(res.json)}`);
}

export async function detailOf(pair, id) {
	const res = await pair.api("GET", `/api/workflows/${id}`);
	check(res.status === 200, `GET workflow ${id}: HTTP ${res.status}`);
	return { workflow: res.json.workflow, steps: res.json.steps ?? [] };
}

export async function targetDetail(pair, id) {
	const res = await pair.api("GET", `/api/targets/${id}`);
	check(res.status === 200, `GET target ${id}: HTTP ${res.status}`);
	return res.json.target;
}

/** The steps' status by id, read from the workflow now. */
export async function statusesOf(pair, wfId) {
	const { steps } = await detailOf(pair, wfId);
	return Object.fromEntries(steps.map((s) => [s.id, s.status]));
}

export async function startWf(pair, wfId, stepIds) {
	return pair.api("POST", `/api/workflows/${wfId}/start`, { stepIds });
}

/** Waits until every listed step is done; a failed one fails the case at once. */
export async function waitDone(pair, wfId, stepIds, what, timeoutMs = 90_000) {
	return until(`${what}: the steps finish`, async () => {
		const { steps } = await detailOf(pair, wfId);
		const mine = steps.filter((s) => stepIds.includes(s.id));
		const failed = mine.find((s) => s.status === "failed");
		if (failed) throw new CaseFailure(`${what}: step ${failed.description.slice(0, 60)} failed: ${redact(failed.error ?? "")}`);
		return mine.length === stepIds.length && mine.every((s) => s.status === "done") ? mine : null;
	}, timeoutMs);
}

/** Waits until one step has one of the statuses. */
export async function waitStatus(pair, wfId, stepId, statuses, what, timeoutMs = 60_000) {
	return until(`${what}: the step is ${statuses.join(" or ")}`, async () => {
		const { steps } = await detailOf(pair, wfId);
		const step = steps.find((s) => s.id === stepId);
		return step && statuses.includes(step.status) ? step : null;
	}, timeoutMs);
}

/** Pauses a Target (the operation under test): its raw answer. */
export async function pauseTarget(pair, targetId) {
	return pair.api("POST", `/api/targets/${targetId}/pause`, {});
}

/** The Target's pause as the detail reports it (null when not paused). */
export async function pauseOf(pair, targetId) {
	return (await targetDetail(pair, targetId)).pause ?? null;
}

/** The workflow's status now. */
export async function statusOf(pair, wfId) {
	return (await detailOf(pair, wfId)).workflow.status;
}

/** The Target log entries of a message prefix (the log is the detail's). */
export async function logLines(pair, targetId, prefix) {
	const target = await targetDetail(pair, targetId);
	return (target.log ?? []).filter((e) => String(e.message ?? "").startsWith(prefix));
}

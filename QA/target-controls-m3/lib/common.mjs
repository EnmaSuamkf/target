/**
 * Helpers of the Target controls M3 QA that the case files share: the pause and resume calls, the
 * held list read from the detail, the log's entries, and the records of the fake CLIs. It builds on
 * the M2 framework and fakes (target-controls-m2/lib) and the M1 stack; it does not change them.
 * Plain Node, built-ins only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { check, CaseFailure, detailOf, pauseTarget, S, short, targetDetail, until } from "../../target-controls-m2/lib/framework.mjs";
import { invocationsOf } from "../../target-controls-m2/lib/fakes.mjs";

/** The log messages a pause and a resume write (hub/targets-store.ts). */
export const PAUSED_MSG = "Target paused: nothing new starts until it is resumed";
export const RESUMED_MSG = "Target resumed: the held work goes on";

export { pauseTarget };

/** POST /api/targets/:id/resume: the raw answer. */
export function resumeTarget(pair, targetId) {
	return pair.api("POST", `/api/targets/${targetId}/resume`, {});
}

/** Pauses a Target and checks the answer is a pause that took effect. */
export async function pauseOk(pair, targetId, what) {
	const res = await pauseTarget(pair, targetId);
	check(res.status === 200 && res.json?.paused === true, `${what}: pause answered ${res.status} ${short(res.json)}`);
	return res.json;
}

/** Resumes a Target and checks the 200 answer. */
export async function resumeOk(pair, targetId, what) {
	const res = await resumeTarget(pair, targetId);
	check(res.status === 200, `${what}: resume answered ${res.status} ${short(res.json)}`);
	return res.json;
}

/** The Target's log entries whose message is `message` (the log is the detail's, newest first). */
export async function logCount(pair, targetId, message) {
	const target = await targetDetail(pair, targetId);
	return (target.log ?? []).filter((e) => e.message === message).length;
}

/** The Target's log entries that match `predicate`, oldest first, as { message, createdAt }. */
export async function logOldestFirst(pair, targetId, predicate) {
	const target = await targetDetail(pair, targetId);
	return (target.log ?? [])
		.filter((e) => predicate(String(e.message ?? "")))
		.map((e) => ({ message: e.message, createdAt: e.createdAt }))
		.reverse();
}

/** The held operations of a Target as `workflowId|stepId|kind` keys, in order. */
export function heldKeys(pause) {
	return (pause?.held ?? []).map((h) => `${h.workflowId}|${h.stepId ?? "turn"}|${h.kind}`);
}

/** The held operations of a Target now (none when it is not paused). */
export async function heldOf(pair, targetId) {
	return (await targetDetail(pair, targetId)).pause?.held ?? [];
}

/** The pause's state now: pausing, paused, resuming, or null. */
export async function pauseStateOf(pair, targetId) {
	return (await targetDetail(pair, targetId)).pause?.state ?? null;
}

/** The Target's pauseAction now (pause, resume, or null). */
export async function pauseActionOf(pair, targetId) {
	return (await targetDetail(pair, targetId)).pauseAction ?? null;
}

/** Waits until the held list satisfies `predicate`; returns the list. */
export function waitHeld(pair, targetId, predicate, what, timeoutMs = 60_000) {
	return until(what, async () => {
		const held = await heldOf(pair, targetId);
		return predicate(held) ? held : null;
	}, timeoutMs);
}

/** Waits until the pause is in `state`. */
export function waitPauseState(pair, targetId, state, what, timeoutMs = 60_000) {
	return until(`${what}: the pause is ${state}`, async () => ((await pauseStateOf(pair, targetId)) === state ? true : null), timeoutMs);
}

/** The fake runs of a folder label or id (kind task by default), oldest first, with times and sessions. */
export function runRecords({ label, id, kind = "task" }) {
	return invocationsOf(S.state).filter((r) => (label === undefined || r.label === label) && (id === undefined || r.id === id) && r.kind === kind);
}

/** The lines a folder's pipelines wrote (runs.txt, one line per run). */
export function pipelineRuns(wf) {
	const file = `${wf.dir}/runs.txt`;
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

/** The step of a workflow now. */
export async function stepOf(pair, wfId, stepId) {
	const { steps } = await detailOf(pair, wfId);
	const step = steps.find((s) => s.id === stepId);
	if (!step) throw new CaseFailure(`step ${stepId} is not in workflow ${wfId}`);
	return step;
}

/** Fails the case unless `value` equals `expected` (compared as JSON). */
export function same(value, expected, what) {
	check(JSON.stringify(value) === JSON.stringify(expected), `${what}: expected ${short(expected)}, got ${short(value)}`);
}

/** A plain pause of the case's own timing (for checks that need time to pass). */
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The last few fake runs, without prompts, for a failure's message. */
export function tailRecords(n = 6) {
	return invocationsOf(S.state)
		.slice(-n)
		.map((r) => ({ label: r.label, id: r.id, kind: r.kind, n: r.n }));
}

/** A Target's facts the cases compare: status, displayStatus, pause, pauseAction, queued wakes. */
export async function targetFacts(pair, targetId) {
	const t = await targetDetail(pair, targetId);
	return {
		status: t.status,
		displayStatus: t.displayStatus,
		pause: t.pause ?? null,
		pauseAction: t.pauseAction ?? null,
		queuedWakes: (t.queuedWakes ?? []).map((w) => w.reason),
	};
}

/**
 * Puts a pair's hub into the read-only owner mode the hub itself uses when its device link needs a relink
 * (hub/owner-permissions.ts: `relink_required` is read-only, and grants no permission). The hub reads its link file
 * on every request, so the state applies at once. Nothing else of the hub changes; no key is real (the link is simulated).
 */
export function writeRelinkRequired(pair) {
	const now = new Date().toISOString();
	const link = {
		version: 1,
		state: "relink_required",
		origin: "http://127.0.0.1:9",
		deviceName: "QA simulated device",
		publicKey: "qa-simulated-public-key",
		privateKeyPem: "qa-simulated-private-key",
		idempotencyKey: "qa-simulated-idempotency-key",
		requestId: null,
		pollingCredential: null,
		expiresAt: null,
		pollAfterSeconds: null,
		deviceId: null,
		deviceSecret: null,
		scopes: [],
		credentialVersion: null,
		createdAt: now,
		updatedAt: now,
		connectedAt: null,
	};
	fs.writeFileSync(path.join(pair.targetHome, "device-link.json"), `${JSON.stringify(link, null, 2)}\n`, { mode: 0o600 });
}

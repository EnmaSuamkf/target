/**
 * The hub UI of a quota wait (usage protection, milestone 3, contract row S5):
 * the workflow detail's Quota wait panel, its "Recheck now" and the workflow's
 * own Pause/Resume, the deferred step's "Waiting for quota" in the step list and
 * on the canvas, the list badge's "next check HH:MM", and the Targets view's
 * "waiting for quota" hint on an active milestone.
 *
 * The pure helpers (hub/ui/src/lib/quotaWait.ts, lib/canvasLayout.ts) are
 * driven directly with fixed clocks; the components are checked at source
 * level, like the other ui-*.test.ts files.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { MilestoneWorkflow, QuotaWait, WorkflowStatus } from "./ui/src/api/types.ts";

const {
	MILESTONE_QUOTA_HINT,
	QUOTA_RESUMED_MESSAGE,
	QUOTA_RESUMED_TOAST,
	QUOTA_WAIT_PAUSED_LABEL,
	QUOTA_WAIT_STEP_LABEL,
	clockTime,
	currentRecheckOutcome,
	formatUsedPercent,
	isQuotaWaitStep,
	milestoneQuotaHint,
	quotaStepNote,
	quotaCountdown,
	quotaCountdownLabel,
	quotaDateTime,
	quotaOperationLabel,
	quotaReasonNote,
	quotaStepBadge,
	quotaWaitBadgeLabel,
	quotaWaitLead,
	quotaWaitPausable,
	quotaWaitStepId,
	quotaWaitsById,
	quotaWindowLabel,
	quotaWindowName,
	quotaWindowReset,
	recheckOutcomeFromError,
	recheckOutcomeFromResult,
	recheckOutcomeMessage,
	showQuotaWaitPanel,
} = await import("./ui/src/lib/quotaWait.ts");
const { layoutWorkflow, focusNodeId } = await import("./ui/src/lib/canvasLayout.ts");
const { deriveMilestoneStatus } = await import("./targets-store.ts");

const uiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui", "src");
const read = (rel: string): string => fs.readFileSync(path.join(uiRoot, rel), "utf8");

const NOW = Date.parse("2026-12-19T15:40:00.000Z");

function wait(over: Partial<QuotaWait> = {}): QuotaWait {
	return {
		id: "qw-1",
		runner: "claude",
		harness: "claude",
		model: "claude-opus-5-5",
		accountKey: "5c1e0f6a9b2d4c7e8f0a1b2c3d4e5f60",
		stepId: "step-2",
		operation: { kind: "exec", phase: "exec", manual: false, branch: null },
		reason: "claude five_hour 95% > 90%",
		thresholdPercent: 90,
		effectiveThreshold: 90,
		blockingWindows: [{ kind: "five_hour", scope: null, usedPercent: 95, resetsAt: "2026-12-19T17:40:00.000Z" }],
		since: "2026-12-19T15:30:02.000Z",
		lastCheckAt: "2026-12-19T15:35:07.000Z",
		nextCheckAt: "2026-12-19T17:41:00.000Z",
		checks: 2,
		pausedByOperator: false,
		...over,
	};
}

/** Local HH:MM of an ISO time, computed the way a reader of the page sees it. */
function localHm(iso: string): string {
	const d = new Date(iso);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// --- countdown and times ------------------------------------------------------

test("the countdown: time left rounded up, never negative, due once the time has come", () => {
	assert.deepEqual(quotaCountdown("2026-12-19T15:40:12.000Z", NOW), { due: false, seconds: 12 });
	assert.deepEqual(quotaCountdown("2026-12-19T15:40:00.400Z", NOW), { due: false, seconds: 1 }, "rounded up");
	assert.deepEqual(quotaCountdown("2026-12-19T15:40:00.000Z", NOW), { due: true, seconds: 0 });
	assert.deepEqual(quotaCountdown("2026-12-19T15:00:00.000Z", NOW), { due: true, seconds: 0 }, "never negative");
	assert.deepEqual(quotaCountdown("not a date", NOW), { due: true, seconds: 0 });
});

test("the countdown label ticks with the clock it is given, and says when it is paused", () => {
	const w = wait({ nextCheckAt: "2026-12-19T17:42:05.000Z" });
	assert.equal(quotaCountdownLabel(w, NOW), "in 2h 02m");
	assert.equal(quotaCountdownLabel(w, Date.parse("2026-12-19T17:37:00.000Z")), "in 5m 05s");
	assert.equal(quotaCountdownLabel(w, Date.parse("2026-12-19T17:41:53.000Z")), "in 12s", "a live countdown: a later clock, less time");
	assert.equal(quotaCountdownLabel(w, Date.parse("2026-12-19T17:42:05.000Z")), "due — the hub checks within 30 s");
	assert.equal(
		quotaCountdownLabel({ ...w, pausedByOperator: true }, NOW),
		"paused: not checked until Resume",
		"the tick skips a paused wait, so no countdown is promised",
	);
});

test("times are local: HH:MM for the badge, date and time (with seconds) for the panel", () => {
	assert.equal(clockTime("2026-12-19T17:41:00.000Z"), localHm("2026-12-19T17:41:00.000Z"));
	assert.match(clockTime("2026-12-19T07:05:00.000Z"), /^\d{2}:\d{2}$/, "zero-padded 24 h");
	assert.equal(clockTime(null), "");
	assert.equal(clockTime("garbage"), "");
	const at = "2026-12-19T17:41:05.000Z";
	const d = new Date(at);
	const hms = `${localHm(at)}:${String(d.getSeconds()).padStart(2, "0")}`;
	assert.ok(quotaDateTime(at).endsWith(`, ${localHm(at)}`), quotaDateTime(at));
	assert.ok(quotaDateTime(at, true).endsWith(`, ${hms}`), "the seconds show a recheck within the same minute");
	assert.match(quotaDateTime(at), /^[A-Z][a-z]{2} \d{1,2}, /, "a short month and day first");
	assert.equal(quotaDateTime(null), "");
});

// --- windows, threshold, operation ---------------------------------------------

test("window labels: kind, scope when set, the unrounded %, and when it resets", () => {
	assert.equal(formatUsedPercent(95), "95%");
	assert.equal(formatUsedPercent(90.4), "90.4%", "never rounded down to the threshold");
	assert.equal(formatUsedPercent(90.04), "90.04%");
	assert.equal(formatUsedPercent(90.004), "90.004%", "never rounded to the whole number it is just above");
	assert.equal(formatUsedPercent(89.996), "89.996%", "nor up to the threshold it is just under");
	assert.equal(formatUsedPercent(90.0000001), "90.0000001%", "past six decimals, the value as given");
	assert.equal(formatUsedPercent(91.257), "91.26%", "otherwise two decimals at most");
	assert.equal(formatUsedPercent(89.6), "89.6%");
	assert.equal(formatUsedPercent(100), "100%");
	assert.equal(formatUsedPercent(Number.NaN), "?%");

	assert.equal(quotaWindowName({ kind: "five_hour", scope: null }), "five_hour");
	assert.equal(quotaWindowName({ kind: "weekly", scope: "opus" }), "weekly · opus");
	assert.equal(quotaWindowReset({ resetsAt: null }), "no reset time given");
	const resetsAt = "2026-12-19T17:40:00.000Z";
	assert.equal(quotaWindowReset({ resetsAt }), `resets ${quotaDateTime(resetsAt)}`);
	assert.equal(
		quotaWindowLabel({ kind: "five_hour", scope: null, usedPercent: 95, resetsAt }),
		`five_hour 95% · resets ${quotaDateTime(resetsAt)}`,
	);
	assert.equal(
		quotaWindowLabel({ kind: "weekly", scope: "opus", usedPercent: 91.25, resetsAt: null }),
		"weekly · opus 91.25% · no reset time given",
	);
});

test("what was deferred, in words", () => {
	const op = (kind: QuotaWait["operation"]["kind"], extra: Partial<QuotaWait["operation"]> = {}) =>
		quotaOperationLabel({ kind, phase: "exec", manual: false, branch: null, ...extra });
	assert.equal(op("exec"), "its work");
	assert.equal(op("judge"), "its judge");
	assert.equal(op("retry"), "a retry after the judge's rejection");
	assert.equal(op("timeout_retry"), "a retry after a timeout");
	assert.equal(op("branch", { branch: "on_success", phase: "on_success" }), "its on-success agent");
	assert.equal(op("branch", { branch: "on_failure", phase: "on_failure" }), "its on-failure agent");
	assert.equal(op("recovery"), "the Failure recovery agent");
	assert.equal(op("exec", { manual: true }), "its work (▶ run)");
});

// --- panel visibility, step label, canvas ---------------------------------------

test("the lead tells the kinds of wait apart in plain words: held before launch, deferred when its queued turn came, cut by the usage limit", () => {
	// An ordinary wait (no origin, as every hub sent before): unchanged.
	assert.equal(
		quotaWaitLead(wait(), 2),
		"Step 2: its work waits until the account\u2019s quota is back under the threshold. The hub launches it once, by itself, when the quota allows.",
	);
	// Deferred when its turn came.
	const queued = quotaWaitLead(wait({ origin: "queued" }), 2);
	assert.match(queued, /^Step 2: its work was deferred when its turn came/);
	assert.match(queued, /queued behind another run/);
	assert.match(queued, /so it was not started/);
	assert.match(queued, /The hub starts it once, by itself, when the quota allows\.$/);
	assert.doesNotMatch(queued, /usage limit/);
	// Cut by the usage limit: continued, never started over.
	const cut = quotaWaitLead(wait({ origin: "usage_limit" }), 3);
	assert.match(cut, /^Step 3: its work was cut by the provider\u2019s usage limit while it was running\./);
	assert.match(cut, /continue where it stopped/);
	assert.match(cut, /finishes only what is missing/);
	assert.match(cut, /not started over/);
	assert.match(cut, /The hub continues it once, by itself, when the limit resets\.$/);
	assert.doesNotMatch(cut, /deferred when its turn came/);
	// What continues depends on what was cut.
	assert.match(quotaWaitLead(wait({ origin: "usage_limit", operation: { kind: "judge", phase: "judge", manual: false, branch: null } }), 1), /its judge was cut[\s\S]*simply runs again/);
	assert.match(
		quotaWaitLead(wait({ origin: "usage_limit", operation: { kind: "branch", phase: "on_success", manual: false, branch: "on_success" } }), 1),
		/its on-success agent was cut[\s\S]*The pipeline is not run again/,
	);
	assert.match(
		quotaWaitLead(wait({ origin: "usage_limit", operation: { kind: "recovery", phase: "exec", manual: false, branch: null } }), 1),
		/the Failure recovery agent was cut[\s\S]*same recovery will continue/,
	);
	// A ▶ run says so; an unknown step number reads "A step".
	assert.match(quotaWaitLead(wait({ origin: "queued", operation: { kind: "exec", phase: "exec", manual: true, branch: null } }), null), /^A step: its work \(▶ run\) was deferred/);
	// Paused by the operator: nothing resumes on its own, whatever the kind.
	for (const origin of [undefined, "queued", "usage_limit"] as const) {
		const text = quotaWaitLead(wait({ pausedByOperator: true, ...(origin ? { origin } : {}) }), 2);
		assert.match(text, /Nothing resumes on its own until Resume\.$/, String(origin));
	}
	// The panel shows it in its lead paragraph (same place and style), and marks which kind it is.
	const panel = read("views/QuotaWaitPanel.tsx");
	assert.match(panel, /<p className=\{styles\.lead\} data-quota-wait-lead data-quota-wait-origin=\{wait\.origin \?\? "launch"\}>\s*\{quotaWaitLead\(wait, stepNumber\)\}\s*<\/p>/);
});

test("invalid_reset is explained in words; a reason that is already a sentence is not", () => {
	assert.match(quotaReasonNote("invalid_reset") ?? "", /no valid reset time.*every 15 minutes/);
	assert.equal(quotaReasonNote("copilot premium_requests 95% > 90%"), null);
	assert.match(read("views/QuotaWaitPanel.tsx"), /\{quotaReasonNote\(wait\.reason\) && \([\s\S]*?data-quota-wait-reason-note/);
});

test("the panel shows exactly while the hub reports a wait (also while paused by the operator)", () => {
	assert.equal(showQuotaWaitPanel({ quotaWait: wait() }), true);
	assert.equal(showQuotaWaitPanel({ quotaWait: wait({ pausedByOperator: true }) }), true);
	assert.equal(showQuotaWaitPanel({ quotaWait: null }), false, "cleared on resume");
	assert.equal(showQuotaWaitPanel({}), false, "an older hub sends no quotaWait");
	assert.equal(QUOTA_WAIT_PAUSED_LABEL, "Paused by operator");
});

test("the deferred step reads 'Waiting for quota' in the list, whatever its stored status", () => {
	const workflow = { quotaWait: wait({ stepId: "step-2" }) };
	assert.equal(quotaWaitStepId(workflow), "step-2");
	assert.equal(quotaWaitStepId({ quotaWait: null }), null);
	assert.equal(isQuotaWaitStep(workflow, "step-2"), true);
	assert.equal(isQuotaWaitStep(workflow, "step-1"), false);
	assert.deepEqual(quotaStepBadge("step-2", "step-2"), { status: "quota_wait", label: "Waiting for quota" });
	assert.equal(quotaStepBadge("step-2", "step-1"), null, "every other step keeps its own pill");
	assert.equal(quotaStepBadge(null, "step-2"), null);
	assert.equal(QUOTA_WAIT_STEP_LABEL, "Waiting for quota");

	// StepItem: the wait's badge wins over the stored status (a deferred
	// recovery's step is still `failed`, a deferred judge is `pending`).
	const item = read("views/StepItem.tsx");
	assert.match(item, /const quotaBadge = quotaStepBadge\(quotaWaitStepId, step\.id\);/);
	assert.match(item, /const badgeStatus = recoveringThis \? "recovering" : quotaBadge \? quotaBadge\.status :/);
	assert.match(item, /: quotaBadge\s*\? quotaBadge\.label/);
	assert.match(item, /data-step-quota-wait/);
	assert.match(item, /\{quotaStepNote\(quotaWaitPaused\)\}/, "the note follows the operator's pause");
	assert.match(quotaStepNote(false), /The hub starts it once, by itself, when the quota allows/);
	assert.match(quotaStepNote(true), /the operator paused the wait: nothing starts until Resume/);
	assert.doesNotMatch(quotaStepNote(true), /by itself/, "a paused wait promises no automatic launch");
	const detail = read("views/WorkflowDetail.tsx");
	assert.equal(
		detail.match(/quotaWaitPaused=\{quotaWait\?\.pausedByOperator \?\? false\}/g)?.length,
		2,
		"both step lists pass the pause flag",
	);
});

test("the canvas draws the deferred step as 'quota_wait', never running or failed, and keeps the run in sight", () => {
	const steps = [
		{ id: "s1", orderIndex: 0, description: "one", status: "done", acceptanceCriteria: "ok" },
		{ id: "s2", orderIndex: 1, description: "judge deferred", status: "pending", phase: "judge", acceptanceCriteria: "ok", quotaWait: true },
		{ id: "s3", orderIndex: 2, description: "later", status: "pending" },
	];
	const { nodes, edges } = layoutWorkflow(steps);
	const card = nodes.find((n) => n.id === "s2");
	assert.equal(card?.state, "quota_wait");
	assert.equal(focusNodeId(nodes), "s2", "the canvas scrolls to the step that waits");
	assert.equal(edges.find((e) => e.from === "s1" && e.to === "s2")?.state, "active", "the run is at that step");

	const recovery = layoutWorkflow([{ id: "f1", orderIndex: 0, description: "failed, recovery deferred", status: "failed", quotaWait: true }]);
	assert.equal(recovery.nodes[0]?.state, "quota_wait", "a deferred recovery's failed step does not read failed");
	const plain = layoutWorkflow([{ id: "f2", orderIndex: 0, description: "failed", status: "failed" }]);
	assert.equal(plain.nodes[0]?.state, "failed", "only the deferred step is drawn so");

	const canvas = read("views/WorkflowCanvas.tsx");
	assert.match(canvas, /step\.id === quotaWaitStepId\s*\? \{ \.\.\.step, quotaWait: true \}/);
	assert.match(canvas, /quotaWaiting\s*\? QUOTA_WAIT_STEP_LABEL/, "its pill reads 'Waiting for quota'");
	const live = /function isLiveState[\s\S]*?\n\}/.exec(canvas)?.[0] ?? "";
	assert.doesNotMatch(live, /quota_wait/, "no pulsing dot: nothing runs");
	const css = read("views/WorkflowCanvas.module.css");
	const rule = /\.state_quota_wait \{([^}]*)\}/.exec(css)?.[1] ?? "";
	assert.match(rule, /--gray-/, "the neutral grey of the Quota wait badge");
	assert.doesNotMatch(rule, /danger|info-/, "neither failed nor running");
});

// --- list badge -------------------------------------------------------------------

test("the list badge: 'Quota wait · next check HH:MM' while waiting, its own text otherwise", () => {
	const next = "2026-12-19T17:41:00.000Z";
	assert.equal(
		quotaWaitBadgeLabel({ status: "quota_wait", quotaWait: wait({ nextCheckAt: next }) }),
		`Quota wait · next check ${localHm(next)}`,
	);
	assert.equal(quotaWaitBadgeLabel({ status: "quota_wait", quotaWait: null }), "Quota wait", "an older hub");
	assert.equal(quotaWaitBadgeLabel({ status: "quota_wait" }), "Quota wait");
	for (const status of ["running", "paused", "failed", "completed"] as WorkflowStatus[]) {
		assert.equal(quotaWaitBadgeLabel({ status, quotaWait: wait() }), undefined, `${status} keeps its own badge text`);
	}
	const list = read("views/WorkflowList.tsx");
	assert.match(list, /const quotaLabel = quotaWaitBadgeLabel\(workflow\);/);
	assert.match(list, /label=\{quotaLabel\}/);
	assert.match(list, /data-quota-wait-badge/);
});

// --- Targets view ------------------------------------------------------------------

function mw(id: string, status: WorkflowStatus): MilestoneWorkflow {
	return { id, name: `wf ${id}`, status, order: 1, progress: { total: 2, done: 1, failed: 0, pct: 50 } };
}

test("the Targets view: a milestone with a quota_wait workflow is active, never failed, with the hint", () => {
	const waiting = { workflows: [mw("a", "quota_wait"), mw("b", "failed")] };
	assert.equal(milestoneQuotaHint(waiting), MILESTONE_QUOTA_HINT);
	assert.equal(MILESTONE_QUOTA_HINT, "waiting for quota");
	// The status beside the hint is the hub's derivation, which the view shows
	// as it is: active (running), never failed or done, while a workflow waits.
	assert.equal(deriveMilestoneStatus(false, ["quota_wait", "failed"]), "running");
	assert.equal(deriveMilestoneStatus(false, ["quota_wait", "completed"]), "running");
	assert.equal(deriveMilestoneStatus(false, ["failed"]), "failed", "a real failure stays");

	const pausedWait = new Map([["p", wait({ pausedByOperator: true })]]);
	assert.equal(milestoneQuotaHint({ workflows: [mw("p", "paused")] }, pausedWait), "waiting for quota (paused)");
	assert.equal(milestoneQuotaHint({ workflows: [mw("p", "paused")] }), null, "a plain pause has no hint");
	assert.equal(milestoneQuotaHint({ workflows: [mw("r", "running")] }), null);
	assert.deepEqual(
		[...quotaWaitsById([{ id: "x", quotaWait: wait() }, { id: "y", quotaWait: null }, { id: "z" }]).keys()],
		["x"],
	);

	const view = read("views/TargetsView.tsx");
	assert.match(view, /<StatusPill status=\{milestone\.status\} \/>/);
	assert.match(view, /quotaHint=\{milestoneQuotaHint\(milestone, quotaWaits\)\}/);
	assert.match(view, /data-milestone-quota-hint/);
});

// --- Recheck now -------------------------------------------------------------------

test("Recheck now: still waiting shows the new next check, a resume says so, 409 no_quota_wait only refreshes", () => {
	const still = recheckOutcomeFromResult({ resumed: false, quotaWait: wait({ checks: 3, nextCheckAt: "2026-12-19T17:41:00.000Z" }) });
	assert.deepEqual(still, { kind: "waiting", nextCheckAt: "2026-12-19T17:41:00.000Z", checks: 3, paused: false });
	assert.deepEqual(recheckOutcomeMessage(still), {
		tone: "muted",
		text: `Still waiting: next check ${quotaDateTime("2026-12-19T17:41:00.000Z", true)}.`,
	});
	const paused = recheckOutcomeFromResult({ resumed: false, quotaWait: wait({ pausedByOperator: true }) });
	assert.equal(paused.kind === "waiting" && paused.paused, true);
	assert.match(recheckOutcomeMessage(paused)?.text ?? "", /^Still waiting \(paused by operator\)/);

	const resumed = recheckOutcomeFromResult({ resumed: true, quotaWait: null });
	assert.deepEqual(resumed, { kind: "resumed" });
	assert.deepEqual(recheckOutcomeMessage(resumed), { tone: "success", text: QUOTA_RESUMED_MESSAGE });
	// A resume is not a confirmed reading: an unavailable reading (or protection
	// turned off) lets the launch through too, and the answer does not say which.
	for (const text of [QUOTA_RESUMED_MESSAGE, QUOTA_RESUMED_TOAST]) {
		assert.match(text, /deferred launch has started/);
		assert.doesNotMatch(text, /quota (is )?available|quota allows|Quota available/i, text);
	}

	assert.deepEqual(recheckOutcomeFromError(409, "no_quota_wait"), { kind: "gone" });
	assert.equal(recheckOutcomeMessage({ kind: "gone" }), null, "nothing to show: the refresh says how it ended");
	assert.equal(recheckOutcomeMessage(null), null);
});

test("Recheck now: its line goes once the wait has moved on — another check, the next check moved, or a Pause/Resume", () => {
	const asked = wait({ checks: 3, nextCheckAt: "2026-12-19T17:41:00.000Z", pausedByOperator: true });
	const outcome = recheckOutcomeFromResult({ resumed: false, quotaWait: asked });
	assert.deepEqual(currentRecheckOutcome(outcome, asked), outcome, "still the wait it was asked about");
	assert.equal(currentRecheckOutcome(outcome, { ...asked, checks: 4 }), null, "another check ran");
	assert.equal(currentRecheckOutcome(outcome, { ...asked, nextCheckAt: "2026-12-19T17:46:00.000Z" }), null);
	// R1 finding: a recheck while paused, then Resume while still blocked with the
	// same next check — the "paused by operator" line must not stay beside a running countdown.
	assert.equal(currentRecheckOutcome(outcome, { ...asked, pausedByOperator: false }), null, "the operator resumed it");
	const running = recheckOutcomeFromResult({ resumed: false, quotaWait: { ...asked, pausedByOperator: false } });
	assert.equal(currentRecheckOutcome(running, asked), null, "the operator paused it");
	for (const other of [{ kind: "resumed" } as const, { kind: "gone" } as const, { kind: "error", message: "x" } as const, null]) {
		assert.deepEqual(currentRecheckOutcome(other, asked), other, "only a waiting outcome can go stale");
	}
	assert.match(read("views/QuotaWaitPanel.tsx"), /const current = currentRecheckOutcome\(outcome, wait\);/);
});

test("Recheck now: failures are shown, in words", () => {
	const message = (status: number, code: string) => recheckOutcomeMessage(recheckOutcomeFromError(status, code));
	assert.deepEqual(message(404, "unknown_workflow"), { tone: "error", text: "Recheck failed: this workflow no longer exists." });
	assert.match(message(403, "forbidden")?.text ?? "", /client\.workflows\.execute/);
	assert.match(message(401, "login_required")?.text ?? "", /log in again/);
	assert.equal(message(0, "Failed to fetch")?.text, "Recheck failed: the hub did not answer (Failed to fetch).");
	assert.equal(message(500, "boom")?.text, "Recheck failed: boom.");
	assert.equal(message(409, "archived")?.tone, "error", "only no_quota_wait is a quiet 409");
});

// --- the panel and the detail, at source level --------------------------------------

test("the panel shows every fact of the wait and offers Recheck now and Pause/Resume", () => {
	const panel = read("views/QuotaWaitPanel.tsx");
	for (const hook of [
		"data-quota-wait-panel",
		"data-quota-wait-runner",
		"data-quota-wait-model",
		"data-quota-wait-reason",
		"data-quota-wait-threshold",
		"data-quota-wait-since",
		"data-quota-wait-last-check",
		"data-quota-wait-next-check",
		"data-quota-wait-countdown",
		"data-quota-wait-checks",
		"data-quota-wait-window",
		"data-quota-wait-paused",
		"data-quota-recheck",
		"data-quota-recheck-result",
		"data-quota-wait-control",
	]) {
		assert.ok(panel.includes(hook), hook);
	}
	assert.match(panel, />\s*Quota wait\s*</, "titled 'Quota wait'");
	assert.match(panel, /\{rechecking \? "Rechecking…" : "Recheck now"\}/);
	assert.match(panel, /\{paused \? "Resume" : "Pause"\}/);
	assert.match(panel, /quotaCountdownLabel\(wait, now\)/);
	assert.match(panel, /setInterval\(\(\) => setNow\(Date\.now\(\)\), 1000\)/, "the countdown ticks without a page reload");
	assert.match(panel, /quotaWindowName\(w\)[\s\S]*formatUsedPercent\(w\.usedPercent\)[\s\S]*quotaWindowReset\(w\)/);
	assert.doesNotMatch(panel, /accountKey|\{wait\.accountKey/, "the account key is not shown");

	const css = read("views/QuotaWaitPanel.module.css");
	assert.match(css, /@media \(max-width: 768px\)[\s\S]*\.facts \{[\s\S]*repeat\(2, minmax\(0, 1fr\)\)/, "stacks on a phone");
	assert.match(css, /\.factWide \{\s*grid-column: 1 \/ -1;/, "never an implicit column that could overflow");
	assert.match(css, /\.panel \{[\s\S]*?--gray-/, "the neutral grey of the badge");
});

test("the detail: the panel while quotaWait is set, Pause on quota_wait, Resume rechecks, the deferred step marked", () => {
	const detail = read("views/WorkflowDetail.tsx");
	assert.match(detail, /\{quotaWait && \(\s*<QuotaWaitPanel/);
	assert.match(detail, /onRecheck=\{onRecheckQuotaWait\}/);
	assert.match(detail, /const pausable = running \|\| quotaWaitPausable\(workflow\);/);
	assert.match(detail, /onClick=\{onStop\}\s*disabled=\{!pausable \|\| busy \|\| !canPause\}/, "the existing Pause works on quota_wait");
	assert.match(detail, /onClick: startRun,/, "the panel's Resume is the workflow's own");
	assert.match(detail, /const resumesQuotaWait = startAction === "resume" && quotaWait !== null;/);
	assert.match(
		detail,
		/disabled=\{!startAction \|\| busy \|\| \(selectedCount === 0 && !resumesQuotaWait\) \|\| !stepsFullyLoaded\}/,
		"Resume of a held wait needs no selection: the hub rechecks it itself",
	);
	assert.match(detail, /disabled: !resumesQuotaWait \|\| busy \|\| !stepsFullyLoaded,/);
	assert.match(detail, /quotaWaitStepId=\{quotaStepId\}/);
	assert.equal(detail.match(/quotaWaitStepId=\{quotaStepId\}/g)?.length, 3, "the canvas and both step lists");
	assert.equal(quotaWaitPausable({ status: "quota_wait" }), true);
	assert.equal(quotaWaitPausable({ status: "paused" }), false, "already paused: Resume is the control");

	const app = read("App.tsx");
	assert.match(app, /recheckOutcomeFromResult\(await api\.recheckQuotaWait\(id\)\)/);
	assert.match(app, /recheckOutcomeFromError\(err\.status, err\.message\)/);
	assert.match(app, /if \(outcome\.kind === "resumed"\) toast\.success\(QUOTA_RESUMED_TOAST\);/);
	assert.match(app, /await refreshCurrent\(\)\.catch\(\(\) => undefined\);\s*return outcome;/, "the view refreshes, also after a 409");
	const client = read("api/client.ts");
	assert.match(client, /`\/api\/workflows\/\$\{workflowId\}\/quota-wait\/recheck`, \{\s*method: "POST",\s*admin: true,/);
});

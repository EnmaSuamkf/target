/**
 * Pure helpers behind the hub UI of a quota wait (usage protection, milestone 3,
 * contract row S5): the workflow detail's Quota wait panel
 * (views/QuotaWaitPanel.tsx), the deferred step's "Waiting for quota" label in
 * the step list and on the canvas, the list badge's "next check HH:MM", the
 * Targets view's "waiting for quota" hint, and what a "Recheck now" answered.
 *
 * The wait itself is the hub's (`quotaWait` on every workflow, docs/quota.md
 * "The wait on the API"); nothing here decides anything about it. Kept free of
 * React and the DOM so the hub's node:test suite can drive it
 * (hub/ui-quota-wait-panel.test.ts). Every clock is a parameter.
 */
import type {
	QuotaBlockingWindow,
	QuotaRecheckResult,
	QuotaWait,
	QuotaWaitOperation,
	TargetMilestone,
	Workflow,
	WorkflowStatus,
} from "../api/types.ts";
import { formatCountdown } from "./format.ts";

/** The deferred step's status text, in the step list and on its canvas card. */
export const QUOTA_WAIT_STEP_LABEL = "Waiting for quota";
/** Shown in the panel while the operator has the wait paused. */
export const QUOTA_WAIT_PAUSED_LABEL = "Paused by operator";
/** The Targets view's hint on a milestone whose workflow waits for quota. */
export const MILESTONE_QUOTA_HINT = "waiting for quota";

type WithWait = { quotaWait?: QuotaWait | null };

/** Whether the detail shows the Quota wait panel: exactly while the hub reports a wait. */
export function showQuotaWaitPanel(workflow: WithWait): boolean {
	return Boolean(workflow.quotaWait);
}

/** The step whose launch waits for quota, or null. */
export function quotaWaitStepId(workflow: WithWait): string | null {
	return workflow.quotaWait?.stepId ?? null;
}

/** Whether `stepId` is the deferred step: it reads "Waiting for quota", never running or failed. */
export function isQuotaWaitStep(workflow: WithWait, stepId: string): boolean {
	return quotaWaitStepId(workflow) === stepId;
}

/**
 * The status pill of a step in the list: the deferred step reads "Waiting for
 * quota" in the neutral `quota_wait` colour, whatever its stored status — a
 * deferred judge or branch agent is back to `pending`, a deferred recovery's
 * step is still `failed` — so it never reads running or failed while it waits.
 * Null for every other step (it keeps its own pill). `deferredStepId` is
 * `quotaWaitStepId(workflow)`.
 */
export function quotaStepBadge(deferredStepId: string | null | undefined, stepId: string): { status: "quota_wait"; label: string } | null {
	return deferredStepId && deferredStepId === stepId ? { status: "quota_wait", label: QUOTA_WAIT_STEP_LABEL } : null;
}

/**
 * The note under the deferred step in the list. While the operator has the wait
 * paused nothing starts on its own (the tick skips it; Resume rechecks), so the
 * note says that instead of promising an automatic launch.
 */
export function quotaStepNote(pausedByOperator: boolean): string {
	return pausedByOperator
		? "This step\u2019s launch waits for the account\u2019s quota, and the operator paused the wait: nothing starts until Resume — see Quota wait above."
		: "This step\u2019s launch waits for the account\u2019s quota. The hub starts it once, by itself, when the quota allows — see Quota wait above.";
}

const pad = (n: number): string => String(n).padStart(2, "0");

function parse(iso: string | null | undefined): Date | null {
	if (!iso) return null;
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** Local `HH:MM` (24 h) of an ISO time, or "" when there is none. */
export function clockTime(iso: string | null | undefined): string {
	const date = parse(iso);
	return date ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : "";
}

/**
 * Local date and 24 h time of an ISO time: "Dec 19, 17:41", or with seconds
 * "Dec 19, 17:41:05" — the panel's since, last check and next check carry the
 * seconds so a recheck within the same minute still shows a new last check.
 */
export function quotaDateTime(iso: string | null | undefined, withSeconds = false): string {
	const date = parse(iso);
	if (!date) return "";
	const day = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
	const time = `${pad(date.getHours())}:${pad(date.getMinutes())}${withSeconds ? `:${pad(date.getSeconds())}` : ""}`;
	return `${day}, ${time}`;
}

/**
 * Time left until the next check, from the caller's clock: `seconds` rounded
 * up, 0 once it is due (never negative).
 */
export function quotaCountdown(nextCheckAt: string, nowMs: number): { due: boolean; seconds: number } {
	const remainingMs = Date.parse(nextCheckAt) - nowMs;
	if (!(remainingMs > 0)) return { due: true, seconds: 0 };
	return { due: false, seconds: Math.ceil(remainingMs / 1000) };
}

/**
 * The live countdown beside the next check: "in 1h 02m", "in 4m 05s", "in 12s";
 * "due — the hub checks within 30 s" once the time has come (its tick runs every
 * 30 s); and, while the operator has it paused, that nothing is checked on its
 * own (the tick skips a paused wait; Resume rechecks at once).
 */
export function quotaCountdownLabel(wait: Pick<QuotaWait, "nextCheckAt" | "pausedByOperator">, nowMs: number): string {
	if (wait.pausedByOperator) return "paused: not checked until Resume";
	const { due, seconds } = quotaCountdown(wait.nextCheckAt, nowMs);
	return due ? "due — the hub checks within 30 s" : `in ${formatCountdown(seconds)}`;
}

/**
 * A used percentage as the provider gave it: whole numbers bare ("95%"),
 * fractions with up to two decimals ("90.4%", "90.04%"). Never rounded to a
 * whole number: 90.4 is over a threshold of 90, and "90%" would say it is not.
 */
export function formatUsedPercent(value: number): string {
	if (!Number.isFinite(value)) return "?%";
	if (Number.isInteger(value)) return `${value}%`;
	// Two decimals are enough, unless they would round to a whole number (90.004
	// → "90", 89.996 → "90"): then as many as it takes to stay off it, up to six,
	// and past that the value exactly as given.
	let digits = 2;
	while (digits < 6 && Number.isInteger(Number(value.toFixed(digits)))) digits++;
	const fixed = value.toFixed(digits);
	if (Number.isInteger(Number(fixed))) return `${value}%`;
	return `${fixed.replace(/0+$/, "").replace(/\.$/, "")}%`;
}

/** A window's name: its kind, with its model scope when it has one ("weekly · opus"). */
export function quotaWindowName(window: Pick<QuotaBlockingWindow, "kind" | "scope">): string {
	return window.scope ? `${window.kind} · ${window.scope}` : window.kind;
}

/** When a window resets: "resets Dec 19, 17:40", or that the provider did not say. */
export function quotaWindowReset(window: Pick<QuotaBlockingWindow, "resetsAt">): string {
	const when = quotaDateTime(window.resetsAt);
	return when ? `resets ${when}` : "no reset time given";
}

/** One blocking window on one line: "five_hour 95% · resets Dec 19, 17:40". */
export function quotaWindowLabel(window: QuotaBlockingWindow): string {
	return `${quotaWindowName(window)} ${formatUsedPercent(window.usedPercent)} · ${quotaWindowReset(window)}`;
}

/**
 * The wait's `reason` in words when it is a code rather than a sentence, else
 * null. `invalid_reset`: Copilot gave a reset time that is not after its own
 * read, so the hub reads again at a fixed interval.
 */
export function quotaReasonNote(reason: string): string | null {
	if (reason !== "invalid_reset") return null;
	return "Copilot gave no valid reset time, so the hub reads the quota again every 15 minutes and resumes once a reading shows quota.";
}

/** What was deferred, in words: "its judge", "a retry after a timeout (▶ run)". */
export function quotaOperationLabel(operation: QuotaWaitOperation): string {
	const what: Record<QuotaWaitOperation["kind"], string> = {
		exec: "its work",
		judge: "its judge",
		retry: "a retry after the judge's rejection",
		timeout_retry: "a retry after a timeout",
		branch: operation.branch === "on_failure" ? "its on-failure agent" : "its on-success agent",
		recovery: "the Failure recovery agent",
	};
	return `${what[operation.kind] ?? operation.kind}${operation.manual ? " (▶ run)" : ""}`;
}

/**
 * The panel's lead line: which step, what of it waits, and why, in plain words
 * — the three kinds of wait told apart (docs/quota.md):
 *
 *  - an ordinary wait (no `origin`): the launch was held before it was sent;
 *  - `origin: "queued"`: the run had already been sent and was waiting for its
 *    turn behind another run on the same folder; when its turn came the quota
 *    was over the threshold, so it was not started (it starts later, once);
 *  - `origin: "usage_limit"`: the provider's usage limit stopped the run while
 *    it was working; after the reset the hub continues it — it does not start
 *    it over (a judge, which changes nothing, simply runs again).
 *
 * While the operator has it paused, the last sentence says nothing resumes on
 * its own.
 */
export function quotaWaitLead(
	wait: Pick<QuotaWait, "operation" | "pausedByOperator" | "origin">,
	stepNumber: number | null,
): string {
	const step = stepNumber !== null ? `Step ${stepNumber}` : "A step";
	const what = quotaOperationLabel(wait.operation);
	const paused = wait.pausedByOperator ? "Nothing resumes on its own until Resume." : null;
	if (wait.origin === "queued") {
		return `${step}: ${what} was deferred when its turn came — it was queued behind another run, and by then the account\u2019s quota was over the threshold, so it was not started. ${
			paused ?? "The hub starts it once, by itself, when the quota allows."
		}`;
	}
	if (wait.origin === "usage_limit") {
		const kind = wait.operation.kind;
		const how =
			kind === "judge"
				? "A judge changes nothing, so it simply runs again."
				: kind === "branch"
					? "It will continue where it stopped: the agent first checks what it already did and finishes only what is missing. The pipeline is not run again."
					: kind === "recovery"
						? "The same recovery will continue where it stopped, checking first what it already changed."
						: "It will continue where it stopped: the agent first checks what it already did and finishes only what is missing. The step is not started over.";
		return `${step}: ${what} was cut by the provider\u2019s usage limit while it was running. ${how} ${
			paused ?? "The hub continues it once, by itself, when the limit resets."
		}`;
	}
	return `${step}: ${what} waits until the account\u2019s quota is back under the threshold. ${
		paused ?? "The hub launches it once, by itself, when the quota allows."
	}`;
}

/**
 * The status badge text of a workflow in the lists: "Quota wait · next check
 * 17:41" while it waits for quota, plain "Quota wait" when the hub did not send
 * the wait (an older hub), and undefined for every other status — the badge
 * then keeps its own text.
 */
export function quotaWaitBadgeLabel(workflow: { status: WorkflowStatus; quotaWait?: QuotaWait | null }): string | undefined {
	if (workflow.status !== "quota_wait") return undefined;
	const next = clockTime(workflow.quotaWait?.nextCheckAt);
	return next ? `Quota wait · next check ${next}` : "Quota wait";
}

/** Each listed workflow's wait by id, for the Targets view (its milestone rows carry no wait). */
export function quotaWaitsById(workflows: readonly (WithWait & { id: string })[]): Map<string, QuotaWait> {
	const byId = new Map<string, QuotaWait>();
	for (const w of workflows) if (w.quotaWait) byId.set(w.id, w.quotaWait);
	return byId;
}

/**
 * The Targets view's hint on a milestone: "waiting for quota" while one of its
 * workflows is `quota_wait`, "waiting for quota (paused)" when the only waits
 * are ones the operator paused, null otherwise. The milestone's status itself
 * is the hub's, which counts a `quota_wait` workflow as active, so such a
 * milestone shows running (never failed or done) beside this hint
 * (targets-store.ts `deriveMilestoneStatus`).
 */
export function milestoneQuotaHint(
	milestone: Pick<TargetMilestone, "workflows">,
	waits: ReadonlyMap<string, QuotaWait> = new Map(),
): string | null {
	if (milestone.workflows.some((w) => w.status === "quota_wait")) return MILESTONE_QUOTA_HINT;
	if (milestone.workflows.some((w) => waits.get(w.id)?.pausedByOperator)) return `${MILESTONE_QUOTA_HINT} (paused)`;
	return null;
}

// --- Recheck now ------------------------------------------------------------

/** What a "Recheck now" ended in, as the panel reports it. */
export type QuotaRecheckOutcome =
	| { kind: "resumed" }
	| { kind: "waiting"; nextCheckAt: string; checks: number; paused: boolean }
	/** The wait was already gone (409 `no_quota_wait`): the view just refreshes. */
	| { kind: "gone" }
	| { kind: "error"; message: string };

/** The 200 of the recheck route as an outcome. */
export function recheckOutcomeFromResult(result: QuotaRecheckResult): QuotaRecheckOutcome {
	if (result.resumed) return { kind: "resumed" };
	if (!result.quotaWait) return { kind: "gone" };
	return {
		kind: "waiting",
		nextCheckAt: result.quotaWait.nextCheckAt,
		checks: result.quotaWait.checks,
		paused: result.quotaWait.pausedByOperator,
	};
}

/**
 * A failed recheck as an outcome, from the HTTP status (0 when the hub did not
 * answer) and the hub's `error` code. A 409 `no_quota_wait` is not an error to
 * show: the wait ended meanwhile (another recheck or the hub's own tick resumed
 * it), and a refresh says so.
 */
export function recheckOutcomeFromError(status: number, code: string): QuotaRecheckOutcome {
	if (status === 409 && code === "no_quota_wait") return { kind: "gone" };
	if (status === 404) return { kind: "error", message: "Recheck failed: this workflow no longer exists." };
	if (status === 403) return { kind: "error", message: "Recheck failed: your role does not allow it (requires client.workflows.execute)." };
	if (status === 401) return { kind: "error", message: "Recheck failed: log in again (admin token missing or invalid)." };
	if (status === 0) return { kind: "error", message: `Recheck failed: the hub did not answer${code ? ` (${code})` : ""}.` };
	return { kind: "error", message: `Recheck failed: ${code || `HTTP ${status}`}.` };
}

/**
 * What a resume says. Not "the quota is available": the gate also lets a launch
 * through on a reading it could not take (an unavailable reading never blocks)
 * or with usage protection turned off, and the recheck's answer does not say
 * which — so it says only what is known: nothing blocks it any more.
 */
export const QUOTA_RESUMED_MESSAGE = "Resumed: nothing blocks the launch any more, so the deferred launch has started.";

/** The toast for a resume (the panel that would say it goes away with the wait). */
export const QUOTA_RESUMED_TOAST = "Quota wait over: the deferred launch has started.";

/**
 * The recheck outcome still worth showing under the panel's facts, or null once
 * the wait has moved on since it was asked: another check ran (the hub's tick,
 * the operator's Resume, another recheck — `checks` changed or the next check
 * moved), or the operator paused or resumed it. A stale "Still waiting (paused
 * by operator)" beside a running countdown would contradict the facts above it.
 */
export function currentRecheckOutcome(
	outcome: QuotaRecheckOutcome | null,
	wait: Pick<QuotaWait, "nextCheckAt" | "checks" | "pausedByOperator">,
): QuotaRecheckOutcome | null {
	if (outcome?.kind !== "waiting") return outcome;
	const moved =
		outcome.nextCheckAt !== wait.nextCheckAt || outcome.checks !== wait.checks || outcome.paused !== wait.pausedByOperator;
	return moved ? null : outcome;
}

/** The line the panel shows under its facts after a recheck, or null for nothing to say. */
export function recheckOutcomeMessage(outcome: QuotaRecheckOutcome | null): { tone: "success" | "muted" | "error"; text: string } | null {
	if (!outcome) return null;
	switch (outcome.kind) {
		case "resumed":
			return { tone: "success", text: QUOTA_RESUMED_MESSAGE };
		case "waiting":
			return outcome.paused
				? { tone: "muted", text: "Still waiting (paused by operator): the reading was recorded. Resume rechecks and launches it once the quota allows." }
				: { tone: "muted", text: `Still waiting: next check ${quotaDateTime(outcome.nextCheckAt, true)}.` };
		case "gone":
			return null;
		case "error":
			return { tone: "error", text: outcome.message };
	}
}

/** The workflow statuses whose detail offers the panel's Pause (the hub pauses a `quota_wait` workflow). */
export function quotaWaitPausable(workflow: Pick<Workflow, "status">): boolean {
	return workflow.status === "quota_wait";
}

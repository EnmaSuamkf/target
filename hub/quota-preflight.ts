/**
 * Usage protection when a queued run gets its turn (rule H1; bridge contract
 * rows B1 and B3).
 *
 * The hub checks the quota before it sends a run to the awb broker
 * (quota-wait.ts `gateLaunch`). The run can then wait a long time for its
 * workdir lock, and the quota may be used up when its turn comes. A broker that
 * advertises the `preflight` capability (awb-capabilities.ts) asks the hub once
 * the run holds the lock and before the agent executes: it POSTs
 * `{ "preflight": true, "jobId" }` to the event's `preflightUrl`
 * (`/api/steps/:id/preflight?token=…` or `/api/recoveries/:id/preflight?token=…`,
 * authenticated with that run's own callback token). The hub applies the same
 * gate as before the dispatch and answers `{ "proceed": true }` or
 * `{ "proceed": false, "reason": "quota_wait" }`; on the latter the agent never
 * executes and the broker's result callback is `{ ok: false, notStarted: true }`,
 * which the hub ignores (the wait already holds the operation).
 *
 * What lives here: the RUN RECORD of a step's last dispatched agent run (which
 * operation it is, a hash of its callback token, what its dispatch consumed),
 * persisted on the step so a hub restart between the dispatch and the check
 * still knows what to defer; the answer shapes; the time budget of an answer.
 * The decision and the state changes are workflow.ts's (`preflightStepRun`,
 * `preflightRecoveryRun`), next to the other quota-wait transitions.
 */
import * as crypto from "node:crypto";
import { open } from "./db.ts";
import type { QuotaWaitOperation, QuotaWaitReplay } from "./quota-wait.ts";

/** The `reason` of a "do not proceed" answer: the run is held by a quota wait. */
export const PREFLIGHT_DEFER_REASON = "quota_wait";

/**
 * How long the hub takes at most to decide (the rule: answer within 15 s; the
 * broker waits 20 s). A reading that has not arrived by then lets the run start
 * and is discarded: it can no longer create a wait.
 */
export const PREFLIGHT_ANSWER_BUDGET_MS = 12_000;

/**
 * A run whose pre-start check comes within this long of its dispatch is
 * checked on the reading the dispatch took (the 60 s cache); one that waited
 * longer in the broker's queue gets a fresh reading.
 */
export const PREFLIGHT_CACHED_READING_MS = 5_000;

/** Test seam: the tests shorten the budget instead of waiting out the real 12 s. */
export const preflightLimits = { budgetMs: PREFLIGHT_ANSWER_BUDGET_MS };

export interface PreflightAnswer {
	proceed: boolean;
	/** Only on `proceed: false`: a short code (B1). */
	reason?: string;
}

export const PROCEED: PreflightAnswer = Object.freeze({ proceed: true });
export const DEFER: PreflightAnswer = Object.freeze({ proceed: false, reason: PREFLIGHT_DEFER_REASON });

/**
 * What a dispatch consumed that a run which never starts must give back when
 * its pre-start check defers it (and take again if it starts after all): the
 * pipeline / standalone reports it marked delivered, the "interrupted by the
 * operator" note it took, and the compaction marker it closed.
 */
export interface StepRunUndo {
	deliveredReports: string[];
	interrupted: boolean;
	/** The workflow's `compaction_handled_at` before and after this dispatch, when it re-injected the context. */
	compaction: { before: string | null; after: string | null } | null;
	/**
	 * The handoff this dispatch carried (handoff.ts): the workflow's `handoff_run` before the dispatch marked it
	 * delivered. Null when the dispatch carried no handoff.
	 */
	handoff: { before: string | null } | null;
	/**
	 * The failed attempt this dispatch carried (failed-attempt.ts): whether it was carried before the dispatch (false,
	 * since a run carries an attempt only while it is owed). Null when the dispatch carried none.
	 */
	failedAttempt: { before: boolean } | null;
}

/** The last agent run dispatched for a step (the `steps.run_record` column). */
export interface StepRunRecord {
	/** SHA-256 of the run's callback token: the record belongs to the run that token authenticates. */
	tokenHash: string;
	/** The operation the run is, as a quota wait would hold it. */
	operation: QuotaWaitOperation;
	/** Its dispatch options, as a quota wait would replay them. */
	replay: QuotaWaitReplay;
	undo: StepRunUndo;
	/** Whether the event carried a `preflightUrl` (the broker advertised `preflight`). */
	preflight: boolean;
	dispatchedAt: string;
	/** The broker reported the run started (its `started` callback): it can no longer be deferred. */
	started: boolean;
	/** The quota wait the pre-start check stored for this run; null while it was not deferred. */
	deferredWaitId: string | null;
	/**
	 * The broker started the run although the check answered not to (its answer
	 * was lost): the wait was dropped and the run is followed as any other.
	 */
	startedAnyway: boolean;
	/**
	 * A paused Target held the run at its pre-start check (target-guard.ts): the operation
	 * is held, not waited on, and the check's answer is `target_paused`.
	 */
	targetHeld?: boolean;
}

/** The hash a run record keeps of its run's callback token. */
export function hashRunToken(token: string): string {
	return crypto.createHash("sha256").update(`target-run\0${token}`).digest("hex");
}

/** Stores (replaces) the record of the run just dispatched for `stepId`. */
export function writeStepRunRecord(stepId: string, record: StepRunRecord): void {
	open().prepare("UPDATE steps SET run_record = ? WHERE id = ?").run(JSON.stringify(record), stepId);
}

/** The step's last run record, or null (none, or unreadable). */
export function getStepRunRecord(stepId: string): StepRunRecord | null {
	const row = open().prepare("SELECT run_record FROM steps WHERE id = ?").get(stepId) as { run_record?: unknown } | undefined;
	if (!row || typeof row.run_record !== "string") return null;
	try {
		const parsed = JSON.parse(row.run_record) as Partial<StepRunRecord>;
		if (typeof parsed.tokenHash !== "string" || !parsed.operation || !parsed.replay) return null;
		return {
			tokenHash: parsed.tokenHash,
			operation: parsed.operation,
			replay: parsed.replay,
			undo: {
				deliveredReports: Array.isArray(parsed.undo?.deliveredReports) ? parsed.undo.deliveredReports.map(String) : [],
				interrupted: parsed.undo?.interrupted === true,
				compaction: parsed.undo?.compaction ?? null,
				handoff: parsed.undo?.handoff && typeof parsed.undo.handoff === "object" ? { before: typeof parsed.undo.handoff.before === "string" ? parsed.undo.handoff.before : null } : null,
				failedAttempt: parsed.undo?.failedAttempt && typeof parsed.undo.failedAttempt === "object" ? { before: parsed.undo.failedAttempt.before === true } : null,
			},
			preflight: parsed.preflight === true,
			dispatchedAt: String(parsed.dispatchedAt ?? ""),
			started: parsed.started === true,
			deferredWaitId: typeof parsed.deferredWaitId === "string" ? parsed.deferredWaitId : null,
			startedAnyway: parsed.startedAnyway === true,
			targetHeld: parsed.targetHeld === true,
		};
	} catch {
		return null;
	}
}

/** The record of the run `token` authenticates: null when the step's last run is another one (or none is recorded). */
export function stepRunRecordFor(stepId: string, token: string): StepRunRecord | null {
	const record = getStepRunRecord(stepId);
	return record && record.tokenHash === hashRunToken(token) ? record : null;
}

/** Updates part of the step's run record, only while it is still the record of the run `tokenHash` names. */
export function updateStepRunRecord(
	stepId: string,
	tokenHash: string,
	change: Partial<Pick<StepRunRecord, "deferredWaitId" | "startedAnyway" | "started" | "targetHeld">>,
): boolean {
	const record = getStepRunRecord(stepId);
	if (!record || record.tokenHash !== tokenHash) return false;
	writeStepRunRecord(stepId, { ...record, ...change });
	return true;
}

/** The broker reported that the run `token` authenticates has started (its `started` callback). */
export function markStepRunStarted(stepId: string, token: string): void {
	const record = stepRunRecordFor(stepId, token);
	if (record && !record.started) updateStepRunRecord(stepId, record.tokenHash, { started: true });
}

/**
 * Agent dispatches between the record being written and the broker's answer
 * being handled (runner.ts). A broker that is not busy asks the pre-start check
 * at once, so the check can arrive before the hub has marked the step `queued`:
 * a step in this set is in flight even while it still reads `pending`.
 */
const dispatchesInFlight = new Map<string, number>();

/**
 * Counted per step: a judge pass can be dispatched while the exec dispatch of the
 * same step still waits for its answer, and each dispatch ends on its own.
 */
export function markDispatchInFlight(stepId: string): void {
	dispatchesInFlight.set(stepId, (dispatchesInFlight.get(stepId) ?? 0) + 1);
}

/**
 * The runs whose callbacks (`started` or `result`) arrived while their dispatch was
 * still waiting for the hook's answer, keyed by step and run token. The answer that
 * comes later does not fail such a step: the broker took that run (runner.ts).
 */
const runsReportedIn = new Set<string>();

function runKey(stepId: string, tokenHash: string): string {
	return `${stepId}\n${tokenHash}`;
}

/** A run of this step, with this token, reported in while its dispatch waits (workflow.ts `acceptInFlightRun`). */
export function noteRunReportedIn(stepId: string, tokenHash: string): void {
	runsReportedIn.add(runKey(stepId, tokenHash));
}

/**
 * Ends one dispatch of `stepId` once its answer is handled. True when the run of
 * THIS dispatch (its token) reported in while the answer was out.
 */
export function endDispatch(stepId: string, tokenHash: string): boolean {
	const left = (dispatchesInFlight.get(stepId) ?? 0) - 1;
	if (left > 0) dispatchesInFlight.set(stepId, left);
	else dispatchesInFlight.delete(stepId);
	const key = runKey(stepId, tokenHash);
	const reported = runsReportedIn.has(key);
	runsReportedIn.delete(key);
	return reported;
}

export function isDispatchInFlight(stepId: string): boolean {
	return (dispatchesInFlight.get(stepId) ?? 0) > 0;
}

/**
 * Runs `decide` within the answer budget. `decide` gets `claim`, which it must
 * call (and get true from) right before it changes anything: once the budget
 * ran out the answer was already "proceed", and the decision may no longer
 * create a wait. Never rejects: an internal error lets the run start.
 */
export function withPreflightBudget(
	decide: (claim: () => boolean) => Promise<PreflightAnswer>,
	onExpired: () => void,
	onError: (err: unknown) => void,
	budgetMs = preflightLimits.budgetMs,
): Promise<PreflightAnswer> {
	let decided = false;
	const claim = (): boolean => {
		if (decided) return false;
		decided = true;
		return true;
	};
	return new Promise<PreflightAnswer>((resolve) => {
		const timer = setTimeout(() => {
			if (!claim()) return;
			onExpired();
			resolve(PROCEED);
		}, budgetMs);
		timer.unref?.();
		decide(claim).then(
			(answer) => {
				clearTimeout(timer);
				decided = true;
				resolve(answer);
			},
			(err: unknown) => {
				clearTimeout(timer);
				decided = true;
				onError(err);
				resolve(PROCEED);
			},
		);
	});
}

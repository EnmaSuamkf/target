/**
 * Quota waits (usage protection, milestone 2, contract rows G1, G3, G5, G6):
 * an agent launch the quota gate (quota-gate.ts) deferred, persisted so the
 * same operation can be launched exactly once when the quota allows it.
 *
 * What lives here:
 *  - `gateLaunch(runner, model)` — the gate as the launch paths call it: the
 *    effective runner and model of the launch in, a decision out. The launch
 *    is checked with its HARNESS's effective settings (quota-settings.ts
 *    `resolveLaunchQuotaSettings`, contract row K3): the runner's own enabled
 *    flag and threshold, or the global ones it inherits. It answers
 *    synchronously when no reading is needed (a runner without quota readings,
 *    protection off globally or for that harness), so those launches keep
 *    their exact timing; for claude/codex/copilot it reads through `readQuota`
 *    (or the reader a test injects in `_quotaLaunchImpl`).
 *  - the `quota_waits` rows (table created in db.ts): at most one active row
 *    per workflow, its G3 fields plus the internal `replay` data (dispatch
 *    options, the branch task, the recovery's kind and reason) that never
 *    leave the hub;
 *  - `publicQuotaWait` — the G3 `quotaWait` object of the workflow API;
 *  - `reportQuotaWait` — the G5 `workflow.quota_wait` report event.
 *  Both carry the wait's `harness` and `effectiveThreshold` (K3): the harness
 *  whose settings deferred the launch and the threshold it was checked against.
 *
 * What does NOT live here: the step and workflow state changes of entering a
 * wait. dispatchStep (runner.ts) and beginRecovery (workflow.ts) evaluate the
 * gate before any side effect of the launch, and hand a "wait" to the handler
 * workflow.ts registers (`setQuotaDeferralHandler`), which owns status writes
 * and their events. Rechecking and resuming a wait are milestone 2's D3.
 */
import * as crypto from "node:crypto";
import { open, type Step, type StepStatus, type Workflow, type WorkflowStatus } from "./db.ts";
import {
	checkQuotaGate,
	evaluateQuotaGate,
	type QuotaBlockingWindow,
	type QuotaGateCheck,
	type QuotaReader,
} from "./quota-gate.ts";
import { resolveLaunchQuotaSettings, type QuotaSettings } from "./quota-settings.ts";
import { isQuotaRunner, readQuota, type QuotaRunner, type ReadQuotaOptions } from "./quota.ts";
import { emit as reportEmit } from "./reporter.ts";

// ---------------------------------------------------------------------------
// The gate at a launch

/**
 * Test seam. `read` is how a launch reads its quota: `readQuota` in the hub.
 * `null` switches readings off for the whole process: every launch is allowed
 * without one, synchronously. The test setup (test-setup.ts) does that, so no
 * test that is not about quotas ever reaches a real account, a CLI or the
 * network, and none of them sees a change of timing; the quota tests inject a
 * fake reader instead. `clock` is the wall clock the decision is made at.
 */
export const _quotaLaunchImpl: { read: QuotaReader | null; clock: () => number } = {
	read: readQuota,
	clock: () => Date.now(),
};

/**
 * The quota gate for one launch on `runner` with `model` (the EFFECTIVE ones:
 * a standalone step's own runner and model, a ▶ run's, the recovery agent's
 * recovery model), checked against that runner's harness settings: no check
 * at all while protection is off for it (globally or for the harness alone),
 * else a window above its effective threshold defers the launch. Returns the
 * check right away when no reading is needed, else a promise of it. Never
 * throws or rejects for a reading problem: an unreadable quota is "unknown",
 * which lets the launch start.
 */
export function gateLaunch(
	runner: string | null,
	model: string | null,
	options: ReadQuotaOptions = {},
): QuotaGateCheck | Promise<QuotaGateCheck> {
	const launch = resolveLaunchQuotaSettings({ runner, model });
	const settings: QuotaSettings = { enabled: launch.effectiveEnabled, thresholdPercent: launch.effectiveThreshold };
	const name = launch.runner;
	const now = _quotaLaunchImpl.clock();
	if (!isQuotaRunner(name) || !settings.enabled) {
		const gate = evaluateQuotaGate({ runner: name, model, reading: null, settings, now });
		// Off for this harness only: say so (the global "usage protection is off" otherwise).
		if (isQuotaRunner(name) && !launch.globalOff) gate.reason = `usage protection is off for ${name}`;
		return { gate, reading: null };
	}
	const read = _quotaLaunchImpl.read;
	if (read === null) {
		return {
			gate: {
				decision: "allow",
				runner: name,
				model: typeof model === "string" && model.trim() !== "" ? model.trim() : null,
				thresholdPercent: settings.thresholdPercent,
				blockingWindows: [],
				reason: "quota readings are switched off in this process",
				nextCheckAt: null,
			},
			reading: null,
		};
	}
	return checkQuotaGate({ runner: name, model, read, settings, clock: _quotaLaunchImpl.clock, refresh: options.refresh === true, dockerToken: options.dockerToken === true }).then(
		(check) => decideWithCurrentSettings(check, name, model, settings),
	);
}

/**
 * A reading takes time, and the operator may change the usage-protection
 * settings meanwhile (PUT /api/settings/quota). The decision is made with the
 * settings in force when the reading ARRIVES, not when it was asked for: an
 * initial launch then never enters a wait on a threshold the operator already
 * raised, and a recheck never resumes (or keeps) a wait on one the operator
 * already changed. The caller acts on the answer in the same turn of the event
 * loop, so no further change can land in between.
 */
function decideWithCurrentSettings(check: QuotaGateCheck, runner: string, model: string | null, asked: QuotaSettings): QuotaGateCheck {
	const launch = resolveLaunchQuotaSettings({ runner, model });
	if (launch.effectiveEnabled === asked.enabled && launch.effectiveThreshold === asked.thresholdPercent) return check;
	const current: QuotaSettings = { enabled: launch.effectiveEnabled, thresholdPercent: launch.effectiveThreshold };
	const gate = evaluateQuotaGate({ runner, model, reading: check.reading, settings: current, now: _quotaLaunchImpl.clock() });
	if (!current.enabled && !launch.globalOff) gate.reason = `usage protection is off for ${runner}`;
	return { gate, reading: check.reading };
}

/** Whether `gateLaunch` answered with a promise (a reading is being made). */
export function isPendingGate(value: QuotaGateCheck | Promise<QuotaGateCheck>): value is Promise<QuotaGateCheck> {
	return value instanceof Promise;
}

/**
 * The one log line of an "unknown" decision (the launch goes ahead). Only the
 * runner, the reading's reason code and the hub's own ids: never a token,
 * email, account id or anything the provider said.
 */
export function quotaUnknownLine(check: QuotaGateCheck, where: string, outcome = "launching anyway"): string {
	const reading = check.reading;
	const status = reading?.status === "ok" && reading.entitlement === "unknown" ? "entitlement_unknown" : reading?.status;
	const reason = reading?.reason ?? status ?? "no_reading";
	return `quota unknown: runner=${check.gate.runner} reason=${reason} (${where}) — ${outcome}`;
}

// ---------------------------------------------------------------------------
// The deferred operation

export const QUOTA_WAIT_OPERATION_KINDS = ["exec", "judge", "retry", "timeout_retry", "branch", "recovery"] as const;
export type QuotaWaitOperationKind = (typeof QUOTA_WAIT_OPERATION_KINDS)[number];
export type QuotaWaitPhase = "exec" | "judge" | "on_success" | "on_failure";
export type QuotaWaitBranch = "on_success" | "on_failure";

/** What was deferred (contract row G3). */
export interface QuotaWaitOperation {
	kind: QuotaWaitOperationKind;
	phase: QuotaWaitPhase;
	/** A ▶ run (outside the sequential engine). */
	manual: boolean;
	/** The command step's branch agent; null for anything but `branch`. */
	branch: QuotaWaitBranch | null;
}

/**
 * Everything needed to launch the deferred operation again, exactly as it
 * would have been launched. Kept in the row, never in the API object.
 */
export interface QuotaWaitReplay {
	/** dispatchStep's mode. */
	mode: "exec" | "judge";
	/** dispatchStep's `resumeSession` (null = its default). */
	resumeSession: boolean | null;
	/** A judge rejection's reason, carried into the retry's prompt. */
	retryReason: string | null;
	/** The previous attempt timed out (the timeout note goes into the prompt). */
	timedOut: boolean;
	/** dispatchStep's `manual`. */
	manual: boolean;
	/** A command step's branch agent and its task. */
	branchTask: { branch: QuotaWaitBranch; task: string } | null;
	/** A deferred Failure recovery: what failed and why (the recovery row is only created when it launches). */
	recovery: { failureKind: string; reason: string } | null;
	/** The recovery's id once one exists; null while its launch is deferred. */
	recoveryId: string | null;
	/** The step's status when the launch was deferred (before holdStepForQuotaWait). */
	stepStatus: StepStatus | null;
	/**
	 * The workflow's status when the launch was deferred. A ▶ operation never
	 * sets the workflow `running`, so its resume (or its cancellation) hands
	 * this badge back; null for an engine operation or an older row.
	 */
	workflowStatus: WorkflowStatus | null;
	/**
	 * A retry (after a judge's rejection or a timeout) whose counted retry was
	 * given back while it waits (db.ts `holdStepForQuotaWait`): its resume
	 * takes it again just before the launch.
	 */
	retryReleased: boolean;
	/**
	 * Rule H2: the operation's run was cut by the provider's usage limit (bridge
	 * contract row B2). Its resume continues the cut work instead of repeating
	 * it (workflow.ts `resumeCutOperation`); null for anything else. Carried by
	 * the resumed run too (its run record), so a later cut of the same operation
	 * knows how many it already had. Optional: absent (older rows) is null.
	 */
	cut?: QuotaWaitCut | null;
	/**
	 * A hash of the step's run token when this wait was claimed for its resume
	 * (workflow.ts `resumeClaimedQuotaWait`). The resume's dispatch rotates the
	 * token before it sends the run, so a hub that stops after a claim can tell,
	 * at boot, whether the run may already have reached the broker (the token
	 * changed: it is not launched again) or not (re-armed).
	 */
	tokenBeforeLaunch?: string | null;
	/**
	 * The recovery (`recoveryId`) exists and this wait holds it: a recovery cut
	 * by the usage limit, or one its pre-start check deferred. Its resume
	 * relaunches that same recovery (workflow.ts `relaunchHeldRecovery`).
	 */
	recoveryHeld?: boolean;
	/** The held recovery's relaunch was sent (set BEFORE the request): a hub stopping after it does not send it again. */
	recoveryRelaunchSent?: boolean;
	/** The held recovery gave its recovery back to the step's budget while it waits (a recovery that never started). */
	recoveryCountReleased?: boolean;
	/**
	 * A pipeline's retry (a command step re-runs its pipeline after a failed run), held
	 * by a paused Target (target-guard.ts). Its retry count is given back while it is held
	 * (`retryReleased`), and its resume takes it again.
	 */
	retry?: boolean;
}

/** Bridge contract row B2: a run cut by the provider's usage limit. */
export interface QuotaWaitCut {
	/** How many times this same operation has been cut so far (1 for the first cut). */
	count: number;
	/** The session the cut run reported: its resume continues it. Null: a new conversation. */
	sessionId: string | null;
	/** When the provider said the limit resets (ISO 8601), or null. */
	resetsAt: string | null;
}

/**
 * After this many resumes of the same operation cut by a usage limit, the next
 * cut fails the step as an ordinary failure would (rule H2): it can never loop.
 */
export const MAX_USAGE_LIMIT_RESUMES = 3;

export type QuotaWaitOutcome = "resumed" | "cancelled";

/**
 * Where a wait came from (optional in the API, contract rows G3/G5 unchanged):
 *  - "launch": the gate before the dispatch (milestone 2; every row written
 *    before this field existed reads as this);
 *  - "queued": the pre-start check of a run already queued on the broker, when
 *    its turn came (quota-preflight.ts, rule H1, bridge contract row B1);
 *  - "usage_limit": a run the provider's usage limit cut while it was working
 *    (rule H2, bridge contract row B2).
 */
export type QuotaWaitOrigin = "launch" | "queued" | "usage_limit";

/** A quota wait as stored (internal: carries the replay data). */
export interface QuotaWait {
	id: string;
	workflowId: string;
	stepId: string;
	/** The launch's effective runner: also its harness (K3), whose settings deferred it. */
	runner: QuotaRunner;
	model: string | null;
	accountKey: string | null;
	operation: QuotaWaitOperation;
	reason: string;
	/** The threshold the last check used: the harness's effective threshold then (K3 `effectiveThreshold`). */
	thresholdPercent: number;
	blockingWindows: QuotaBlockingWindow[];
	since: string;
	lastCheckAt: string;
	nextCheckAt: string;
	checks: number;
	pausedByOperator: boolean;
	/** Where the wait came from: the gate before the dispatch, or the pre-start check of a queued run. */
	origin: QuotaWaitOrigin;
	replay: QuotaWaitReplay;
	/** Set while a resume is launching the operation (claimed, not yet cleared). Internal. */
	claimedAt: string | null;
	outcome: QuotaWaitOutcome | null;
	clearedAt: string | null;
	updatedAt: string;
}

/** The `quotaWait` object of GET /api/workflows and /api/workflows/:id (contract rows G3 and K3). */
export interface PublicQuotaWait {
	id: string;
	runner: QuotaRunner;
	/** K3: the harness whose settings deferred the launch (its effective runner). */
	harness: QuotaRunner;
	model: string | null;
	accountKey: string | null;
	stepId: string;
	operation: QuotaWaitOperation;
	reason: string;
	thresholdPercent: number;
	/** K3: the harness's effective threshold the wait was last checked against (= thresholdPercent). */
	effectiveThreshold: number;
	blockingWindows: QuotaBlockingWindow[];
	since: string;
	lastCheckAt: string;
	nextCheckAt: string;
	checks: number;
	pausedByOperator: boolean;
	/**
	 * Optional, and only there when it is not "launch" (so every other wait keeps
	 * exactly the G3 shape, and an older hub sends none): "queued" when a run
	 * already queued on the broker was deferred when its turn came;
	 * "usage_limit" when a run was cut by the provider's usage limit while it
	 * was working. Absent means the gate deferred the launch before it was sent
	 * to the broker.
	 */
	origin?: Exclude<QuotaWaitOrigin, "launch">;
}

/** The dispatch options a deferred agent launch was asked with (dispatchStep's). */
export interface DispatchReplayOptions {
	mode?: "exec" | "judge";
	resumeSession?: boolean;
	retryReason?: string;
	timedOut?: boolean;
	manual?: boolean;
	branchTask?: { branch: QuotaWaitBranch; task: string };
	/** The continuation of an operation cut by the usage limit (rule H2): its kind and its cut so far. */
	cutResume?: QuotaCutResume;
}

/** What a dispatch continuing a cut operation carries (runner.ts `dispatchStep`). */
export interface QuotaCutResume {
	/** The kind of the operation that was cut: the continuation stays that operation. */
	kind: QuotaWaitOperationKind;
	count: number;
	sessionId: string | null;
	resetsAt: string | null;
}

/**
 * The operation and replay data of a dispatchStep launch. Which kind it is
 * follows from its options: a judge pass, a branch agent, a retry after a
 * timeout, a retry with a judge's reason, else the step's own work.
 */
export function dispatchOperation(step: Step, options: DispatchReplayOptions): { operation: QuotaWaitOperation; replay: QuotaWaitReplay } {
	const mode = options.mode ?? "exec";
	const manual = options.manual ?? (mode === "judge" || options.branchTask ? step.manualRun === true : false);
	let operation: QuotaWaitOperation;
	const cut = options.cutResume;
	if (cut && mode !== "judge" && !options.branchTask && (cut.kind === "exec" || cut.kind === "retry" || cut.kind === "timeout_retry")) {
		// A cut exec, retry or timeout retry continues as the same operation.
		operation = { kind: cut.kind, phase: "exec", manual, branch: null };
	} else if (mode === "judge") operation = { kind: "judge", phase: "judge", manual, branch: null };
	else if (options.branchTask) operation = { kind: "branch", phase: options.branchTask.branch, manual, branch: options.branchTask.branch };
	else if (options.timedOut) operation = { kind: "timeout_retry", phase: "exec", manual, branch: null };
	else if (options.retryReason !== undefined) operation = { kind: "retry", phase: "exec", manual, branch: null };
	else operation = { kind: "exec", phase: "exec", manual, branch: null };
	return {
		operation,
		replay: {
			mode,
			resumeSession: options.resumeSession ?? null,
			retryReason: options.retryReason ?? null,
			timedOut: options.timedOut === true,
			manual,
			branchTask: options.branchTask ? { branch: options.branchTask.branch, task: options.branchTask.task } : null,
			recovery: null,
			recoveryId: null,
			stepStatus: step.status,
			workflowStatus: null,
			retryReleased: false,
			cut: cut ? { count: cut.count, sessionId: cut.sessionId, resetsAt: cut.resetsAt } : null,
		},
	};
}

/**
 * A launch the gate deferred, as dispatchStep / beginRecovery hand it to the
 * registered handler. `check.gate.decision` is "wait".
 */
export interface QuotaDeferral {
	step: Step;
	workflow: Workflow;
	check: QuotaGateCheck;
	operation: QuotaWaitOperation;
	replay: QuotaWaitReplay;
	/** Where it came from, for the log line. */
	where: string;
	/** The caller's logger. */
	log: (message: string, type?: "info" | "warning" | "error") => void;
	/** "launch" (default): the gate before the dispatch; "queued": the pre-start check of a queued run. */
	origin?: QuotaWaitOrigin;
	/**
	 * Called inside the transaction that stores a NEW wait, before anything is
	 * reported: what else the deferral must undo or record atomically with it
	 * (the pre-start check: the run record, a never-started recovery). Throwing
	 * rolls the whole deferral back.
	 */
	onHeld?: (wait: QuotaWait) => void;
}

/** Enters the wait for a deferred launch. Returns whether a wait now holds the operation. */
export type QuotaDeferralHandler = (deferral: QuotaDeferral) => boolean;

let deferralHandler: QuotaDeferralHandler | null = null;

/**
 * Registers what entering a wait does (workflow.ts: hold the step, persist
 * the row, set the workflow `quota_wait`, report). `null` removes it.
 */
export function setQuotaDeferralHandler(handler: QuotaDeferralHandler | null): void {
	deferralHandler = handler;
}

/**
 * Hands a deferred launch to the registered handler. Without one (nothing
 * registered it) the launch still does not start: the gate said wait.
 */
export function deferLaunch(deferral: QuotaDeferral): boolean {
	if (!deferralHandler) return false;
	return deferralHandler(deferral);
}

// ---------------------------------------------------------------------------
// Rows

function parseJson<T>(raw: unknown, fallback: T): T {
	try {
		return JSON.parse(String(raw)) as T;
	} catch {
		return fallback;
	}
}

function emptyReplay(): QuotaWaitReplay {
	return {
		mode: "exec",
		resumeSession: null,
		retryReason: null,
		timedOut: false,
		manual: false,
		branchTask: null,
		recovery: null,
		recoveryId: null,
		stepStatus: null,
		workflowStatus: null,
		retryReleased: false,
		cut: null,
	};
}

function rowToQuotaWait(row: Record<string, unknown>): QuotaWait {
	const branch = row.operation_branch === "on_success" || row.operation_branch === "on_failure" ? row.operation_branch : null;
	return {
		id: String(row.id),
		workflowId: String(row.workflow_id),
		stepId: String(row.step_id),
		runner: String(row.runner) as QuotaRunner,
		model: row.model == null ? null : String(row.model),
		accountKey: row.account_key == null ? null : String(row.account_key),
		operation: {
			kind: String(row.operation_kind) as QuotaWaitOperationKind,
			phase: String(row.operation_phase) as QuotaWaitPhase,
			manual: Number(row.operation_manual ?? 0) === 1,
			branch,
		},
		reason: String(row.reason),
		thresholdPercent: Number(row.threshold_percent),
		blockingWindows: parseJson<QuotaBlockingWindow[]>(row.blocking_windows, []),
		since: String(row.since),
		lastCheckAt: String(row.last_check_at),
		nextCheckAt: String(row.next_check_at),
		checks: Number(row.checks ?? 0),
		pausedByOperator: Number(row.paused_by_operator ?? 0) === 1,
		origin: row.origin === "queued" || row.origin === "usage_limit" ? row.origin : "launch",
		replay: { ...emptyReplay(), ...parseJson<Partial<QuotaWaitReplay>>(row.replay, {}) },
		claimedAt: row.claimed_at == null ? null : String(row.claimed_at),
		outcome: row.outcome === "resumed" || row.outcome === "cancelled" ? row.outcome : null,
		clearedAt: row.cleared_at == null ? null : String(row.cleared_at),
		updatedAt: String(row.updated_at),
	};
}

/** The workflow's active (uncleared) quota wait, or null. */
export function getActiveQuotaWait(workflowId: string): QuotaWait | null {
	const row = open().prepare("SELECT * FROM quota_waits WHERE workflow_id = ? AND cleared_at IS NULL").get(workflowId);
	return row ? rowToQuotaWait(row as Record<string, unknown>) : null;
}

/** One quota wait by id (active or cleared), or null. */
export function getQuotaWait(id: string): QuotaWait | null {
	const row = open().prepare("SELECT * FROM quota_waits WHERE id = ?").get(id);
	return row ? rowToQuotaWait(row as Record<string, unknown>) : null;
}

/** Every active quota wait, the one to check first first. */
export function listActiveQuotaWaits(): QuotaWait[] {
	const rows = open().prepare("SELECT * FROM quota_waits WHERE cleared_at IS NULL ORDER BY next_check_at, rowid").all();
	return (rows as Record<string, unknown>[]).map(rowToQuotaWait);
}

/** Every quota wait of a workflow, oldest first (history included). */
export function listQuotaWaits(workflowId: string): QuotaWait[] {
	const rows = open().prepare("SELECT * FROM quota_waits WHERE workflow_id = ? ORDER BY since, rowid").all(workflowId);
	return (rows as Record<string, unknown>[]).map(rowToQuotaWait);
}

export interface NewQuotaWait {
	workflowId: string;
	stepId: string;
	runner: QuotaRunner;
	model: string | null;
	accountKey: string | null;
	operation: QuotaWaitOperation;
	reason: string;
	thresholdPercent: number;
	blockingWindows: QuotaBlockingWindow[];
	nextCheckAt: string;
	pausedByOperator: boolean;
	replay: QuotaWaitReplay;
	/** Defaults to "launch". */
	origin?: QuotaWaitOrigin;
	/** When the gate decided; defaults to now. Also the first check. */
	at?: string;
}

/**
 * Stores a new active wait. When the workflow already has one, nothing is
 * written and that one is returned with `created: false`: a workflow holds at
 * most one deferred operation, and the first one to be deferred keeps it.
 */
export function insertQuotaWait(input: NewQuotaWait): { wait: QuotaWait; created: boolean } {
	const existing = getActiveQuotaWait(input.workflowId);
	if (existing) return { wait: existing, created: false };
	const id = crypto.randomUUID();
	const at = input.at ?? new Date().toISOString();
	try {
		open()
			.prepare(
				`INSERT INTO quota_waits (id, workflow_id, step_id, runner, model, account_key,
				 operation_kind, operation_phase, operation_manual, operation_branch,
				 reason, threshold_percent, blocking_windows, since, last_check_at, next_check_at, checks,
				 paused_by_operator, replay, origin, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.workflowId,
				input.stepId,
				input.runner,
				input.model,
				input.accountKey,
				input.operation.kind,
				input.operation.phase,
				input.operation.manual ? 1 : 0,
				input.operation.branch,
				input.reason,
				input.thresholdPercent,
				JSON.stringify(input.blockingWindows),
				at,
				at,
				input.nextCheckAt,
				input.pausedByOperator ? 1 : 0,
				JSON.stringify(input.replay),
				input.origin ?? "launch",
				at,
			);
	} catch (err) {
		// Lost a race for the workflow's one active row (the partial unique index).
		const winner = getActiveQuotaWait(input.workflowId);
		if (winner) return { wait: winner, created: false };
		throw err;
	}
	const wait = getQuotaWait(id);
	if (!wait) throw new Error("quota wait disappeared");
	return { wait, created: true };
}

/**
 * Clears an active wait with its outcome and returns it, or null when it was
 * no longer active (already cleared by somebody else). The row stays as history.
 */
export function clearQuotaWait(id: string, outcome: QuotaWaitOutcome, at = new Date().toISOString()): QuotaWait | null {
	// A wait being launched (claimed) is the resume's to clear: a cancel never
	// takes it away from under its launch.
	const claimed = outcome === "cancelled" ? " AND claimed_at IS NULL" : "";
	const changed = open()
		.prepare(`UPDATE quota_waits SET cleared_at = ?, outcome = ?, updated_at = ? WHERE id = ? AND cleared_at IS NULL${claimed}`)
		.run(at, outcome, at, id).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

/** What a recheck that still finds the account limited writes on the wait. */
export interface QuotaRecheckUpdate {
	runner: QuotaRunner;
	model: string | null;
	accountKey: string | null;
	reason: string;
	/** The threshold the recheck evaluated (the settings in force then). */
	thresholdPercent: number;
	blockingWindows: QuotaBlockingWindow[];
	lastCheckAt: string;
	nextCheckAt: string;
}

/**
 * Records a recheck that keeps the wait: reason, blocking windows, when it was
 * checked, when to check next, one more check. Only an active wait: returns
 * null when it was cleared meanwhile (a concurrent resume or cancel won).
 */
export function recordQuotaRecheck(id: string, update: QuotaRecheckUpdate): QuotaWait | null {
	const changed = open()
		.prepare(
			`UPDATE quota_waits SET runner = ?, model = ?, account_key = COALESCE(?, account_key), reason = ?,
			 threshold_percent = ?, blocking_windows = ?, last_check_at = ?, next_check_at = ?, checks = checks + 1, updated_at = ?
			 WHERE id = ? AND cleared_at IS NULL AND claimed_at IS NULL`,
		)
		.run(
			update.runner,
			update.model,
			update.accountKey,
			update.reason,
			update.thresholdPercent,
			JSON.stringify(update.blockingWindows),
			update.lastCheckAt,
			update.nextCheckAt,
			update.lastCheckAt,
			id,
		).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

/**
 * Claims a wait for its resume: ONE statement that marks it `claimed_at` only
 * while it is still active, unclaimed and not paused by the operator. Whoever
 * gets the row back — and only that caller — launches the deferred operation;
 * every concurrent recheck (the API, the tick, the boot pass, an operator
 * Resume) gets null and launches nothing. The row stays active until the
 * launch is done (`finishClaimedQuotaWait`), so a hub that stops in between
 * still finds it at boot and re-arms it (`unclaimQuotaWait`).
 */
/**
 * Makes an active, unclaimed wait due at `at` (its next check brought forward),
 * nothing else. A settings change does this to the waits it affects, in the
 * same transaction as the save, so a hub that stops before the recheck runs
 * finds them due at boot and rechecks them then (milestone 6, D3).
 */
export function markQuotaWaitDue(id: string, at: string): QuotaWait | null {
	const changed = open()
		.prepare(
			`UPDATE quota_waits SET next_check_at = ?, updated_at = ?
			 WHERE id = ? AND cleared_at IS NULL AND claimed_at IS NULL`,
		)
		.run(at, at, id).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

export function claimQuotaWait(id: string, at: string): QuotaWait | null {
	const changed = open()
		.prepare(
			`UPDATE quota_waits SET claimed_at = ?, last_check_at = ?, checks = checks + 1, updated_at = ?
			 WHERE id = ? AND cleared_at IS NULL AND claimed_at IS NULL AND paused_by_operator = 0`,
		)
		.run(at, at, at, id).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

/** The claimed wait's operation was launched: it is cleared with outcome `resumed`. */
export function finishClaimedQuotaWait(id: string, at: string): QuotaWait | null {
	const changed = open()
		.prepare("UPDATE quota_waits SET cleared_at = ?, outcome = 'resumed', updated_at = ? WHERE id = ? AND cleared_at IS NULL AND claimed_at IS NOT NULL")
		.run(at, at, id).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

/**
 * A claim the launch never finished (the hub stopped mid-launch): the wait is
 * active and unclaimed again, due now, with its replay data as given.
 */
export function unclaimQuotaWait(id: string, at: string, replay: QuotaWaitReplay): QuotaWait | null {
	const changed = open()
		.prepare(
			"UPDATE quota_waits SET claimed_at = NULL, next_check_at = ?, replay = ?, updated_at = ? WHERE id = ? AND cleared_at IS NULL AND claimed_at IS NOT NULL",
		)
		.run(at, JSON.stringify(replay), at, id).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

/**
 * What a reading taken after a usage-limit cut adds to its wait (rule H2): the
 * windows it shows over the threshold, and — when the provider gave no reset
 * time — when to check next. Not a check of its own (`checks` unchanged). Only
 * an active, unclaimed wait; null otherwise.
 */
export function refineQuotaWait(
	id: string,
	update: { blockingWindows: QuotaBlockingWindow[]; nextCheckAt: string; accountKey: string | null },
	at = new Date().toISOString(),
): QuotaWait | null {
	const changed = open()
		.prepare(
			`UPDATE quota_waits SET blocking_windows = ?, next_check_at = ?, account_key = COALESCE(?, account_key), updated_at = ?
			 WHERE id = ? AND cleared_at IS NULL AND claimed_at IS NULL`,
		)
		.run(JSON.stringify(update.blockingWindows), update.nextCheckAt, update.accountKey, at, id).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

/** Marks an active wait paused (or no longer paused) by the operator. Null when it is not active. */
export function setQuotaWaitPaused(id: string, paused: boolean, at = new Date().toISOString()): QuotaWait | null {
	const changed = open()
		.prepare("UPDATE quota_waits SET paused_by_operator = ?, updated_at = ? WHERE id = ? AND cleared_at IS NULL AND claimed_at IS NULL")
		.run(paused ? 1 : 0, at, id).changes;
	return changed > 0 ? getQuotaWait(id) : null;
}

/** Rewrites a wait's replay data (the resume records the recovery it created). */
export function setQuotaWaitReplay(id: string, replay: QuotaWaitReplay): void {
	open().prepare("UPDATE quota_waits SET replay = ? WHERE id = ?").run(JSON.stringify(replay), id);
}

/** Removes every quota wait row of a deleted workflow (its history goes with it). */
export function deleteQuotaWaits(workflowId: string): void {
	open().prepare("DELETE FROM quota_waits WHERE workflow_id = ?").run(workflowId);
}

// ---------------------------------------------------------------------------
// On the wire

/** The G3 API object: the stored wait without its replay internals. */
export function publicQuotaWait(wait: QuotaWait | null): PublicQuotaWait | null {
	if (!wait) return null;
	return {
		id: wait.id,
		runner: wait.runner,
		harness: wait.runner,
		model: wait.model,
		accountKey: wait.accountKey,
		stepId: wait.stepId,
		operation: { ...wait.operation },
		reason: wait.reason,
		thresholdPercent: wait.thresholdPercent,
		effectiveThreshold: wait.thresholdPercent,
		blockingWindows: wait.blockingWindows.map((w) => ({ kind: w.kind, scope: w.scope, usedPercent: w.usedPercent, resetsAt: w.resetsAt })),
		since: wait.since,
		lastCheckAt: wait.lastCheckAt,
		nextCheckAt: wait.nextCheckAt,
		checks: wait.checks,
		pausedByOperator: wait.pausedByOperator,
		...(wait.origin !== "launch" ? { origin: wait.origin } : {}),
	};
}

/**
 * The data of a `workflow.quota_wait` report event (contract row G5,
 * snake_case), also a plan's `quota_wait` and the recheck command's result.
 * K3 adds `harness` and the effective threshold: `effective_threshold` in the
 * payload's snake_case, and `effectiveThreshold`, K3's own name, with the same
 * value (both equal `threshold_percent`).
 */
export function quotaWaitEventData(
	wait: QuotaWait,
	state: "waiting" | "cleared",
	outcome: QuotaWaitOutcome | null,
): Record<string, unknown> {
	return {
		state,
		outcome,
		runner: wait.runner,
		harness: wait.runner,
		model: wait.model,
		step_id: wait.stepId,
		operation: { ...wait.operation },
		reason: wait.reason,
		threshold_percent: wait.thresholdPercent,
		effective_threshold: wait.thresholdPercent,
		effectiveThreshold: wait.thresholdPercent,
		blocking_windows: wait.blockingWindows.map((w) => ({
			kind: w.kind,
			scope: w.scope,
			used_percent: w.usedPercent,
			resets_at: w.resetsAt,
		})),
		since: wait.since,
		next_check_at: wait.nextCheckAt,
		last_check_at: wait.lastCheckAt,
		checks: wait.checks,
		paused_by_operator: wait.pausedByOperator,
		// Optional (added with the pre-start check), only when not "launch": "queued".
		...(wait.origin !== "launch" ? { origin: wait.origin } : {}),
	};
}

/** Queues a `workflow.quota_wait` event (a no-op while reporting is off; never throws). */
export function reportQuotaWait(wait: QuotaWait, state: "waiting" | "cleared", outcome: QuotaWaitOutcome | null = null): void {
	reportEmit("workflow.quota_wait", { workflowId: wait.workflowId, data: quotaWaitEventData(wait, state, outcome) });
}

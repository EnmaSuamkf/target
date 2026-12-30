/**
 * Workflow engine: a workflow is N sequential steps, each dispatched as a job
 * to the ONE awb hook/agent created for that workflow. Steps run one at a
 * time, in order, resuming the same Claude session across steps
 * (see runner.ts). This module owns the state machine (draft → running →
 * paused/waiting/completed/failed) and the ~/.target/<name>-<id>.md progress
 * file. `waiting` is the manual-review gate: a step flagged for it holds the
 * whole run until a human continues it (see "manual review gate" below).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	listFieldAttachments,
	listStepAttachments,
	removeStepAttachments,
	removeWorkflowAttachments,
	saveAttachment,
} from "./attachments.ts";
import {
	createAwbHook,
	deleteAwbHook,
	ensureSandboxImage,
	deleteStandaloneHooks,
	abortAwbRun,
	type AbortOutcome,
	ensureHookMounts,
	defaultSandboxImage,
	hookRuntime,
	recoveryHookName,
	setHookEffort,
	setHookModel,
	setWorkflowHookAgent,
	standaloneHookName,
	upsertRecoveryHook,
	PUBLISHABLE_RUNNERS,
	type HookOptions,
	type PublishablePermissionMode,
	type PublishableRunner,
	type PublishableSandbox,
} from "./awb.ts";
import { effectiveDockerMounts, syncWorkflowDockerMounts } from "./docker-mounts.ts";
import { failedAttemptOf } from "./failed-attempt.ts";
import { isFinishedStep } from "./handoff.ts";
import { normalizeEffort } from "./effort.ts";
import { parseJudgeVerdict } from "./judge-verdict.ts";
import { targetDir, type HubConfig, type ReportConfig } from "./config.ts";
import { readConversationPreview, type ConversationSummary } from "./conversations.ts";
import { emit as reportEmit } from "./reporter.ts";
import { recordHubNote } from "./step-notes.ts";
import { loadEffectiveReportConfig } from "./remote-config.ts";
import {
	conversationRuntimeOf,
	effectiveRecoveryRunner,
	inheritedRuntime,
	launchRuntime,
	NOT_ON_THIS_MACHINE,
	recoveryRuntime,
	standaloneEscalation,
	standaloneRuntime,
	standaloneSettingsProblem,
	standaloneValueProblem,
	standaloneWireFields,
	stepSession,
	stepTarget,
	type InheritedRuntime,
} from "./standalone.ts";
import { storeStandaloneReport } from "./standalone-report.ts";
import { listWorkflowResourceSelections, setWorkflowResourceSelections } from "./rci-store.ts";
import { listWorkflowTcpSelections, setWorkflowTcpSelections } from "./tcp-store.ts";
import {
	clearStartAttempt,
	deleteTarget,
	getMilestone,
	getTarget,
	holdsOperationOtherThan,
	livePlannerIds,
	pauseHoldOf,
	setHeldReplay,
	requireMilestoneForLink,
	setStartAttemptPhase,
	setWorkflowMilestone,
	startAttemptOfPlanner,
	startAttemptOfStep,
	watchMilestones,
	type StartAttempt,
	type StartPlan,
	type Target,
} from "./targets-store.ts";
import {
	listHeldOperations,
	listResumingTargetIds,
	patchHeldReplay,
	refuseRemovalWhilePaused,
	settleResumedTargets,
} from "./targets-store.ts";
import {
	beginRelease,
	endRelease,
	holdLaunchIfPaused,
	holdsOperation,
	isRetryHold,
	ownReleaseOf,
	refuseIfTargetPaused,
	setHeldWhileResumingListener,
	TARGET_PAUSED_ANSWER,
	type HeldLaunch,
	type ReleaseClaim,
} from "./target-guard.ts";
import {
	dropHeldOperation,
	dropHeldOperationsOfStep,
	replaceHeldOperation,
	dropHeldOperationsOfWorkflow,
	dropHeldTurn,
	heldOperationExists,
	clearHeldCutSessions,
	heldOperationsOfStep,
	heldStepIdsOf,
	heldTurnOfWorkflow,
	pausedTargetOfWorkflow,
	type HeldOperation,
} from "./targets-store.ts";
import { readTokenUsage, sessionTranscriptFile, transcriptPath, usageSnapshot } from "./transcript.ts";
import {
	atomically,
	beginRetry,
	clearCommandReports,
	claimWorkflowCompletionNotice,
	clearCompactionMarkers,
	CLONE_NAME_PREFIX,
	completeStep,
	CONTEXT_STEP_ORDER_INDEX,
	copyTemplateNotesToStep,
	deleteStep,
	deleteWorkflow,
	failRunningStep,
	failTimedOutStep,
	findTimeoutCandidates,
	finishStepDone,
	getArchiveSettings,
	clearOrphanRetryWaits,
	clearRetryWaitOf,
	listOrphanRetryWaits,
	getContextStep,
	getReportedDigests,
	getStep,
	getSyncStepMap,
	getWorkflow,
	insertStep,
	insertWorkflow,
	clearWorkflowArchived,
	listArchiveCandidates,
	listRunningSteps,
	listSteps,
	listStepTallies,
	listWorkflows,
	markStepJudging,
	markWorkflowArchived,
	markStepWaiting,
	nextPendingStep,
	overrideStepStatus,
	OVERRIDABLE_STEP_STATUSES,
	OVERRIDABLE_WORKFLOW_STATUSES,
	recordStepProgress,
	rejectWaitingStep,
	releaseWaitingStep,
	resetSteps,
	saveSyncStepMap,
	selectStep,
	setContextInjected,
	setReportedDigests,
	setWorkflowConversationContext,
	setWorkflowDockerMounts,
	setWorkflowName,
	setWorkflowRemoteMeta,
	setStatusBeforeReview,
	setStepSelection,
	setStepSession,
	type SetStepSelectionOptions,
	setWorkflowSessionId,
	setWorkflowStatus as setWorkflowStatusRow,
	slugify,
	startManualRun,
	stepProgress,
	swapStepOrder,
	takeLegacyDigestBackfillIds,
	takeStatusBeforeReview,
	updateStepConfig,
	updateStepDescription,
	updateStepKind,
	isStepKind,
	unknownStepKind,
	updateStepBranchTasks,
	updateStepStandalone,
	markStepBranch,
	setBranchSession,
	isBranchPhase,
	updateWorkflowSchedule,
	type Attachment,
	type OverridableStepStatus,
	type OverridableWorkflowStatus,
	type StandaloneFields,
	type Step,
	type StepKind,
	type StepPhase,
	type TemplateStep,
	type TemplateStepNote,
	type TimeoutReason,
	type Workflow,
	type WorkflowStatus,
	appendRecoveryChange,
	failReopenedStep,
	finishRecovery,
	getRecovery,
	getRunningRecovery,
	incrementRecoveryCount,
	setRecoveryRelaunchedAt,
	insertRecovery,
	listRunningRecoveries,
	markRecoveryRunStarted,
	recordRecoveryResult,
	reopenStepRow,
	setRecoveryNotification,
	setWorkflowRecoveryAgent,
	setWorkflowRecoveryEffort,
	setWorkflowRecoveryModel,
	setWorkflowAgentChange,
	endWorkflowConversation,
	clearHeldJudgeSessions,
	clearInheritedStandaloneSettings,
	clearHandoff,
	rearmHandoffRun,
	setHandoffRun,
	setLegacyRanWith,
	setStepFailedAttempt,
	setFailedAttemptCarried,
	updateStepRecoveryConfig,
	type AgentChange,
	type Recovery,
	type RecoveryFailureKind,
} from "./db.ts";
import {
	deletePipelineRunsForWorkflow,
	finishPipelineRun,
	insertPipelineRun,
	listPipelineRunsForStep,
	updatePipelineRunStep,
} from "./pipeline-runs.ts";
import { runPipeline, type JobStepState, type PipelineRunResult } from "./pipeline-runner.ts";
import { resolveSecrets } from "./pipeline-secrets.ts";
import { buildPipelineReport, commandLogPath, jobStepSummaries } from "./command-report.ts";
import type { PipelineSpec } from "./pipeline-yaml.ts";
import {
	consumeHeldRetry,
	consumeHeldRetryCounted,
	giveBackHeldRetry,
	failHeldStep,
	holdStepForQuotaWait,
	markCompactionHandled,
	markReportsDelivered,
	markStepQueued,
	markStepRunning,
	promoteQueuedToRunning,
	releaseRecoveryCount,
	reopenFailedStepForFollow,
	resetFailedStepToPending,
	restartRecoveryRun,
	resumeHeldStep,
	setPendingReport,
	setRecoveryTokenHash,
	setStepInterrupted,
	unmarkReportsDelivered,
} from "./db.ts";
import {
	brokerCapabilities,
	brokerOrigin,
	CAPABILITY_PREFLIGHT,
	isPendingCapabilities,
	probeBrokerHealth,
} from "./awb-capabilities.ts";
import type { BrokerCapabilities } from "./awb-capabilities.ts";
import { noteEffortNotApplied } from "./effort-note.ts";
import {
	DEFER,
	PREFLIGHT_CACHED_READING_MS,
	getStepRunRecord,
	hashRunToken,
	isDispatchInFlight,
	noteRunReportedIn,
	PROCEED,
	stepRunRecordFor,
	updateStepRunRecord,
	withPreflightBudget,
	type PreflightAnswer,
	type StepRunRecord,
} from "./quota-preflight.ts";
import { getPipeline, isTrusted, pipelineInputProblems, pipelineSpec, type Pipeline } from "./pipeline-store.ts";
import {
	formatInZone,
	nextOccurrence,
	validateSchedule,
	type ScheduleFieldError,
	type ScheduleSpec,
} from "./schedule.ts";
import { sendManualReviewNotification, sendRecoveryNotification, sendWorkflowCompletedNotification } from "./notifier.ts";
import { buildRecoveryPrompt } from "./recovery-prompt.ts";
import { registerSecret } from "./redact.ts";
import { hubHostForStep } from "./sandbox-net.ts";
import { forgetProbe, humanizeSeconds, probeStepProgress, pruneProbes, stepActivity } from "./progress.ts";
import { dispatchInFlight, dispatchStep, setLaunchWindowClosedListener, USAGE_LIMIT_NOTE, type Logger } from "./runner.ts";
import { QUOTA_RECHECK_AFTER_RESET_MS, QUOTA_RECHECK_WITHOUT_RESET_MS } from "./quota-gate.ts";
import { resolveLaunchQuotaSettings } from "./quota-settings.ts";
import { isQuotaRunner } from "./quota.ts";
import {
	_quotaLaunchImpl,
	claimQuotaWait,
	clearQuotaWait,
	deleteQuotaWaits,
	dispatchOperation,
	listQuotaWaits,
	MAX_USAGE_LIMIT_RESUMES,
	finishClaimedQuotaWait,
	unclaimQuotaWait,
	gateLaunch,
	getActiveQuotaWait,
	getQuotaWait,
	insertQuotaWait,
	isPendingGate,
	listActiveQuotaWaits,
	markQuotaWaitDue,
	publicQuotaWait,
	quotaUnknownLine,
	quotaWaitEventData,
	recordQuotaRecheck,
	refineQuotaWait,
	reportQuotaWait,
	setQuotaDeferralHandler,
	setQuotaWaitPaused,
	setQuotaWaitReplay,
	type PublicQuotaWait,
	type QuotaCutResume,
	type QuotaDeferral,
	type QuotaWait,
	type QuotaWaitOperation,
	type QuotaWaitReplay,
} from "./quota-wait.ts";
import type { QuotaRunner } from "./quota.ts";
import {
	getQuotaSettings,
	quotaHarnessesToRecheck,
	saveQuotaSettings,
	type QuotaHarness,
	type QuotaSettingsUpdate,
	type QuotaSettingsView,
} from "./quota-settings.ts";
import { getStoredQuotaSettings } from "./db.ts";
import { lockStepResults, stepResultsDir, unlockStepResults, writeStepResults } from "./step-results.ts";

export class WorkflowError extends Error {}

/**
 * A standalone step asks for more than its workflow has (`standaloneEscalation`)
 * and nobody who may allow that has. A subclass so the HTTP layer can tell it
 * apart from any other refusal, and the UI can offer to confirm it.
 */
export class WorkflowEscalationError extends WorkflowError {}

/**
 * Thrown by the run entry points (start/resume/restart/▶ step run) when the
 * workflow is archived. A `WorkflowError` subclass so every existing caller that
 * treats engine refusals generically (sync command acks, MCP) keeps working,
 * while the HTTP layer can map it to 409 `{"error":"archived"}` by type rather
 * than by matching the message.
 */
export class WorkflowArchivedError extends WorkflowError {
	constructor(message = "workflow is archived — unarchive it before running it") {
		super(message);
		this.name = "WorkflowArchivedError";
	}
}

/** Thrown by `archiveWorkflow` when the workflow isn't archivable (see `isArchivable`). */
export class WorkflowNotArchivableError extends WorkflowError {
	constructor(message: string) {
		super(message);
		this.name = "WorkflowNotArchivableError";
	}
}

/**
 * Archived workflows are filed away, not runnable: refuse every way of
 * dispatching work on one (start, resume, restart, a manual step run) until the
 * operator unarchives it. Checked BEFORE any other status rule so the refusal
 * reads the same regardless of the archived workflow's completed/failed outcome.
 */
function refuseArchived(workflow: Workflow): void {
	if (workflow.archivedAt !== null) throw new WorkflowArchivedError();
}

/**
 * Thrown by the run entry points when the workflow is a schedule's ARMED
 * instance (D2). A `WorkflowError` subclass for the same reason as
 * `WorkflowArchivedError`: sync acks it `failed` with this message and MCP
 * relays the hub's answer, while the HTTP layer maps it to 409
 * `{"error":"scheduled_armed"}` by type. The message leads with that code so a
 * sync ack (which only carries a message) is just as recognisable.
 */
export class WorkflowScheduledArmedError extends WorkflowError {
	constructor(nextRunAt: string | null = null) {
		super(
			`scheduled_armed: this workflow is the next run of a schedule and starts on its own${
				nextRunAt ? ` at ${nextRunAt}` : ""
			} — cancel its schedule to run it by hand`,
		);
		this.name = "WorkflowScheduledArmedError";
	}
}

/**
 * The armed instance of a series is the NEXT execution, waiting for its time
 * (D2): starting it by hand would run it early and then again when it fires —
 * or, worse, have it already mid-run when the scheduler claims it. So every
 * way of running work on it is refused (start, resume, restart, a ▶ step run),
 * on every entry point, because they all come through here. Editing it stays
 * allowed — the next instance is cloned from it, so edits carry forward — and
 * once fired it is a normal workflow again. The scheduler itself only starts
 * an instance AFTER claiming it (armed → fired), so it never trips this.
 */
function refuseScheduledArmed(workflow: Workflow): void {
	if (workflow.scheduleState === "armed") throw new WorkflowScheduledArmedError(workflow.nextRunAt);
}

/**
 * Refreshes the progress clock of every in-flight step from the artifacts its
 * harness is writing (see progress.ts). Throttled per step, so running this on
 * every workflow read (~every 2s with the UI open) costs at most one `readdir`
 * per running step per `progressProbeThrottleMs`. This is what makes the UI
 * able to say "active 4s ago" instead of only finding out at the deadline.
 */
function refreshProgress(cfg: HubConfig): void {
	const running = listRunningSteps();
	// The throttle is keyed by step id and this is the only place that knows
	// which steps are still in flight, so it's also where the entries of settled
	// steps are dropped — otherwise the map would grow by one slot per step the
	// daemon has ever run.
	pruneProbes(new Set(running.map((step) => step.id)));
	for (const step of running) {
		// A command step has no harness writing artifacts; its run has its own timeout.
		// Its branch agent does, and is watched like any agent.
		if (step.kind === "command" && !isBranchPhase(step.phase)) continue;
		const workflow = getWorkflow(step.workflowId);
		if (workflow) recordFreshSignal(step, workflow, cfg);
	}
}

/**
 * Probes one step and records the signal if it's genuinely newer than what we
 * already had. Two guards matter: an UNCHANGED fingerprint is not progress (the
 * file still existing must never reset the clock), and a signal older than the
 * one already stored is ignored (a stale run log must not drag the clock
 * backwards). Returns the step as it now stands.
 */
function recordFreshSignal(step: Step, workflow: Workflow, cfg: HubConfig, force = false): Step {
	const signal = probeStepProgress(workflow, step, cfg, force);
	if (!signal || signal.token === step.lastProgressToken) return step;
	const known = step.lastProgressAt ? Date.parse(step.lastProgressAt) : Number.NEGATIVE_INFINITY;
	if (Date.parse(signal.at) <= known) return step;
	if (!recordStepProgress(step.id, signal)) return step;
	return getStep(step.id) ?? step;
}

/** The `error` a timed-out step is failed with — it must say WHY, since "timeout" alone is exactly what made this bug so hard to read. */
function timeoutError(step: Step, reason: TimeoutReason, cfg: HubConfig): string {
	if (reason === "queued") return "timeout (queued: the run never started)";
	const activity = stepActivity(step, cfg);
	if (reason === "hard") {
		return `timeout (hard cap: ${humanizeSeconds(activity?.elapsedSeconds ?? 0)} running)`;
	}
	const since = step.lastProgressAt ?? step.startedAt ?? "unknown";
	const kind = step.lastProgressKind ?? "no signal";
	return `timeout (no progress for ${humanizeSeconds(activity?.idleSeconds ?? 0)}; last signal: ${kind} at ${since})`;
}

/**
 * Fails any step the progress watchdog considers stuck. Two phases, on purpose:
 *
 * 1. `findTimeoutCandidates` (a pure SQL read) lists the steps whose clocks have
 *    run out — no activity for `stepIdleTimeoutMs`, `stepHardTimeoutMs` of
 *    wall time, or a queue wait past `queuedTimeoutMs`.
 * 2. Each `idle` candidate is then RE-PROBED against the filesystem, and one
 *    whose agent demonstrably wrote something recently is left alone.
 *
 * That second phase is the fix for the original bug: a step used to be failed
 * purely because 20 minutes had passed, even while the agent was mid-task. Now
 * only silence fails it. A candidate with no artifacts at all (unknown harness,
 * remote hook, deleted transcripts) finds no signal and times out on the idle
 * clock exactly as the old wall clock did — the watchdog degrades, never
 * blocks.
 *
 * From there the behaviour is unchanged: a timed-out step with retry budget
 * left (`retryCount < maxRetries`) is NOT terminal — it consumes one retry and
 * is re-dispatched (mirroring the judge-reject retry path). Only when the budget
 * is spent (or was never granted) does the timeout fail the step for good —
 * and, for a still-`running` workflow that owned it, fail the workflow too,
 * otherwise it would sit stuck forever with no step left to dispatch.
 */
export function expireStale(cfg: HubConfig, log: Logger): void {
	refreshProgress(cfg);
	expireStaleRecoveries(cfg, log);
	const candidates = findTimeoutCandidates({
		idleTimeoutMs: cfg.stepIdleTimeoutMs,
		hardTimeoutMs: cfg.stepHardTimeoutMs,
		queuedTimeoutMs: cfg.queuedTimeoutMs,
	});
	const failedWorkflowIds = new Set<string>();
	for (const candidate of candidates) {
		const { stepId, workflowId } = candidate;
		const workflow = getWorkflow(workflowId);
		let step = getStep(stepId);
		if (!step || !workflow) continue;
		// Its run carries `timeout-minutes`; the agent's idle sweep must not fail it or re-dispatch it as an agent step.
		// A branch agent is watched, but a timeout fails it outright (no retry: see below).
		if (step.kind === "command" && !isBranchPhase(step.phase)) continue;

		// Phase 2: an idle candidate gets one last, unthrottled look at the
		// harness's artifacts before we believe it's hung.
		if (candidate.reason === "idle") {
			step = recordFreshSignal(step, workflow, cfg, true);
			const activity = stepActivity(step, cfg);
			if (activity && activity.state !== "stalled" && activity.state !== "timed-out-hard") {
				log(
					`step ${stepId} is still active (${step.lastProgressKind ?? "signal"} ${humanizeSeconds(activity.idleSeconds)} ago) — not timing it out`,
				);
				continue;
			}
		}

		const error = timeoutError(step, candidate.reason, cfg);
		// The run may have answered while we were probing — then it's already
		// settled and this sweep has nothing to do.
		if (!failTimedOutStep(stepId, error)) continue;
		forgetProbe(stepId);
		// A timeout is a failure nobody's callback ever announces — the sweep is
		// the only thing that knows — so it has to be reported from here or the
		// server keeps the step `running` for as long as its row survives.
		{
			const timedOut = getStep(stepId) ?? step;
			reportStepEvent(timedOut, "step.failed", {
				phase: timedOut.phase,
				manual_run: timedOut.manualRun === true,
				duration_ms: stepDurationMs(timedOut),
				retry_count: timedOut.retryCount,
				max_retries: timedOut.maxRetries,
				error: reportError(timedOut, timedOut.phase, `timeout_${candidate.reason}`, error),
			});
			reportUsageSnapshot(workflow, timedOut);
		}
		log(`step ${stepId} timed out — ${error}`, "warning");

		if (step.kind === "command") {
			// A branch agent that timed out: the retry budget belongs to the pipeline,
			// and re-dispatching this step would re-send its description to an agent.
			branchJobSteps.delete(stepId);
			branchFailRequests.delete(stepId);
			if (recoverAfterTimeout(stepId, workflowId, error, cfg, log)) continue;
			if (step.manualRun) settleManual(workflowId, log);
			else failedWorkflowIds.add(workflowId);
			continue;
		}
		if (step.retryCount < step.maxRetries) {
			// Retry budget left → consume one retry and re-run the step instead of
			// failing the workflow. `beginRetry` runs synchronously here so the
			// step is back to `pending` (and the heal below leaves the workflow
			// alone) before this sweep returns; the re-dispatch itself is
			// fire-and-forget so a read-path caller isn't blocked by the retry
			// interval or the dispatch round-trip.
			beginRetry(stepId, step.retryIntervalSeconds); // status → pending, retry_count++, retry_at, keeps is_manual_run
			writeStatusMd(workflowId);
			log(`step ${stepId} retrying after the timeout (${step.retryCount + 1}/${step.maxRetries})`, "warning");
			const retried = getStep(stepId);
			if (retried) void retryTimedOutStep(retried, workflow, cfg, log);
			continue;
		}
		// No retries left: Failure recovery, when the step asks for it.
		if (recoverAfterTimeout(stepId, workflowId, error, cfg, log)) continue;
		failedWorkflowIds.add(workflowId);
	}
	for (const workflowId of failedWorkflowIds) {
		const workflow = getWorkflow(workflowId);
		if (workflow?.status === "running") {
			setWorkflowStatus(workflowId, "failed");
			log(`workflow ${workflowId} failed: a step timed out`, "error");
		}
		writeStatusMd(workflowId);
	}
	healSettledStatuses(log);
}

/**
 * A timeout with no retries left, on a step with "Recover on failure": the
 * workflow goes `recovering` and a recovery starts (fire-and-forget: the sweep
 * runs on read paths). Only for a workflow the engine was driving (`running`)
 * or a ▶ run. Returns whether it took the step.
 */
function recoverAfterTimeout(stepId: string, workflowId: string, error: string, cfg: HubConfig, log: Logger): boolean {
	const step = getStep(stepId);
	const workflow = getWorkflow(workflowId);
	if (!step || !workflow || !recoveryEligible(step)) return false;
	if (workflow.status !== "running" && !step.manualRun) return false;
	setWorkflowStatus(workflowId, "recovering");
	void beginRecovery(stepId, "timeout", error, cfg, log).catch((err: unknown) =>
		log(`step ${stepId} recovery failed to start: ${String(err)}`, "error"),
	);
	writeStatusMd(workflowId);
	return true;
}

/**
 * Re-dispatches a step whose previous attempt timed out (its retry was
 * already consumed by `expireStale`, which put it back to `pending`).
 * Best-effort kills the timed-out run on the broker first — the old process
 * may still be hung, holding the workdir `flock`, and the retry would
 * otherwise just queue behind that zombie until it too timed out. Honors the
 * step's `retryIntervalSeconds` like a judge-reject retry, then re-reads the
 * step and only dispatches if it's still `pending` (an abort/restart/manual
 * ▶ run in the meantime wins). The re-run resumes the workflow's shared
 * session (a standalone step's own one) and carries a note that the previous
 * attempt timed out, so the agent continues from partial progress instead of
 * starting over blind.
 */
async function retryTimedOutStep(step: Step, workflow: Workflow, cfg: HubConfig, log: Logger): Promise<void> {
	// The wait this retry was scheduled with: `beginRetry` stored it before this call.
	const scheduledRetryAt = step.retryAt;
	const target = stepTarget(step, workflow);
	await abortAwbRun(target.hookUrl, target.secret, step.id, log);
	if (step.retryIntervalSeconds > 0) {
		log(`step ${step.id} waiting ${step.retryIntervalSeconds}s before the timeout retry`);
		if (!(await waitForRetry(step.id, step.workflowId, scheduledRetryAt, step.retryIntervalSeconds, () => timeoutRetryLaunch(step.id), log))) return;
	}
	const current = getStep(step.id);
	if (!retryStillScheduled(current, scheduledRetryAt)) {
		// Resolved another way meanwhile (failed, reset, aborted, restarted).
		cancelRetry(step.id, step.workflowId, log);
		return;
	}
	await launchTimeoutRetry(current, workflow, cfg, log);
}

/**
 * The launch of a timeout retry, once the timed-out run was killed and the
 * retry interval waited out: shared by `retryTimedOutStep` and the resume of a
 * timeout retry a quota wait deferred (`quotaCleared`), which never kills or
 * waits again.
 */
async function launchTimeoutRetry(current: Step, workflow: Workflow, cfg: HubConfig, log: Logger, quotaCleared = false): Promise<void> {
	const launch = await dispatchStep(current, workflow, cfg, log, {
		resumeSession: true,
		manual: current.manualRun,
		timedOut: true,
		quotaCleared,
		// Reported only once the quota gate let the retry through.
		onLaunch: (launching) => {
			reportStepEvent(launching, "step.started", {
				phase: "exec",
				manual_run: launching.manualRun === true,
				use_subagent: launching.useSubagent,
				attempt: launching.retryCount + 1,
				max_retries: launching.maxRetries,
				after_timeout: true,
			});
			return launching;
		},
	});
	// Deferred for quota (held by its wait) or called off: nothing to settle.
	if (launch === "deferred" || launch === "cancelled" || launch === "held") return;
	if (current.manualRun) {
		// A manual ▶ run stays outside the sequential engine: a dead dispatch
		// already marked the step failed, so just reconcile; otherwise refresh.
		if (getStep(current.id)?.status === "failed") settleManual(current.workflowId, log);
		else writeStatusMd(current.workflowId);
	} else {
		failWorkflowIfDispatchDied(current.id, current.workflowId, "timeout retry", log);
	}
}

// --- usage protection: entering a quota wait ---------------------------------
//
// Every agent launch evaluates the quota gate (quota-gate.ts) for its effective
// runner and model before anything of it happens: dispatchStep (runner.ts) for
// every step launch, beginRecovery below for the Failure recovery agent. A
// "wait" lands here. Entering a wait starts nothing — no token, no hook call,
// no `step.started`, no retry consumed, no session or phase change beyond the
// deferred operation's own, no failure, no recovery, no timeout — it only
// takes the step out of flight (`holdStepForQuotaWait`), stores the operation
// (quota-wait.ts) and marks the workflow `quota_wait` (contract rows G1, G3,
// G5, G6). Rechecking and resuming are milestone 2's D3.

/**
 * A run asked for while the workflow holds a quota wait: its deferred
 * operation is what runs next, once the quota allows it. 409 `quota_wait`.
 */
export class WorkflowQuotaWaitError extends WorkflowError {
	constructor(message = "this workflow is waiting for quota: its deferred step runs once the quota allows it") {
		super(message);
		this.name = "WorkflowQuotaWaitError";
	}
}

function refuseQuotaWait(workflow: Workflow): void {
	if (workflow.status === "quota_wait" || getActiveQuotaWait(workflow.id)) throw new WorkflowQuotaWaitError();
}

/**
 * Enters the quota wait for a launch the gate deferred. Returns whether a wait
 * now holds the operation (false: the step is gone, or the workflow already
 * holds another step's operation, which keeps its one active wait).
 *
 * A workflow the operator paused stays `paused` and its wait is marked
 * `pausedByOperator`; any other status (running, recovering, a ▶ run's draft
 * or settled badge) becomes `quota_wait`.
 */
function enterQuotaWait(deferral: QuotaDeferral): boolean {
	const { step, workflow, check, operation, replay, log } = deferral;
	const gate = check.gate;
	if (gate.decision !== "wait" || !isQuotaRunner(gate.runner) || gate.nextCheckAt === null) return false;
	const runner = gate.runner;
	const nextCheckAt = gate.nextCheckAt;
	const at = new Date(_quotaLaunchImpl.clock()).toISOString();
	const entered = atomically(() => {
		const current = getWorkflow(workflow.id);
		if (!current) return null;
		const existing = getActiveQuotaWait(workflow.id);
		if (existing) return { wait: existing, created: false };
		// A retry the rejection or timeout counted is given back while it waits:
		// entering a wait consumes none (contract row G6); its resume takes it again.
		// Not a cut one (rule H2): its retry was used by the run that did start, and its
		// continuation is the same attempt, so it neither gives one back nor takes one.
		const releaseRetry = (operation.kind === "retry" || operation.kind === "timeout_retry") && !replay.cut;
		const stepStatus = holdStepForQuotaWait(step.id, { releaseRetry });
		if (stepStatus === null) return null;
		const paused = current.status === "paused";
		const stored = insertQuotaWait({
			workflowId: workflow.id,
			stepId: step.id,
			runner,
			model: gate.model,
			accountKey: check.reading?.accountKey ?? null,
			operation,
			reason: gate.reason,
			thresholdPercent: gate.thresholdPercent,
			blockingWindows: gate.blockingWindows,
			nextCheckAt,
			pausedByOperator: paused,
			replay: {
				...replay,
				stepStatus: replay.stepStatus ?? stepStatus,
				workflowStatus: replay.workflowStatus ?? current.status,
				retryReleased: releaseRetry,
			},
			origin: deferral.origin ?? "launch",
			at,
		});
		// What else the deferral records with it (the pre-start check's run record,
		// a never-started recovery), in this same transaction.
		if (stored.created) deferral.onHeld?.(stored.wait);
		if (stored.created && !paused) setWorkflowStatus(workflow.id, "quota_wait");
		return stored;
	});
	if (!entered) {
		log(`${deferral.where}: over the quota (${gate.reason}), but the step is gone; nothing launched`, "warning");
		return false;
	}
	if (!entered.created) {
		// One deferred operation per workflow. The same one deferred twice (two
		// callers racing for the same launch) is already held.
		const same = entered.wait.stepId === step.id && entered.wait.operation.kind === operation.kind;
		if (same) {
			const now = getWorkflow(workflow.id)?.status;
			if (now !== undefined && now !== "paused" && now !== "quota_wait") setWorkflowStatus(workflow.id, "quota_wait");
		}
		log(
			same
				? `${deferral.where}: already held by quota wait ${entered.wait.id}`
				: `${deferral.where}: over the quota (${gate.reason}), but quota wait ${entered.wait.id} already holds step ${entered.wait.stepId}; nothing launched`,
			same ? "info" : "error",
		);
		return same;
	}
	reportQuotaWait(entered.wait, "waiting");
	writeStatusMd(workflow.id);
	log(
		`quota wait ${entered.wait.id}: ${deferral.where} (${operation.kind}${operation.manual ? ", manual" : ""}) deferred${deferral.origin === "queued" ? " when its turn came" : ""} — ${gate.reason}; next check at ${nextCheckAt}`,
		"warning",
	);
	return true;
}

setQuotaDeferralHandler(enterQuotaWait);

// --- usage protection: the pre-start check of a queued run ---------------------
//
// Rule H1, bridge contract rows B1 and B3 (quota-preflight.ts). The gate above
// runs before a run is sent to the broker; the run may then wait a long time for
// its workdir lock. A broker that supports it asks the hub once the run holds
// the lock, before the agent executes (POST /api/steps/:id/preflight or
// /api/recoveries/:id/preflight, authenticated with that run's own callback
// token). The hub applies the same gate — the run's effective harness and
// model, its harness's effective enabled flag and threshold — and, above it,
// holds exactly that operation in ONE quota wait (origin "queued"), stored
// before it answers `{ proceed: false }`: the step is taken out of flight as a
// deferral at the dispatch would have left it, no retry or recovery is used,
// and session, phase, selection and review gates are kept. Anything else — at
// or under the threshold, an unavailable or stale reading, protection off for
// the harness or globally, no decision within the budget, an internal error, a
// run the hub no longer considers in flight — answers `{ proceed: true }`.
// The broker's later `{ notStarted: true }` result is a no-op (server.ts).

/** The pre-start check's answer for one of a step's agent runs. Never rejects. */
export function preflightStepRun(stepId: string, token: string, log: Logger): Promise<PreflightAnswer> {
	const where = `pre-start check of step ${stepId}`;
	return withPreflightBudget(
		(claim) => decideStepPreflight(stepId, token, claim, log),
		() => log(`${where}: no decision within the time budget — the run starts`, "warning"),
		(err) => log(`${where} failed: ${String((err as Error)?.message ?? err)} — the run starts`, "error"),
	);
}

/**
 * The paused Target a workflow belongs to, while it is really paused (not while it resumes: its held work is being
 * released, and a run the broker asks the check about is decided as any run is). What the pre-start check holds for.
 */
function pausedNowOf(workflowId: string): Target | null {
	const target = pausedTargetOfWorkflow(workflowId);
	return target !== null && pauseHoldOf(target) === "paused" ? target : null;
}

/** Whether the run of `step` is one the hub has in flight: queued or running, or its dispatch still being accepted. */
function stepRunInFlight(step: Step): boolean {
	return step.status === "queued" || step.status === "running" || (step.status === "pending" && isDispatchInFlight(step.id));
}

async function decideStepPreflight(stepId: string, token: string, claim: () => boolean, log: Logger): Promise<PreflightAnswer> {
	const step = getStep(stepId);
	if (!step || step.callbackToken !== token) return PROCEED;
	const record = stepRunRecordFor(stepId, token);
	if (!record) {
		log(`step ${stepId}: pre-start check of a run with no run record (dispatched by an older hub) — the run starts`);
		return PROCEED;
	}
	// The same run asking again: the same answer, never a second wait.
	if (record.deferredWaitId !== null) return record.startedAnyway ? PROCEED : DEFER;
	// Its agent already runs (the broker reported its start): never deferred.
	if (record.started) return PROCEED;
	// A run a paused Target held: the same answer, never a second hold.
	if (record.targetHeld) return TARGET_PAUSED_ANSWER;
	const workflow = getWorkflow(step.workflowId);
	if (!workflow || !stepRunInFlight(step) || abortingSteps.has(stepId)) return PROCEED;
	// A paused Target holds the queued run: it is taken out of flight, its operation held, and the answer says why.
	if (pausedNowOf(workflow.id)) {
		if (!claim()) return PROCEED;
		return holdQueuedRunForPause(step, workflow, record, log) ? TARGET_PAUSED_ANSWER : PROCEED;
	}
	const runtime = launchRuntime(step, workflow);
	// A run that waited in the broker's queue is checked on a FRESH reading: the
	// one its dispatch took may still be in the 60 s cache and say nothing of now.
	const pending = gateLaunch(runtime.runner, runtime.model, { dockerToken: runtime.dockerToken, refresh: preflightNeedsFreshReading(record.dispatchedAt) });
	const check = isPendingGate(pending) ? await pending : pending;
	// Asked again after the reading: a pause that came while it was read holds the run, and the answer says why.
	if (pausedNowOf(workflow.id)) {
		if (!claim()) return PROCEED;
		return holdQueuedRunForPause(step, workflow, record, log) ? TARGET_PAUSED_ANSWER : PROCEED;
	}
	const where = `step ${stepId}, workflow ${workflow.id}, pre-start check of its ${record.operation.kind}`;
	if (check.gate.decision === "unknown") log(quotaUnknownLine(check, where, "the queued run starts"), "warning");
	if (check.gate.decision !== "wait") return PROCEED;
	// The reading took a while: act only on the run as it still is — still in
	// flight, still this run, and not started meanwhile (its `started` callback
	// may have come while the reading was being made).
	const fresh = getStep(stepId);
	const current = getWorkflow(step.workflowId);
	const latest = stepRunRecordFor(stepId, token);
	if (
		!fresh ||
		!current ||
		!latest ||
		latest.started ||
		latest.deferredWaitId !== null ||
		fresh.callbackToken !== token ||
		!stepRunInFlight(fresh) ||
		fresh.phase !== step.phase ||
		abortingSteps.has(stepId)
	) {
		log(`${where}: the run changed or started while its quota was read — the run starts`, "warning");
		return PROCEED;
	}
	if (!claim()) return PROCEED;
	return deferQueuedStepRun(fresh, current, latest, check, where, log) ? DEFER : PROCEED;
}

/**
 * Whether a pre-start check takes a fresh reading: when the run waited in the
 * broker's queue for more than a few seconds after its dispatch (a run whose
 * turn comes at once is checked on the reading its dispatch just took).
 */
function preflightNeedsFreshReading(dispatchedAt: string): boolean {
	const waited = Date.now() - Date.parse(dispatchedAt);
	return !(waited <= PREFLIGHT_CACHED_READING_MS);
}

/**
 * Holds a queued step run a paused Target took at its pre-start check: the run does not
 * start. Its operation is held with the replay data its dispatch stored, the step is taken
 * out of flight, and what the dispatch consumed is given back (the run that does start
 * carries it again). The run record names the hold, so the same check gets the same answer.
 */
function holdQueuedRunForPause(step: Step, workflow: Workflow, record: StepRunRecord, log: Logger): boolean {
	return atomically(() => {
		const now = stepRunRecordFor(step.id, step.callbackToken);
		if (!now || now.tokenHash !== record.tokenHash || now.started || now.targetHeld || now.deferredWaitId !== null) return false;
		if (record.undo.deliveredReports.length > 0) unmarkReportsDelivered(record.undo.deliveredReports);
		if (record.undo.interrupted) setStepInterrupted(step.id, true);
		if (record.undo.compaction) markCompactionHandled(step.workflowId, record.undo.compaction.before);
		if (record.undo.handoff) setHandoffRun(step.workflowId, record.undo.handoff.before);
		if (record.undo.failedAttempt) setFailedAttemptCarried(step.id, record.undo.failedAttempt.before);
		// The engine's turn is the release's launch with no step: while the release is making it, the row it keeps is the turn's.
		const turn = record.operation.kind === "exec" && record.operation.manual !== true;
		const own = ownReleaseOf(workflow.id, { kind: record.operation.kind, stepId: turn ? null : step.id });
		if (own) keepReleaseRowHeld(own, step, true, log);
		else holdLaunchIfPaused(workflow.id, { stepId: step.id, kind: record.operation.kind, replay: record.replay }, log);
		updateStepRunRecord(step.id, record.tokenHash, { targetHeld: true });
		return true;
	});
}

/**
 * The release is making this launch and a pre-start check held it (the Target was paused again while its request was
 * made): the row the release takes stays where it is, held once. The release puts the step back to pending when its
 * launch returns (`heldStepId`), so the step is not moved here. A row another path took meanwhile is not kept.
 */
function keepReleaseRowHeld(claim: ReleaseClaim, step: Step, stepInFlight: boolean, log: Logger): void {
	if (!heldOperationExists(claim.rowId)) {
		claim.taken = true;
		log(`${claim.kind} of workflow ${claim.workflowId} was taken by another path while the release waited: not launched`, "info");
		return;
	}
	claim.heldAgain = true;
	claim.heldStepId = stepInFlight ? step.id : null;
	patchHeldReplay(claim.rowId, { requestSent: undefined });
}

/**
 * The broker started a queued run a paused Target held at its pre-start check (its
 * answer never reached it): the hold is dropped, the step goes back in flight, and what
 * the dispatch consumed is consumed again, so the run is followed and runs once.
 */
function reclaimTargetHeldRun(stepId: string, token: string, record: StepRunRecord, log: Logger): boolean {
	const reclaimed = atomically(() => {
		const step = getStep(stepId);
		if (!step || step.status !== "pending" || step.callbackToken !== token) return false;
		const turn = record.operation.kind === "exec" && record.operation.manual !== true;
		const held = heldOperationsOfStep(stepId).find((h) => h.kind === record.operation.kind) ?? (turn ? heldTurnOfWorkflow(step.workflowId) : null);
		if (!held || !dropHeldOperation(held.id)) return false;
		if (isRetryHold(record.operation.kind, record.replay)) consumeHeldRetry(stepId);
		resumeHeldStep(stepId);
		if (record.undo.deliveredReports.length > 0) markReportsDelivered(record.undo.deliveredReports);
		if (record.undo.interrupted) setStepInterrupted(stepId, false);
		if (record.undo.compaction) markCompactionHandled(step.workflowId, record.undo.compaction.after);
		if (record.undo.handoff) setHandoffRun(step.workflowId, stepId);
		if (record.undo.failedAttempt) setFailedAttemptCarried(stepId, true);
		updateStepRunRecord(stepId, record.tokenHash, { startedAnyway: true, started: true, targetHeld: false });
		return true;
	});
	if (!reclaimed) return false;
	const step = getStep(stepId);
	if (step) writeStatusMd(step.workflowId);
	log(`step ${stepId}: the broker started its run although its pre-start check was answered target_paused — the hold is dropped, the run is followed (it runs once)`, "error");
	return true;
}

/**
 * Holds a queued step run its pre-start check found over the quota: one quota
 * wait for exactly its operation (as a deferral at its dispatch would have
 * stored it, origin "queued"), and, in the same transaction, what its dispatch
 * consumed is given back (reports, the interrupted note, the compaction marker:
 * the run that does start carries them) and the run record names the wait.
 */
function deferQueuedStepRun(
	step: Step,
	workflow: Workflow,
	record: StepRunRecord,
	check: QuotaDeferral["check"],
	where: string,
	log: Logger,
): boolean {
	const giveBack = (waitId: string): void => {
		if (record.undo.deliveredReports.length > 0) unmarkReportsDelivered(record.undo.deliveredReports);
		if (record.undo.interrupted) setStepInterrupted(step.id, true);
		if (record.undo.compaction) markCompactionHandled(step.workflowId, record.undo.compaction.before);
		if (record.undo.handoff) setHandoffRun(step.workflowId, record.undo.handoff.before);
		if (record.undo.failedAttempt) setFailedAttemptCarried(step.id, record.undo.failedAttempt.before);
		updateStepRunRecord(step.id, record.tokenHash, { deferredWaitId: waitId });
	};
	return atomically(() => {
		// Checked again where nothing can come in between: a run whose start was
		// reported, or that is no longer the step's run, is never deferred.
		const now = stepRunRecordFor(step.id, step.callbackToken);
		if (!now || now.tokenHash !== record.tokenHash || now.started || now.deferredWaitId !== null) return false;
		const held = enterQuotaWait({
			step,
			workflow,
			check,
			operation: record.operation,
			replay: record.replay,
			where,
			log,
			origin: "queued",
			onHeld: (wait) => giveBack(wait.id),
		});
		if (!held) return false;
		// Already held by a wait for this same operation (not created now): it holds this run too.
		const active = getActiveQuotaWait(workflow.id);
		if (active && stepRunRecordFor(step.id, step.callbackToken)?.deferredWaitId === null) giveBack(active.id);
		return true;
	});
}

/**
 * The broker started a run whose pre-start check had deferred it: the answer
 * never reached it (the hub stopped right after storing the wait, the
 * connection broke). The run is real, so the operation must not run a second
 * time: the wait that held it is cleared (outcome `resumed`), the step goes back
 * in flight in its phase (a retry given back is taken again), what the dispatch
 * consumed is consumed again, and the workflow gets the status the run needs
 * (a paused one stays paused). Called by the `started` and result callbacks of
 * a step that reads `pending`. Returns whether it took the run back.
 */
export function reclaimDeferredRun(stepId: string, token: string, log: Logger): boolean {
	const record = stepRunRecordFor(stepId, token);
	if (record?.targetHeld && !record.startedAnyway) return reclaimTargetHeldRun(stepId, token, record, log);
	if (!record || record.deferredWaitId === null || record.startedAnyway) return false;
	const waitId = record.deferredWaitId;
	const at = new Date(_quotaLaunchImpl.clock()).toISOString();
	const reclaimed = atomically(() => {
		const step = getStep(stepId);
		const wait = getQuotaWait(waitId);
		if (!step || step.status !== "pending" || step.callbackToken !== token) return null;
		if (!wait || wait.stepId !== stepId || wait.clearedAt !== null || wait.claimedAt !== null) return null;
		const cleared = clearQuotaWait(wait.id, "resumed", at);
		if (!cleared) return null;
		if (cleared.replay.retryReleased) consumeHeldRetry(stepId);
		resumeHeldStep(stepId);
		if (record.undo.deliveredReports.length > 0) markReportsDelivered(record.undo.deliveredReports);
		if (record.undo.interrupted) setStepInterrupted(stepId, false);
		if (record.undo.compaction) markCompactionHandled(step.workflowId, record.undo.compaction.after);
		if (record.undo.handoff) setHandoffRun(step.workflowId, stepId);
		if (record.undo.failedAttempt) setFailedAttemptCarried(stepId, true);
		updateStepRunRecord(stepId, record.tokenHash, { startedAnyway: true, started: true });
		const workflow = getWorkflow(step.workflowId);
		if (workflow && workflow.status !== "paused") {
			setWorkflowStatus(workflow.id, cleared.operation.manual ? manualStatus(cleared.replay) : "running");
		}
		return cleared;
	});
	if (!reclaimed) return false;
	reportQuotaWait(reclaimed, "cleared", "resumed");
	writeStatusMd(reclaimed.workflowId);
	log(
		`step ${stepId}: the broker started its run although its pre-start check deferred it — quota wait ${waitId} dropped, the run is followed (it runs once)`,
		"error",
	);
	return true;
}

/** The pre-start check's answer for a Failure recovery run. Never rejects. */
export function preflightRecoveryRun(recoveryId: string, token: string, log: Logger): Promise<PreflightAnswer> {
	const where = `pre-start check of recovery ${recoveryId}`;
	return withPreflightBudget(
		(claim) => decideRecoveryPreflight(recoveryId, token, claim, log),
		() => log(`${where}: no decision within the time budget — the run starts`, "warning"),
		(err) => log(`${where} failed: ${String((err as Error)?.message ?? err)} — the run starts`, "error"),
	);
}

/** A recovery the hub has in flight and whose run has not started: the only kind the check can defer. */
function recoveryAwaitingStart(recoveryId: string, token: string): { recovery: Recovery; workflow: Workflow; step: Step } | null {
	const recovery = getRecovery(recoveryId);
	if (!recovery || recovery.callbackToken !== token || recovery.status !== "running" || recovery.runStartedAt !== null) return null;
	const workflow = getWorkflow(recovery.workflowId);
	const step = getStep(recovery.stepId);
	if (!workflow || !step || workflow.status !== "recovering") return null;
	return { recovery, workflow, step };
}

async function decideRecoveryPreflight(recoveryId: string, token: string, claim: () => boolean, log: Logger): Promise<PreflightAnswer> {
	// The same run asking again after it was deferred: the same answer, never a second wait.
	const asked = getRecovery(recoveryId);
	const holding = asked && asked.callbackToken === token && asked.status === "running" ? waitHoldingRecovery(asked) : null;
	if (holding && holding.origin === "queued" && !holding.replay.recoveryRelaunchSent) return DEFER;
	// A recovery a paused Target holds: the same answer, never a second hold.
	// (The release's own relaunch of the row is decided below: its row is the operation being launched, not a second hold.)
	if (
		asked &&
		asked.callbackToken === token &&
		asked.status === "running" &&
		recoveryHeldByPause(asked) &&
		!ownReleaseOf(asked.workflowId, { kind: "recovery", stepId: asked.stepId })
	) {
		return TARGET_PAUSED_ANSWER;
	}
	const before = recoveryAwaitingStart(recoveryId, token);
	if (!before) return PROCEED;
	// A paused Target holds the queued recovery: its row is kept, its operation held, and the answer says why.
	if (pausedNowOf(before.workflow.id)) {
		if (!claim()) return PROCEED;
		return holdQueuedRecoveryForPause(before.recovery, before.workflow, before.step, log) ? TARGET_PAUSED_ANSWER : PROCEED;
	}
	const runtime = recoveryRuntime(before.workflow);
	// A recovery that waited in the broker's queue is checked on a fresh reading (see decideStepPreflight).
	const queuedSince = waitsOfRecovery(before.recovery)
		.map((w) => w.clearedAt ?? "")
		.reduce((latest, at) => (at > latest ? at : latest), before.recovery.startedAt);
	const pending = gateLaunch(runtime.runner, runtime.model, { dockerToken: runtime.dockerToken, refresh: preflightNeedsFreshReading(queuedSince) });
	const check = isPendingGate(pending) ? await pending : pending;
	// Asked again after the reading: a pause that came while it was read holds the recovery, and the answer says why.
	if (pausedNowOf(before.workflow.id)) {
		if (!claim()) return PROCEED;
		return holdQueuedRecoveryForPause(before.recovery, before.workflow, before.step, log) ? TARGET_PAUSED_ANSWER : PROCEED;
	}
	const where = `recovery ${recoveryId} of step ${before.step.id}, workflow ${before.workflow.id}, pre-start check`;
	if (check.gate.decision === "unknown") log(quotaUnknownLine(check, where, "the queued recovery starts"), "warning");
	if (check.gate.decision !== "wait") return PROCEED;
	const now = recoveryAwaitingStart(recoveryId, token);
	if (!now) {
		log(`${where}: the recovery changed or started while its quota was read — the run starts`, "warning");
		return PROCEED;
	}
	if (!claim()) return PROCEED;
	const { recovery, workflow, step } = now;
	// The recovery is KEPT, held by the wait (never removed): should the broker
	// start it all the same (its answer lost), its callbacks still authenticate
	// and the hub follows that run (`reclaimHeldRecovery`), so it never runs
	// twice. Its watchdog skips it while it waits. The continuation of a
	// recovery the usage limit cut (rule H2) is held again as the same cut
	// operation; a recovery that never ran gives its recovery back to the step's
	// budget while it waits, and its relaunch takes it again.
	const lastCut = cutWaitsOfRecovery(recovery).at(-1);
	const held = atomically(() => {
		const fresh = getRecovery(recovery.id);
		if (!fresh || fresh.status !== "running" || fresh.runStartedAt !== null || fresh.callbackToken !== token) return false;
		const neverRan = !lastCut?.replay.cut;
		return enterQuotaWait({
			step,
			workflow,
			check,
			operation: { kind: "recovery", phase: step.phase, manual: step.manualRun === true, branch: null },
			replay: {
				...(lastCut?.replay.cut ? lastCut.replay : recoveryReplay(step, workflow, recovery.failureKind, recovery.reason)),
				recoveryId: recovery.id,
				recoveryHeld: true,
				recoveryRelaunchSent: false,
				recoveryCountReleased: neverRan,
				tokenBeforeLaunch: null,
			},
			where,
			log,
			origin: "queued",
			onHeld: () => {
				if (neverRan) releaseRecoveryCount(step.id);
			},
		});
	});
	return held ? DEFER : PROCEED;
}

/**
 * Holds a queued recovery run a paused Target took at its pre-start check. The recovery row is
 * kept, running, and never removed: should the broker start it all the same, the hub follows
 * that run (`reclaimHeldRecovery`). Its count is given back while it is held.
 */
function holdQueuedRecoveryForPause(recovery: Recovery, workflow: Workflow, step: Step, log: Logger): boolean {
	return atomically(() => {
		const fresh = getRecovery(recovery.id);
		if (!fresh || fresh.status !== "running" || fresh.runStartedAt !== null || fresh.callbackToken !== recovery.callbackToken) return false;
		// The continuation of a recovery the usage limit cut keeps its cut (its session, its count), as the quota
		// path does; one that never ran gives its count back while it is held.
		const lastCut = cutWaitsOfRecovery(recovery).at(-1);
		const neverRan = !lastCut?.replay.cut;
		const replay = {
			...(lastCut?.replay.cut ? lastCut.replay : recoveryReplay(step, workflow, recovery.failureKind, recovery.reason)),
			recoveryId: recovery.id,
			recoveryHeld: true,
			recoveryRelaunchSent: false,
			recoveryCountReleased: neverRan,
			tokenBeforeLaunch: null,
		};
		if (neverRan) releaseRecoveryCount(step.id);
		// The release is making this recovery's launch (a relaunch, or a new recovery's first run): its row is kept in
		// its place, and it names the recovery now, so the next resume relaunches the same recovery.
		const own = ownReleaseOf(workflow.id, { kind: "recovery", stepId: step.id });
		if (own) {
			if (heldOperationExists(own.rowId)) setHeldReplay(own.rowId, replay);
			keepReleaseRowHeld(own, step, false, log);
			return true;
		}
		holdLaunchIfPaused(workflow.id, { stepId: step.id, kind: "recovery", replay }, log);
		return true;
	});
}

/** The held operation of a Failure recovery a paused Target holds, if it holds one. */
function recoveryHeldOp(recovery: Recovery): (HeldOperation & { replay: QuotaWaitReplay }) | null {
	const held = heldOperationsOfStep(recovery.stepId).find(
		(h) => h.kind === "recovery" && (h.replay as QuotaWaitReplay | null)?.recoveryId === recovery.id,
	);
	return held ? (held as HeldOperation & { replay: QuotaWaitReplay }) : null;
}

export function recoveryHeldByPause(recovery: Recovery): boolean {
	return recoveryHeldOp(recovery) !== null;
}

/** The recovery's hold is dropped: the recovery is over, so what was held for it can never run. */
function dropRecoveryHold(recovery: Recovery): void {
	const held = recoveryHeldOp(recovery);
	if (held) dropHeldOperation(held.id);
}

/** The replay data of a deferred Failure recovery: what failed and why (the recovery row is created when it launches). */
function recoveryReplay(step: Step, workflow: Workflow, failureKind: RecoveryFailureKind, reason: string): QuotaWaitReplay {
	return {
		mode: "exec",
		resumeSession: null,
		retryReason: null,
		timedOut: false,
		manual: step.manualRun === true,
		branchTask: null,
		recovery: { failureKind, reason },
		recoveryId: null,
		stepStatus: step.status,
		workflowStatus: workflow.status,
		retryReleased: false,
	};
}

// --- usage protection: a run cut by the usage limit (rule H2) ----------------
//
// Bridge contract row B2: a failed run the provider's usage limit stopped
// carries `failure: { kind: "usage_limit", resetsAt }` (and its `session_id`
// when the CLI reported one). With usage protection on for the run's harness
// the workflow enters `quota_wait` instead of failing — no retry, no Failure
// recovery, no on-failure agent — for exactly the operation that was cut
// (origin "usage_limit"). The next check is the provider's `resetsAt` plus the
// usual margin, else the reading's reset, else the bounded 15-minute recheck.
//
// The resume never repeats side effects blindly (`resumeCutOperation`): an
// agent run continues the SAME conversation with a short prompt that says it
// was cut and asks it to look first at what it already did and finish only what
// is missing (never the step's prompt again); without a known session a new
// conversation gets the step's task with that warning. A judge, which has no
// side effects, simply runs again; a branch agent continues without its
// pipeline ever running again; a recovery continues as the same recovery.
// After MAX_USAGE_LIMIT_RESUMES resumes of the same operation the next cut
// fails as any failed run does, with a clear reason. Protection off: as before.

/** Bridge contract row B2: a failed run the provider's usage limit stopped. */
export interface UsageLimitFailure {
	/** When the provider said the limit resets (ISO 8601), or null. */
	resetsAt: string | null;
}

/** What a run's result callback says (server.ts), a usage-limit cut included. */
export interface RunOutcome {
	ok: boolean;
	result?: string;
	error?: string;
	sessionId?: string;
	usageLimit?: UsageLimitFailure;
}

/** A reset time the hub can schedule on (a valid date-time, as ISO 8601 UTC), else null. */
function cutResetsAt(raw: string | null | undefined): string | null {
	if (typeof raw !== "string" || raw.trim() === "") return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The error of the cut after the last allowed resume: it fails as any failed run, with this reason. */
function usageLimitGiveUpReason(error: string | undefined): string {
	return `cut by the provider's usage limit again after ${MAX_USAGE_LIMIT_RESUMES} resumes of this run — not resumed again, so it cannot loop${
		error ? ` (${error})` : ""
	}`;
}

/**
 * The operation the step's current run is, as a quota wait holds it: its run
 * record (quota-preflight.ts), or — for a run dispatched before records
 * existed — what its phase says.
 */
function currentRunOperation(step: Step): { operation: QuotaWaitOperation; replay: QuotaWaitReplay } {
	const record = getStepRunRecord(step.id);
	if (record && record.tokenHash === hashRunToken(step.callbackToken)) return { operation: record.operation, replay: record.replay };
	const branch = step.phase === "on_success" || step.phase === "on_failure" ? step.phase : null;
	const task = branch === "on_success" ? step.onSuccessTask : branch === "on_failure" ? step.onFailureTask : null;
	return dispatchOperation(step, {
		mode: step.phase === "judge" ? "judge" : "exec",
		manual: step.manualRun === true,
		...(branch && task ? { branchTask: { branch, task } } : {}),
	});
}

/**
 * The wait of a cut run, decided at once — no reading is awaited, so the wait
 * is stored before the broker's callback is answered and a hub that stops
 * right after keeps it: the provider's `resetsAt` plus the margin when it gave
 * one, else the bounded 15-minute recheck. A reading taken afterwards refines
 * it (`refineCutWait`).
 */
function cutWaitCheck(runtime: { model: string | null }, runner: QuotaRunner, threshold: number, resetsAt: string | null): QuotaDeferral["check"] {
	const now = _quotaLaunchImpl.clock();
	const nextCheckAt = resetsAt
		? new Date(Math.max(now, Date.parse(resetsAt)) + QUOTA_RECHECK_AFTER_RESET_MS).toISOString()
		: new Date(now + QUOTA_RECHECK_WITHOUT_RESET_MS).toISOString();
	const model = typeof runtime.model === "string" && runtime.model.trim() !== "" ? runtime.model.trim() : null;
	return {
		gate: {
			decision: "wait",
			runner,
			model,
			thresholdPercent: threshold,
			blockingWindows: [],
			reason: `${runner} usage limit reached during the run; ${resetsAt ? `resets ${resetsAt}` : "reset time unknown"}`,
			nextCheckAt,
		},
		reading: null,
	};
}

/**
 * After a cut's wait is stored: a fresh reading shows which windows are over
 * the threshold and, when the provider gave no reset time, when the account
 * renews (its reset instead of the bounded recheck). Only that same wait, while
 * it is still active and unclaimed; never throws.
 */
async function refineCutWait(
	waitId: string,
	runtime: { runner: string | null; model: string | null; dockerToken: boolean },
	resetsAt: string | null,
	log: Logger,
): Promise<void> {
	try {
		const pending = gateLaunch(runtime.runner, runtime.model, { refresh: true, dockerToken: runtime.dockerToken });
		const check = isPendingGate(pending) ? await pending : pending;
		if (check.gate.decision !== "wait") return;
		const wait = getQuotaWait(waitId);
		if (!wait || wait.clearedAt !== null || wait.claimedAt !== null) return;
		const nextCheckAt = resetsAt || !check.gate.nextCheckAt ? wait.nextCheckAt : check.gate.nextCheckAt;
		const refined = refineQuotaWait(
			waitId,
			{ blockingWindows: check.gate.blockingWindows, nextCheckAt, accountKey: check.reading?.accountKey ?? null },
			new Date(_quotaLaunchImpl.clock()).toISOString(),
		);
		if (refined) {
			reportQuotaWait(refined, "waiting");
			writeStatusMd(refined.workflowId);
		}
	} catch (err) {
		log(`quota wait ${waitId}: the reading after the usage-limit cut failed: ${String((err as Error)?.message ?? err)}`, "warning");
	}
}

/** The cut run's conversation stays the step's (and, for the shared conversation, the workflow's). */
function keepCutSession(step: Step, operation: QuotaWaitOperation, sessionId: string | null): void {
	if (!sessionId) return;
	if (step.kind !== "standalone") chainSession(step.workflowId, sessionId);
	// A judge's session is the one it grades: the step keeps it.
	if (operation.kind === "judge") return;
	if (step.kind === "command") setBranchSession(step.id, sessionId);
	else setStepSession(step.id, sessionId);
}

/**
 * A step's run cut by the usage limit (rule H2). `held`: a quota wait holds
 * its operation now (or the step moved on meanwhile and there is nothing to
 * settle). Otherwise the caller fails the run as before with `outcome`:
 * protection is off for its harness, or this cut comes after the last allowed
 * resume (then `outcome.error` says so).
 */
async function holdRunCutByUsageLimit(
	step: Step,
	outcome: RunOutcome,
	log: Logger,
): Promise<{ held: true } | { held: false; outcome: RunOutcome }> {
	const passOn = { held: false as const, outcome };
	const workflow = getWorkflow(step.workflowId);
	if (!workflow) return passOn;
	const where = `step ${step.id}, workflow ${workflow.id}`;
	const runtime = launchRuntime(step, workflow);
	const settings = resolveLaunchQuotaSettings({ runner: runtime.runner, model: runtime.model });
	if (!isQuotaRunner(settings.runner) || !settings.effectiveEnabled) {
		log(`${where}: its run was cut by the usage limit, but usage protection is off for ${settings.runner || "its runner"} — it fails as before`);
		return passOn;
	}
	const runner: QuotaRunner = settings.runner;
	const { operation, replay } = currentRunOperation(step);
	const previous = replay.cut?.count ?? 0;
	if (previous >= MAX_USAGE_LIMIT_RESUMES) {
		const error = usageLimitGiveUpReason(outcome.error);
		log(`${where}: ${error}`, "error");
		return { held: false, outcome: { ...outcome, error } };
	}
	const resetsAt = cutResetsAt(outcome.usageLimit?.resetsAt);
	// Stored right here, synchronously, before the broker's callback is answered.
	const check = cutWaitCheck(runtime, runner, settings.effectiveThreshold, resetsAt);
	const fresh = step;
	const current = workflow;
	const sessionId = outcome.sessionId ?? null;
	const held = enterQuotaWait({
		step: fresh,
		workflow: current,
		check,
		operation,
		replay: { ...replay, cut: { count: previous + 1, sessionId, resetsAt } },
		where: `${where}, its ${operation.kind} cut by the usage limit (cut ${previous + 1})`,
		log,
		origin: "usage_limit",
		onHeld: () => keepCutSession(fresh, operation, sessionId),
	});
	if (!held) {
		log(`${where}: its run was cut by the usage limit and no quota wait could hold it — it fails as before`, "error");
		return passOn;
	}
	const wait = getActiveQuotaWait(workflow.id);
	if (wait) void refineCutWait(wait.id, runtime, resetsAt, log);
	return { held: true };
}

/**
 * The resume of an operation cut by the usage limit (`replay.cut`): it
 * continues the cut work instead of repeating it. Exec, retry and timeout
 * retry continue their run (runner.ts: the cut session with the continue
 * prompt, or a new conversation with the task and the warning), consuming no
 * retry; a judge runs again; a branch agent continues, its pipeline never run
 * again; a recovery continues as the same recovery.
 */
async function resumeCutOperation(wait: QuotaWait, step: Step, workflow: Workflow, replay: QuotaWaitReplay, cfg: HubConfig, log: Logger): Promise<void> {
	const cut = replay.cut;
	if (!cut) return;
	const { operation } = wait;
	const cutResume: QuotaCutResume = { kind: operation.kind, count: cut.count, sessionId: cut.sessionId, resetsAt: cut.resetsAt };
	switch (operation.kind) {
		case "judge": {
			if (!resumeHeldStep(step.id)) return;
			const judging = getStep(step.id);
			if (judging) await launchJudge(judging, workflow, cfg, log, true, cutResume);
			return;
		}
		case "branch": {
			const branchTask = replay.branchTask;
			if (!branchTask || !resumeHeldStep(step.id)) return;
			const branching = getStep(step.id);
			if (branching) await launchBranchAgent(branching, workflow, branchTask.branch, branchTask.task, cfg, log, true, cutResume);
			return;
		}
		case "recovery":
			await relaunchHeldRecovery(wait, cfg, log);
			return;
		default:
			await launchCutContinuation(step, workflow, operation.manual, cutResume, cfg, log);
	}
}

/** The continuation of a cut exec, retry or timeout retry (no retry consumed: it is the same attempt). */
async function launchCutContinuation(
	step: Step,
	workflow: Workflow,
	manual: boolean,
	cutResume: QuotaCutResume,
	cfg: HubConfig,
	log: Logger,
	/** The quota recheck that resumed the wait let it through (true); a release reads the quota as any launch does (false). */
	quotaCleared = true,
): Promise<void> {
	const launch = await dispatchStep(step, workflow, cfg, log, {
		manual,
		quotaCleared,
		cutResume,
		onLaunch: (launching) => {
			reportStepEvent(launching, "step.started", {
				phase: "exec",
				...(manual ? { manual_run: true } : {}),
				use_subagent: launching.useSubagent,
				attempt: launching.retryCount + 1,
				max_retries: launching.maxRetries,
				after_usage_limit: true,
			});
			return launching;
		},
	});
	if (launch === "deferred" || launch === "cancelled" || launch === "held") return;
	if (manual) {
		if (getStep(step.id)?.status === "failed") settleManual(step.workflowId, log);
		else writeStatusMd(step.workflowId);
		return;
	}
	failWorkflowIfDispatchDied(step.id, step.workflowId, "continuation after the usage limit", log);
}

// The Failure recovery agent cut by the usage limit keeps its recovery: the
// row stays `running` (its watchdog skips it while a wait holds it), and its
// conversation still holds its recovery token.

/** Rule H2: the continuation prompt of a cut recovery, in its own conversation. */
export const RECOVERY_USAGE_LIMIT_CONTINUE_PROMPT =
	"Your previous turn as this workflow's Failure recovery agent was cut off by the provider's usage limit before it finished. The quota has renewed, so continue now — but do not start over. Your recovery token and the recovery API are still valid. First look at what you already did (read the workflow and its steps again, and the notes and changes you already made) and do not repeat any of it. Then finish only what is missing: relaunch the workflow or give up, as your instructions say.";

/** The active quota wait that holds this recovery (cut by the usage limit), or null. */
export function waitHoldingRecovery(recovery: Recovery): QuotaWait | null {
	const wait = getActiveQuotaWait(recovery.workflowId);
	return wait && wait.operation.kind === "recovery" && wait.replay.recoveryId === recovery.id ? wait : null;
}

/** Every wait that held this recovery (any origin), oldest first. */
function waitsOfRecovery(recovery: Recovery): QuotaWait[] {
	return listQuotaWaits(recovery.workflowId).filter((w) => w.operation.kind === "recovery" && w.replay.recoveryId === recovery.id);
}

/** The waits a recovery's cuts created (origin "usage_limit"): how many times it was cut, and its last cut. */
function cutWaitsOfRecovery(recovery: Recovery): QuotaWait[] {
	return listQuotaWaits(recovery.workflowId).filter((w) => w.origin === "usage_limit" && w.replay.recoveryId === recovery.id);
}

/**
 * A recovery run cut by the usage limit (rule H2): true when a quota wait
 * holds it now (or it settled meanwhile); the give-up reason after the last
 * allowed resume; false when protection is off for its harness (it gives up as
 * before).
 */
async function holdRecoveryCutByUsageLimit(recovery: Recovery, outcome: RunOutcome, log: Logger): Promise<true | string | false> {
	const workflow = getWorkflow(recovery.workflowId);
	const step = getStep(recovery.stepId);
	if (!workflow || !step || workflow.status !== "recovering") return false;
	const where = `recovery ${recovery.id} of step ${step.id}, workflow ${workflow.id}`;
	const runtime = recoveryRuntime(workflow);
	const settings = resolveLaunchQuotaSettings({ runner: runtime.runner, model: runtime.model });
	if (!isQuotaRunner(settings.runner) || !settings.effectiveEnabled) {
		log(`${where}: its run was cut by the usage limit, but usage protection is off for ${settings.runner || "its runner"} — it gives up as before`);
		return false;
	}
	const previous = cutWaitsOfRecovery(recovery).length;
	if (previous >= MAX_USAGE_LIMIT_RESUMES) return usageLimitGiveUpReason(outcome.error);
	const resetsAt = cutResetsAt(outcome.usageLimit?.resetsAt);
	// Stored right here, synchronously (no reading awaited), before the broker's
	// callback is answered: a second cut callback of the same run then finds the
	// recovery held and changes nothing, and a hub that stops keeps the wait.
	const check = cutWaitCheck(runtime, settings.runner, settings.effectiveThreshold, resetsAt);
	const held = enterQuotaWait({
		step,
		workflow,
		check,
		operation: { kind: "recovery", phase: step.phase, manual: step.manualRun === true, branch: null },
		replay: {
			...recoveryReplay(step, workflow, recovery.failureKind, recovery.reason),
			recoveryId: recovery.id,
			recoveryHeld: true,
			recoveryRelaunchSent: false,
			cut: { count: previous + 1, sessionId: outcome.sessionId ?? recovery.sessionId ?? null, resetsAt },
		},
		where: `${where}, cut by the usage limit (cut ${previous + 1})`,
		log,
		origin: "usage_limit",
	});
	if (!held) return false;
	const wait = getActiveQuotaWait(workflow.id);
	if (wait) void refineCutWait(wait.id, runtime, resetsAt, log);
	return true;
}

/**
 * The resume of a recovery a quota wait HELD (`replay.recoveryHeld`): the same
 * recovery runs on, with a new run credential.
 *
 * - Cut by the usage limit, with the session it reported: that conversation
 *   continues with RECOVERY_USAGE_LIMIT_CONTINUE_PROMPT (its recovery token,
 *   in that conversation, is still valid).
 * - Cut without a session, or deferred by its pre-start check before it ever
 *   ran: a new conversation gets the recovery prompt with a NEW recovery token
 *   (the old one was only in a prompt nobody will read again), plus the
 *   usage-limit warning when it was cut. A recovery that never ran takes back
 *   the recovery it gave to the step's budget while it waited.
 *
 * `recoveryRelaunchSent` is stored BEFORE the request: a hub that stops after
 * it never sends the relaunch a second time (`rearmQuotaWaits`).
 */
async function relaunchHeldRecovery(wait: QuotaWait, cfg: HubConfig, log: Logger): Promise<void> {
	await relaunchRecoveryRun(
		{ label: `quota wait ${wait.id}`, workflowId: wait.workflowId, stepId: wait.stepId, replay: wait.replay, setReplay: (replay) => setQuotaWaitReplay(wait.id, replay) },
		"its quota wait",
		cfg,
		log,
	);
}

/** The broker's capabilities for a hook, read now: the lookup is awaited only while the broker is being asked. */
async function readBrokerCapabilities(hookUrl: string): Promise<BrokerCapabilities> {
	const pending = brokerCapabilities(hookUrl);
	return isPendingCapabilities(pending) ? await pending : pending;
}

/** Where a recovery relaunch keeps its replay data (a quota wait's, or a held operation's) and what its log line names. */
interface RecoveryRelaunch {
	label: string;
	workflowId: string;
	stepId: string;
	replay: QuotaWaitReplay;
	/** Stores the replay; a relaunch stores `recoveryRelaunchSent` before its request. */
	setReplay: (replay: QuotaWaitReplay) => void;
	/**
	 * The launch guard of a held operation (the release): asked after the broker's capabilities are read and
	 * before anything is restarted, counted or sent. True when it held the relaunch. Absent for a quota wait's
	 * relaunch, which keeps its order.
	 */
	hold?: () => boolean;
}

async function relaunchRecoveryRun(run: RecoveryRelaunch, cause: string, cfg: HubConfig, log: Logger): Promise<void> {
	const cut = run.replay.cut ?? null;
	const recoveryId = run.replay.recoveryId;
	const recovery = recoveryId ? getRecovery(recoveryId) : null;
	const workflow = getWorkflow(run.workflowId);
	const step = getStep(run.stepId);
	if (!recovery || recovery.status !== "running" || !workflow || !step) {
		log(`${run.label}: its recovery is no longer running — nothing to relaunch`, "warning");
		return;
	}
	const hook = upsertRecoveryHook(workflow.hookUrl, workflow.recoveryModel, workflow.recoveryEffort, workflow.recoveryRunner);
	if (!hook) {
		await settleRecoveryGaveUp(recovery.id, "the recovery hook could not be prepared (the workflow's hook is not on this machine)", log);
		return;
	}
	// A guarded relaunch (the release) reads the broker's capabilities first, then asks the guard: a pause that came
	// while the broker answered holds it here, before its token, its count or its request exist.
	const prefetched = run.hold ? await readBrokerCapabilities(hook.hookUrl) : null;
	if (run.hold && run.hold()) return;
	const callbackToken = restartRecoveryRun(recovery.id);
	if (!callbackToken) return;
	// A quota wait's relaunch takes its released count here, as it always did. A held relaunch takes it with the request's
	// mark, below, in one transaction.
	if (run.replay.recoveryCountReleased && !run.hold) incrementRecoveryCount(step.id);
	const brokerOrigin = `http://127.0.0.1:${cfg.port}`;
	const session = cut?.sessionId ?? null;
	let input = RECOVERY_USAGE_LIMIT_CONTINUE_PROMPT;
	if (!session) {
		const token = crypto.randomBytes(32).toString("hex");
		registerSecret(token);
		setRecoveryTokenHash(recovery.id, hashRecoveryToken(token));
		const sandboxed = hookRuntime(workflow.hookUrl).sandbox != null;
		const runtime = inheritedRuntime(workflow);
		input = `${buildRecoveryPrompt({
			workflowId: workflow.id,
			workflowName: workflow.name,
			step,
			escalates: step.kind === "standalone" && runtime ? standaloneEscalation(step, runtime) : null,
			failureKind: recovery.failureKind,
			failureLabel: failureKindLabel(recovery.failureKind),
			reason: recovery.reason,
			baseUrl: `http://${hubHostForStep(cfg, sandboxed)}:${cfg.port}`,
			token,
		})}${cut ? USAGE_LIMIT_NOTE : ""}`;
	}
	const callbackUrl = `${brokerOrigin}/api/recoveries/${recovery.id}/result?token=${callbackToken}`;
	const startedCallbackUrl = `${brokerOrigin}/api/recoveries/${recovery.id}/started?token=${callbackToken}`;
	const capabilities = prefetched ?? (await readBrokerCapabilities(hook.hookUrl));
	const preflightUrl = capabilities.has(CAPABILITY_PREFLIGHT) ? `${brokerOrigin}/api/recoveries/${recovery.id}/preflight?token=${callbackToken}` : null;
	// Before the request: from here on a restarted hub counts it as sent (at most once). A held relaunch takes the count it
	// released in the same transaction as that mark, and its replay stops saying the count is released: the started callback
	// the broker may send before this answer then does not count the recovery again (reclaimHeldRecovery). Its run clock starts
	// now (the pause is not run time).
	if (run.hold) {
		const counted = run.replay.recoveryCountReleased === true;
		atomically(() => {
			if (counted) incrementRecoveryCount(step.id);
			run.setReplay({ ...run.replay, recoveryRelaunchSent: true, ...(counted ? { recoveryCountReleased: false } : {}) });
			setRecoveryRelaunchedAt(recovery.id, new Date().toISOString());
		});
	} else {
		run.setReplay({ ...run.replay, recoveryRelaunchSent: true });
	}
	try {
		const res = await fetch(hook.hookUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-webhook-secret": hook.secret,
				...(session ? { sessionid: session } : {}),
			},
			body: JSON.stringify({ jobId: recovery.id, input, callbackUrl, startedCallbackUrl, ...(preflightUrl ? { preflightUrl } : {}) }),
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) {
			await settleRecoveryGaveUp(recovery.id, `the recovery could not be relaunched (hook answered ${res.status})`, log);
			return;
		}
		noteEffortNotApplied(recovery.stepId, workflow.id, hookRuntime(hook.hookUrl).effort, capabilities);
		log(`recovery ${recovery.id} (workflow ${workflow.id}) relaunched after ${cause} -> '${hook.name}' accepted`);
	} catch (err) {
		await settleRecoveryGaveUp(recovery.id, `the recovery could not be relaunched (hook unreachable: ${String(err)})`, log);
	}
}

/**
 * The broker started (or settled) a recovery run whose pre-start check had
 * deferred it — the hub's answer never reached it. The run is real: the wait
 * that held the recovery is cleared (outcome `resumed`), the recovery takes its
 * place in the step's budget again, and the workflow is `recovering`, so the
 * recovery never runs twice. Only a wait the pre-start check created (origin
 * "queued") whose relaunch was not sent; returns whether it took the run back.
 */
export function reclaimHeldRecovery(recoveryId: string, log: Logger): boolean {
	const recovery = getRecovery(recoveryId);
	if (!recovery || recovery.status !== "running") return false;
	// A recovery a paused Target held (its pre-start check answered target_paused) that the broker
	// started all the same: followed, its hold dropped.
	const heldRecovery = recoveryHeldOp(recovery);
	if (heldRecovery) {
		const reclaimed = atomically(() => {
			if (!dropHeldOperation(heldRecovery.id)) return false;
			if (heldRecovery.replay.recoveryCountReleased) incrementRecoveryCount(recovery.stepId);
			if (getWorkflow(recovery.workflowId)?.status !== "paused") setWorkflowStatus(recovery.workflowId, "recovering");
			return true;
		});
		if (!reclaimed) return false;
		writeStatusMd(recovery.workflowId);
		log(`recovery ${recoveryId}: the broker started it although its pre-start check was answered target_paused — the hold is dropped, the recovery is followed (it runs once)`, "error");
		return true;
	}
	const at = new Date(_quotaLaunchImpl.clock()).toISOString();
	const cleared = atomically(() => {
		const wait = waitHoldingRecovery(recovery);
		if (!wait || wait.origin !== "queued" || wait.claimedAt !== null || wait.replay.recoveryRelaunchSent) return null;
		const done = clearQuotaWait(wait.id, "resumed", at);
		if (!done) return null;
		if (done.replay.recoveryCountReleased) incrementRecoveryCount(recovery.stepId);
		if (getWorkflow(recovery.workflowId)?.status !== "paused") setWorkflowStatus(recovery.workflowId, "recovering");
		return done;
	});
	if (!cleared) return false;
	reportQuotaWait(cleared, "cleared", "resumed");
	writeStatusMd(cleared.workflowId);
	log(`recovery ${recoveryId}: the broker started it although its pre-start check deferred it — quota wait ${cleared.id} dropped, the recovery is followed (it runs once)`, "error");
	return true;
}

// --- usage protection: rechecking and resuming a quota wait ------------------
//
// A wait is rechecked on the wall clock (contract row G6): a periodic tick
// compares now with each unpaused wait's `nextCheckAt`, so a hub that was down,
// or a laptop that slept, past that time rechecks right away; boot re-arms the
// persisted waits and never clears them. The operator can recheck at any time
// (POST /api/workflows/:id/quota-wait/recheck) and Resume rechecks at once.
//
// A recheck re-reads the effective runner WITH refresh and evaluates every
// applicable window with the current settings (the D1 gate). Still blocked: the
// wait is updated. Quota available: the wait is CLAIMED in one statement
// (`claimQuotaWait`) and only the claimer launches the deferred operation, once,
// with its stored options, through the very helper it was deferred from, with
// the gate skipped (`quotaCleared`: no loop back into a wait) and nothing that
// already happened done again (no pipeline before a branch agent, no work
// before a judge, no retry consumed, no kill or interval before a timeout
// retry). An unavailable reading keeps waiting, 5 minutes at a time, until
// every blocking window's own reset time has passed; then it lets it resume.
// Not for Copilot, whose reset times can be wrong: there only a reading that
// shows quota resumes a wait.

/** While an unavailable reading keeps a wait (a blocking window has not reset yet), the next recheck is this much later. */
export const QUOTA_UNAVAILABLE_BACKOFF_MS = 5 * 60_000;
/** How often the wall-clock tick looks for waits whose next check is due. */
export const QUOTA_WAIT_TICK_MS = 30_000;

/** What a recheck answers (POST …/quota-wait/recheck, contract row G4). */
export interface QuotaRecheckResult {
	/** The deferred operation was claimed and launched by this recheck. */
	resumed: boolean;
	/** The workflow's active wait after the recheck: null once it resumed or was cleared. */
	quotaWait: PublicQuotaWait | null;
}

/**
 * Who asked for a recheck (for the log line): `remote` is target-server's
 * `workflow.quota_recheck` (sync.ts); `settings` is a change of the
 * usage-protection settings (PUT /api/settings/quota, `applyQuotaSettingsUpdate`).
 */
export type QuotaRecheckTrigger = "api" | "tick" | "boot" | "resume" | "remote" | "settings" | "agent";

/**
 * The hub's engine context for the paths that clear a wait and must let the
 * engine continue (an edit or a deselect of the deferred step) but are not
 * handed a config or logger themselves. Set by `startQuotaWaitTicker`.
 */
let quotaRuntime: { cfg: HubConfig; log: Logger } | null = null;

export function setQuotaWaitRuntime(runtime: { cfg: HubConfig; log: Logger } | null): void {
	quotaRuntime = runtime;
}

/** The rechecks nobody asked for (the tick, the boot pass, a settings change): they never resume a wait while protection is off globally. */
function isAutomaticQuotaRecheck(trigger: QuotaRecheckTrigger): boolean {
	return trigger === "tick" || trigger === "boot" || trigger === "settings";
}

/** Rechecks in flight, per wait: a second caller joins the first instead of reading again. */
const rechecksInFlight = new Map<string, Promise<QuotaRecheckResult>>();

/**
 * Rechecks the workflow's active quota wait (no-op answer when it has none).
 * Concurrent callers — the API, the tick, the boot pass, an operator Resume —
 * share one recheck; the claim inside it is what makes the resume happen once
 * even across callers that do not share it.
 */
export function recheckQuotaWait(
	workflowId: string,
	cfg: HubConfig,
	log: Logger,
	trigger: QuotaRecheckTrigger = "api",
): Promise<QuotaRecheckResult> {
	const wait = getActiveQuotaWait(workflowId);
	if (!wait) return Promise.resolve({ resumed: false, quotaWait: null });
	const running = rechecksInFlight.get(wait.id);
	if (running) return running;
	const recheck = performQuotaRecheck(wait.id, cfg, log, trigger).finally(() => rechecksInFlight.delete(wait.id));
	rechecksInFlight.set(wait.id, recheck);
	return recheck;
}

/** The status a ▶ operation's workflow goes back to: the badge it had before its launch was deferred. */
function manualStatus(replay: QuotaWaitReplay): WorkflowStatus {
	const before = replay.workflowStatus;
	return before === null || before === "quota_wait" || before === "paused" || before === "recovering" ? "draft" : before;
}

/** Why the deferred operation can no longer be launched as it was deferred, or null when it can. */
function replayProblem(wait: QuotaWait, step: Step): string | null {
	const { kind, phase, manual } = wait.operation;
	if (kind === "recovery") return step.status === "failed" && wait.replay.recovery ? null : "its step is no longer failed";
	if (kind === "exec" && manual) {
		return step.status === "running" || step.status === "queued" || step.status === "waiting" ? "its step is busy" : null;
	}
	if (step.status !== "pending") return "its step is no longer pending";
	if ((kind === "judge" || kind === "branch") && step.phase !== phase) return `its step is no longer in its ${phase} phase`;
	if (kind === "branch" && !wait.replay.branchTask) return "its branch task is missing";
	return null;
}

/**
 * One recheck of one wait, not coalesced with others (the hub calls
 * `recheckQuotaWait`; exported for the exactly-once tests, which race this
 * directly against itself).
 */
export async function performQuotaRecheck(
	waitId: string,
	cfg: HubConfig,
	log: Logger,
	trigger: QuotaRecheckTrigger = "api",
): Promise<QuotaRecheckResult> {
	const wait = getQuotaWait(waitId);
	if (!wait) return { resumed: false, quotaWait: null };
	const workflowId = wait.workflowId;
	const current = (): PublicQuotaWait | null => publicQuotaWait(getActiveQuotaWait(workflowId));
	// Cleared, or being launched by another recheck's claim right now.
	if (wait.clearedAt !== null || wait.claimedAt !== null) return { resumed: false, quotaWait: current() };
	// While usage protection is off globally nothing resumes by itself (QA case
	// C8): an automatic recheck does nothing, not even read. The operator's own
	// Recheck now or Resume still goes ahead.
	const automatic = isAutomaticQuotaRecheck(trigger);
	if (automatic && !getQuotaSettings().enabled) return { resumed: false, quotaWait: current() };
	const workflow = getWorkflow(workflowId);
	const step = getStep(wait.stepId);
	const problem = !workflow ? "its workflow is gone" : !step ? "its step is gone" : replayProblem(wait, step);
	if (problem || !workflow || !step) {
		const cleared = cancelQuotaWait(workflowId, problem ?? "it cannot be launched", log);
		if (cleared && workflow) continueAfterCancelledWait(cleared, "cancelled");
		return { resumed: false, quotaWait: current() };
	}

	// The effective runner and model, as the launch would use them now.
	const runtime = wait.operation.kind === "recovery" ? recoveryRuntime(workflow) : launchRuntime(step, workflow);
	const pending = gateLaunch(runtime.runner, runtime.model, { refresh: true, dockerToken: runtime.dockerToken });
	const check = isPendingGate(pending) ? await pending : pending;
	const now = _quotaLaunchImpl.clock();
	const at = new Date(now).toISOString();
	const where = `quota wait ${wait.id} (workflow ${workflowId}, ${trigger} recheck)`;
	let decision = check.gate.decision;

	if (decision === "unknown") {
		// G6: an unavailable reading is not a confirmed renewal. It lets the launch
		// go only once every blocking window's own reset time has passed; a Copilot
		// one never does (its reset times are not reliable, see quota-gate.ts).
		const needsReading = check.gate.runner === "copilot";
		const resets = wait.blockingWindows.map((w) => (w.resetsAt === null ? Number.NaN : Date.parse(w.resetsAt)));
		// A wait for a run the usage limit cut (rule H2) with no window confirmed over
		// the threshold: the limit's own reset time, else the bounded recheck from
		// when it was cut, is what lets an unknown reading resume it.
		const cut = wait.replay.cut;
		if (cut && resets.length === 0) {
			resets.push(cut.resetsAt ? Date.parse(cut.resetsAt) : Date.parse(wait.since) + QUOTA_RECHECK_WITHOUT_RESET_MS);
		}
		const allReset = !needsReading && resets.length > 0 && resets.every((r) => Number.isFinite(r) && r <= now);
		log(
			quotaUnknownLine(check, where, allReset ? "every blocking window has reset: resuming" : "still waiting (5-minute backoff)"),
			"warning",
		);
		if (!allReset) {
			const kept = recordQuotaRecheck(wait.id, {
				runner: wait.runner,
				model: wait.model,
				accountKey: check.reading?.accountKey ?? null,
				reason: `${check.gate.reason}; still waiting ${needsReading ? "for a reading that shows quota" : "until the limit resets"}`,
				thresholdPercent: wait.thresholdPercent,
				blockingWindows: wait.blockingWindows,
				lastCheckAt: at,
				nextCheckAt: new Date(now + QUOTA_UNAVAILABLE_BACKOFF_MS).toISOString(),
			});
			if (kept) {
				reportQuotaWait(kept, "waiting");
				writeStatusMd(workflowId);
			}
			return { resumed: false, quotaWait: current() };
		}
		decision = "allow";
	}

	if (decision === "wait" && check.gate.nextCheckAt !== null && isQuotaRunner(check.gate.runner)) {
		const kept = recordQuotaRecheck(wait.id, {
			runner: check.gate.runner,
			model: check.gate.model,
			accountKey: check.reading?.accountKey ?? null,
			reason: check.gate.reason,
			thresholdPercent: check.gate.thresholdPercent,
			blockingWindows: check.gate.blockingWindows,
			lastCheckAt: at,
			nextCheckAt: check.gate.nextCheckAt,
		});
		if (kept) {
			reportQuotaWait(kept, "waiting");
			writeStatusMd(workflowId);
			log(`${where}: still over (${kept.reason}); next check at ${kept.nextCheckAt}`);
		}
		return { resumed: false, quotaWait: current() };
	}

	// The quota allows it. Global protection switched off while the reading was
	// in flight: an automatic recheck still does not resume it (C8).
	if (automatic && !getQuotaSettings().enabled) {
		log(`${where}: usage protection was switched off meanwhile; not resuming by itself`);
		return { resumed: false, quotaWait: current() };
	}
	// A wait the operator paused is only recorded as checked: nothing resumes
	// until the operator's Resume.
	const latest = getQuotaWait(wait.id);
	if (latest?.pausedByOperator) {
		const kept = recordQuotaRecheck(wait.id, {
			runner: latest.runner,
			model: latest.model,
			accountKey: check.reading?.accountKey ?? null,
			reason: `${check.gate.reason}; paused by the operator (Resume launches it)`,
			thresholdPercent: check.gate.thresholdPercent,
			// The confirmed limit is kept: should the reading be unavailable at Resume,
			// these windows' own reset times are what lets it go (G6).
			blockingWindows: latest.blockingWindows,
			lastCheckAt: at,
			nextCheckAt: at,
		});
		if (kept) {
			reportQuotaWait(kept, "waiting");
			writeStatusMd(workflowId);
		}
		return { resumed: false, quotaWait: current() };
	}
	// A paused Target launches nothing (target-pause.ts): the wait keeps its place, and the
	// check is only recorded, as for a wait the operator paused.
	const targetPaused = pausedTargetOfWorkflow(workflowId);
	if (targetPaused) {
		const latestWait = getQuotaWait(wait.id);
		const kept = latestWait
			? recordQuotaRecheck(wait.id, {
					runner: latestWait.runner,
					model: latestWait.model,
					accountKey: check.reading?.accountKey ?? null,
					reason: `${check.gate.reason}; its Target is paused (nothing launches until it is resumed)`,
					thresholdPercent: check.gate.thresholdPercent,
					blockingWindows: latestWait.blockingWindows,
					lastCheckAt: at,
					nextCheckAt: at,
				})
			: null;
		if (kept) {
			reportQuotaWait(kept, "waiting");
			writeStatusMd(workflowId);
		}
		return { resumed: false, quotaWait: current() };
	}
	const claimed = claimQuotaWait(wait.id, at);
	if (!claimed) return { resumed: false, quotaWait: current() };
	await resumeClaimedQuotaWait(claimed, cfg, log, where);
	return { resumed: true, quotaWait: current() };
}

/**
 * Launches the operation of a wait THIS caller claimed: the workflow back to the
 * status the operation needs (`running`, `recovering` for a recovery, the ▶
 * run's own badge), then the launch through its original helper with its
 * stored options and the gate skipped.
 */
async function resumeClaimedQuotaWait(wait: QuotaWait, cfg: HubConfig, log: Logger, where: string): Promise<void> {
	// The wait is cleared only once the launch is done: a hub that stops before
	// that finds it still claimed at boot and re-arms it (`rearmQuotaWaits`).
	const finish = (): void => {
		const done = finishClaimedQuotaWait(wait.id, new Date(_quotaLaunchImpl.clock()).toISOString());
		if (!done) return;
		reportQuotaWait(done, "cleared", "resumed");
		// The plan already reads `quota_wait: null` from the claim on
		// (`quotaWaitSnapshot`); this keeps the snapshot in line should anything
		// of the launch have changed it since, and is a no-op otherwise (digest).
		if (getWorkflow(done.workflowId)) writeStatusMd(done.workflowId);
	};
	const workflow = getWorkflow(wait.workflowId);
	let step = getStep(wait.stepId);
	if (!workflow || !step) {
		finish();
		return;
	}
	const { operation } = wait;
	// The step's run token before the launch: its dispatch rotates it before the
	// run is sent, so a hub that stops after this claim knows at boot whether the
	// run may already have reached the broker (`rearmQuotaWaits`).
	let replay: QuotaWaitReplay = { ...wait.replay, tokenBeforeLaunch: hashRunToken(step.callbackToken) };
	setQuotaWaitReplay(wait.id, replay);
	log(`${where}: the quota allows it — resuming the ${operation.kind}${operation.manual ? " (▶ run)" : ""} of step ${step.id}`);
	setWorkflowStatus(workflow.id, operation.kind === "recovery" ? "recovering" : operation.manual ? manualStatus(replay) : "running");
	// A retry given back while it waited is taken again now, at its launch: counted once.
	if ((operation.kind === "retry" || operation.kind === "timeout_retry") && replay.retryReleased) {
		consumeHeldRetry(step.id);
		replay = { ...replay, retryReleased: false };
		setQuotaWaitReplay(wait.id, replay);
		step = getStep(step.id) ?? step;
	}
	writeStatusMd(workflow.id);
	const wf = getWorkflow(workflow.id) ?? workflow;
	try {
		// Rule H2: an operation the usage limit cut continues its work instead.
		if (replay.cut) await resumeCutOperation(wait, step, wf, replay, cfg, log);
		else switch (operation.kind) {
			case "exec":
				if (operation.manual) await launchManualRun(step, wf, cfg, log, true);
				else await launchEngineStep(step, wf, cfg, log, true);
				break;
			case "judge": {
				if (!resumeHeldStep(step.id)) break;
				const judging = getStep(step.id);
				if (judging) await launchJudge(judging, wf, cfg, log, true);
				break;
			}
			case "retry":
				await launchJudgeRetry(step, wf, replay.retryReason ?? "", operation.manual, cfg, log, true);
				break;
			case "timeout_retry":
				await launchTimeoutRetry(step, wf, cfg, log, true);
				break;
			case "branch": {
				const branchTask = replay.branchTask;
				if (!branchTask || !resumeHeldStep(step.id)) break;
				const branching = getStep(step.id);
				if (branching) await launchBranchAgent(branching, wf, branchTask.branch, branchTask.task, cfg, log, true);
				break;
			}
			case "recovery": {
				// A recovery the wait held (deferred at its turn, or cut) runs on as the same recovery.
				if (replay.recoveryHeld && replay.recoveryId) {
					await relaunchHeldRecovery(wait, cfg, log);
					break;
				}
				const recovery = replay.recovery;
				if (!recovery) break;
				await beginRecovery(step.id, recovery.failureKind as RecoveryFailureKind, recovery.reason, cfg, log, {
					quotaCleared: true,
					onCreated: (recoveryId) => setQuotaWaitReplay(wait.id, { ...replay, recoveryId }),
				});
				break;
			}
		}
	} catch (err) {
		log(`${where}: the resumed launch could not start: ${String((err as Error).message ?? err)}`, "error");
	} finally {
		finish();
	}
}

// --- the release of a resumed Target's held work (docs/targets.md, "Resuming a Target") ---
//
// Resume ends the operator's pause and leaves what the pause held in `target_held`, in the order it was held.
// The release launches those operations one after another, each through the function that launches its kind
// today, with its replay data, in the same session, without a retry interval again, and each counted once.
// The quota is read as in any launch: over the limit the launch becomes a quota wait and counts as released.
// A launch that fails is treated as it is today, and the next operations go on. The row leaves the list only
// once its launch was accepted, became a quota wait, failed, or was dropped (the engine's turn when the
// workflow no longer runs by the engine, or nothing left to launch). A pause that comes meanwhile holds
// what was not launched yet, in its place.

/** The Targets whose held work a release takes now: one release per Target at a time. */
const releasing = new Set<string>();

/** The config and log a release was started with: a hold taken while its Target resumes starts the release again with them. */
let releaseRuntime: { cfg: HubConfig; log: Logger } | null = null;

setHeldWhileResumingListener((targetId) => {
	// Deferred: a hold is taken inside a launch, and a release must not start inside that launch.
	setImmediate(() => {
		if (releaseRuntime) startTargetRelease(targetId, releaseRuntime.cfg, releaseRuntime.log);
	});
});

/**
 * Starts the release of a resumed Target's held work, unless one runs already. Safe to call again: a running
 * release looks at the list once more before it ends, so nothing held is left behind.
 */
export function startTargetRelease(targetId: string, cfg: HubConfig, log: Logger): void {
	releaseRuntime = { cfg, log };
	if (releasing.has(targetId)) return;
	releasing.add(targetId);
	void runTargetRelease(targetId, cfg, log).catch((err: unknown) =>
		log(`release of Target ${targetId} failed: ${String((err as Error)?.message ?? err)}`, "error"),
	);
}

async function runTargetRelease(targetId: string, cfg: HubConfig, log: Logger): Promise<void> {
	let waiting = false;
	try {
		for (;;) {
			const target = getTarget(targetId);
			// Paused again, or settled (nothing held): the release ends here.
			if (!target || pauseHoldOf(target) !== "resuming") break;
			const first = listHeldOperations(targetId)[0];
			if (!first) break;
			// The broker is asked before each operation (at the resume, at the boot and on each try). While it does not
			// answer nothing is launched: the release waits, with one timer for the Target (waitForBroker).
			const workflow = getWorkflow(first.workflowId);
			if (workflow && !(await brokerAnswers(workflow.hookUrl))) {
				waiting = true;
				break;
			}
			// Read again after the answer: a pause, an abort or a settle that came meanwhile is seen before anything launches.
			const after = getTarget(targetId);
			if (!after || pauseHoldOf(after) !== "resuming") break;
			const next = listHeldOperations(targetId)[0];
			if (!next) break;
			cancelBrokerWait(targetId);
			await releaseHeldOperation(next, cfg, log);
		}
	} finally {
		// No await between the last look at the list and here: a resume that comes next starts a new release.
		releasing.delete(targetId);
	}
	if (waiting) {
		const target = getTarget(targetId);
		if (target && pauseHoldOf(target) === "resuming") waitForBroker(targetId, cfg, log);
		else endBrokerWait(targetId);
		return;
	}
	// The release is over: no wait of its Target is left.
	cancelBrokerWait(targetId);
	// What the pause held is launched (or stays held again): the wakes queued meanwhile go on, behind it.
	onHeldWorkReleased?.(targetId);
}

// --- the broker's answer, and the release's wait for it ------------------------------------------

/** The broker's answer to a health question (tests replace it; null asks the broker itself). */
export const _brokerHealthImpl: { ask: ((hookUrl: string) => Promise<boolean>) | null } = { ask: null };

/** How long a release waits, once the broker stopped answering, before it asks again (a few seconds). */
export const _releaseRetryImpl = { intervalMs: 3_000 };

/** The message the detail shows while a release waits for the broker. */
const BROKER_WAIT_MESSAGE = "the broker does not answer: the held work waits for it, and the hub asks it again every few seconds";

/**
 * The Targets whose release waits for the broker. The entry stays while the Target waits (its message stays in the
 * detail); `timer` is the one timer of the next try, and null while a try runs.
 */
const brokerWaits = new Map<string, { timer: NodeJS.Timeout | null }>();

/** Whether the broker of a hook answers its health question now. */
async function brokerAnswers(hookUrl: string): Promise<boolean> {
	if (_brokerHealthImpl.ask) return _brokerHealthImpl.ask(hookUrl);
	const origin = brokerOrigin(hookUrl);
	return origin !== null && (await probeBrokerHealth(origin)) !== null;
}

/** The release's wait for the broker: one timer asks again (while the Target still resumes); the detail says why it waits. */
function waitForBroker(targetId: string, cfg: HubConfig, log: Logger): void {
	const isNew = !brokerWaits.has(targetId);
	const wait = brokerWaits.get(targetId) ?? { timer: null };
	if (wait.timer !== null) return;
	wait.timer = setTimeout(() => {
		const current = brokerWaits.get(targetId);
		if (current) current.timer = null;
		const target = getTarget(targetId);
		if (target && pauseHoldOf(target) === "resuming") startTargetRelease(targetId, cfg, log);
		else endBrokerWait(targetId);
	}, _releaseRetryImpl.intervalMs);
	wait.timer.unref();
	brokerWaits.set(targetId, wait);
	if (isNew) log(`release of Target ${targetId} waits: the broker does not answer; it is asked again in a few seconds`, "warning");
}

/** Ends the wait of a Target's release (the broker answered, the Target is paused again, or the release ended). */
export function cancelBrokerWait(targetId: string): void {
	const wait = brokerWaits.get(targetId);
	if (!wait) return;
	if (wait.timer !== null) clearTimeout(wait.timer);
	brokerWaits.delete(targetId);
}

/**
 * Ends a release's wait when the Target is no longer paused as the wait saw it (the work it held went away while the broker
 * did not answer). Nothing else would deliver the wakes queued meanwhile: the release that would have is not running, so
 * they go out here, as they do when a release ends.
 */
function endBrokerWait(targetId: string): void {
	cancelBrokerWait(targetId);
	const target = getTarget(targetId);
	if (target && pauseHoldOf(target) === null) onHeldWorkReleased?.(targetId);
}

/** The message the pause detail shows for a resuming Target whose release waits for the broker (null otherwise). */
export function releaseWaitMessage(targetId: string): string | null {
	return brokerWaits.has(targetId) ? BROKER_WAIT_MESSAGE : null;
}

/** Ends every release wait (the hub stops): no timer is left running. */
export function stopTargetReleaseTimers(): void {
	for (const targetId of [...brokerWaits.keys()]) cancelBrokerWait(targetId);
}
process.once("exit", stopTargetReleaseTimers);

/**
 * Boot, before the server takes requests: what a stop left in flight, of a Target whose resume is stored. A held
 * operation whose request may have reached the broker is followed and never sent again: its row marks the request
 * (stored before it is sent, runner.ts and beginRecovery), so the row leaves the list, and its step, a dispatched run,
 * is `queued` if it still reads `pending`; the callbacks of that run (their token is stored) settle it. A row whose run
 * the pre-start check answered `target_paused` was not sent, so it stays for the release; a row whose run a quota wait
 * holds leaves the list, the wait owns it. Nothing else is launched or changed here: the rest of the held work, in its
 * order, is the release's (startResumingTargetsAtBoot). Returns how many operations were followed.
 */
export function followSentHeldWorkAtBoot(log: Logger): number {
	const resuming = listResumingTargetIds();
	if (resuming.length === 0) return 0;
	let followed = 0;
	for (const targetId of resuming) {
		for (const held of listHeldOperations(targetId)) {
			const replay = (held.replay ?? {}) as { requestSent?: unknown; recoveryRelaunchSent?: unknown };
			if (held.kind === "recovery") {
				if (replay.recoveryRelaunchSent !== true) continue;
				// The recovery's request may be on the broker: its row is the request's, and the recovery runs on its own.
				dropHeldOperation(held.id);
				followed++;
				log(`held recovery of workflow ${held.workflowId}: its request was sent before the stop — followed, not sent again`, "warning");
				continue;
			}
			// A judge or branch the stop cut before its request: the release took its step in flight (resumeHeldStep) and nothing
			// was sent, so the step goes back to pending, for the release to take again. Its row stays for the release.
			if (typeof replay.requestSent !== "string" && (held.kind === "judge" || held.kind === "branch") && held.stepId !== null) {
				if (getStep(held.stepId)?.status === "running") holdStepForQuotaWait(held.stepId);
				continue;
			}
			if (typeof replay.requestSent !== "string") continue;
			const sent = getStep(replay.requestSent);
			const record = sent ? getStepRunRecord(sent.id) : null;
			if (record?.targetHeld) {
				// The pre-start check held the run: the broker did not start it. The release launches it again.
				patchHeldReplay(held.id, { requestSent: undefined });
				continue;
			}
			dropHeldOperation(held.id);
			if (!sent || record?.deferredWaitId) continue;
			if (sent.status === "pending") markStepQueued(sent.id, sent.manualRun);
			followed++;
			log(`step ${sent.id} of workflow ${held.workflowId}: its request was sent before the stop — followed, not sent again`, "warning");
		}
	}
	settleResumedTargets();
	return followed;
}

/**
 * Boot, once the server listens: each Target whose resume is stored and that still holds work starts its release,
 * which asks the broker first (and waits, with its own timer, while it does not answer). Returns how many started.
 */
export function startResumingTargetsAtBoot(cfg: HubConfig, log: Logger): number {
	let started = 0;
	for (const targetId of listResumingTargetIds()) {
		if (listHeldOperations(targetId).length === 0) continue;
		startTargetRelease(targetId, cfg, log);
		started++;
	}
	return started;
}

/** The wake delivery's listener for a release that has finished (set by target-wake.ts). */
let onHeldWorkReleased: ((targetId: string) => void) | null = null;

export function setHeldWorkReleasedListener(listener: ((targetId: string) => void) | null): void {
	onHeldWorkReleased = listener;
}

/** Takes one held operation through its launch. It leaves the list unless a pause held it again. */
async function releaseHeldOperation(held: HeldOperation, cfg: HubConfig, log: Logger): Promise<void> {
	const workflow = getWorkflow(held.workflowId);
	const step = held.stepId !== null ? getStep(held.stepId) : null;
	if (!workflow || (held.stepId !== null && !step)) {
		// Its workflow or its step is gone: nothing can launch it.
		dropHeldOperation(held.id);
		return;
	}
	const claim: ReleaseClaim = {
		rowId: held.id,
		workflowId: held.workflowId,
		stepId: held.stepId,
		kind: held.kind,
		heldAgain: false,
		taken: false,
		heldStepId: null,
		deferred: null,
	};
	const took = { retry: false };
	beginRelease(claim);
	try {
		await launchHeldOperation(held, workflow, step, took, cfg, log);
	} catch (err) {
		// A launch that throws fails as a launch fails today; the operations after it go on.
		log(`held ${held.kind} of workflow ${held.workflowId} could not be launched: ${String((err as Error)?.message ?? err)}`, "error");
	} finally {
		endRelease(held.workflowId);
	}
	if (claim.heldAgain) {
		patchHeldReplay(held.id, { requestSent: undefined });
		// A pause came while the launch was under way: the operation is held again and stays in its place. Its
		// step goes back to pending, once, and a retry the release took back is given back again. A run a
		// pre-start check held names its step (claim.heldStepId); the other launches are as they were.
		const stepHeld =
			claim.heldStepId ?? (held.stepId !== null && (took.retry || held.kind === "judge" || held.kind === "branch") ? held.stepId : null);
		if (stepHeld !== null) holdStepForQuotaWait(stepHeld, { releaseRetry: took.retry });
		// A retry the release took back is held again with its row, so the row says its count is given back once more.
		if (took.retry) patchHeldReplay(held.id, { retryReleased: true });
		// A launch of the same step that came meanwhile waits for this row (target-guard.ts). It cannot be stored beside a row
		// that is still held, and a result or another operation can only come for a run that was sent, which a held launch
		// never was: so this does not happen. Should it, the waiting launch is logged, not stored.
		if (claim.deferred !== null) log(`a launch of step ${held.stepId} waited for a held row that was held again: not stored`, "error");
		writeStatusMd(held.workflowId);
		return;
	}
	// Taken by another path while it launched (an abort, a reset): that path decided, so the count it gave back stays given back.
	if (claim.taken && took.retry && held.stepId !== null) giveBackHeldRetry(held.stepId);
	// The row goes, and a launch of its step that waited for it takes its place (one transaction: the step's key is free for
	// it only once the row is gone). Not when another path took the operation meanwhile: that path settled the step.
	replaceHeldOperation(held.id, claim.taken ? null : claim.deferred);
	if (getWorkflow(held.workflowId)) writeStatusMd(held.workflowId);
}

/**
 * The launch of one held operation: the function that launches its kind today, with its replay data, and the
 * quota read (no skipping). The step's own state is what that launch does; nothing here changes the workflow's
 * status, except what the launch does itself (a recovery sets `recovering`, as it does when it starts).
 */
async function launchHeldOperation(
	held: HeldOperation,
	workflow: Workflow,
	step: Step | null,
	took: { retry: boolean },
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	const replay = held.replay as QuotaWaitReplay | null;
	// A cut operation continues as the same operation (rule H2); a pipeline's retry is never a cut continuation.
	const cutResume: QuotaCutResume | undefined =
		replay?.cut && held.kind !== "pipeline"
			? { kind: held.kind, count: replay.cut.count, sessionId: replay.cut.sessionId, resetsAt: replay.cut.resetsAt }
			: undefined;
	switch (held.kind) {
		case "exec": {
			if (step && replay?.manual === true) {
				await launchManualRun(step, workflow, cfg, log);
				return;
			}
			if (step) {
				// A queued engine run held with its step: it goes on only while the engine still runs the workflow, and only
				// while the step is still ticked (P5): a step unticked during the pause does not run. Then the engine's turn is
				// taken instead, which picks the next ticked step (the held row of this step is not picked again).
				if (workflow.status !== "running" || step.status !== "pending") return;
				if (!step.selected) {
					await advance(workflow.id, cfg, log, held.id);
					return;
				}
				await launchEngineStep(step, workflow, cfg, log);
				return;
			}
			// The engine's turn: the next step is picked now, by the ticks, edits and deletions of now.
			await advance(workflow.id, cfg, log, held.id);
			return;
		}
		case "judge": {
			// Judges the result that was stored when the judge was held; the step is taken back in flight for it.
			if (!step || !resumeHeldStep(step.id)) return;
			const judging = getStep(step.id);
			if (judging) await launchJudge(judging, getWorkflow(workflow.id) ?? workflow, cfg, log, false, cutResume);
			return;
		}
		case "retry":
		case "timeout_retry": {
			// Only a step still waiting for its retry is launched: one another path started is that path's run.
			if (!step || step.status !== "pending") return;
			took.retry = takeBackHeldRetry(held, step);
			const fresh = getStep(step.id) ?? step;
			if (cutResume) {
				await launchCutContinuation(fresh, workflow, replay?.manual === true, cutResume, cfg, log, false);
			} else if (held.kind === "retry") {
				await launchJudgeRetry(fresh, workflow, replay?.retryReason ?? "", replay?.manual === true, cfg, log, false);
			} else {
				// No retry interval again: a timed-out run was killed when its retry was scheduled.
				await launchTimeoutRetry(fresh, workflow, cfg, log, false);
			}
			return;
		}
		case "pipeline": {
			// A pipeline's retry runs its pipeline once more. Not gated by the workflow's status: the pipeline's own
			// launch does not change it, so a workflow the operator paused stays paused.
			if (!step || (step.status !== "pending" && step.status !== "queued")) return;
			took.retry = takeBackHeldRetry(held, step);
			await startCommandStep(getStep(step.id) ?? step, workflow, cfg, log);
			return;
		}
		case "branch": {
			// The branch agent gets its task and the pipeline's report, which the step kept.
			const branchTask = replay?.branchTask;
			if (!step || !branchTask || !resumeHeldStep(step.id)) return;
			const branching = getStep(step.id);
			if (branching) await launchBranchAgent(branching, workflow, branchTask.branch, branchTask.task, cfg, log, false, cutResume);
			return;
		}
		case "recovery": {
			// A recovery that already had its row goes on as the same recovery.
			if (step && replay?.recoveryHeld && replay.recoveryId) {
				await relaunchRecoveryRun(
					{
						label: `held recovery ${replay.recoveryId}`,
						workflowId: workflow.id,
						stepId: step.id,
						replay,
						setReplay: (next) => setHeldReplay(held.id, next),
						hold: () => holdLaunchIfPaused(workflow.id, { stepId: step.id, kind: "recovery", replay: held.replay }, log),
					},
					"its pause",
					cfg,
					log,
				);
				return;
			}
			// A new recovery starts now: its count is taken when it starts, once.
			const recovery = replay?.recovery;
			if (!step || !recovery) return;
			await beginRecovery(step.id, recovery.failureKind as RecoveryFailureKind, recovery.reason, cfg, log, { releasing: true });
			return;
		}
	}
}

/** Takes back the retry a hold gave back, when this launch is the retry's: true when it took it (it counts once in all). */
function takeBackHeldRetry(held: HeldOperation, step: Step): boolean {
	const replay = held.replay as QuotaWaitReplay | null;
	if (!replay?.retryReleased) return false;
	// One transaction: the count is taken and the row stops saying it is given back. A stop between the two would let the boot
	// take the count again when it releases the row.
	return atomically(() => {
		const took = consumeHeldRetryCounted(step.id);
		// The key stays (false, not removed): the row's replay keeps its shape, so the same operation reads the same when held again.
		if (took) patchHeldReplay(held.id, { retryReleased: false });
		return took;
	});
}

/**
 * Clears the workflow's active quota wait WITHOUT launching it (outcome
 * `cancelled`) and reports it. Returns the cleared wait, or null when there was
 * none (or a concurrent resume or cancel won). The caller decides the status.
 */
function cancelQuotaWait(workflowId: string, why: string, log?: Logger): QuotaWait | null {
	const wait = getActiveQuotaWait(workflowId);
	if (!wait) return null;
	const cleared = clearQuotaWait(wait.id, "cancelled", new Date(_quotaLaunchImpl.clock()).toISOString());
	if (!cleared) return null;
	reportQuotaWait(cleared, "cleared", "cancelled");
	(log ?? quotaRuntime?.log)?.(`quota wait ${wait.id} of workflow ${workflowId} cleared without launching: ${why}`);
	// A recovery the wait held (cut by the usage limit, or deferred at its turn)
	// kept its row while it waited: with its wait gone it will not run on, so it
	// gives up.
	if (cleared.operation.kind === "recovery" && cleared.replay.recoveryHeld && cleared.replay.recoveryId) {
		const logger: Logger = log ?? quotaRuntime?.log ?? (() => undefined);
		void settleRecoveryGaveUp(cleared.replay.recoveryId, `its quota wait was cleared: ${why}`, logger).catch(() => undefined);
	}
	return cleared;
}

/**
 * After a wait was cleared without launching by an edit, a deselect or a
 * removal of its step (or because it could no longer be launched), the
 * workflow carries on as it would after Resume: an engine operation's workflow
 * runs on (`running` + the engine picks its next step), a ▶ run's gets its own
 * badge back, a deferred recovery's ends `failed` (no recovery ran). A workflow
 * the operator paused stays paused.
 */
function continueAfterCancelledWait(wait: QuotaWait, why: string): void {
	const workflow = getWorkflow(wait.workflowId);
	if (!workflow) return;
	if (workflow.status === "paused") {
		writeStatusMd(workflow.id);
		return;
	}
	if (wait.operation.kind === "recovery") {
		setWorkflowStatus(workflow.id, "failed");
		writeStatusMd(workflow.id);
		return;
	}
	if (wait.operation.manual) {
		setWorkflowStatus(workflow.id, manualStatus(wait.replay));
		reconcileStatus(workflow.id);
		writeStatusMd(workflow.id);
		return;
	}
	const runtime = quotaRuntime;
	if (!runtime) {
		// Nothing here can drive the engine: the operator resumes it.
		setWorkflowStatus(workflow.id, "paused");
		writeStatusMd(workflow.id);
		return;
	}
	setWorkflowStatus(workflow.id, "running");
	writeStatusMd(workflow.id);
	void advance(workflow.id, runtime.cfg, runtime.log).catch((err: unknown) =>
		runtime.log(`workflow ${workflow.id} could not continue after its quota wait was ${why}: ${String(err)}`, "error"),
	);
}

/**
 * The deferred step was edited, removed or deselected: its wait goes and the
 * engine continues (contract row G6). `keepPhase`: an edit that leaves the
 * step's completed work valid (same work, same agent) — a deferred judge or
 * branch agent then carries on from its phase through the gate
 * (`continueDeferredPhase`) instead of the engine running the work or the
 * pipeline again.
 */
function dropQuotaWaitOfChangedStep(workflowId: string, stepId: string, why: string, options: { keepPhase?: boolean } = {}): void {
	const wait = getActiveQuotaWait(workflowId);
	if (!wait || wait.stepId !== stepId) return;
	const cleared = cancelQuotaWait(workflowId, why);
	if (!cleared) return;
	if (options.keepPhase && (cleared.operation.kind === "judge" || cleared.operation.kind === "branch")) {
		continueDeferredPhase(cleared, why);
		return;
	}
	continueAfterCancelledWait(cleared, why);
}

/** Whether an edit left the step's completed work valid: what it runs, and on which agent, unchanged. */
function sameStepWork(before: Step, after: Step): boolean {
	return (
		before.kind === after.kind &&
		before.description === after.description &&
		before.pipelineId === after.pipelineId &&
		JSON.stringify(before.pipelineInputs ?? null) === JSON.stringify(after.pipelineInputs ?? null) &&
		before.standaloneRunner === after.standaloneRunner &&
		before.standaloneModel === after.standaloneModel &&
		before.standalonePermissionMode === after.standalonePermissionMode &&
		before.standaloneSandbox === after.standaloneSandbox &&
		before.standaloneEffort === after.standaloneEffort
	);
}

/**
 * A judge or branch agent whose wait an edit cleared while its completed work
 * stays valid: the phase continues as after Resume — through the gate (with
 * the step as edited: its criteria, its branch task), so it runs once if the
 * quota allows it or enters a new wait — and the exec or the pipeline is never
 * run again. While the operator has the workflow paused nothing launches: the
 * operation is held again by a new wait, paused, with the edited task.
 */
function continueDeferredPhase(wait: QuotaWait, why: string): void {
	const workflow = getWorkflow(wait.workflowId);
	const step = getStep(wait.stepId);
	if (!workflow || !step) return;
	const branch = wait.operation.branch;
	const task = branch === "on_success" ? step.onSuccessTask : branch === "on_failure" ? step.onFailureTask : null;
	if (wait.operation.kind === "branch" && (!branch || !task)) {
		// Its branch task was removed: nothing of that phase is left to launch.
		continueAfterCancelledWait(wait, why);
		return;
	}
	const runtime = quotaRuntime;
	if (workflow.status === "paused" || !runtime) {
		const at = new Date(_quotaLaunchImpl.clock()).toISOString();
		const held = insertQuotaWait({
			workflowId: wait.workflowId,
			stepId: wait.stepId,
			runner: wait.runner,
			model: wait.model,
			accountKey: wait.accountKey,
			operation: wait.operation,
			reason: wait.reason,
			thresholdPercent: wait.thresholdPercent,
			blockingWindows: wait.blockingWindows,
			nextCheckAt: at,
			pausedByOperator: true,
			replay: { ...wait.replay, branchTask: branch && task ? { branch, task } : wait.replay.branchTask },
			origin: wait.origin,
			at,
		});
		if (workflow.status !== "paused") setWorkflowStatus(workflow.id, "paused");
		if (held.created) reportQuotaWait(held.wait, "waiting");
		writeStatusMd(workflow.id);
		return;
	}
	setWorkflowStatus(workflow.id, wait.operation.manual ? manualStatus(wait.replay) : "running");
	writeStatusMd(workflow.id);
	void (async () => {
		if (!resumeHeldStep(step.id)) return;
		const resumed = getStep(step.id);
		const wf = getWorkflow(workflow.id);
		if (!resumed || !wf) return;
		if (wait.operation.kind === "judge") await launchJudge(resumed, wf, runtime.cfg, runtime.log);
		else if (branch && task) await launchBranchAgent(resumed, wf, branch, task, runtime.cfg, runtime.log);
	})().catch((err: unknown) =>
		runtime.log(`step ${step.id}: its ${wait.operation.kind} could not continue after the wait was ${why}: ${String(err)}`, "error"),
	);
}

/**
 * The wall-clock tick: rechecks every unpaused wait whose `nextCheckAt` has come
 * (or is unreadable). Compares the clock with the stored time on every tick, so
 * nothing depends on a long timer surviving a sleep. Returns how many waits it
 * rechecked.
 *
 * While usage protection is off globally it rechecks nothing (milestone 6, QA
 * case C8): a pending wait does not resume by itself then. Switching
 * protection back on re-evaluates every pending wait once
 * (`applyQuotaSettingsUpdate`); the operator's own Recheck now or Resume still
 * works meanwhile.
 */
export async function runQuotaWaitTick(cfg: HubConfig, log: Logger, trigger: QuotaRecheckTrigger = "tick"): Promise<number> {
	if (!getQuotaSettings().enabled) return 0;
	const now = _quotaLaunchImpl.clock();
	// A wait of a paused Target is not re-read by the tick: it keeps its place until the Target is resumed.
	const due = listActiveQuotaWaits().filter(
		(w) =>
			!w.pausedByOperator &&
			w.claimedAt === null &&
			!(Date.parse(w.nextCheckAt) > now) &&
			!pausedTargetOfWorkflow(w.workflowId),
	);
	await Promise.all(
		due.map((w) =>
			recheckQuotaWait(w.workflowId, cfg, log, trigger).catch((err: unknown) => {
				log(`quota wait ${w.id} recheck failed: ${String(err)}`, "error");
				return null;
			}),
		),
	);
	return due.length;
}

/** What a settings change re-evaluates (`applyQuotaSettingsUpdate`). */
export interface QuotaSettingsRecheck {
	/** The harnesses whose effective values changed (all of them when global protection came back on). */
	harnesses: QuotaHarness[];
	/** The pending waits re-evaluated, by workflow. */
	workflowIds: string[];
	/** How many of them resumed (each once). */
	resumed: number;
}

/** The persisted half of a settings change (`saveQuotaSettingsMarkingWaits`). */
export interface QuotaSettingsChange {
	settings: QuotaSettingsView;
	harnesses: QuotaHarness[];
	/** The pending waits made due now, to be re-evaluated. */
	waits: QuotaWait[];
}

/**
 * Saves a validated settings update and, in the same transaction, makes the
 * pending quota waits it affects due now (`markQuotaWaitDue`): the waits of
 * every harness whose EFFECTIVE enabled flag or threshold changed
 * (`quotaHarnessesToRecheck`: none while global protection is off, all of them
 * when it comes back on). Persisted together, so a hub that stops right after
 * this finds those waits due at boot and its boot tick rechecks them, once.
 * Throws what `saveQuotaSettings` throws (a RangeError) with nothing saved or
 * marked.
 */
export function saveQuotaSettingsMarkingWaits(update: QuotaSettingsUpdate): QuotaSettingsChange {
	const at = new Date(_quotaLaunchImpl.clock()).toISOString();
	return atomically(() => {
		const before = getStoredQuotaSettings();
		const settings = saveQuotaSettings(update);
		const harnesses = quotaHarnessesToRecheck(before, getStoredQuotaSettings());
		const waits = listActiveQuotaWaits()
			.filter((wait) => wait.claimedAt === null && (harnesses as string[]).includes(wait.runner))
			.map((wait) => markQuotaWaitDue(wait.id, at) ?? wait);
		return { settings, harnesses, waits };
	});
}

/**
 * Re-evaluates, once each, the waits a settings change made due: through
 * `recheckQuotaWait` (trigger "settings") — the same read, decision and claim
 * as any recheck, shared with a tick that runs at the same moment, so the
 * deferred operation launches at most once. A recheck already in flight read
 * the settings before the change: it is let finish, then the wait is rechecked
 * afresh. A wait whose reading is now within the effective threshold (or whose
 * harness is no longer checked) resumes; one still above keeps waiting with
 * its new next check; one the operator paused is only recorded as checked
 * (Resume launches it). Never rejects.
 */
export async function recheckQuotaWaitsAfterSettingsChange(change: QuotaSettingsChange, cfg: HubConfig, log: Logger): Promise<QuotaSettingsRecheck> {
	const { harnesses, waits } = change;
	if (waits.length === 0) return { harnesses, workflowIds: [], resumed: 0 };
	log(
		`quota settings changed for ${harnesses.join(", ")}: re-evaluating ${waits.length} pending quota wait${waits.length === 1 ? "" : "s"} (${waits
			.map((wait) => `${wait.id} of workflow ${wait.workflowId}`)
			.join(", ")})`,
	);
	const results = await Promise.all(
		waits.map(async (wait) => {
			try {
				const running = rechecksInFlight.get(wait.id);
				if (running) await running.catch(() => undefined);
				return await recheckQuotaWait(wait.workflowId, cfg, log, "settings");
			} catch (err) {
				log(`quota wait ${wait.id} recheck after the settings change failed: ${String(err)}`, "error");
				return { resumed: false, quotaWait: null };
			}
		}),
	);
	return { harnesses, workflowIds: waits.map((wait) => wait.workflowId), resumed: results.filter((result) => result.resumed).length };
}

/**
 * PUT /api/settings/quota (milestone 6, D3; contract row K2's names
 * unchanged): saves the update with its affected waits made due
 * (`saveQuotaSettingsMarkingWaits`), then re-evaluates them
 * (`recheckQuotaWaitsAfterSettingsChange`). Waits of harnesses whose effective
 * values did not change are not touched. `settings` is the saved object (K3);
 * `recheck` settles when the re-evaluation is done (the route answers without
 * waiting for it).
 */
export function applyQuotaSettingsUpdate(
	update: QuotaSettingsUpdate,
	cfg: HubConfig,
	log: Logger,
): { settings: QuotaSettingsView; recheck: Promise<QuotaSettingsRecheck> } {
	const change = saveQuotaSettingsMarkingWaits(update);
	return { settings: change.settings, recheck: recheckQuotaWaitsAfterSettingsChange(change, cfg, log) };
}

/**
 * Starts the periodic tick (unref'd: it never keeps the process alive) and
 * registers the engine context. Returns the function that stops it.
 */
export function startQuotaWaitTicker(cfg: HubConfig, log: Logger, intervalMs = QUOTA_WAIT_TICK_MS): () => void {
	setQuotaWaitRuntime({ cfg, log });
	const timer = setInterval(() => {
		void runQuotaWaitTick(cfg, log).catch((err: unknown) => log(`quota wait tick failed: ${String(err)}`, "warning"));
	}, intervalMs);
	timer.unref();
	return () => clearInterval(timer);
}

/**
 * Boot: the persisted waits are re-armed, never cleared (unlike retry waits,
 * whose timers die with the process). Each workflow's badge is put back in line
 * with its wait (`quota_wait`, or `paused` for one the operator paused); a wait
 * whose workflow is gone is cancelled. Each re-armed wait queues one
 * `workflow.quota_wait` (`waiting`) and its plan (contract rows S1, S2). The
 * first tick (run right after this by the daemon) rechecks the ones whose time
 * passed while the hub was down.
 */
export function rearmQuotaWaits(log: Logger): QuotaWait[] {
	const rearmed: QuotaWait[] = [];
	const at = new Date(_quotaLaunchImpl.clock()).toISOString();
	for (let wait of listActiveQuotaWaits()) {
		const workflow = getWorkflow(wait.workflowId);
		if (wait.claimedAt !== null) {
			// The previous hub stopped while launching this wait's operation. Never
			// launched twice: what may already have reached the broker is taken as
			// launched.
			// - A recovery: one created by the resume (`recoveryId` set before its
			//   request), or a held one whose relaunch was marked sent (before its
			//   request).
			// - A step's run: its dispatch rotates the step's token before it sends
			//   the run, so a token other than the one recorded at the claim says
			//   the run may have gone out. Its callbacks (with that token) settle
			//   it; an exec-kind run whose acceptance was never recorded is put
			//   `queued`, so those callbacks are accepted (and the queued safety net
			//   fails it, should the broker never have received it).
			const recoveryLaunched =
				wait.operation.kind === "recovery" && wait.replay.recoveryId !== null && (!wait.replay.recoveryHeld || wait.replay.recoveryRelaunchSent === true);
			const current = getStep(wait.stepId);
			const stepLaunched =
				wait.operation.kind !== "recovery" &&
				current !== null &&
				typeof wait.replay.tokenBeforeLaunch === "string" &&
				hashRunToken(current.callbackToken) !== wait.replay.tokenBeforeLaunch;
			if (!workflow || recoveryLaunched || stepLaunched) {
				if (stepLaunched && current && current.status === "pending" && wait.operation.phase === "exec") {
					markStepQueued(current.id, wait.operation.manual);
				}
				const done = finishClaimedQuotaWait(wait.id, at);
				if (done) {
					reportQuotaWait(done, "cleared", "resumed");
					if (workflow) writeStatusMd(workflow.id);
					if (stepLaunched) log(`quota wait ${wait.id} of workflow ${done.workflowId}: its run was sent when the hub stopped — not launched again`, "warning");
				}
				continue;
			}
			// Otherwise the launch is not known to have happened: the step is held
			// again (a retry it took back is given back once more) and the wait is
			// re-armed, due now.
			const retryKind = wait.operation.kind === "retry" || wait.operation.kind === "timeout_retry";
			// A cut retry's continuation takes no retry (rule H2): there is none to give back.
			const releaseRetry = retryKind && !wait.replay.retryReleased && !wait.replay.cut;
			holdStepForQuotaWait(wait.stepId, { releaseRetry });
			const unclaimed = unclaimQuotaWait(wait.id, at, { ...wait.replay, retryReleased: wait.replay.retryReleased || releaseRetry });
			if (!unclaimed) continue;
			wait = unclaimed;
			log(`quota wait ${wait.id} of workflow ${workflow.id} was being launched when the hub stopped: re-armed, due now`, "warning");
		}
		if (!workflow) {
			cancelQuotaWait(wait.workflowId, "its workflow is gone", log);
			continue;
		}
		const status: WorkflowStatus = wait.pausedByOperator ? "paused" : "quota_wait";
		if (workflow.status !== status) setWorkflowStatus(workflow.id, status);
		// Contract row S1: a boot re-arm is a change of the wait the server hears
		// of — one `waiting` event per re-armed wait — and the plan follows it
		// (sent only when it differs from the last one reported, S2).
		reportQuotaWait(wait, "waiting");
		writeStatusMd(workflow.id);
		log(
			`quota wait ${wait.id} of workflow ${workflow.id} re-armed (${wait.operation.kind} of step ${wait.stepId}${wait.pausedByOperator ? ", paused by the operator" : ""}): ${wait.reason}; next check at ${wait.nextCheckAt}`,
		);
		rearmed.push(wait);
	}
	return rearmed;
}

// --- manual review gate ------------------------------------------------
//
// A step may be flagged `manualReview`. Where the engine would normally accept
// a finished, verified step and move on, a flagged step stops: it goes
// `waiting`, its workflow goes `waiting`, and nothing else happens until a
// human presses Continue (`continueStep`), which completes the step and
// advances exactly as the engine would have. The gate is per STEP — it's an
// extra verification of that step's result, alongside its acceptance criterion
// — so it hooks in at the two places a step is accepted: the no-judge exec
// path and the judge's `ok` verdict.
//
// It applies to on-demand ▶ runs too. Those sit outside the sequential engine,
// so at first glance there is nothing to "hold back" — but the gate is a
// property of the STEP, not of the engine: it says this step's result needs a
// human before it counts as done, however the step was started. Skipping ▶ runs
// would make the toggle look broken for anyone who runs their steps one at a
// time. The difference is only in what Continue does afterwards: an engine step
// resumes the run, a ▶ run just settles back into the status it interrupted
// (see `continueStep`).

/**
 * The log form of a notification that didn't go out: the reason, plus whatever
 * Slack itself said when there is one. `send-failed` on its own never told an
 * operator that their client tokens had expired; `send-failed: chat.postMessage:
 * invalid_auth` does.
 */
function describeSkip(outcome: { reason: string; detail?: string }): string {
	return outcome.detail ? `${outcome.reason}: ${outcome.detail}` : outcome.reason;
}

/** What the notification tells the human to look at — the acceptance criterion when there is one, otherwise the result itself. */
function manualReviewReason(step: Step): string {
	const base = "this step has Manual review enabled, so its result needs your approval before the workflow moves on";
	return step.acceptanceCriteria
		? `${base}. Check it satisfies its acceptance criterion: "${step.acceptanceCriteria}"`
		: `${base}. Check that the work it reports is what you wanted`;
}

/**
 * Tries to notify the user that a step is waiting on them. Purely advisory: the
 * step is ALREADY `waiting` by the time this runs, `sendManualReviewNotification`
 * never throws, and every outcome (notifications off, no username configured,
 * no Slack MCP, a send that failed) is only logged — see notifier.ts for the
 * five cases. The engine's state must never depend on a message getting out.
 */
async function notifyManualReview(step: Step, workflow: Workflow, log: Logger): Promise<void> {
	const outcome = await sendManualReviewNotification({
		workflowName: workflow.name,
		stepNumber: step.orderIndex + 1,
		stepDescription: step.description,
		reason: manualReviewReason(step),
	});
	log(
		outcome.sent
			? `manual-review notification sent for step ${step.id}`
			: `manual-review notification not sent for step ${step.id} (${describeSkip(outcome)})`,
	);
}

/**
 * Holds an accepted step at its manual-review gate: step → `waiting`, workflow
 * → `waiting`, then a best-effort notification. Returns whether the hold took;
 * false means the step was no longer `running`/`queued` (aborted, restarted,
 * timed out while its callback was in flight), in which case the caller settles
 * it normally and the gate simply doesn't apply anymore.
 */
async function holdForManualReview(
	step: Step,
	outcome: { result?: string; sessionId?: string },
	log: Logger,
): Promise<boolean> {
	if (!markStepWaiting(step.id, outcome)) return false;
	// Stash what the badge said before the hold, so releasing a ▶ run can hand it
	// back (an engine step always resumes `running`, so it ignores this).
	const before = getWorkflow(step.workflowId)?.status;
	setStatusBeforeReview(step.workflowId, before === undefined || before === "waiting" ? null : before);
	setWorkflowStatus(step.workflowId, "waiting");
	// The gate opening is a step transition like any other, and the one the
	// server most needs: without it a held step's last word on the wire is
	// `step.started`, so the dashboard reads a human hold as a live agent run.
	reportStepEvent(getStep(step.id) ?? step, "step.waiting", {
		manual_run: step.manualRun === true,
		has_acceptance_criteria: !!step.acceptanceCriteria,
	});
	writeStatusMd(step.workflowId);
	log(`step ${step.id} is waiting for a manual review — workflow ${step.workflowId} paused`, "warning");
	const workflow = getWorkflow(step.workflowId);
	if (workflow) await notifyManualReview(step, workflow, log);
	return true;
}

/**
 * Releases a step from its manual-review hold (the UI's "Continue" button): the
 * step completes and the workflow picks up exactly where the gate stopped it —
 * next step dispatched, or `completed` if that was the last one. Only a
 * `waiting` step can be continued; anything else throws and changes nothing, so
 * a stale button click (the poll is 2s behind) can't corrupt a step that has
 * since moved on.
 */
export async function continueStep(workflowId: string, stepId: string, cfg: HubConfig, log: Logger): Promise<Step> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	// Belt and braces: the context step never carries the manual-review gate, so it
	// can never be `waiting` — but saying so here keeps the rule in one place.
	refuseContextStep(step);
	if (step.status !== "waiting") throw new WorkflowError("only a step waiting for its manual review can be continued");
	if (!releaseWaitingStep(stepId)) throw new WorkflowError("only a step waiting for its manual review can be continued");
	storeStandaloneReport(stepId);
	const stashed = takeStatusBeforeReview(workflowId);
	log(`step ${stepId} released by its manual review`);
	// This is the moment the step becomes `done`, so it is the moment it has to
	// say so — the engine's own done-paths never run for a gated step, and a
	// release that reported nothing is what left steps reading `running` upstream
	// forever. `approved_by` marks it as a human's verdict, not the judge's.
	{
		const released = getStep(stepId) ?? step;
		reportStepEvent(released, "step.done", {
			duration_ms: stepDurationMs(released),
			retry_count: released.retryCount,
			approved_by: "manual_review",
		});
		reportUsageSnapshot(workflow, released);
	}
	if (step.manualRun) {
		// An on-demand ▶ run never drove the workflow and must not start driving it
		// now: releasing it puts back the status the hold interrupted and settles
		// the badge from the steps, exactly like any other ▶ run finishing. It must
		// NOT advance — dispatching the next pending step is something only Start
		// ever does.
		if (stashed) setWorkflowStatus(workflowId, stashed);
		settleManual(workflowId, log);
	} else {
		// The gate was the only thing holding the run, so the workflow goes back to
		// `running` before advancing — `advance()` acts on nothing else, and it's
		// what turns the last step's release into `completed`.
		setWorkflowStatus(workflowId, "running");
		writeStatusMd(workflowId);
		await advance(workflowId, cfg, log);
	}
	const updated = getStep(stepId);
	if (!updated) throw new WorkflowError("step disappeared");
	return updated;
}

// --- manual status override ------------------------------------------------
//
// Every status in this engine is otherwise derived: a step's from its run's
// callback, a workflow's from its steps. That's right almost always and wrong in
// one recurring case — the agent DID the work, but the run was cut short (out of
// tokens) or its result callback never arrived, so the step is `failed` and the
// workflow reads `failed` with it. There was no way to say otherwise; these two
// functions are it.
//
// The semantics, in full, because "force a status" invites more than it should:
//
//  - **Nothing is dispatched, ever.** An override records a verdict; it does not
//    run, re-run or resume anything. Correcting a failed step to `done` cannot
//    re-fire it (`nextPendingStep` only ever returns a `pending` step) and
//    cannot advance the workflow (only `advance()` dispatches, and only Start /
//    Continue / a callback reach it).
//  - **A job in flight is off limits.** A `running`/`queued` step still has a
//    callback coming; overwriting its status would either be undone by that
//    callback or leave a live agent writing into a step that says it's finished.
//    Abort it first — that's exactly what Abort is for — then override it.
//  - **A step override still reconciles the workflow.** Fixing the last failed
//    step of a workflow should make the workflow stop saying `failed` without a
//    second action, so the normal derivation runs afterwards. It's the ordinary
//    one, so it leaves a `running` workflow and a manually-pinned one alone.
//  - **A workflow override is sticky, but not permanent.** It's pinned against
//    re-derivation (`reconcileStatus`) until the engine authors a status again —
//    Start, Stop, Resume, Start over, or any step callback. An override survives
//    reads, polls and hub restarts; it does not survive a re-run, because after a
//    re-run the steps are telling the truth again.

/**
 * Forces one step's status by hand (see the block above). Only the settled
 * statuses are offered (`OVERRIDABLE_STEP_STATUSES`) and only when no job is in
 * flight for that step. Rewrites the .md and re-derives the workflow's badge,
 * so progress %, the status file and the list all agree the moment it returns.
 */
export function forceStepStatus(
	workflowId: string,
	stepId: string,
	status: OverridableStepStatus,
	log: Logger,
): Step {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	refuseContextStep(step);
	refuseRecovering(workflow, "operator");
	if (!OVERRIDABLE_STEP_STATUSES.includes(status)) {
		throw new WorkflowError(`a step's status can only be set to ${OVERRIDABLE_STEP_STATUSES.join(", ")}`);
	}
	if (step.status === "running" || step.status === "queued") {
		throw new WorkflowError("this step still has a job in flight — abort it first, then set its status");
	}
	if (!overrideStepStatus(stepId, status)) throw new WorkflowError("step disappeared");
	// A step the operator forced drops what was held for it: the decision is his, not the hold's.
	dropHeldOperationsOfStep(stepId);
	// The operator decided the deferred step's outcome: its waiting launch goes.
	dropQuotaWaitOfChangedStep(workflowId, stepId, `its step was set ${status} by the operator`);
	// Back to pending is a new run, which a standalone step starts in a new
	// session. The override keeps the retry count, so without this its next run
	// would pass for a retry of the last one and resume that one's session.
	if (status === "pending" && step.kind === "standalone") setStepSession(stepId, null);
	// Only a step that was not done yet: one that was has reported its output
	// already, and confirming its status must not deliver it a second time.
	if (status === "done" && step.status !== "done") storeStandaloneReport(stepId);
	log(`step ${stepId} status set manually to ${status}`);
	// A human's verdict is still a step transition. `manual: true` is what tells
	// the dashboard this status was asserted rather than observed — the same
	// distinction `workflow.status_changed` has always carried in its schema.
	{
		const forced = getStep(stepId) ?? step;
		const kind = status === "done" ? "step.done" : status === "failed" ? "step.failed" : "step.reset";
		reportStepEvent(forced, kind, {
			manual: true,
			from: step.status,
			duration_ms: stepDurationMs(forced),
			retry_count: forced.retryCount,
		});
	}
	// The workflow's badge is a function of its steps, so it has to follow. This
	// is the ordinary derivation: it leaves a `running` workflow to the engine and
	// a manually-pinned one to whoever pinned it.
	reconcileStatus(workflowId, log);
	writeStatusMd(workflowId);
	const updated = getStep(stepId);
	if (!updated) throw new WorkflowError("step disappeared");
	return updated;
}

/**
 * Forces the workflow's own status by hand (see the block above) and pins it
 * against re-derivation until the engine next authors a status. Refused while a
 * step is actually in flight: that step's callback is about to write a status of
 * its own, so an override there would be silently overwritten seconds later.
 */
export function forceWorkflowStatus(workflowId: string, status: OverridableWorkflowStatus, log: Logger): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseRecovering(workflow, "operator");
	if (!OVERRIDABLE_WORKFLOW_STATUSES.includes(status)) {
		throw new WorkflowError(`a workflow's status can only be set to ${OVERRIDABLE_WORKFLOW_STATUSES.join(", ")}`);
	}
	const inFlight = listSteps(workflowId).find((s) => s.status === "running" || s.status === "queued");
	if (inFlight) {
		throw new WorkflowError("a step is still in flight — stop or abort it first, then set the workflow's status");
	}
	// A launch waiting for quota: forced `paused` keeps it, marked paused by the
	// operator (as Pause does); any other forced status drops it without launching.
	const wait = getActiveQuotaWait(workflowId);
	if (wait) {
		if (status === "paused") {
			// Only a change is reported (S1): forcing `paused` on a wait already
			// paused by the operator leaves it as it is.
			const paused = wait.pausedByOperator ? null : setQuotaWaitPaused(wait.id, true, new Date(_quotaLaunchImpl.clock()).toISOString());
			if (paused) reportQuotaWait(paused, "waiting");
		} else {
			cancelQuotaWait(workflowId, `the operator set the workflow ${status}`, log);
		}
	}
	setWorkflowStatus(workflowId, status, { manual: true });
	// A run the operator completed, failed or reset to draft has nothing left to launch: its holds are dropped.
	if (status === "completed" || status === "failed" || status === "draft") dropHeldOperationsOfWorkflow(workflowId);
	writeStatusMd(workflowId);
	log(`workflow ${workflowId} status set manually to ${status}`);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

// --- Scheduling: series ---------------------------------------------------
//
// A schedule is a SERIES of workflows (D1): every execution is its own
// workflow, an instance, and the series always has exactly one `armed`
// instance — the next execution. The series' definition (spec, zone, the
// previous-run toggle, its name) is carried on its instances rather than in a
// table of its own, because the next instance is cloned from the armed one
// when it fires: whatever the operator edited on the armed instance —
// steps, context, and the schedule itself — carries into every later run.

/** Thrown by `setSchedule` when the spec or zone is invalid; `fields` says which. */
export class ScheduleValidationError extends WorkflowError {
	readonly fields: ScheduleFieldError[];
	constructor(fields: ScheduleFieldError[]) {
		super(fields.map((f) => f.message).join("; "));
		this.name = "ScheduleValidationError";
		this.fields = fields;
	}
}

/**
 * Thrown when the hub is asked to change a schedule the server owns (D15) —
 * mapped to 409 `server_managed` by the HTTP layer.
 */
export class ScheduleServerManagedError extends WorkflowError {
	constructor(message = "this schedule is managed by the server — change it there") {
		super(message);
		this.name = "ScheduleServerManagedError";
	}
}

/** Who is changing a schedule: the hub's own operator, or the server via sync. */
export interface ScheduleActor {
	actor?: "local" | "server";
}

/** The statuses a workflow may be scheduled from: anything not in progress. */
const SCHEDULABLE_STATUSES: readonly WorkflowStatus[] = ["draft", "completed", "failed"];

export interface SetScheduleInput {
	spec: ScheduleSpec;
	timezone: string;
	/** Defaults to the series' current value, or on for a new series. */
	includePrevious?: boolean;
	/**
	 * The id of a NEW series, when whoever creates it names it (D16: the server
	 * sends its own `series_id` in `workflow.set_schedule`). Ignored when this
	 * reschedules an existing series — its id never changes. Omitted → a UUID.
	 */
	seriesId?: string;
}

function refuseServerManaged(workflow: Workflow, options: ScheduleActor): void {
	if (workflow.managedBy === "server" && options.actor !== "server") throw new ScheduleServerManagedError();
}

/**
 * Schedules a workflow: turns it into the armed instance of a NEW series, or —
 * when it already is the armed instance (or a `missed` once / `broken` series
 * waiting to be rescheduled) — updates that series' schedule in place.
 * Computes `next_run_at` from the spec. Refused for:
 *  - a workflow in progress (running/waiting/paused): scheduling it would arm
 *    something that is already executing;
 *  - an archived one (unarchive first — archived workflows don't run);
 *  - a workflow continuing an adopted operator conversation (D23): every
 *    instance is a clone, and a clone can't continue someone else's thread;
 *  - a past (`fired`) instance of a series: its series has moved on to a newer
 *    armed instance, which is the one to reschedule; making the past run a new
 *    series would pull it out of its series' history;
 *  - a server-managed series, unless the server itself is asking (D15);
 *  - an invalid spec/zone, or a `once` that is not in the future.
 */
export function setSchedule(
	workflowId: string,
	input: SetScheduleInput,
	options: ScheduleActor & { now?: Date } = {},
): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseServerManaged(workflow, options);
	refuseArchived(workflow);
	if (workflow.adoptedSessionId) {
		throw new WorkflowError(
			"a workflow that continues an adopted conversation can't be scheduled — every run is a clone, and a clone can't continue that conversation",
		);
	}
	if (workflow.scheduleState === "fired") {
		throw new WorkflowError(
			"this is a past run of a schedule — change the schedule on its upcoming (armed) run, or clone this one",
		);
	}
	if (!SCHEDULABLE_STATUSES.includes(workflow.status)) {
		throw new WorkflowError(`only a draft, completed or failed workflow can be scheduled (this one is ${workflow.status})`);
	}
	const errors = validateSchedule(input.spec, input.timezone);
	if (input.includePrevious !== undefined && typeof input.includePrevious !== "boolean") {
		errors.push({ field: "includePrevious", message: "includePrevious must be a boolean" });
	}
	if (errors.length > 0) throw new ScheduleValidationError(errors);
	const next = nextOccurrence(input.spec, input.timezone, options.now ?? new Date());
	if (!next) throw new ScheduleValidationError([{ field: "at", message: "the scheduled time must be in the future" }]);
	const nextRunAt = next.toISOString();
	// Rescheduling keeps the series (its id, its name, its history); anything
	// else — never scheduled, or a `cancelled` instance that went back to being
	// a normal workflow — starts a new one, named after the workflow as it is now.
	const keepsSeries =
		workflow.seriesId !== null &&
		(workflow.scheduleState === "armed" || workflow.scheduleState === "missed" || workflow.scheduleState === "broken");
	const updated = updateWorkflowSchedule(workflowId, {
		...(keepsSeries
			? {}
			: {
					seriesId: input.seriesId ?? crypto.randomUUID(),
					seriesName: workflow.name,
					previousInstanceId: null,
					previousRunBlock: null,
					managedBy: options.actor === "server" ? ("server" as const) : ("local" as const),
				}),
		schedule: input.spec,
		scheduleTimezone: input.timezone,
		includePrevious: input.includePrevious ?? (keepsSeries ? workflow.includePrevious : true),
		scheduleState: "armed",
		scheduledFor: nextRunAt,
		nextRunAt,
	});
	if (!updated) throw new WorkflowError("workflow disappeared");
	writeStatusMd(workflowId);
	return updated;
}

/**
 * Cancels a workflow's schedule. Only the armed instance (or a `missed` once
 * waiting for a decision, or a `broken` series) carries a live schedule; it
 * becomes a normal workflow again — `cancelled`, no `next_run_at` — while
 * keeping its `series_id` so it still reads as part of that series' history.
 * Past instances are untouched. A no-op on a workflow with no live schedule.
 */
export function cancelSchedule(workflowId: string, options: ScheduleActor = {}): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const live =
		workflow.scheduleState === "armed" || workflow.scheduleState === "missed" || workflow.scheduleState === "broken";
	if (!live) return workflow;
	refuseServerManaged(workflow, options);
	const updated = updateWorkflowSchedule(workflowId, { scheduleState: "cancelled", nextRunAt: null });
	if (!updated) throw new WorkflowError("workflow disappeared");
	writeStatusMd(workflowId);
	return updated;
}

/**
 * Creates the series' next instance from the one that is firing (D3/D4): a
 * `cloneWorkflow` of it — so every edit the operator made to the armed
 * instance (steps, context, TCP/RCI, mounts) carries into future runs — armed
 * for `nextRunAt`.
 *
 * The name is always rendered from the stored `series_name`, never from the
 * source's own name, which is itself "<series> · <date>": deriving from it
 * would chain a date onto every generation. The previous-run block is NOT
 * copied: it describes the run before the SOURCE, and the new instance gets its
 * own one when it fires (`attachPreviousRun`).
 *
 * The next instance of a SERVER series is itself remote (`remoteSeriesInstance`).
 */
export function cloneScheduledInstance(armedId: string, nextRunAt: Date | string): Workflow {
	const source = getWorkflow(armedId);
	if (!source) throw new WorkflowError("unknown workflow");
	if (!source.seriesId || !source.schedule || !source.scheduleTimezone) {
		throw new WorkflowError("workflow is not an instance of a schedule");
	}
	const when = typeof nextRunAt === "string" ? new Date(nextRunAt) : nextRunAt;
	if (Number.isNaN(when.getTime())) throw new WorkflowError("invalid next run time");
	const seriesName = source.seriesName ?? source.name;
	const clone = cloneWorkflow(
		armedId,
		{ name: `${seriesName} · ${formatInZone(when, source.scheduleTimezone)}` },
		// The same steps with the same privileges, which the operator accepted when
		// they added them. Nobody is there to ask again.
		{ acceptBypassRisk: true },
	);
	const instance = updateWorkflowSchedule(clone.id, {
		seriesId: source.seriesId,
		seriesName,
		schedule: source.schedule,
		scheduleTimezone: source.scheduleTimezone,
		includePrevious: source.includePrevious,
		managedBy: source.managedBy,
		scheduledFor: when.toISOString(),
		nextRunAt: when.toISOString(),
		scheduleState: "armed",
		previousInstanceId: armedId,
		previousRunBlock: null,
		announcedAt: null,
	});
	if (!instance) throw new WorkflowError("workflow disappeared");
	const next = source.origin === "remote" && source.remoteId && source.managedBy === "server"
		? remoteSeriesInstance(source, instance)
		: instance;
	writeStatusMd(next.id);
	return next;
}

/**
 * Makes the clone of a server series' instance remote too, so the server can
 * address it like the first one (D16). The hub mints its `remote_id` — the
 * server learns it from the `schedule.instance_created` announcement, which a
 * NULL `announced_at` queues (D18) — and carries the step_keys over: `cloneWorkflow`
 * copies the non-context steps in order, so the source's and the clone's line
 * up by position, and each key keeps naming "the same" step in every instance.
 * A step the operator added to the armed instance locally has no key yet; it
 * gets a fresh one so every step of a remote instance is addressable.
 */
function remoteSeriesInstance(source: Workflow, instance: Workflow): Workflow {
	const remoteId = crypto.randomUUID();
	const updated = setWorkflowRemoteMeta(instance.id, {
		origin: "remote",
		remoteId,
		remoteSyncedAt: new Date().toISOString(),
	});
	if (!updated) throw new WorkflowError("workflow disappeared");
	const keyByStepId = new Map(Object.entries(getSyncStepMap(source.remoteId!)).map(([key, id]) => [id, key]));
	const sourceSteps = listSteps(source.id).filter((s) => s.kind !== "context");
	const cloneSteps = listSteps(instance.id).filter((s) => s.kind !== "context");
	const map: Record<string, string> = {};
	sourceSteps.forEach((step, index) => {
		const copy = cloneSteps[index];
		if (!copy) return;
		map[keyByStepId.get(step.id) ?? crypto.randomUUID()] = copy.id;
	});
	saveSyncStepMap(remoteId, map);
	return updated;
}

/**
 * The previous-run reference a scheduled run is given (D5): which instance ran
 * before it, how that run ended, and where its step results are on disk — the
 * same `<NN>-<slug>.md` files that instance's own agent was pointed at, so a
 * run can compare against, or continue from, what the last one produced.
 */
export function buildPreviousRunBlock(previous: Workflow): string {
	return [
		"Previous run of this schedule:",
		`- Workflow: ${previous.name} (id ${previous.id})`,
		`- Final status: ${previous.status}`,
		`- Step results: ${stepResultsDir(previous.agentName)}`,
		"You may read the files in that directory (one <NN>-<slug>.md per step, in order) to see what the previous run produced. Treat them as read-only reference: do not modify them.",
	].join("\n");
}

/**
 * Written when an instance FIRES, not when it is cloned (D5): the previous
 * instance's outcome is only known once it has finished, and at clone time the
 * source is the run that is just starting. Stores the block apart from the
 * conversation context and refreshes the context step so it's delivered with
 * the background. The previous results directory is locked read-only and, for
 * a docker sandbox, added to this instance's hook — only when it exists, because docker would
 * otherwise create the bind-mount source as a root-owned directory the hub
 * could no longer write into.
 *
 * Clears a stale block when there is nothing to reference (no previous
 * instance, or the series has the toggle off). Returns the instance as it now
 * reads.
 */
export function attachPreviousRun(instanceId: string): Workflow {
	const instance = getWorkflow(instanceId);
	if (!instance) throw new WorkflowError("unknown workflow");
	const previous =
		instance.includePrevious && instance.previousInstanceId ? getWorkflow(instance.previousInstanceId) : null;
	const block = previous ? buildPreviousRunBlock(previous) : null;
	if (block !== instance.previousRunBlock) {
		updateWorkflowSchedule(instanceId, { previousRunBlock: block }, { touch: false });
	}
	if (previous) {
		const dir = stepResultsDir(previous.agentName);
		if (fs.existsSync(dir)) {
			// Read-only BEFORE it becomes reachable from this run's sandbox: awb has
			// no `:ro` mount form, so the directory itself is locked (see
			// `lockStepResults`). Locked on the host too — the block tells the agent
			// the files are read-only, and a host run sees the same path.
			lockStepResults(dir);
			ensureHookMounts(instance.hookUrl, [dir]);
		}
	}
	reconcileContextStep(instanceId);
	const updated = getWorkflow(instanceId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

// --- Archiving ------------------------------------------------------------
//
// Archiving is the `archived_at` FLAG, never a status: `reconcileStatus`
// re-derives the status on every read and would overwrite one, and the
// completed/failed outcome must still read back after archiving.

/**
 * The single "may this workflow be archived?" rule, shared by the manual
 * `archiveWorkflow` and the daemon's `autoArchive` so the two can never drift.
 * Only terminal outcomes qualify: a running/waiting/paused/draft workflow is
 * still work in progress, and archiving it would hide something that needs
 * attention. Extend HERE (e.g. to exclude armed scheduled instances) rather
 * than at the call sites.
 */
export function isArchivable(workflow: Workflow): boolean {
	// An armed scheduled instance is the series' next execution — possibly an
	// old completed workflow that was turned into a series — and archiving it
	// would hide (and, since archived workflows refuse to run, silently stop)
	// the schedule.
	if (workflow.scheduleState === "armed") return false;
	// A workflow waiting for quota may be archived too: archiving drops its
	// deferred launch, which never runs (contract row G6).
	return workflow.status === "completed" || workflow.status === "failed" || workflow.status === "quota_wait";
}

/**
 * Called after a workflow's archive flag ACTUALLY changed (never on the
 * idempotent no-ops), with the workflow as it now reads (`archivedAt` set when
 * archived, null when unarchived). Covers `archiveWorkflow`,
 * `unarchiveWorkflow` and `autoArchive`. sync.ts registers the one listener at
 * module load to emit `workflow.archived` / `workflow.unarchived` for
 * remote-origin workflows — a hook rather than an import because sync.ts
 * already imports this module. A throwing listener never fails the archive.
 */
export type WorkflowArchiveListener = (workflow: Workflow) => void;
let archiveListener: WorkflowArchiveListener | null = null;

export function setWorkflowArchiveListener(listener: WorkflowArchiveListener | null): void {
	archiveListener = listener;
}

function notifyArchiveChange(workflow: Workflow): void {
	try {
		archiveListener?.(workflow);
	} catch {
		// Sync bookkeeping must never undo or fail the local archive.
	}
}

/**
 * Archives a workflow by hand. Throws `WorkflowError` when it doesn't exist or
 * isn't archivable. Idempotent: archiving an already-archived workflow is a
 * no-op that returns it unchanged, keeping the ORIGINAL `archivedAt`. Does not
 * touch `updated_at` (see `markWorkflowArchived`).
 */
export function archiveWorkflow(workflowId: string, now: Date = new Date()): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (workflow.archivedAt !== null) return workflow;
	if (!isArchivable(workflow)) {
		throw new WorkflowNotArchivableError(
			workflow.scheduleState === "armed"
				? "an armed scheduled workflow can't be archived — cancel its schedule first"
				: `only a completed or failed workflow (or one waiting for quota) can be archived (this one is ${workflow.status})`,
		);
	}
	if (workflow.status === "quota_wait") {
		// Its deferred launch is dropped and the badge says what the steps add up to.
		cancelQuotaWait(workflowId, "the workflow was archived");
		const progress = stepProgress(workflowId);
		setWorkflowStatus(
			workflowId,
			progress.failed > 0 ? "failed" : progress.total > 0 && progress.done === progress.total ? "completed" : "draft",
		);
		writeStatusMd(workflowId);
	}
	return setArchived(workflowId, now);
}

/** Writes the archive flag and tells the listener. The caller has checked the workflow may be archived. */
function setArchived(workflowId: string, now: Date): Workflow {
	const changed = markWorkflowArchived(workflowId, now.toISOString());
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	if (changed) notifyArchiveChange(updated);
	return updated;
}

/**
 * Clears the archive flag. Throws `WorkflowError` when the workflow doesn't
 * exist; a no-op on one that isn't archived. Resets the activity clock
 * (`updated_at`) so the next auto-archive sweep doesn't immediately re-archive
 * it (see `clearWorkflowArchived`).
 */
export function unarchiveWorkflow(workflowId: string): Workflow {
	if (!getWorkflow(workflowId)) throw new WorkflowError("unknown workflow");
	const changed = clearWorkflowArchived(workflowId);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	if (changed) notifyArchiveChange(updated);
	return updated;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Epoch ms of a stored timestamp, or NaN. The hub writes ISO-8601 UTC
 * (`toISOString`), but a bare SQLite `datetime()` value ("YYYY-MM-DD HH:MM:SS",
 * implicitly UTC) is accepted too — `Date.parse` alone would read that one as
 * LOCAL time.
 */
function timestampMs(value: string | null): number {
	if (value == null) return Number.NaN;
	const sqlite = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(value.trim());
	return Date.parse(sqlite ? `${sqlite[1]}T${sqlite[2]}Z` : value);
}

/**
 * Daemon sweep: archives every archivable, not-yet-archived workflow whose last
 * activity — the later of the workflow's `updated_at` and its steps' latest
 * `finished_at` — is STRICTLY older than `now - archive_after_days` (exactly on
 * the boundary is not archived). `archive_after_days` = 0 disables it. A
 * workflow whose activity timestamps can't be parsed is skipped, never
 * archived. Returns the ids it archived (empty on a repeat call).
 *
 * The planner of a Target that can still wake it (not archived, draft or
 * active) is never auto-archived: it sits `completed` between wakes, often for
 * longer than the window, and an archived planner refuses every wake. The
 * operator can still archive it by hand.
 */
export function autoArchive(now: Date = new Date()): string[] {
	const { archiveAfterDays } = getArchiveSettings();
	if (!Number.isSafeInteger(archiveAfterDays) || archiveAfterDays <= 0) return [];
	const cutoffMs = now.getTime() - archiveAfterDays * DAY_MS;
	const archivedAt = now.toISOString();
	const archived: string[] = [];
	const planners = livePlannerIds();
	for (const { workflow, lastStepFinishedAt } of listArchiveCandidates()) {
		if (!isArchivable(workflow)) continue;
		if (planners.has(workflow.id)) continue;
		const updatedMs = timestampMs(workflow.updatedAt);
		if (Number.isNaN(updatedMs)) continue;
		const finishedMs = timestampMs(lastStepFinishedAt);
		const lastActivityMs = Number.isNaN(finishedMs) ? updatedMs : Math.max(updatedMs, finishedMs);
		if (lastActivityMs >= cutoffMs) continue;
		if (markWorkflowArchived(workflow.id, archivedAt)) {
			archived.push(workflow.id);
			notifyArchiveChange({ ...workflow, archivedAt });
		}
	}
	return archived;
}

/**
 * Read-path self-heal, run on every workflow GET (via `expireStale`): any
 * workflow whose steps are ALL settled (none pending, none running) must show
 * the status those steps add up to — `failed` if any step is failed, else
 * `completed` (or `draft` for a running workflow left with zero steps). This
 * recomputes the badge after events the engine never gets a callback for
 * (deleting the remaining pending steps of a `running` workflow, DB states
 * written by older buggy versions), so stale rows like "running at 100%" or
 * "completed with a red bar" fix themselves on the next read instead of
 * sticking forever.
 *
 * One pending case is healed too: a `running` workflow with NOTHING in flight,
 * no live retry wait, and no selected pending work is drained. Selected pending
 * work is deliberately left alone: `startWorkflow`/`advance` set the workflow
 * running before the async broker dispatch marks the row queued, so a GET in
 * that window cannot distinguish a dispatch from an abandoned old row. The
 * engine owns that state; changing it to draft makes the accepted step run
 * orphaned and prevents its callback from advancing.
 */
function healSettledStatuses(log: Logger): void {
	// Counted in one query instead of loading every step on disk, texts and all,
	// on each poll. Steps are loaded only for a workflow whose status is off, by
	// `reconcileStatus`, which still has the last word.
	for (const tally of listStepTallies()) {
		if (tally.inFlight > 0) continue;
		// A pending step that has consumed retries is mid-retry-wait: its
		// re-dispatch is already scheduled (the retry path dispatches
		// directly, never through advance()), so the engine IS about to
		// act. Only a genuinely idle `running` workflow may be healed.
		if (tally.pending > 0 && (tally.status !== "running" || tally.pendingRetry > 0)) continue;
		if (settledStatus(tally.status, tally) === null) continue;
		if (reconcileStatus(tally.workflowId, log)) writeStatusMd(tally.workflowId);
	}
}

/**
 * The status a workflow with nothing in flight should show instead of `current`,
 * from what its steps add up to, or null when `current` already stands.
 */
function settledStatus(
	current: WorkflowStatus,
	{ total, done, failed }: { total: number; done: number; failed: number },
): WorkflowStatus | null {
	// Every step was deleted out from under a running-but-idle workflow —
	// there is nothing left to run, so `running` would be a lie forever.
	if (total === 0) return current === "running" ? "draft" : null;
	const derived: WorkflowStatus = failed > 0 ? "failed" : done === total ? "completed" : "draft";
	if (derived === current) return null;
	if (derived === "draft" && current === "paused") return null;
	return derived;
}

function statusMark(status: Step["status"]): string {
	return { pending: " ", queued: ".", running: "~", waiting: "?", done: "x", failed: "!" }[status];
}

/** Truncates the conversation context for the one-line summary in the progress .md. */
function truncateMd(s: string, n = 120): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * Rewrites the workflow's whole progress file — cheap enough to do on every
 * state change — and, in the same breath, the agent-facing copies of each
 * step's result under `~/.target/steps/<agent name>/` (see step-results.ts).
 *
 * The two files serve different readers and neither replaces the other: this
 * one is the operator's view (every step, truncated results, statuses), those
 * are the agent's (one full result per step, untruncated, and bind-mounted into
 * the sandbox so a containerised run can open them). They're written together
 * because this function is the single choke point every step transition already
 * passes through — hanging the agent-facing write off any one of the six
 * done-paths would mean the seventh silently not having it.
 */
export function writeStatusMd(workflowId: string): void {
	const workflow = getWorkflow(workflowId);
	if (!workflow) return;
	const allSteps = listSteps(workflowId);
	writeStepResults(workflow, allSteps);
	// Same reasoning as the agent-facing write above, for the same reason it sits
	// here: this is the choke point every mutation passes through, so it is the
	// one place a plan snapshot can be taken without a mutation being able to
	// skip it. Deduped by content, so polling costs nothing (see `reportPlan`).
	reportPlan(workflow, allSteps);
	// The hub-owned context step is reported on its own line above the list rather
	// than numbered into it: `orderIndex + 1` would print it as "0." and it isn't
	// one of the N steps the operator wrote.
	const contextStep = allSteps.find((s) => s.kind === "context") ?? null;
	const steps = allSteps.filter((s) => s.kind !== "context");
	const progress = stepProgress(workflowId);
	const lines: string[] = [
		`# Workflow: ${workflow.name}`,
		"",
		`- ID: ${workflow.id}`,
		`- Status: ${workflow.status}${workflow.statusManual ? ` (set manually${workflow.statusManualAt ? ` at ${workflow.statusManualAt}` : ""})` : ""}`,
		`- Progress: ${progress.done}/${progress.total} steps done (${progress.pct}%)${progress.failed ? `, ${progress.failed} failed` : ""}`,
		`- Agent: ${workflow.agentName}`,
		`- Session: ${workflow.lastSessionId ?? "(none yet)"}`,
		// Only for a workflow that runs ON one of the operator's conversations. It's
		// the difference between "this session is the workflow's own" and "the steps
		// are being spoken into a conversation that existed before them", which is
		// the first thing to know when reading what the agent did.
		...(workflow.adoptedSessionId
			? [`- Continues the conversation: ${workflow.adoptedSessionId} (adopted at creation — its history is this workflow's context)`]
			: []),
		`- Conversation context: ${workflow.conversationContext ? truncateMd(workflow.conversationContext) : "(none)"}${workflow.conversationContext ? ` — injected: ${workflow.contextInjected ? "yes" : "no"}` : ""}`,
		// Which mechanism actually delivers that background, and where it got to.
		// Without this line a workflow with a context step looks identical to one
		// still on the legacy prepend, and the two fail in completely different ways.
		...(contextStep
			? [
					`- Conversation context step: [${statusMark(contextStep.status)}] delivered as its own turn before every other step — **${contextStep.status}**`,
				]
			: []),
		// Only when it happened: a line saying "never compacted" on every workflow
		// would bury the one workflow where it did. `pending` is the honest state
		// between observing a boundary and the next dispatch re-stating the context.
		...(workflow.lastCompactionAt
			? [
					`- Conversation compacted: ${workflow.lastCompactionAt} — earlier history replaced by a summary (context re-injection: ${
						workflow.compactionHandledAt === workflow.lastCompactionAt ? "done" : "pending"
					})`,
				]
			: []),
		`- Last updated: ${new Date().toISOString()}`,
		"",
		"## Steps",
		"",
	];
	if (steps.length === 0) {
		lines.push("_No steps yet._");
	}
	for (const step of steps) {
		const phaseNote = step.status === "running" && step.phase === "judge" ? " _(judging)_" : "";
		lines.push(`${step.orderIndex + 1}. [${statusMark(step.status)}] ${step.description} — **${step.status}**${phaseNote}`);
		if (step.kind === "command") {
			const pipeline = step.pipelineId ? getPipeline(step.pipelineId) : null;
			lines.push(`   - Command step: runs the pipeline "${pipeline?.name ?? step.pipelineId ?? "(none)"}" on the host, no agent turn`);
		}
		if (step.acceptanceCriteria) {
			lines.push(`   - Acceptance criterion: ${step.acceptanceCriteria}`);
			lines.push(`   - Retries: ${step.retryCount}/${step.maxRetries}`);
		}
		// Only the non-default choice is worth a line: every step used to run
		// through a subagent, so "inline" is the thing that explains why this
		// step's work shows up in the conversation itself.
		// A standalone step has no conversation to run inline IN, and says so instead.
		if (step.kind === "standalone") {
			const runs = standaloneRuntime(step, workflow);
			lines.push(
				`   - Standalone step: runs outside the conversation, in its own session${
					runs
						? ` (agent ${runs.runner}, model ${runs.model ?? "default"}, permissions ${runs.permissionMode}, sandbox ${runs.sandbox})`
						: ""
				}`,
			);
		} else if (!step.useSubagent) {
			lines.push("   - Subagent: off — this step is configured to run inline in the conversation");
		}
		// The gate is worth stating in the file too: it explains, without the UI,
		// why a workflow is sitting at `waiting` instead of moving on.
		if (step.manualReview) {
			lines.push(
				step.status === "waiting"
					? "   - Manual review: WAITING for a human to continue this step"
					: "   - Manual review: required before the workflow advances past this step",
			);
		}
		if (step.startedAt) lines.push(`   - Started: ${step.startedAt}`);
		// Last sign of life from the agent, so a timeout (or a long-but-healthy
		// run) can be diagnosed from the progress file alone.
		if (step.status === "running" && step.lastProgressAt) {
			lines.push(`   - Last activity: ${step.lastProgressAt} (${step.lastProgressKind ?? "run start"})`);
		}
		if (step.finishedAt) lines.push(`   - Finished: ${step.finishedAt}`);
		// A status nobody's run produced has to say so, or this file reads as
		// evidence of something that never happened.
		if (step.statusManual) {
			lines.push(`   - Status set manually${step.statusManualAt ? ` at ${step.statusManualAt}` : ""}`);
		}
		if (step.result) lines.push(`   - Result: ${step.result.slice(0, 500)}${step.result.length > 500 ? "…" : ""}`);
		if (step.error) lines.push(`   - Error: ${step.error}`);
		lines.push("");
	}
	fs.mkdirSync(path.dirname(workflow.mdPath), { recursive: true });
	fs.writeFileSync(workflow.mdPath, `${lines.join("\n")}\n`);
}

/**
 * Creates the workflow's dedicated agent: an awb hook with its own sandbox
 * workdir, so its harness session is isolated per workflow (mirrors
 * agentmesh's "dedicated sandbox" security default). `runner` picks which
 * CLI the hook spawns — Claude Code (default) or free-code; both chain the
 * workflow's steps on one shared session. `sandbox` picks where that CLI
 * runs — on the host (default, unchanged) or in a container built from
 * `image` — which is the only thing that makes the workdir a real boundary
 * rather than a naming convention. Steps are added afterwards, one at a time,
 * from the Workflow section's "+ step" button.
 *
 * `adoptedSessionId` is the operator's own conversation this workflow was
 * created to CONTINUE (see conversations.ts). It seeds `lastSessionId`, so the
 * workflow's very first step dispatches as a resume of that conversation and
 * the agent begins with its full history — rather than being handed a summary
 * of it. The caller is responsible for having pinned `workdir` and `runner` to
 * that conversation's own; nothing downstream can recover from getting those
 * wrong (the harness would simply not find the session).
 *
 * `conversationContext` is the background every step of this workflow runs
 * under. With an adopted conversation it holds only what the operator wrote
 * ABOUT the import, if anything — the conversation itself is no longer copied
 * into it. It's stored on the row and immediately materialised as the hub-owned
 * context step, so it's delivered by exactly the same path as one typed into
 * the context panel afterwards — one turn, before any real step, exactly once.
 */
export function createWorkflow(
	name: string,
	options: {
		workdir?: string;
		permissionMode?: HookOptions["permissionMode"];
		model?: HookOptions["model"];
		/** The workflow's reasoning effort, written on its hook (validated by the caller, effort.ts); omitted/null/empty = the CLI default. */
		effort?: string | null;
		runner?: HookOptions["runner"];
		sandbox?: HookOptions["sandbox"];
		image?: HookOptions["image"];
		dockerMounts?: string[];
		conversationContext?: string | null;
		adoptedSessionId?: string | null;
		/** Failure recovery model (validated by the caller); omitted/null = the CLI default. */
		recoveryModel?: string | null;
		/**
		 * Failure recovery's reasoning effort (validated by the caller); omitted/null
		 * = the CLI default. Never taken from `effort`: recovery does not inherit it.
		 */
		recoveryEffort?: string | null;
		/** The agent the Failure recovery runs with (contract B5, validated by the caller); omitted/null = the workflow's agent. */
		recoveryRunner?: string | null;
		/**
		 * The Targets milestone the new workflow joins (targets-store.ts), last
		 * in it unless `milestoneOrder` says where. Checked before anything is
		 * created: an unknown milestone throws `TargetStoreError`
		 * (`unknown_milestone`) and leaves nothing behind.
		 */
		milestoneId?: string | null;
		milestoneOrder?: number;
	} = {},
): Workflow {
	const trimmed = name.trim();
	if (!trimmed) throw new WorkflowError("name is required");
	if (options.milestoneId) requireMilestoneForLink(options.milestoneId);
	const id = crypto.randomUUID();
	const shortId = id.slice(0, 8);
	const slug = slugify(trimmed);
	const agentName = `${slug}-${shortId}`;
	const workdir = options.workdir?.trim() || path.join(targetDir(), "sandboxes", agentName);
	const dockerMounts = options.dockerMounts ?? [];
	const promptTemplate = `You are the agent of a workflow in The Target Project named "${trimmed}". This session is reused in order for every step of the workflow. Current step:\n\n{{payload}}\n\nCarry out the step and respond with the final result of that step.`;
	const hook = createAwbHook(agentName, workdir, promptTemplate, {
		permissionMode: options.permissionMode,
		model: options.model,
		effort: options.effort,
		runner: options.runner,
		sandbox: options.sandbox,
		image: options.image,
		mounts: options.sandbox === "docker" ? effectiveDockerMounts(agentName, dockerMounts) : undefined,
	});
	const mdPath = path.join(targetDir(), `${slug}-${shortId}.md`);
	const workflow = insertWorkflow({
		id,
		name: trimmed,
		agentName,
		hookUrl: hook.hookUrl,
		secret: hook.secret,
		mdPath,
		conversationContext: options.conversationContext ?? null,
		adoptedSessionId: options.adoptedSessionId ?? null,
		dockerMounts,
	});
	syncWorkflowDockerMounts(workflow);
	const recoveryEffort = normalizeEffort(options.recoveryEffort);
	const recoveryRunner = options.recoveryRunner ?? null;
	if (options.recoveryModel || recoveryEffort || recoveryRunner) {
		setWorkflowRecoveryAgent(workflow.id, { runner: recoveryRunner, model: options.recoveryModel ?? null, effort: recoveryEffort });
		upsertRecoveryHook(workflow.hookUrl, options.recoveryModel ?? null, recoveryEffort, recoveryRunner);
	}
	if (options.milestoneId) setWorkflowMilestone(workflow.id, options.milestoneId, options.milestoneOrder);
	// Before writeStatusMd, so a workflow created with a context has that step in
	// its progress file from the first write rather than only after the next edit.
	reconcileContextStep(workflow.id);
	writeStatusMd(workflow.id);
	reportEmit("workflow.created", {
		workflowId: workflow.id,
		data: {
			name: workflow.name,
			agent_name: workflow.agentName,
			...workflowRuntimeMeta(workflow.hookUrl),
			recovery_model: options.recoveryModel ?? null,
			recovery_effort: recoveryEffort,
			// The Failure recovery's own agent (contract A3): null = the workflow's agent.
			recovery_agent: recoveryRunner,
		},
	});
	// Created into a milestone: the server learns its Target right away.
	if (options.milestoneId) reportWorkflowMeta(workflow.id);
	return getWorkflow(workflow.id) ?? workflow;
}

/** Replaces a workflow's docker-only bind mounts and rewrites its awb hook. */
/**
 * Changes the model a workflow's hook spawns with (null = the CLI's default).
 * The agent is changed by requestWorkflowAgent (contract B1), never here: this changes
 * only the model, and only from the next spawn on — so a step that is running or about to be dispatched blocks it
 * rather than racing it. The id is validated by the caller (the route), which
 * knows about Settings; this only guards the state.
 */
export function updateWorkflowModel(workflowId: string, model: string | null): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (listSteps(workflowId).some((step) => step.status === "running" || step.status === "queued")) {
		throw new WorkflowError("a step is running — change the model once it finishes");
	}
	if (!hookRuntime(workflow.hookUrl).harness) throw new WorkflowError("this workflow's hook is not on this machine");
	setHookModel(workflow.hookUrl, model);
	if (hookRuntime(workflow.hookUrl).model !== model) throw new WorkflowError("could not write the model onto the hook");
	writeStatusMd(workflowId);
	return getWorkflow(workflowId) ?? workflow;
}

/**
 * Changes the reasoning effort a workflow's hook spawns with (null or empty =
 * the CLI's default). The same rules as `updateWorkflowModel`, with the same
 * answers: only from the next spawn on, so a step that is running or about to
 * be dispatched blocks it, and never a run already in flight. The level is
 * validated by the caller against the workflow's agent (effort.ts); the model is
 * left as it is.
 */
export function updateWorkflowEffort(workflowId: string, effort: string | null): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (listSteps(workflowId).some((step) => step.status === "running" || step.status === "queued")) {
		throw new WorkflowError("a step is running — change the effort once it finishes");
	}
	if (!hookRuntime(workflow.hookUrl).harness) throw new WorkflowError("this workflow's hook is not on this machine");
	const level = normalizeEffort(effort);
	setHookEffort(workflow.hookUrl, level);
	if (hookRuntime(workflow.hookUrl).effort !== level) throw new WorkflowError("could not write the effort onto the hook");
	writeStatusMd(workflowId);
	return getWorkflow(workflowId) ?? workflow;
}

// --- the agent of a workflow (contract B1, B2) ----------------------------------------------------
//
// A workflow's agent is the CLI its hook spawns (`consumers`), with its model and its effort. It is
// changed with `requestWorkflowAgent`: at rest the change is written at once; with work in flight it is
// stored on the row (`agentChange`) and `settleAgentChange` applies it the moment that work has ended,
// before the engine launches anything. The change is one write of hooks.json and one update of the row,
// so the agent, its model and its effort are all in force or none is. What belonged to the old agent's
// conversation ends with it (the session, the adopted conversation, the compaction marks, a held judge's
// session); a handoff to the new agent is due from the old one when it did work (`handoffFrom`, B3).

/** The values of an agent change, checked by the route as the create route checks them. `null` = the CLI's default. */
export interface AgentChangeInput {
	runner: string;
	model: string | null;
	effort: string | null;
	recoveryModel: string | null;
	recoveryEffort: string | null;
}

/**
 * The answer to a change request: the workflow, and whether the change is already in force. `change` is what
 * was applied now (null when it waits): the report (contract A1 and A2) is made from it.
 */
export interface AgentChangeAnswer {
	workflow: Workflow;
	applied: boolean;
	change: AppliedAgentChange | null;
}

/** What an applied change did: the agents, and the first step that runs with the new one (null when none is pending). */
export interface AppliedAgentChange {
	workflow: Workflow;
	/** The CLI the workflow ran with before, or null when its hook named none. */
	from: string | null;
	to: string;
	model: string | null;
	effort: string | null;
	stepId: string | null;
	stepNumber: number | null;
}

/** `DELETE …/agent` with no change pending (409 `no_agent_change`). */
export class WorkflowNoAgentChangeError extends WorkflowError {
	constructor(message = "no agent change is pending on this workflow") {
		super(message);
		this.name = "WorkflowNoAgentChangeError";
	}
}

/**
 * What of the workflow is in flight, so that an agent change has to wait for it: a step running or queued
 * on the broker (its judge, its retries, a command step's agent included), a launch under way, a retry
 * waiting for its interval, a Failure recovery. Null when nothing is. A quota wait, a manual review, a
 * paused workflow or Target, a draft and the settled states are not in flight: a change there is applied
 * at once (B2).
 */
export function agentChangeBlocker(workflow: Workflow): string | null {
	if (launchesInFlight.has(workflow.id) || dispatchInFlight(workflow.id)) return "a launch is under way";
	if (workflow.status === "recovering" || getRunningRecovery(workflow.id)) return "a Failure recovery is running";
	const steps = listSteps(workflow.id);
	if (steps.some((step) => step.status === "running" || step.status === "queued")) return "a step is running";
	if (steps.some((step) => retryWaits.has(step.id))) return "a retry is waiting";
	return null;
}

/**
 * Applies `change` to a workflow at rest. The hook takes the agent in one write; the conversation of the old
 * agent ends in one statement; a judge still to run loses the session of the run it grades; a cut run's
 * session (rule H2) is dropped, its continuation starts a new conversation. Throws (WorkflowError) when the hook
 * does not take the change: the conversation and the row are then left as they were (the hook is written in
 * one piece, so it either names the new agent or the old one).
 */
function applyAgentChange(workflow: Workflow, change: AgentChange, log: Logger): AppliedAgentChange {
	const before = hookRuntime(workflow.hookUrl);
	const from = before.harness;
	// The Failure recovery (B5): with an agent of its own its model and effort stay, and its CLI stays too; without one
	// they are those of the request (or null), as the change says.
	const recovery = workflow.recoveryRunner
		? { runner: workflow.recoveryRunner, model: workflow.recoveryModel, effort: workflow.recoveryEffort }
		: { runner: null, model: change.recoveryModel, effort: change.recoveryEffort };
	const written = setWorkflowHookAgent(workflow.hookUrl, { runner: change.runner, model: change.model, effort: change.effort }, recovery);
	const runtime = hookRuntime(workflow.hookUrl);
	if (!written || runtime.harness !== change.runner || runtime.model !== change.model || runtime.effort !== change.effort) {
		throw new WorkflowError("could not write the agent onto the hook");
	}
	// B6: the runs that carry no record were dispatched with the agent this change replaces. They get it written now, so
	// the index of a handoff names the agent that ran each one (handoff.ts), and their conversations are read with it. A
	// step that never ran (pending, never retried) has none; a finished, waiting or retried one has.
	for (const step of listSteps(workflow.id).filter((s) => s.status !== "pending" || s.retryCount > 0 || s.sessionId !== null)) {
		if (step.ranWith !== null) continue;
		if (step.kind === "command" && step.onSuccessTask === null && step.onFailureTask === null) continue;
		const ownAgent = step.kind === "standalone" && (step.standaloneRunner ?? step.standaloneModel ?? step.standaloneEffort) !== null;
		setLegacyRanWith(
			step.id,
			ownAgent
				? {
						runner: step.standaloneRunner ?? from,
						model: step.standaloneModel ?? (step.standaloneRunner ? null : before.model),
						effort: step.standaloneEffort ?? (step.standaloneRunner ? null : before.effort),
					}
				: { runner: from, model: before.model, effort: before.effort },
		);
	}
	// A handoff is due from the old agent when it did work (contract B3): the agent that ran before is the one a handoff
	// names. A step it ran counts whether it has finished or not: a judge still to run ends before the next step launches,
	// and the handoff is read then. An agent that never ran a step owes nothing, so the handoff already due stays due.
	const workedFrom = listSteps(workflow.id).some((step) => step.ranWith?.runner === from);
	endWorkflowConversation(workflow.id, {
		handoffFrom: workedFrom && from ? from : null,
		recoveryModel: recovery.model,
		recoveryEffort: recovery.effort,
	});
	clearHeldJudgeSessions(workflow.id);
	clearInheritedStandaloneSettings(workflow.id);
	clearHeldCutSessions(workflow.id);
	const wait = getActiveQuotaWait(workflow.id);
	if (wait?.replay.cut?.sessionId) {
		setQuotaWaitReplay(wait.id, { ...wait.replay, cut: { ...wait.replay.cut, sessionId: null } });
	}
	writeStatusMd(workflow.id);
	const next = nextPendingStep(workflow.id, heldStepIdsOf(workflow.id));
	log(
		`workflow ${workflow.id} agent changed from ${from ?? "none"} to ${change.runner} ` +
			`(model ${change.model ?? "CLI default"}, effort ${change.effort ?? "CLI default"})`,
	);
	// Reported once, whatever applied the change (contract A1, A2): the workflow's metadata with its new agent, then the
	// change itself. A change that is pending or cancelled reports nothing: this is the only place that sends them.
	reportWorkflowMeta(workflow.id);
	reportEmit("workflow.agent_changed", {
		workflowId: workflow.id,
		data: {
			from,
			to: change.runner,
			model: change.model,
			effort: change.effort,
			step_id: next?.id ?? null,
			step_number: next ? stepNumber(next) : null,
		},
	});
	return {
		workflow: getWorkflow(workflow.id) ?? workflow,
		from,
		to: change.runner,
		model: change.model,
		effort: change.effort,
		stepId: next?.id ?? null,
		stepNumber: next ? stepNumber(next) : null,
	};
}

/**
 * Applies `change` now (the workflow is at rest). A quota wait the workflow holds is then rechecked against
 * the new agent's quota: it resumes its operation once, with the new agent, or becomes an ordinary new wait
 * when that agent is over its own limit (B2).
 */
function applyAgentChangeNow(workflow: Workflow, change: AgentChange, log: Logger, cfg: HubConfig | null): AppliedAgentChange {
	const applied = applyAgentChange(workflow, change, log);
	if (cfg && getActiveQuotaWait(workflow.id)) {
		void recheckQuotaWait(workflow.id, cfg, log, "agent").catch((err: unknown) =>
			log(`workflow ${workflow.id}: its quota wait could not be rechecked for the new agent: ${String(err)}`, "error"),
		);
	}
	return applied;
}

/**
 * Asks for a workflow's agent to become `input` (B1; the route checks the values as the create route does).
 * At rest the change is applied at once (`applied: true`). With work in flight it is stored and applied when
 * that work has ended (`settleAgentChange`), and `applied` is false. A second request replaces the first.
 * The workflow's current agent is refused: its model and effort have their own controls.
 */
export function requestWorkflowAgent(
	workflowId: string,
	input: AgentChangeInput,
	log: Logger = quotaRuntime?.log ?? (() => undefined),
	cfg: HubConfig | null = quotaRuntime?.cfg ?? null,
): AgentChangeAnswer {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (!hookRuntime(workflow.hookUrl).harness) throw new WorkflowError("this workflow's hook is not on this machine");
	// A change that is already at rest goes first, so the refusal below reads the agent the workflow really runs.
	settleAgentChange(workflowId, log, cfg);
	const current = getWorkflow(workflowId) ?? workflow;
	const running = hookRuntime(current.hookUrl).harness;
	if (input.runner === running) {
		throw new WorkflowError(`the workflow already runs ${running}: change its model and effort with their own controls`);
	}
	const change: AgentChange = { ...input, requestedAt: new Date().toISOString() };
	if (agentChangeBlocker(current) === null) {
		const applied = applyAgentChangeNow(current, change, log, cfg);
		return { workflow: applied.workflow, applied: true, change: applied };
	}
	setWorkflowAgentChange(workflowId, change);
	log(`workflow ${workflowId}: the change of agent to ${change.runner} waits for the work in flight to end`);
	return { workflow: getWorkflow(workflowId) ?? current, applied: false, change: null };
}

/**
 * Cancels the workflow's pending agent change (B1): nothing of the workflow changes. Throws
 * `WorkflowNoAgentChangeError` (409 `no_agent_change`) when none is pending.
 */
export function cancelWorkflowAgent(workflowId: string, log: Logger = quotaRuntime?.log ?? (() => undefined)): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (!workflow.agentChange) throw new WorkflowNoAgentChangeError();
	setWorkflowAgentChange(workflowId, null);
	log(`workflow ${workflowId}: the pending change of agent to ${workflow.agentChange.runner} was cancelled`);
	return getWorkflow(workflowId) ?? workflow;
}

/**
 * Applies the workflow's pending agent change if nothing of the workflow is in flight any more (B1): the
 * step that ran has ended, with its judge, its retries and its recovery. Called wherever the workflow may come
 * to rest, and before the engine launches a step. Returns what it applied, or null when nothing was pending
 * or work is still in flight. Never throws: a change the hook refuses stays pending and is logged.
 */
export function settleAgentChange(
	workflowId: string,
	log: Logger = quotaRuntime?.log ?? (() => undefined),
	cfg: HubConfig | null = quotaRuntime?.cfg ?? null,
): AppliedAgentChange | null {
	try {
		const workflow = getWorkflow(workflowId);
		if (!workflow?.agentChange) return null;
		if (agentChangeBlocker(workflow) !== null) return null;
		return applyAgentChangeNow(workflow, workflow.agentChange, log, cfg);
	} catch (err) {
		log(`workflow ${workflowId}: the pending agent change could not be applied: ${String((err as Error).message ?? err)}`, "error");
		return null;
	}
}

/** At boot: applies every pending agent change whose workflow is at rest (a change pending when the hub stopped). Returns how many. */
export function settlePendingAgentChanges(log: Logger, cfg: HubConfig | null = null): number {
	let applied = 0;
	for (const workflow of listWorkflows({ archived: "include" })) {
		if (workflow.agentChange && settleAgentChange(workflow.id, log, cfg)) applied++;
	}
	return applied;
}

// A launch that did not reach the broker is over (deferred by a quota gate, held by a paused Target, or
// called off): the workflow may be at rest now (runner.ts closes the launch's window asynchronously).
setLaunchWindowClosedListener((workflowId) => {
	settleAgentChange(workflowId);
});

export function updateWorkflowDockerMounts(workflowId: string, mounts: string[]): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const runtime = hookRuntime(workflow.hookUrl);
	if (runtime.sandbox?.kind !== "docker") {
		throw new WorkflowError("docker_mounts_only_for_docker_workflows");
	}
	const updated = setWorkflowDockerMounts(workflowId, mounts);
	if (!updated) throw new WorkflowError("unknown workflow");
	syncWorkflowDockerMounts(updated);
	return updated;
}

/**
 * The metadata a `workflow.updated` reports (and its digest is taken over):
 * name, agent, runtime, Failure recovery's model and effort (null = the CLI
 * default; contract row E5), and
 * the Targets milestone it is in with that milestone's Target (both null when
 * it is in none; docs/targets.md, "Reporting"). A Target's planner sits in no
 * milestone, so it reports both null: the snapshot names it.
 */
function workflowReportMeta(workflow: Workflow): Record<string, unknown> {
	const milestone = workflow.milestoneId ? getMilestone(workflow.milestoneId) : null;
	return {
		name: workflow.name,
		agent_name: workflow.agentName,
		...workflowRuntimeMeta(workflow.hookUrl),
		recovery_model: workflow.recoveryModel ?? null,
		recovery_effort: workflow.recoveryEffort ?? null,
		// The agent the Failure recovery runs with (contract A3): null = the workflow's own agent.
		recovery_agent: workflow.recoveryRunner ?? null,
		target_id: milestone?.targetId ?? null,
		milestone_id: milestone?.id ?? null,
	};
}

/** The digest a `workflow.updated` is deduplicated by: its metadata, without a null recovery effort (see `withoutNullEfforts`). */
function metaDigestOf(meta: Record<string, unknown>): string {
	return JSON.stringify(withoutNullEfforts(meta));
}

/**
 * Queues a `workflow.updated` with the workflow's metadata unless it is the
 * one last queued for it (the persisted `reported_meta_digest`), and records
 * it. Shared by the startup announce and by the changes that report on the
 * spot: a workflow put in or taken out of a milestone. A no-op while
 * reporting is off, so the digest stays and a later announce still sends it.
 */
function announceWorkflowMeta(workflow: Workflow, rc: ReportConfig): void {
	const data = workflowReportMeta(workflow);
	const digest = metaDigestOf(data);
	if (getReportedDigests(workflow.id).meta === digest) return;
	reportEmit("workflow.updated", { workflowId: workflow.id, data }, rc);
	setReportedDigests(workflow.id, { meta: digest });
}

/**
 * Reports a workflow's metadata now if it changed (see `announceWorkflowMeta`).
 * Called after its Targets link changes: the milestone route, a Target's
 * deletion (which unlinks its workflows) and a workflow created into a
 * milestone. Never throws.
 */
export function reportWorkflowMeta(workflowId: string): void {
	const rc = loadEffectiveReportConfig();
	if (!rc.enabled) return;
	try {
		const workflow = getWorkflow(workflowId);
		if (workflow) announceWorkflowMeta(workflow, rc);
	} catch {
		// Reporting is best-effort: the next startup announce catches it up.
	}
}

/**
 * The runtime facts the report dashboard shows per workflow: which agent CLI
 * runs the steps and where (host or docker image). Read back from the hook
 * (same source `publicWorkflow` uses) so defaults the hook applied are
 * reported as they ARE, not as the caller passed them.
 */
function workflowRuntimeMeta(hookUrl: string): { agent: string | null; sandbox: string; image: string | null } {
	const runtime = hookRuntime(hookUrl);
	return { agent: runtime.harness, sandbox: runtime.sandbox?.kind ?? "host", image: runtime.sandbox?.image ?? null };
}

/**
 * One-time, silent catch-up for workflows that existed before
 * `reported_meta_digest`/`reported_plan_digest` did (db.ts's migration
 * captures their ids the moment the columns are added). Persists each one's
 * CURRENT digest directly — via `setReportedDigests`, never `reportEmit` —
 * so the very first `announceWorkflows()` after this feature ships does not
 * re-send the operator's entire workflow history to the report server even
 * once. A workflow created after the upgrade was never on that list, so it
 * keeps going through the normal announce/mutation path below, which still
 * announces it for real.
 *
 * `takeLegacyDigestBackfillIds` hands the list back exactly once (it deletes
 * it from `settings` as it reads it), so this is a cheap no-op on every call
 * after the first — safe to run unconditionally at the top of
 * `announceWorkflows`, independent of whether reporting happens to be
 * enabled right now: the point is that these workflows never look freshly
 * updated, whenever reporting eventually does get turned on.
 */
function backfillLegacyReportDigests(): void {
	for (const id of takeLegacyDigestBackfillIds()) {
		try {
			const workflow = getWorkflow(id);
			if (!workflow) continue;
			const metaDigest = metaDigestOf(workflowReportMeta(workflow));
			const plan = planDigest(planPayload(workflow, listSteps(workflow.id)));
			setReportedDigests(id, { meta: metaDigest, plan });
		} catch {
			// Best-effort: a workflow that can't be read/serialized just stays
			// NULL and gets picked up by the normal announce path instead.
		}
	}
}

/**
 * Re-announce every known workflow's metadata (name, agent, sandbox) and plan
 * as `workflow.updated` / `workflow.plan`, but only for a workflow whose
 * CONTENT has actually changed since the last one that was successfully
 * queued for delivery. Called once per daemon start (see daemon.ts): without
 * this check, a hub that has just learned to send a field — or that was
 * offline long enough for the server to drop its history — would otherwise
 * leave every existing workflow un-drawable until someone happened to touch
 * it, and a finished one would never be touched again.
 *
 * Used to unconditionally re-emit everything on every call, because the
 * in-memory `lastPlanDigest` map `reportPlan` dedups against starts empty in a
 * fresh process. That made traffic scale with total workflow history on every
 * restart, and made every old, completed workflow show a bogus fresh
 * "updated" timestamp on the report dashboard forever. The fix is to persist,
 * per workflow, a digest of what was last successfully queued
 * (`reported_meta_digest` in db.ts) and skip the emit when the current
 * metadata serializes to the same digest — a workflow with a NULL digest (never announced,
 * e.g. just created or on a DB that just upgraded) or changed metadata still
 * goes out. The plan half of this gets the same treatment inside `reportPlan`
 * itself, since that's the one function with authority over `lastPlanDigest`.
 *
 * `backfillLegacyReportDigests` runs first: workflows that predate the digest
 * columns altogether are marked as already announced without ever being
 * sent, so even the first post-upgrade announce doesn't flood the report
 * server with the operator's entire history.
 *
 * No-op entirely when reporting is disabled: emit() would no-op anyway, but
 * skipping the loop also means the persisted digests are left untouched, so
 * turning reporting on later still sees every workflow as unannounced rather
 * than silently inheriting stale digests from a prior enabled period.
 */
export function announceWorkflows(): void {
	backfillLegacyReportDigests();
	const rc = loadEffectiveReportConfig();
	if (!rc.enabled) return;
	for (const workflow of listWorkflows()) {
		try {
			announceWorkflowMeta(workflow, rc);
		} catch {
			// Reporting is best-effort: one workflow's metadata failing to build
			// must not stop the rest of the loop from being checked.
		}
		reportPlan(workflow, listSteps(workflow.id));
	}
}

/**
 * Renames a workflow — the label, and only the label.
 *
 * What deliberately does NOT move with it: the awb hook's name, the hook URL,
 * the agent name and the `.md` path, all of which were slugged from the name at
 * creation. They are this workflow's identity on the machine — a live URL bound
 * to a secret, a file the agent may already have been told to read — so renaming
 * is a display change, not a re-registration, and a running workflow can be
 * renamed without disturbing the step in flight. (The hook's prompt template
 * still names the workflow as it was created; it introduces the session, and
 * rewriting it mid-conversation would rename the workflow the agent believes it
 * is working on.)
 *
 * Renaming to exactly what it already says is a no-op rather than an error, so
 * a Save on an unchanged field doesn't bump `updated_at` or rewrite the file.
 */
export function renameWorkflow(workflowId: string, name: string): Workflow {
	const trimmed = name.trim();
	if (!trimmed) throw new WorkflowError("name is required");
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (trimmed === workflow.name) return workflow;
	setWorkflowName(workflowId, trimmed);
	// The progress file leads with `# Workflow: <name>`, so it would otherwise
	// keep announcing the old one until the next step landed.
	writeStatusMd(workflowId);
	const renamed = getWorkflow(workflowId);
	if (!renamed) throw new WorkflowError("workflow disappeared");
	// The dashboard resolves a workflow's display name from the LATEST event
	// that carries one, so this doubles as the rename notification.
	reportEmit("workflow.updated", { workflowId, data: workflowReportMeta(renamed) });
	return renamed;
}

/** What deleting a Target did (the DELETE route's answer). */
export interface RemovedTarget {
	target: Target;
	/** Workflows that were in its milestones; they still exist, unlinked. */
	unlinkedWorkflowIds: string[];
	/** Its planner, archived now (or already archived); null when it had none or it has live work (`hasLiveWork`). */
	archivedPlannerId: string | null;
}

/**
 * Deletes a Target (targets-store.ts `deleteTarget`: its milestones, releases,
 * log and wakes; its workflows unlinked) and archives its planner, telling the
 * archive listener like every other archive. Unlike `isArchivable`, a planner
 * that never started or is paused is archived too: its Target was the only
 * reason it existed. One with live work stays as it is (only no longer a
 * planner), and can be archived by hand once it ends.
 */
export function removeTarget(targetId: string): RemovedTarget {
	const deleted = deleteTarget(targetId);
	let archivedPlannerId: string | null = null;
	const planner = deleted.plannerWorkflowId ? getWorkflow(deleted.plannerWorkflowId) : null;
	if (planner && (planner.archivedAt !== null || !hasLiveWork(planner))) {
		setArchived(planner.id, new Date());
		archivedPlannerId = planner.id;
	}
	return { target: deleted.target, unlinkedWorkflowIds: deleted.unlinkedWorkflowIds, archivedPlannerId };
}

/**
 * Work that archiving would hide or cut short: a run in progress (a step in
 * flight under a paused workflow included), a manual-review gate, a Failure
 * recovery, or a schedule's armed instance (archived workflows refuse to run,
 * so its schedule would silently stop).
 */
function hasLiveWork(workflow: Workflow): boolean {
	if (workflow.scheduleState === "armed") return true;
	if (workflow.status === "running" || workflow.status === "waiting" || workflow.status === "recovering") return true;
	return listSteps(workflow.id).some((s) => s.status === "queued" || s.status === "running" || s.status === "waiting");
}

/**
 * The name a clone of `workflow` is proposed under — what the clone form starts
 * from. The prefix itself lives in db.ts because template import disambiguates
 * a colliding name the same way, and "a copy of that" should read identically
 * wherever it shows up in the UI.
 */
export function cloneName(name: string): string {
	return `${CLONE_NAME_PREFIX}${name}`;
}

/**
 * The working directory an OPERATOR chose for this workflow, as opposed to the
 * per-agent sandbox it fell back to. Null means "none was chosen": the agent
 * works in `~/.target/sandboxes/<its own name>`, a directory that belongs to
 * that agent alone and must never be handed to a second one.
 *
 * This is the difference a clone turns on (see `cloneWorkflow`) and the value
 * the clone form seeds its workdir field from, so it lives here rather than
 * being re-derived by each caller.
 */
export function operatorWorkdir(workdir: string | null, agentName: string): string | null {
	const ownSandbox = path.join(targetDir(), "sandboxes", agentName);
	return workdir && workdir !== ownSandbox ? workdir : null;
}

/** Why a step sits at `queued` — derived on read, not stored. */
export type QueuedReason = "same_workflow_in_flight" | "workdir_lock" | "awaiting_started";

/** The in-flight step holding the workdir lock for a `workdir_lock` queued step. */
export interface QueueBlocker {
	workflowId: string;
	workflowName: string;
	stepId: string;
}

export interface ResolvedQueuedReason {
	queuedReason: QueuedReason;
	queueBlocker?: QueueBlocker;
}

/**
 * Best-effort explanation of why a step is `queued`. Checked in order:
 *
 * 1. Another step in the same workflow is `running` or `queued`.
 * 2. Another workflow on the same awb workdir has a `running` or `queued` step.
 * 3. Otherwise the broker accepted the dispatch and we're waiting for `started`.
 */
export function resolveQueuedReason(step: Step): ResolvedQueuedReason | null {
	if (step.status !== "queued") return null;

	if (
		listSteps(step.workflowId).some(
			(other) => other.id !== step.id && (other.status === "running" || other.status === "queued"),
		)
	) {
		return { queuedReason: "same_workflow_in_flight" };
	}

	const workflow = getWorkflow(step.workflowId);
	if (!workflow) return { queuedReason: "awaiting_started" };

	const workdir = hookRuntime(workflow.hookUrl).workdir;
	if (!workdir) return { queuedReason: "awaiting_started" };

	const normalizedWorkdir = path.resolve(workdir);

	for (const otherWorkflow of listWorkflows()) {
		if (otherWorkflow.id === step.workflowId) continue;
		const otherWorkdir = hookRuntime(otherWorkflow.hookUrl).workdir;
		if (!otherWorkdir || path.resolve(otherWorkdir) !== normalizedWorkdir) continue;

		const blocker = listSteps(otherWorkflow.id).find((s) => s.status === "running" || s.status === "queued");
		if (blocker) {
			return {
				queuedReason: "workdir_lock",
				queueBlocker: {
					workflowId: otherWorkflow.id,
					workflowName: otherWorkflow.name,
					stepId: blocker.id,
				},
			};
		}
	}

	return { queuedReason: "awaiting_started" };
}

/**
 * What a clone may be told to do differently from the workflow it copies —
 * everything the new-workflow form asks for, since the clone dialog IS that
 * form (see CreateWorkflowModal, opened in clone mode).
 *
 * Three-valued on purpose, because "leave it alone" and "make it the default"
 * are different answers and the form can produce either:
 *
 * - **absent** — inherit the source's, which is what an API caller that sends
 *   nothing but a name gets.
 * - **`null`** — explicitly the default: its own sandbox, awb's own permission
 *   mode, claude, host, the default image. This is what clearing the field in
 *   the dialog means, and it's why these aren't plain optionals.
 * - **a value** — use it.
 *
 * Steps and context are deliberately not overridable: copying them is the
 * whole point of a clone.
 */
export interface CloneOverrides {
	name?: string;
	workdir?: string | null;
	permissionMode?: PublishablePermissionMode | null;
	/** Absent inherits the source's model (only while the runner is unchanged); empty/null = CLI default. */
	model?: string | null;
	/** Failure recovery's model, by the same rule as `model`. */
	recoveryModel?: string | null;
	/**
	 * The workflow's reasoning effort, by the same rule as `model`: absent inherits
	 * the source's while the agent is the same (a level belongs to one agent);
	 * empty/null = the CLI default.
	 */
	effort?: string | null;
	/** Failure recovery's reasoning effort, by the same rule. */
	recoveryEffort?: string | null;
	/** Failure recovery's own agent (B5): absent inherits the source's; null = the clone's agent. */
	recoveryRunner?: PublishableRunner | null;
	runner?: PublishableRunner | null;
	sandbox?: PublishableSandbox | null;
	image?: string | null;
	dockerMounts?: string[] | null;
	/**
	 * The Targets milestone the clone joins. Never inherited from the source:
	 * absent or null leaves the clone in no milestone. Scheduled runs are clones
	 * too, and inheriting it would add every run to the milestone.
	 */
	milestoneId?: string | null;
}

/**
 * Copies one attachment onto another owner. Best-effort by design: an image
 * whose file has gone missing (or which the store now refuses) must cost the
 * clone that image, not its steps.
 */
function copyAttachment(attachment: Attachment, workflowId: string, stepId: string | null): void {
	try {
		saveAttachment({
			workflowId,
			stepId,
			field: attachment.field,
			filename: attachment.filename,
			mime: attachment.mime,
			data: fs.readFileSync(attachment.path),
		});
	} catch {
		// Nothing to do about it here, and nothing worth failing the clone over.
	}
}

/**
 * Clones a workflow: a second workflow, with its own agent, that is the
 * original's DEFINITION and none of its history.
 *
 * Copied (what the operator wrote): every task step, in order, with its
 * acceptance criteria, manual-review gate, subagent toggle and retry budget;
 * the conversation context; the images pinned to any of those fields; and the
 * runtime the original runs under (runner, sandbox/image, permission mode),
 * which lives in the awb hook rather than on the row and is read back from it.
 *
 * Not copied (what a RUN produced): status, session id, step results, errors,
 * retry counters, timestamps, compaction markers and the "context injected"
 * flag. Nor the adopted conversation, which is not run state but is just as
 * un-copyable: a session can only be continued by one workflow at a time, and
 * two agents resuming the same transcript would interleave their turns in the
 * operator's own conversation. A clone of a workflow that runs ON a conversation
 * therefore starts a fresh session of its own — the steps come across, the
 * thread doesn't. The clone comes out of `createWorkflow`/`addStep` exactly as a
 * hand-typed workflow does — `draft`, every step `pending` — because it is built
 * through them rather than by duplicating rows. That is the whole reason this
 * is written as a re-creation and not as an `INSERT ... SELECT`: run state has
 * no way in.
 *
 * The clone gets a brand-new agent + hook (its own secret, its own session) from
 * `createWorkflow`. Its workdir is the original's only when that was a directory
 * the operator chose — the work itself, a repo checkout, where a copy that ran
 * anywhere else would be a copy of nothing. A workflow left on the default
 * per-agent sandbox gets its own instead: that directory belongs to the agent
 * whose name it carries, and pointing a second agent at it would put two
 * independent runs in one place.
 *
 * All of that is only the PROPOSAL. `overrides` — what the clone dialog collects
 * on the new-workflow form — replaces any of it field by field, so a clone can
 * be renamed, pointed at another checkout, moved into a container or given
 * different permissions on its way out. What is never overridable is the steps
 * and the context: copying those is what makes this a clone.
 *
 * A clone with less than its source (read-only, or in a container) may leave a
 * standalone step asking for more than its workflow has. Like any other way of
 * creating such a step, that takes `acceptBypassRisk`.
 */
export function cloneWorkflow(
	workflowId: string,
	overrides: CloneOverrides = {},
	consent: { acceptBypassRisk?: boolean } = {},
): Workflow {
	const source = getWorkflow(workflowId);
	if (!source) throw new WorkflowError("unknown workflow");
	const runtime = hookRuntime(source.hookUrl);
	// `pick` is what makes the three-valued override work: an absent key inherits,
	// an explicit null means "the default" (undefined, which createWorkflow reads
	// as an omitted field), and a value wins.
	const pick = <T>(override: T | null | undefined, inherited: T | undefined): T | undefined =>
		override === undefined ? inherited : (override ?? undefined);
	// `harness` is whatever the hook's `spawn:` consumer says; anything this hub
	// wouldn't publish falls back to the default, exactly like an omitted field on
	// the create form.
	const sourceRunner = PUBLISHABLE_RUNNERS.includes(runtime.harness as PublishableRunner)
		? (runtime.harness as PublishableRunner)
		: undefined;
	const workdir = pick(overrides.workdir, operatorWorkdir(runtime.workdir, source.agentName) ?? undefined);
	const runner = pick(overrides.runner, sourceRunner);
	const permissionMode = pick(overrides.permissionMode, runtime.permissionMode ?? undefined);
	const sandbox = pick(overrides.sandbox, runtime.sandbox ? ("docker" as const) : undefined);
	// A model id belongs to one runner: a clone moved to another runner must not
	// carry the source's id into a CLI that has never heard of it.
	const model = pick(overrides.model, runner === (sourceRunner ?? "claude") ? (runtime.model ?? undefined) : undefined);
	// Failure recovery's own agent (B5) is inherited like the other fields. Its model and its effort are ids and
	// levels of ITS agent, so they are kept only while the clone's recovery runs the agent the source's did.
	const recoveryRunner = pick(overrides.recoveryRunner, source.recoveryRunner ?? undefined);
	const sameRecoveryAgent = (recoveryRunner ?? runner ?? "claude") === (source.recoveryRunner ?? sourceRunner ?? "claude");
	// Same for Failure recovery's model: it is an id of the recovery's runner.
	const recoveryModel = pick(overrides.recoveryModel, sameRecoveryAgent ? (source.recoveryModel ?? undefined) : undefined);
	// And for both efforts: a level belongs to one agent (Copilot has levels
	// Claude has not, Cursor none at all), so another agent drops them. The agent
	// is compared as it will run: an empty runner is the default agent, Claude.
	const sameAgent = (runner ?? "claude") === (sourceRunner ?? "claude");
	const effort = pick(overrides.effort, sameAgent ? (runtime.effort ?? undefined) : undefined);
	const recoveryEffort = pick(overrides.recoveryEffort, sameRecoveryAgent ? (source.recoveryEffort ?? undefined) : undefined);
	// The image only means anything to a docker sandbox: a clone moved onto the
	// host must not carry the original's image into a hook that won't use it.
	// A default image belongs to the runner it was derived for: moving the clone to
	// another runner without naming an image must not leave `copilot` running in
	// the claude image (which has no such binary), so the inherited default is
	// dropped and createWorkflow picks the new runner's own.
	const inheritedImage =
		runtime.sandbox?.image === defaultSandboxImage(sourceRunner ?? "claude") && runner !== (sourceRunner ?? "claude")
			? undefined
			: runtime.sandbox?.image;
	const image = sandbox === "docker" ? pick(overrides.image, inheritedImage) : undefined;
	const dockerMounts =
		overrides.dockerMounts === undefined ? source.dockerMounts : overrides.dockerMounts === null ? [] : overrides.dockerMounts;
	// A standalone step's settings in the clone. Its own model and effort, like the
	// workflow's above, do not follow the workflow to another agent.
	const sameRunner = (runner ?? "claude") === (sourceRunner ?? "claude");
	const standaloneFields = (step: Step): StandaloneFields => ({
		standaloneRunner: step.standaloneRunner,
		standaloneModel: step.standaloneRunner !== null || sameRunner ? step.standaloneModel : null,
		standalonePermissionMode: step.standalonePermissionMode,
		standaloneSandbox: step.standaloneSandbox,
		standaloneEffort: step.standaloneRunner !== null || sameRunner ? step.standaloneEffort : null,
	});
	// Before anything is created: a refusal must not leave half a clone behind.
	const cloneRuntime: InheritedRuntime = {
		runner: runner ?? "claude",
		permissionMode: permissionMode ?? null,
		sandbox: sandbox ?? "host",
	};
	for (const step of listSteps(workflowId)) {
		if (step.kind === "standalone") {
			refuseEscalation(standaloneFields(step), cloneRuntime, consent, `step ${step.orderIndex + 1}: `);
		}
	}
	const clone = createWorkflow(overrides.name ?? cloneName(source.name), {
		...(workdir ? { workdir } : {}),
		...(runner ? { runner } : {}),
		...(permissionMode ? { permissionMode } : {}),
		...(model ? { model } : {}),
		...(recoveryRunner ? { recoveryRunner } : {}),
		...(recoveryModel ? { recoveryModel } : {}),
		...(effort ? { effort } : {}),
		...(recoveryEffort ? { recoveryEffort } : {}),
		...(sandbox ? { sandbox } : {}),
		...(image ? { image } : {}),
		...(sandbox === "docker" ? { dockerMounts } : {}),
		conversationContext: source.conversationContext,
		milestoneId: overrides.milestoneId ?? null,
	});
	// The context's images come across before the steps so the hub-owned context
	// step is reconciled once, with everything it delivers already in place — an
	// images-only context has no text for `createWorkflow` to have seen.
	for (const attachment of listFieldAttachments(workflowId, null, "context")) {
		copyAttachment(attachment, clone.id, null);
	}
	reconcileContextStep(clone.id);
	// The attached TCP packs and Resource Sets come across too — with the exact
	// per-tool / per-resource subset the operator picked, not just the pack ids.
	// A clone that dropped them looked like it had worked (same steps, same
	// context, same name) and then failed in a way nothing pointed at: its agent
	// simply never received the tool catalog, because from the hub's side the
	// clone genuinely had no tools attached.
	setWorkflowTcpSelections(clone.id, listWorkflowTcpSelections(workflowId));
	setWorkflowResourceSelections(clone.id, listWorkflowResourceSelections(workflowId));
	// `listSteps` is ordered, and `addStep` appends, so the clone's steps come out
	// in the original's order. The context step is skipped: it is hub-owned and
	// was just re-materialised from the copied context above.
	for (const step of listSteps(workflowId)) {
		if (step.kind === "context") continue;
		const copy = addStep(clone.id, step.description, {
			acceptanceCriteria: step.acceptanceCriteria,
			manualReview: step.manualReview,
			useSubagent: step.useSubagent,
			maxRetries: step.maxRetries,
			retryIntervalSeconds: step.retryIntervalSeconds,
			recoverOnFailure: step.recoverOnFailure,
			maxRecoveries: step.maxRecoveries,
			kind: step.kind,
			pipelineId: step.pipelineId,
			pipelineInputs: step.pipelineInputs,
			onSuccessTask: step.onSuccessTask,
			onFailureTask: step.onFailureTask,
			...standaloneFields(step),
			...consent,
		});
		for (const attachment of listStepAttachments(step.id)) copyAttachment(attachment, clone.id, copy.id);
	}
	writeStatusMd(clone.id);
	// Re-read: `addStep` moved `updated_at` (and nothing else) on since the insert.
	return getWorkflow(clone.id) ?? clone;
}

/**
 * Records the session a run of `step` reported, on whatever the next dispatch
 * reads it from. For every step of the shared conversation that is the workflow
 * (`chainSession`).
 *
 * A standalone step's session belongs to the step, and never reaches the
 * workflow. Its runs are stored on the row by whatever settles them, so all that
 * is left is its judge's: one that RESUMED the step's session may have been
 * handed a new id for it, which the next retry has to follow. One that started
 * fresh, because the run reported no session, is in a conversation of its own
 * that the retry has no business in.
 */
function recordSession(step: Step, sessionId: string | undefined | null): void {
	// A run that gives back no session owes the handoff it carried again (contract B3; db.ts `rearmHandoffRun`).
	if (!sessionId) rearmHandoffRun(step.workflowId, step.id);
	if (step.kind !== "standalone") {
		// A judge in a session of its own (its step's session was ended by an agent change) is not the workflow's
		// conversation: the next step would resume it with no handoff in it. The step keeps the session on its own row.
		if (step.phase === "judge" && step.ownSessionJudge) return;
		chainSession(step.workflowId, sessionId);
		return;
	}
	if (sessionId && step.phase === "judge" && step.sessionId !== null) setStepSession(step.id, sessionId);
}

/**
 * Records a session id onto the workflow (chaining the next dispatch to it)
 * and, the first time a session is established, marks the conversation context
 * as injected — the guard that keeps the preamble from being re-injected on
 * later steps. No-op when there's no session to chain.
 */
function chainSession(workflowId: string, sessionId: string | undefined | null): void {
	if (!sessionId) return;
	setWorkflowSessionId(workflowId, sessionId);
	// The first session establishes the conversation the context preamble was
	// injected into — mark it injected so it's never re-injected on later steps.
	// Only tracked when there IS a context: with an empty context nothing was
	// injected, so the flag stays false (the tracker stays honest / irrelevant).
	const workflow = getWorkflow(workflowId);
	// A context that is only images (no text) was still injected — the preamble
	// was built and the image paths were handed to the agent — so the guard has to
	// close for it too, or the preamble would be re-injected and the UI would keep
	// offering to edit a context the agent is already running under.
	const hasContext =
		!!workflow &&
		(!!workflow.conversationContext || listFieldAttachments(workflowId, null, "context").length > 0);
	if (workflow && hasContext && !workflow.contextInjected) setContextInjected(workflowId, true);
}

// --- the conversation context, as its own step ---------------------------
//
// The workflow's conversation context is background that applies to EVERY step.
// It used to be delivered by prepending it to whatever step happened to be
// dispatched first, which made the background and that step's task arrive as one
// indivisible instruction. It is now delivered as its own step — its own turn on
// the shared session, before any work — materialised as a real row so it reuses
// the entire dispatch/callback/timeout/abort pipeline instead of inventing a
// parallel one.
//
// The row is hub-owned: nobody types it, nobody edits it, and the three
// functions below are the only things that create, refresh or delete it. It sits
// at `CONTEXT_STEP_ORDER_INDEX` (-1) so it sorts first without renumbering any
// step the operator wrote (see that constant in db.ts).

/**
 * What the context step's `description` holds. Normally the context text itself,
 * so the row is self-describing in the UI and the status file. An images-only
 * context (a pinned screenshot and no prose — a legitimate way to use this,
 * mirroring `contextPreamble`'s own images-only case) has no text to show, so it
 * gets a fixed marker instead of an empty description, which `insertStep` would
 * otherwise store as a blank row.
 *
 * Note this string is NOT what the agent receives: the payload is built by
 * `composeStepInput` from `contextPreamble`, off the workflow's live columns.
 * This is the operator-facing label.
 */
const CONTEXT_STEP_IMAGES_ONLY_DESCRIPTION = "Conversation context (attached image(s))";

function contextStepDescription(workflow: Workflow): string {
	const text = workflow.conversationContext?.trim() || "";
	const previous = workflow.previousRunBlock?.trim() || "";
	// A scheduled run's previous-run block rides the context step (see
	// `attachPreviousRun`); the label shows it so the operator can see what the
	// agent was told about the previous run.
	if (previous) return text ? `${text}\n\n${previous}` : previous;
	return text || CONTEXT_STEP_IMAGES_ONLY_DESCRIPTION;
}

/** Whether the workflow has any background at all to deliver — text, images or
 * a scheduled run's previous-run block. */
function workflowHasContext(workflow: Workflow): boolean {
	return (
		!!workflow.conversationContext?.trim() ||
		!!workflow.previousRunBlock?.trim() ||
		listFieldAttachments(workflow.id, null, "context").length > 0
	);
}

/**
 * Creates, refreshes or removes the workflow's context step so it always agrees
 * with the workflow's conversation context. Idempotent — calling it twice, or on
 * every Start, changes nothing the second time. Returns the step, or null when
 * the workflow shouldn't have one.
 *
 * Three rules, in order:
 *
 *  1. **No context → no step.** Any PENDING context step is deleted; one that
 *     already ran is history and stays, because it did happen and its result is
 *     part of the conversation.
 *  2. **Already injected → hands off.** `context_injected` means this
 *     conversation is already operating under the background (that's also why
 *     editing it is frozen). Creating a pending step now would deliver it a
 *     second time; fabricating a `done` one would invent a run that never
 *     happened. This is the rule that makes the change safe for workflows that
 *     were mid-run when it landed — they keep the legacy prepend they already
 *     got, and gain a context step the next time they're restarted (which resets
 *     the flag and starts a fresh conversation anyway).
 *  3. **Otherwise** ensure exactly one pending `kind='context'` row at
 *     `CONTEXT_STEP_ORDER_INDEX`, with its description refreshed from the
 *     current text.
 */
export function reconcileContextStep(workflowId: string): Step | null {
	const workflow = getWorkflow(workflowId);
	if (!workflow) return null;
	const existing = getContextStep(workflowId);
	if (!workflowHasContext(workflow)) {
		if (existing && existing.status === "pending") {
			deleteStep(existing.id);
			return null;
		}
		return existing;
	}
	if (workflow.contextInjected) return existing;
	if (existing) {
		// Only a step that hasn't run yet may be reworded: once it has been
		// dispatched, its description is the label on a turn the agent actually
		// received, and rewriting it would make the UI describe something else.
		const wanted = contextStepDescription(workflow);
		if (existing.status === "pending" && existing.description !== wanted) {
			updateStepDescription(existing.id, wanted);
			return getStep(existing.id);
		}
		return existing;
	}
	return insertStep(workflowId, contextStepDescription(workflow), {
		kind: "context",
		orderIndex: CONTEXT_STEP_ORDER_INDEX,
		// No criterion (nothing to verify: "the agent received it" is what the
		// result callback already proves, and a judge pass would burn a second turn
		// grading a paragraph of prose), no gate (holding a human on the delivery of
		// background text would stall every run for no decision), no retries (there
		// is no judge, so no reject-and-retry cycle exists), and never delegated —
		// see CONTEXT_STEP_SUFFIX in runner.ts.
		acceptanceCriteria: null,
		manualReview: false,
		useSubagent: false,
		maxRetries: 0,
		retryIntervalSeconds: 0,
	});
}

/**
 * Guard for the operator-facing step mutators. The context step is the hub's,
 * not the operator's: editing its text, removing it, re-running it on demand or
 * forcing its status would all desynchronise it from the workflow column it
 * mirrors. Abort is deliberately NOT guarded — a context dispatch that hangs has
 * to be recoverable like any other.
 */
function refuseContextStep(step: Step): void {
	if (step.kind === "context") {
		throw new WorkflowError("the conversation-context step is managed by the hub — edit the workflow's conversation context instead");
	}
}

/**
 * Updates a workflow's conversation context — the preamble injected before
 * the first step of a fresh conversation (see runner.ts). The context is
 * editable only BEFORE it's been injected: once `context_injected` is true
 * the agent is already operating under it, so this throws
 * `context already injected` (the UI locks the field and disables Save, and
 * the PATCH route returns 400). To change an injected context, restart the
 * workflow first — restart resets the flag and starts a fresh conversation.
 * Pass an empty string / null to clear it (while still editable).
 */
export function setConversationContext(workflowId: string, context: string | null): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	// Once the context has been injected into the conversation, it's frozen:
	// the agent is already operating under it, so changing it mid-conversation
	// would be silently inconsistent. To edit it, restart the workflow first
	// (restart resets `context_injected` and starts a fresh conversation).
	if (workflow.contextInjected) throw new WorkflowError("context already injected");
	setWorkflowConversationContext(workflowId, context);
	// Saved text creates (or refreshes) the step that will deliver it; cleared text
	// removes it. Before writeStatusMd, so the status file it writes already shows
	// the step rather than describing a state one save behind.
	reconcileContextStep(workflowId);
	writeStatusMd(workflowId);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

/**
 * Tears down a workflow entirely: its awb hook (so it doesn't linger in
 * hooks.json pointing at a workdir nobody uses anymore), its progress
 * markdown file, its step-results directory, and finally its DB rows. db.ts
 * stays a pure storage layer — this orchestration lives here, not there.
 */
export function removeWorkflow(workflowId: string): void {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	// The planner of a paused Target, or one of its milestone's workflows, stays until the resume (P7).
	refuseRemovalWhilePaused(workflowId);
	// Deleting the armed instance ends its series: it was the only thing that
	// would ever run next. Cancelled through the same path as an explicit
	// cancel so the transition is observed the same way; past instances stay.
	if (workflow.scheduleState === "armed") cancelSchedule(workflowId, { actor: workflow.managedBy });
	// A launch waiting for quota is dropped (reported as cancelled), never launched.
	cancelQuotaWait(workflowId, "the workflow was deleted");
	// What a paused Target held for it can never run either.
	dropHeldOperationsOfWorkflow(workflowId);
	deleteQuotaWaits(workflowId);
	deleteAwbHook(workflow.agentName);
	// Its Failure recovery hook, when it has one (best-effort, like the hook above).
	deleteAwbHook(recoveryHookName(workflow.agentName));
	// And those of its standalone steps.
	deleteStandaloneHooks(workflow.agentName);
	fs.rmSync(workflow.mdPath, { force: true });
	// The agent-facing copies of its results live under ~/.target/steps/<agent
	// name>/ — the hub's own directory, so removing the workflow removes them too.
	// Unlocked first: a later scheduled run may have locked it read-only as its
	// previous-run reference, and entries of a read-only directory can't be
	// removed.
	unlockStepResults(stepResultsDir(workflow.agentName));
	fs.rmSync(stepResultsDir(workflow.agentName), { recursive: true, force: true });
	// Its attached images live in ~/.target/attachments/<id>/ — delete the rows
	// and the directory, or a removed workflow would leak both forever.
	removeWorkflowAttachments(workflowId);
	// Command-step run records and their log files go with the workflow, the same
	// way its attachments do. Done before the workflow row so a crash in between
	// leaves a workflow to retry, not orphaned logs nobody can find.
	deletePipelineRunsForWorkflow(workflowId);
	// Leaving a milestone can end it (its last running workflow gone): the
	// milestone listener wakes the planner then (targets-store.ts `watchMilestones`).
	watchMilestones([workflow.milestoneId], () => deleteWorkflow(workflowId));
	// Declared in the contract from the start and never emitted, which left
	// deleted workflows on the dashboard forever with no way to tell a removed
	// one from an idle one.
	reportEmit("workflow.removed", { workflowId, data: { name: workflow.name } });
	forgetPlanDigest(workflowId);
}

/**
 * Appends a step to the workflow — or, with `afterStepId`, threads one in
 * directly after an existing step instead.
 *
 * The insert-after path exists for the step sitting at its manual-review gate:
 * the human looked at the result, it needs a correction first, and the fix has
 * to run BEFORE whatever came next. Adding it at the end and reordering by hand
 * isn't something the UI can do, so the position is chosen here. The new step is
 * `pending` and selected by default, so the Continue that releases the gate
 * dispatches it as the next step of the run — which is the whole point.
 *
 * Selection, in full: the engine dispatches only selected steps
 * (`nextPendingStep`), and the checkboxes are the operator's statement of what
 * that set is. A step appended WHILE the workflow is mid-run (`running`, or
 * `waiting` at a review gate — both states where the engine can dispatch
 * without a fresh selection being sent) therefore lands UNSELECTED: nobody
 * ticked it, the UI renders its box unchecked, and selected-by-default here was
 * exactly the reported bug — "I added a step while it was running and it
 * executed even though it wasn't selected". The insert-after-the-gate step is
 * the deliberate exception above. In every other status the next
 * Start/Resume/Restart rewrites every flag from the checkboxes anyway
 * (`setStepSelection`), so the historical selected-by-default is kept there for
 * the workflows that never open the selection.
 */
/**
 * The one set of rules a command step must pass, whether it is added, edited,
 * or seeded from a template (docs/pipelines.md, "Where a pipeline runs" and
 * "Loading a pipeline"). Trust is deliberately NOT checked here: an untrusted
 * pipeline may be referenced, and it fails at dispatch instead.
 */
function checkCommandStep(sandboxed: boolean, pipelineId: string | null, inputs: Record<string, string>): Pipeline {
	if (sandboxed) {
		throw new WorkflowError(
			"command steps run on the host only in this version, and this workflow runs in a docker sandbox; use an agent step here",
		);
	}
	if (!pipelineId) throw new WorkflowError("a command step needs a pipeline");
	const pipeline = getPipeline(pipelineId);
	if (!pipeline) throw new WorkflowError(`unknown pipeline "${pipelineId}"`);
	if (pipeline.revoked) throw new WorkflowError(`pipeline "${pipeline.name}" is revoked and cannot be used`);
	const spec = pipelineSpec(pipeline);
	if (!spec) throw new WorkflowError(`pipeline "${pipeline.name}" does not validate`);
	const problems = pipelineInputProblems(spec, inputs);
	if (problems.length > 0) throw new WorkflowError(`invalid inputs for pipeline "${pipeline.name}": ${problems.join("; ")}`);
	return pipeline;
}

/** A command step's description when the operator gave none: it names the pipeline, so every list still reads. */
function commandStepDescription(pipeline: Pipeline): string {
	return `Run pipeline "${pipeline.name}"`;
}

/**
 * A command step runs without an agent, so it has no subagent and no judge. An
 * explicit request for either is refused rather than silently dropped; an
 * omitted one is simply the command default.
 */
function refuseAgentOnlySettings(options: { useSubagent?: boolean; acceptanceCriteria?: string | null }): void {
	if (options.useSubagent === true) {
		throw new WorkflowError("a command step runs without a subagent: useSubagent must be false");
	}
	if (options.acceptanceCriteria != null && options.acceptanceCriteria.trim() !== "") {
		throw new WorkflowError("a command step has no judge: acceptanceCriteria must be empty");
	}
}

/** Branch agents belong to a command step; an agent step asking for one is refused rather than silently dropped. */
function refuseBranchTasks(options: { onSuccessTask?: string | null; onFailureTask?: string | null }): void {
	const set = (value: string | null | undefined): boolean => value != null && value.trim() !== "";
	if (set(options.onSuccessTask) || set(options.onFailureTask)) {
		throw new WorkflowError("only a command step has on-success and on-failure agents");
	}
}

const STANDALONE_FIELDS = [
	"standaloneRunner",
	"standaloneModel",
	"standalonePermissionMode",
	"standaloneSandbox",
	"standaloneEffort",
] as const;

/** A standalone step is an agent step without a subagent; a setting of another kind is refused rather than silently dropped. */
function refuseNonStandaloneSettings(options: {
	useSubagent?: boolean;
	pipelineId?: string | null;
	pipelineInputs?: Record<string, string> | null;
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
}): void {
	if (options.useSubagent === true) {
		throw new WorkflowError("a standalone step runs without a subagent: useSubagent must be false");
	}
	if (options.pipelineId != null || options.pipelineInputs != null) {
		throw new WorkflowError("only a command step has a pipeline");
	}
	refuseBranchTasks(options);
}

/** And the other way round: only a standalone step has its own agent, model, permission mode, sandbox and effort. */
function refuseStandaloneFields(options: Partial<StandaloneFields>): void {
	for (const field of STANDALONE_FIELDS) {
		if (options[field] != null) throw new WorkflowError(`only a standalone step has ${field}`);
	}
}

/** A standalone step's settings after `options`: omitted = `current`'s value, null or blank = inherited. */
function nextStandaloneFields(options: Partial<StandaloneFields>, current?: StandaloneFields): StandaloneFields {
	const pick = (field: (typeof STANDALONE_FIELDS)[number]): string | null => {
		const value = options[field];
		return value === undefined ? (current?.[field] ?? null) : value?.trim() || null;
	};
	return {
		standaloneRunner: pick("standaloneRunner"),
		standaloneModel: pick("standaloneModel"),
		standalonePermissionMode: pick("standalonePermissionMode"),
		standaloneSandbox: pick("standaloneSandbox"),
		standaloneEffort: pick("standaloneEffort"),
	};
}

/** Who is creating or editing a step, and whether they accepted what it asks for. */
interface StepConsent {
	actor?: StepActor;
	acceptBypassRisk?: boolean;
}

/**
 * Whether this caller can never be given what only the operator of this machine
 * may allow. A Failure recovery works unattended, so its yes would be nobody's;
 * target-server's would be somebody's who is not here.
 */
function cannotConsent(consent: StepConsent): boolean {
	return consent.actor === "recovery" || consent.actor === "server";
}

/**
 * Refuses a standalone step that asks for more than its workflow has, unless
 * the operator said yes to it.
 */
function refuseEscalation(fields: StandaloneFields, from: InheritedRuntime, consent: StepConsent, prefix = ""): void {
	const asks = standaloneEscalation(fields, from);
	if (!asks) return;
	if (cannotConsent(consent)) {
		throw new WorkflowEscalationError(`${prefix}${asks}. Only the operator may create or edit a step like that.`);
	}
	if (consent.acceptBypassRisk !== true) {
		throw new WorkflowEscalationError(`${prefix}${asks}. Send acceptBypassRisk: true to confirm you want that.`);
	}
}

/** The rules every standalone step passes, however it is created or edited. What has to ask the machine is `checkStandaloneSettings`. */
function checkStandaloneStep(workflow: Workflow, fields: StandaloneFields, consent: StepConsent): void {
	const invalid = standaloneValueProblem(fields);
	if (invalid) throw new WorkflowError(invalid);
	const from = inheritedRuntime(workflow);
	if (!from) throw new WorkflowError(NOT_ON_THIS_MACHINE);
	refuseEscalation(fields, from, consent);
}

/**
 * Refuses a standalone step that could not run on this machine: an agent that
 * is not installed, a model that is not enabled, no docker. `addStep` and
 * `editStep` cannot ask (they are synchronous, and it takes a probe), so
 * whatever takes the settings of a step from outside awaits this first, with
 * the options it is about to call them with. A no-op for any other kind, and
 * for an edit that leaves the kind and the settings as they are.
 */
export async function checkStandaloneSettings(
	workflowId: string,
	options: { kind?: StepKind } & Partial<StandaloneFields>,
	stepId?: string,
): Promise<void> {
	const step = stepId ? getStep(stepId) : null;
	const workflow = getWorkflow(workflowId);
	// An id that leads nowhere is for addStep and editStep to refuse.
	if (!workflow || (stepId && step?.workflowId !== workflowId)) return;
	if ((options.kind ?? step?.kind) !== "standalone") return;
	const fields = nextStandaloneFields(options, step ?? undefined);
	if (step?.kind === "standalone" && STANDALONE_FIELDS.every((field) => fields[field] === step[field])) return;
	const from = inheritedRuntime(workflow);
	const problem = from ? await standaloneSettingsProblem(fields, from) : NOT_ON_THIS_MACHINE;
	if (problem) throw new WorkflowError(problem);
}

/** Removes a standalone step's own hook, when the step goes away or stops being one. Best-effort. */
function removeStandaloneHook(workflowId: string, stepId: string): void {
	const workflow = getWorkflow(workflowId);
	if (workflow) deleteAwbHook(standaloneHookName(workflow.agentName, stepId));
}

/** What has to be known about a step list before it is added to a workflow, to tell whether it can be. */
type StepToAdd = Pick<TemplateStep, "description"> &
	Partial<Pick<TemplateStep, "kind" | "pipelineId" | "pipelineInputs"> & StandaloneFields>;

/**
 * Checks a list of steps before the first one is added, so one that cannot be
 * fails the whole list, with the step named, instead of leaving a half-seeded
 * workflow behind. `from` is what the workflow they are going into has, which
 * may not exist yet; null = its hook is not on this machine. `label` is what
 * the messages call a step.
 */
export async function assertStepsCanBeAdded(
	steps: StepToAdd[],
	from: InheritedRuntime | null,
	consent: StepConsent,
	label = "template step",
): Promise<void> {
	for (const step of steps) {
		if (step.kind !== undefined && !isStepKind(step.kind)) {
			throw new WorkflowError(`${label} "${step.description}": ${unknownStepKind(step.kind)}`);
		}
	}
	assertCommandSteps(steps, from?.sandbox === "docker", label);
	await assertStandaloneSteps(steps, from, consent, label);
}

/** The command steps: their pipeline has to be here and take their inputs. */
function assertCommandSteps(steps: StepToAdd[], sandboxed: boolean, label: string): void {
	for (const step of steps) {
		if (step.kind !== "command") continue;
		try {
			checkCommandStep(sandboxed, step.pipelineId ?? null, step.pipelineInputs ?? {});
		} catch (err) {
			if (!(err instanceof WorkflowError)) throw err;
			throw new WorkflowError(`${label} "${step.description.trim() || "command step"}": ${err.message}`);
		}
	}
}

/** The standalone steps: they have to be able to run on this machine, and not ask for more than was agreed to. */
async function assertStandaloneSteps(
	steps: StepToAdd[],
	from: InheritedRuntime | null,
	consent: StepConsent,
	label: string,
): Promise<void> {
	for (const step of steps) {
		if (step.kind !== "standalone") continue;
		const prefix = `${label} "${step.description}": `;
		const fields = nextStandaloneFields(step);
		const problem = from ? await standaloneSettingsProblem(fields, from) : NOT_ON_THIS_MACHINE;
		if (!from || problem) throw new WorkflowError(`${prefix}${problem}`);
		refuseEscalation(fields, from, consent, prefix);
	}
}

/** What `addStep` takes to seed a step from a template's. */
export function templateStepOptions(step: TemplateStep): NonNullable<Parameters<typeof addStep>[2]> {
	return {
		acceptanceCriteria: step.acceptanceCriteria,
		manualReview: step.manualReview,
		useSubagent: step.useSubagent,
		maxRetries: step.maxRetries,
		retryIntervalSeconds: step.retryIntervalSeconds,
		recoverOnFailure: step.recoverOnFailure,
		maxRecoveries: step.maxRecoveries,
		templateNotes: step.notes,
		kind: step.kind,
		pipelineId: step.pipelineId,
		pipelineInputs: step.pipelineInputs,
		onSuccessTask: step.onSuccessTask ?? null,
		onFailureTask: step.onFailureTask ?? null,
		...(step.kind === "standalone" ? nextStandaloneFields(step) : {}),
	};
}

/** `maxRecoveries` must be an integer ≥ 0 when given. */
function assertMaxRecoveries(value: number | undefined): void {
	if (value === undefined) return;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new WorkflowError("maxRecoveries must be an integer ≥ 0");
	}
}

export function addStep(
	workflowId: string,
	description: string,
	options: {
		acceptanceCriteria?: string | null;
		manualReview?: boolean;
		/** Delegate this step to a subagent. Omitted = true, the default behaviour (see runner.ts). */
		useSubagent?: boolean;
		maxRetries?: number;
		retryIntervalSeconds?: number;
		/** Insert directly after this step instead of appending at the end. */
		afterStepId?: string | null;
		/** Sticky notes copied from a template step when seeding. */
		templateNotes?: TemplateStepNote[];
		/** `command` or `standalone` (see `StepKind`); omitted = an agent step. */
		kind?: StepKind;
		/** Required for a command step: the pipeline it runs. */
		pipelineId?: string | null;
		/** A command step's input values. Checked against the pipeline's declared inputs. */
		pipelineInputs?: Record<string, string> | null;
		/** A command step's on-success agent task (docs/pipelines.md, "Branch agents"). */
		onSuccessTask?: string | null;
		/** A command step's on-failure agent task. */
		onFailureTask?: string | null;
		/** Failure recovery toggle ("Recover on failure"). Omitted = off. */
		recoverOnFailure?: boolean;
		/** Failure recovery budget (integer ≥ 0). Omitted = 1. */
		maxRecoveries?: number;
		/** Who adds it: while a recovery runs, only the recovery may. */
		actor?: StepActor;
		/** The operator's yes to a standalone step that asks for more than its workflow has. */
		acceptBypassRisk?: boolean;
		// Plus a standalone step's own settings: omitted or null = inherited.
	} & Partial<StandaloneFields> = {},
): Step {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseRecovering(workflow, options.actor);
	assertMaxRecoveries(options.maxRecoveries);
	const kind: StepKind = options.kind ?? "task";
	if (kind === "context") throw new WorkflowError("the context step is hub-owned");
	if (!isStepKind(kind)) throw new WorkflowError(unknownStepKind(kind));
	let trimmed = description.trim();
	if (kind === "command") {
		refuseAgentOnlySettings(options);
		const pipeline = checkCommandStep(
			hookRuntime(workflow.hookUrl).sandbox?.kind === "docker",
			options.pipelineId ?? null,
			options.pipelineInputs ?? {},
		);
		if (!trimmed) trimmed = commandStepDescription(pipeline);
	} else if (!trimmed) {
		throw new WorkflowError("description is required");
	} else if (kind === "standalone") {
		refuseNonStandaloneSettings(options);
	} else {
		refuseBranchTasks(options);
	}
	const standalone = kind === "standalone" ? nextStandaloneFields(options) : null;
	if (standalone) checkStandaloneStep(workflow, standalone, options);
	else refuseStandaloneFields(options);
	// The anchor is resolved (and checked to belong to THIS workflow) here rather
	// than in db.ts, which doesn't validate ownership — otherwise a step id from
	// another workflow would silently renumber this one's steps.
	let afterOrderIndex: number | null = null;
	if (options.afterStepId) {
		const anchor = getStep(options.afterStepId);
		if (!anchor || anchor.workflowId !== workflowId) throw new WorkflowError("unknown step");
		// Anchoring on the context step would compute -1 + 1 = 0 and shift every
		// task step down a slot — precisely the renumbering (and the orphaned
		// `<NN>-<slug>.md` files that come with it) that pinning it at -1 exists to
		// prevent. "After the background" is "at the front", which is what omitting
		// the anchor already means.
		refuseContextStep(anchor);
		afterOrderIndex = anchor.orderIndex;
	}
	// See the docblock: a mid-run append is nobody's selection; the
	// insert-after-the-gate step is the one deliberate exception.
	const selected =
		afterOrderIndex != null
			? true
			: workflow.status !== "running" && workflow.status !== "waiting" && workflow.status !== "quota_wait";
	const step = insertStep(workflowId, trimmed, {
		acceptanceCriteria: options.acceptanceCriteria ?? null,
		manualReview: options.manualReview === true,
		useSubagent: options.useSubagent !== false,
		maxRetries: options.maxRetries ?? 0,
		retryIntervalSeconds: options.retryIntervalSeconds ?? 0,
		afterOrderIndex,
		selected,
		kind,
		pipelineId: kind === "command" ? (options.pipelineId ?? null) : null,
		pipelineInputs: kind === "command" ? (options.pipelineInputs ?? {}) : null,
		onSuccessTask: kind === "command" ? (options.onSuccessTask ?? null) : null,
		onFailureTask: kind === "command" ? (options.onFailureTask ?? null) : null,
		...(standalone ? { standalone } : {}),
		recoverOnFailure: options.recoverOnFailure === true,
		maxRecoveries: options.maxRecoveries ?? 1,
	});
	// Report the step list itself — lifecycle events alone can't reconstruct
	// what was PLANNED (a pending step emits nothing until it runs). Task steps
	// only: addStep never creates the hub-owned context step, mirroring
	// reportStepEvent's kind !== "task" guard.
	reportEmit("step.added", {
		workflowId,
		data: {
			step_id: step.id,
			order_index: step.orderIndex,
			description: trimmed.slice(0, 300),
			manual_review: step.manualReview === true,
			has_acceptance_criteria: !!step.acceptanceCriteria,
		},
	});
	if (options.templateNotes?.length) {
		copyTemplateNotesToStep(step.id, workflowId, options.templateNotes);
	}
	// A workflow that had already reached a terminal state gets a fresh
	// pending step here — back to draft so the badge/progress stay honest and
	// "Start" dispatches just the new step, instead of leaving it stuck
	// "completed"/"failed" forever (advance() only ever runs while `running`).
	// The report server derives workflow status from events, so this transition
	// has to reach it or it keeps showing the old terminal badge while the hub
	// already considers the workflow reopened. `setWorkflowStatus` reports it.
	if (workflow.status === "completed" || workflow.status === "failed") {
		setWorkflowStatus(workflowId, "draft");
	}
	writeStatusMd(workflowId);
	return step;
}

export function editStep(
	workflowId: string,
	stepId: string,
	description: string,
	options: {
		acceptanceCriteria?: string | null;
		manualReview?: boolean;
		useSubagent?: boolean;
		maxRetries?: number;
		retryIntervalSeconds?: number;
		/** Switch the step's kind. Allowed only while the step is pending. */
		kind?: StepKind;
		pipelineId?: string | null;
		pipelineInputs?: Record<string, string> | null;
		/** A command step's on-success agent task. Omitted = unchanged; null or blank = none. */
		onSuccessTask?: string | null;
		/** A command step's on-failure agent task. Omitted = unchanged; null or blank = none. */
		onFailureTask?: string | null;
		/** Failure recovery toggle. Omitted = unchanged. */
		recoverOnFailure?: boolean;
		/** Failure recovery budget (integer ≥ 0). Omitted = unchanged. */
		maxRecoveries?: number;
		/** Who edits it: while a recovery runs, only the recovery may. */
		actor?: StepActor;
		/** The operator's yes to a standalone step that, once edited, asks for more than its workflow has. */
		acceptBypassRisk?: boolean;
		// Plus a standalone step's own settings: omitted = unchanged, null = inherited.
	} & Partial<StandaloneFields> = {},
): Step {
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	refuseContextStep(step);
	refuseRecovering(getWorkflow(workflowId), options.actor);
	assertMaxRecoveries(options.maxRecoveries);
	if (step.status === "running" || step.status === "queued") throw new WorkflowError("cannot edit a step while its job is running");
	// A step held at its gate has already produced the result the human is
	// reviewing — editing the task under them (or switching the gate off from
	// beneath the hold) would make that review meaningless. Continue it first.
	if (step.status === "waiting") throw new WorkflowError("cannot edit a step while it waits for its manual review");
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");

	const nextKind: StepKind = options.kind ?? step.kind;
	if (nextKind === "context") throw new WorkflowError("the context step is hub-owned");
	if (!isStepKind(nextKind)) throw new WorkflowError(unknownStepKind(nextKind));
	const kindChanges = nextKind !== step.kind;
	if (kindChanges && step.status !== "pending") {
		throw new WorkflowError("a step can change its kind only while it is pending");
	}
	const command = nextKind === "command";
	const standalone = nextKind === "standalone";
	const pipelineId = command ? (options.pipelineId !== undefined ? options.pipelineId : step.pipelineId) : null;
	const inputs = command ? (options.pipelineInputs !== undefined ? (options.pipelineInputs ?? {}) : (step.pipelineInputs ?? {})) : null;

	let trimmed = description.trim();
	if (command) {
		refuseAgentOnlySettings(options);
		const pipeline = checkCommandStep(hookRuntime(workflow.hookUrl).sandbox?.kind === "docker", pipelineId, inputs ?? {});
		if (!trimmed) trimmed = commandStepDescription(pipeline);
	} else if (!trimmed) {
		throw new WorkflowError("description is required");
	} else if (standalone) {
		refuseNonStandaloneSettings(options);
	} else {
		refuseBranchTasks(options);
	}
	if (!standalone) refuseStandaloneFields(options);
	const standaloneFields = standalone ? nextStandaloneFields(options, step) : null;
	// What a recovery or target-server may not create they may not touch either:
	// new text alone would run with privileges the operator gave to another one.
	if (step.kind === "standalone" && cannotConsent(options)) checkStandaloneStep(workflow, step, options);
	if (standaloneFields) checkStandaloneStep(workflow, standaloneFields, options);
	const standaloneChanges =
		standaloneFields !== null && STANDALONE_FIELDS.some((field) => standaloneFields[field] !== step[field]);

	updateStepDescription(stepId, trimmed);
	if (kindChanges || command) updateStepKind(stepId, nextKind, pipelineId, inputs);
	if (command && (options.onSuccessTask !== undefined || options.onFailureTask !== undefined)) {
		updateStepBranchTasks(stepId, {
			onSuccessTask: options.onSuccessTask !== undefined ? options.onSuccessTask : step.onSuccessTask,
			onFailureTask: options.onFailureTask !== undefined ? options.onFailureTask : step.onFailureTask,
		});
	}
	if (standaloneFields && standaloneChanges) updateStepStandalone(stepId, standaloneFields);
	// A session belongs to the agent and the setup it was started with: one that
	// changes starts over, instead of having its next judge or retry resume a
	// conversation another CLI wrote.
	if (standaloneChanges || (kindChanges && (standalone || step.kind === "standalone"))) setStepSession(stepId, null);
	if (step.kind === "standalone" && !standalone) removeStandaloneHook(workflowId, stepId);

	// Only touch the verification config when the caller actually sent fields — a
	// plain description edit shouldn't silently wipe an existing criterion (or
	// clear the manual-review gate). A step switched back to an agent gets the
	// agent defaults unless the caller said otherwise: a subagent, and no criterion.
	// A criterion is only missing when it was a command step, which has none.
	const switchedToAgent = kindChanges && !command;
	const wasCommand = kindChanges && step.kind === "command";
	if (
		kindChanges ||
		options.acceptanceCriteria !== undefined ||
		options.manualReview !== undefined ||
		options.useSubagent !== undefined ||
		options.maxRetries !== undefined ||
		options.retryIntervalSeconds !== undefined
	) {
		updateStepConfig(stepId, {
			acceptanceCriteria: command ? null : (options.acceptanceCriteria ?? (wasCommand ? null : step.acceptanceCriteria)),
			manualReview: options.manualReview ?? step.manualReview,
			useSubagent: command || standalone ? false : (options.useSubagent ?? (switchedToAgent ? true : step.useSubagent)),
			maxRetries: options.maxRetries ?? step.maxRetries,
			retryIntervalSeconds: options.retryIntervalSeconds ?? step.retryIntervalSeconds,
		});
	}
	// Only the fields the caller sent: an edit that omits them keeps the stored values.
	if (options.recoverOnFailure !== undefined || options.maxRecoveries !== undefined) {
		updateStepRecoveryConfig(stepId, { recoverOnFailure: options.recoverOnFailure, maxRecoveries: options.maxRecoveries });
	}
	// The launch a quota wait held was for the step as it was: the wait goes and
	// the engine continues as after Resume (contract row G6) — from the deferred
	// judge or branch phase when the edit left the completed work valid.
	{
		const edited = getStep(stepId);
		dropQuotaWaitOfChangedStep(workflowId, stepId, "its step was edited", {
			keepPhase: edited !== null && sameStepWork(step, edited),
		});
	}
	writeStatusMd(workflowId);
	const updated = getStep(stepId);
	if (!updated) throw new WorkflowError("step disappeared");
	return updated;
}

export function removeStep(workflowId: string, stepId: string, options: { actor?: StepActor } = {}): void {
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	refuseRecovering(getWorkflow(workflowId), options.actor);
	// The context step is removed by clearing the workflow's conversation context,
	// which is the thing it mirrors — deleting the row directly would leave a
	// context that says it will be delivered and nothing to deliver it.
	refuseContextStep(step);
	if (step.status !== "pending") throw new WorkflowError("only a pending step can be removed");
	// The step's own attached images go with it (the workflow's context ones stay).
	removeStepAttachments(stepId);
	if (step.kind === "standalone") removeStandaloneHook(workflowId, stepId);
	// What was held for a deleted step can never run.
	dropHeldOperationsOfStep(stepId);
	deleteStep(stepId);
	// A removed step's deferred launch can never run.
	dropQuotaWaitOfChangedStep(workflowId, stepId, "its step was removed");
	reconcileStatus(workflowId);
	writeStatusMd(workflowId);
}

/** Which way a step is moved by `moveStep`: earlier in the run, or later. */
export type StepMoveDirection = "up" | "down";

/**
 * Moves a step one place earlier (`up`) or later (`down`) in the workflow.
 *
 * A step used to land wherever it was created — appended at the end, or (from a
 * manual-review gate) directly after the step being reviewed — and nothing could
 * change its mind afterwards. This is the "actually, that runs before this one"
 * edit, done as a SWAP with the neighbouring step rather than a drag-and-drop
 * reorder: one press, one place, and the number in the row is the whole
 * feedback.
 *
 * Two rules, both about not rewriting history:
 *
 * - Only a `pending` step moves, and only past another `pending` one. A step
 *   that has already run owns its position in the record — its result was
 *   written to `steps/<agent name>/<NN>-<slug>.md` under the index it had, and the
 *   sequential run reached it in that order — so renumbering it would make the
 *   list disagree with what happened. In practice this is also exactly the
 *   restriction that matters: only work that hasn't run yet can still be
 *   reordered in any meaningful sense.
 * - The context step is not in the ordering at all (it's pinned at
 *   `CONTEXT_STEP_ORDER_INDEX`, before everything), so it neither moves nor is
 *   moved past. Only `task` steps are considered as neighbours.
 */
export function moveStep(
	workflowId: string,
	stepId: string,
	direction: StepMoveDirection,
	options: { actor?: StepActor } = {},
): Step {
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	refuseRecovering(getWorkflow(workflowId), options.actor);
	refuseContextStep(step);
	if (step.status !== "pending") throw new WorkflowError("only a pending step can be moved");
	const tasks = listSteps(workflowId).filter((s) => s.kind !== "context");
	const at = tasks.findIndex((s) => s.id === stepId);
	const neighbour = tasks[direction === "up" ? at - 1 : at + 1];
	if (!neighbour) {
		throw new WorkflowError(direction === "up" ? "this step is already first" : "this step is already last");
	}
	if (neighbour.status !== "pending") {
		throw new WorkflowError(
			`cannot move this step past a step that is ${neighbour.status} — only pending steps can be reordered`,
		);
	}
	swapStepOrder(step.id, neighbour.id);
	writeStatusMd(workflowId);
	const moved = getStep(stepId);
	if (!moved) throw new WorkflowError("step disappeared");
	return moved;
}

// --- the "workflow finished" notification -------------------------------
//
// When a workflow's last step lands and it becomes `completed`, the user gets a
// Slack DM naming the workflow and quoting the result it ended on — the point
// being that they don't have to keep the UI open to find out.
//
// The hazard this section exists to solve is DUPLICATE delivery, not delivery.
// A workflow sits `completed` forever, and the UI polls the hub every ~2s
// through read paths that call `expireStale` → `healSettledStatuses` →
// `reconcileStatus`. A hook that asked "is this workflow completed?" would
// therefore answer yes on every poll and DM the user every two seconds, for as
// long as the workflow exists. So the trigger is not the STATE, it's the
// TRANSITION, and the transition is claimed once in the database
// (`claimWorkflowCompletionNotice`) rather than remembered in this process —
// otherwise a hub restart would re-announce every workflow that finished before
// it went down.
//
// There are exactly two places a workflow's status becomes `completed`:
// `advance()` (the engine reaching the end of the run, which is also what
// `continueStep` triggers when it releases the last gated step) and
// `reconcileStatus()` (the read-path heal, and the ▶-run settle that goes
// through it). Both call in here; the claim is what makes "both" safe.

/** How much of the last step's result the chat message carries. Longer than the .md's inline preview would be unreadable in a DM; shorter would stop being an answer. */
const COMPLETION_RESULT_CHARS = 600;

/**
 * Best-effort "this workflow finished" notification. Must be called at the
 * moment a workflow's status BECOMES `completed`, and it is safe to call it
 * more often than that: the first call after each completion wins the claim and
 * every other one returns having done nothing.
 *
 * Purely advisory, exactly like the manual-review notification: the workflow is
 * already `completed` before this runs, `sendWorkflowCompletedNotification`
 * never throws, and all five outcomes (notifications off, no username, no Slack
 * MCP, sent, send failed) are only logged. The workflow's state must never
 * depend on a message getting out.
 *
 * Note the claim happens BEFORE the first `await`, so a caller that can only
 * fire-and-forget this (the synchronous `reconcileStatus`) still gets the
 * once-only guarantee at the instant of the transition.
 */
async function notifyWorkflowCompleted(workflowId: string, log?: Logger): Promise<void> {
	if (!claimWorkflowCompletionNotice(workflowId)) return;
	const workflow = getWorkflow(workflowId);
	if (!workflow) return;
	// Task steps only: the hub-owned context step is not work the operator asked
	// for, so counting it would inflate "N steps" in the DM by one. (`at(-1)` was
	// already safe — the context step sorts to the FRONT — but the count was not.)
	const steps = listSteps(workflowId).filter((s) => s.kind !== "context");
	// The workflow's "result" is the last step's — it's the one whose output the
	// run ended on, and every earlier step's result is already folded into it by
	// the shared session. A completed workflow with no steps at all (starting an
	// empty draft) has neither, and the message says so rather than lying.
	const last = steps.at(-1);
	const outcome = await sendWorkflowCompletedNotification({
		workflowName: workflow.name,
		stepCount: steps.length,
		lastStepDescription: last?.description ?? "",
		result: truncateText(last?.result ?? "", COMPLETION_RESULT_CHARS),
	});
	log?.(
		outcome.sent
			? `workflow-completed notification sent for workflow ${workflowId}`
			: `workflow-completed notification not sent for workflow ${workflowId} (${describeSkip(outcome)})`,
	);
}

/**
 * Derives a non-`running` workflow's status from the CURRENT state of its
 * steps: every step `done` → `completed`, any step still `failed` → `failed`,
 * anything left to run → back to `draft` so "Start" picks up where it left off.
 * Steps change outside `advance()` (on-demand ▶ runs deliberately don't touch
 * workflow status, and removing a step doesn't either), so this is the one
 * place that reconciles it after the fact instead of duplicating the check at
 * every call site. Nothing here is sticky: re-running a step that had failed
 * until it succeeds clears the workflow's `failed` badge, since only the last
 * attempt of each step counts. A `running` workflow is normally `advance()`'s
 * own job — but a workflow can be left `running` with its engine permanently
 * idle: no step in flight and no pending step left at all (e.g. the pending
 * steps were removed after the others finished). No callback will ever arrive
 * to settle that, so it IS reconciled here instead of sitting stuck at 100%
 * `running` forever. A `running` workflow is also reconciled when its engine
 * is permanently idle with only UNSELECTED pending steps left — rows written by
 * the pre-2026 engine (which never settled a drained selection), or a ▶ run's
 * settle on a `running` workflow (manual runs never advance). Selected pending
 * work is left strictly alone because it may be in `advance()`'s async dispatch
 * window: the workflow is marked running before the broker response marks the
 * step queued. A live retry wait is likewise left alone. In the normal engine
 * flow the drain is settled by
 * `advance()` itself the moment the in-flight callback arrives; this heal is
 * the backstop for rows that callback never came for. Never downgrades a
 * deliberate `paused` to `draft`. Returns whether it actually changed the
 * status, so read-path callers know to rewrite the .md.
 */
function reconcileStatus(workflowId: string, log?: Logger): boolean {
	const workflow = getWorkflow(workflowId);
	if (!workflow) return false;
	if (reconcileKeepsStatus(workflow)) return false;
	if (workflow.status === "running") {
		const steps = listSteps(workflowId);
		// A step in flight — its callback will settle things; hands off.
		if (steps.some((s) => s.status === "running" || s.status === "queued")) return false;
		// A pending step that has consumed retries is mid-retry-wait: its
		// re-dispatch is already scheduled outside advance(), so the engine is
		// about to act — hands off. Any OTHER pending step with nothing in
		// flight may be in advance()'s dispatch window. If it is selected, the
		// engine still owns it and the read path must not settle the workflow.
		if (steps.some((s) => s.status === "pending" && s.retryCount > 0)) return false;
		if (nextPendingStep(workflowId, heldStepIdsOf(workflowId))) return false;
	}
	const derived = settledStatus(workflow.status, stepProgress(workflowId));
	if (derived === null) return false;
	setWorkflowStatus(workflowId, derived);
	log?.(`workflow ${workflowId} ${derived}`);
	// A real completion transition — the badge was something else a statement
	// ago. This is the path a ▶ run finishing the last outstanding step takes
	// (via `settleManual`), so it has to notify like any other completion.
	// Fire-and-forget because this function is synchronous and sits on read
	// paths: a Slack round trip must not be something a workflow GET waits on,
	// and the claim above has already been won synchronously, so a later poll
	// cannot duplicate it. `notifyWorkflowCompleted` never rejects.
	if (derived === "completed") void notifyWorkflowCompleted(workflowId, log);
	return true;
}

/**
 * Whether `reconcileStatus` keeps the workflow's badge as it is. Each of these owns the badge, so a status set here
 * stays until its owner lets go; any other badge is re-derived from the steps.
 */
function reconcileKeepsStatus(workflow: Workflow): boolean {
	// A status a HUMAN asserted outranks the one the steps add up to, and stays
	// asserted until the engine legitimately authors a status again (see
	// `setWorkflowStatus`'s `manual` option). Without this the whole override
	// feature would be undone by the next poll: this function runs on every read.
	if (workflow.statusManual) return true;
	// A held operation of a paused Target owns the badge: no read or repair re-derives it while it waits (target-guard.ts).
	if (holdsOperation(workflow.id)) return true;
	// A running Failure recovery owns the badge until it relaunches or gives up.
	if (workflow.status === "recovering") return true;
	// So does a quota wait (usage protection): the deferred operation is still to
	// run, whatever the steps add up to now (a recovery's failed step, a pending
	// judge). Also while the operator has the workflow paused.
	if (workflow.status === "quota_wait" || getActiveQuotaWait(workflow.id)) return true;
	// A step held at its manual-review gate owns the badge: the workflow is
	// `waiting` until a human releases it, whatever the other steps add up to.
	// Without this the heal would "settle" a workflow whose only unfinished step
	// is one waiting on a person.
	if (listSteps(workflow.id).some((s) => s.status === "waiting")) return true;
	return false;
}

/**
 * Dispatches the next pending step if the workflow is running and nothing is
 * currently in flight; marks the workflow completed once every step is done.
 * Called after create/start/resume/restart and after every step callback —
 * it's the only place that decides "what runs next", so pause is just
 * refusing to call this until resume.
 *
 * `nextPendingStep` only ever returns a *selected* step, so a run whose
 * selected steps have all finished returns null here while unselected pending
 * steps remain — that must NOT be read as "the workflow is done", and it must
 * NOT stay `running` either: nothing is in flight, no callback will ever
 * arrive, and a `running` badge disables Start (a mid-run untick that drained
 * the selection used to strand the workflow exactly like that — ticking steps
 * again couldn't relaunch it). The run is over, so the badge settles to what
 * the steps add up to, same derivation as `reconcileStatus`: any failed step →
 * `failed`, otherwise `draft` — "anything left to run → back to draft so Start
 * picks up where it left off". We only mark `completed` when there is truly
 * no pending work left at all (selected or not).
 */
// --- Command steps (docs/pipelines.md, "Execution and failure") -------------
//
// A command step runs its pipeline in this process. It never reaches the awb
// hook and never touches the workflow's conversation: the only thing it gives
// the agent is the report block stored on the step, which dispatchStep carries
// into the next agent prompt. Settling mirrors an agent step: a success advances
// (or holds at a manual review), a failure re-runs the whole pipeline while the
// retry budget lasts, and otherwise fails the workflow.

/**
 * The directory a pipeline runs in: the workflow's own workdir, which is the
 * hook's `workdir` (the same value the workdir lock and the sandbox use). A hook
 * without one is an awb sandbox created for this workflow, so it falls back to that.
 */
function commandWorkdir(workflow: Workflow): string {
	return hookRuntime(workflow.hookUrl).workdir ?? path.join(targetDir(), "sandboxes", workflow.agentName);
}

/** One command run in flight, keyed by step id in `commandRuns`. */
interface CommandRun {
	controller: AbortController;
	/** Set by abortStep: the run's own settle then leaves the outcome to abortStep. */
	abortRequested: boolean;
	/** Resolves once the run has settled and its process group is gone. */
	done: Promise<void>;
}

/**
 * Runs in flight. Only this process can kill them, so this map is also how an
 * abort finds one; a command step `running` with no entry here was left by a
 * dead hub (see failCommandStepsLeftByRestart).
 */
const commandRuns = new Map<string, CommandRun>();

function jobStepFailure(step: JobStepState): string {
	if (step.error) return `${step.name} ${step.error}`;
	return step.exitCode == null ? `${step.name} failed` : `${step.name} exit ${step.exitCode}`;
}

/** The part after `pipeline failed: ` in the step's error: the first job step that failed without `continue-on-error`. */
function commandFailureReason(result: PipelineRunResult): string {
	const failed = result.steps.find((s) => s.status === "failed" && !s.continueOnError);
	if (failed) return jobStepFailure(failed);
	return result.error ?? "the run failed";
}

/**
 * Starts a command step's run, or fails the step before anything runs. Returns
 * once the run is in flight: the run settles the step itself, in the background,
 * so the HTTP request that started the workflow never waits for a pipeline.
 */
async function startCommandStep(
	step: Step,
	workflow: Workflow,
	cfg: HubConfig,
	log: Logger,
	/** The engine's own next step (the turn), as opposed to a retry of this step. */
	turn = false,
): Promise<void> {
	// The launch guard of a paused Target (target-guard.ts): before the pipeline is looked at, let alone run.
	if (
		holdLaunchIfPaused(
			workflow.id,
			turn
				? { stepId: null, kind: "exec", replay: { command: true } }
				: { stepId: step.id, kind: "pipeline", replay: pipelineRetryReplay(step) },
			log,
		)
	) {
		return;
	}
	const pipeline = step.pipelineId ? getPipeline(step.pipelineId) : null;
	if (!pipeline) return failCommandAttempt(step, cfg, log, "pipeline not found");
	if (pipeline.revoked) return failCommandAttempt(step, cfg, log, "pipeline revoked");
	// Trust is checked at dispatch, not only when the step is saved: an edit or
	// an import can drop trust after the step was added. Nothing runs untrusted.
	if (!isTrusted(pipeline)) return failCommandAttempt(step, cfg, log, "pipeline not trusted");
	// Refused at creation too (checkCommandStep). A workflow can still switch its
	// hook to a docker sandbox after the step was added, and then the pipeline
	// would run outside the sandbox the operator chose.
	if (hookRuntime(workflow.hookUrl).sandbox != null) {
		return failCommandAttempt(
			step,
			cfg,
			log,
			"command steps run on the host only in this version, and this workflow runs in a docker sandbox",
		);
	}
	const spec = pipelineSpec(pipeline);
	if (!spec) return failCommandAttempt(step, cfg, log, "pipeline does not validate");

	const run = insertPipelineRun({
		stepId: step.id,
		workflowId: workflow.id,
		attempt: step.retryCount + 1,
		pipelineId: pipeline.id,
		// The hash the run executes. Trust was just checked against it, so this is
		// the exact text the operator approved.
		sourceHash: pipeline.sourceHash,
		logPath: commandLogPath(workflow.agentName, step),
		steps: spec.steps.map((s) => ({ index: s.index, name: s.name })),
	});
	// A ▶ run arrives `queued` (startManualRun); an engine run arrives `pending`.
	if (step.status === "queued") promoteQueuedToRunning(step.id);
	else markStepRunning(step.id, step.manualRun === true);
	const started = getStep(step.id) ?? step;
	reportStepEvent(started, "step.started", {
		phase: "exec",
		pipeline_id: pipeline.id,
		manual_run: started.manualRun === true,
		attempt: started.retryCount + 1,
		max_retries: started.maxRetries,
	});
	writeStatusMd(workflow.id);
	commandStarted(workflow.id);

	const entry: CommandRun = { controller: new AbortController(), abortRequested: false, done: Promise.resolve() };
	commandRuns.set(step.id, entry);
	entry.done = executeCommandRun(started, workflow, spec, pipeline, run.id, entry, cfg, log)
		.catch((err: unknown) => failCommandAttempt(started, cfg, log, `hub error: ${String(err)}`))
		.finally(() => {
			commandRuns.delete(step.id);
		});
}

/**
 * The run itself: job steps in order, persisted as they change, then the
 * settle. Everything after `runPipeline` returns is the engine's business, so
 * an abort that set `abortRequested` leaves the settle to abortStep.
 */
async function executeCommandRun(
	step: Step,
	workflow: Workflow,
	spec: PipelineSpec,
	pipeline: Pipeline,
	runId: string,
	entry: CommandRun,
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	const resultsDir = stepResultsDir(workflow.agentName);
	// A scheduled run's previous-run reference can lock this directory read-only;
	// this run's log has to be written into it.
	unlockStepResults(resultsDir);
	const logPath = commandLogPath(workflow.agentName, step);
	const result = await runPipeline({
		spec,
		sourceHash: pipeline.sourceHash,
		inputs: step.pipelineInputs ?? {},
		workflow: { id: workflow.id, name: workflow.name, workdir: commandWorkdir(workflow) },
		resultsDir,
		logPath,
		resolveSecrets,
		signal: entry.controller.signal,
		onJobStep: (job) =>
			updatePipelineRunStep(runId, job.idx, {
				status: job.status,
				exitCode: job.exitCode,
				startedAt: job.startedAt,
				finishedAt: job.finishedAt,
				logOffset: job.logOffset,
				logLength: job.logLength,
			}),
	});
	finishPipelineRun(runId, { conclusion: result.conclusion, cancelled: result.cancelled, error: result.error ?? null });
	if (entry.abortRequested) return;

	const report = buildPipelineReport({
		pipelineName: pipeline.name,
		conclusion: result.conclusion,
		cancelled: result.cancelled,
		error: result.error,
		steps: result.steps,
		logPath,
	});
	// Stored before the settle, so the agent gets it on its next turn whatever happens next.
	// A branch agent is that next turn: its dispatch carries this report.
	setPendingReport(step.id, report);
	if (result.conclusion === "success") {
		if (step.onSuccessTask) {
			await startBranchAgent(step, "on_success", { report, error: null, jobSteps: result.steps }, cfg, log);
			return;
		}
		await settleCommandSuccess(step, report, cfg, log, result.steps);
		return;
	}
	const error = `pipeline failed: ${commandFailureReason(result)}`;
	if (step.onFailureTask) {
		await startBranchAgent(step, "on_failure", { report, error, jobSteps: result.steps }, cfg, log);
		return;
	}
	await failCommandAttempt(step, cfg, log, error, { report, jobSteps: result.steps, ran: true });
}

// --- Branch agents (docs/pipelines.md, "Branch agents") ---------------------
//
// A command step may carry an on-success and an on-failure agent task. When its
// pipeline settles, the matching agent runs on the workflow's conversation with
// the pipeline report in front of its task. There is no acceptance criterion
// and no judge: the agent's turn ending is the branch ending. The step stays
// `running` in the branch phase meanwhile, so nothing else is dispatched.
//
//  - on_success: the agent finishes → the step is done (manual review included),
//    unless the agent called `requestCommandAttemptFailure` during its turn: then the
//    attempt settles as a failed run (the pipeline re-runs while retries last,
//    then Failure recovery or a failed workflow), exactly as a failing pipeline.
//  - on_failure: the agent finishes → the failed attempt settles as it would
//    without the agent: the pipeline re-runs while retries last, otherwise the
//    step and the workflow fail. The agent runs on every failed run, the last
//    one included, so it can fix things before each re-run.
//
// A refusal before anything ran (pipeline revoked, untrusted, ...) runs no
// agent: an agent cannot fix trust. An agent that fails, cannot be dispatched,
// times out or is aborted fails the step and the workflow, with no retry.

/** Job-step summaries of the run a branch agent follows, for the event the branch settles with. Kept in memory only. */
const branchJobSteps = new Map<string, JobStepState[]>();

/**
 * On-success agents that asked to fail their attempt (`requestCommandAttemptFailure`),
 * by step id → the reason. Read when the agent's turn ends. Kept in memory
 * only, like `branchJobSteps`: a hub restart mid-turn forgets the request and
 * the attempt settles as a success.
 */
const branchFailRequests = new Map<string, string>();

/**
 * Called by a command step's own on-success agent (MCP `fail_attempt`, route
 * `POST /api/workflows/:id/steps/:stepId/fail-attempt`) when its checks show the
 * step must not pass — a QA run whose cases failed, for example. It does not
 * settle anything now: the agent finishes its turn, and the attempt then settles
 * as a failed run that ran, so the pipeline re-runs while retries last and, on
 * the last one, Failure recovery runs when the step has it on. Unlike an abort
 * or a manual "failed" (operator decisions, never recovered), this is a failure
 * of the step's own work.
 */
export function requestCommandAttemptFailure(workflowId: string, stepId: string, reason: string): Step {
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	if (step.kind !== "command" || step.status !== "running" || step.phase !== "on_success") {
		throw new WorkflowError("only a command step's on-success agent can fail its attempt, while that agent runs");
	}
	const text = reason.trim();
	if (text === "") throw new WorkflowError("reason is required");
	branchFailRequests.set(stepId, text.slice(0, 4000));
	recordHubNote(stepId, workflowId, `On-success agent failed this attempt: ${text}`, "warning", "agent");
	return step;
}

async function startBranchAgent(
	step: Step,
	branch: "on_success" | "on_failure",
	outcome: { report: string; error: string | null; jobSteps: JobStepState[] },
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	const task = branch === "on_success" ? step.onSuccessTask : step.onFailureTask;
	const workflow = getWorkflow(step.workflowId);
	if (!task || !workflow) return;
	if (!markStepBranch(step.id, branch, { result: outcome.report, error: outcome.error })) return;
	branchJobSteps.set(step.id, outcome.jobSteps);
	// A request left by an earlier turn (aborted, timed out) never carries over.
	branchFailRequests.delete(step.id);
	await launchBranchAgent(getStep(step.id) ?? step, workflow, branch, task, cfg, log);
}

/**
 * The launch of a command step's branch agent, its pipeline already settled
 * and its report stored (`markStepBranch`): shared by `startBranchAgent` and
 * the resume of a branch agent a quota wait deferred (`quotaCleared`), which
 * never re-runs the pipeline.
 */
async function launchBranchAgent(
	branching: Step,
	workflow: Workflow,
	branch: "on_success" | "on_failure",
	task: string,
	cfg: HubConfig,
	log: Logger,
	quotaCleared = false,
	/** Rule H2: the continuation of this agent's run, cut by the usage limit (the pipeline is never re-run). */
	cutResume?: QuotaCutResume,
): Promise<void> {
	const step = branching;
	const launch = await dispatchStep(branching, workflow, cfg, log, {
		manual: branching.manualRun,
		branchTask: { branch, task },
		quotaCleared,
		...(cutResume ? { cutResume } : {}),
		// Only once the quota gate let the agent through. A deferred agent keeps
		// the pipeline's run and report: its launch never re-runs the pipeline.
		onLaunch: (launching) => {
			reportStepEvent(launching, "step.started", {
				phase: branch,
				pipeline_id: launching.pipelineId,
				manual_run: launching.manualRun === true,
				attempt: launching.retryCount + 1,
				max_retries: launching.maxRetries,
			});
			writeStatusMd(step.workflowId);
			log(`step ${step.id} pipeline ${branch === "on_success" ? "passed" : "failed"} — dispatching its ${branch.replace("_", "-")} agent`);
			return launching;
		},
	});
	if (launch === "deferred" || launch === "cancelled" || launch === "held") return;
	const after = getStep(step.id);
	if (after?.status === "failed") {
		// The hook was down or refused the prompt: dispatchStep already failed the step.
		branchJobSteps.delete(step.id);
		branchFailRequests.delete(step.id);
		if (after.manualRun) settleManual(step.workflowId, log);
		else failWorkflowIfDispatchDied(step.id, step.workflowId, `${branch.replace("_", "-")} agent`, log);
	}
}

/** The step's result once a branch agent answered: the pipeline report, then what the agent said. */
function branchResult(step: Step, branch: "on_success" | "on_failure", agentResult: string | undefined): string {
	const report = step.result ?? "";
	const said = agentResult?.trim() ? agentResult.trim() : "(no output)";
	return `${report}\n\n${branch === "on_success" ? "On-success" : "On-failure"} agent:\n${said}`;
}

/** The result callback of a command step in a branch phase (see onStepResult). */
async function onBranchResult(
	step: Step,
	outcome: { ok: boolean; result?: string; error?: string; sessionId?: string },
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	const branch = step.phase === "on_success" ? "on_success" : "on_failure";
	const jobSteps = branchJobSteps.get(step.id);
	branchJobSteps.delete(step.id);
	const failRequest = branchFailRequests.get(step.id);
	branchFailRequests.delete(step.id);
	// The agent's turn happened on the workflow's conversation: the next step resumes it.
	chainSession(step.workflowId, outcome.sessionId);
	const combined = branchResult(step, branch, outcome.ok ? outcome.result : undefined);
	if (!outcome.ok) {
		const error = `${branch.replace("_", "-")} agent failed: ${outcome.error ?? "unknown error"}`;
		completeStep(step.id, { ok: false, result: combined, error, sessionId: outcome.sessionId });
		const failed = getStep(step.id) ?? step;
		reportStepEvent(failed, "step.failed", {
			phase: branch,
			pipeline_id: failed.pipelineId,
			manual_run: failed.manualRun === true,
			duration_ms: stepDurationMs(failed),
			retry_count: failed.retryCount,
			max_retries: failed.maxRetries,
			error: reportError(failed, branch, "agent_error", error),
		});
		const wf = getWorkflow(step.workflowId);
		if (wf) reportUsageSnapshot(wf, failed);
		if (failed.manualRun) {
			settleManual(step.workflowId, log);
			return;
		}
		setWorkflowStatus(step.workflowId, "failed");
		writeStatusMd(step.workflowId);
		log(`workflow ${step.workflowId} failed at step ${step.id}: ${error}`, "error");
		return;
	}
	if (outcome.sessionId) setBranchSession(step.id, outcome.sessionId);
	if (branch === "on_success" && failRequest !== undefined) {
		// The agent judged the run a failure: settle it as a failed run that ran.
		await failCommandAttempt(getStep(step.id) ?? step, cfg, log, `on-success agent failed the attempt: ${failRequest}`, {
			report: combined,
			jobSteps,
			ran: true,
		});
		return;
	}
	if (branch === "on_success") {
		await settleCommandSuccess(getStep(step.id) ?? step, combined, cfg, log, jobSteps);
		return;
	}
	// The attempt failed; the agent has had its turn. Settle it as the run would have.
	await failCommandAttempt(getStep(step.id) ?? step, cfg, log, step.error ?? "pipeline failed", {
		report: combined,
		jobSteps,
		ran: true,
	});
}

/** A passing run: the same path an accepted agent step takes, manual review included. */
async function settleCommandSuccess(
	step: Step,
	report: string,
	cfg: HubConfig,
	log: Logger,
	jobSteps?: JobStepState[],
): Promise<void> {
	if (step.manualReview && (await holdForManualReview(step, { result: report }, log))) return;
	completeStep(step.id, { ok: true, result: report });
	writeStatusMd(step.workflowId);
	const done = getStep(step.id) ?? step;
	reportStepEvent(done, "step.completed", {
		phase: "exec",
		pipeline_id: done.pipelineId,
		conclusion: "success",
		duration_ms: stepDurationMs(done),
		retry_count: done.retryCount,
		max_retries: done.maxRetries,
		...(jobSteps ? { job_steps: jobStepSummaries(jobSteps) } : {}),
	});
	await advance(step.workflowId, cfg, log);
}

/**
 * Settles one failed attempt: records the step as failed, then either re-runs
 * the whole pipeline (retry budget left) or fails the workflow, as a failed agent
 * step does. Used for a refusal before anything ran and for a run that failed.
 */
async function failCommandAttempt(
	step: Step,
	cfg: HubConfig,
	log: Logger,
	error: string,
	outcome: {
		report?: string;
		jobSteps?: JobStepState[];
		/** The pipeline actually ran (a run that failed), as opposed to a refusal before anything ran. Only then may Failure recovery apply. */
		ran?: boolean;
	} = {},
): Promise<void> {
	if (!getStep(step.id)) return;
	completeStep(step.id, { ok: false, result: outcome.report, error });
	const failed = getStep(step.id) ?? step;
	reportStepEvent(failed, "step.failed", {
		phase: "exec",
		pipeline_id: failed.pipelineId,
		conclusion: "failure",
		duration_ms: stepDurationMs(failed),
		retry_count: failed.retryCount,
		max_retries: failed.maxRetries,
		...(outcome.jobSteps ? { job_steps: jobStepSummaries(outcome.jobSteps) } : {}),
		error: reportError(failed, "exec", "pipeline_failed", error),
	});
	writeStatusMd(failed.workflowId);
	if (failed.retryCount < failed.maxRetries) {
		log(`step ${failed.id} failed (${error}) — re-running the pipeline (${failed.retryCount + 1}/${failed.maxRetries})`, "warning");
		beginRetry(failed.id, failed.retryIntervalSeconds);
		writeStatusMd(failed.workflowId);
		void retryCommandStep(failed.id, cfg, log).catch((err: unknown) =>
			log(`step ${failed.id} retry failed to start: ${String(err)}`, "error"),
		);
		return;
	}
	// The final failure of a pipeline that RAN: Failure recovery, when the step
	// asks for it. A refusal before anything ran (untrusted, revoked, missing
	// pipeline) never gets here with `ran`, so it fails the workflow as before.
	const recover = outcome.ran === true && recoveryEligible(failed);
	setWorkflowStatus(failed.workflowId, recover ? "recovering" : "failed");
	writeStatusMd(failed.workflowId);
	if (recover) {
		await beginRecovery(failed.id, "command_failed", error, cfg, log);
		return;
	}
	log(`workflow ${failed.workflowId} failed at step ${failed.id}: ${error}`, "error");
}

/**
 * Waits out the step's retry interval, then re-runs the whole pipeline. Gives up
 * quietly when something moved in the meantime: a pause, an abort, or a restart
 * of the step. A paused workflow resumes the step through the engine instead.
 */
async function retryCommandStep(stepId: string, cfg: HubConfig, log: Logger): Promise<void> {
	const step = getStep(stepId);
	if (!step) return;
	// The wait this attempt was scheduled with: `beginRetry` stored it before this call.
	const scheduledRetryAt = step.retryAt;
	if (step.retryIntervalSeconds > 0) {
		log(`step ${stepId} waiting ${step.retryIntervalSeconds}s before the pipeline retry`);
		if (!(await waitForRetry(stepId, step.workflowId, scheduledRetryAt, step.retryIntervalSeconds, () => pipelineRetryLaunch(stepId), log))) return;
	}
	const current = getStep(stepId);
	const workflow = getWorkflow(step.workflowId);
	// A paused or stopped workflow hands the step to the engine, so there is nothing to do here.
	if (!workflow || workflow.status !== "running") return;
	if (!retryStillScheduled(current, scheduledRetryAt)) {
		cancelRetry(stepId, step.workflowId, log);
		return;
	}
	await startCommandStep(current, workflow, cfg, log);
}

/** The abort path for a command step: stop the run in this process, then fail the step with `aborted`. */
async function abortCommandStep(
	workflow: Workflow,
	step: Step,
	log?: Logger,
): Promise<{ workflow: Workflow; abort: AbortSummary | null }> {
	if (step.status !== "running" && step.status !== "queued") throw new WorkflowError("only a running step can be aborted");
	const run = commandRuns.get(step.id);
	if (run) {
		run.abortRequested = true;
		run.controller.abort();
		// The run kills its process group before it returns; the step is failed only after that.
		await run.done;
	}
	if (!failRunningStep(step.id, "aborted")) throw new WorkflowError("only a running step can be aborted");
	for (const pipelineRun of listPipelineRunsForStep(step.id)) {
		if (pipelineRun.conclusion === null) {
			finishPipelineRun(pipelineRun.id, { conclusion: "failure", cancelled: true, error: "aborted" });
		}
	}
	const aborted = getStep(step.id) ?? step;
	setPendingReport(step.id, `The operator aborted the pipeline "${aborted.description}" before it finished.`);
	setWorkflowStatus(workflow.id, "failed");
	reportStepEvent(aborted, "step.failed", {
		phase: "exec",
		pipeline_id: aborted.pipelineId,
		aborted: true,
		duration_ms: stepDurationMs(aborted),
		retry_count: aborted.retryCount,
		max_retries: aborted.maxRetries,
		error: reportError(aborted, "exec", "aborted", "aborted by the operator"),
	});
	try {
		recordHubNote(step.id, workflow.id, "Abort: pipeline run stopped", "warning", "operator");
	} catch (err) {
		// A note is a courtesy; it must never undo a settled abort.
		log?.(`step ${step.id} abort note not saved: ${String((err as Error).message ?? err)}`, "warning");
	}
	writeStatusMd(workflow.id);
	const updated = getWorkflow(workflow.id);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return { workflow: updated, abort: null };
}

/**
 * Boot reconciliation for command steps. A command step `running` with no live
 * run in this process was left by a hub that died mid-run: nothing will ever
 * settle it, and the agent sweep does not apply to it. It fails now, with its
 * open run rows closed. Called once, before the first sweep. Returns how many
 * steps it failed.
 */
export function failCommandStepsLeftByRestart(log: Logger): number {
	const error = "hub restarted during pipeline run";
	let count = 0;
	for (const step of listRunningSteps()) {
		// A branch agent runs on the broker, not in this process: its callback can still come.
		if (step.kind !== "command" || commandRuns.has(step.id) || isBranchPhase(step.phase)) continue;
		if (!failRunningStep(step.id, error)) continue;
		const now = new Date().toISOString();
		for (const pipelineRun of listPipelineRunsForStep(step.id)) {
			if (pipelineRun.conclusion !== null) continue;
			for (const job of pipelineRun.steps) {
				if (job.status === "running") updatePipelineRunStep(pipelineRun.id, job.index, { status: "failed", finishedAt: now });
				else if (job.status === "pending") updatePipelineRunStep(pipelineRun.id, job.index, { status: "skipped" });
			}
			finishPipelineRun(pipelineRun.id, { conclusion: "failure", cancelled: false, error });
		}
		const failed = getStep(step.id) ?? step;
		setPendingReport(step.id, `The hub restarted while the pipeline for this step was running, so its run was lost.`);
		const workflow = getWorkflow(step.workflowId);
		if (workflow?.status === "running") setWorkflowStatus(workflow.id, "failed");
		reportStepEvent(failed, "step.failed", {
			phase: "exec",
			pipeline_id: failed.pipelineId,
			conclusion: "failure",
			duration_ms: stepDurationMs(failed),
			retry_count: failed.retryCount,
			max_retries: failed.maxRetries,
			error: reportError(failed, "exec", "hub_restart", error),
		});
		writeStatusMd(step.workflowId);
		log(`command step ${step.id} was left running by a restart — failed`, "error");
		count++;
	}
	return count;
}

async function advance(workflowId: string, cfg: HubConfig, log: Logger, releasingHoldId?: string): Promise<void> {
	let workflow = getWorkflow(workflowId);
	if (!workflow || workflow.status !== "running") return;
	// The next step's launch is under way (see `inEngineLaunch`): it is still `pending`
	// until the broker answers, so the checks below cannot see it.
	if (launchesInFlight.has(workflowId)) return;
	const steps = listSteps(workflowId);
	if (steps.some((s) => s.status === "running" || s.status === "queued")) return; // a step is already in flight (running or queued on the workdir lock)
	// A step held at its manual-review gate stops the run just as firmly as one
	// in flight: only Continue may move it, and only Continue may advance past
	// it. (Belt and braces — such a workflow is `waiting`, not `running`, so the
	// status check above already returned.)
	if (steps.some((s) => s.status === "waiting")) return;
	// Before anything is launched, an agent change that waited for the step which just ended is applied, so the
	// launch reads the new agent and no session of the old one is resumed (B1). The row is read again after it.
	if (settleAgentChange(workflowId, log, cfg)) workflow = getWorkflow(workflowId) ?? workflow;
	const next = nextPendingStep(workflowId, heldStepIdsOf(workflowId));
	if (!next) {
		if (steps.some((s) => s.status === "pending")) {
			// A held operation of a paused Target owns the badge (target-guard.ts): with nothing
			// selected left to run, the run keeps its status while the hold stands. The hold the
			// release is launching now (`releasingHoldId`) is the turn being taken, not a hold to keep.
			if (holdsOperationOtherThan(workflowId, releasingHoldId)) return;
			// Only UNSELECTED steps are pending (nextPendingStep would have
			// returned a selected one). The selected run has drained: settle
			// instead of sitting `running` forever with nothing in flight.
			// `stepProgress` counts the real (task) steps only, like every
			// other badge decision; pending remain, so it's failed-or-draft.
			const progress = stepProgress(workflowId);
			const settled: WorkflowStatus = progress.failed > 0 ? "failed" : "draft";
			setWorkflowStatus(workflowId, settled);
			writeStatusMd(workflowId);
			log(
				`workflow ${workflowId} ${settled} (run selection drained, ${progress.total - progress.done - progress.failed} unselected step(s) left)`,
				settled === "failed" ? "error" : "info",
			);
			return;
		}
		// Every step has run. The terminal badge must agree with the progress
		// bar: a step still `failed` (e.g. an old failure left outside a re-run
		// selection) makes the workflow `failed`, not `completed` — only
		// all-done reads as done.
		const terminal: WorkflowStatus = steps.some((s) => s.status === "failed") ? "failed" : "completed";
		// Nothing is left to launch, so the engine's held turn (if any) goes with the run.
		if (holdsOperation(workflowId)) dropHeldTurn(workflowId);
		setWorkflowStatus(workflowId, terminal);
		writeStatusMd(workflowId);
		log(`workflow ${workflowId} ${terminal}`, terminal === "failed" ? "error" : "info");
		// The main completion path: the engine ran out of work. Only `completed`
		// notifies — a run that ended `failed` is a different message nobody asked
		// for, and shipping it "because the branch is right here" would be inventing
		// a feature. Awaited (unlike the `reconcileStatus` call) because this is
		// already an async engine path and nothing is blocked by it.
		if (terminal === "completed") await notifyWorkflowCompleted(workflowId, log);
		return;
	}
	if (next.kind === "command") {
		// Runs in this process and settles itself (see startCommandStep): none of the
		// agent dispatch below applies, and the awb hook is never called.
		await startCommandStep(next, workflow, cfg, log, true);
		writeStatusMd(workflowId);
		return;
	}
	await launchEngineStep(next, workflow, cfg, log);
}

/**
 * The workflows whose next engine step is being dispatched right now. The step
 * stays `pending` until the broker answers (or a quota gate defers it), so the
 * status checks of `advance` cannot see the launch: a second start of the same
 * workflow, from its own page or from a Target's Start, would pick the same step
 * and dispatch it twice. Keyed by workflow id; only the dispatch is inside the
 * window, so the `advance` that follows a cancelled launch runs after it.
 */
const launchesInFlight = new Map<string, Promise<void>>();

/** The dispatch of `workflowId`'s next engine step still under way, if any. Its promise settles when the dispatch returns. */
export function engineLaunchInFlight(workflowId: string): Promise<void> | null {
	return launchesInFlight.get(workflowId) ?? null;
}

async function inEngineLaunch<T>(workflowId: string, launch: () => Promise<T>): Promise<T> {
	let settle: () => void = () => {};
	const mine = new Promise<void>((resolve) => {
		settle = resolve;
	});
	launchesInFlight.set(workflowId, mine);
	try {
		return await launch();
	} finally {
		if (launchesInFlight.get(workflowId) === mine) launchesInFlight.delete(workflowId);
		settle();
	}
}

/**
 * The engine's launch of its next agent step: shared by `advance` and the
 * resume of an engine step a quota wait deferred (`quotaCleared`).
 */
async function launchEngineStep(next: Step, workflow: Workflow, cfg: HubConfig, log: Logger, quotaCleared = false): Promise<void> {
	const workflowId = workflow.id;
	const dispatch = () =>
		dispatchStep(next, workflow, cfg, log, {
			quotaCleared,
			// Only once the quota gate let it through, and only while the engine still
			// owns the run (a pause while the quota was being read stops it here).
			onLaunch: (launching) => {
				if (getWorkflow(workflowId)?.status !== "running") return null;
				reportStepEvent(launching, "step.started", {
					phase: "exec",
					use_subagent: launching.useSubagent,
					attempt: launching.retryCount + 1,
					max_retries: launching.maxRetries,
				});
				return launching;
			},
		});
	const before = startAttemptOfPlanner(workflowId);
	beforeAttemptDispatch(workflowId, next);
	let launch: LaunchOutcome;
	try {
		launch = await inEngineLaunch(workflowId, dispatch);
	} catch (err) {
		// The dispatch threw instead of answering: an open attempt must not stay in flight.
		settleStrandedAttempt(workflowId, log, "the launch ended with an error");
		throw err;
	}
	afterAttemptDispatch(workflowId, next.id, launch, log);
	if (launch === "cancelled") {
		// Called off before anything was sent. Deselected while its quota was read, the engine
		// carries on with what is still selected; then the attempt is settled (see below).
		if (getStep(next.id)?.selected === false && getWorkflow(workflowId)?.status === "running") {
			await advance(workflowId, cfg, log);
		}
		settleCalledOffLaunch(workflowId, next.id, before, log);
		writeStatusMd(workflowId);
		return;
	}
	if (launch === "deferred" || launch === "held") {
		writeStatusMd(workflowId);
		return;
	}
	// A dispatch that died synchronously (hook unreachable, hook refused) marks
	// the step failed inside `dispatchStep` and returns normally, so no callback
	// and no other emit site is ever reached. Whoever called `advance` decides
	// what that does to the WORKFLOW; the step's own failure is reported here,
	// because this is the only place that knows it happened.
	const dispatched = getStep(next.id);
	if (dispatched?.status === "failed") reportDispatchFailure(dispatched);
	writeStatusMd(workflowId);
	// The run reported in while its dispatch waited for the hook, and its result finished the step:
	// the advance that result asked for was held back by this launch, so it is asked for again now.
	if (launch === "dispatched" && dispatched?.status === "done") await advance(workflowId, cfg, log);
}

/** What one engine dispatch came to (`dispatchStep`). */
type LaunchOutcome = Awaited<ReturnType<typeof dispatchStep>>;

/** A step's failed dispatch, reported as the engine reports one. */
function reportDispatchFailure(step: Step): void {
	reportStepEvent(step, "step.failed", {
		phase: "exec",
		duration_ms: stepDurationMs(step),
		retry_count: step.retryCount,
		max_retries: step.maxRetries,
		error: reportError(step, "exec", "dispatch_failed", step.error ?? "dispatch failed"),
	});
}

// --- Start attempts (target-start.ts) ----------------------------------------
//
// A Start attempt watches its planner's dispatches from the launch until the first
// real step is taken (targets-store.ts, "Start attempt"). These hooks are the
// engine's side of it: a refused dispatch puts the planner back as it was, an
// unconfirmed one keeps its step, so a late callback of that run can be followed.

/**
 * A run reported in (a `started` or `result` callback) while its dispatch was still
 * waiting for the hook's answer: the step is `pending` until that answer, so the
 * callback would be dropped. The broker has the run, so the step is queued, as the
 * answer would have made it; the callback then applies to it as to any run.
 */
export function acceptInFlightRun(stepId: string): void {
	if (!isDispatchInFlight(stepId)) return;
	const step = getStep(stepId);
	if (!step) return;
	// The run is the one the step's current token names (the callback was checked against it).
	if (step.status === "pending") markStepQueued(stepId, step.manualRun);
	noteRunReportedIn(stepId, hashRunToken(step.callbackToken));
}

/** Planners whose Start attempt a planner's own dispatch superseded: their held wakes are released after it. */
const supersededAttempts = new Set<string>();

/**
 * A planner step is about to be dispatched. An attempt the Start made and the broker
 * took (`accepted`, `launched`) is in flight again. A refused or unconfirmed one is
 * superseded: the planner's own work goes on without it, so it is closed (an
 * unconfirmed run is not cancelled by this; only a Start Target asks the broker to).
 */
function beforeAttemptDispatch(workflowId: string, step: Step): void {
	const attempt = startAttemptOfPlanner(workflowId);
	if (!attempt) return;
	if (attempt.phase === "accepted" || attempt.phase === "launched") {
		setStartAttemptPhase(attempt.targetId, "starting", { stepId: step.id, cause: null });
	} else if (attempt.phase === "failed" || attempt.phase === "unconfirmed") {
		clearStartAttempt(attempt.targetId);
		supersededAttempts.add(workflowId);
	}
}

/** A planner step's dispatch came to `launch`: the attempt takes the answer. */
function afterAttemptDispatch(workflowId: string, stepId: string, launch: LaunchOutcome, log: Logger): void {
	const superseded = supersededAttempts.delete(workflowId);
	const attempt = startAttemptOfPlanner(workflowId);
	const step = getStep(stepId);
	if (attempt?.phase === "starting" && (launch === "dispatched" || launch === "deferred" || launch === "held")) {
		// Taken, or held by a quota wait: launched. The context is the first of the
		// launch; the first real step closes the attempt. Wakes held meanwhile go on.
		if (step?.kind === "context") setStartAttemptPhase(attempt.targetId, "accepted", { stepId });
		else clearStartAttempt(attempt.targetId);
		attemptSettled(workflowId);
		return;
	}
	if (superseded) attemptSettled(workflowId);
	if (!attempt || attempt.phase !== "starting") return;
	if (launch === "failed") {
		// Certainly not taken: the step goes back to pending, and the planner with it.
		const cause = step?.error ?? "the hook refused it";
		if (step) reportDispatchFailure(step);
		rollBackStartAttempt(workflowId, attempt.plan, stepId);
		setStartAttemptPhase(attempt.targetId, "failed", { stepId, cause });
		log(`workflow ${workflowId}: the launch of step ${stepId} did not start: ${cause}`, "error");
		return;
	}
	if (launch === "unconfirmed") {
		// The hook gave no answer: the broker may have the run, so the step stays
		// failed, with its token, until a late callback follows it or a Start cancels it.
		const cause = "no answer from the broker";
		setStartAttemptPhase(attempt.targetId, "unconfirmed", { stepId, cause });
		log(`workflow ${workflowId}: the launch of step ${stepId} gave no answer: ${cause}`, "warning");
		return;
	}
	// `cancelled`: nothing went out. The caller settles it once it knows the engine goes no further.
}

/** A launch that stopped before any answer (the attempt is still in flight with nothing running) is refused. */
function settleStrandedAttempt(workflowId: string, log: Logger, why: string): void {
	const attempt = startAttemptOfPlanner(workflowId);
	if (!attempt || attempt.phase !== "starting") return;
	const cause = `${why}, before the broker was asked`;
	rollBackStartAttempt(workflowId, attempt.plan, attempt.stepId);
	setStartAttemptPhase(attempt.targetId, "failed", { cause });
	log(`workflow ${workflowId}: the launch was not sent (${why})`, "warning");
}

/**
 * Puts a planner back as a Start attempt found it: the failed steps of its plan
 * are pending again, and the planner's status is as it was. Steps that ran are
 * never touched. Ticks are not touched either: the launch keeps every tick as it
 * is (target-start.ts), so a tick the operator changed since is the operator's.
 */
export function rollBackStartAttempt(workflowId: string, plan: StartPlan, stepId: string | null = null): void {
	for (const id of new Set([...plan.stepIds, ...(stepId ? [stepId] : [])])) resetFailedStepToPending(id);
	const workflow = getWorkflow(workflowId);
	if (workflow && workflow.status !== plan.preStatus) setWorkflowStatus(workflowId, plan.preStatus);
	writeStatusMd(workflowId);
}

/**
 * A launch the engine called off before anything was sent. The attempt it left in
 * `starting` goes back to what it was before that dispatch: a context already taken
 * stays taken (the attempt is `accepted`, or `launched` once its Target is active);
 * otherwise the launch is refused and the planner is put back.
 */
function settleCalledOffLaunch(workflowId: string, stepId: string, before: StartAttempt | null, log: Logger): void {
	const attempt = startAttemptOfPlanner(workflowId);
	if (!attempt || attempt.phase !== "starting" || attempt.stepId !== stepId || launchesInFlight.has(workflowId)) return;
	if (before && (before.phase === "accepted" || before.phase === "launched")) {
		setStartAttemptPhase(attempt.targetId, before.phase, { stepId: before.stepId });
		log(`workflow ${workflowId}: the launch of step ${stepId} was called off; the launch already taken stands`, "warning");
		return;
	}
	settleStrandedAttempt(workflowId, log, "the launch was called off");
}

let attemptSettledListener: ((workflowId: string) => void) | null = null;

/** target-start.ts registers this: a planner's Start attempt stopped holding its Target's wakes, so they may go on. */
export function setAttemptSettledListener(listener: ((workflowId: string) => void) | null): void {
	attemptSettledListener = listener;
}

function attemptSettled(workflowId: string): void {
	attemptSettledListener?.(workflowId);
}

/**
 * The planner's pipeline started (a command step): the work has begun, so an open Start
 * attempt is taken as launched, and a refused or unconfirmed one is superseded.
 */
function commandStarted(workflowId: string): void {
	const attempt = startAttemptOfPlanner(workflowId);
	if (!attempt || attempt.phase === "cancelling") return;
	clearStartAttempt(attempt.targetId);
	attemptSettled(workflowId);
}

let launchFollowListener: ((targetId: string) => void) | null = null;

/** target-start.ts registers this: a followed launch activates its Target and delivers what waits for it. */
export function setLaunchFollowListener(listener: ((targetId: string) => void) | null): void {
	launchFollowListener = listener;
}

/**
 * A late `started` or `result` callback of an unconfirmed launch that Start made
 * arrived: the run reported in, so its step is followed as a run of its own (queued
 * again, and the callback moves it on), the planner goes on, and the attempt closes.
 * Only the step of an unconfirmed attempt is followed; every other failed step's late
 * callbacks are still dropped.
 */
export function followUnconfirmedLaunch(stepId: string): boolean {
	const attempt = startAttemptOfStep(stepId);
	if (!attempt) return false;
	if (!reopenFailedStepForFollow(stepId, new Date().toISOString())) return false;
	clearStartAttempt(attempt.targetId);
	// The run goes on, but an operator's pause since the launch still holds the planner.
	const status = getWorkflow(attempt.plannerWorkflowId)?.status;
	if (status !== "running" && status !== "paused") setWorkflowStatus(attempt.plannerWorkflowId, "running");
	writeStatusMd(attempt.plannerWorkflowId);
	launchFollowListener?.(attempt.targetId);
	return true;
}

/**
 * Start's refusals that depend on the workflow's status alone. Start and the retry of a failed step (B4) both check
 * them before their first write, with the same answers, so a refused start never leaves a reopened step or a changed agent.
 */
function refuseStartStatus(workflow: Workflow): void {
	if (workflow.status === "completed" || workflow.status === "failed") {
		throw new WorkflowError(`workflow is ${workflow.status} — use restart instead`);
	}
	// A workflow stopped at a manual-review gate is resumed by continuing that
	// step, not by starting the run again: Start would flip it back to `running`
	// while the step still sits `waiting`, so nothing would ever dispatch.
	if (workflow.status === "waiting") {
		throw new WorkflowError("workflow is waiting for a manual review — continue that step instead");
	}
}

export async function startWorkflow(
	workflowId: string,
	cfg: HubConfig,
	log: Logger,
	stepIds: string[] = [],
): Promise<Workflow> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseArchived(workflow);
	refuseScheduledArmed(workflow);
	refuseRecovering(workflow, "operator");
	refuseStartStatus(workflow);
	// A deferred launch runs on its own once the quota allows it; Start would put
	// the engine on a step whose operation a quota wait already holds.
	refuseQuotaWait(workflow);
	// Persist the run selection so the sequential engine (which advances across
	// async job callbacks) only ever dispatches the chosen steps. Empty = none.
	setStepSelection(workflowId, stepIds);
	// Belt and braces for a workflow whose context was set before this feature
	// existed (or through a path that didn't reconcile): the step is materialised
	// here, at the last moment before anything is dispatched, so the background
	// still leads the run. No-op when it already exists or must not exist.
	reconcileContextStep(workflowId);
	if (workflow.status !== "running") {
		setWorkflowStatus(workflowId, "running");
		writeStatusMd(workflowId);
	}
	await advance(workflowId, cfg, log);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

export function pauseWorkflow(workflowId: string): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	// A workflow waiting for quota: paused, and its wait kept but marked paused by
	// the operator, so nothing resumes on its own until Resume (contract row G6).
	if (workflow.status === "quota_wait") {
		setWorkflowStatus(workflowId, "paused");
		const wait = getActiveQuotaWait(workflowId);
		const paused = wait && !wait.pausedByOperator ? setQuotaWaitPaused(wait.id, true, new Date(_quotaLaunchImpl.clock()).toISOString()) : null;
		if (paused) reportQuotaWait(paused, "waiting");
		writeStatusMd(workflowId);
		const updated = getWorkflow(workflowId);
		if (!updated) throw new WorkflowError("workflow disappeared");
		return updated;
	}
	if (workflow.status !== "running") throw new WorkflowError("only a running workflow can be paused");
	setWorkflowStatus(workflowId, "paused");
	writeStatusMd(workflowId);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

export async function resumeWorkflow(
	workflowId: string,
	cfg: HubConfig,
	log: Logger,
	stepIds: string[] = [],
): Promise<Workflow> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseArchived(workflow);
	refuseScheduledArmed(workflow);
	if (workflow.status !== "paused") throw new WorkflowError("only a paused workflow can be resumed");
	const held = getActiveQuotaWait(workflowId);
	const heldWasSelected = held ? getStep(held.stepId)?.selected === true : false;
	setStepSelection(workflowId, stepIds);
	// A resume mid-run finds the context step already `done` and leaves it alone —
	// the session being resumed is the one it primed. Rule 2 also declines here for
	// anything already injected, so this only ever acts on a run that never started.
	reconcileContextStep(workflowId);
	// A launch waiting for quota (contract row G6): Resume rechecks it at once —
	// still blocked, the workflow is back to `quota_wait`; otherwise the deferred
	// operation runs, once. Unless the operator deselected its step: then the wait
	// goes and the engine continues as on any Resume.
	const wait = getActiveQuotaWait(workflowId);
	if (wait) {
		const deferred = getStep(wait.stepId);
		if (wait.id === held?.id && heldWasSelected && deferred && !deferred.selected) {
			// Unticked with this Resume: the wait goes (whatever its launch was) and
			// the engine continues below as on any Resume.
			cancelQuotaWait(workflowId, "its step was deselected", log);
		} else {
			// The operator's resume is one change of the wait (S1); the immediate
			// recheck below is another, reported by the recheck itself.
			const unpaused = wait.pausedByOperator ? setQuotaWaitPaused(wait.id, false, new Date(_quotaLaunchImpl.clock()).toISOString()) : null;
			setWorkflowStatus(workflowId, "quota_wait");
			if (unpaused) reportQuotaWait(unpaused, "waiting");
			writeStatusMd(workflowId);
			await recheckQuotaWait(workflowId, cfg, log, "resume");
			const after = getWorkflow(workflowId);
			if (!after) throw new WorkflowError("workflow disappeared");
			return after;
		}
	}
	setWorkflowStatus(workflowId, "running");
	writeStatusMd(workflowId);
	await advance(workflowId, cfg, log);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

/**
 * Syncs the run selection with the checkboxes exactly as they stand RIGHT NOW
 * — the UI calls this on every toggle, so a step unticked (or ticked) while a
 * run is in flight takes effect at the next dispatch decision instead of
 * waiting for the next Start/Resume/Restart. Before this existed the flags
 * only ever changed at those three entry points, so a mid-run untick stayed
 * browser-local and the engine dispatched the step anyway — the other half of
 * "the step ran even though it wasn't selected" (the first half is `addStep`'s
 * mid-run default).
 *
 * Semantics are `setStepSelection`'s own, unchanged: the listed steps (plus the
 * hub-owned context step) are selected, the rest are not, and an empty list
 * selects NOTHING — never read as "run everything". No status is written and
 * nothing is dispatched or reconciled here: the selection only governs what a
 * FUTURE dispatch decision picks up, and a step already in flight always
 * finishes on its own. When it does and nothing selected is left, `advance()`
 * settles the badge to draft/failed — so unticking everything mid-run ends
 * the run cleanly instead of stranding the workflow `running`.
 */
export function setWorkflowStepSelection(
	workflowId: string,
	stepIds: string[],
	options: SetStepSelectionOptions = {},
): Step[] {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const wait = getActiveQuotaWait(workflowId);
	const wasSelected = wait ? getStep(wait.stepId)?.selected === true : false;
	setStepSelection(workflowId, stepIds, options);
	// Deselecting the step whose launch waits for quota — whatever the launch is:
	// the engine's, a ▶ run's, a recovery's — drops the wait; the engine
	// continues with what is still selected (contract row G6). Only a change of
	// the box counts: a ▶ run of a step that was never ticked keeps its wait.
	if (wait && wasSelected && getStep(wait.stepId)?.selected === false) {
		dropQuotaWaitOfChangedStep(workflowId, wait.stepId, "its step was deselected");
	}
	return listSteps(workflowId);
}

/**
 * Resets the selected steps to pending and drops session chaining, then starts
 * over. With a subset chosen it re-runs only those, leaving the rest
 * untouched; with nothing selected, nothing is reset and nothing runs.
 *
 * "Drops session chaining" means back to where the workflow BEGAN, which for a
 * workflow that adopted one of the operator's conversations is that conversation
 * — not a blank session. Restarting such a workflow into an empty context would
 * silently turn it into a different workflow: its steps were written to continue
 * a thread, and the thread is the only place that says what they mean. (The
 * conversation has grown since, with whatever the first run said in it; there is
 * no rewinding a real transcript, and pretending otherwise by starting fresh
 * loses strictly more.)
 */
export async function restartWorkflow(
	workflowId: string,
	cfg: HubConfig,
	log: Logger,
	stepIds: string[] = [],
): Promise<Workflow> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseArchived(workflow);
	refuseScheduledArmed(workflow);
	if (workflow.status === "running") throw new WorkflowError("pause the workflow before restarting it");
	refuseRecovering(workflow, "operator");
	// A launch waiting for quota is dropped, never launched: the run starts over.
	cancelQuotaWait(workflowId, "the workflow was restarted", log);
	// Selection first, so resetSteps only wipes the chosen steps.
	setStepSelection(workflowId, stepIds);
	// The steps this restart resets lose what was held for them: the run starts over.
	for (const selected of listSteps(workflowId)) if (selected.selected) dropHeldOperationsOfStep(selected.id);
	resetSteps(workflowId);
	clearCommandReports(workflowId);
	setWorkflowSessionId(workflowId, workflow.adoptedSessionId);
	// A restart starts a conversation with no handoff owed (contract B8): the change that ended the old one is not replayed.
	clearHandoff(workflowId);
	// A restart starts a brand-new conversation, so the conversation context
	// (if any) must be injected again on the new first step — reset the guard.
	// True of an adopted conversation too: the context (a note the operator wrote
	// about the import) is delivered by the context step, which `resetSteps` has
	// just put back to pending.
	setContextInjected(workflowId, false);
	// …and the compaction that happened in the OLD conversation is not something
	// the new one has to recover from. Clearing both markers together keeps
	// "compaction pending" from surviving into a session that never had one, which
	// would re-inject the preamble twice on the very first step.
	clearCompactionMarkers(workflowId);
	// AFTER the guard is reset, not before: rule 2 declines while `context_injected`
	// is still true. `resetSteps` above has already put the existing context step
	// back to `pending` (it is always selected — see `setStepSelection`), so this is
	// what materialises one for a workflow that didn't have it, and what refreshes
	// its text now that the context is editable again.
	reconcileContextStep(workflowId);
	setWorkflowStatus(workflowId, "running");
	writeStatusMd(workflowId);
	log(`workflow ${workflowId} restarted`);
	await advance(workflowId, cfg, log);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

/**
 * The settings of every step `appendAndRun` adds: an agent step that runs in
 * the workflow's own conversation (no subagent), retried twice and recovered
 * twice — the hub appends it unattended, so nobody is there to re-run it.
 */
export const APPENDED_STEP_SETTINGS = {
	useSubagent: false,
	maxRetries: 2,
	retryIntervalSeconds: 15,
	recoverOnFailure: true,
	maxRecoveries: 2,
} as const;

/**
 * What `appendAndRun` did with the step, by the workflow's status before it:
 *  - `ran`: it was completed or failed; the pending steps run now;
 *  - `queued`: it was running, waiting or recovering; the step runs after the current one;
 *  - `started`: it was a draft; it starts with its steps;
 *  - `held`: the operator paused it; the step waits, selected, for Resume.
 */
export type AppendAndRunAction = "ran" | "queued" | "started" | "held";

export interface AppendAndRunResult {
	step: Step;
	workflow: Workflow;
	action: AppendAndRunAction;
}

/**
 * Appends an agent step to a workflow and runs it in the SAME session, without
 * resetting any earlier step — the hub's way to wake a Target's planner
 * (target-wake.ts; docs/targets.md, "Planner"). Internal: no route calls it.
 *
 * `startWorkflow` still refuses a completed or failed workflow (a run from the
 * top is `restartWorkflow`'s, which resets steps and drops the session); this
 * is the one path that continues one:
 *  - completed / failed: only the pending steps are selected (the new one, and
 *    any left unrun), the workflow goes `running` and the engine advances. A
 *    failed step stays failed, so a failed workflow ends failed again;
 *  - running / waiting / recovering: the step is ticked into the selection, so
 *    the engine picks it up after the step in flight, the gate, or whatever the
 *    recovery relaunches. Nothing is dispatched here;
 *  - draft (never started, or a drained selection): started with every pending step;
 *  - paused (by the operator): appended and ticked, not run — Resume runs it.
 *
 * `onAppended` runs in the same transaction as the insert, so whatever it
 * records about the step (a wake marked delivered) is written together with it
 * or not at all; a throw there takes the step back out.
 */
export async function appendAndRun(
	workflowId: string,
	input: { description: string; acceptanceCriteria?: string | null },
	cfg: HubConfig,
	log: Logger,
	options: { onAppended?: (step: Step) => void } = {},
): Promise<AppendAndRunResult> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseArchived(workflow);
	refuseScheduledArmed(workflow);
	const before = workflow.status;
	const { step, action } = atomically((): { step: Step; action: AppendAndRunAction } => {
		const appended = addStep(workflowId, input.description, {
			acceptanceCriteria: input.acceptanceCriteria ?? null,
			...APPENDED_STEP_SETTINGS,
			actor: "hub",
		});
		options.onAppended?.(appended);
		switch (before) {
			case "completed":
			case "failed": {
				// `addStep` has just put it back to draft; select what is left to run
				// (never a done or failed step, so nothing earlier re-runs) and go.
				const pending = listSteps(workflowId)
					.filter((s) => s.status === "pending")
					.map((s) => s.id);
				setStepSelection(workflowId, pending);
				setWorkflowStatus(workflowId, "running");
				return { step: appended, action: "ran" };
			}
			case "running":
			case "waiting":
			case "recovering":
			case "quota_wait":
				// A mid-run append is unselected by default (see addStep); this one is
				// meant to run, so it is ticked — after everything already ahead of it.
				selectStep(appended.id);
				return { step: appended, action: "queued" };
			case "paused":
				selectStep(appended.id);
				return { step: appended, action: "held" };
			default:
				return { step: appended, action: "started" };
		}
	});
	writeStatusMd(workflowId);
	log(`workflow ${workflowId}: step ${stepNumber(step)} appended by the hub (${action})`);
	if (action === "ran") {
		await advance(workflowId, cfg, log);
	} else if (action === "started") {
		const pending = listSteps(workflowId)
			.filter((s) => s.status === "pending")
			.map((s) => s.id);
		await startWorkflow(workflowId, cfg, log, pending);
	}
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return { step: getStep(step.id) ?? step, workflow: updated, action };
}

function truncateText(s: string | undefined, n = 200): string {
	const t = String(s ?? "");
	return t.length > n ? `${t.slice(0, n)}…` : t;
}

function wait(seconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/**
 * A retry waiting its interval (a judge's rejection, a timeout, a pipeline failure).
 * The wait is registered, so a paused Target can take it over (`holdRetryWaitsOf`):
 * the pause holds the retry at once, and the timer that ends later does nothing.
 */
interface RetryWait {
	workflowId: string;
	/** The `retry_at` the wait was scheduled with: the identity check after it. */
	scheduledRetryAt: string | null;
	timer: ReturnType<typeof setTimeout>;
	resolve: (proceed: boolean) => void;
	/** The launch the retry would make: held as it is when the pause takes the wait over. */
	launch: () => HeldLaunch | null;
	log: Logger;
}

const retryWaits = new Map<string, RetryWait>();

/**
 * Tests only: forgets what a hub keeps in its memory (the retry timers, the pipeline runs, the
 * launches in progress), as a stop does. A pipeline run is stopped without writing its outcome
 * (`abortRequested`), so the stored state is what the next boot reads.
 */
export function forgetInMemoryWorkForTests(): void {
	for (const waiting of retryWaits.values()) clearTimeout(waiting.timer);
	retryWaits.clear();
	for (const run of commandRuns.values()) {
		run.abortRequested = true;
		run.controller.abort();
	}
	commandRuns.clear();
	launchesInFlight.clear();
}

/**
 * Waits out a retry's interval, as `wait` does. Resolves true when the interval ended
 * and the retry may go on; false when a pause took the wait over, or was already in
 * force: the retry is then held, and the caller does nothing more.
 */
function waitForRetry(
	stepId: string,
	workflowId: string,
	scheduledRetryAt: string | null,
	seconds: number,
	launch: () => HeldLaunch | null,
	log: Logger,
): Promise<boolean> {
	const pausedTarget = pausedTargetOfWorkflow(workflowId);
	// Held only while the Target is really paused. While it resumes, a retry the release's run made waits its interval like
	// any retry: the guard lets the release's own launch go on and would answer "go on" here, which would drop the retry.
	if (pausedTarget && pauseHoldOf(pausedTarget) === "paused") {
		// The step may have been settled while the wait was starting (an abort, a reset, a forced status): then nothing is held.
		if (retryStillScheduled(getStep(stepId), scheduledRetryAt)) {
			const held = launch();
			if (held) holdLaunchIfPaused(workflowId, held, log);
		}
		return Promise.resolve(false);
	}
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			retryWaits.delete(stepId);
			resolve(true);
		}, seconds * 1000);
		retryWaits.set(stepId, { workflowId, scheduledRetryAt, timer, resolve, launch, log });
	});
}

/**
 * A paused Target takes over the retry waits of its workflows: each one is held now
 * (its operation, its replay data, its count given back) and its timer is cleared, so
 * nothing launches or cancels when the interval would have ended. Returns how many
 * retries were held.
 */
export function holdRetryWaitsOf(targetId: string, log: Logger): string[] {
	const taken: string[] = [];
	for (const [stepId, waiting] of [...retryWaits]) {
		if (pausedTargetOfWorkflow(waiting.workflowId)?.id !== targetId) continue;
		taken.push(stepId);
		// The step changed meanwhile (failed, reset, aborted, restarted): whoever changed it decided.
		if (!retryStillScheduled(getStep(stepId), waiting.scheduledRetryAt)) continue;
		const launch = waiting.launch();
		if (launch) holdLaunchIfPaused(waiting.workflowId, launch, log);
	}
	return taken;
}

/**
 * Releases the timers of the retry waits a pause took over: each one's interval ends with nothing
 * to do. Called once the pause is stored (in memory, so nothing to undo if the pause had not been).
 */
export function releaseRetryWaits(stepIds: readonly string[]): void {
	for (const stepId of stepIds) {
		const waiting = retryWaits.get(stepId);
		if (!waiting) continue;
		clearTimeout(waiting.timer);
		retryWaits.delete(stepId);
		waiting.resolve(false);
	}
}

/** The launch of a judge's retry after a rejection (`manual`: a ▶ run's), as `launchJudgeRetry` would make it. */
function judgeRetryLaunch(stepId: string, reason: string, manual: boolean): HeldLaunch | null {
	const step = getStep(stepId);
	if (!step) return null;
	const { operation, replay } = dispatchOperation(step, { resumeSession: true, retryReason: reason, ...(manual ? { manual: true } : {}) });
	return { stepId, kind: operation.kind, replay };
}

/** The launch of a timeout's retry, as `launchTimeoutRetry` would make it. */
function timeoutRetryLaunch(stepId: string): HeldLaunch | null {
	const step = getStep(stepId);
	if (!step) return null;
	const { operation, replay } = dispatchOperation(step, { resumeSession: true, manual: step.manualRun, timedOut: true });
	return { stepId, kind: operation.kind, replay };
}

/** The replay data of a pipeline's retry: its re-run needs nothing else (the pipeline and its inputs are on the step). */
function pipelineRetryReplay(step: Step): QuotaWaitReplay {
	return {
		mode: "exec",
		resumeSession: null,
		retryReason: null,
		timedOut: false,
		manual: step.manualRun === true,
		branchTask: null,
		recovery: null,
		recoveryId: null,
		stepStatus: step.status,
		workflowStatus: getWorkflow(step.workflowId)?.status ?? null,
		retryReleased: false,
		retry: true,
	};
}

/** The launch of a pipeline's retry, as `retryCommandStep` would make it. */
function pipelineRetryLaunch(stepId: string): HeldLaunch | null {
	const step = getStep(stepId);
	return step ? { stepId, kind: "pipeline", replay: pipelineRetryReplay(step) } : null;
}

/**
 * The identity check after a retry wait (plan 4.2.3). A retry runs only if the
 * step is still `pending` and still carries the wait that was scheduled for it.
 * Anything else means the step was changed during its wait (failed, reset,
 * aborted, restarted, or given a newer wait): whoever changed it has decided,
 * so this path must not dispatch.
 */
function retryStillScheduled(current: Step | null, scheduledRetryAt: string | null): current is Step {
	return current !== null && current.status === "pending" && current.retryAt === scheduledRetryAt;
}

/**
 * Logs a cancelled retry, then pauses its workflow if nothing else is in flight.
 */
function cancelRetry(stepId: string, workflowId: string, log: Logger): void {
	log(`step ${stepId} retry cancelled: the step changed while it was waiting`, "warning");
	pauseIfIdle(workflowId, log);
}

/**
 * A cancelled retry can leave its workflow `running` with nothing in flight, and
 * nothing would notice. In that case pause it, so the operator resumes it on
 * purpose. A workflow with a step still running, queued or held for review is
 * left as it is.
 */
function pauseIfIdle(workflowId: string, log: Logger): void {
	const workflow = getWorkflow(workflowId);
	if (!workflow || workflow.status !== "running") return;
	if (holdsOperation(workflowId)) return;
	const inFlight = listSteps(workflowId).some(
		(s) => s.status === "running" || s.status === "queued" || s.status === "waiting",
	);
	if (inFlight) return;
	setWorkflowStatus(workflowId, "paused");
	writeStatusMd(workflowId);
	log(`workflow ${workflowId} paused: a retry was cancelled and nothing else is in flight`, "warning");
}

/**
 * Boot check for retry waits (plan 4.2.5). A wait's timer lives in memory, so a
 * `pending` step that still carries `retry_at` when the hub starts has no timer
 * behind it. Its wait is cleared and NOTHING is dispatched: the engine only
 * dispatches on Start, Resume or a live callback, and a re-run nobody asked for
 * could run a step the operator did not expect. A running workflow left with
 * nothing in flight is paused, so the operator resumes it on purpose. Returns
 * how many waits were interrupted.
 */
export function reconcileOrphanRetryWaits(log: Logger): number {
	const affected = new Set<string>();
	let cleared = 0;
	for (const orphan of listOrphanRetryWaits()) {
		// A paused Target keeps its retry: it is held below, with its reason, and is not an interruption.
		if (pausedTargetOfWorkflow(orphan.workflowId)) continue;
		if (!clearRetryWaitOf(orphan.id)) continue;
		log(`retry wait of step ${orphan.id} was interrupted by a restart; press Start to run it`, "warning");
		affected.add(orphan.workflowId);
		cleared++;
	}
	for (const workflowId of affected) {
		pauseIfIdle(workflowId, log);
		writeStatusMd(workflowId);
	}
	holdWorkOfPausedTargets(log);
	return cleared;
}

/**
 * The launch a retry a stop left owed makes, as its retry wait would have made it: a command
 * step's pipeline, or an agent's judged retry (with the judge's reason) or timed-out one.
 */
function retryLaunchOf(step: Step): HeldLaunch | null {
	if (step.kind === "command") return pipelineRetryLaunch(step.id);
	if (step.retryReason !== null) return judgeRetryLaunch(step.id, step.retryReason, step.manualRun);
	return timeoutRetryLaunch(step.id);
}

/**
 * The launch a judge or a branch agent makes, from its phase and task: the same options the quota
 * wait's fallback (`currentRunOperation`) reads for a step whose run record is not its own.
 */
function judgeOrBranchLaunchOf(step: Step): HeldLaunch {
	const branch = step.phase === "on_success" || step.phase === "on_failure" ? step.phase : null;
	const task = branch === "on_success" ? step.onSuccessTask : branch === "on_failure" ? step.onFailureTask : null;
	const { operation, replay } = dispatchOperation(step, {
		mode: step.phase === "judge" ? "judge" : "exec",
		manual: step.manualRun === true,
		...(branch && task ? { branchTask: { branch, task } } : {}),
	});
	return { stepId: step.id, kind: operation.kind, replay };
}

/**
 * The engine's next launch, as `holdIfTargetPaused` and `startCommandStep` store it when it is
 * held: the turn (a command step's pipeline, or an agent's exec that is not a ▶ run), with no step.
 */
function turnLaunchOf(step: Step): HeldLaunch {
	if (step.kind === "command") return { stepId: null, kind: "exec", replay: { command: true } };
	const { operation, replay } = dispatchOperation(step, {});
	const turn = operation.kind === "exec" && !operation.manual;
	return { stepId: turn ? null : step.id, kind: operation.kind, replay };
}

/**
 * The boot repair of paused Targets (target-pause.ts). Launches nothing and
 * holds each launch once:
 *  - a pending step a stop left with its retry wait (`retry_at`, no timer) is held with its
 *    retry and reason, whatever its workflow's status is;
 *  - a running workflow with nothing in flight and nothing held gets its owed launch held: the
 *    retry it took (a counted retry with no hold yet), or else the engine's turn.
 * A workflow whose Target is not paused is not touched. Returns how many launches it held.
 */
function holdWorkOfPausedTargets(log: Logger): number {
	let held = 0;
	for (const workflow of listWorkflows()) {
		if (!pausedNowOf(workflow.id)) continue;
		// A quota wait owns its workflow's launch (rearmQuotaWaits re-arms it after this repair): nothing is held here.
		if (getActiveQuotaWait(workflow.id)) continue;
		const steps = listSteps(workflow.id);
		for (const step of steps) {
			if (step.status !== "pending" || step.retryAt === null) continue;
			const launch = retryLaunchOf(step);
			if (launch && holdLaunchIfPaused(workflow.id, launch, log)) held++;
		}
		// A run the broker may have taken before the hub marked its step `queued`: a dispatch writes its run record,
		// sends the request, and only then marks the step `queued`. A step that still reads `pending` with a record of
		// its own dispatch (not started, not deferred to a quota wait, not held by a Target) has its run in flight:
		// it is marked `queued`, so the broker's callbacks are accepted, and the queued safety net fails it if the
		// broker never had the run. Nothing is held for it. A workflow that holds an operation is left alone.
		if (workflow.status === "running" && !holdsOperation(workflow.id)) {
			for (const step of steps) {
				if (step.status !== "pending" || step.retryAt !== null || step.kind === "command") continue;
				const record = getStepRunRecord(step.id);
				if (!record || record.tokenHash !== hashRunToken(step.callbackToken)) continue;
				if (record.started || record.deferredWaitId !== null || record.targetHeld || record.dispatchedAt === "") continue;
				markStepQueued(step.id, step.manualRun);
				log(`step ${step.id} of workflow ${workflow.id}: its run was sent before the stop, so it is in flight (queued) under the paused Target`, "warning");
			}
		}
		// A judge or a branch agent the stop left `running` in its phase: the stored run record says whether
		// its own run was sent. If not, nothing is in flight and its launch is held as the guard would hold it;
		// if so, the broker has it and its callback settles it.
		for (const step of steps) {
			if (step.status !== "running" && step.status !== "queued") continue;
			const phaseKind = step.phase === "judge" ? "judge" : isBranchPhase(step.phase) ? "branch" : null;
			if (phaseKind === null) continue;
			const record = getStepRunRecord(step.id);
			if (record && record.tokenHash === hashRunToken(step.callbackToken) && record.operation.kind === phaseKind) continue;
			const launch = judgeOrBranchLaunchOf(step);
			if (launch.kind === phaseKind && holdLaunchIfPaused(workflow.id, launch, log)) held++;
		}
		if (workflow.status !== "running" || holdsOperation(workflow.id)) continue;
		// Read again: a run marked `queued` above is in flight, and the turn waits for it.
		if (listSteps(workflow.id).some((s) => s.status === "running" || s.status === "queued" || s.status === "waiting")) continue;
		const next = nextPendingStep(workflow.id, heldStepIdsOf(workflow.id));
		if (!next) continue;
		const launch = next.retryCount > 0 ? retryLaunchOf(next) : turnLaunchOf(next);
		if (launch && holdLaunchIfPaused(workflow.id, launch, log)) held++;
	}
	return held;
}

/**
 * Fails a workflow at a step with a message, keeping the .md and log in sync.
 * Used by every judge-path dead end.
 *
 * Reports the failure itself, because two of its dead ends (a judge that
 * couldn't run, a verdict that wouldn't parse) reported nothing at all before —
 * leaving the step reading `running` upstream forever. `report: false` is for
 * the one caller that emits a richer event of its own (a judge REJECTION knows
 * the verdict's reason; this function only sees a message).
 */
function failWorkflowAt(
	stepId: string,
	workflowId: string,
	error: string,
	log: Logger,
	options: { report?: boolean; recover?: boolean } = {},
): void {
	// A step going into a recovery keeps the result it was judged on: that result
	// is what the recovery agent has to read. Without a recovery the row is
	// written exactly as before.
	const kept = options.recover ? (getStep(stepId)?.result ?? undefined) : undefined;
	keepFailedAttemptAtFailure(stepId, error);
	completeStep(stepId, { ok: false, error, ...(kept !== undefined ? { result: kept } : {}) });
	// `recover`: the caller is about to start a Failure recovery for this step.
	setWorkflowStatus(workflowId, options.recover ? "recovering" : "failed");
	const failed = options.report === false ? null : getStep(stepId);
	if (failed) {
		reportStepEvent(failed, "step.failed", {
			phase: "judge",
			duration_ms: stepDurationMs(failed),
			retry_count: failed.retryCount,
			max_retries: failed.maxRetries,
			error: reportError(failed, "judge", "judge_unusable", error),
		});
	}
	writeStatusMd(workflowId);
	log(`workflow ${workflowId} failed at step ${stepId}: ${error}`, "error");
}

/**
 * Re-reads a step right after dispatching it and, if the dispatch failed
 * synchronously (hook rejected/unreachable → `dispatchStep` already marked the
 * step `failed`), fails the workflow instead of leaving it stuck `running`
 * with nothing in flight.
 */
function failWorkflowIfDispatchDied(stepId: string, workflowId: string, what: string, log: Logger): void {
	const after = getStep(stepId);
	if (after?.status === "failed") {
		setWorkflowStatus(workflowId, "failed");
		// A hook that was down when we tried to dispatch is the failure mode most
		// worth seeing on a fleet dashboard, and it was the one that reported
		// nothing: `dispatchStep` marks the step failed without going through any
		// callback, so no other emit site is ever reached.
		reportStepEvent(after, "step.failed", {
			phase: after.phase,
			duration_ms: stepDurationMs(after),
			retry_count: after.retryCount,
			max_retries: after.maxRetries,
			error: reportError(after, after.phase, "dispatch_failed", `${what}: ${after.error ?? "unknown"}`),
		});
		log(`workflow ${workflowId} failed: ${what} for step ${stepId} could not be dispatched (${after.error})`, "error");
	}
	writeStatusMd(workflowId);
}

/**
 * Applies a step's job outcome (called from the /api/steps/:id/result
 * callback route). Three shapes of callback land here:
 *
 *  - on-demand ▶ runs (`manualRun`): stay outside the sequential engine for
 *    status (they never touch workflow status beyond a reconcile, and never
 *    advance), but share its one Claude session and are still judged when the
 *    step has acceptance criteria — routed to `onManualRun`.
 *  - the `judge` phase: the payload is a self-evaluation verdict, not a
 *    result — routed to `onJudgeVerdict`.
 *  - the `exec` phase (a normal sequential step's work): on failure the
 *    workflow stops; on success it chains the session and then either runs the
 *    judge (if the step has acceptance criteria) or, with no criteria, behaves
 *    exactly as before — mark done and `advance()` to the next step.
 */

// ---------------------------------------------------------------------------
// Activity reporting hooks (docs/report-server.es.html §7). Every helper is a
// best-effort no-op when reporting is disabled and never throws into the engine
// — reporting must not change a workflow's outcome. Only `task` steps are
// reported; the hub-owned `context` step is plumbing, not work.
// ---------------------------------------------------------------------------

// --- the plan snapshot ------------------------------------------------------
//
// Lifecycle events say what HAPPENED. They cannot say what the workflow IS.
//
// Three things broke because of that gap. A step edited, removed or reordered
// emitted nothing at all, so the server's step list drifted from the operator's
// and never came back. A lifecycle event that simply never arrived — hub
// restarted mid-run, queue parked on a 4xx — left the last event standing as
// the truth forever, which is how a step that finished locally kept reading
// `running` upstream. And a `pending` step emits nothing until it runs, so the
// plan ahead of the cursor was invisible.
//
// So the plan is reported as a SNAPSHOT of the whole step list, taken at the
// one place every mutation already funnels through (`writeStatusMd`). It
// carries every field the canvas lays out from, which is what lets the server
// redraw the operator's canvas rather than approximate it. And it self-heals:
// a lost event is corrected by the next snapshot instead of living forever.
//
// The events stay — they are the timeline, the durations and the token
// attribution, and a snapshot can't reconstruct any of those. The snapshot is
// what makes them non-load-bearing for correctness.

/** Longest description/criterion carried in a snapshot; matches `step.added`'s cap. */
const PLAN_TEXT_MAX = 300;

/**
 * Content digest of the last plan reported per workflow, so the ~40
 * `writeStatusMd` calls collapse into one event per actual change. A workflow
 * polled for an hour with nothing happening emits nothing.
 */
const lastPlanDigest = new Map<string, string>();

/** Forget a workflow's snapshot digest — it's gone, and the map must not outlive it. */
function forgetPlanDigest(workflowId: string): void {
	lastPlanDigest.delete(workflowId);
}

/** Test hook so a test can simulate a daemon restart, where this in-memory cache starts empty. */
export function resetPlanDigestCacheForTests(): void {
	lastPlanDigest.clear();
}

/**
 * The `workflow.plan` snapshot (and the digest it is deduplicated by). The
 * status may be `recovering` while a Failure recovery runs; `recovery_model` and
 * `recovery_effort` are the model and effort it runs with (null = the CLI
 * default; contract row E5).
 */
function planPayload(workflow: Workflow, steps: readonly Step[]): Record<string, unknown> {
	return {
		name: workflow.name,
		status: workflow.status,
		status_manual: workflow.statusManual === true,
		recovery_model: workflow.recoveryModel ?? null,
		recovery_effort: workflow.recoveryEffort ?? null,
		// The Failure recovery's agent (contract A3): null = the workflow's own agent.
		recovery_agent: workflow.recoveryRunner ?? null,
		steps: steps.map(planStep),
		// Usage protection (contract row S2): the wait holding the workflow, so the
		// server's latest snapshot alone tells the current wait. Kept LAST: see `planDigest`.
		quota_wait: quotaWaitSnapshot(workflow.id),
	};
}

/**
 * The workflow's quota wait as the server sees it (contract rows S2 and S3):
 * the G5 `workflow.quota_wait` data with state `waiting`, or null. A wait being
 * launched right now (claimed by a recheck) already reads null: the workflow is
 * back to `running` and its `cleared` event follows once the launch is done.
 */
export function quotaWaitSnapshot(workflowId: string): Record<string, unknown> | null {
	const wait = getActiveQuotaWait(workflowId);
	return wait && wait.claimedAt === null ? quotaWaitEventData(wait, "waiting", null) : null;
}

/**
 * What a plan is deduplicated by: its JSON, without `quota_wait` while that is
 * null. A plan without a wait then digests exactly as it did before the field
 * existed, so the first boot of a hub that learned it does not re-send every
 * workflow's plan (`announceWorkflows`); a wait starting, changing or clearing
 * still changes the digest, so each of those goes out once.
 */
function planDigest(payload: Record<string, unknown>): string {
	const plan = withoutNullEfforts(payload);
	if (plan.quota_wait !== null && plan.quota_wait !== undefined) return JSON.stringify(plan);
	const { quota_wait: _none, ...rest } = plan;
	return JSON.stringify(rest);
}

/**
 * A meta or plan payload as its digest sees it: without a null
 * `recovery_effort`, and without the null `standalone_effort` of its steps. The
 * payload itself always carries both (an explicit null is how the server learns
 * that one was cleared, contract row E5), but a workflow that has never had an
 * effort keeps the digest it had before efforts existed, so upgrading the hub
 * does not re-send every workflow's metadata and plan once.
 */
function withoutNullEfforts(payload: Record<string, unknown>): Record<string, unknown> {
	// A null `recovery_agent` (the workflow's own agent, contract A3) is dropped the same way: a workflow that has never
	// had a recovery agent keeps the digest it had before the field existed, so a hub upgrade does not re-send it.
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(payload)) {
		if ((key === "recovery_effort" || key === "recovery_agent") && (value === null || value === undefined)) continue;
		out[key] = value;
	}
	if (!Array.isArray(out.steps)) return out;
	return {
		...out,
		steps: (out.steps as Record<string, unknown>[]).map((step) => {
			if (step.standalone_effort !== null) return step;
			const { standalone_effort: _none, ...others } = step;
			return others;
		}),
	};
}

/** One step, as the canvas needs to see it (mirrors `CanvasStep` in the UI). */
function planStep(step: Step): Record<string, unknown> {
	return {
		step_id: step.id,
		kind: step.kind,
		order_index: step.orderIndex,
		description: step.description.slice(0, PLAN_TEXT_MAX),
		status: step.status,
		// What a `running` step is actually on — this is what turns the judge
		// circle on in the canvas, and nothing else reports it.
		phase: step.phase,
		acceptance_criteria: step.acceptanceCriteria ? step.acceptanceCriteria.slice(0, PLAN_TEXT_MAX) : null,
		manual_review: step.manualReview === true,
		use_subagent: step.useSubagent !== false,
		manual_run: step.manualRun === true,
		max_retries: step.maxRetries ?? 0,
		retry_count: step.retryCount ?? 0,
		// Failure recovery (contract with target-server): the per-step toggle, its
		// budget and how much of it is used.
		recover_on_failure: step.recoverOnFailure === true,
		max_recoveries: step.maxRecoveries ?? 1,
		recovery_count: step.recoveryCount ?? 0,
		// When the next attempt is due (null outside a retry wait). It rides in the
		// snapshot written right after `beginRetry`, so the target-server can show the wait.
		retry_at: step.retryAt ?? null,
		selected: step.selected === true,
		started_at: step.startedAt,
		finished_at: step.finishedAt,
		// A command step: its pipeline and its branch agents, so the server canvas
		// can draw the agents beside the card (docs/pipelines.md, "Branch agents").
		// `branch_failed` says whether the agent itself failed, which the phase alone
		// cannot tell from a pipeline that is still red after the agent's turn.
		...(step.kind === "command"
			? {
					pipeline_id: step.pipelineId,
					pipeline_name: pipelineNameOf(step.pipelineId),
					on_success_task: step.onSuccessTask ? step.onSuccessTask.slice(0, PLAN_TEXT_MAX) : null,
					on_failure_task: step.onFailureTask ? step.onFailureTask.slice(0, PLAN_TEXT_MAX) : null,
					branch_failed:
						step.status === "failed" &&
						isBranchPhase(step.phase) &&
						(/^on-(success|failure) agent failed/.test(step.error ?? "") || step.error === "aborted" || /^timeout/.test(step.error ?? "")),
				}
			: {}),
		// A standalone step's own settings, as set: null = inherited from the workflow.
		...standaloneWireFields(step),
	};
}

/**
 * Emit the workflow's current plan, unless it is byte-identical to the last one
 * we sent. Best-effort and never throws, like every other hook in this section.
 *
 * Unlike `reportStepEvent` this includes the hub-owned `context` step: the
 * canvas draws it as the card pinned above step 1, so leaving it out would draw
 * a different workflow than the operator sees.
 *
 * Two layers of dedup, for two different lifetimes. `lastPlanDigest` is an
 * in-memory fast path: the ~40 `writeStatusMd` calls a workflow gets while
 * polling with nothing happening collapse into zero DB reads, not just zero
 * emits. `reported_plan_digest` (db.ts) is its persisted twin, consulted only
 * on a miss (a real change, or the first time THIS process has looked at the
 * workflow) — which is exactly what happens for every workflow right after a
 * restart, since `lastPlanDigest` starts empty. Without it, `announceWorkflows`
 * would re-send every existing plan on every daemon start; with it, a restart
 * sees the persisted digest still matches and skips the emit, while a plan
 * that genuinely changed while the hub was down still goes out. The persisted
 * digest is written on every successful emit, from any caller, not just the
 * startup announce — that's what keeps it correct between restarts.
 *
 * Decided by the effective report config, like every other emit: a hub linked
 * only by device link (no legacy URL) reports its plans to the linked server.
 * It used to read the legacy config, so such a hub never sent `workflow.plan`
 * and the dashboard drew its workflows without steps. An unlinked hub gets the
 * legacy config back from `loadEffectiveReportConfig`, so nothing changes there.
 */
function reportPlan(workflow: Workflow, steps: readonly Step[]): void {
	const rc = loadEffectiveReportConfig();
	if (!rc.enabled) return;
	try {
		const payload = planPayload(workflow, steps);
		const body = planDigest(payload);
		if (lastPlanDigest.get(workflow.id) === body) return;
		if (getReportedDigests(workflow.id).plan === body) {
			lastPlanDigest.set(workflow.id, body);
			return;
		}
		lastPlanDigest.set(workflow.id, body);
		reportEmit("workflow.plan", { workflowId: workflow.id, data: payload }, rc);
		setReportedDigests(workflow.id, { plan: body });
	} catch {
		// Reporting is best-effort: a snapshot that can't be built is skipped.
	}
}

/**
 * Records a workflow status transition on the wire.
 *
 * This wraps db.ts's writer rather than sitting at its ~19 call sites: every
 * pause, resume, restart, abort, manual-review hold, override and heal writes
 * through here, and before this wrapper only two of them reported. Wrapping is
 * also what keeps `manual` honest — the flag was in the contract from the start
 * but nothing ever set it, because the one emit site was the engine's.
 *
 * A no-op transition (same status written again, which `reconcileStatus` does
 * routinely) emits nothing.
 */
function setWorkflowStatus(id: string, status: WorkflowStatus, options: { manual?: boolean } = {}): void {
	const before = getWorkflow(id)?.status ?? null;
	setWorkflowStatusRow(id, status, options);
	if (before === status) return;
	reportEmit("workflow.status_changed", {
		workflowId: id,
		data: { from: before, to: status, manual: options.manual === true },
	});
	if (statusListener) {
		// Same reason as the emit above: every transition passes here, so this is
		// the one place a listener sees them all. Whatever it does must never
		// break the engine path that changed the status.
		try {
			statusListener({ workflowId: id, from: before, to: status, manual: options.manual === true });
		} catch {
			// The listener logs its own failures.
		}
	}
	// Not running any more (a step ended for good, a manual review, a pause, a quota wait, the end of the run):
	// a pending agent change of the workflow is applied now, when nothing of it is in flight (B1, B2).
	if (status !== "running") settleAgentChange(id);
}

/** A workflow's status transition, as `setWorkflowStatusListener` sees it. */
export interface WorkflowStatusChange {
	workflowId: string;
	/** Null only if the row was missing before the write. */
	from: WorkflowStatus | null;
	to: WorkflowStatus;
	/** The operator's status override (`forceWorkflowStatus`). */
	manual: boolean;
}

export type WorkflowStatusListener = (change: WorkflowStatusChange) => void;
let statusListener: WorkflowStatusListener | null = null;

/**
 * Registers the one listener told of every real workflow status transition —
 * the engine's, the run controls' and the operator's override alike; a
 * re-write of the same status is not one. Called synchronously right after the
 * write, possibly inside a transaction, so it must be quick and must not
 * dispatch anything itself: target-wake.ts queues a row and delivers later.
 * `null` removes it.
 */
export function setWorkflowStatusListener(listener: WorkflowStatusListener | null): void {
	statusListener = listener;
}

/** Duration of a step, ms, if both timestamps are present. */
function stepDurationMs(step: Step): number | null {
	if (!step.startedAt || !step.finishedAt) return null;
	const ms = Date.parse(step.finishedAt) - Date.parse(step.startedAt);
	return Number.isFinite(ms) ? ms : null;
}

/** The structured §7.3 error object from an engine outcome + step. */
function reportError(step: Step, phase: StepPhase, kind: string, message: string | undefined) {
	const MAX = 2_048;
	const text = (message ?? "").slice(0, MAX);
	return {
		phase,
		kind,
		message: text,
		retryable: step.retryCount < step.maxRetries,
		retry_count: step.retryCount,
		max_retries: step.maxRetries,
		started_at: step.startedAt,
		finished_at: step.finishedAt,
	};
}

/**
 * The name of the local pipeline `id` points at, or null when there is none or
 * it no longer exists. Command steps report it beside `pipeline_id`, so a server
 * can label the step without a copy of this hub's pipeline catalog.
 */
function pipelineNameOf(id: string | null): string | null {
	return id ? (getPipeline(id)?.name ?? null) : null;
}

/** Emit a step lifecycle event. `step` is re-read by the caller after settling so timestamps are fresh. */
function reportStepEvent(step: Step, kind: string, data: Record<string, unknown>): void {
	// Command steps report too (docs/pipelines.md, "Reporting"); only the hub-owned
	// context step stays silent, as it always has.
	if (step.kind === "context") return;
	reportEmit(kind, {
		workflowId: step.workflowId,
		sessionId: step.sessionId,
		data: {
			step_id: step.id,
			order_index: step.orderIndex,
			// Command steps are marked on every event, so a consumer can tell a pipeline from an agent run.
			...(step.kind === "command"
				? { kind: "command", pipeline_id: step.pipelineId, pipeline_name: pipelineNameOf(step.pipelineId) }
				: {}),
			...(kind === "step.started" && step.kind === "standalone" ? standaloneStart(step) : {}),
			...data,
		},
	});
}

/** What the `step.started` of a standalone step says it runs with. Read from its settings, not its hook: the hook is refreshed only by the dispatch that follows. */
function standaloneStart(step: Step): Record<string, unknown> {
	const workflow = getWorkflow(step.workflowId);
	const runs = workflow ? standaloneRuntime(step, workflow) : null;
	return {
		standalone: true,
		runner: runs?.runner ?? step.standaloneRunner,
		model: runs?.model ?? step.standaloneModel,
		effort: runs?.effort ?? step.standaloneEffort,
	};
}

/**
 * Emit a usage snapshot for a step's session. Reads the transcript (via
 * readTokenUsage) only when reporting is enabled, so a default install pays
 * nothing here.
 *
 * The payload's shape — and in particular WHICH number `input_tokens` is — is
 * `usageSnapshot` in transcript.ts, so the figures the server tiles show are
 * the same ones the operator's own client shows for that session.
 *
 * A standalone step reports its OWN session, marked as such (`step_id`,
 * `standalone`), so the server never takes it for the workflow's conversation.
 */
function reportUsageSnapshot(workflow: Workflow, step: Step): void {
	const rc = loadEffectiveReportConfig();
	if (!rc.enabled) return;
	const sessionId = stepSession(step, workflow);
	if (!sessionId) return;
	// The agent the session belongs to (B6): the usage names the CLI that ran it, not the workflow's current one.
	const runtime = conversationRuntimeOf(step, workflow);
	const workdir = runtime.workdir;
	if (!workdir) return;
	const standalone = step.kind === "standalone";
	const marks = standalone ? { step_id: step.id, standalone: true } : {};
	try {
		const u = readTokenUsage(workdir, sessionId, runtime.harness);
		reportEmit(
			"usage.snapshot",
			{
				workflowId: workflow.id,
				sessionId,
				data: { ...usageSnapshot(u, runtime.harness), ...marks },
			},
			rc,
		);
		// A linked `full` consent sends every prose turn. The parser excludes
		// tool calls, hidden thinking and transport records.
		if (rc.includeConversations !== "off") {
			const data = {
				...conversationSnapshotPayload(
					workdir,
					sessionId,
					rc.includeConversations,
					u.turns,
					// The transcript's place depends on the agent, and a standalone step's
					// need not be its workflow's.
					standalone || runtime.harness === "codex" ? sessionTranscriptFile(workdir, sessionId, runtime.harness) : undefined,
					runtime.harness ?? "claude",
				),
				...marks,
			};
			reportEmit(
				"conversation.snapshot",
				{ workflowId: workflow.id, sessionId, data },
				rc,
			);
		}
	} catch {
		// Transcript unreadable (never dispatched, sandbox, etc.) — skip silently.
	}
}

/**
 * Build the report-safe prose payload from the same transcript a workflow
 * resumes. `file` is that transcript when the caller knows where it is (null =
 * there is none); omitted, it is looked up as a Claude or free-code session.
 */
export function conversationSnapshotPayload(
	workdir: string,
	sessionId: string,
	mode: "digest" | "full",
	turns: number,
	file?: string | null,
	runner: string = "claude",
): Record<string, unknown> {
	const data: Record<string, unknown> = { turns, mode };
	if (mode !== "full" || file === null) return data;
	const transcript = file ?? (sessionId.endsWith(".jsonl") && path.isAbsolute(sessionId)
		? sessionId
		: transcriptPath(workdir, sessionId));
	const preview = readConversationPreview({
		// The agent that ran the session (contract B6): its transcript is read in that agent's format.
		runner: runner as PublishableRunner,
		sessionId,
		path: transcript,
		workdir,
		title: "",
		updatedAt: "",
		sizeBytes: 0,
	} satisfies ConversationSummary, Number.MAX_SAFE_INTEGER);
	data.text = preview.text;
	return data;
}

/**
 * The result callback of a step's run. Once it has been handled the workflow may be at rest, so a pending
 * agent change of it is applied then (B1); the engine's own launches apply it first (`advance`).
 */
export async function onStepResult(stepId: string, outcome: RunOutcome, cfg: HubConfig, log: Logger): Promise<void> {
	try {
		await onStepResultBody(stepId, outcome, cfg, log);
	} finally {
		const workflowId = getStep(stepId)?.workflowId;
		if (workflowId) settleAgentChange(workflowId, log, cfg);
	}
}

async function onStepResultBody(stepId: string, outcome: RunOutcome, cfg: HubConfig, log: Logger): Promise<void> {
	acceptInFlightRun(stepId);
	let step = getStep(stepId);
	if (!step) return;
	// The result of an unconfirmed Start launch that reported in: the step is followed (followUnconfirmedLaunch).
	if (step.status === "failed" && followUnconfirmedLaunch(stepId)) step = getStep(stepId) ?? step;
	// A step only awaits a result callback while it's `running` or `queued`. If
	// it's neither it was already resolved another way — aborted via the
	// "Abort" action (`failRunningStep`), timed out by the stale-step sweep
	// (`expireStale`), or reset by a restart. Drop the late callback so it
	// can't corrupt the step's new state (e.g. a stale judge verdict landing on
	// a step that's since been re-run). A `queued` step accepting its result
	// here means the broker's `started` callback was lost in flight (the run
	// began and finished without us hearing the start); `completeStep`/
	// `markStepJudging` both accept `queued`, so we settle it directly rather
	// than dropping it — losing the start is not a reason to lose the result.
	if (step.status !== "running" && step.status !== "queued") return;
	// An Abort is waiting on the broker for this very step. Killing the agent makes
	// the broker report the run as failed, and that callback can land before
	// `abortStep` gets its verdict: settling it here would fail the step as "run
	// failed" (or spend a retry re-dispatching what the operator just killed) and
	// leave the abort with nothing to settle. `abortStep` owns the outcome.
	if (abortingSteps.has(stepId)) {
		log(`step ${stepId} result ignored: its abort is in progress`);
		return;
	}

	// Rule H2: the provider's usage limit cut this run. With protection on for
	// its harness the workflow waits for quota instead of failing — no retry, no
	// Failure recovery, no on-failure agent — and the resume continues the cut
	// work. Protection off, or the cut after the last allowed resume, goes on
	// below as any failed run does (the latter with a clear reason).
	if (!outcome.ok && outcome.usageLimit) {
		const cut = await holdRunCutByUsageLimit(step, outcome, log);
		if (cut.held) return;
		outcome = cut.outcome;
	}

	// A command step's branch agent answered. No judge, manual run or not.
	if (step.kind === "command") {
		if (isBranchPhase(step.phase)) await onBranchResult(step, outcome, cfg, log);
		return;
	}

	// On-demand ▶ run: outside the sequential engine, but still judged if the
	// step carries acceptance criteria.
	if (step.manualRun) {
		await onManualRun(step, outcome, cfg, log);
		return;
	}

	// This callback is the self-evaluation verdict, not the step's result.
	if (step.phase === "judge") {
		await onJudgeVerdict(step, outcome, cfg, log);
		return;
	}

	// --- exec phase: the step's actual work finished ---
	if (!outcome.ok) {
		// Chain the session even on the failure path. A failed run still HAPPENED:
		// it started (or resumed) a conversation, said things in it, and
		// `completeStep` stores its id on the step row. Leaving the workflow's
		// `lastSessionId` behind made the hub's two answers to "which session is
		// this workflow on" disagree — the next dispatch reads
		// `workflow.lastSessionId` (runner.ts) while the UI's "Open conversation"
		// reads `latestStepSession()` (server.ts), so after a failure the operator
		// was shown one conversation and the retry resumed a different, older one.
		recordSession(step, outcome.sessionId);
		completeStep(stepId, outcome);
		setWorkflowStatus(step.workflowId, "failed");
		writeStatusMd(step.workflowId);
		const failed = getStep(stepId) ?? step;
		const wf = getWorkflow(step.workflowId);
		reportStepEvent(failed, "step.failed", {
			phase: "exec",
			duration_ms: stepDurationMs(failed),
			retry_count: failed.retryCount,
			max_retries: failed.maxRetries,
			error: reportError(failed, "exec", "agent_error", outcome.error),
		});
		if (wf) reportUsageSnapshot(wf, failed);
		log(`workflow ${step.workflowId} failed at step ${stepId}: ${outcome.error}`, "error");
		return;
	}
	// Chain the session now — the judge (and any retry) resumes this same one.
	recordSession(step, outcome.sessionId);

	// No acceptance criteria → no judge; accept the result as before.
	if (!step.acceptanceCriteria) {
		// …unless the step is gated: this is exactly the moment it would have gone
		// `done` and the engine would have advanced, so it holds here instead.
		if (step.manualReview && (await holdForManualReview(step, { result: outcome.result, sessionId: outcome.sessionId }, log))) {
			return;
		}
		completeStep(stepId, outcome);
		storeStandaloneReport(stepId);
		writeStatusMd(step.workflowId);
		const done = getStep(stepId) ?? step;
		const wf = getWorkflow(step.workflowId);
		reportStepEvent(done, "step.done", {
			duration_ms: stepDurationMs(done),
			retry_count: done.retryCount,
			result_len: outcome.result?.length ?? 0,
		});
		if (wf) reportUsageSnapshot(wf, done);
		await advance(step.workflowId, cfg, log);
		return;
	}

	// Keep the result, move into the judge phase, and dispatch the self-eval.
	markStepJudging(stepId, { result: outcome.result, sessionId: outcome.sessionId });
	writeStatusMd(step.workflowId);
	const workflow = getWorkflow(step.workflowId);
	const judging = getStep(stepId);
	if (!workflow || !judging) return;
	await launchJudge(judging, workflow, cfg, log);
}

/**
 * The launch of a step's judge, its exec result already stored and the step in
 * its judge phase (`markStepJudging`): shared by the engine (`onStepResult`),
 * a ▶ run (`onManualRun`) and the resume of a judge a quota wait deferred
 * (`quotaCleared`), which never re-runs the work being judged.
 */
async function launchJudge(
	judging: Step,
	workflow: Workflow,
	cfg: HubConfig,
	log: Logger,
	quotaCleared = false,
	/** Rule H2: a judge cut by the usage limit simply runs again; this carries its cut count on. */
	cutResume?: QuotaCutResume,
): Promise<void> {
	const stepId = judging.id;
	const manual = judging.manualRun === true;
	const launch = await dispatchStep(judging, workflow, cfg, log, {
		mode: "judge",
		quotaCleared,
		...(cutResume ? { cutResume } : {}),
		// Only once the quota gate let the judge through. A deferred judge keeps
		// the exec result it grades (stored above): its launch never re-runs the work.
		onLaunch: (launching) => {
			log(`step ${stepId}${manual ? " (on-demand run)" : ""} done, dispatching judge`);
			// The judge is a second job on the same step, and until now it was invisible:
			// every `step.started` on the wire said `phase: "exec"`, so a step being
			// judged was indistinguishable from a step still being worked on — and the
			// canvas can't light its judge circle without knowing.
			reportStepEvent(launching, "step.started", {
				phase: "judge",
				...(manual ? { manual_run: true } : {}),
				acceptance_criteria: launching.acceptanceCriteria,
				attempt: launching.retryCount + 1,
				max_retries: launching.maxRetries,
			});
			return launching;
		},
	});
	if (launch === "deferred" || launch === "cancelled" || launch === "held") return;
	if (manual) {
		// If the judge dispatch died synchronously it already marked the step failed;
		// otherwise it's `running` in its judge phase and we just refresh the .md.
		if (getStep(stepId)?.status === "failed") settleManual(judging.workflowId, log);
		else writeStatusMd(judging.workflowId);
		return;
	}
	failWorkflowIfDispatchDied(stepId, judging.workflowId, "judge", log);
}

/** Terminal bookkeeping for an on-demand ▶ run: reconcile the workflow badge from the steps and rewrite the .md. A manual run never sets the workflow to running, so this is all it ever does to workflow status. */
function settleManual(workflowId: string, log: Logger): void {
	reconcileStatus(workflowId, log);
	writeStatusMd(workflowId);
}

/**
 * Handles an on-demand ▶ run's callback. It stays out of the sequential engine
 * (never advances, never sets the workflow `running`/`failed` — only a
 * reconcile at the end), but a step WITH acceptance criteria is still judged,
 * and a rejected verdict retries the same step up to its budget — exactly like
 * the engine, on the workflow's one shared session. A step without criteria is
 * recorded as-is.
 */
async function onManualRun(
	step: Step,
	outcome: { ok: boolean; result?: string; error?: string; sessionId?: string },
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	// The callback is this manual run's self-evaluation verdict, not its result.
	if (step.phase === "judge") {
		await onManualJudgeVerdict(step, outcome, cfg, log);
		return;
	}

	// --- exec phase: the manual run's actual work finished ---
	if (!outcome.ok) {
		completeStep(step.id, outcome);
		// A ▶ run stays out of the engine for STATUS, but it is still real work on
		// a real step: it burned tokens and it changed the step's state, so it
		// reports like any other run. `manual_run` is what tells the two apart.
		{
			const failed = getStep(step.id) ?? step;
			const wf = getWorkflow(step.workflowId);
			reportStepEvent(failed, "step.failed", {
				phase: "exec",
				manual_run: true,
				duration_ms: stepDurationMs(failed),
				retry_count: failed.retryCount,
				max_retries: failed.maxRetries,
				error: reportError(failed, "exec", "agent_error", outcome.error),
			});
			if (wf) reportUsageSnapshot(wf, failed);
		}
		log(`step ${step.id} (on-demand run) failed (${outcome.error})`);
		settleManual(step.workflowId, log);
		return;
	}
	// Chain the shared session now — the judge (and any retry) resumes this same
	// one, and a later step or ▶ run continues the same conversation.
	recordSession(step, outcome.sessionId);
	// No acceptance criteria → no judge; record the result as-is (unchanged)…
	if (!step.acceptanceCriteria) {
		// …unless the step is gated, in which case it holds here for its human
		// instead of being recorded done — same rule as the engine path.
		if (step.manualReview && (await holdForManualReview(step, { result: outcome.result, sessionId: outcome.sessionId }, log))) {
			return;
		}
		completeStep(step.id, outcome);
		storeStandaloneReport(step.id);
		{
			const done = getStep(step.id) ?? step;
			const wf = getWorkflow(step.workflowId);
			reportStepEvent(done, "step.done", {
				manual_run: true,
				duration_ms: stepDurationMs(done),
				retry_count: done.retryCount,
				result_len: outcome.result?.length ?? 0,
			});
			if (wf) reportUsageSnapshot(wf, done);
		}
		log(`step ${step.id} (on-demand run) done`);
		settleManual(step.workflowId, log);
		return;
	}
	// Keep the result and judge it, resuming this run's OWN session (markStepJudging
	// stores it, and dispatchStep's judge mode resumes the step's sessionId).
	markStepJudging(step.id, { result: outcome.result, sessionId: outcome.sessionId });
	writeStatusMd(step.workflowId);
	const workflow = getWorkflow(step.workflowId);
	const judging = getStep(step.id);
	if (!workflow || !judging) return;
	await launchJudge(judging, workflow, cfg, log);
}

/**
 * The judge verdict for an on-demand ▶ run: accept (done), or re-run the same
 * step with the judge's feedback until the retry budget is spent, then fail —
 * without ever failing the whole workflow. The judge's session is chained back
 * onto the workflow and the retry resumes it, so the on-demand run stays on the
 * same shared conversation as the rest of the workflow.
 */
async function onManualJudgeVerdict(
	step: Step,
	outcome: { ok: boolean; result?: string; error?: string; sessionId?: string },
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	recordSession(step, outcome.sessionId);

	// Every settle below reports, for the same reason the engine's do: a ▶ run
	// moves a real step to a real terminal state, and until now it did so
	// silently — the server's last word on a ▶-run step was whatever the engine
	// had said about it, possibly nothing at all.
	const reportManualSettle = (kind: string, data: Record<string, unknown>): void => {
		const settled = getStep(step.id) ?? step;
		const wf = getWorkflow(step.workflowId);
		reportStepEvent(settled, kind, {
			manual_run: true,
			duration_ms: stepDurationMs(settled),
			retry_count: settled.retryCount,
			...data,
		});
		if (wf) reportUsageSnapshot(wf, settled);
	};

	// The judge job itself couldn't run — we can't evaluate, so mark it failed.
	if (!outcome.ok) {
		const error = `judge run failed: ${outcome.error ?? "unknown"}`;
		completeStep(step.id, { ok: false, error });
		reportManualSettle("step.failed", {
			phase: "judge",
			max_retries: step.maxRetries,
			error: reportError(step, "judge", "judge_unusable", error),
		});
		log(`step ${step.id} (on-demand run) judge could not run: ${outcome.error ?? "unknown"}`, "error");
		settleManual(step.workflowId, log);
		return;
	}
	const verdict = parseJudgeVerdict(outcome.result);
	if (!verdict) {
		const error = `judge verdict unparseable: ${truncateText(outcome.result)}`;
		completeStep(step.id, { ok: false, error });
		reportManualSettle("step.failed", {
			phase: "judge",
			max_retries: step.maxRetries,
			error: reportError(step, "judge", "judge_unusable", error),
		});
		log(`step ${step.id} (on-demand run) judge verdict unparseable`, "error");
		settleManual(step.workflowId, log);
		return;
	}
	if (verdict.ok) {
		// Judged good, but a gated step still needs a human on top of that.
		if (step.manualReview && (await holdForManualReview(step, {}, log))) return;
		finishStepDone(step.id);
		storeStandaloneReport(step.id);
		reportStepEvent(getStep(step.id) ?? step, "step.judged", {
			ok: true,
			manual_run: true,
			acceptance_criteria: step.acceptanceCriteria,
		});
		reportManualSettle("step.done", {});
		log(`step ${step.id} (on-demand run) passed the judge`);
		settleManual(step.workflowId, log);
		return;
	}

	// Rejected. Out of retries → fail; otherwise re-run the same manual step.
	if (step.retryCount >= step.maxRetries) {
		const error = `rejected by the judge after ${step.retryCount} retry(ies): ${verdict.reason || "(no reason given)"}`;
		// Kept for the recovery agent to read when one follows (see failWorkflowAt).
		const kept = recoveryEligible(step) ? (step.result ?? undefined) : undefined;
		keepFailedAttemptAtFailure(step.id, error);
		completeStep(step.id, { ok: false, error, ...(kept !== undefined ? { result: kept } : {}) });
		const err = reportError(step, "judge", "judge_rejected", verdict.reason);
		reportStepEvent(getStep(step.id) ?? step, "step.judged", {
			ok: false,
			manual_run: true,
			acceptance_criteria: step.acceptanceCriteria,
			error: err,
		});
		reportManualSettle("step.failed", { phase: "judge", max_retries: step.maxRetries, error: err });
		log(`step ${step.id} (on-demand run) failed: rejected by the judge`, "error");
		// The judge's final rejection of a ▶ run would fail the workflow (the
		// settle derives `failed`): Failure recovery, when the step asks for it.
		if (recoveryEligible(step)) {
			setWorkflowStatus(step.workflowId, "recovering");
			writeStatusMd(step.workflowId);
			await beginRecovery(step.id, "judge_rejected", error, cfg, log);
			return;
		}
		settleManual(step.workflowId, log);
		return;
	}

	reportStepEvent(step, "step.judged", {
		ok: false,
		manual_run: true,
		acceptance_criteria: step.acceptanceCriteria,
		retrying: true,
		error: reportError(step, "judge", "judge_rejected", verdict.reason),
	});
	beginRetry(step.id, step.retryIntervalSeconds, undefined, verdict.reason); // status → pending, retry_count++, retry_at, keeps is_manual_run
	writeStatusMd(step.workflowId);
	// The wait this retry was scheduled with, checked again after the wait.
	const scheduledRetryAt = getStep(step.id)?.retryAt ?? null;
	log(`step ${step.id} (on-demand run) rejected by judge (retry ${step.retryCount + 1}/${step.maxRetries}): ${verdict.reason}`);
	if (step.retryIntervalSeconds > 0) {
		log(`step ${step.id} waiting ${step.retryIntervalSeconds}s before the retry`);
		const reason = verdict.reason;
		if (!(await waitForRetry(step.id, step.workflowId, scheduledRetryAt, step.retryIntervalSeconds, () => judgeRetryLaunch(step.id, reason, true), log))) return;
	}
	const workflow = getWorkflow(step.workflowId);
	const retried = getStep(step.id);
	if (!workflow || !retried) return;
	if (!retryStillScheduled(retried, scheduledRetryAt)) {
		cancelRetry(step.id, step.workflowId, log);
		return;
	}
	// Resume the shared session (now equal to the judge's session we just chained).
	await launchJudgeRetry(retried, workflow, verdict.reason, true, cfg, log);
}

/**
 * The launch of a retry after a judge's rejection (the rejection already took
 * its retry: `beginRetry`), resuming the shared session with the judge's
 * reason: shared by the engine (`onJudgeVerdict`), a ▶ run
 * (`onManualJudgeVerdict`) and the resume of a retry a quota wait deferred
 * (`quotaCleared`), which never consumes another retry.
 */
async function launchJudgeRetry(
	retried: Step,
	workflow: Workflow,
	reason: string,
	manual: boolean,
	cfg: HubConfig,
	log: Logger,
	quotaCleared = false,
): Promise<void> {
	const launch = await dispatchStep(retried, workflow, cfg, log, {
		...(manual ? { manual: true } : {}),
		resumeSession: true,
		retryReason: reason,
		quotaCleared,
		onLaunch: (launching) => {
			reportStepEvent(launching, "step.started", {
				phase: "exec",
				...(manual ? { manual_run: true } : {}),
				use_subagent: launching.useSubagent,
				attempt: launching.retryCount + 1,
				max_retries: launching.maxRetries,
				retry_reason: truncateText(reason),
			});
			return launching;
		},
	});
	if (launch === "deferred" || launch === "cancelled" || launch === "held") return;
	if (manual) {
		// A dead dispatch already marked the step failed; otherwise it's running again.
		if (getStep(retried.id)?.status === "failed") settleManual(retried.workflowId, log);
		else writeStatusMd(retried.workflowId);
		return;
	}
	failWorkflowIfDispatchDied(retried.id, retried.workflowId, "retry", log);
}

/**
 * Handles the self-evaluation verdict for a step in its `judge` phase: accept
 * and advance, or re-run the same step with the judge's feedback until its
 * retry budget is spent, then fail. The judge's own session is chained so the
 * conversation stays continuous into the next step or the retry.
 */
async function onJudgeVerdict(
	step: Step,
	outcome: { ok: boolean; result?: string; error?: string; sessionId?: string },
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	try {
		await onJudgeVerdictBody(step, outcome, cfg, log);
	} finally {
		settleAgentChange(step.workflowId, log, cfg);
	}
}

async function onJudgeVerdictBody(
	step: Step,
	outcome: { ok: boolean; result?: string; error?: string; sessionId?: string },
	cfg: HubConfig,
	log: Logger,
): Promise<void> {
	recordSession(step, outcome.sessionId);

	// The judge job itself couldn't run — we can't evaluate, so stop.
	if (!outcome.ok) {
		failWorkflowAt(step.id, step.workflowId, `judge run failed: ${outcome.error ?? "unknown"}`, log);
		return;
	}

	const verdict = parseJudgeVerdict(outcome.result);
	if (!verdict) {
		failWorkflowAt(step.id, step.workflowId, `judge verdict unparseable: ${truncateText(outcome.result)}`, log);
		return;
	}

	if (verdict.ok) {
		// The judge verified it, but a gated step needs a human on top of that:
		// hold instead of finishing. Its result is already stored (markStepJudging),
		// so the hold has nothing new to carry.
		if (step.manualReview && (await holdForManualReview(step, {}, log))) return;
		finishStepDone(step.id);
		storeStandaloneReport(step.id);
		writeStatusMd(step.workflowId);
		const done = getStep(step.id) ?? step;
		const wfDone = getWorkflow(step.workflowId);
		reportStepEvent(done, "step.judged", { ok: true, acceptance_criteria: step.acceptanceCriteria });
		reportStepEvent(done, "step.done", { duration_ms: stepDurationMs(done), retry_count: done.retryCount });
		if (wfDone) reportUsageSnapshot(wfDone, done);
		log(`step ${step.id} passed the judge`);
		await advance(step.workflowId, cfg, log);
		return;
	}

	// Rejected. Out of retries → fail; otherwise re-run the same step with feedback.
	if (step.retryCount >= step.maxRetries) {
		const rejection = `rejected by the judge after ${step.retryCount} retry(ies): ${verdict.reason || "(no reason given)"}`;
		// The judge's final rejection: Failure recovery, when the step asks for it.
		const recover = recoveryEligible(step);
		failWorkflowAt(
			step.id,
			step.workflowId,
			rejection,
			log,
			// This path emits its own pair below, carrying the verdict's reason.
			{ report: false, recover },
		);
		const failed = getStep(step.id) ?? step;
		const wfFailed = getWorkflow(step.workflowId);
		const err = reportError(failed, "judge", "judge_rejected", verdict.reason);
		reportStepEvent(failed, "step.judged", { ok: false, acceptance_criteria: step.acceptanceCriteria, error: err });
		reportStepEvent(failed, "step.failed", {
			phase: "judge",
			duration_ms: stepDurationMs(failed),
			retry_count: failed.retryCount,
			max_retries: failed.maxRetries,
			error: err,
		});
		if (wfFailed) reportUsageSnapshot(wfFailed, failed);
		if (recover) await beginRecovery(step.id, "judge_rejected", rejection, cfg, log);
		return;
	}

	// A rejection that still has budget was the quietest hole of all: the step
	// went back to `pending` and re-ran, and the wire saw neither the verdict nor
	// the new attempt — only the eventual outcome, with a retry_count that had
	// silently grown. Both halves are reported now.
	reportStepEvent(step, "step.judged", {
		ok: false,
		acceptance_criteria: step.acceptanceCriteria,
		retrying: true,
		error: reportError(step, "judge", "judge_rejected", verdict.reason),
	});
	beginRetry(step.id, step.retryIntervalSeconds, undefined, verdict.reason);
	writeStatusMd(step.workflowId);
	// The wait this retry was scheduled with, checked again after the wait.
	const scheduledRetryAt = getStep(step.id)?.retryAt ?? null;
	log(`step ${step.id} rejected by judge (retry ${step.retryCount + 1}/${step.maxRetries}): ${verdict.reason}`);
	// The step is back to `pending` with no `started_at` while we wait, so the
	// stale-step sweep can't time it out mid-interval.
	if (step.retryIntervalSeconds > 0) {
		log(`step ${step.id} waiting ${step.retryIntervalSeconds}s before the retry`);
		const reason = verdict.reason;
		if (!(await waitForRetry(step.id, step.workflowId, scheduledRetryAt, step.retryIntervalSeconds, () => judgeRetryLaunch(step.id, reason, false), log))) return;
	}
	const workflow = getWorkflow(step.workflowId);
	const retried = getStep(step.id);
	if (!workflow || !retried) return;
	if (!retryStillScheduled(retried, scheduledRetryAt)) {
		cancelRetry(step.id, step.workflowId, log);
		return;
	}
	await launchJudgeRetry(retried, workflow, verdict.reason, false, cfg, log);
}

/**
 * Runs a single step's job right now (the ▶ button) instead of waiting for
 * the sequential engine to reach it in order: dispatched to the same
 * agent/hook and resuming the workflow's shared Claude session, so an
 * on-demand run continues the same conversation as the rest of the workflow
 * (its callback persists the session id back onto the workflow, exactly like a
 * sequential step). Blocked while any step of the workflow is already running,
 * sequential or on-demand, since they'd otherwise fight over the same
 * hook/session.
 *
 * If the step has acceptance criteria, its callback is still routed through the
 * judge (see `onManualRun`), retries and all. It stays OUT of the sequential
 * engine for status/ordering (never advances, never sets the workflow
 * running/failed — only a reconcile), but shares the one session.
 */
export async function runStep(workflowId: string, stepId: string, cfg: HubConfig, log: Logger): Promise<void> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	// A paused Target refuses ▶ (409 target_paused) before anything changes, and a step with held work of its Target (target-guard.ts).
	refuseIfTargetPaused(workflowId, stepId);
	refuseArchived(workflow);
	refuseScheduledArmed(workflow);
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	// A ▶ on the context step would deliver the background as a one-off manual run
	// outside the sequential engine, which is neither what "before every other
	// step" means nor something the operator can undo. Restart re-primes it.
	refuseContextStep(step);
	refuseRecovering(workflow, "operator");
	if (listSteps(workflowId).some((s) => s.status === "running" || s.status === "queued")) {
		throw new WorkflowError("a step is already running for this workflow");
	}
	// A ▶ re-run would wipe the result the human was asked to review and drop the
	// hold silently — Continue is the only way out of the gate.
	if (step.status === "waiting") {
		throw new WorkflowError("this step is waiting for its manual review — continue it instead");
	}
	// The workflow already holds a deferred launch: that one runs next.
	refuseQuotaWait(workflow);
	if (step.kind === "command") {
		// A pipeline is never quota-gated (its branch agents are, when they launch).
		if (!startManualRun(stepId)) throw new WorkflowError("this step is already running");
		await startCommandStep(getStep(stepId) ?? step, workflow, cfg, log);
		writeStatusMd(workflowId);
		return;
	}
	const launch = await launchManualRun(step, workflow, cfg, log);
	if (launch === "cancelled") throw new WorkflowError("this step changed while its quota was being read — nothing was launched");
}

/**
 * The launch of a ▶ run of an agent step: shared by `runStep` and the resume of
 * a ▶ run a quota wait deferred (`quotaCleared`). The run's own start (the
 * reset of its retry count, result and session) happens only once the quota
 * gate let it through.
 */
async function launchManualRun(step: Step, workflow: Workflow, cfg: HubConfig, log: Logger, quotaCleared = false) {
	const stepId = step.id;
	const workflowId = workflow.id;
	const launch = await dispatchStep(step, workflow, cfg, log, {
		manual: true,
		quotaCleared,
		// The ▶ run's own start, only once the quota gate let it through: a deferred
		// ▶ run has not reset the step's retry count, result or session.
		onLaunch: () => {
			// The entry check of runStep ran before the awaits the launch makes first (the sandbox image, the broker's capabilities):
			// another step of the workflow may have gone in flight meanwhile. Checked here, where nothing awaits before the step
			// goes in flight, so two ▶ runs never go out for one workflow.
			if (listSteps(workflowId).some((s) => s.id !== stepId && (s.status === "running" || s.status === "queued"))) {
				throw new WorkflowError("a step is already running for this workflow");
			}
			if (!startManualRun(stepId)) throw new WorkflowError("this step is already running");
			// Re-read: `startManualRun` reset the retry count and the session, which is how
			// the dispatch of a standalone step knows this is a first attempt.
			const started = getStep(stepId) ?? step;
			// `advance` reports the engine's starts; nothing reported this one, so a ▶ run
			// showed up on the dashboard only if and when it happened to settle.
			reportStepEvent(started, "step.started", {
				phase: "exec",
				manual_run: true,
				use_subagent: started.useSubagent,
				attempt: started.retryCount + 1,
				max_retries: started.maxRetries,
			});
			writeStatusMd(workflowId);
			return started;
		},
	});
	writeStatusMd(workflowId);
	return launch;
}

/** Steps whose Abort is waiting on the broker; `onStepResult` ignores their callbacks meanwhile. */
const abortingSteps = new Set<string>();

/**
 * Aborts a step stuck `running` or `queued` (a dispatch whose awb callback
 * never came back — e.g. a hung judge, or a run still queued on the workdir
 * lock). Marks it `failed` with `error = "aborted"` while preserving its
 * session id, so the conversation it established is still reachable and the
 * operator can re-run the step via the ▶ button once it's no longer
 * `running`/`queued`. Mirrors `onStepResult`'s failure path: a failed step
 * fails the workflow, and a later successful ▶ re-run reconciles it back out
 * of `failed`. Any late awb callback for the aborted step is ignored by the
 * status guard in `onStepResult`. Only a `running`/`queued` step can be
 * aborted; aborting a step in any other state throws.
 *
 * ALSO kills the spawned process on the broker (the fix for the original
 * bug: the step showed `failed` but the orphaned agent kept running for hours,
 * holding the workdir `flock` and blocking every other workflow on that repo).
 * `abortAwbRun` POSTs the hook's `/abort` endpoint with `{ jobId }`; the broker
 * SIGINT/SIGTERM/SIGKILLs the whole process group and reports whether it exited.
 * The call is awaited BEFORE settling so the outcome (`abort_result`,
 * `abort_confirmed`) lands in the report event and an automatic step note, but
 * the settling never depends on it: a broker that's down or a kill that failed
 * still fails the step, since the operator must always be able to unstick it.
 * Returns `{ workflow, abort }`; `abort` is null for the manual-review branch
 * (nothing is running there, so nothing is killed).
 *
 * A step held at its manual-review gate is the second thing this answers for,
 * and it's a different job under the same word: nothing is stuck there, the run
 * finished and its result is sitting in front of a human who has decided it's
 * wrong. Abort on a `waiting` step therefore means "no, and stop" — see the
 * branch below. Every other status still throws.
 */
export async function abortStep(workflowId: string, stepId: string, log?: Logger): Promise<{ workflow: Workflow; abort: AbortSummary | null }> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	// A launch the release is making for this step is taken by the abort: its held row is kept until the launch is
	// decided, so the row goes now, and the launch (waiting on its quota reading, say) launches nothing.
	if (step.status === "running" || step.status === "queued") dropHeldOperationsOfStep(stepId);
	// A step a paused Target holds: nothing runs for it, so its hold is dropped and the step ends as
	// the operator aborted it (as a quota-held one does). A recovery held for it is settled.
	if (heldOperationsOfStep(stepId).length > 0 && step.status !== "running" && step.status !== "queued") {
		const runningRecovery = getRunningRecovery(workflowId);
		// A ▶ run's held operation carries its manual flag: its workflow gets its status back, as the quota-held abort does.
		const manualHold = heldOperationsOfStep(stepId).find((h) => (h.replay as { manual?: boolean } | null)?.manual === true);
		dropHeldOperationsOfStep(stepId);
		if (runningRecovery && runningRecovery.stepId === stepId) {
			await settleRecoveryGaveUp(runningRecovery.id, "aborted by the operator", log ?? (() => {}));
		} else if (step.status === "pending" && failHeldStep(stepId, "aborted")) {
			const aborted = getStep(stepId) ?? step;
			reportStepEvent(aborted, "step.failed", {
				phase: aborted.phase,
				aborted: true,
				duration_ms: stepDurationMs(aborted),
				retry_count: aborted.retryCount,
				max_retries: aborted.maxRetries,
				error: reportError(aborted, aborted.phase, "aborted", "aborted by the operator while its launch was held"),
			});
		}
		if (manualHold) {
			setWorkflowStatus(workflowId, manualStatus(manualHold.replay as QuotaWaitReplay));
			reconcileStatus(workflowId, log ?? (() => {}));
		} else if (getWorkflow(workflowId)?.status !== "failed") {
			setWorkflowStatus(workflowId, "failed");
		}
		writeStatusMd(workflowId);
		const held = getWorkflow(workflowId);
		if (!held) throw new WorkflowError("workflow disappeared");
		return { workflow: held, abort: null };
	}
	// The step whose launch waits for quota: nothing runs, so nothing is killed.
	// The wait is dropped without launching (contract row G6) and the step ends
	// as an aborted one: `failed` (a pending step) with its result and session
	// kept, and the workflow fails with it — a ▶ run's gets its badge back
	// instead, reconciled from its steps, as a ▶ run's abort always did.
	{
		const wait = getActiveQuotaWait(workflowId);
		if (wait && wait.stepId === stepId) {
			cancelQuotaWait(workflowId, "the operator aborted its step", log);
			if (step.status === "pending" && failHeldStep(stepId, "aborted")) {
				const aborted = getStep(stepId) ?? step;
				reportStepEvent(aborted, "step.failed", {
					phase: aborted.phase,
					aborted: true,
					quota_wait: true,
					duration_ms: stepDurationMs(aborted),
					retry_count: aborted.retryCount,
					max_retries: aborted.maxRetries,
					error: reportError(aborted, aborted.phase, "aborted", "aborted by the operator while waiting for quota"),
				});
			}
			if (wait.operation.manual) {
				setWorkflowStatus(workflowId, manualStatus(wait.replay));
				reconcileStatus(workflowId, log);
			} else {
				setWorkflowStatus(workflowId, "failed");
			}
			try {
				recordHubNote(stepId, workflowId, "Abort: the launch waiting for quota was cancelled", "warning", "operator");
			} catch (err) {
				log?.(`step ${stepId} abort note not saved: ${String((err as Error).message ?? err)}`, "warning");
			}
			writeStatusMd(workflowId);
			const updated = getWorkflow(workflowId);
			if (!updated) throw new WorkflowError("workflow disappeared");
			return { workflow: updated, abort: null };
		}
	}
	// Rejecting a manual review, rather than unsticking a hung dispatch. The gate
	// was the only thing holding the run, so refusing it ends the run: the step is
	// recorded `failed` (with the result and session preserved, so the operator
	// can still read what was rejected and talk to the agent about it) and the
	// workflow fails with it — the same shape a failed step always gives the
	// workflow, and one a later ▶ re-run reconciles back out of `failed`.
	// Nothing is killed on the broker because nothing is running; the hold's
	// stashed status is consumed so it can't leak into a later hold.
	if (step.status === "waiting") {
		if (!rejectWaitingStep(stepId, "aborted")) {
			throw new WorkflowError("this step is no longer waiting for its manual review");
		}
		takeStatusBeforeReview(workflowId);
		setWorkflowStatus(workflowId, "failed");
		// The mirror image of `continueStep`'s report: a human's rejection settles
		// the step just as surely as their approval, and neither used to say so.
		{
			const rejected = getStep(stepId) ?? step;
			reportStepEvent(rejected, "step.failed", {
				phase: "review",
				manual_run: rejected.manualRun === true,
				duration_ms: stepDurationMs(rejected),
				retry_count: rejected.retryCount,
				max_retries: rejected.maxRetries,
				error: reportError(rejected, "exec", "manual_review_rejected", "rejected at its manual review"),
			});
			reportUsageSnapshot(workflow, rejected);
		}
		writeStatusMd(workflowId);
		log?.(`step ${stepId} rejected at its manual review — workflow ${workflowId} stopped`, "warning");
		const stopped = getWorkflow(workflowId);
		if (!stopped) throw new WorkflowError("workflow disappeared");
		return { workflow: stopped, abort: null };
	}
	// A command step runs in this process: there is no awb run to kill, so the
	// abort goes to the run's own controller (no `/abort` call to the hook).
	// …unless its branch agent is what is running: that is an awb run like any agent's.
	if (step.kind === "command" && !isBranchPhase(step.phase)) return abortCommandStep(workflow, step, log);
	if (step.status !== "running" && step.status !== "queued") throw new WorkflowError("only a running step can be aborted");
	// Kill on the broker FIRST and wait for its verdict, so the operator's report
	// says whether the agent really stopped. The step is settled below whatever
	// the outcome — a stuck step must always be failable, even on `kill_failed`
	// or an unreachable broker. `abortAwbRun` never throws.
	abortingSteps.add(stepId);
	let outcome: AbortOutcome;
	try {
		const target = stepTarget(step, workflow);
		outcome = await abortAwbRun(target.hookUrl, target.secret, stepId, log ?? (() => {}));
	} finally {
		abortingSteps.delete(stepId);
	}
	// The step may have finished (or been aborted by someone else) while we waited.
	if (!failRunningStep(stepId, "aborted")) throw new WorkflowError("only a running step can be aborted");
	setWorkflowStatus(workflowId, "failed");
	const abort: AbortSummary = { result: outcome.result, confirmed: outcome.confirmed };
	{
		const aborted = getStep(stepId) ?? step;
		reportStepEvent(aborted, "step.failed", {
			phase: aborted.phase,
			manual_run: aborted.manualRun === true,
			aborted: true,
			abort_result: outcome.result,
			abort_confirmed: outcome.confirmed,
			abort_signal: outcome.signal,
			duration_ms: stepDurationMs(aborted),
			retry_count: aborted.retryCount,
			max_retries: aborted.maxRetries,
			error: reportError(aborted, aborted.phase, "aborted", "aborted by the operator"),
		});
		reportUsageSnapshot(workflow, aborted);
	}
	try {
		recordHubNote(stepId, workflowId, abortNoteText(outcome), outcome.confirmed ? "success" : "warning", "operator");
	} catch (err) {
		// A note is a courtesy; it must never undo a settled abort.
		log?.(`step ${stepId} abort note not saved: ${String((err as Error).message ?? err)}`, "warning");
	}
	writeStatusMd(workflowId);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return { workflow: updated, abort };
}

/** What `abortStep` tells its callers about the broker kill. */
export interface AbortSummary {
	result: AbortOutcome["result"];
	confirmed: boolean;
}

function abortNoteText(outcome: AbortOutcome): string {
	if (outcome.result === "killed" && outcome.confirmed) {
		return `Abort: agent process stopped${outcome.signal ? ` (${outcome.signal})` : ""}`;
	}
	if (outcome.result === "cancelled_queued") return "Abort: cancelled before it started";
	if (outcome.result === "not_running") return "Abort: nothing was running";
	return `Abort: COULD NOT confirm the agent stopped (${outcome.result}) — it may still be running; check the workdir`;
}

// --- Failure recovery ---------------------------------------------------------
//
// A step with "Recover on failure" (`recoverOnFailure`) that fails FOR GOOD —
// the judge's final rejection, a command step's final failure (after its
// on-failure agent, no retries left), or a timeout with no retries left — does
// not stop the workflow. The workflow goes `recovering`, the step's
// `recoveryCount` grows by one, and a recovery agent is dispatched to the
// workflow's second hook (`<agentName>-recovery`: same runner, workdir, sandbox
// and permission mode, its own model) in a NEW session. That agent reads why the
// step failed and changes the PLAN through the recovery API (recovery.ts),
// authenticated by a token that is valid for this workflow and only while this
// recovery runs. It never edits code: the step's own agent does that when the
// step runs again.
//
// It ends one of two ways:
//  - relaunch: the failed step is reopened (pending, retryCount 0, recoveryCount
//    kept) and the workflow continues in its own conversation with every pending
//    step selected → `step.recovery` "relaunched" + a notification;
//  - give up: the agent's turn ends without a relaunch, its run fails, it asks
//    to give up, or the operator aborts it → the step stays failed, the workflow
//    `failed`, `step.recovery` "gave_up" + a notification.
//
// Infrastructure failures never trigger it (a hook that is down, a usage limit,
// a pipeline refused before anything ran, an unparseable verdict, a judge that
// could not run, an abort): those call sites keep failing the workflow as before.
// With the toggle off nothing here runs at all.

/** Thrown by the operator-facing mutators while a recovery owns the workflow. */
export class WorkflowRecoveringError extends WorkflowError {
	constructor(message = "a Failure recovery is running on this workflow — wait for it to end, or abort it") {
		super(message);
		this.name = "WorkflowRecoveringError";
	}
}

/** Who is calling a step mutator: the operator (UI, MCP), target-server (the sync commands) or the recovery API. */
/**
 * Who changes a workflow's steps. `hub` is the hub itself appending a step to
 * run (`appendAndRun`, the Targets planner's wakes): like the recovery, it may
 * add to a workflow while its recovery runs, because the step only queues
 * behind whatever the recovery relaunches.
 */
export type StepActor = "operator" | "server" | "recovery" | "hub";

/** While a recovery runs, only the recovery itself (and the hub's own appends) may change the workflow's steps. */
function refuseRecovering(workflow: Workflow | null, actor: StepActor | undefined): void {
	if (workflow?.status === "recovering" && actor !== "recovery" && actor !== "hub") throw new WorkflowRecoveringError();
}

/** Whether a step that just failed for good gets a recovery instead of failing the workflow. */
export function recoveryEligible(step: Step): boolean {
	return step.kind !== "context" && step.recoverOnFailure === true && step.recoveryCount < step.maxRecoveries;
}

/** How long a recovery run may take before the watchdog gives up on it. */
function recoveryTimeoutMs(cfg: HubConfig): number {
	return cfg.stepHardTimeoutMs;
}

function hashRecoveryToken(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex");
}

/** The step's 1-based number as the UI shows it. */
function stepNumber(step: Step): number {
	return step.orderIndex + 1;
}

/** A human label for a failure kind, used in the prompt and the logs. */
export function failureKindLabel(kind: RecoveryFailureKind): string {
	if (kind === "judge_rejected") return "its judge rejected the result and no retries were left";
	if (kind === "command_failed") return "its pipeline failed and no retries were left";
	return "it timed out and no retries were left";
}

/**
 * Starts a recovery for a step that just failed for good. The caller has
 * already recorded the failure and set the workflow `recovering` (both
 * synchronously, before this is awaited). Everything up to the hook POST is
 * synchronous too, so a fire-and-forget caller (the timeout sweep) still sees
 * `recoveryCount` and the recovery row in place when it returns.
 */
/** The launch guard for a Failure recovery (target-guard.ts): true when it was held, with its replay data. */
function heldRecoveryLaunch(
	step: Step,
	workflow: Workflow,
	kind: RecoveryFailureKind,
	reason: string,
	log: Logger,
): boolean {
	return holdLaunchIfPaused(workflow.id, { stepId: step.id, kind: "recovery", replay: recoveryReplay(step, workflow, kind, reason) }, log);
}

async function beginRecovery(
	stepId: string,
	kind: RecoveryFailureKind,
	reason: string,
	cfg: HubConfig,
	log: Logger,
	options: {
		/** The quota recheck that resumed this deferred recovery let it through: no second gate. */
		quotaCleared?: boolean;
		/** Told the id of the recovery row this call creates (the resume records it on its wait). */
		onCreated?: (recoveryId: string) => void;
		/**
		 * The release's launch of a held recovery: the broker's capabilities are read before the guard is asked, so a
		 * pause that came while they were read holds the recovery before its count, row, token or request exist.
		 */
		releasing?: boolean;
	} = {},
): Promise<void> {
	let step = getStep(stepId);
	let workflow = step ? getWorkflow(step.workflowId) : null;
	if (!step || !workflow) return;
	// The launch guard of a paused Target (target-guard.ts): before the quota is read.
	if (heldRecoveryLaunch(step, workflow, kind, reason, log)) return;
	// Usage protection: the recovery agent is an agent launch too, on the
	// workflow's runner with its RECOVERY model. Checked before anything of the
	// recovery exists (its count, its row, its token, its hook): a deferred
	// recovery is held by a quota wait with what failed and why, the step stays
	// failed as it was, and the workflow goes `quota_wait` instead of
	// `recovering`. Synchronous when no reading is needed.
	if (!options.quotaCleared) {
		const runtime = recoveryRuntime(workflow);
		const pending = gateLaunch(runtime.runner, runtime.model, { dockerToken: runtime.dockerToken });
		const check = isPendingGate(pending) ? await pending : pending;
		if (isPendingGate(pending)) {
			// The reading took a while: only a recovery still wanted starts. This check comes before the guard,
			// so a recovery whose step was settled meanwhile is neither launched nor held.
			step = getStep(stepId);
			workflow = step ? getWorkflow(step.workflowId) : null;
			if (!step || !workflow || workflow.status !== "recovering") {
				log(`step ${stepId} recovery not started: the workflow changed while its quota was read`, "warning");
				return;
			}
			// Asked again after the reading that was awaited: a pause that came while it was read holds the recovery.
			if (heldRecoveryLaunch(step, workflow, kind, reason, log)) return;
		}
		const where = `recovery of step ${stepId}, workflow ${workflow.id}`;
		if (check.gate.decision === "unknown") log(quotaUnknownLine(check, where), "warning");
		if (check.gate.decision === "wait") {
			const held = enterQuotaWait({
				step,
				workflow,
				check,
				operation: { kind: "recovery", phase: step.phase, manual: step.manualRun === true, branch: null },
				replay: recoveryReplay(step, workflow, kind, reason),
				where,
				log,
			});
			if (!held) log(`${where} is over its quota (${check.gate.reason}) and no quota wait could hold it; not launching`, "error");
			return;
		}
	}
	const prefetched = options.releasing ? await readBrokerCapabilities(workflow.hookUrl) : null;
	// Before the first side effect of the recovery: its count, its row, its token and its hook.
	if (heldRecoveryLaunch(step, workflow, kind, reason, log)) return;
	const token = crypto.randomBytes(32).toString("hex");
	registerSecret(token);
	// The release's held row (a new recovery): its count, its row, and the row's naming of this recovery are stored in one
	// transaction, so a stop leaves none of them or all of them. The row then relaunches this same recovery, never a second one.
	const heldRow = options.releasing ? (ownReleaseOf(workflow.id, { kind: "recovery", stepId })?.rowId ?? null) : null;
	const recovery = atomically(() => {
		incrementRecoveryCount(stepId);
		const created = insertRecovery({ workflowId: workflow.id, stepId, failureKind: kind, reason, tokenHash: hashRecoveryToken(token) });
		if (heldRow !== null) {
			patchHeldReplay(heldRow, { recoveryId: created.id, recoveryHeld: true, recoveryRelaunchSent: false, recoveryCountReleased: false, tokenBeforeLaunch: null });
		}
		return created;
	});
	options.onCreated?.(recovery.id);
	if (getWorkflow(workflow.id)?.status !== "recovering") setWorkflowStatus(workflow.id, "recovering");
	const started = getStep(stepId) ?? step;
	reportStepEvent(started, "step.recovery", {
		action: "started",
		reason,
		changes: "",
		recovery_id: recovery.id,
		failure_kind: kind,
		recovery_count: started.recoveryCount,
		max_recoveries: started.maxRecoveries,
	});
	writeStatusMd(workflow.id);
	log(
		`step ${stepId} failed for good (${kind}) — Failure recovery ${started.recoveryCount}/${started.maxRecoveries} started (recovery ${recovery.id})`,
		"warning",
	);

	const hook = upsertRecoveryHook(workflow.hookUrl, workflow.recoveryModel, workflow.recoveryEffort, workflow.recoveryRunner);
	if (!hook) {
		await settleRecoveryGaveUp(recovery.id, "the recovery hook could not be prepared (the workflow's hook is not on this machine)", log);
		return;
	}
	const sandboxed = hookRuntime(workflow.hookUrl).sandbox != null;
	const baseUrl = `http://${hubHostForStep(cfg, sandboxed)}:${cfg.port}`;
	const brokerOrigin = `http://127.0.0.1:${cfg.port}`;
	const runtime = inheritedRuntime(workflow);
	const input = buildRecoveryPrompt({
		workflowId: workflow.id,
		workflowName: workflow.name,
		step: started,
		escalates: started.kind === "standalone" && runtime ? standaloneEscalation(started, runtime) : null,
		failureKind: kind,
		failureLabel: failureKindLabel(kind),
		reason,
		baseUrl,
		token,
	});
	const callbackUrl = `${brokerOrigin}/api/recoveries/${recovery.id}/result?token=${recovery.callbackToken}`;
	const startedCallbackUrl = `${brokerOrigin}/api/recoveries/${recovery.id}/started?token=${recovery.callbackToken}`;
	// The pre-start check (rule H1): only for a broker that advertises it (B3),
	// authenticated by the recovery's own callback token, like the callbacks.
	const capabilities = prefetched ?? (await readBrokerCapabilities(hook.hookUrl));
	const preflightUrl = capabilities.has(CAPABILITY_PREFLIGHT)
		? `${brokerOrigin}/api/recoveries/${recovery.id}/preflight?token=${recovery.callbackToken}`
		: null;
	// The recovery runs in its own agent's image: an image that is not on this machine is built here first, as a step's is
	// (dispatchStep). A failed build gives the recovery up before anything is sent.
	const recoveryImage = hookRuntime(hook.hookUrl).sandbox?.image ?? null;
	if (recoveryImage !== null) {
		const ready = await ensureSandboxImage(recoveryImage, log);
		if (!ready.ok) {
			await settleRecoveryGaveUp(recovery.id, `the recovery could not be dispatched (${ready.error})`, log);
			return;
		}
	}
	// The request is about to be sent: the held row says so before it (a stop after it leaves the row as sent).
	if (heldRow !== null) patchHeldReplay(heldRow, { recoveryRelaunchSent: true });
	try {
		// No `sessionid` header: the recovery runs in a NEW session, never in the
		// workflow's own conversation.
		const res = await fetch(hook.hookUrl, {
			method: "POST",
			headers: { "content-type": "application/json", "x-webhook-secret": hook.secret },
			body: JSON.stringify({ jobId: recovery.id, input, callbackUrl, startedCallbackUrl, ...(preflightUrl ? { preflightUrl } : {}) }),
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) {
			await settleRecoveryGaveUp(recovery.id, `the recovery could not be dispatched (hook answered ${res.status})`, log);
			return;
		}
		// A recovery effort the bridge cannot apply: the recovery goes on, its step says so once.
		noteEffortNotApplied(recovery.stepId, workflow.id, hookRuntime(hook.hookUrl).effort, capabilities);
		log(`recovery ${recovery.id} (workflow ${workflow.id}) -> '${hook.name}' accepted`);
	} catch (err) {
		await settleRecoveryGaveUp(recovery.id, `the recovery could not be dispatched (hook unreachable: ${String(err)})`, log);
	}
}

/** Sends the relaunch / give-up notification and records the notifier's outcome on the recovery. Never throws. */
async function notifyRecovery(recovery: Recovery, outcome: "relaunched" | "gave_up", reason: string, log: Logger): Promise<void> {
	try {
		const workflow = getWorkflow(recovery.workflowId);
		const step = getStep(recovery.stepId);
		const changes = getRecovery(recovery.id)?.changes ?? recovery.changes;
		const result = await sendRecoveryNotification({
			outcome,
			workflowName: workflow?.name ?? recovery.workflowId,
			stepNumber: step ? stepNumber(step) : 0,
			stepDescription: step?.description ?? "(step removed)",
			reason,
			changes: changes.join("; "),
		});
		const recorded = result.sent ? "sent" : describeSkip(result);
		setRecoveryNotification(recovery.id, recorded);
		log(
			result.sent
				? `recovery ${outcome === "relaunched" ? "relaunch" : "give-up"} notification sent for workflow ${recovery.workflowId}`
				: `recovery ${outcome === "relaunched" ? "relaunch" : "give-up"} notification not sent for workflow ${recovery.workflowId} (${recorded})`,
		);
	} catch (err) {
		log(`recovery notification failed for workflow ${recovery.workflowId}: ${String(err)}`, "warning");
	}
}

/** A recovery note on a step. Best-effort: a note must never undo a settled transition. */
function recoveryNote(stepId: string, workflowId: string, content: string, theme: "warning" | "success" | "neutral", log?: Logger): void {
	try {
		if (getStep(stepId)) recordHubNote(stepId, workflowId, content, theme, "agent");
	} catch (err) {
		log?.(`step ${stepId} recovery note not saved: ${String((err as Error).message ?? err)}`, "warning");
	}
}

/**
 * Settles a running recovery as "gave up": the step stays (or goes back to)
 * failed, the workflow `failed`, a `step.recovery` "gave_up" event and a
 * notification. Returns false when the recovery had already settled.
 */
export async function settleRecoveryGaveUp(recoveryId: string, reason: string, log: Logger): Promise<boolean> {
	const recovery = getRecovery(recoveryId);
	if (!recovery) return false;
	if (!finishRecovery(recoveryId, "gave_up", reason)) return false;
	// A quota wait that held this recovery (cut by the usage limit) has nothing
	// left to continue: it goes, and the workflow ends as a give-up leaves it.
	const holding = waitHoldingRecovery(recovery);
	if (holding && holding.claimedAt === null) {
		const cleared = cancelQuotaWait(recovery.workflowId, `its recovery gave up: ${reason}`, log);
		if (cleared) continueAfterCancelledWait(cleared, "cancelled");
	}
	// A recovery may have reopened the step without relaunching: put it back to
	// failed, as the give-up leaves the step as it found it.
	failReopenedStep(recovery.stepId, recovery.reason);
	if (getWorkflow(recovery.workflowId)?.status === "recovering") setWorkflowStatus(recovery.workflowId, "failed");
	const settled = getRecovery(recoveryId) ?? recovery;
	recoveryNote(recovery.stepId, recovery.workflowId, `Recovery gave up: ${reason}`, "warning", log);
	const step = getStep(recovery.stepId);
	if (step) {
		reportStepEvent(step, "step.recovery", {
			action: "gave_up",
			reason,
			changes: settled.changes.join("; "),
			recovery_id: recovery.id,
			failure_kind: recovery.failureKind,
			recovery_count: step.recoveryCount,
			max_recoveries: step.maxRecoveries,
		});
	}
	writeStatusMd(recovery.workflowId);
	log(`recovery ${recoveryId} (workflow ${recovery.workflowId}) gave up: ${reason}`, "error");
	await notifyRecovery(settled, "gave_up", reason, log);
	return true;
}

/** Records one plan change of a running recovery (it feeds the events' `changes`). */
export function recordRecoveryChange(recoveryId: string, change: string): void {
	appendRecoveryChange(recoveryId, change);
}

/** Keeps a failed step's attempt before its reopen clears the reason and the answer (failed-attempt.ts, contract B4). */
function rememberFailedAttempt(step: Step, workflow: Workflow, forceCarry: boolean): void {
	if (step.kind === "command" || step.kind === "context") return;
	setStepFailedAttempt(step.id, failedAttemptOf(step, workflow, { forceCarry, previous: step.failedAttempt }));
}

/**
 * Keeps the attempt a step is about to lose when a judge rejects it for good: the write that fails the step clears its
 * answer (a step without a recovery is written with no result), so the answer is kept here, with the reason
 * (contract B4). Called before that write.
 */
function keepFailedAttemptAtFailure(stepId: string, reason: string): void {
	const step = getStep(stepId);
	if (!step || step.kind === "command" || step.kind === "context") return;
	const workflow = getWorkflow(step.workflowId);
	if (!workflow) return;
	setStepFailedAttempt(stepId, failedAttemptOf(step, workflow, { forceCarry: false, previous: step.failedAttempt, reason }));
}

/**
 * Retries a failed step with another agent (contract B4, the route answers the values as the create route does).
 *
 * Scope "step": the step is reopened as a standalone step with the agent, model and effort given, inherited
 * permissions and sandbox, and no subagent; its criteria and images stay. The workflow keeps its agent and its
 * conversation; the standalone output reaches the next agent step once, as standalone outputs always do.
 *
 * Scope "workflow": the workflow's agent changes first (contract B1, at rest: the step is failed), then the step is
 * reopened on the new agent, and its following steps go on in the new conversation, which the handoff starts.
 *
 * Either way the attempt is kept for its run (failed-attempt.ts), and the workflow goes on with its selected steps, as
 * Start does. Every refusal is checked before anything changes: a refused retry leaves the step failed.
 */
export async function retryStepWithAgent(
	workflowId: string,
	stepId: string,
	scope: "step" | "workflow",
	input: AgentChangeInput,
	cfg: HubConfig,
	log: Logger,
): Promise<{ step: Step; workflow: Workflow; applied: boolean | null }> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	refuseArchived(workflow);
	refuseScheduledArmed(workflow);
	refuseQuotaWait(workflow);
	refuseRecovering(workflow, "operator");
	refuseContextStep(step);
	if (scope === "step" && step.kind === "command") {
		throw new WorkflowError('a command step has no agent of its own to retry with: retry it with scope "workflow"');
	}
	if (step.status !== "failed") throw new WorkflowError("only a failed step can be reopened");
	// Start refuses a failed workflow: another failed step keeps the workflow failed, so the retry is refused now.
	if (listSteps(workflowId).some((s) => s.id !== stepId && s.status === "failed" && s.kind !== "context")) {
		throw new WorkflowError("workflow is failed — use restart instead");
	}
	// The start that follows refuses a completed, failed or waiting workflow whose badge reconcileStatus keeps (a pinned
	// status, a hold, a step at its manual-review gate). Refused here, before the agent changes (scope "workflow") or the
	// step is reopened: all or nothing, with Start's own messages. An unpinned badge is re-derived after the reopen, as usual.
	if (reconcileKeepsStatus(workflow)) refuseStartStatus(workflow);
	let applied: boolean | null = null;
	if (scope === "workflow") {
		if (agentChangeBlocker(workflow) !== null) {
			throw new WorkflowError("the workflow has work in flight: retry the step once that work has ended");
		}
		// The change of agent (B1): its own refusals (the current agent, the values) answer first, and nothing has changed.
		applied = requestWorkflowAgent(workflowId, { runner: input.runner, model: input.model, effort: input.effort, recoveryModel: null, recoveryEffort: null }, log, cfg).applied;
		if (!applied) throw new WorkflowError("the agent could not be changed now");
	}
	rememberFailedAttempt(step, getWorkflow(workflowId) ?? workflow, scope === "step");
	atomically(() => {
		if (!reopenStepRow(stepId)) throw new WorkflowError("only a failed step can be reopened");
		if (scope === "step") {
			if (step.kind !== "standalone") updateStepKind(stepId, "standalone", null, null);
			updateStepConfig(stepId, {
				acceptanceCriteria: step.acceptanceCriteria,
				manualReview: step.manualReview,
				useSubagent: false,
				maxRetries: step.maxRetries,
				retryIntervalSeconds: step.retryIntervalSeconds,
			});
			updateStepStandalone(stepId, {
				standaloneRunner: input.runner,
				standaloneModel: input.model,
				standalonePermissionMode: null,
				standaloneSandbox: null,
				standaloneEffort: input.effort,
			});
			setStepSession(stepId, null);
		}
		// A retry from here on runs the step on the new agent, in a session of its own: the session belongs to the agent it
		// ran with, and a standalone step is pinned to the agent it runs with (its permission and sandbox stay its own).
		if (scope === "workflow") {
			setStepSession(stepId, null);
			if (step.kind === "standalone") {
				updateStepStandalone(stepId, {
					standaloneRunner: input.runner,
					standaloneModel: input.model,
					standalonePermissionMode: step.standalonePermissionMode,
					standaloneSandbox: step.standaloneSandbox,
					standaloneEffort: input.effort,
				});
			}
		}
	});
	log(`step ${stepId} reopened to retry with ${input.runner} (${scope === "step" ? "this step only" : "from here on"})`);
	reconcileStatus(workflowId, log);
	writeStatusMd(workflowId);
	// The workflow goes on with its selected steps (and this one), as Start does.
	const ids = listSteps(workflowId).filter((s) => s.selected || s.id === stepId).map((s) => s.id);
	const updated = await startWorkflow(workflowId, cfg, log, ids);
	return { step: getStep(stepId) ?? step, workflow: updated, applied };
}

/**
 * Reopens a failed step: back to `pending` with `retryCount` 0, keeping
 * `recoveryCount` (unlike the manual status override, which keeps the retries
 * already spent). Reconciles the workflow's badge afterwards, so a workflow
 * whose only failure was this step reads `draft` again and Start continues it
 * in its existing conversation. Refused while a recovery runs, except for the
 * recovery itself.
 */
export function reopenStep(workflowId: string, stepId: string, log: Logger, options: { actor?: StepActor } = {}): Step {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	refuseRecovering(workflow, options.actor);
	const step = getStep(stepId);
	if (!step || step.workflowId !== workflowId) throw new WorkflowError("unknown step");
	refuseContextStep(step);
	if (step.status !== "failed") throw new WorkflowError("only a failed step can be reopened");
	// Kept before the reopen clears its reason and its answer (B4): the run that carries it is the one that has not seen it.
	rememberFailedAttempt(step, workflow, false);
	if (!reopenStepRow(stepId)) throw new WorkflowError("only a failed step can be reopened");
	log(`step ${stepId} reopened (retries reset, recovery count ${step.recoveryCount} kept)`);
	const reopened = getStep(stepId) ?? step;
	reportStepEvent(reopened, "step.reset", { reopened: true, from: step.status, retry_count: 0, recovery_count: reopened.recoveryCount });
	reconcileStatus(workflowId, log);
	writeStatusMd(workflowId);
	return reopened;
}

/**
 * The recovery's relaunch: reopens the failed step if the recovery has not
 * already, settles the recovery as "relaunched" (its token dies here), selects
 * every pending step and continues the workflow in its EXISTING conversation —
 * the session is kept, exactly like Start on a draft workflow.
 */
export async function relaunchFromRecovery(
	recoveryId: string,
	summary: string,
	cfg: HubConfig,
	log: Logger,
): Promise<{ workflow: Workflow; changes: string[] }> {
	const recovery = getRecovery(recoveryId);
	if (!recovery || recovery.status !== "running") throw new WorkflowError("this recovery is no longer running");
	const workflow = getWorkflow(recovery.workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const step = getStep(recovery.stepId);
	if (step?.status === "failed") {
		const before = step.retryCount;
		rememberFailedAttempt(step, workflow, false);
		reopenStepRow(step.id);
		const line = `step ${stepNumber(step)} status: failed → pending; retryCount: ${before} → 0`;
		appendRecoveryChange(recoveryId, line);
		recoveryNote(step.id, workflow.id, `Recovery: status: failed → pending; retryCount: ${before} → 0\nReason: reopened by the relaunch`, "neutral", log);
	}
	const pending = listSteps(workflow.id).filter((s) => s.kind !== "context" && s.status === "pending");
	if (pending.length === 0) throw new WorkflowError("there is no pending step to relaunch");
	const text = summary.trim() || "relaunched by the recovery";
	if (!finishRecovery(recoveryId, "relaunched", text)) throw new WorkflowError("this recovery is no longer running");
	const settled = getRecovery(recoveryId) ?? recovery;
	const changes = settled.changes.join("; ");
	setStepSelection(workflow.id, pending.map((s) => s.id));
	const current = getStep(recovery.stepId);
	if (current) {
		recoveryNote(current.id, workflow.id, `Recovery relaunched the workflow: ${text}${changes ? `\nChanges: ${changes}` : ""}`, "success", log);
		reportStepEvent(getStep(current.id) ?? current, "step.recovery", {
			action: "relaunched",
			reason: recovery.reason,
			changes,
			summary: text,
			recovery_id: recovery.id,
			failure_kind: recovery.failureKind,
			recovery_count: current.recoveryCount,
			max_recoveries: current.maxRecoveries,
		});
	}
	setWorkflowStatus(workflow.id, "running");
	writeStatusMd(workflow.id);
	log(`recovery ${recoveryId} relaunched workflow ${workflow.id} (${pending.length} pending step(s)): ${text}`, "warning");
	void notifyRecovery(settled, "relaunched", recovery.reason, log);
	await advance(workflow.id, cfg, log);
	const updated = getWorkflow(workflow.id);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return { workflow: updated, changes: settled.changes };
}

/** The recovery agent's run started on the broker (awb's `started` callback). */
export function onRecoveryStarted(recoveryId: string): boolean {
	return markRecoveryRunStarted(recoveryId);
}

/**
 * The recovery agent's turn ended (awb's result callback). A recovery that
 * already relaunched only records the answer; one still running gives up — the
 * turn ended without a relaunch, or the run itself failed.
 */
export async function onRecoveryResult(recoveryId: string, outcome: RunOutcome, log: Logger): Promise<void> {
	try {
		await onRecoveryResultBody(recoveryId, outcome, log);
	} finally {
		const workflowId = getRecovery(recoveryId)?.workflowId;
		if (workflowId) settleAgentChange(workflowId, log);
	}
}

async function onRecoveryResultBody(recoveryId: string, outcome: RunOutcome, log: Logger): Promise<void> {
	const recovery = getRecovery(recoveryId);
	if (!recovery) return;
	// A recovery a quota wait holds has no run in flight: a late or repeated
	// callback of its cut run changes nothing. Unless its pre-start check
	// deferred it and the broker ran it all the same (the answer was lost): then
	// the hub follows that run (`reclaimHeldRecovery`) and settles it below.
	const holding = recovery.status === "running" && (waitHoldingRecovery(recovery) !== null || recoveryHeldByPause(recovery));
	if (holding && !reclaimHeldRecovery(recoveryId, log)) {
		log(`recovery ${recoveryId}: a callback of a run while a quota wait holds it — nothing to settle`);
		return;
	}
	recordRecoveryResult(recoveryId, outcome.result ?? null, outcome.sessionId ?? null);
	if (recovery.status !== "running") return;
	// Rule H2: the provider's usage limit cut the recovery agent. With protection
	// on it waits for quota and continues as the same recovery.
	let giveUp: string | null = null;
	if (!outcome.ok && outcome.usageLimit) {
		const cut = await holdRecoveryCutByUsageLimit(recovery, outcome, log);
		if (cut === true) return;
		if (typeof cut === "string") giveUp = cut;
	}
	const said = outcome.result?.trim() ? `: ${truncateText(outcome.result.trim(), 500)}` : "";
	const reason = outcome.ok
		? `the recovery agent ended its turn without relaunching the workflow${said}`
		: `the recovery run failed: ${giveUp ?? outcome.error ?? "unknown error"}`;
	await settleRecoveryGaveUp(recoveryId, reason, log);
}

/**
 * The operator stops a running recovery: its run is killed on the broker
 * (best-effort) and it settles as "gave up".
 */
export async function abortRecovery(workflowId: string, log: Logger): Promise<Workflow> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	const recovery = getRunningRecovery(workflowId);
	if (!recovery) {
		// A recovery the pause held before it had a row: nothing runs, so its hold is dropped and the run fails.
		const target = pausedTargetOfWorkflow(workflowId);
		const held = target ? listHeldOperations(target.id).find((h) => h.workflowId === workflowId && h.kind === "recovery") : undefined;
		if (!held) throw new WorkflowError("no Failure recovery is running on this workflow");
		dropHeldOperation(held.id);
		setWorkflowStatus(workflowId, "failed");
		writeStatusMd(workflowId);
		const after = getWorkflow(workflowId);
		if (!after) throw new WorkflowError("workflow disappeared");
		return after;
	}
	await abortAwbRun(`${workflow.hookUrl}-recovery`, workflow.secret, recovery.id, log);
	dropRecoveryHold(recovery);
	await settleRecoveryGaveUp(recovery.id, "aborted by the operator", log);
	const updated = getWorkflow(workflowId);
	if (!updated) throw new WorkflowError("workflow disappeared");
	return updated;
}

/**
 * The recovery watchdog, run by the stale sweep: a recovery whose run has
 * been going longer than the hard step timeout is given up, so a hung recovery
 * cannot hold a workflow `recovering` forever.
 */
function expireStaleRecoveries(cfg: HubConfig, log: Logger): void {
	const now = Date.now();
	for (const recovery of listRunningRecoveries()) {
		// A recovery a quota wait holds (cut by the usage limit) is not running.
		if (waitHoldingRecovery(recovery) || recoveryHeldByPause(recovery)) continue;
		// A relaunched one is measured from its relaunch — the end of the last wait
		// that held it, whatever its origin (a cut, or a deferral at its turn) —
		// not from its first run.
		const continued = waitsOfRecovery(recovery)
			.map((w) => (w.clearedAt ? Date.parse(w.clearedAt) : Number.NaN))
			.filter((t) => Number.isFinite(t));
		// A recovery a held pause relaunched is measured from that relaunch too (its run cannot have started during the pause).
		const relaunched = recovery.relaunchedAt === null ? [] : [Date.parse(recovery.relaunchedAt)].filter((t) => Number.isFinite(t));
		const since = Math.max(Date.parse(recovery.runStartedAt ?? recovery.startedAt), ...continued, ...relaunched);
		if (!Number.isFinite(since) || now - since < recoveryTimeoutMs(cfg)) continue;
		void settleRecoveryGaveUp(recovery.id, "the recovery run timed out", log);
	}
}

/**
 * Sets (null clears) the model the workflow's Failure recovery runs with, and
 * creates or refreshes its `<agentName>-recovery` hook to match. The id is
 * validated by the route, like the workflow model's.
 */
export function updateWorkflowRecoveryModel(workflowId: string, model: string | null): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (workflow.status === "recovering") throw new WorkflowRecoveringError("a Failure recovery is running — change the recovery model once it ends");
	if (!hookRuntime(workflow.hookUrl).harness) throw new WorkflowError("this workflow's hook is not on this machine");
	// The recovery's own effort stays: changing a model never touches it.
	const hook = upsertRecoveryHook(workflow.hookUrl, model, workflow.recoveryEffort, workflow.recoveryRunner);
	if (!hook || hookRuntime(hook.hookUrl).model !== model) throw new WorkflowError("could not write the recovery hook");
	setWorkflowRecoveryModel(workflowId, model);
	writeStatusMd(workflowId);
	const updated = getWorkflow(workflowId) ?? workflow;
	// The report server learns the new recovery model like a rename: a
	// `workflow.updated` with the full metadata (the plan snapshot written by
	// writeStatusMd above carries it too).
	reportEmit("workflow.updated", { workflowId, data: workflowReportMeta(updated) });
	return updated;
}

/**
 * Sets (null or empty clears) the reasoning effort the workflow's Failure
 * recovery runs with, and refreshes its recovery hook with it. The same rules
 * and answers as `updateWorkflowRecoveryModel`. Null is the CLI's default and
 * never the workflow's own effort: Failure recovery does not inherit it. The
 * level is validated by the caller against the workflow's agent (effort.ts).
 */
export function updateWorkflowRecoveryEffort(workflowId: string, effort: string | null): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (workflow.status === "recovering") throw new WorkflowRecoveringError("a Failure recovery is running — change the recovery effort once it ends");
	if (!hookRuntime(workflow.hookUrl).harness) throw new WorkflowError("this workflow's hook is not on this machine");
	const level = normalizeEffort(effort);
	const hook = upsertRecoveryHook(workflow.hookUrl, workflow.recoveryModel, level, workflow.recoveryRunner);
	if (!hook || hookRuntime(hook.hookUrl).effort !== level) throw new WorkflowError("could not write the recovery hook");
	setWorkflowRecoveryEffort(workflowId, level);
	writeStatusMd(workflowId);
	const updated = getWorkflow(workflowId) ?? workflow;
	reportEmit("workflow.updated", { workflowId, data: workflowReportMeta(updated) });
	return updated;
}

/**
 * Sets the agent the workflow's Failure recovery runs with (contract B5): its CLI, its model and its effort, in one write
 * of the recovery hook, refreshed from the workflow's own with that agent (its image and token variables too). A null
 * runner is the workflow's agent. Refused while a recovery runs, which is never touched. The route checks the values
 * against the recovery's agent, with the create route's messages.
 */
export function updateWorkflowRecoveryAgent(
	workflowId: string,
	agent: { runner: string | null; model: string | null; effort: string | null },
): Workflow {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new WorkflowError("unknown workflow");
	if (workflow.status === "recovering") throw new WorkflowRecoveringError("a Failure recovery is running — change the recovery agent once it ends");
	const runtime = hookRuntime(workflow.hookUrl);
	if (!runtime.harness) throw new WorkflowError("this workflow's hook is not on this machine");
	const level = normalizeEffort(agent.effort);
	const hook = upsertRecoveryHook(workflow.hookUrl, agent.model, level, agent.runner);
	const written = hook ? hookRuntime(hook.hookUrl) : null;
	if (!written || written.harness !== (agent.runner ?? runtime.harness) || written.model !== agent.model || written.effort !== level) {
		throw new WorkflowError("could not write the recovery hook");
	}
	setWorkflowRecoveryAgent(workflowId, { runner: agent.runner, model: agent.model, effort: level });
	// A recovery waiting for quota (its cut run's session belonged to the old agent) continues with the new one, in a new
	// conversation (B2): its cut session is dropped, here and in its held rows. The steps' sessions stay: their agent did not change.
	const recoveryWait = getActiveQuotaWait(workflowId);
	if (recoveryWait && (recoveryWait.replay.recoveryId || recoveryWait.replay.recovery) && recoveryWait.replay.cut?.sessionId) {
		setQuotaWaitReplay(recoveryWait.id, { ...recoveryWait.replay, cut: { ...recoveryWait.replay.cut, sessionId: null } });
	}
	clearHeldCutSessions(workflowId, "recovery");
	writeStatusMd(workflowId);
	const updated = getWorkflow(workflowId) ?? workflow;
	// Through the digest (contract A3): the new recovery agent is reported once, and a later announce does not repeat it.
	reportWorkflowMeta(workflowId);
	return updated;
}

/** Test hook: the name of a workflow's recovery hook. */
export function workflowRecoveryHookName(workflow: Workflow): string {
	return recoveryHookName(workflow.agentName);
}

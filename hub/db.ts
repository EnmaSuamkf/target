/**
 * Registry of workflows + their steps (SQLite via node:sqlite, same
 * zero-native-deps approach as agentmesh's hub). A workflow owns exactly one
 * dedicated agent (one awb hook): every step of that workflow is dispatched
 * as a job to that same hook, resuming the same Claude session
 * (`lastSessionId`) so the whole workflow runs as one continuous
 * conversation, one step at a time.
 *
 * Step expiry is lazy, same rationale as agentmesh: every read path first
 * fails any running step older than the configured timeout, instead of a
 * timer per step. That survives hub restarts for free.
 */
import * as crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import {
	type TcpSelection,
	tcpIdsToSelections,
	normalizeTcpSelections,
	selectionsToTcpIds,
} from "./tcp-selection.ts";
import { type ResourceSelection, normalizeResourceSelections } from "./rci-selection.ts";
import * as path from "node:path";
import { dbFile, ensureTargetDirSecure, type ConversationReportMode } from "./config.ts";
import type { ProgressKind } from "./progress.ts";
import { redactSecrets, registerSecret } from "./redact.ts";
import type { ScheduleSpec } from "./schedule.ts";
import { normalizeEffort } from "./effort.ts";

/**
 * `waiting` is the manual-review hold: a step of the workflow finished its work
 * and passed its judge, but carries the per-step "Manual review" gate, so the
 * engine stopped there instead of advancing. It is not terminal and not an
 * error — only a human pressing Continue (or a restart) moves it on.
 *
 * `recovering` is Failure recovery: a step with "Recover on failure" failed for
 * good and the hub dispatched a recovery agent to fix the plan. Nothing else is
 * dispatched on the workflow meanwhile; the recovery ends by relaunching it
 * (`running`) or by giving up (`failed`). See recovery.ts.
 *
 * `quota_wait` is usage protection (quota-gate.ts, quota-wait.ts): an agent
 * launch of the workflow was deferred because the selected Claude/Codex
 * account is above its quota threshold. Nothing of that launch started; the
 * deferred operation is persisted in `quota_waits` and resumes once the quota
 * allows it. Not terminal and not a failure, and distinct from `waiting`
 * (a human's manual review) and from a schedule. A workflow the operator
 * paused keeps `paused` even while it has a quota wait.
 */
export type WorkflowStatus = "draft" | "running" | "paused" | "waiting" | "recovering" | "quota_wait" | "completed" | "failed";
/** `waiting`: the step's work is done and verified, but its manual-review gate is holding it (see WorkflowStatus). */
export type StepStatus = "pending" | "queued" | "running" | "waiting" | "done" | "failed";
/**
 * Which job a `running` step is currently waiting on: its own execution
 * (`exec`) or the self-evaluation that runs afterwards (`judge`). Both come
 * back through the same result callback, so the phase is what tells
 * `onStepResult` how to interpret the payload. Meaningless while not running.
 */
export type StepPhase = "exec" | "judge" | "on_success" | "on_failure";

/**
 * A command step's branch agents (docs/pipelines.md, "Branch agents"): once its
 * pipeline settles, the step stays `running` in one of these phases while an
 * agent works on the matching task. The callback that ends the agent's turn comes
 * back to the command step itself, so the phase is what tells it apart.
 */
export function isBranchPhase(phase: StepPhase): phase is "on_success" | "on_failure" {
	return phase === "on_success" || phase === "on_failure";
}

/**
 * What a step row IS.
 *
 *  - `standalone` — a step the operator wrote that runs OUTSIDE the workflow's
 *    shared conversation: its own awb hook, its own session, and optionally its
 *    own agent, model, permission mode and sandbox (see standalone.ts).
 *  - `task` — a step the operator wrote. Everything that existed before this
 *    column did, which is why it is the DEFAULT: an upgraded DB reads every
 *    pre-existing row as a task, and a workflow that never uses a conversation
 *    context never sees any other kind.
 *  - `context` — the workflow's conversation context, materialised as its own
 *    step so the background is delivered as its own turn on the shared session
 *    BEFORE any real work. Hub-owned, not operator-authored: it is created,
 *    refreshed and deleted by `reconcileContextStep` (workflow.ts), pinned at
 *    `CONTEXT_STEP_ORDER_INDEX`, and refused by every operator-facing mutator.
 *
 * The distinction is load-bearing for every read path that COUNTS steps
 * (`stepProgress`, the completion notification, the on-disk `<NN>-<slug>.md`
 * files): a context step is plumbing, not work, and must not show up as either.
 */
export type StepKind = "task" | "context" | "command" | "standalone";

/**
 * The kinds a step somebody writes can have: every `StepKind` but the hub's own
 * `context`. It is also what this hub tells target-server it understands
 * (`capabilities.step_kinds`, sync.ts), in this order.
 */
export const STEP_KINDS = ["task", "command", "standalone"] as const;

export function isStepKind(value: unknown): value is (typeof STEP_KINDS)[number] {
	return (STEP_KINDS as readonly unknown[]).includes(value);
}

/** What to answer a kind that is none of those, wherever it came from. */
export function unknownStepKind(value: unknown): string {
	return `unknown step kind ${JSON.stringify(value) ?? String(value)} (this hub has: ${STEP_KINDS.join(", ")})`;
}

/** The settings a standalone step may override; null = inherited from the workflow (see standalone.ts). */
export interface StandaloneFields {
	standaloneRunner: string | null;
	standaloneModel: string | null;
	standalonePermissionMode: string | null;
	standaloneSandbox: string | null;
	/** Its reasoning effort (effort.ts); like the model, inherited only while it runs the workflow's agent. */
	standaloneEffort: string | null;
}

/**
 * Where the hub-owned context step sits: BEFORE the first operator step, at a
 * negative index rather than at 0.
 *
 * This is the detail the whole design rests on. `ORDER BY order_index` (and so
 * `listSteps` and `nextPendingStep`) puts it first for free, while renumbering
 * NOTHING — every task step keeps the index it already had, so
 * `stepResultFileName` keeps emitting the same `01-….md`, `02-….md` names, no
 * orphaned duplicates are left behind in the step-results directory (which never
 * deletes), and `steps.at(-1)` still means "the last real step". At index 0 all
 * of that would have had to be migrated exactly once, and could not be rolled
 * back.
 */
export const CONTEXT_STEP_ORDER_INDEX = -1;

/**
 * Statuses a HUMAN may force a step into (see `overrideStepStatus`).
 *
 * Deliberately only the settled ones. `running`/`queued` are owned by the
 * engine — they mean "a job is in flight", and asserting them without a
 * dispatch would leave a step no callback will ever settle — and `waiting` is
 * produced by the manual-review gate, which has its own Continue. What an
 * operator actually needs is to say "this DID work" (`done`), "this did not"
 * (`failed`) or "put it back in the queue" (`pending`).
 */
export const OVERRIDABLE_STEP_STATUSES = ["pending", "done", "failed"] as const;
export type OverridableStepStatus = (typeof OVERRIDABLE_STEP_STATUSES)[number];

/**
 * Statuses a HUMAN may force a workflow into (see `setWorkflowStatus`'s
 * `manual` option). `running` is the engine's own — it means "a dispatch is
 * happening", which a status write can't make true — and `waiting` belongs to
 * the manual-review gate.
 */
export const OVERRIDABLE_WORKFLOW_STATUSES = ["draft", "paused", "completed", "failed"] as const;
export type OverridableWorkflowStatus = (typeof OVERRIDABLE_WORKFLOW_STATUSES)[number];

/** Whether a workflow was created locally or managed by a remote sync server. */
export const WORKFLOW_ORIGINS = ["local", "remote"] as const;
export type WorkflowOrigin = (typeof WORKFLOW_ORIGINS)[number];

/**
 * Where a workflow stands as an instance of a schedule SERIES (null when it
 * isn't one). A series always has exactly one `armed` instance — the next
 * execution, waiting for `next_run_at`. Once it fires it becomes `fired` (a
 * normal workflow from then on) and a clone of it is armed for the following
 * run. `missed` is a `once` schedule the hub was offline past the grace window
 * for; `broken` a series whose next instance couldn't be created;
 * `cancelled` an armed instance whose schedule was cancelled — a normal
 * workflow again, kept in the series only as history.
 */
export const SCHEDULE_STATES = ["armed", "fired", "missed", "cancelled", "broken"] as const;
export type ScheduleState = (typeof SCHEDULE_STATES)[number];

/**
 * Who owns a series' schedule. `server` series were created from the server and
 * are managed only by it — the hub shows them read-only and refuses local
 * schedule edits (409 `server_managed`). `local` series are managed only by the
 * hub.
 */
export const SCHEDULE_MANAGERS = ["local", "server"] as const;
export type ScheduleManager = (typeof SCHEDULE_MANAGERS)[number];

/**
 * The agent a step's run was dispatched with (contract B6, `ranWith`): the CLI, its model and its effort, null =
 * the CLI's default. A runner of null is a run with no agent (a command step's pipeline, which has none).
 */
export interface RanWith {
	runner: string | null;
	model: string | null;
	effort: string | null;
}

/**
 * The last attempt of a step that failed, kept for the retry with another agent (contract B4, failed-attempt.ts): the
 * agent that made it, its model and effort, its answer (redacted; the whole answer is in `answerPath`), and the reason
 * it was rejected. `forceCarry`: a retry with another agent, whose run carries it whatever the agent is. `carried`:
 * a run that carried it was accepted, so it is carried once.
 */
export interface FailedAttempt {
	runner: string;
	model: string | null;
	effort: string | null;
	answer: string;
	answerPath: string;
	reason: string | null;
	forceCarry: boolean;
	carried: boolean;
}

/**
 * An agent change the operator asked for while work of the workflow was in
 * flight (workflow.ts, `requestWorkflowAgent`). It is stored on the row, so it
 * survives a restart, and applied as one unit: the agent, its model and its
 * effort, with the Failure recovery's model and effort it carries (B5).
 * `requestedAt` is when it was asked for.
 */
export interface AgentChange {
	runner: string;
	model: string | null;
	effort: string | null;
	requestedAt: string;
	recoveryModel: string | null;
	recoveryEffort: string | null;
}

export interface Workflow {
	id: string;
	name: string;
	/** awb hook / agent name this workflow's steps dispatch to. */
	agentName: string;
	hookUrl: string;
	/** X-Webhook-Secret for the awb hook. Never returned by the public API. */
	secret: string;
	status: WorkflowStatus;
	/** Claude session the last completed step produced; chained into the next dispatch. */
	lastSessionId: string | null;
	/**
	 * The operator's own conversation this workflow was created to CONTINUE, when
	 * it was created from one (see conversations.ts). Set at creation; a change of
	 * agent ends it (endWorkflowConversation), because the conversation belongs to the earlier agent.
	 * `lastSessionId` moves with whatever the harness reports and
	 * is cleared by a restart, so it cannot answer "which conversation is this
	 * workflow's" after the first step — this can, which is what lets a restart
	 * go back to the adopted conversation instead of starting a blank one.
	 *
	 * Null for every workflow that started from nothing, which is still the
	 * default.
	 */
	adoptedSessionId: string | null;
	/** Absolute path of the progress markdown file under ~/.target. */
	mdPath: string;
	/**
	 * Optional preamble injected before the first step of a fresh conversation
	 * (see runner.ts). It's prepended to the very first dispatch's input and
	 * then lives in the resumed session's history, so it's never re-injected on
	 * later steps — the resumed session already carries it.
	 */
	conversationContext: string | null;
	/**
	 * Whether `conversationContext` has been injected into the workflow's
	 * conversation (session) yet — the guard that keeps it from being injected
	 * twice. Set true when the first session is established, reset to false by
	 * restart (a fresh conversation) and by editing the context.
	 */
	contextInjected: boolean;
	/**
	 * Timestamp of the most recent compaction boundary observed in this
	 * workflow's conversation, or null if it has never been compacted. Written
	 * from the transcript (see compaction.ts) — the harness's own timestamp, not
	 * the hub's clock, so it can be compared against anything else the transcript
	 * says.
	 */
	lastCompactionAt: string | null;
	/**
	 * The boundary whose recovery the hub has already performed. When it differs
	 * from `lastCompactionAt` there is a compaction the conversation hasn't been
	 * re-primed for yet, and the next exec dispatch re-injects the conversation
	 * context. Kept as the boundary's own timestamp rather than a boolean so a
	 * SECOND compaction after the first was handled is detected too.
	 */
	compactionHandledAt: string | null;
	/**
	 * Whether the CURRENT status was forced by a human rather than derived from
	 * the steps. It's what makes an override stick: `reconcileStatus` (which runs
	 * on every read) refuses to re-derive a status a person asserted, so a
	 * workflow corrected to `completed` doesn't flip back to `failed` two seconds
	 * later. Cleared automatically by every engine status write — see
	 * `setWorkflowStatus`.
	 */
	statusManual: boolean;
	/** When that override was made; null when the status is the engine's own. */
	statusManualAt: string | null;
	/**
	 * The model the Failure recovery agent runs with (a model id enabled for the
	 * workflow's runner), or null for the CLI's default. Applied to the
	 * workflow's second awb hook, `<agentName>-recovery` (see recovery.ts).
	 */
	recoveryModel: string | null;
	/**
	 * The reasoning effort the Failure recovery agent runs with (one of the
	 * runner's levels, effort.ts), or null for the CLI's default. Never the
	 * workflow's own effort, which recovery does not inherit (contract row E3).
	 * Applied to the recovery hook next to `recoveryModel`.
	 */
	recoveryEffort: string | null;
	/**
	 * The agent the Failure recovery runs with, when it has its own (contract B5):
	 * a CLI of this hub, with its own model and effort, image and token variables
	 * on the recovery hook. Null = the workflow's agent, as before this version.
	 */
	recoveryRunner: string | null;
	/**
	 * The agent change waiting for the workflow's work to end (B1, B2), or null
	 * when none is pending. Written and cleared only through workflow.ts.
	 */
	agentChange: AgentChange | null;
	/**
	 * The agent whose conversation an applied change ended, while a handoff to the
	 * new agent is still due (B3, the next prompt of the new conversation); null
	 * when none is due. Set by the change, cleared once the handoff is delivered.
	 */
	handoffFrom: string | null;
	/**
	 * The handoff's delivered mark (handoff.ts): the step whose accepted run carried the handoff, or null when it
	 * has not been carried since it became due. Cleared when that run gives back no session (it is carried again),
	 * and given back when its launch is deferred or refused.
	 */
	handoffRun: string | null;
	/** `local` for operator-created workflows; `remote` when created by the sync agent from a server command. */
	origin: WorkflowOrigin;
	/** Server-side workflow id when `origin === "remote"`. */
	remoteId: string | null;
	/** Last time remote metadata was synced from the server. */
	remoteSyncedAt: string | null;
	/** Extra host paths bind-mounted in a docker sandbox, on top of Settings defaults. */
	dockerMounts: string[];
	/**
	 * When the workflow was archived, or null when it isn't. A FLAG, not a
	 * status: `reconcileStatus` re-derives `status` from the steps on every read
	 * and would overwrite an `archived` status, and the completed/failed outcome
	 * has to survive archiving anyway. See `archiveWorkflow`/`autoArchive`
	 * (workflow.ts).
	 */
	archivedAt: string | null;
	/**
	 * Scheduling (see `ScheduleState`). Every execution of a schedule is its own
	 * workflow — an instance — and instances of one schedule share `seriesId`.
	 * All null on a workflow that was never scheduled.
	 */
	seriesId: string | null;
	/** The series' name as set when it was created — instance names are always
	 * rendered from THIS, so "<name> · <date>" never chains into
	 * "<name> · <date> · <date>". */
	seriesName: string | null;
	schedule: ScheduleSpec | null;
	/** IANA zone the schedule's wall-clock times are in. */
	scheduleTimezone: string | null;
	/** Whether a fired run is told about the previous instance (D5). Defaults on. */
	includePrevious: boolean;
	/** The occurrence this instance is (or was) scheduled for. */
	scheduledFor: string | null;
	scheduleState: ScheduleState | null;
	/** When the armed instance fires; null once it has fired or been cancelled. */
	nextRunAt: string | null;
	/** The instance of the same series this one was cloned from. */
	previousInstanceId: string | null;
	/**
	 * The "previous run" reference written at FIRE time (D5), stored apart from
	 * `conversationContext` so it's injected with the context step without ever
	 * becoming part of the context a clone copies — otherwise every instance
	 * would carry all its predecessors' blocks.
	 */
	previousRunBlock: string | null;
	managedBy: ScheduleManager;
	/** When the server acknowledged this instance's creation (remote series). */
	announcedAt: string | null;
	/**
	 * The Targets milestone this workflow belongs to (see targets-store.ts), or
	 * null. A workflow belongs to at most one milestone, and its Target is the
	 * milestone's. Never copied by a clone: a clone joins a milestone only when
	 * one is named for it.
	 */
	milestoneId: string | null;
	/** Its position among the milestone's workflows, 1..k without gaps; null when unlinked. */
	milestoneOrder: number | null;
	createdAt: string;
	updatedAt: string;
}

export interface Step {
	id: string;
	workflowId: string;
	/**
	 * What this row is: an operator-authored `task`, or the hub-owned `context`
	 * step (see `StepKind`). Defaults to `task` everywhere it's absent — an old
	 * DB row, a template, an API body that never heard of it — so nothing that
	 * predates this column changes meaning.
	 */
	kind: StepKind;
	/**
	 * For a `command` step: the pipeline it runs (see `pipeline-store.ts`). Null
	 * for every other kind. Kept as a plain id, not a foreign key, because a
	 * pipeline is only ever deleted when nothing references it (see `deletePipeline`).
	 */
	pipelineId: string | null;
	/** For a `command` step: the input values, keyed by the pipeline's input names. Null otherwise. */
	pipelineInputs: Record<string, string> | null;
	/**
	 * A command step's on-success agent task: run by an agent, with no acceptance
	 * criteria and no judge, when the pipeline passes. Null = no agent, the step
	 * is done as soon as the pipeline passes. Always null for other kinds.
	 */
	onSuccessTask: string | null;
	/**
	 * A command step's on-failure agent task: run by an agent after every failed
	 * pipeline run, before the next retry or the final failure. Null = no agent.
	 * Always null for other kinds.
	 */
	onFailureTask: string | null;
	/**
	 * A standalone step's own agent CLI (`claude`, `free-code`, `cursor`,
	 * `copilot`). Null = inherited from the workflow, which is also the value for
	 * every other kind. Same for the three fields below.
	 */
	standaloneRunner: string | null;
	/** A standalone step's own model id, for its effective agent. Null = inherited. */
	standaloneModel: string | null;
	/** A standalone step's own permission mode (`readOnly` = a hook with none). Null = inherited. */
	standalonePermissionMode: string | null;
	/** Where a standalone step runs: `host` or `docker`. Null = inherited. */
	standaloneSandbox: string | null;
	/**
	 * A standalone step's own reasoning effort, for its effective agent. Null =
	 * inherited: the workflow's effort when the step runs the workflow's agent,
	 * none (the CLI default) with another agent.
	 */
	standaloneEffort: string | null;
	/**
	 * What this step has for the main conversation, waiting to be prepended to the
	 * NEXT agent step's prompt: the summary of a command step's last run, or a
	 * standalone step's output. Cleared (set to null) only once an agent dispatch
	 * has carried it — a failed dispatch leaves it pending, so a retry carries it
	 * again (docs/pipelines.md, "What the agent receives").
	 */
	pendingReport: string | null;
	/** True once an agent dispatch has carried `pendingReport`. Meaningful only while `pendingReport` is set. */
	pendingReportDelivered: boolean;
	/**
	 * Set when an agent change ended the session of the run this judge grades (`clearHeldJudgeSessions`):
	 * the judge then runs in a session of its own and reads the saved result (contract B2). Stays set;
	 * meaningful only while the step is pending in its judge phase.
	 */
	ownSessionJudge: boolean;
	/** The agent the step's last accepted run was dispatched with (B6); null before any run was accepted. */
	ranWith: RanWith | null;
	/** The last failed attempt, kept when the step was reopened (B4); null when none. */
	failedAttempt: FailedAttempt | null;
	orderIndex: number;
	description: string;
	status: StepStatus;
	result: string | null;
	error: string | null;
	/** Claude session this step's run produced, reported by awb's callback. */
	sessionId: string | null;
	/**
	 * Credential for this step's current run. Authenticates awb's
	 * `POST /api/steps/:id/started|result` and, while the run is `queued` or
	 * `running`, `POST /api/tcps/execute`. `dispatchStep` replaces it at the
	 * start of every run, so a token from an earlier prompt is dead.
	 * See `stepAcceptsRunCredential` and docs/tcp-tools.md.
	 */
	callbackToken: string;
	createdAt: string;
	startedAt: string | null;
	/** When the step was accepted by the broker as `queued` (awaiting the workdir lock / its `started` callback). Null once it has started (`startedAt` takes over) or for steps never dispatched. */
	queuedAt: string | null;
	finishedAt: string | null;
	/** Whether the current/last run was triggered on demand (the ▶ button) rather than by the sequential engine. */
	manualRun: boolean;
	/**
	 * Acceptance criteria the agent self-evaluates its result against after
	 * running this step. Empty/null means no judge — the step is accepted as
	 * soon as it runs, exactly like before this feature existed.
	 */
	acceptanceCriteria: string | null;
	/**
	 * Whether this step is gated on a HUMAN before the workflow may advance.
	 * With it on, a step that finished and passed its judge doesn't go `done` —
	 * it (and its workflow) go `waiting` until someone presses Continue. Off by
	 * default, so a workflow that never touches this feature runs exactly as
	 * before.
	 *
	 * Not to be confused with `manualRun`, which is about WHO started the step
	 * (the ▶ button vs. the engine); this is about who ends it.
	 */
	manualReview: boolean;
	/**
	 * Whether this step's work is delegated to a subagent (the Task tool) instead
	 * of being solved inline on the shared session. On by default — that's the
	 * behaviour every workflow had before this flag existed, and it's what keeps
	 * the reused session light (see runner.ts). Turned off, the step carries the
	 * opposite instruction: solve it directly in this thread, spawn nothing.
	 *
	 * Defaults to true wherever it's absent (old DB rows, old templates, an API
	 * body that never heard of it), so nothing silently changes runtime behaviour.
	 */
	useSubagent: boolean;
	/** How many times the judge may reject this step and re-run it before the workflow is failed. 0 = no retries (one shot, then fail if rejected). */
	maxRetries: number;
	/** Seconds to wait before each re-run after a judge reject. 0 = retry immediately. */
	retryIntervalSeconds: number;
	/** Retries already consumed on the current attempt cycle; reset by restart. */
	retryCount: number;
	/**
	 * When the next attempt of a step in its retry wait is due (ISO-8601 UTC), or null.
	 * Only meaningful while `status` is `pending`: a pending step with this set is
	 * waiting `retryIntervalSeconds` before it runs again. Set by `beginRetry`;
	 * cleared by every statement that moves the step out of `pending`.
	 */
	retryAt: string | null;
	/**
	 * Why the retry this step is owed was taken (its `retryAt`, or a held retry): the judge's
	 * rejection reason (`""` allowed), or null for a timeout or a pipeline retry. Kept so a hub
	 * that stops with the retry still owed can hold it again at boot, with its reason.
	 */
	retryReason: string | null;
	/**
	 * Last moment this step's agent was observed doing something — the mtime of
	 * the freshest artifact its harness wrote (see progress.ts). Seeded with the
	 * run start when the step goes `running`, so the idle clock always has a
	 * reference. This is what the stale sweep measures instead of the old wall
	 * clock: a step that keeps writing is never timed out for being slow.
	 */
	lastProgressAt: string | null;
	/** Which artifact that signal came from (`transcript`, `session-file`, `run-log`) — kept for diagnosing a timeout after the fact. */
	lastProgressKind: ProgressKind | null;
	/** Fingerprint of the observed artifact; progress is only recorded when it changes, so an untouched file can't keep a hung step alive. */
	lastProgressToken: string | null;
	/** Which job the step's in-flight callback belongs to (see StepPhase). */
	phase: StepPhase;
	/**
	 * Whether this step is part of the current run selection. The sequential
	 * engine only ever dispatches selected steps, so Start/Resume/Restart run
	 * exactly the chosen subset. New steps default to selected (so workflows
	 * that never use this feature keep running everything), with one exception:
	 * a step appended while the workflow is mid-run lands UNSELECTED (see
	 * `addStep` in workflow.ts), because nobody ticked it and the engine must
	 * not dispatch it the moment the in-flight step finishes. An explicit
	 * empty selection via `setStepSelection` marks every step unselected —
	 * "select nothing" means nothing runs, not "run everything".
	 *
	 * A step that reaches `done` clears its own flag (see `DESELECT_ON_DONE`):
	 * the selection is what the NEXT run should do, and finished work isn't it.
	 */
	selected: boolean;
	/**
	 * Whether the CURRENT status was forced by a human (`overrideStepStatus`)
	 * rather than reported by a run. Purely a marker — the status itself is a
	 * normal one, so progress %, the .md file and the sequential engine all read
	 * it exactly as they would a status the engine wrote. Cleared the moment the
	 * step runs again (any dispatch/reset re-authors the status).
	 */
	statusManual: boolean;
	/** When that override was made; null when the status came from a run. */
	statusManualAt: string | null;
	/**
	 * Failure recovery ("Recover on failure"): when this step fails for good (a
	 * final judge rejection, a command step's final failure, a timeout with no
	 * retries left), the hub dispatches a recovery agent that fixes the plan and
	 * relaunches the workflow instead of stopping it. Off by default, so a step
	 * that never touches the toggle fails exactly as before.
	 */
	recoverOnFailure: boolean;
	/** How many recoveries this step may use (integer ≥ 0, default 1). */
	maxRecoveries: number;
	/** Recoveries already started for this step. Hub-owned; kept by "reopen step", reset by restart. */
	recoveryCount: number;
}

/** Theme colours for a step sticky note — warning (amber), success (green), neutral (grey). */
export const STEP_NOTE_THEMES = ["warning", "success", "neutral"] as const;
export type StepNoteTheme = (typeof STEP_NOTE_THEMES)[number];

/** Who wrote a step note: the operator in the UI, or an agent through `add_step_note`. */
export const STEP_NOTE_SOURCES = ["operator", "agent"] as const;
export type StepNoteSource = (typeof STEP_NOTE_SOURCES)[number];

/** A sticky note attached to a workflow step, persisted in `step_notes`. */
export interface StepNote {
	id: string;
	stepId: string;
	workflowId: string;
	content: string;
	theme: StepNoteTheme;
	source: StepNoteSource;
	createdAt: string;
	updatedAt: string;
}

/**
 * A note stored inline on a template step (JSON inside `templates.steps`).
 * Templates never execute, so notes live with the step definition and are
 * copied onto real steps when the template is used.
 */
export interface TemplateStepNote {
	id: string;
	content: string;
	theme: StepNoteTheme;
}

/**
 * A single step within a `Template`, mirroring the fields the "+ Add step"
 * form on a workflow collects (see `insertStep`'s options) — a template just
 * stores them ahead of time so they can seed those same fields when the
 * template is used to create real steps later. Templates never execute, so
 * unlike `Step` there's no status/retry/session tracking here.
 */
// A standalone step's settings are there only for one (null = inherited).
export interface TemplateStep extends Partial<StandaloneFields> {
	description: string;
	/** `command` and `standalone` seed a step of that kind (see `StepKind`); absent or `task` reads as an agent step, as every template before this existed. */
	kind: StepKind;
	/** Seeds `Step.pipelineId` for a command step. Null for every other kind. */
	pipelineId: string | null;
	/** Seeds `Step.pipelineInputs` for a command step. Null for every other kind. */
	pipelineInputs: Record<string, string> | null;
	/** Seeds `Step.onSuccessTask`. Null for every other kind, and when the template has none. */
	onSuccessTask?: string | null;
	/** Seeds `Step.onFailureTask`. Null for every other kind, and when the template has none. */
	onFailureTask?: string | null;
	acceptanceCriteria: string | null;
	/** Seeds `Step.manualReview` — a template that encodes "a human signs this step off" would be useless if the flag were dropped on use. */
	manualReview: boolean;
	/** Seeds `Step.useSubagent`; absent (a template saved before the toggle existed) reads as true, the historical behaviour. */
	useSubagent: boolean;
	maxRetries: number;
	retryIntervalSeconds: number;
	/** Seeds `Step.recoverOnFailure` (Failure recovery); absent (a template from before it existed) reads as false. */
	recoverOnFailure: boolean;
	/** Seeds `Step.maxRecoveries`; absent reads as 1, the step default. */
	maxRecoveries: number;
	/** Optional sticky notes copied onto workflow steps when this template is used. */
	notes?: TemplateStepNote[];
}

export interface Template {
	id: string;
	name: string;
	tags: string[];
	steps: TemplateStep[];
	tcpIds: string[];
	tcpSelections: TcpSelection[];
	resourceSelections: ResourceSelection[];
	/** `server` copies are pulled from the catalog and are read-only locally. */
	origin: "local" | "server";
	/** How this copy arrived: `workflow`, `catalog`, or `workflow,catalog`. */
	syncSource: string | null;
	syncedAt: string | null;
	/** True when the server no longer grants this copy but something still references it. */
	revoked: boolean;
	createdAt: string;
	updatedAt: string;
}

export type CatalogSyncSource = "workflow" | "catalog";

export function mergeCatalogSyncSources(existing: string | null | undefined, incoming: CatalogSyncSource): string {
	const parts = new Set(
		String(existing ?? "")
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part === "workflow" || part === "catalog"),
	);
	parts.add(incoming);
	return (["workflow", "catalog"] as const).filter((part) => parts.has(part)).join(",");
}

export function dropCatalogSyncSource(existing: string | null | undefined): string | null {
	const parts = new Set(
		String(existing ?? "")
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part === "workflow" || part === "catalog"),
	);
	parts.delete("catalog");
	const next = (["workflow", "catalog"] as const).filter((part) => parts.has(part)).join(",");
	return next === "" ? null : next;
}

export function catalogSyncSourceIncludes(existing: string | null | undefined, source: CatalogSyncSource): boolean {
	return String(existing ?? "")
		.split(",")
		.map((part) => part.trim())
		.includes(source);
}

export function setTemplateSyncMeta(id: string, input: { syncSource: string | null; revoked: boolean }): void {
	const existing = getTemplate(id);
	if (!existing) return;
	open()
		.prepare("UPDATE templates SET sync_source = ?, revoked = ?, updated_at = ? WHERE id = ?")
		.run(input.syncSource, input.revoked ? 1 : 0, new Date().toISOString(), id);
}

export class TemplateStoreError extends Error {
	readonly code: string;
	constructor(code: string) {
		super(code);
		this.name = "TemplateStoreError";
		this.code = code;
	}
}

/**
 * A template has a step this hub cannot store as written: one of a kind it does
 * not know, from a newer hub or a typo. Storing it as an agent step, the kind a
 * step has when it names none, would run something else under its name.
 */
export class TemplateStepError extends Error {
	readonly code = "unknown_step_kind";
	constructor(message: string) {
		super(message);
		this.name = "TemplateStepError";
	}
}

let db: DatabaseSync | null = null;

/**
 * Settings key for the one-time list of workflow ids captured by `open()`'s
 * migration the moment `reported_meta_digest`/`reported_plan_digest` are
 * added — see `takeLegacyDigestBackfillIds` and its caller in workflow.ts.
 */
const REPORT_LEGACY_DIGEST_BACKFILL_KEY = "report:legacy_digest_backfill_ids";

/**
 * Closes the database handle; the next `open()` opens the file again and runs
 * its migrations, exactly as a new hub process would. Only the tests call it
 * (a hub restart: what survives it is what the file holds).
 */
export function closeDatabase(): void {
	if (!db) return;
	db.close();
	db = null;
}

/**
 * Exported for `account.ts`, which owns the auth/sessions tables the same way
 * this module owns workflows/steps/templates. Nothing else should reach for it.
 */
export function open(): DatabaseSync {
	if (db) return db;
	const file = dbFile();
	ensureTargetDirSecure();
	db = new DatabaseSync(file);
	try {
		fs.chmodSync(file, 0o600);
	} catch {
		// Best effort on filesystems without POSIX permission bits.
	}
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec(`
		CREATE TABLE IF NOT EXISTS workflows (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			agent_name TEXT NOT NULL UNIQUE,
			hook_url TEXT NOT NULL,
			secret TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'draft',
			last_session_id TEXT,
			adopted_session_id TEXT,
			md_path TEXT NOT NULL,
			conversation_context TEXT,
			context_injected INTEGER NOT NULL DEFAULT 0,
			last_compaction_at TEXT,
			compaction_handled_at TEXT,
			completion_notified INTEGER NOT NULL DEFAULT 0,
			status_manual INTEGER NOT NULL DEFAULT 0,
			status_manual_at TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS steps (
			id TEXT PRIMARY KEY,
			workflow_id TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'task',
			order_index INTEGER NOT NULL,
			description TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			result TEXT,
			error TEXT,
			session_id TEXT,
			callback_token TEXT NOT NULL,
			created_at TEXT NOT NULL,
			started_at TEXT,
			queued_at TEXT,
			finished_at TEXT,
			is_manual_run INTEGER NOT NULL DEFAULT 0,
			manual_review INTEGER NOT NULL DEFAULT 0,
			use_subagent INTEGER NOT NULL DEFAULT 1,
			acceptance_criteria TEXT,
			max_retries INTEGER NOT NULL DEFAULT 0,
			retry_interval_seconds INTEGER NOT NULL DEFAULT 0,
			retry_count INTEGER NOT NULL DEFAULT 0,
			phase TEXT NOT NULL DEFAULT 'exec',
			selected INTEGER NOT NULL DEFAULT 1,
			last_progress_at TEXT,
			last_progress_kind TEXT,
			last_progress_token TEXT,
			status_manual INTEGER NOT NULL DEFAULT 0,
			status_manual_at TEXT,
			pipeline_id TEXT,
			pipeline_inputs TEXT,
			pending_report TEXT,
			pending_report_delivered INTEGER NOT NULL DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS idx_steps_workflow ON steps(workflow_id, order_index);
		CREATE TABLE IF NOT EXISTS pipelines (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			tags TEXT NOT NULL DEFAULT '[]',
			source TEXT NOT NULL,
			source_hash TEXT NOT NULL,
			trusted_hash TEXT,
			origin TEXT NOT NULL DEFAULT 'local',
			sync_source TEXT,
			synced_at TEXT,
			revoked INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS pipeline_runs (
			id TEXT PRIMARY KEY,
			step_id TEXT NOT NULL,
			workflow_id TEXT NOT NULL,
			attempt INTEGER NOT NULL,
			pipeline_id TEXT NOT NULL,
			source_hash TEXT NOT NULL,
			conclusion TEXT,
			cancelled INTEGER NOT NULL DEFAULT 0,
			error TEXT,
			started_at TEXT NOT NULL,
			finished_at TEXT,
			log_path TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_pipeline_runs_step ON pipeline_runs(step_id, attempt);
		CREATE INDEX IF NOT EXISTS idx_pipeline_runs_workflow ON pipeline_runs(workflow_id);
		CREATE TABLE IF NOT EXISTS pipeline_run_steps (
			run_id TEXT NOT NULL,
			idx INTEGER NOT NULL,
			name TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			exit_code INTEGER,
			started_at TEXT,
			finished_at TEXT,
			log_offset INTEGER NOT NULL DEFAULT 0,
			log_length INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (run_id, idx)
		);
		CREATE TABLE IF NOT EXISTS pipeline_secrets (
			name TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS templates (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			tags TEXT NOT NULL DEFAULT '',
			steps TEXT NOT NULL DEFAULT '[]',
			tcp_ids TEXT NOT NULL DEFAULT '[]',
			tcp_selections TEXT NOT NULL DEFAULT '[]',
			resource_selections TEXT NOT NULL DEFAULT '[]',
			origin TEXT NOT NULL DEFAULT 'local',
			sync_source TEXT,
			synced_at TEXT,
			revoked INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS settings (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS attachments (
			id TEXT PRIMARY KEY,
			workflow_id TEXT NOT NULL,
			step_id TEXT,
			field TEXT NOT NULL,
			filename TEXT NOT NULL,
			mime TEXT NOT NULL,
			size INTEGER NOT NULL,
			path TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_attachments_owner ON attachments(workflow_id, step_id, field);
		-- The single-user access layer (see account.ts / plan in usershandler.html).
		-- auth is a SINGLETON: the CHECK (id = 1) constraint makes a second row
		-- impossible, so the row's existence doubles as the "setup completed" flag
		-- and a raced double-setup loses to a constraint violation (mapped to 409).
		-- sessions stores only SHA-256 hashes of the opaque cookie tokens — a DB
		-- read cannot mint a session.
		CREATE TABLE IF NOT EXISTS auth (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			display_name TEXT,
			password_hash TEXT NOT NULL,
			password_salt TEXT NOT NULL,
			recovery_token_hash TEXT NOT NULL,
			recovery_token_set_at TEXT NOT NULL,
			failed_logins INTEGER NOT NULL DEFAULT 0,
			locked_until TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS sessions (
			token_hash TEXT PRIMARY KEY,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			last_seen_at TEXT NOT NULL
		);
		-- Durable outbound queue for activity reporting (see reporter.ts /
		-- docs/report-server.es.html section 5). Append-only: emit() INSERTs, the
		-- daemon's flusher marks rows delivered or schedules a retry. The id column
		-- is the event's own uuid, so the server can dedupe a re-sent batch.
		-- Surviving restarts and offline periods is the whole point of persisting
		-- it rather than buffering in memory.
		CREATE TABLE IF NOT EXISTS report_events (
			id           TEXT PRIMARY KEY,
			kind         TEXT NOT NULL,
			workflow_id  TEXT,
			session_id   TEXT,
			payload      TEXT NOT NULL,
			created_at   TEXT NOT NULL,
			delivered_at TEXT,
			attempts     INTEGER NOT NULL DEFAULT 0,
			next_try_at  TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_report_pending ON report_events(delivered_at, next_try_at);
		CREATE TABLE IF NOT EXISTS step_notes (
			id TEXT PRIMARY KEY,
			step_id TEXT NOT NULL,
			workflow_id TEXT NOT NULL,
			content TEXT NOT NULL,
			theme TEXT NOT NULL DEFAULT 'neutral',
			source TEXT NOT NULL DEFAULT 'operator',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_step_notes_step ON step_notes(step_id, created_at);
	`);
	// `CREATE TABLE IF NOT EXISTS` above is a no-op on a `steps` table that
	// already existed before these columns were added — add any that are missing
	// here so upgrades don't need a fresh DB. (Older DBs may still carry
	// now-unused isolated_* columns from an earlier iteration of this feature;
	// harmless to leave.)
	const database = db;
	const existingColumns = new Set(
		(database.prepare("PRAGMA table_info(steps)").all() as Record<string, unknown>[]).map((c) => String(c.name)),
	);
	const addColumn = (name: string, ddl: string) => {
		if (!existingColumns.has(name)) database.exec(`ALTER TABLE steps ADD COLUMN ${ddl};`);
	};
	addColumn("is_manual_run", "is_manual_run INTEGER NOT NULL DEFAULT 0");
	addColumn("manual_review", "manual_review INTEGER NOT NULL DEFAULT 0");
	// DEFAULT 1: every step written before the toggle existed ran through a
	// subagent, so that's what an upgraded row has to keep saying.
	addColumn("use_subagent", "use_subagent INTEGER NOT NULL DEFAULT 1");
	addColumn("acceptance_criteria", "acceptance_criteria TEXT");
	addColumn("max_retries", "max_retries INTEGER NOT NULL DEFAULT 0");
	addColumn("retry_interval_seconds", "retry_interval_seconds INTEGER NOT NULL DEFAULT 0");
	addColumn("retry_count", "retry_count INTEGER NOT NULL DEFAULT 0");
	addColumn("phase", "phase TEXT NOT NULL DEFAULT 'exec'");
	addColumn("selected", "selected INTEGER NOT NULL DEFAULT 1");
	addColumn("queued_at", "queued_at TEXT");
	addColumn("last_progress_at", "last_progress_at TEXT");
	addColumn("last_progress_kind", "last_progress_kind TEXT");
	addColumn("last_progress_token", "last_progress_token TEXT");
	addColumn("retry_at", "retry_at TEXT");
	addColumn("retry_reason", "retry_reason TEXT");
	addColumn("status_manual", "status_manual INTEGER NOT NULL DEFAULT 0");
	addColumn("status_manual_at", "status_manual_at TEXT");
	// Set when the operator aborts a running/queued step (`failRunningStep` with
	// "aborted"), consumed by the next exec dispatch (`takeStepInterrupted`).
	// A column rather than `error === "aborted"` because Restart's `resetSteps`
	// clears `error` before the step is re-dispatched, and the note must survive that.
	addColumn("interrupted", "interrupted INTEGER NOT NULL DEFAULT 0");
	// The last agent run dispatched for the step (quota-preflight.ts): the
	// operation it is, a hash of its callback token, and what its dispatch
	// consumed. NULL = none recorded (every row from before it existed): such a
	// run is never deferred by the pre-start check.
	addColumn("run_record", "run_record TEXT");
	// DEFAULT 'task': every step that exists is one the operator wrote, so an
	// upgraded row has to keep saying exactly that. This is a pure ADD COLUMN with
	// a non-null default — no row is rewritten, no table is recreated, and a
	// workflow that is MID-RUN while the upgrade happens is untouched: an older
	// process still reading this DB sees `SELECT *` gain a column it ignores, and
	// its INSERTs name their columns explicitly, so the default fills this one in.
	addColumn("kind", "kind TEXT NOT NULL DEFAULT 'task'");
	// Command steps (docs/pipelines.md, "Data model"). All four are nullable or
	// default to "nothing pending", so an upgraded row is an agent step exactly as
	// before: no pipeline, no inputs, no report waiting for the agent.
	addColumn("pipeline_id", "pipeline_id TEXT");
	addColumn("pipeline_inputs", "pipeline_inputs TEXT");
	addColumn("pending_report", "pending_report TEXT");
	addColumn("pending_report_delivered", "pending_report_delivered INTEGER NOT NULL DEFAULT 0");
	// A judge whose session an agent change ended (see clearHeldJudgeSessions): it reads the saved result in a session of its own.
	addColumn("own_session_judge", "own_session_judge INTEGER NOT NULL DEFAULT 0");
	// The agent the step's last accepted run was dispatched with (JSON RanWith, contract B6).
	addColumn("ran_with", "ran_with TEXT");
	// The last failed attempt of the step, kept for the retry with another agent (JSON FailedAttempt, contract B4).
	addColumn("failed_attempt", "failed_attempt TEXT");
	// Branch agents of a command step (docs/pipelines.md, "Branch agents"). NULL =
	// no agent, which is what every command step was before these existed.
	addColumn("on_success_task", "on_success_task TEXT");
	addColumn("on_failure_task", "on_failure_task TEXT");
	// Standalone steps (standalone.ts). NULL = inherited from the workflow; every
	// row from before the kind existed is another kind, where they mean nothing.
	addColumn("standalone_runner", "standalone_runner TEXT");
	addColumn("standalone_model", "standalone_model TEXT");
	addColumn("standalone_permission_mode", "standalone_permission_mode TEXT");
	addColumn("standalone_sandbox", "standalone_sandbox TEXT");
	// Reasoning effort (effort.ts). NULL = inherited, which is what a step from
	// before efforts existed did: it ran with whatever the CLI was configured with.
	addColumn("standalone_effort", "standalone_effort TEXT");
	// Failure recovery (recovery.ts). DEFAULT 0 / 1 / 0: an upgraded row is a step
	// with the toggle off — it fails exactly as before — and an unused budget.
	addColumn("recover_on_failure", "recover_on_failure INTEGER NOT NULL DEFAULT 0");
	addColumn("max_recoveries", "max_recoveries INTEGER NOT NULL DEFAULT 1");
	addColumn("recovery_count", "recovery_count INTEGER NOT NULL DEFAULT 0");
	// `step_notes` existed before `source` did, and the CREATE TABLE above skips an
	// existing table. DEFAULT 'operator': every note written before agents could add
	// one was written by the operator, so an upgraded row keeps saying that and keeps
	// its created_at/rowid order (which `listStepNotes` sorts by).
	const existingStepNoteColumns = new Set(
		(database.prepare("PRAGMA table_info(step_notes)").all() as Record<string, unknown>[]).map((c) => String(c.name)),
	);
	if (!existingStepNoteColumns.has("source")) {
		database.exec("ALTER TABLE step_notes ADD COLUMN source TEXT NOT NULL DEFAULT 'operator';");
	}
	// Same upgrade safety for the `workflows` table: `conversation_context` and
	// `context_injected` were added after launch, so an older DB won't have them.
	const existingWorkflowColumns = new Set(
		(database.prepare("PRAGMA table_info(workflows)").all() as Record<string, unknown>[]).map((c) => String(c.name)),
	);
	const addWorkflowColumn = (name: string, ddl: string) => {
		if (!existingWorkflowColumns.has(name)) database.exec(`ALTER TABLE workflows ADD COLUMN ${ddl};`);
	};
	addWorkflowColumn("conversation_context", "conversation_context TEXT");
	// Failure recovery's model. NULL = the CLI's default model.
	addWorkflowColumn("recovery_model", "recovery_model TEXT");
	// Failure recovery's reasoning effort. NULL = the CLI's default, which is
	// what every recovery from before efforts existed ran with.
	addWorkflowColumn("recovery_effort", "recovery_effort TEXT");
	// Failure recovery's own agent (B5). NULL = the workflow's agent, which is what every recovery ran with before this.
	addWorkflowColumn("recovery_runner", "recovery_runner TEXT");
	// Nullable with no default: an existing DB upgrades to "this workflow adopted
	// no conversation", which is what every workflow created before this existed
	// did.
	addWorkflowColumn("adopted_session_id", "adopted_session_id TEXT");
	addWorkflowColumn("context_injected", "context_injected INTEGER NOT NULL DEFAULT 0");
	// Compaction bookkeeping. Both nullable with no default, so an existing DB
	// upgrades to "never compacted, nothing to re-inject" — which is exactly what
	// a workflow that ran before the hub could see compactions should read as.
	addWorkflowColumn("last_compaction_at", "last_compaction_at TEXT");
	addWorkflowColumn("compaction_handled_at", "compaction_handled_at TEXT");
	addWorkflowColumn("status_before_review", "status_before_review TEXT");
	addWorkflowColumn("completion_notified", "completion_notified INTEGER NOT NULL DEFAULT 0");
	addWorkflowColumn("status_manual", "status_manual INTEGER NOT NULL DEFAULT 0");
	addWorkflowColumn("status_manual_at", "status_manual_at TEXT");
	// Remote sync metadata (docs/remote-sync-hybrid). DEFAULT 'local' keeps every
	// pre-existing row a local workflow with no server id.
	addWorkflowColumn("origin", "origin TEXT NOT NULL DEFAULT 'local'");
	addWorkflowColumn("remote_id", "remote_id TEXT");
	addWorkflowColumn("remote_synced_at", "remote_synced_at TEXT");
	addWorkflowColumn("docker_mounts", "docker_mounts TEXT NOT NULL DEFAULT '[]'");
	// Archive flag (ISO timestamp). Nullable with no default, so an existing DB
	// upgrades to "nothing archived". Indexed because list views filter on it
	// (archived vs not) and the auto-archive sweep selects `archived_at IS NULL`.
	// Created here, after the column is guaranteed to exist, not in the CREATE
	// TABLE block above (which an older DB skips).
	addWorkflowColumn("archived_at", "archived_at TEXT");
	// The agent change waiting for the workflow's work to end, as JSON (AgentChange),
	// and the agent a handoff is still due from. Both nullable: an existing DB
	// upgrades to "no change pending, no handoff due".
	addWorkflowColumn("agent_change", "agent_change TEXT");
	addWorkflowColumn("handoff_from", "handoff_from TEXT");
	addWorkflowColumn("handoff_run", "handoff_run TEXT");
	database.exec("CREATE INDEX IF NOT EXISTS idx_workflows_archived ON workflows(archived_at);");
	// Scheduled workflows (series + instances). All nullable or defaulted so an
	// existing DB upgrades to "nothing scheduled". include_previous DEFAULT 1:
	// the previous-run reference is on unless the operator turns it off.
	// managed_by DEFAULT 'local': every pre-existing row is the hub's own.
	addWorkflowColumn("series_id", "series_id TEXT");
	addWorkflowColumn("series_name", "series_name TEXT");
	addWorkflowColumn("schedule_json", "schedule_json TEXT");
	addWorkflowColumn("schedule_timezone", "schedule_timezone TEXT");
	addWorkflowColumn("include_previous", "include_previous INTEGER NOT NULL DEFAULT 1");
	addWorkflowColumn("scheduled_for", "scheduled_for TEXT");
	addWorkflowColumn("schedule_state", "schedule_state TEXT");
	addWorkflowColumn("next_run_at", "next_run_at TEXT");
	addWorkflowColumn("previous_instance_id", "previous_instance_id TEXT");
	addWorkflowColumn("previous_run_block", "previous_run_block TEXT");
	addWorkflowColumn("managed_by", "managed_by TEXT NOT NULL DEFAULT 'local'");
	addWorkflowColumn("announced_at", "announced_at TEXT");
	// "This scheduled run's failure was announced" — the failed-run twin of
	// `completion_notified`, reset whenever the workflow leaves `failed`. A DB
	// that gains the column marks the runs that ALREADY failed as announced: the
	// upgrade must not greet the operator with a Slack message per old failure.
	if (!existingWorkflowColumns.has("failure_notified")) {
		addWorkflowColumn("failure_notified", "failure_notified INTEGER NOT NULL DEFAULT 0");
		database.exec("UPDATE workflows SET failure_notified = 1 WHERE status = 'failed';");
	}
	// Digests of the last `workflow.updated` metadata and plan successfully
	// queued for this workflow (see reportEmit/reportPlan in workflow.ts).
	// Nullable with no default: a workflow that reaches the normal announce
	// path with a NULL digest reads as "never announced" and gets sent once,
	// then falls silent again until its reported content actually changes.
	const isFirstDigestMigration = !existingWorkflowColumns.has("reported_meta_digest");
	addWorkflowColumn("reported_meta_digest", "reported_meta_digest TEXT");
	addWorkflowColumn("reported_plan_digest", "reported_plan_digest TEXT");
	if (isFirstDigestMigration) {
		// Every workflow that exists at this exact moment predates these
		// columns — capture their ids so workflow.ts can mark them as already
		// announced (persisting their current digest directly, without ever
		// calling reportEmit) instead of re-sending the operator's entire
		// workflow history to the report server once more on the first
		// post-upgrade restart. A workflow created after this point is
		// correctly excluded: it never lands in this list, so it goes through
		// the normal announce path and gets sent for real. Empty on a brand
		// new install, since `workflows` has no rows yet at this point.
		const legacyIds = (database.prepare("SELECT id FROM workflows").all() as { id: string }[]).map((r) => r.id);
		if (legacyIds.length > 0) {
			database
				.prepare(
					`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
					 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
				)
				.run(REPORT_LEGACY_DIGEST_BACKFILL_KEY, JSON.stringify(legacyIds), new Date().toISOString());
		}
	}
	// The scheduler tick looks up armed instances by state on every tick, and
	// series views list instances by series.
	database.exec("CREATE INDEX IF NOT EXISTS idx_workflows_schedule_state ON workflows(schedule_state);");
	database.exec("CREATE INDEX IF NOT EXISTS idx_workflows_series ON workflows(series_id);");
	// Targets (targets-store.ts): the milestone a workflow belongs to and its
	// position inside it. Both nullable with no default, so an existing DB
	// upgrades to "no workflow is in a Target". Indexed because every milestone
	// read selects its workflows by it.
	addWorkflowColumn("milestone_id", "milestone_id TEXT");
	addWorkflowColumn("milestone_order", "milestone_order INTEGER");
	database.exec("CREATE INDEX IF NOT EXISTS idx_workflows_milestone ON workflows(milestone_id);");
	// Persistent schedule notices (missed/skipped/broken/failed runs): they must
	// outlive a restart so the operator sees them until acknowledging them.
	database.exec(`
		CREATE TABLE IF NOT EXISTS schedule_notices (
			id              TEXT PRIMARY KEY,
			workflow_id     TEXT,
			series_id       TEXT,
			kind            TEXT NOT NULL,
			reason          TEXT,
			detail_json     TEXT NOT NULL DEFAULT '{}',
			created_at      TEXT NOT NULL,
			acknowledged_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_schedule_notices_open ON schedule_notices(acknowledged_at, created_at);
	`);
	// Failure recovery attempts (recovery.ts). One row per attempt, kept as
	// history. `token_hash` is the SHA-256 of the recovery token handed to the
	// recovery agent; only a `running` row's token is accepted, so the token dies
	// with the attempt. `callback_token` authenticates awb's started/result
	// callbacks for the recovery run.
	database.exec(`
		CREATE TABLE IF NOT EXISTS recoveries (
			id             TEXT PRIMARY KEY,
			workflow_id    TEXT NOT NULL,
			step_id        TEXT NOT NULL,
			status         TEXT NOT NULL DEFAULT 'running',
			failure_kind   TEXT NOT NULL,
			reason         TEXT NOT NULL,
			token_hash     TEXT NOT NULL,
			callback_token TEXT NOT NULL,
			changes        TEXT NOT NULL DEFAULT '[]',
			outcome_reason TEXT,
			result         TEXT,
			session_id     TEXT,
			notification   TEXT,
			started_at     TEXT NOT NULL,
			run_started_at TEXT,
			finished_at    TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_recoveries_workflow ON recoveries(workflow_id, started_at);
	`);
	// When a held recovery was relaunched (see setRecoveryRelaunchedAt). A column of its own: run_started_at stays null until the
	// broker reports the run started, which is what the pre-start check reads. Added to a table of an earlier version here.
	if (!(database.prepare("PRAGMA table_info(recoveries)").all() as { name: string }[]).some((c) => c.name === "relaunched_at")) {
		database.exec("ALTER TABLE recoveries ADD COLUMN relaunched_at TEXT;");
	}
	// Usage protection (quota-wait.ts): an agent launch deferred because the
	// account's quota is above the threshold. One row per wait, kept as history
	// once cleared; at most ONE active (uncleared) row per workflow, enforced by
	// the partial unique index. `replay` holds what is needed to launch the
	// exact operation later (dispatch options, branch task, recovery kind and
	// reason) and never leaves the hub; `blocking_windows` is the G3 JSON array.
	database.exec(`
		CREATE TABLE IF NOT EXISTS quota_waits (
			id                 TEXT PRIMARY KEY,
			workflow_id        TEXT NOT NULL,
			step_id            TEXT NOT NULL,
			runner             TEXT NOT NULL,
			model              TEXT,
			account_key        TEXT,
			operation_kind     TEXT NOT NULL,
			operation_phase    TEXT NOT NULL,
			operation_manual   INTEGER NOT NULL DEFAULT 0,
			operation_branch   TEXT,
			reason             TEXT NOT NULL,
			threshold_percent  REAL NOT NULL,
			blocking_windows   TEXT NOT NULL DEFAULT '[]',
			since              TEXT NOT NULL,
			last_check_at      TEXT NOT NULL,
			next_check_at      TEXT NOT NULL,
			checks             INTEGER NOT NULL DEFAULT 1,
			paused_by_operator INTEGER NOT NULL DEFAULT 0,
			replay             TEXT NOT NULL DEFAULT '{}',
			claimed_at         TEXT,
			outcome            TEXT,
			cleared_at         TEXT,
			updated_at         TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_quota_waits_active ON quota_waits(workflow_id) WHERE cleared_at IS NULL;
		CREATE INDEX IF NOT EXISTS idx_quota_waits_next_check ON quota_waits(cleared_at, next_check_at);
	`);
	// `claimed_at`: a resume in progress (claimed, not yet launched). A row left
	// claimed by a hub that stopped mid-launch is re-armed at boot.
	if (
		!(database.prepare("PRAGMA table_info(quota_waits)").all() as Record<string, unknown>[]).some(
			(c) => String(c.name) === "claimed_at",
		)
	) {
		database.exec("ALTER TABLE quota_waits ADD COLUMN claimed_at TEXT;");
	}
	// `origin` (milestone M6 bridge, optional in the API): where the wait came
	// from. NULL (every row written before it existed) reads as "launch": the gate
	// before the dispatch. "queued": the pre-start check of a run that was
	// already queued on the broker (quota-preflight.ts).
	if (
		!(database.prepare("PRAGMA table_info(quota_waits)").all() as Record<string, unknown>[]).some(
			(c) => String(c.name) === "origin",
		)
	) {
		database.exec("ALTER TABLE quota_waits ADD COLUMN origin TEXT;");
	}
	const existingTemplateColumns = new Set(
		(database.prepare("PRAGMA table_info(templates)").all() as Record<string, unknown>[]).map((c) => String(c.name)),
	);
	const addTemplateColumn = (name: string, ddl: string) => {
		if (!existingTemplateColumns.has(name)) database.exec(`ALTER TABLE templates ADD COLUMN ${ddl};`);
	};
	addTemplateColumn("tcp_ids", "tcp_ids TEXT NOT NULL DEFAULT '[]'");
	addTemplateColumn("tcp_selections", "tcp_selections TEXT NOT NULL DEFAULT '[]'");
	addTemplateColumn("resource_selections", "resource_selections TEXT NOT NULL DEFAULT '[]'");
	addTemplateColumn("origin", "origin TEXT NOT NULL DEFAULT 'local'");
	addTemplateColumn("sync_source", "sync_source TEXT");
	addTemplateColumn("synced_at", "synced_at TEXT");
	addTemplateColumn("revoked", "revoked INTEGER NOT NULL DEFAULT 0");
	// RCI was first shipped as SCI, storing the same value in `skill_selections`.
	// Carry it across so a template built then still attaches its set.
	if (existingTemplateColumns.has("skill_selections")) {
		database.exec(
			"UPDATE templates SET resource_selections = skill_selections WHERE resource_selections = '[]' AND skill_selections != '[]';",
		);
	}
	if (existingTemplateColumns.has("mtp_ids") && !existingTemplateColumns.has("tcp_ids")) {
		database.exec("ALTER TABLE templates RENAME COLUMN mtp_ids TO tcp_ids;");
	} else if (existingTemplateColumns.has("mtp_ids") && existingTemplateColumns.has("tcp_ids")) {
		database.exec("UPDATE templates SET tcp_ids = mtp_ids WHERE tcp_ids = '[]' AND mtp_ids != '[]';");
	}
	if (existingTemplateColumns.has("mtp_selections") && !existingTemplateColumns.has("tcp_selections")) {
		database.exec("ALTER TABLE templates RENAME COLUMN mtp_selections TO tcp_selections;");
	} else if (existingTemplateColumns.has("mtp_selections") && existingTemplateColumns.has("tcp_selections")) {
		database.exec(
			"UPDATE templates SET tcp_selections = mtp_selections WHERE tcp_selections = '[]' AND mtp_selections != '[]';",
		);
	}
	return db;
}

/** Filesystem/URL-safe slug used as the awb hook name (e.g. "release-notes"). */
export function slugify(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "workflow";
}

function rowToWorkflow(row: Record<string, unknown>): Workflow {
	return {
		id: String(row.id),
		name: String(row.name),
		agentName: String(row.agent_name),
		hookUrl: String(row.hook_url),
		secret: String(row.secret),
		status: row.status as WorkflowStatus,
		lastSessionId: row.last_session_id == null ? null : String(row.last_session_id),
		adoptedSessionId: row.adopted_session_id == null ? null : String(row.adopted_session_id),
		mdPath: String(row.md_path),
		conversationContext: row.conversation_context == null ? null : String(row.conversation_context),
		contextInjected: Number(row.context_injected ?? 0) === 1,
		lastCompactionAt: row.last_compaction_at == null ? null : String(row.last_compaction_at),
		compactionHandledAt: row.compaction_handled_at == null ? null : String(row.compaction_handled_at),
		statusManual: Number(row.status_manual ?? 0) === 1,
		statusManualAt: row.status_manual_at == null ? null : String(row.status_manual_at),
		recoveryModel: nullableString(row.recovery_model),
		recoveryEffort: nullableString(row.recovery_effort),
		recoveryRunner: nullableString(row.recovery_runner),
		agentChange: parseStoredAgentChange(row.agent_change),
		handoffFrom: nullableString(row.handoff_from),
		handoffRun: nullableString(row.handoff_run),
		origin: row.origin === "remote" ? "remote" : "local",
		remoteId: row.remote_id == null ? null : String(row.remote_id),
		remoteSyncedAt: row.remote_synced_at == null ? null : String(row.remote_synced_at),
		dockerMounts: parseStoredDockerMounts(row.docker_mounts),
		archivedAt: row.archived_at == null ? null : String(row.archived_at),
		seriesId: nullableString(row.series_id),
		seriesName: nullableString(row.series_name),
		schedule: parseStoredSchedule(row.schedule_json),
		scheduleTimezone: nullableString(row.schedule_timezone),
		includePrevious: Number(row.include_previous ?? 1) !== 0,
		scheduledFor: nullableString(row.scheduled_for),
		scheduleState: SCHEDULE_STATES.includes(row.schedule_state as ScheduleState)
			? (row.schedule_state as ScheduleState)
			: null,
		nextRunAt: nullableString(row.next_run_at),
		previousInstanceId: nullableString(row.previous_instance_id),
		previousRunBlock: nullableString(row.previous_run_block),
		managedBy: row.managed_by === "server" ? "server" : "local",
		announcedAt: nullableString(row.announced_at),
		milestoneId: nullableString(row.milestone_id),
		milestoneOrder: row.milestone_id == null || row.milestone_order == null ? null : Number(row.milestone_order),
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function nullableString(value: unknown): string | null {
	return value == null ? null : String(value);
}

/** A stored schedule_json, or null when absent or unreadable (never throws on a
 * read path — a corrupt row reads as "not scheduled" rather than breaking every
 * listing). */
function parseStoredSchedule(raw: unknown): ScheduleSpec | null {
	if (typeof raw !== "string" || raw.trim() === "") return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ScheduleSpec) : null;
	} catch {
		return null;
	}
}

/** A stored failed_attempt, or null when absent or unreadable. */
function parseStoredFailedAttempt(raw: unknown): FailedAttempt | null {
	if (typeof raw !== "string" || raw.trim() === "") return null;
	try {
		const parsed = JSON.parse(raw) as Partial<FailedAttempt> | null;
		if (!parsed || typeof parsed !== "object" || typeof parsed.runner !== "string" || typeof parsed.answerPath !== "string") return null;
		return {
			runner: parsed.runner,
			model: typeof parsed.model === "string" && parsed.model !== "" ? parsed.model : null,
			effort: typeof parsed.effort === "string" && parsed.effort !== "" ? parsed.effort : null,
			answer: typeof parsed.answer === "string" ? parsed.answer : "",
			answerPath: parsed.answerPath,
			reason: typeof parsed.reason === "string" ? parsed.reason : null,
			forceCarry: parsed.forceCarry === true,
			carried: parsed.carried === true,
		};
	} catch {
		return null;
	}
}

/** A stored ran_with, or null when absent (a run before the record existed) or unreadable. */
function parseStoredRanWith(raw: unknown): RanWith | null {
	if (typeof raw !== "string" || raw.trim() === "") return null;
	try {
		const parsed = JSON.parse(raw) as Partial<RanWith> | null;
		if (!parsed || typeof parsed !== "object") return null;
		const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
		return { runner: text(parsed.runner), model: text(parsed.model), effort: text(parsed.effort) };
	} catch {
		return null;
	}
}

/** A stored agent_change, or null when absent or unreadable (a corrupt value reads as "no change pending"). */
function parseStoredAgentChange(raw: unknown): AgentChange | null {
	if (typeof raw !== "string" || raw.trim() === "") return null;
	try {
		const parsed = JSON.parse(raw) as Partial<AgentChange> | null;
		if (!parsed || typeof parsed !== "object" || typeof parsed.runner !== "string" || parsed.runner === "") return null;
		return {
			runner: parsed.runner,
			model: typeof parsed.model === "string" && parsed.model !== "" ? parsed.model : null,
			effort: typeof parsed.effort === "string" && parsed.effort !== "" ? parsed.effort : null,
			requestedAt: typeof parsed.requestedAt === "string" ? parsed.requestedAt : "",
			recoveryModel: typeof parsed.recoveryModel === "string" && parsed.recoveryModel !== "" ? parsed.recoveryModel : null,
			recoveryEffort: typeof parsed.recoveryEffort === "string" && parsed.recoveryEffort !== "" ? parsed.recoveryEffort : null,
		};
	} catch {
		return null;
	}
}

function parseStoredDockerMounts(raw: unknown): string[] {
	if (typeof raw !== "string" || raw.trim() === "") return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.map((entry) => String(entry)).filter((entry) => entry.trim() !== "");
	} catch {
		return [];
	}
}

export function insertWorkflow(input: {
	id: string;
	name: string;
	agentName: string;
	hookUrl: string;
	secret: string;
	mdPath: string;
	conversationContext?: string | null;
	/**
	 * The conversation this workflow continues. It seeds `lastSessionId` as well
	 * as `adoptedSessionId`, which is what makes the very first dispatch a
	 * `--resume` of that conversation rather than a fresh one.
	 */
	adoptedSessionId?: string | null;
	origin?: WorkflowOrigin;
	remoteId?: string | null;
	remoteSyncedAt?: string | null;
	dockerMounts?: string[];
}): Workflow {
	const now = new Date().toISOString();
	const conversationContext = input.conversationContext?.trim() || null;
	const adoptedSessionId = input.adoptedSessionId?.trim() || null;
	const origin = input.origin ?? "local";
	const remoteId = input.remoteId?.trim() || null;
	const remoteSyncedAt = input.remoteSyncedAt ?? null;
	const dockerMounts = input.dockerMounts ?? [];
	const workflow: Workflow = {
		id: input.id,
		name: input.name,
		agentName: input.agentName,
		hookUrl: input.hookUrl,
		secret: input.secret,
		status: "draft",
		lastSessionId: adoptedSessionId,
		adoptedSessionId,
		mdPath: input.mdPath,
		conversationContext,
		contextInjected: false,
		lastCompactionAt: null,
		compactionHandledAt: null,
		statusManual: false,
		statusManualAt: null,
		agentChange: null,
		handoffFrom: null,
		handoffRun: null,
		recoveryModel: null,
		recoveryEffort: null,
		recoveryRunner: null,
		origin,
		remoteId,
		remoteSyncedAt,
		dockerMounts,
		archivedAt: null,
		seriesId: null,
		seriesName: null,
		schedule: null,
		scheduleTimezone: null,
		includePrevious: true,
		scheduledFor: null,
		scheduleState: null,
		nextRunAt: null,
		previousInstanceId: null,
		previousRunBlock: null,
		managedBy: "local",
		announcedAt: null,
		milestoneId: null,
		milestoneOrder: null,
		createdAt: now,
		updatedAt: now,
	};
	open()
		.prepare(
			`INSERT INTO workflows (id, name, agent_name, hook_url, secret, status, last_session_id, adopted_session_id, md_path, conversation_context, origin, remote_id, remote_synced_at, docker_mounts, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			workflow.id,
			workflow.name,
			workflow.agentName,
			workflow.hookUrl,
			workflow.secret,
			workflow.status,
			workflow.lastSessionId,
			workflow.adoptedSessionId,
			workflow.mdPath,
			workflow.conversationContext,
			workflow.origin,
			workflow.remoteId,
			workflow.remoteSyncedAt,
			JSON.stringify(workflow.dockerMounts),
			workflow.createdAt,
			workflow.updatedAt,
		);
	return workflow;
}

export function setWorkflowDockerMounts(id: string, mounts: string[]): Workflow | null {
	const now = new Date().toISOString();
	open()
		.prepare("UPDATE workflows SET docker_mounts = ?, updated_at = ? WHERE id = ?")
		.run(JSON.stringify(mounts), now, id);
	return getWorkflow(id);
}

/** Update remote-sync metadata on a workflow (sync agent). */
export function setWorkflowRemoteMeta(
	id: string,
	{
		origin,
		remoteId,
		remoteSyncedAt,
	}: {
		origin?: WorkflowOrigin;
		remoteId?: string | null;
		remoteSyncedAt?: string | null;
	},
): Workflow | null {
	const now = new Date().toISOString();
	const fields: string[] = ["updated_at = ?"];
	const params: (string | null)[] = [now];
	if (origin !== undefined) {
		fields.push("origin = ?");
		params.push(origin);
	}
	if (remoteId !== undefined) {
		fields.push("remote_id = ?");
		params.push(remoteId);
	}
	if (remoteSyncedAt !== undefined) {
		fields.push("remote_synced_at = ?");
		params.push(remoteSyncedAt);
	}
	params.push(id);
	open()
		.prepare(`UPDATE workflows SET ${fields.join(", ")} WHERE id = ?`)
		.run(...params);
	return getWorkflow(id);
}

export function getWorkflow(id: string): Workflow | null {
	const row = open().prepare("SELECT * FROM workflows WHERE id = ?").get(id);
	return row ? rowToWorkflow(row as Record<string, unknown>) : null;
}

/** Resolve a server-side remote workflow id to the local row, if any. */
export function getWorkflowByRemoteId(remoteId: string): Workflow | null {
	const row = open().prepare("SELECT * FROM workflows WHERE remote_id = ?").get(remoteId.trim());
	return row ? rowToWorkflow(row as Record<string, unknown>) : null;
}

/**
 * Which workflows a listing returns with respect to the archive flag:
 * `exclude` hides archived ones, `include` returns everything, `only` returns
 * just the archived ones.
 */
export type ArchivedFilter = "exclude" | "include" | "only";

export const ARCHIVED_FILTERS: readonly ArchivedFilter[] = ["exclude", "include", "only"];

/**
 * Every workflow, newest first. Defaults to `include` (archived ones too):
 * internal callers — sync state, busy checks, sweeps, heartbeats — must keep
 * seeing archived workflows. Only the user-facing list (GET /api/workflows)
 * narrows it, and it opts in explicitly.
 */
export function listWorkflows(options: { archived?: ArchivedFilter } = {}): Workflow[] {
	const archived = options.archived ?? "include";
	const where =
		archived === "exclude" ? "WHERE archived_at IS NULL " : archived === "only" ? "WHERE archived_at IS NOT NULL " : "";
	// `rowid DESC` is the tiebreaker: `created_at` is an ISO string with only
	// millisecond precision, so two rows created in the same millisecond compare
	// equal and would otherwise come back in an arbitrary (insertion) order.
	const rows = open().prepare(`SELECT * FROM workflows ${where}ORDER BY created_at DESC, rowid DESC`).all();
	return (rows as Record<string, unknown>[]).map(rowToWorkflow);
}

/**
 * Writes a workflow's status.
 *
 * `manual` is the whole of the human-override feature at this level: it records
 * that THIS status was asserted by a person, which `reconcileStatus`
 * (workflow.ts) reads as "don't re-derive me from the steps". Every other
 * caller in the codebase omits it and therefore CLEARS the marker — that's
 * deliberate, and it's what bounds the override in time: the moment the engine
 * legitimately authors a status again (start/pause/resume/restart, a step
 * callback, a heal), the workflow goes back to being engine-owned. An override
 * survives reads and restarts; it does not survive a re-run.
 */
export function setWorkflowStatus(id: string, status: WorkflowStatus, options: { manual?: boolean } = {}): void {
	const manual = options.manual === true;
	// Any status that ISN'T `completed` re-arms the "workflow finished" notice
	// (see `claimWorkflowCompletionNotice`). This is what makes a restart — or an
	// "+ step" that pushes a terminal workflow back to `draft` — notify again on
	// the NEXT completion: leaving `completed` means the completion that was
	// already announced is over, and whatever finishes later is a new one.
	// Writing `completed` itself deliberately leaves the marker alone, so a
	// status re-write on an already-completed workflow can't re-arm it. The
	// failed-run marker (`claimFailedRunNotice`) follows the same rule for `failed`.
	const now = new Date().toISOString();
	open()
		.prepare(
			`UPDATE workflows SET status = ?, updated_at = ?,
			 completion_notified = CASE WHEN ? = 'completed' THEN completion_notified ELSE 0 END,
			 failure_notified = CASE WHEN ? = 'failed' THEN failure_notified ELSE 0 END,
			 status_manual = ?, status_manual_at = ?
			 WHERE id = ?`,
		)
		.run(status, now, status, status, manual ? 1 : 0, manual ? now : null, id);
}

/**
 * Sets a workflow's archive flag, only if it isn't archived already — so the
 * ORIGINAL archive timestamp is kept and a repeat call is a no-op. Returns
 * whether a row changed.
 *
 * Deliberately does NOT touch `updated_at`: archiving is filing, not activity,
 * and `updated_at` is half of the "last activity" clock the auto-archive sweep
 * reads. Eligibility (completed/failed only) is decided by the caller —
 * `archiveWorkflow`/`autoArchive` in workflow.ts — not here.
 */
export function markWorkflowArchived(id: string, archivedAt: string): boolean {
	return (
		open().prepare("UPDATE workflows SET archived_at = ? WHERE id = ? AND archived_at IS NULL").run(archivedAt, id)
			.changes > 0
	);
}

/**
 * Clears a workflow's archive flag. Unlike archiving this DOES bump
 * `updated_at`: un-archiving is a deliberate operator action, and without
 * resetting the activity clock an old workflow would be re-archived by the very
 * next auto-archive sweep (≤ 60s later), undoing the operator's choice.
 * Returns whether a row changed (false when it wasn't archived).
 */
export function clearWorkflowArchived(id: string): boolean {
	return (
		open()
			.prepare("UPDATE workflows SET archived_at = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL")
			.run(new Date().toISOString(), id).changes > 0
	);
}

/**
 * Not-yet-archived workflows in a terminal status, each with its latest step
 * `finished_at` (null when no step ever finished) — the input to the
 * auto-archive sweep's "last activity" computation. Pre-filtered in SQL only
 * as a cheap narrowing; `isArchivable` (workflow.ts) remains the authority.
 */
export function listArchiveCandidates(): { workflow: Workflow; lastStepFinishedAt: string | null }[] {
	const rows = open()
		.prepare(
			`SELECT w.*, (SELECT MAX(s.finished_at) FROM steps s WHERE s.workflow_id = w.id) AS last_step_finished_at
			 FROM workflows w
			 WHERE w.archived_at IS NULL AND w.status IN ('completed', 'failed')`,
		)
		.all() as Record<string, unknown>[];
	return rows.map((row) => ({
		workflow: rowToWorkflow(row),
		lastStepFinishedAt: row.last_step_finished_at == null ? null : String(row.last_step_finished_at),
	}));
}

// --- Scheduling: series columns and notices --------------------------------

/**
 * The schedule columns a caller may write, keyed by their `Workflow` field.
 * Anything left out of a patch is untouched; an explicit null clears it.
 */
export interface WorkflowSchedulePatch {
	seriesId?: string | null;
	seriesName?: string | null;
	schedule?: ScheduleSpec | null;
	scheduleTimezone?: string | null;
	includePrevious?: boolean;
	scheduledFor?: string | null;
	scheduleState?: ScheduleState | null;
	nextRunAt?: string | null;
	previousInstanceId?: string | null;
	previousRunBlock?: string | null;
	managedBy?: ScheduleManager;
	announcedAt?: string | null;
}

const SCHEDULE_PATCH_COLUMNS: Record<keyof WorkflowSchedulePatch, string> = {
	seriesId: "series_id",
	seriesName: "series_name",
	schedule: "schedule_json",
	scheduleTimezone: "schedule_timezone",
	includePrevious: "include_previous",
	scheduledFor: "scheduled_for",
	scheduleState: "schedule_state",
	nextRunAt: "next_run_at",
	previousInstanceId: "previous_instance_id",
	previousRunBlock: "previous_run_block",
	managedBy: "managed_by",
	announcedAt: "announced_at",
};

/**
 * Writes a workflow's schedule columns. Storage only — which transitions are
 * legal is decided in workflow.ts. `touch` (default true) bumps `updated_at`;
 * pure bookkeeping (an announcement ack, a block written at fire time) passes
 * false so it doesn't read as operator activity.
 */
export function updateWorkflowSchedule(
	id: string,
	patch: WorkflowSchedulePatch,
	options: { touch?: boolean } = {},
): Workflow | null {
	const fields: string[] = [];
	const params: (string | number | null)[] = [];
	for (const [key, column] of Object.entries(SCHEDULE_PATCH_COLUMNS) as [keyof WorkflowSchedulePatch, string][]) {
		if (!(key in patch)) continue;
		const value = patch[key];
		fields.push(`${column} = ?`);
		if (key === "schedule") params.push(value == null ? null : JSON.stringify(value));
		else if (key === "includePrevious") params.push(value ? 1 : 0);
		else params.push(value == null ? null : String(value));
	}
	if (options.touch !== false) {
		fields.push("updated_at = ?");
		params.push(new Date().toISOString());
	}
	if (fields.length > 0) {
		params.push(id);
		open()
			.prepare(`UPDATE workflows SET ${fields.join(", ")} WHERE id = ?`)
			.run(...params);
	}
	return getWorkflow(id);
}

/** Every instance of a series, oldest first. Creation order IS run order: each
 * instance is cloned from the previous one when that one fires. */
export function listSeriesInstances(seriesId: string): Workflow[] {
	const rows = open()
		.prepare("SELECT * FROM workflows WHERE series_id = ? ORDER BY created_at ASC, rowid ASC")
		.all(seriesId) as Record<string, unknown>[];
	return rows.map(rowToWorkflow);
}

/** The series' armed instance, if it has one (a series has at most one). */
export function getArmedInstance(seriesId: string): Workflow | null {
	const row = open()
		.prepare("SELECT * FROM workflows WHERE series_id = ? AND schedule_state = 'armed' ORDER BY rowid DESC LIMIT 1")
		.get(seriesId);
	return row ? rowToWorkflow(row as Record<string, unknown>) : null;
}

/** Every armed instance, soonest first — the scheduler tick's input. */
export function listArmedInstances(): Workflow[] {
	const rows = open()
		.prepare("SELECT * FROM workflows WHERE schedule_state = 'armed' ORDER BY next_run_at ASC, rowid ASC")
		.all() as Record<string, unknown>[];
	return rows.map(rowToWorkflow);
}

/**
 * Claims an armed instance's due run for THIS process (D7), and answers whether
 * the claim was won. A single conditional UPDATE, so two hubs on one DB (or two
 * overlapping ticks) can never both fire it: the first flips armed → fired,
 * every later caller matches no row. `nextRunAt` is part of the condition so a
 * claim computed from a stale read (the schedule was edited or re-armed since)
 * loses too.
 */
export function claimScheduledFire(id: string, nextRunAt: string): boolean {
	return (
		open()
			.prepare(
				"UPDATE workflows SET schedule_state = 'fired' WHERE id = ? AND schedule_state = 'armed' AND next_run_at = ?",
			)
			.run(id, nextRunAt).changes > 0
	);
}

/** Same once-only claim for "Run now" on a missed `once` (D8): missed → fired. */
export function claimMissedRun(id: string): boolean {
	return (
		open().prepare("UPDATE workflows SET schedule_state = 'fired' WHERE id = ? AND schedule_state = 'missed'").run(id)
			.changes > 0
	);
}

/**
 * What a schedule notice reports (D11): runs that were `missed` because the hub
 * was offline, a due run `skipped` (reason `busy` — the previous run was still
 * going — or `forbidden`/`stale` — the owner permission gate), a `broken`
 * series (its next instance couldn't be created) and a `failed` scheduled run.
 */
export const SCHEDULE_NOTICE_KINDS = ["missed", "skipped", "broken", "failed"] as const;
export type ScheduleNoticeKind = (typeof SCHEDULE_NOTICE_KINDS)[number];

export interface ScheduleNotice {
	id: string;
	workflowId: string | null;
	seriesId: string | null;
	kind: ScheduleNoticeKind;
	reason: string | null;
	detail: Record<string, unknown>;
	createdAt: string;
	acknowledgedAt: string | null;
}

function rowToNotice(row: Record<string, unknown>): ScheduleNotice {
	let detail: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(String(row.detail_json ?? "{}")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
	} catch {
		// A corrupt detail still leaves a readable notice.
	}
	return {
		id: String(row.id),
		workflowId: nullableString(row.workflow_id),
		seriesId: nullableString(row.series_id),
		kind: row.kind as ScheduleNoticeKind,
		reason: nullableString(row.reason),
		detail,
		createdAt: String(row.created_at),
		acknowledgedAt: nullableString(row.acknowledged_at),
	};
}

export function recordNotice(input: {
	workflowId?: string | null;
	seriesId?: string | null;
	kind: ScheduleNoticeKind;
	reason?: string | null;
	detail?: Record<string, unknown>;
	now?: Date;
}): ScheduleNotice {
	const notice: ScheduleNotice = {
		id: crypto.randomUUID(),
		workflowId: input.workflowId ?? null,
		seriesId: input.seriesId ?? null,
		kind: input.kind,
		reason: input.reason ?? null,
		detail: input.detail ?? {},
		createdAt: (input.now ?? new Date()).toISOString(),
		acknowledgedAt: null,
	};
	open()
		.prepare(
			`INSERT INTO schedule_notices (id, workflow_id, series_id, kind, reason, detail_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			notice.id,
			notice.workflowId,
			notice.seriesId,
			notice.kind,
			notice.reason,
			JSON.stringify(notice.detail),
			notice.createdAt,
		);
	return notice;
}

/** Notices, newest first. Unacknowledged ones only unless `includeAcknowledged`. */
export function listNotices(options: { includeAcknowledged?: boolean; seriesId?: string } = {}): ScheduleNotice[] {
	const where: string[] = [];
	const params: string[] = [];
	if (!options.includeAcknowledged) where.push("acknowledged_at IS NULL");
	if (options.seriesId !== undefined) {
		where.push("series_id = ?");
		params.push(options.seriesId);
	}
	const rows = open()
		.prepare(
			`SELECT * FROM schedule_notices ${where.length ? `WHERE ${where.join(" AND ")} ` : ""}ORDER BY created_at DESC, rowid DESC`,
		)
		.all(...params) as Record<string, unknown>[];
	return rows.map(rowToNotice);
}

export function getNotice(id: string): ScheduleNotice | null {
	const row = open().prepare("SELECT * FROM schedule_notices WHERE id = ?").get(id);
	return row ? rowToNotice(row as Record<string, unknown>) : null;
}

/**
 * Marks a notice acknowledged, keeping the ORIGINAL timestamp on a repeat call.
 * Returns the notice as it now reads, or null when it doesn't exist.
 */
export function acknowledgeNotice(id: string, now: Date = new Date()): ScheduleNotice | null {
	open()
		.prepare("UPDATE schedule_notices SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL")
		.run(now.toISOString(), id);
	return getNotice(id);
}

/**
 * Claims the right to send this workflow's "it finished" notification, and
 * answers whether the claim was won.
 *
 * This is the whole once-only guarantee, and it lives in SQL on purpose. The UI
 * polls the hub every ~2s and those reads run `expireStale`/`reconcileStatus`,
 * so any check of the shape "is it completed? then notify" would fire a Slack DM
 * on every poll forever. A single conditional UPDATE is atomic: the first caller
 * after a completion flips 0 → 1 and gets true, every later one matches no row
 * and gets false — including a caller racing on another request.
 *
 * Deliberately does NOT touch `updated_at`: this is delivery bookkeeping, not a
 * change to the workflow the operator should see. The marker is reset by
 * `setWorkflowStatus` whenever the workflow leaves `completed`.
 */
export function claimWorkflowCompletionNotice(id: string): boolean {
	return (
		open()
			.prepare("UPDATE workflows SET completion_notified = 1 WHERE id = ? AND completion_notified = 0")
			.run(id).changes > 0
	);
}

/**
 * Scheduled instances that have failed and whose failure hasn't been announced
 * yet (D11). Only FIRED instances of a series: an armed one hasn't run, and a
 * workflow outside any series keeps today's rule of never announcing a failure.
 */
export function listUnannouncedFailedRuns(): Workflow[] {
	const rows = open()
		.prepare(
			`SELECT * FROM workflows
			 WHERE status = 'failed' AND failure_notified = 0 AND series_id IS NOT NULL
			   AND schedule_state IN ('fired', 'broken')
			 ORDER BY updated_at ASC, rowid ASC`,
		)
		.all() as Record<string, unknown>[];
	return rows.map(rowToWorkflow);
}

/**
 * Claims the right to announce a scheduled run's failure — the same once-only
 * conditional UPDATE as `claimWorkflowCompletionNotice`, re-checking `failed`
 * so a run restarted between the read and the claim isn't announced. Reset by
 * `setWorkflowStatus` when the workflow leaves `failed`, so a later failure of
 * the same instance (after a restart) is a new one.
 */
export function claimFailedRunNotice(id: string): boolean {
	return (
		open()
			.prepare("UPDATE workflows SET failure_notified = 1 WHERE id = ? AND failure_notified = 0 AND status = 'failed'")
			.run(id).changes > 0
	);
}

/**
 * Remembers what a workflow's status was just before a manual-review hold set
 * it to `waiting`, so releasing the hold can put it back.
 *
 * Only an on-demand ▶ run needs this. A step the ENGINE dispatched was, by
 * definition, part of a `running` workflow, and Continue resumes exactly that.
 * A ▶ run is different: it happens outside the engine, on a workflow that may
 * be `draft`, `completed`, `failed` or deliberately `paused`, and the gate must
 * hand that status back untouched rather than inventing one — a `paused`
 * workflow that silently became `draft` because someone re-ran one step would
 * be a state nobody asked for.
 */
export function setStatusBeforeReview(id: string, status: WorkflowStatus | null): void {
	open().prepare("UPDATE workflows SET status_before_review = ? WHERE id = ?").run(status, id);
}

/** Reads back the status stashed by `setStatusBeforeReview` AND clears it — a hold's stash is consumed exactly once, by the Continue that releases it. */
export function takeStatusBeforeReview(id: string): WorkflowStatus | null {
	const row = open().prepare("SELECT status_before_review AS s FROM workflows WHERE id = ?").get(id) as
		| Record<string, unknown>
		| undefined;
	const stashed = row?.s == null ? null : (String(row.s) as WorkflowStatus);
	if (stashed !== null) setStatusBeforeReview(id, null);
	return stashed;
}

/**
 * Reads the digests of the `workflow.updated` metadata and plan this workflow
 * last had successfully queued for reporting (see `announceWorkflows` /
 * `reportPlan` in workflow.ts). Either field is null when that side has never
 * been announced — true for every workflow on a freshly upgraded DB, and for
 * one created while reporting was disabled.
 */
export function getReportedDigests(id: string): { meta: string | null; plan: string | null } {
	const row = open()
		.prepare("SELECT reported_meta_digest AS meta, reported_plan_digest AS plan FROM workflows WHERE id = ?")
		.get(id) as Record<string, unknown> | undefined;
	return { meta: nullableString(row?.meta), plan: nullableString(row?.plan) };
}

/**
 * Records the digest(s) of what was just queued for reporting, so the next
 * reporter tick (including one after a restart) can tell whether this
 * workflow's metadata or plan actually changed before re-announcing it.
 * Omitting a field leaves that digest untouched — callers set `meta` and
 * `plan` independently since one can change without the other.
 */
export function setReportedDigests(id: string, digests: { meta?: string | null; plan?: string | null }): void {
	if (digests.meta !== undefined) {
		open().prepare("UPDATE workflows SET reported_meta_digest = ? WHERE id = ?").run(digests.meta, id);
	}
	if (digests.plan !== undefined) {
		open().prepare("UPDATE workflows SET reported_plan_digest = ? WHERE id = ?").run(digests.plan, id);
	}
}

/**
 * Reads and clears, in one step, the list of workflow ids that predate
 * `reported_meta_digest`/`reported_plan_digest` (captured once by `open()`'s
 * migration). Consumed exactly once — normally by the first
 * `announceWorkflows()` after the upgrade, which uses it to mark those
 * workflows as already announced without ever sending them. Returns an empty
 * array once consumed, and on every DB that never had a backfill list (any
 * install created after this feature shipped).
 */
export function takeLegacyDigestBackfillIds(): string[] {
	const row = open().prepare("SELECT value FROM settings WHERE key = ?").get(REPORT_LEGACY_DIGEST_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!row?.value) return [];
	open().prepare("DELETE FROM settings WHERE key = ?").run(REPORT_LEGACY_DIGEST_BACKFILL_KEY);
	try {
		const parsed = JSON.parse(row.value) as unknown;
		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
	} catch {
		return [];
	}
}

/**
 * Renames a workflow. Only the display name moves: `agent_name`, `hook_url` and
 * `md_path` are the workflow's identity on this machine (an awb hook keyed by
 * name, a live URL its secret is bound to, a file the agent may already have
 * been told about), so they keep the slug they were born with. Called only via
 * `renameWorkflow`, which validates the name and rewrites the status file.
 */
export function setWorkflowName(id: string, name: string): void {
	open().prepare("UPDATE workflows SET name = ?, updated_at = ? WHERE id = ?").run(name, new Date().toISOString(), id);
}

export function setWorkflowSessionId(id: string, sessionId: string | null): void {
	open()
		.prepare("UPDATE workflows SET last_session_id = ?, updated_at = ? WHERE id = ?")
		.run(sessionId, new Date().toISOString(), id);
}

/**
 * Sets whether the workflow's conversation context has been injected into its
 * conversation (session) yet — the guard that keeps the preamble from being
 * injected twice. Set true when the first session is established (workflow.ts),
 * reset to false by restart (a fresh conversation) and by editing the context.
 */
export function setContextInjected(id: string, value: boolean): void {
	open()
		.prepare("UPDATE workflows SET context_injected = ?, updated_at = ? WHERE id = ?")
		.run(value ? 1 : 0, new Date().toISOString(), id);
}

/**
 * Records that this workflow's conversation was compacted at `at` (the
 * harness's own timestamp, read from the transcript).
 *
 * Guarded in SQL rather than in the caller: the write only lands when `at` is
 * strictly newer than what's stored, so re-observing the same boundary on every
 * dispatch and every UI poll is a no-op, and an older boundary (a stale read of
 * a transcript that has since been replaced) can never walk the marker
 * backwards. Returns whether it actually recorded something — that's the signal
 * "this is a compaction we hadn't seen", which is the one worth logging.
 *
 * Deliberately leaves `updated_at` alone: observing a compaction is the hub
 * noticing a fact about the outside world, not the operator changing the
 * workflow.
 */
export function recordCompaction(id: string, at: string): boolean {
	return (
		open()
			.prepare("UPDATE workflows SET last_compaction_at = ? WHERE id = ? AND (last_compaction_at IS NULL OR last_compaction_at < ?)")
			.run(at, id, at).changes > 0
	);
}

/**
 * Marks the compaction at `at` as recovered from — i.e. the conversation
 * context has been re-injected on a dispatch that followed it. A later
 * compaction writes a newer `last_compaction_at`, which makes them differ again
 * and arms the next re-injection.
 */
export function markCompactionHandled(id: string, at: string | null): void {
	open().prepare("UPDATE workflows SET compaction_handled_at = ? WHERE id = ?").run(at, id);
}

/**
 * Forgets both compaction markers. Only a restart does this: it abandons the
 * conversation the compaction happened in, so both "it was compacted" and "we
 * recovered from that" stop being statements about the session the workflow is
 * now on.
 */
export function clearCompactionMarkers(id: string): void {
	open().prepare("UPDATE workflows SET last_compaction_at = NULL, compaction_handled_at = NULL WHERE id = ?").run(id);
}

/**
 * Low-level setter for a workflow's conversation context — the preamble
 * injected before the first step of a fresh conversation (see runner.ts).
 * Called only via `setConversationContext`, which locks the context once it's
 * been injected, so this is only reached while the context is still editable
 * (i.e. `context_injected` is false). It stores the (trimmed) value and
 * leaves the flag untouched; the flag is set to true by `chainSession` on the
 * first session and reset to false by `restartWorkflow`. Pass null/empty to
 * clear it.
 */
export function setWorkflowConversationContext(id: string, context: string | null): void {
	const trimmed = context?.trim() || null;
	open()
		.prepare("UPDATE workflows SET conversation_context = ?, updated_at = ? WHERE id = ?")
		.run(trimmed, new Date().toISOString(), id);
}

/**
 * Deletes a workflow and its rows. Its Targets link lives on the workflow row
 * itself (`milestone_id`), so the link goes with it and nothing points at the
 * deleted id afterwards: the milestone's remaining workflows are renumbered
 * 1..k, and a Target whose planner it was forgets it. The milestone's status is
 * derived on read (targets-store.ts), so it is recalculated without a write.
 */
export function deleteWorkflow(id: string): boolean {
	const database = open();
	const linked = database.prepare("SELECT milestone_id FROM workflows WHERE id = ?").get(id) as
		| { milestone_id: string | null }
		| undefined;
	database.prepare("DELETE FROM step_notes WHERE workflow_id = ?").run(id);
	database.prepare("DELETE FROM steps WHERE workflow_id = ?").run(id);
	database.prepare("DELETE FROM recoveries WHERE workflow_id = ?").run(id);
	const deleted = database.prepare("DELETE FROM workflows WHERE id = ?").run(id).changes > 0;
	if (linked?.milestone_id) renumberMilestoneWorkflows(linked.milestone_id);
	// The targets table is created by targets-store.ts on first use, so a hub
	// that never touched Targets has none to clean.
	const hasTargets = database
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'targets'")
		.get();
	if (hasTargets) {
		database
			.prepare("UPDATE targets SET planner_workflow_id = NULL, updated_at = ? WHERE planner_workflow_id = ?")
			.run(new Date().toISOString(), id);
	}
	return deleted;
}

/**
 * Rewrites `milestone_order` of a milestone's workflows to 1..k, keeping their
 * current order (ties broken by creation). Called after anything that takes a
 * workflow out of a milestone or moves one inside it, so positions never have
 * gaps or duplicates. Lives here rather than in targets-store.ts because it
 * only touches `workflows`, and `deleteWorkflow` needs it too.
 */
export function renumberMilestoneWorkflows(milestoneId: string): void {
	const database = open();
	const rows = database
		.prepare(
			`SELECT id FROM workflows WHERE milestone_id = ?
			 ORDER BY milestone_order IS NULL, milestone_order, created_at, rowid`,
		)
		.all(milestoneId) as { id: string }[];
	const update = database.prepare("UPDATE workflows SET milestone_order = ? WHERE id = ?");
	rows.forEach((row, index) => update.run(index + 1, row.id));
}

/**
 * Reads the `pipeline_inputs` JSON column. A malformed or non-object value reads
 * as null rather than throwing: the column is written only by this module, so
 * damage here means a hand-edited DB, and a null input map makes the step fail
 * visibly at run time instead of taking every workflow read down with it.
 */
function parseStoredInputs(value: unknown): Record<string, string> | null {
	if (value == null) return null;
	try {
		const parsed: unknown = JSON.parse(String(value));
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]));
	} catch {
		return null;
	}
}

function rowToStep(row: Record<string, unknown>): Step {
	return {
		id: String(row.id),
		workflowId: String(row.workflow_id),
		// Absent column / NULL (a row written before the kind existed) is a task —
		// which is what every row written before this feature actually was.
		kind: (row.kind as StepKind) ?? "task",
		pipelineId: row.pipeline_id == null ? null : String(row.pipeline_id),
		pipelineInputs: parseStoredInputs(row.pipeline_inputs),
		onSuccessTask: row.on_success_task == null ? null : String(row.on_success_task),
		onFailureTask: row.on_failure_task == null ? null : String(row.on_failure_task),
		standaloneRunner: nullableString(row.standalone_runner),
		standaloneModel: nullableString(row.standalone_model),
		standalonePermissionMode: nullableString(row.standalone_permission_mode),
		standaloneSandbox: nullableString(row.standalone_sandbox),
		standaloneEffort: nullableString(row.standalone_effort),
		pendingReport: row.pending_report == null ? null : String(row.pending_report),
		pendingReportDelivered: Number(row.pending_report_delivered ?? 0) === 1,
		ownSessionJudge: Number(row.own_session_judge ?? 0) === 1,
		ranWith: parseStoredRanWith(row.ran_with),
		failedAttempt: parseStoredFailedAttempt(row.failed_attempt),
		orderIndex: Number(row.order_index),
		description: String(row.description),
		status: row.status as StepStatus,
		result: row.result == null ? null : String(row.result),
		error: row.error == null ? null : String(row.error),
		sessionId: row.session_id == null ? null : String(row.session_id),
		callbackToken: String(row.callback_token),
		createdAt: String(row.created_at),
		startedAt: row.started_at == null ? null : String(row.started_at),
		queuedAt: row.queued_at == null ? null : String(row.queued_at),
		finishedAt: row.finished_at == null ? null : String(row.finished_at),
		manualRun: Number(row.is_manual_run ?? 0) === 1,
		manualReview: Number(row.manual_review ?? 0) === 1,
		// Absent column / NULL (a row migrated from before the toggle) reads as on.
		useSubagent: Number(row.use_subagent ?? 1) === 1,
		acceptanceCriteria: row.acceptance_criteria == null ? null : String(row.acceptance_criteria),
		maxRetries: Number(row.max_retries ?? 0),
		retryIntervalSeconds: Number(row.retry_interval_seconds ?? 0),
		retryCount: Number(row.retry_count ?? 0),
		retryAt: row.retry_at == null ? null : String(row.retry_at),
		retryReason: row.retry_reason == null ? null : String(row.retry_reason),
		lastProgressAt: row.last_progress_at == null ? null : String(row.last_progress_at),
		lastProgressKind: row.last_progress_kind == null ? null : (String(row.last_progress_kind) as ProgressKind),
		lastProgressToken: row.last_progress_token == null ? null : String(row.last_progress_token),
		phase: (row.phase as StepPhase) ?? "exec",
		selected: Number(row.selected ?? 1) === 1,
		statusManual: Number(row.status_manual ?? 0) === 1,
		statusManualAt: row.status_manual_at == null ? null : String(row.status_manual_at),
		recoverOnFailure: Number(row.recover_on_failure ?? 0) === 1,
		maxRecoveries: Number(row.max_recoveries ?? 1),
		recoveryCount: Number(row.recovery_count ?? 0),
	};
}

export function insertStep(
	workflowId: string,
	description: string,
	options: {
		acceptanceCriteria?: string | null;
		manualReview?: boolean;
		/** Delegate the step to a subagent. Omitted = true (the historical behaviour). */
		useSubagent?: boolean;
		maxRetries?: number;
		retryIntervalSeconds?: number;
		/**
		 * Where the new step lands. Omitted (the usual case) appends it after the
		 * last one; a number threads it in directly AFTER that order index instead,
		 * pushing every later step down a slot. The caller resolves which step that
		 * index belongs to — db.ts stays a storage layer and only does the
		 * arithmetic.
		 */
		afterOrderIndex?: number | null;
		/** What the row IS (see `StepKind`). Omitted = `task`, the only kind an operator can author. */
		kind?: StepKind;
		/** Required for a `command` step: the pipeline it runs. Ignored for other kinds. */
		pipelineId?: string | null;
		/** The command step's input values. Ignored for other kinds. */
		pipelineInputs?: Record<string, string> | null;
		/** The command step's on-success agent task. Ignored for other kinds. */
		onSuccessTask?: string | null;
		/** The command step's on-failure agent task. Ignored for other kinds. */
		onFailureTask?: string | null;
		/** The standalone step's own settings (null = inherited). Ignored for other kinds. */
		standalone?: Partial<StandaloneFields>;
		/**
		 * Writes this exact `order_index` instead of computing one. The escape
		 * hatch for the hub-owned context step, which has to land at
		 * `CONTEXT_STEP_ORDER_INDEX` (-1) WITHOUT the append/insert-after
		 * arithmetic — that arithmetic exists to make room by shifting later rows
		 * down, and shifting is the one thing this row must never cause. Wins over
		 * `afterOrderIndex` when both are given.
		 */
		orderIndex?: number;
		/**
		 * Whether the step joins the run selection. Omitted = true, the
		 * historical column default (a workflow whose steps were all just
		 * created runs everything on Start). `addStep` passes false when the
		 * workflow is mid-run: the operator never ticked that box, so the
		 * engine must not pick the step up on the next dispatch decision.
		 */
		selected?: boolean;
		/** Failure recovery toggle. Omitted = off. */
		recoverOnFailure?: boolean;
		/** Failure recovery budget. Omitted = 1. */
		maxRecoveries?: number;
	} = {},
): Step {
	const database = open();
	let orderIndex: number;
	if (options.orderIndex != null) {
		orderIndex = options.orderIndex;
	} else if (options.afterOrderIndex == null) {
		const maxRow = database
			.prepare("SELECT COALESCE(MAX(order_index), -1) AS maxIdx FROM steps WHERE workflow_id = ?")
			.get(workflowId) as Record<string, unknown>;
		orderIndex = Number(maxRow.maxIdx) + 1;
	} else {
		orderIndex = options.afterOrderIndex + 1;
		// Free the slot by moving everything from it downwards one place. Done
		// before the INSERT so the new row never collides with an existing index;
		// a crash between the two would only leave a gap, which nothing reads —
		// `order_index` is an ordering, not an identity (steps are keyed by id).
		database
			.prepare("UPDATE steps SET order_index = order_index + 1 WHERE workflow_id = ? AND order_index >= ?")
			.run(workflowId, orderIndex);
	}
	const kind: StepKind = options.kind ?? "task";
	// A command step has no agent, so the two agent-only settings are forced to
	// the values the server's canvas reads as "no subagent, no judge" (see
	// docs/pipelines.md, "Compatibility with an unchanged server"). Storing them
	// here, not only in the API, keeps every writer honest.
	const isCommand = kind === "command";
	const acceptanceCriteria = isCommand ? null : options.acceptanceCriteria?.trim() || null;
	// The gate is opt-in: a step nobody configured never holds the workflow.
	const manualReview = options.manualReview === true;
	// The subagent is opt-OUT: only an explicit `false` runs the step inline.
	// A command step has no agent, and a standalone step already runs outside the
	// shared conversation, so neither ever delegates.
	const isStandalone = kind === "standalone";
	const useSubagent = isCommand || isStandalone ? false : options.useSubagent !== false;
	const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 0));
	const retryIntervalSeconds = Math.max(0, Math.floor(options.retryIntervalSeconds ?? 0));
	const pipelineId = isCommand ? (options.pipelineId ?? null) : null;
	const pipelineInputs = isCommand ? (options.pipelineInputs ?? {}) : null;
	const onSuccessTask = isCommand ? options.onSuccessTask?.trim() || null : null;
	const onFailureTask = isCommand ? options.onFailureTask?.trim() || null : null;
	const standalone = isStandalone ? (options.standalone ?? {}) : {};
	const step: Step = {
		id: crypto.randomUUID(),
		workflowId,
		kind,
		pipelineId,
		pipelineInputs,
		onSuccessTask,
		onFailureTask,
		standaloneRunner: standalone.standaloneRunner ?? null,
		standaloneModel: standalone.standaloneModel ?? null,
		standalonePermissionMode: standalone.standalonePermissionMode ?? null,
		standaloneSandbox: standalone.standaloneSandbox ?? null,
		standaloneEffort: standalone.standaloneEffort ?? null,
		pendingReport: null,
		pendingReportDelivered: false,
		ownSessionJudge: false,
		ranWith: null,
		failedAttempt: null,
		orderIndex,
		description,
		status: "pending",
		result: null,
		error: null,
		sessionId: null,
		callbackToken: crypto.randomBytes(24).toString("hex"),
		createdAt: new Date().toISOString(),
		startedAt: null,
		queuedAt: null,
		finishedAt: null,
		manualRun: false,
		manualReview,
		useSubagent,
		acceptanceCriteria,
		maxRetries,
		retryIntervalSeconds,
		retryCount: 0,
		retryAt: null,
		retryReason: null,
		lastProgressAt: null,
		lastProgressKind: null,
		lastProgressToken: null,
		phase: "exec",
		selected: options.selected !== false,
		statusManual: false,
		statusManualAt: null,
		recoverOnFailure: kind !== "context" && options.recoverOnFailure === true,
		maxRecoveries: Math.max(0, Math.floor(options.maxRecoveries ?? 1)),
		recoveryCount: 0,
	};
	database
		.prepare(
			`INSERT INTO steps (id, workflow_id, kind, order_index, description, status, callback_token, created_at, acceptance_criteria, manual_review, use_subagent, max_retries, retry_interval_seconds, selected, pipeline_id, pipeline_inputs, on_success_task, on_failure_task, recover_on_failure, max_recoveries, standalone_runner, standalone_model, standalone_permission_mode, standalone_sandbox, standalone_effort)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			step.id,
			step.workflowId,
			step.kind,
			step.orderIndex,
			step.description,
			step.status,
			step.callbackToken,
			step.createdAt,
			step.acceptanceCriteria,
			step.manualReview ? 1 : 0,
			step.useSubagent ? 1 : 0,
			step.maxRetries,
			step.retryIntervalSeconds,
			step.selected ? 1 : 0,
			step.pipelineId,
			step.pipelineInputs == null ? null : JSON.stringify(step.pipelineInputs),
			step.onSuccessTask,
			step.onFailureTask,
			step.recoverOnFailure ? 1 : 0,
			step.maxRecoveries,
			step.standaloneRunner,
			step.standaloneModel,
			step.standalonePermissionMode,
			step.standaloneSandbox,
			step.standaloneEffort,
		);
	registerSecret(step.callbackToken);
	return step;
}

export function getStep(id: string): Step | null {
	const row = open().prepare("SELECT * FROM steps WHERE id = ?").get(id);
	return row ? rowToStep(row as Record<string, unknown>) : null;
}

/**
 * The workflow's hub-owned conversation-context step, if it has one. At most
 * one ever exists per workflow — `reconcileContextStep` (workflow.ts) is the
 * only writer and it is idempotent — but the query is ordered and limited
 * anyway so a duplicate written by a future bug degrades to "the first one"
 * instead of throwing on a read path the whole UI polls.
 */
export function getContextStep(workflowId: string): Step | null {
	const row = open()
		.prepare("SELECT * FROM steps WHERE workflow_id = ? AND kind = 'context' ORDER BY order_index LIMIT 1")
		.get(workflowId);
	return row ? rowToStep(row as Record<string, unknown>) : null;
}

export function listSteps(workflowId: string): Step[] {
	const rows = open()
		.prepare("SELECT * FROM steps WHERE workflow_id = ? ORDER BY order_index")
		.all(workflowId);
	return (rows as Record<string, unknown>[]).map(rowToStep);
}

/**
 * Every step currently `running` across all workflows — the set the progress
 * watchdog keeps an eye on. Usually zero or one (steps run one at a time per
 * workflow), so the sweep's per-step filesystem probe stays cheap.
 */
export function listRunningSteps(): Step[] {
	const rows = open().prepare("SELECT * FROM steps WHERE status = 'running'").all();
	return (rows as Record<string, unknown>[]).map(rowToStep);
}

/**
 * Stores a command or standalone step's report for the agent and marks it
 * undelivered. A new attempt's report replaces the previous one: the agent is
 * told about the latest run, and the step-results file is rewritten to match.
 * Null leaves the step with no report.
 */
export function setPendingReport(stepId: string, report: string | null): void {
	open().prepare("UPDATE steps SET pending_report = ?, pending_report_delivered = 0 WHERE id = ?").run(report, stepId);
}

/**
 * Reports no agent turn has carried yet, in workflow order. Several steps can
 * settle in a row, and the agent gets all of them in one prompt.
 *
 * A standalone step's report is its output as a DONE step. One that is not done
 * any more (run again, set back by hand, failed on its re-run) has none, until
 * it is done again and its new report replaces the old one.
 */
export function listUndeliveredReports(workflowId: string): { stepId: string; kind: StepKind; report: string }[] {
	const rows = open()
		.prepare(
			`SELECT id, kind, pending_report FROM steps
			 WHERE workflow_id = ? AND pending_report IS NOT NULL AND pending_report_delivered = 0
			 AND (kind <> 'standalone' OR status = 'done')
			 ORDER BY order_index`,
		)
		.all(workflowId) as Record<string, unknown>[];
	return rows.map((row) => ({
		stepId: String(row.id),
		kind: String(row.kind) as StepKind,
		report: String(row.pending_report),
	}));
}

/** Called only after the hook accepted the prompt that carried these reports. */
export function markReportsDelivered(stepIds: readonly string[]): void {
	const statement = open().prepare("UPDATE steps SET pending_report_delivered = 1 WHERE id = ?");
	for (const id of stepIds) statement.run(id);
}

/**
 * Gives back reports a dispatch marked delivered when its run never started
 * (its pre-start check deferred it, quota-preflight.ts): the run that does start
 * carries them again. Only a report that is still there.
 */
export function unmarkReportsDelivered(stepIds: readonly string[]): void {
	const statement = open().prepare("UPDATE steps SET pending_report_delivered = 0 WHERE id = ? AND pending_report IS NOT NULL");
	for (const id of stepIds) statement.run(id);
}

/**
 * Ticks one step into the run selection and leaves every other step's flag as
 * it is — what appending a step to a run in flight needs (workflow.ts
 * `appendAndRun`), where `setStepSelection` would rewrite the whole list.
 */
export function selectStep(stepId: string): void {
	open().prepare("UPDATE steps SET selected = 1 WHERE id = ?").run(stepId);
}

export function nextPendingStep(workflowId: string, skip: ReadonlySet<string> = new Set()): Step | null {
	// `skip`: steps the engine must not take now (a paused Target holds them: target-guard.ts).
	const rows = open()
		.prepare("SELECT * FROM steps WHERE workflow_id = ? AND status = 'pending' AND selected = 1 ORDER BY order_index")
		.all(workflowId) as Record<string, unknown>[];
	const row = rows.find((r) => !skip.has(String(r.id)));
	return row ? rowToStep(row) : null;
}

/**
 * Session id of the step that ran most recently (by `started_at`) and produced
 * a session — i.e. the conversation the user most likely wants to watch. Every
 * step, sequential or on-demand, now shares the one session, so this equals
 * `workflow.lastSessionId`; it stays a step-level lookup so a session surfaces
 * the instant a step reports one. Null if no step has produced a session yet.
 *
 * Standalone steps are the exception and are left out: their session is theirs,
 * not the workflow's conversation.
 */
export function latestStepSession(workflowId: string): string | null {
	const row = open()
		.prepare(
			`SELECT session_id FROM steps
			 WHERE workflow_id = ? AND session_id IS NOT NULL AND kind <> 'standalone'
			 ORDER BY started_at DESC LIMIT 1`,
		)
		.get(workflowId) as Record<string, unknown> | undefined;
	return row?.session_id == null ? null : String(row.session_id);
}

/**
 * The session `latestStepSession` names, with the record of the run that opened it (contract B6): the agent that
 * conversation belongs to. Null when no step has a session yet.
 */
export function latestStepRun(workflowId: string): { sessionId: string; ranWith: RanWith | null } | null {
	const row = open()
		.prepare(
			`SELECT session_id, ran_with FROM steps
			 WHERE workflow_id = ? AND session_id IS NOT NULL AND kind <> 'standalone'
			 ORDER BY started_at DESC LIMIT 1`,
		)
		.get(workflowId) as Record<string, unknown> | undefined;
	if (!row || row.session_id == null) return null;
	return { sessionId: String(row.session_id), ranWith: parseStoredRanWith(row.ran_with) };
}

export function updateStepDescription(id: string, description: string): void {
	open().prepare("UPDATE steps SET description = ? WHERE id = ?").run(description, id);
}

/**
 * Writes a step's kind and its command fields together. A task clears them
 * (both null), so a row can never be a task that still names a pipeline. The
 * same goes for the standalone fields on any kind but `standalone`, and for the
 * output of an earlier run as a standalone step, which no longer is one.
 */
export function updateStepKind(
	id: string,
	kind: StepKind,
	pipelineId: string | null,
	pipelineInputs: Record<string, string> | null,
): void {
	open()
		.prepare(
			`UPDATE steps SET kind = ?, pipeline_id = ?, pipeline_inputs = ?,
			 on_success_task = CASE WHEN ? = 'command' THEN on_success_task ELSE NULL END,
			 on_failure_task = CASE WHEN ? = 'command' THEN on_failure_task ELSE NULL END,
			 standalone_runner = CASE WHEN ? = 'standalone' THEN standalone_runner ELSE NULL END,
			 standalone_model = CASE WHEN ? = 'standalone' THEN standalone_model ELSE NULL END,
			 standalone_permission_mode = CASE WHEN ? = 'standalone' THEN standalone_permission_mode ELSE NULL END,
			 standalone_sandbox = CASE WHEN ? = 'standalone' THEN standalone_sandbox ELSE NULL END,
			 standalone_effort = CASE WHEN ? = 'standalone' THEN standalone_effort ELSE NULL END,
			 pending_report = CASE WHEN kind = 'standalone' AND ? <> 'standalone' THEN NULL ELSE pending_report END
			 WHERE id = ?`,
		)
		.run(
			kind,
			kind === "command" ? pipelineId : null,
			kind === "command" && pipelineInputs != null ? JSON.stringify(pipelineInputs) : null,
			kind,
			kind,
			kind,
			kind,
			kind,
			kind,
			kind,
			kind,
			id,
		);
}

/** Writes a standalone step's settings. A no-op on any other kind. */
export function updateStepStandalone(id: string, fields: StandaloneFields): void {
	open()
		.prepare(
			`UPDATE steps SET standalone_runner = ?, standalone_model = ?, standalone_permission_mode = ?, standalone_sandbox = ?, standalone_effort = ?
			 WHERE id = ? AND kind = 'standalone'`,
		)
		.run(
			fields.standaloneRunner,
			fields.standaloneModel,
			fields.standalonePermissionMode,
			fields.standaloneSandbox,
			fields.standaloneEffort,
			id,
		);
}

/**
 * Sets (null clears) the session a step's next judge or retry resumes. Only a
 * standalone step resumes its own session, so this is written for that kind
 * alone; every other step follows `workflow.lastSessionId`.
 */
export function setStepSession(id: string, sessionId: string | null): void {
	open().prepare("UPDATE steps SET session_id = ? WHERE id = ?").run(sessionId, id);
}

/** Writes a command step's two branch-agent tasks. Blank = no agent for that branch. */
export function updateStepBranchTasks(id: string, tasks: { onSuccessTask: string | null; onFailureTask: string | null }): void {
	open()
		.prepare("UPDATE steps SET on_success_task = ?, on_failure_task = ? WHERE id = ? AND kind = 'command'")
		.run(tasks.onSuccessTask?.trim() || null, tasks.onFailureTask?.trim() || null, id);
}

/** Updates a step's run config (acceptance criteria + manual-review gate + subagent toggle + retry budget + retry wait). Editing a step is the only place these change after creation. */
export function updateStepConfig(
	id: string,
	config: {
		acceptanceCriteria: string | null;
		manualReview: boolean;
		useSubagent: boolean;
		maxRetries: number;
		retryIntervalSeconds: number;
	},
): void {
	open()
		.prepare(
			"UPDATE steps SET acceptance_criteria = ?, manual_review = ?, use_subagent = ?, max_retries = ?, retry_interval_seconds = ? WHERE id = ?",
		)
		.run(
			config.acceptanceCriteria?.trim() || null,
			config.manualReview ? 1 : 0,
			config.useSubagent ? 1 : 0,
			Math.max(0, Math.floor(config.maxRetries)),
			Math.max(0, Math.floor(config.retryIntervalSeconds)),
			id,
		);
}

/** Updates a step's Failure recovery settings. Only the fields given change. */
export function updateStepRecoveryConfig(
	id: string,
	config: { recoverOnFailure?: boolean; maxRecoveries?: number },
): void {
	const database = open();
	if (config.recoverOnFailure !== undefined) {
		database.prepare("UPDATE steps SET recover_on_failure = ? WHERE id = ?").run(config.recoverOnFailure ? 1 : 0, id);
	}
	if (config.maxRecoveries !== undefined) {
		database
			.prepare("UPDATE steps SET max_recoveries = ? WHERE id = ?")
			.run(Math.max(0, Math.floor(config.maxRecoveries)), id);
	}
}

/** Consumes one recovery of a step's budget (a recovery attempt is starting). */
export function incrementRecoveryCount(id: string): void {
	open().prepare("UPDATE steps SET recovery_count = recovery_count + 1 WHERE id = ?").run(id);
}

/**
 * "Reopen step": puts a FAILED step back to `pending` with a fresh retry budget
 * (`retry_count` 0), keeping `recovery_count` — unlike the manual status
 * override, which keeps `retry_count` (so a reopened step would fail on its
 * first rejection). The step's result stays for reference; the error, timings
 * and the manual-status marker are cleared, as the next run re-authors them.
 * Returns whether a failed row was reopened.
 */
export function reopenStepRow(id: string): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'pending', error = NULL, started_at = NULL, queued_at = NULL, finished_at = NULL,
				 is_manual_run = 0, phase = 'exec', retry_count = 0, retry_at = NULL, run_record = NULL,
				 last_progress_at = NULL, last_progress_kind = NULL, last_progress_token = NULL,
				 status_manual = 0, status_manual_at = NULL
				 WHERE id = ? AND status = 'failed'`,
			)
			.run(id).changes > 0
	);
}

/**
 * Puts a step a recovery reopened (but never relaunched) back to `failed` with
 * its original error, so a give-up leaves the step failed as it found it.
 * Only acts on a `pending` row. Returns whether it did.
 */
export function failReopenedStep(id: string, error: string): boolean {
	return (
		open()
			.prepare("UPDATE steps SET status = 'failed', error = ?, finished_at = ?, retry_at = NULL WHERE id = ? AND status = 'pending'")
			.run(error, new Date().toISOString(), id).changes > 0
	);
}

/** Sets (null clears) a workflow's Failure recovery model. */
export function setWorkflowRecoveryModel(id: string, model: string | null): void {
	open()
		.prepare("UPDATE workflows SET recovery_model = ?, updated_at = ? WHERE id = ?")
		.run(model, new Date().toISOString(), id);
}

/** Sets (null or empty clears) a workflow's Failure recovery effort. The level is validated by the caller (effort.ts). */
export function setWorkflowRecoveryEffort(id: string, effort: string | null): void {
	open()
		.prepare("UPDATE workflows SET recovery_effort = ?, updated_at = ? WHERE id = ?")
		.run(normalizeEffort(effort), new Date().toISOString(), id);
}

/**
 * Stores the Failure recovery's agent, model and effort in ONE statement (contract B5): a recovery never runs one
 * agent with the model or effort of another. A null runner is the workflow's agent. Validated by the caller.
 */
export function setWorkflowRecoveryAgent(id: string, agent: { runner: string | null; model: string | null; effort: string | null }): void {
	open()
		.prepare("UPDATE workflows SET recovery_runner = ?, recovery_model = ?, recovery_effort = ?, updated_at = ? WHERE id = ?")
		.run(agent.runner, agent.model, normalizeEffort(agent.effort), new Date().toISOString(), id);
}

/** Stores (or, with null, clears) the agent change waiting for the workflow's work to end. Called only via workflow.ts. */
export function setWorkflowAgentChange(id: string, change: AgentChange | null): void {
	open()
		.prepare("UPDATE workflows SET agent_change = ?, updated_at = ? WHERE id = ?")
		.run(change ? JSON.stringify(change) : null, new Date().toISOString(), id);
}

/**
 * Ends the conversation of the workflow's previous agent and clears the change
 * that was applied, in ONE statement: the session, the adopted conversation and
 * the compaction marks go (B1), the pending change is cleared, and the Failure
 * recovery's model and effort become the ones the change carries (B5, while the
 * recovery has no agent of its own). `handoffFrom` is kept as it is when null.
 */
export function endWorkflowConversation(
	id: string,
	options: { handoffFrom: string | null; recoveryModel: string | null; recoveryEffort: string | null },
): void {
	open()
		.prepare(
			`UPDATE workflows SET last_session_id = NULL, adopted_session_id = NULL, last_compaction_at = NULL,
			 compaction_handled_at = NULL, agent_change = NULL, handoff_run = NULL, handoff_from = COALESCE(?, handoff_from),
			 recovery_model = ?, recovery_effort = ?, updated_at = ? WHERE id = ?`,
		)
		.run(options.handoffFrom, options.recoveryModel, normalizeEffort(options.recoveryEffort), new Date().toISOString(), id);
}

/** Stores (or, with null, clears) the failed attempt kept for a reopened step (B4). */
export function setStepFailedAttempt(stepId: string, attempt: FailedAttempt | null): void {
	open().prepare("UPDATE steps SET failed_attempt = ? WHERE id = ?").run(attempt ? JSON.stringify(attempt) : null, stepId);
}

/**
 * Marks the failed attempt of a step carried (or, with false, owed again): by the run that the broker accepted, and
 * given back when that run is deferred before it starts (the same undo as the reports and the handoff).
 */
export function setFailedAttemptCarried(stepId: string, carried: boolean): void {
	const step = getStep(stepId);
	if (!step?.failedAttempt) return;
	setStepFailedAttempt(stepId, { ...step.failedAttempt, carried });
}

/** Stores the agent a step's accepted run was dispatched with (B6). Called by the runner when the broker accepts the run. */
export function setStepRanWith(stepId: string, ranWith: RanWith): void {
	open().prepare("UPDATE steps SET ran_with = ? WHERE id = ?").run(JSON.stringify(ranWith), stepId);
}

/**
 * Writes the agent onto a step whose run was recorded before `ran_with` existed, when an agent change is applied
 * (B6: the previous agent is the one those runs used). A step that has a record keeps it.
 */
export function setLegacyRanWith(stepId: string, ranWith: RanWith): void {
	open().prepare("UPDATE steps SET ran_with = ? WHERE id = ? AND ran_with IS NULL").run(JSON.stringify(ranWith), stepId);
}

/**
 * Sets the handoff's delivered mark (handoff.ts): the step whose accepted run carried the handoff, or null (not
 * carried). Also how a deferred or refused launch gives back the mark it set, by writing back what it found.
 */
export function setHandoffRun(workflowId: string, stepId: string | null): void {
	open().prepare("UPDATE workflows SET handoff_run = ?, updated_at = ? WHERE id = ?").run(stepId, new Date().toISOString(), workflowId);
}

/**
 * The run of `stepId` gave back no session, so the handoff it carried is owed again: the mark is cleared, but only
 * while the conversation still has no session (a session that came in meanwhile keeps the handoff delivered).
 */
export function rearmHandoffRun(workflowId: string, stepId: string): void {
	open()
		.prepare("UPDATE workflows SET handoff_run = NULL, updated_at = ? WHERE id = ? AND handoff_run = ? AND last_session_id IS NULL")
		.run(new Date().toISOString(), workflowId, stepId);
}

/** A restart starts a conversation with no handoff owed (B8): the handoff's due and delivered marks are cleared. */
export function clearHandoff(workflowId: string): void {
	open()
		.prepare("UPDATE workflows SET handoff_from = NULL, handoff_run = NULL, updated_at = ? WHERE id = ?")
		.run(new Date().toISOString(), workflowId);
}

/**
 * The session of a judge that is still to run (pending, in its judge phase) is cleared: it grades the run of
 * the previous agent, so it must not resume that session with the new agent. Its saved result is what it reads
 * instead, in a session of its own (`own_session_judge`, runner.ts).
 */
/**
 * A standalone step that inherits the workflow's agent (it has no runner of its own) keeps the model and the level it was
 * given for the agent it was written for. A change of agent takes them away, so the step runs on the new agent's own
 * default. A step with a runner of its own keeps its agent and its settings, and a done step keeps its record.
 */
export function clearInheritedStandaloneSettings(workflowId: string): void {
	open()
		.prepare(
			"UPDATE steps SET standalone_model = NULL, standalone_effort = NULL WHERE workflow_id = ? AND kind = 'standalone' AND standalone_runner IS NULL AND status <> 'done'",
		)
		.run(workflowId);
}

export function clearHeldJudgeSessions(workflowId: string): void {
	open()
		.prepare(
			"UPDATE steps SET session_id = NULL, own_session_judge = 1 WHERE workflow_id = ? AND status = 'pending' AND phase = 'judge'",
		)
		.run(workflowId);
}

// --- Failure recovery attempts (recovery.ts) ---------------------------------

export type RecoveryStatus = "running" | "relaunched" | "gave_up";
/** Why the step failed for good: the three triggers of Failure recovery. */
export type RecoveryFailureKind = "judge_rejected" | "command_failed" | "timeout";

export interface Recovery {
	id: string;
	workflowId: string;
	stepId: string;
	status: RecoveryStatus;
	failureKind: RecoveryFailureKind;
	/** Why the step failed (the error the hub recorded). */
	reason: string;
	tokenHash: string;
	callbackToken: string;
	/** Every change the recovery made to the plan, one "field: before → after" line each. */
	changes: string[];
	/** Why it gave up, or the relaunch summary. Null while running. */
	outcomeReason: string | null;
	/** The recovery agent's final answer, when its turn ended. */
	result: string | null;
	sessionId: string | null;
	/** The notifier's outcome for the relaunch / give-up notification (`sent`, or the skip reason). */
	notification: string | null;
	startedAt: string;
	runStartedAt: string | null;
	/** When a held recovery was relaunched (its pause is not run time); null for a recovery never relaunched from a hold. */
	relaunchedAt: string | null;
	finishedAt: string | null;
}

function rowToRecovery(row: Record<string, unknown>): Recovery {
	let changes: string[] = [];
	try {
		const parsed = JSON.parse(String(row.changes ?? "[]")) as unknown;
		if (Array.isArray(parsed)) changes = parsed.map((c) => String(c));
	} catch {
		changes = [];
	}
	return {
		id: String(row.id),
		workflowId: String(row.workflow_id),
		stepId: String(row.step_id),
		status: (row.status as RecoveryStatus) ?? "running",
		failureKind: row.failure_kind as RecoveryFailureKind,
		reason: String(row.reason ?? ""),
		tokenHash: String(row.token_hash),
		callbackToken: String(row.callback_token),
		changes,
		outcomeReason: nullableString(row.outcome_reason),
		result: nullableString(row.result),
		sessionId: nullableString(row.session_id),
		notification: nullableString(row.notification),
		startedAt: String(row.started_at),
		runStartedAt: nullableString(row.run_started_at),
		relaunchedAt: nullableString(row.relaunched_at),
		finishedAt: nullableString(row.finished_at),
	};
}

export function insertRecovery(input: {
	workflowId: string;
	stepId: string;
	failureKind: RecoveryFailureKind;
	reason: string;
	tokenHash: string;
}): Recovery {
	const id = crypto.randomUUID();
	const callbackToken = crypto.randomBytes(24).toString("hex");
	registerSecret(callbackToken);
	open()
		.prepare(
			`INSERT INTO recoveries (id, workflow_id, step_id, status, failure_kind, reason, token_hash, callback_token, changes, started_at)
			 VALUES (?, ?, ?, 'running', ?, ?, ?, ?, '[]', ?)`,
		)
		.run(id, input.workflowId, input.stepId, input.failureKind, input.reason, input.tokenHash, callbackToken, new Date().toISOString());
	return getRecovery(id) as Recovery;
}

export function getRecovery(id: string): Recovery | null {
	const row = open().prepare("SELECT * FROM recoveries WHERE id = ?").get(id);
	return row ? rowToRecovery(row as Record<string, unknown>) : null;
}

/** The workflow's recovery in progress, if any (at most one runs at a time). */
export function getRunningRecovery(workflowId: string): Recovery | null {
	const row = open()
		.prepare("SELECT * FROM recoveries WHERE workflow_id = ? AND status = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1")
		.get(workflowId);
	return row ? rowToRecovery(row as Record<string, unknown>) : null;
}

/** Every recovery still running, on any workflow (the watchdog's view). */
export function listRunningRecoveries(): Recovery[] {
	const rows = open().prepare("SELECT * FROM recoveries WHERE status = 'running'").all() as Record<string, unknown>[];
	return rows.map(rowToRecovery);
}

/** Every recovery attempt of a workflow, oldest first. */
export function listRecoveries(workflowId: string): Recovery[] {
	const rows = open()
		.prepare("SELECT * FROM recoveries WHERE workflow_id = ? ORDER BY started_at ASC, rowid ASC")
		.all(workflowId) as Record<string, unknown>[];
	return rows.map(rowToRecovery);
}

/** Appends one change line to a running recovery. */
export function appendRecoveryChange(id: string, change: string): void {
	const current = getRecovery(id);
	if (!current) return;
	open()
		.prepare("UPDATE recoveries SET changes = ? WHERE id = ?")
		.run(JSON.stringify([...current.changes, change]), id);
}

export function markRecoveryRunStarted(id: string): boolean {
	return (
		open()
			.prepare("UPDATE recoveries SET run_started_at = COALESCE(run_started_at, ?) WHERE id = ? AND status = 'running'")
			.run(new Date().toISOString(), id).changes > 0
	);
}

/** Records the recovery agent's final answer (whether or not the attempt already settled). */
export function recordRecoveryResult(id: string, result: string | null, sessionId: string | null): void {
	open()
		.prepare("UPDATE recoveries SET result = ?, session_id = COALESCE(?, session_id) WHERE id = ?")
		.run(result, sessionId, id);
}

/**
 * Settles a running recovery (relaunched or gave up). Only a `running` row
 * settles, so two settles racing each other (the relaunch route and the result
 * callback, an abort and the callback) cannot both win. Returns whether it did.
 */
export function finishRecovery(id: string, status: Exclude<RecoveryStatus, "running">, outcomeReason: string): boolean {
	return (
		open()
			.prepare("UPDATE recoveries SET status = ?, outcome_reason = ?, finished_at = ? WHERE id = ? AND status = 'running'")
			.run(status, outcomeReason, new Date().toISOString(), id).changes > 0
	);
}

/**
 * A new run of the same recovery (rule H2: the continuation of a recovery the
 * usage limit cut): a new callback credential, so a late callback of the cut
 * run no longer matches, and its run start cleared, so the watchdog measures
 * the new run from its own start. Only a `running` recovery. Returns the new
 * callback token, or null.
 */
export function restartRecoveryRun(id: string): string | null {
	const token = crypto.randomBytes(24).toString("hex");
	const changed =
		open().prepare("UPDATE recoveries SET callback_token = ?, run_started_at = NULL WHERE id = ? AND status = 'running'").run(token, id).changes > 0;
	if (!changed) return null;
	registerSecret(token);
	return token;
}

/**
 * Records when a held recovery was relaunched: the watchdog measures the relaunched run from there, not from the recovery's
 * first run, which a pause of hours made long ago. run_started_at is left alone: it stays null until the broker reports the
 * run started, because the pre-start check reads it to tell a run that is still waiting to start.
 */
export function setRecoveryRelaunchedAt(id: string, at: string): void {
	open().prepare("UPDATE recoveries SET relaunched_at = ? WHERE id = ? AND status = 'running'").run(at, id);
}

/** Replaces a running recovery's token hash (a continuation in a new conversation gets a new recovery token). */
export function setRecoveryTokenHash(id: string, tokenHash: string): void {
	open().prepare("UPDATE recoveries SET token_hash = ? WHERE id = ? AND status = 'running'").run(tokenHash, id);
}

/**
 * Gives one recovery back to a step's budget: a recovery whose run never
 * started, held by a quota wait (its pre-start check deferred it). The relaunch
 * takes it again (`incrementRecoveryCount`).
 */
export function releaseRecoveryCount(stepId: string): void {
	open().prepare("UPDATE steps SET recovery_count = recovery_count - 1 WHERE id = ? AND recovery_count > 0").run(stepId);
}

export function setRecoveryNotification(id: string, notification: string): void {
	open().prepare("UPDATE recoveries SET notification = ? WHERE id = ?").run(notification, id);
}

export function deleteStep(id: string): boolean {
	const database = open();
	database.prepare("DELETE FROM step_notes WHERE step_id = ?").run(id);
	return database.prepare("DELETE FROM steps WHERE id = ?").run(id).changes > 0;
}

function rowToStepNote(row: Record<string, unknown>): StepNote {
	return {
		id: String(row.id),
		stepId: String(row.step_id),
		workflowId: String(row.workflow_id),
		content: String(row.content),
		theme: normalizeStepNoteTheme(row.theme),
		source: normalizeStepNoteSource(row.source) ?? "operator",
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

export function normalizeStepNoteTheme(value: unknown): StepNoteTheme {
	return STEP_NOTE_THEMES.includes(value as StepNoteTheme) ? (value as StepNoteTheme) : "neutral";
}

/** The note's author, or null for anything that is not one of the two known sources. */
export function normalizeStepNoteSource(value: unknown): StepNoteSource | null {
	return STEP_NOTE_SOURCES.includes(value as StepNoteSource) ? (value as StepNoteSource) : null;
}

export function normalizeTemplateStepNotes(notes: unknown): TemplateStepNote[] {
	if (!Array.isArray(notes)) return [];
	return notes
		.map((n) => {
			const obj = (n ?? {}) as Record<string, unknown>;
			const content = typeof obj.content === "string" ? obj.content.trim() : "";
			if (content === "") return null;
			const id = typeof obj.id === "string" && obj.id !== "" ? obj.id : crypto.randomUUID();
			return { id, content, theme: normalizeStepNoteTheme(obj.theme) };
		})
		.filter((n): n is TemplateStepNote => n !== null);
}

export function listStepNotes(stepId: string): StepNote[] {
	const rows = open()
		.prepare("SELECT * FROM step_notes WHERE step_id = ? ORDER BY created_at ASC, rowid ASC")
		.all(stepId) as Record<string, unknown>[];
	return rows.map(rowToStepNote);
}

export function getStepNote(id: string): StepNote | null {
	const row = open().prepare("SELECT * FROM step_notes WHERE id = ?").get(id) as Record<string, unknown> | undefined;
	return row ? rowToStepNote(row) : null;
}

export function insertStepNote(
	stepId: string,
	workflowId: string,
	content: string,
	theme: StepNoteTheme = "neutral",
	source: StepNoteSource = "operator",
): StepNote {
	const trimmed = content.trim();
	if (trimmed === "") throw new Error("note content is required");
	const now = new Date().toISOString();
	const note: StepNote = {
		id: crypto.randomUUID(),
		stepId,
		workflowId,
		content: trimmed,
		theme: normalizeStepNoteTheme(theme),
		source: normalizeStepNoteSource(source) ?? "operator",
		createdAt: now,
		updatedAt: now,
	};
	open()
		.prepare(
			"INSERT INTO step_notes (id, step_id, workflow_id, content, theme, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.run(
			note.id,
			note.stepId,
			note.workflowId,
			note.content,
			note.theme,
			note.source,
			note.createdAt,
			note.updatedAt,
		);
	return note;
}

export function updateStepNote(id: string, content: string, theme?: StepNoteTheme): StepNote | null {
	const existing = getStepNote(id);
	if (!existing) return null;
	const trimmed = content.trim();
	if (trimmed === "") throw new Error("note content is required");
	const updatedAt = new Date().toISOString();
	const nextTheme = theme === undefined ? existing.theme : normalizeStepNoteTheme(theme);
	open()
		.prepare("UPDATE step_notes SET content = ?, theme = ?, updated_at = ? WHERE id = ?")
		.run(trimmed, nextTheme, updatedAt, id);
	return { ...existing, content: trimmed, theme: nextTheme, updatedAt };
}

export function deleteStepNote(id: string): boolean {
	return open().prepare("DELETE FROM step_notes WHERE id = ?").run(id).changes > 0;
}

/** Copies template step notes onto a newly created workflow step. */
export function copyTemplateNotesToStep(
	stepId: string,
	workflowId: string,
	notes: TemplateStepNote[] | undefined,
): StepNote[] {
	if (!notes?.length) return [];
	return notes.map((n) => insertStepNote(stepId, workflowId, n.content, n.theme));
}

/**
 * Exchanges the `order_index` of two steps — the storage half of "move this step
 * up/down one place" (see `moveStep` in workflow.ts, which decides WHICH two).
 *
 * A swap rather than a renumber of the whole list, because that is the smallest
 * write that reorders anything: every other row keeps the index it had, so the
 * `<NN>-<slug>.md` result files of the steps that DIDN'T move keep matching
 * their step. `order_index` is an ordering, not an identity (steps are keyed by
 * id), and there is no uniqueness constraint on it, so the two UPDATEs can run
 * as they are — but they run in one transaction anyway: a crash between them
 * would leave both steps sharing an index, which `ORDER BY order_index` would
 * then break ties on arbitrarily.
 */
export function swapStepOrder(aId: string, bId: string): void {
	const database = open();
	const read = database.prepare("SELECT order_index FROM steps WHERE id = ?");
	const a = read.get(aId) as Record<string, unknown> | undefined;
	const b = read.get(bId) as Record<string, unknown> | undefined;
	if (!a || !b) return;
	const update = database.prepare("UPDATE steps SET order_index = ? WHERE id = ?");
	database.exec("BEGIN");
	try {
		update.run(Number(b.order_index), aId);
		update.run(Number(a.order_index), bId);
		database.exec("COMMIT");
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/**
 * Replaces the step's callback token with a new one and returns it.
 *
 * Called at the start of every `dispatchStep` (exec, judge, and a command
 * step's on-success / on-failure agent), before the callback URLs are built.
 * The previous value stops matching immediately, so a token copied from an
 * earlier prompt or log cannot drive the next run. Returns null when the
 * step row is already gone. The value is registered for redaction and is
 * never logged.
 */
export function rotateStepCallbackToken(id: string): string | null {
	const token = crypto.randomBytes(24).toString("hex");
	const changed = open().prepare("UPDATE steps SET callback_token = ? WHERE id = ?").run(token, id).changes > 0;
	if (!changed) return null;
	registerSecret(token);
	return token;
}

/**
 * Whether `POST /api/tcps/execute` may treat this step's current callback
 * token as a credential.
 *
 * `queued` counts: the run is dispatched and the broker may not have posted
 * `started` yet, and the agent's first tool call can race that callback.
 * `running` counts in every phase — `exec`, `judge`, `on_success`, and
 * `on_failure` — because that phase's agent holds the token this dispatch
 * just issued. `pending` does not, including a retry wait (`retryAt` set):
 * the attempt is over and the next one has not been dispatched. `waiting`
 * (manual review), `done`, and `failed` (an abort is a `failed` step) do not.
 *
 * The awb `started` and `result` routes do not use this check. They accept
 * the current token even when a late `result` arrives as the run settles;
 * `onStepResult` ignores it once the step is no longer `queued` or `running`.
 * The next `dispatchStep` rotates the token, which is what kills the previous run.
 */
export function stepAcceptsRunCredential(step: Step): boolean {
	return step.status === "queued" || step.status === "running";
}

export function markStepRunning(id: string, manual = false): void {
	// `manual` is set on a re-dispatch of an on-demand ▶ run's retry: it comes
	// through here as a `pending` step (beginRetry put it there) and must stay
	// flagged manual, or its next callback would be mistaken for a sequential
	// run. A normal engine dispatch passes false and clears the flag.
	//
	// The idle clock is seeded with the run start (and its fingerprint cleared,
	// since any artifact this step saw belonged to a previous attempt): until the
	// first probe lands, "last progress" is "it just started".
	const now = new Date().toISOString();
	open()
		.prepare(
			`UPDATE steps SET status = 'running', started_at = ?, is_manual_run = ?, phase = 'exec',
			 last_progress_at = ?, last_progress_kind = NULL, last_progress_token = NULL,
			 status_manual = 0, status_manual_at = NULL, retry_at = NULL
			 WHERE id = ? AND status = 'pending'`,
		)
		.run(now, manual ? 1 : 0, now, id);
}

/**
 * Records that a step's agent was observed doing something (progress.ts probes
 * the harness's own artifacts). Only writes when the artifact fingerprint
 * CHANGED — a file that merely still exists must not keep resetting the idle
 * clock, or a hung run would look alive forever. Only touches a `running` step;
 * returns whether the clock actually moved.
 */
export function recordStepProgress(
	id: string,
	signal: { at: string; kind: string; token: string },
): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET last_progress_at = ?, last_progress_kind = ?, last_progress_token = ?
				 WHERE id = ? AND status = 'running' AND (last_progress_token IS NULL OR last_progress_token <> ?)`,
			)
			.run(signal.at, signal.kind, signal.token, id, signal.token).changes > 0
	);
}

/**
 * Marks a freshly-dispatched step `queued` — the broker accepted the POST but
	 * the run hasn't started yet (it's waiting on the workdir `flock` behind
	 * another run, or just hasn't sent its `started` callback). The step's
	 * timeout clock does NOT start here: `started_at` stays null while queued (and
	 * the idle-watchdog stamps are cleared), so `findTimeoutCandidates` — whose
	 * `running` arms key on `started_at`/`last_progress_at` — leaves it alone
	 * until the broker's `started` callback flips it to `running` via
	 * `promoteQueuedToRunning`. A separate `queuedTimeoutMs` safety net covers a
	 * dead broker that never calls back. Only acts on a `pending` step — a
	 * judge-phase dispatch (the step is already `running`) is a no-op here, so
	 * the judge stays `running` throughout (its `started` callback just refreshes
	 * `started_at`). Mirrors `markStepRunning`'s guard.
	 */
export function markStepQueued(id: string, manual = false): void {
	open()
		.prepare(
			`UPDATE steps SET status = 'queued', queued_at = ?, started_at = NULL, is_manual_run = ?, phase = 'exec',
			 last_progress_at = NULL, last_progress_kind = NULL, last_progress_token = NULL,
			 status_manual = 0, status_manual_at = NULL, retry_at = NULL
			 WHERE id = ? AND status = 'pending'`,
		)
		.run(new Date().toISOString(), manual ? 1 : 0, id);
}

/**
 * Promotes a `queued` step to `running` and starts its timeout clock — called
	 * when the broker's `started` callback arrives (the run actually began) or
	 * when a result callback lands on a still-`queued` step (the `started`
	 * callback was lost, so settle from the result directly). Only acts on a
	 * `queued` step; any other state is left alone (a late `started` for a step
	 * already done/aborted is ignored). Returns whether a row was promoted.
	 */
export function promoteQueuedToRunning(id: string): boolean {
	// Seeds the idle clock too — the run starts here, so "last progress" starts
	// here (see markStepRunning).
	const now = new Date().toISOString();
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'running', started_at = ?, last_progress_at = ?,
				 last_progress_kind = NULL, last_progress_token = NULL, retry_at = NULL
				 WHERE id = ? AND status = 'queued'`,
			)
			.run(now, now, id).changes > 0
	);
}

/**
 * Records an exec run's successful result but keeps the step `running` (or
 * `queued`, if the `started` callback was lost and the result arrived first)
 * and flips it into the `judge` phase — the self-evaluation job is about to be
 * dispatched, and its verdict (not this result) decides whether the step is
 * finally `done`. `started_at` is reset so the stale-step timeout is measured
 * against the judge run now in flight, not the exec run that already answered —
 * and the idle clock is re-seeded with it, so the judge doesn't inherit the exec
 * run's inactivity (nor its artifact fingerprint, which the judge's own writes
 * will now supersede).
 */
export function markStepJudging(id: string, outcome: { result?: string; sessionId?: string }): void {
	const now = new Date().toISOString();
	open()
		.prepare(
			`UPDATE steps SET result = ?, session_id = ?, phase = 'judge', started_at = ?, error = NULL,
			 last_progress_at = ?, last_progress_kind = NULL, last_progress_token = NULL, retry_at = NULL
			 WHERE id = ? AND status IN ('running', 'queued')`,
		)
		.run(outcome.result ?? null, outcome.sessionId ?? null, now, now, id);
}

/**
 * Puts a verified step into the manual-review hold: its work finished and (if
 * it had one) its judge accepted it, but the step carries the `manual_review`
 * gate, so it becomes `waiting` instead of `done` and the engine stops there.
 *
 * `finished_at` is deliberately NOT set — the step hasn't finished, it's held —
 * and neither is the timeout clock touched: `findTimeoutCandidates` only looks
 * at `running`/`queued` steps, so a step can sit `waiting` for a human as long
 * as it takes without any watchdog failing it. The exec result is carried
 * through so nothing is lost while it waits (the judge path already stored it
 * via `markStepJudging`, hence the COALESCE rather than a plain overwrite).
 * Only acts on a step still `running`/`queued`; returns whether it took.
 */
export function markStepWaiting(id: string, outcome: { result?: string; sessionId?: string } = {}): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'waiting', result = COALESCE(?, result), session_id = COALESCE(?, session_id), error = NULL
				 WHERE id = ? AND status IN ('running', 'queued')`,
			)
			.run(outcome.result ?? null, outcome.sessionId ?? null, id).changes > 0
	);
}

/**
 * Appended to every statement that settles a step as `done`: finishing takes the
 * step OUT of the run selection, so its checkbox clears the moment it succeeds.
 *
 * The checkbox answers "what runs when I press Start", and a step that is done
 * is not something the next Start should re-run — leaving every finished step
 * ticked meant the selection slowly became "all of them" again, which is the
 * opposite of what the operator chose. Nothing is lost by clearing it: the
 * checkbox is still there, so re-running a finished step is one click away, and
 * Start/Resume/Restart all call `setStepSelection` with the boxes as they stand
 * at that moment (see `setStepSelection`), so a re-ticked step runs normally.
 *
 * Only `done` does this. A `failed` step stays selected on purpose — that IS the
 * step the next run should pick up.
 *
 * The hub-owned context step is exempt, and that exemption is load-bearing:
 * `nextPendingStep` only ever returns a SELECTED step, so a context step
 * deselected when it went `done` would never be dispatched again after a
 * compaction put it back to `pending`, and the run would carry on with its
 * background silently missing. It has no checkbox either, so there is nothing to
 * clear for it in the first place.
 */
const DESELECT_ON_DONE = "selected = CASE WHEN kind = 'context' THEN selected ELSE 0 END";

/**
 * The same rule as `DESELECT_ON_DONE` for the statements whose target status is a
 * bound parameter rather than a literal `'done'` — bind the status again where
 * the `?` sits.
 */
const DESELECT_IF_STATUS_DONE = "selected = CASE WHEN ? = 'done' AND kind <> 'context' THEN 0 ELSE selected END";

/**
 * Releases a step from the manual-review hold: the human pressed Continue, so
 * it finally becomes `done` exactly as it would have without the gate, and the
 * engine can advance. Only acts on a `waiting` step — Continue on anything else
 * is a caller error (see `continueStep` in workflow.ts), not a silent no-op that
 * would leave the workflow in a state nobody asked for. Returns whether a row
 * changed.
 */
export function releaseWaitingStep(id: string): boolean {
	return (
		open()
			.prepare(`UPDATE steps SET status = 'done', finished_at = ?, ${DESELECT_ON_DONE} WHERE id = ? AND status = 'waiting'`)
			.run(new Date().toISOString(), id).changes > 0
	);
}

/** Marks a judge-accepted step `done`, preserving the exec result already stored by `markStepJudging`. */
/**
 * Moves a `running` command step into one of its branch phases: the pipeline has
 * settled and a branch agent is about to be dispatched. The step keeps `running`
 * (the engine must not advance past it while the agent works), stores the
 * pipeline report as its result and, for a failure, the attempt's error. The
 * clocks are re-seeded as for the judge: the watchdog now measures the agent.
 * Returns whether it took.
 */
export function markStepBranch(
	id: string,
	phase: "on_success" | "on_failure",
	outcome: { result: string; error: string | null },
): boolean {
	const now = new Date().toISOString();
	return (
		open()
			.prepare(
				`UPDATE steps SET phase = ?, result = ?, error = ?, started_at = ?,
				 last_progress_at = ?, last_progress_kind = NULL, last_progress_token = NULL
				 WHERE id = ? AND kind = 'command' AND status IN ('running', 'queued')`,
			)
			.run(phase, redactSecrets(outcome.result), outcome.error == null ? null : redactSecrets(outcome.error), now, now, id)
			.changes > 0
	);
}

/** Records the session a command step's branch agent ran on, so "Open conversation" works for the step. */
export function setBranchSession(id: string, sessionId: string): void {
	open().prepare("UPDATE steps SET session_id = ? WHERE id = ? AND kind = 'command'").run(sessionId, id);
}

export function finishStepDone(id: string): void {
	open()
		.prepare(
			`UPDATE steps SET status = 'done', finished_at = ?, ${DESELECT_ON_DONE}
			 WHERE id = ? AND status IN ('running', 'queued')`,
		)
		.run(new Date().toISOString(), id);
}

/**
 * Puts a judge-rejected step back to `pending` for another exec attempt and
 * bumps its retry counter, clearing the prior result/error. The next dispatch
 * re-runs it (with the judge's feedback) exactly like a first run.
 * A standalone step keeps its session id: its retry resumes that session, and
 * no other row knows it (any other step's retry resumes the workflow's).
 * With an interval, `retry_at` records when the wait ends (see Step.retryAt).
 */
export function beginRetry(id: string, intervalSeconds = 0, nowMs = Date.now(), reason: string | null = null): void {
	// The run record of the attempt before this one is ended here: a pending step carries a record only for its
	// own dispatch, so a boot that finds a retry scheduled (not yet dispatched) does not take it for a run the broker has.
	// The due time of the next attempt, or null when there is no wait to show.
	// Stored so the UI can count down to it, and so a restart can tell a live wait
	// from one whose timer died with the process (see clearOrphanRetryWaits).
	const retryAt = intervalSeconds > 0 ? new Date(nowMs + intervalSeconds * 1000).toISOString() : null;
	open()
		.prepare(
			`UPDATE steps SET status = 'pending', phase = 'exec', retry_count = retry_count + 1,
			 result = NULL, error = NULL, session_id = CASE WHEN kind = 'standalone' THEN session_id ELSE NULL END,
			 started_at = NULL, finished_at = NULL, run_record = NULL,
			 last_progress_at = NULL, last_progress_kind = NULL, last_progress_token = NULL,
			 status_manual = 0, status_manual_at = NULL, retry_at = ?, retry_reason = ?
			 WHERE id = ?`,
		)
		.run(retryAt, reason, id);
}

/**
 * Takes a step out of flight for a quota wait (quota-wait.ts): its launch was
 * deferred, so nothing is running. A judge or branch agent whose launch was
 * deferred left the step `running`/`queued` in that phase: it goes back to
 * `pending` with its clocks cleared, so neither the timeout sweep nor a boot
 * reconciliation ever reads it as in flight, while its phase, result (the exec
 * result the judge grades, the pipeline report the branch agent reads),
 * error, session and retry count are kept. A pending step only loses its
 * retry timer (`retry_at`): the wait owns that retry now, and the boot check
 * for orphan retry timers must not take it for one. Any other status (a
 * failed step whose recovery was deferred, a done step a ▶ run would re-run)
 * is left as it is. Returns the status the step had.
 *
 * `releaseRetry` (a retry after a judge's rejection or a timeout): the retry
 * `beginRetry` counted is given back while the wait holds it — a retry is
 * consumed when it launches, and entering a quota wait consumes none
 * (contract row G6). The resume takes it again (`consumeHeldRetry`).
 */
export function holdStepForQuotaWait(id: string, options: { releaseRetry?: boolean } = {}): StepStatus | null {
	const row = open().prepare("SELECT status FROM steps WHERE id = ?").get(id) as { status?: string } | undefined;
	if (!row) return null;
	open()
		.prepare(
			`UPDATE steps SET
			 status = CASE WHEN status IN ('running', 'queued') THEN 'pending' ELSE status END,
			 started_at = CASE WHEN status IN ('running', 'queued') THEN NULL ELSE started_at END,
			 queued_at = CASE WHEN status IN ('running', 'queued') THEN NULL ELSE queued_at END,
			 last_progress_at = CASE WHEN status IN ('running', 'queued') THEN NULL ELSE last_progress_at END,
			 last_progress_kind = CASE WHEN status IN ('running', 'queued') THEN NULL ELSE last_progress_kind END,
			 last_progress_token = CASE WHEN status IN ('running', 'queued') THEN NULL ELSE last_progress_token END,
			 retry_count = CASE WHEN ? = 1 AND retry_count > 0 THEN retry_count - 1 ELSE retry_count END,
			 retry_at = NULL
			 WHERE id = ?`,
		)
		.run(options.releaseRetry ? 1 : 0, id);
	return String(row.status) as StepStatus;
}

/** The resume of a held retry takes back the retry its hold gave back (see `holdStepForQuotaWait`). */
export function consumeHeldRetry(id: string): void {
	open().prepare("UPDATE steps SET retry_count = retry_count + 1 WHERE id = ? AND status = 'pending'").run(id);
}

/**
 * The release of a held retry takes it back, when the step is still `pending` (its launch is
 * about to go): true when it took it. A release whose launch was then taken by another path
 * gives it back again (`giveBackHeldRetry`).
 */
export function consumeHeldRetryCounted(id: string): boolean {
	return open().prepare("UPDATE steps SET retry_count = retry_count + 1 WHERE id = ? AND status = 'pending'").run(id).changes > 0;
}

/** Gives back a retry the release took back, when its launch never happened (the launch was taken by another path). */
export function giveBackHeldRetry(id: string): void {
	open().prepare("UPDATE steps SET retry_count = retry_count - 1 WHERE id = ? AND retry_count > 0").run(id);
}

/**
 * Puts a step a quota wait held in its judge or branch phase back in flight for
 * the resume of that launch: `pending` → `running` in the phase it was held
 * in, its clocks seeded now (the watchdog measures the agent being launched),
 * its result, error, session and retry count untouched. Only a `pending` step;
 * returns whether it took.
 */
export function resumeHeldStep(id: string): boolean {
	const now = new Date().toISOString();
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'running', started_at = ?, last_progress_at = ?,
				 last_progress_kind = NULL, last_progress_token = NULL, retry_at = NULL
				 WHERE id = ? AND status = 'pending'`,
			)
			.run(now, now, id).changes > 0
	);
}

/**
 * The operator aborted a step whose launch a quota wait held: nothing was in
 * flight, so it is recorded `failed` with the error (its result and session
 * kept, like an aborted run; no "interrupted" note, since no run was cut
 * short). Only a `pending` step; returns whether it took.
 */
export function failHeldStep(id: string, error: string): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'failed', error = ?, finished_at = ?, retry_at = NULL
				 WHERE id = ? AND status = 'pending'`,
			)
			.run(redactSecrets(error), new Date().toISOString(), id).changes > 0
	);
}

/**
 * Clears the retry wait of every `pending` step that still carries a `retry_at`,
 * and returns those steps. Only the boot path calls this: the wait's timer lives
 * in memory, so a stored `retry_at` seen at boot has no timer behind it. Steps in
 * any other status are not touched (their `retry_at` is already null by the
 * clear rules in this file).
 */
export function clearOrphanRetryWaits(): Array<{ id: string; workflowId: string }> {
	const database = open();
	const orphans = database
		.prepare("SELECT id, workflow_id FROM steps WHERE status = 'pending' AND retry_at IS NOT NULL")
		.all() as Record<string, unknown>[];
	database.prepare("UPDATE steps SET retry_at = NULL WHERE status = 'pending' AND retry_at IS NOT NULL").run();
	return orphans.map((row) => ({ id: String(row.id), workflowId: String(row.workflow_id) }));
}

/**
 * The steps a stop left with a retry wait: `pending` with a `retry_at`, whose timer died
 * with the process. Read, not cleared: the boot check clears the unpaused ones
 * (`clearRetryWaitOf`) and holds the ones of a paused Target.
 */
export function listOrphanRetryWaits(): Step[] {
	return open()
		.prepare("SELECT * FROM steps WHERE status = 'pending' AND retry_at IS NOT NULL ORDER BY workflow_id, order_index")
		.all()
		.map((row) => rowToStep(row as Record<string, unknown>));
}

/** Clears one retry wait a stop left (a `pending` step's `retry_at`). Returns whether it did. */
export function clearRetryWaitOf(id: string): boolean {
	return open().prepare("UPDATE steps SET retry_at = NULL WHERE id = ? AND status = 'pending' AND retry_at IS NOT NULL").run(id).changes > 0;
}

/**
 * Settles a step with its run's outcome.
 *
 * `session_id` is COALESCEd rather than overwritten, for the same reason
 * `markStepWaiting` does it and `chainSession` does it at the workflow level: an
 * outcome that names no session is "I have nothing to add", not "there was no
 * conversation". Every judge-phase failure lands here with no session in hand —
 * the verdict couldn't run, couldn't be parsed, or rejected the step out of its
 * retries — and a plain overwrite wiped the id `markStepJudging` had just
 * stored, so the one step an operator most wants to read had a dead "Open
 * conversation" (the route answers `no_session_yet` off `step.sessionId`) while
 * the workflow itself still knew the session perfectly well. Nothing is lost by
 * keeping it: the two statements that legitimately drop a session (`beginRetry`,
 * `startManualRun`) both null it explicitly before the next dispatch.
 */
export function completeStep(
	id: string,
	outcome: { ok: boolean; result?: string; error?: string; sessionId?: string },
): void {
	const status = outcome.ok ? "done" : "failed";
	open()
		.prepare(
			`UPDATE steps SET status = ?, result = ?, error = ?, session_id = COALESCE(?, session_id), finished_at = ?, retry_at = NULL,
			 ${DESELECT_IF_STATUS_DONE}
			 WHERE id = ? AND status IN ('pending', 'queued', 'running')`,
		)
		.run(
			status,
			outcome.result == null ? null : redactSecrets(outcome.result),
			outcome.error == null ? null : redactSecrets(outcome.error),
			outcome.sessionId ?? null,
			new Date().toISOString(),
			status, // again, for the deselect CASE
			id,
		);
}

/**
 * Puts a `failed` step back as it was before its launch: `pending`, with the
 * error, the timestamps, the result and the run record of that launch cleared.
 * Only a failed step moves (a step that ran is never touched). Returns whether it did.
 */
export function resetFailedStepToPending(id: string): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'pending', error = NULL, result = NULL, finished_at = NULL, started_at = NULL,
				 queued_at = NULL, run_record = NULL, retry_at = NULL
				 WHERE id = ? AND status = 'failed'`,
			)
			.run(id).changes > 0
	);
}

/**
 * Sets whether a step is ticked for the run (`selected`). Used to put a
 * planner's ticks back as the launch found them.
 */
export function setStepSelected(id: string, selected: boolean): void {
	open().prepare("UPDATE steps SET selected = ? WHERE id = ?").run(selected ? 1 : 0, id);
}

/**
 * Reopens a `failed` step whose run the broker may still hold (an unconfirmed
 * launch) because that run reported in: it is `queued` again, and its `started`
 * or `result` callback moves it on as for any run. Returns whether it did.
 */
export function reopenFailedStepForFollow(id: string, at: string): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'queued', queued_at = ?, error = NULL, finished_at = NULL, retry_at = NULL
				 WHERE id = ? AND status = 'failed'`,
			)
			.run(at, id).changes > 0
	);
}

/**
 * Starts an on-demand run (the ▶ button): marks the step `queued` right
 * now regardless of its position in the queue or its previous outcome
 * (pending/done/failed all qualify — this doubles as "rerun this step"),
 * clearing any prior result/error. The dispatch that follows is accepted by
 * the broker and the run begins when the workdir lock is free; the broker's
 * `started` callback then promotes `queued → running` (`promoteQueuedToRunning`),
 * so the timeout clock starts at the real run start just like a sequential
 * step. No-op (returns false) if it's already `running` OR `queued`, so the
 * caller doesn't double-dispatch it — or if it's `waiting` on its manual
 * review, which only Continue may release: a ▶ re-run would otherwise silently
 * discard the gate the operator asked for.
 */
export function startManualRun(stepId: string): boolean {
	const now = new Date().toISOString();
	const changes = open()
		.prepare(
			`UPDATE steps SET status = 'queued', result = NULL, error = NULL, session_id = NULL,
			 queued_at = ?, started_at = NULL, finished_at = NULL, is_manual_run = 1, phase = 'exec', retry_count = 0,
			 last_progress_at = NULL, last_progress_kind = NULL, last_progress_token = NULL,
			 status_manual = 0, status_manual_at = NULL, retry_at = NULL
			 WHERE id = ? AND status NOT IN ('running', 'queued', 'waiting')`,
		)
		.run(now, stepId).changes;
	return changes > 0;
}

/**
 * Aborts a step that is stuck `running` or `queued` (a dispatch whose awb
 * callback never came back, or one still waiting on the workdir lock): marks
 * it `failed` with the given error and a `finished_at`, but PRESERVES
 * `session_id`/`result`/`phase` so the conversation it established is still
 * reachable ("Open conversation") and the operator can inspect what happened.
 * Only acts on a `running` or `queued` step (mirrors `startManualRun`'s guard);
 * returns whether a row was changed. The operator can then re-run the step
 * via the ▶ button (`startManualRun`), which reconciles the workflow back out
 * of `failed` once it passes. Also makes the result callback path ignore any
 * late awb callback for this step (see the `status` guard in `onStepResult`).
 */
export function failRunningStep(stepId: string, error: string): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'failed', error = ?, finished_at = ?, interrupted = ?
				 WHERE id = ? AND status IN ('running', 'queued')`,
			)
			.run(redactSecrets(error), new Date().toISOString(), error === "aborted" ? 1 : 0, stepId).changes > 0
	);
}

/**
 * Reads and clears the "interrupted by the operator" marker set by
 * `failRunningStep(..., "aborted")`. Called once per exec dispatch, so the
 * ABORT_NOTE reaches exactly the first attempt after an abort — whether that is
 * a ▶ re-run, a Restart or a retry — and never a later one.
 */
/**
 * Re-arms the "interrupted by the operator" note a dispatch took
 * (`takeStepInterrupted`) when its run never started (quota-preflight.ts).
 */
export function setStepInterrupted(stepId: string, value: boolean): void {
	open().prepare("UPDATE steps SET interrupted = ? WHERE id = ?").run(value ? 1 : 0, stepId);
}

export function takeStepInterrupted(stepId: string): boolean {
	const row = open().prepare("SELECT interrupted FROM steps WHERE id = ?").get(stepId) as { interrupted?: number } | undefined;
	if (!row || Number(row.interrupted ?? 0) !== 1) return false;
	open().prepare("UPDATE steps SET interrupted = 0 WHERE id = ?").run(stepId);
	return true;
}

/**
 * The other half of Abort, for a step held at its manual-review gate: the human
 * read the result and it's wrong, so instead of releasing the step it's recorded
 * `failed` with the given error. Nothing was in flight — the run finished, which
 * is why the step is holding at all — so unlike `failRunningStep` there's no
 * callback to fence off; the point here is purely that the operator's verdict is
 * written down. `result`, `session_id` and `phase` are preserved for the same
 * reason as there: the rejected work is still worth reading and the conversation
 * it established is still worth talking to. Only acts on a `waiting` step (a
 * stale button click on a step the operator already continued must change
 * nothing); returns whether a row was changed.
 */
export function rejectWaitingStep(stepId: string, error: string): boolean {
	return (
		open()
			.prepare(
				`UPDATE steps SET status = 'failed', error = ?, finished_at = ?
				 WHERE id = ? AND status = 'waiting'`,
			)
			.run(error, new Date().toISOString(), stepId).changes > 0
	);
}

/**
 * Forces a step's status by hand, and records that a human did it.
 *
 * This is the correction path for the case the engine can't see: the agent
 * really did the work, but the run was cut short (out of tokens) or its result
 * callback never landed, so the step — and with it the whole workflow — reads
 * `failed`. Nothing about the run is invented: the stored result/session/
 * retry-count are all left exactly as they are, so the transcript still tells
 * the true story. Only the verdict changes, and it's stamped as a human's.
 *
 * The `finished_at` bookkeeping follows the status so the derived views stay
 * honest: settling a step stamps a finish time (keeping any earlier one — the
 * run really did end then), while putting it back to `pending` clears the
 * finish time, because a step that is going to run again has not finished. A
 * step forced to `done` also drops its `error`: keeping a red error body under a
 * green badge is the contradiction this feature exists to remove — and it leaves
 * the run selection exactly as a step that finished on its own does
 * (`DESELECT_IF_STATUS_DONE`), because "this step is done" means the same thing
 * however it was decided. A `failed`
 * override with no error of its own gets one that says who set it, so the UI is
 * never blank about why.
 *
 * Deliberately NOT guarded on the current status — unlike every other setter
 * here, an override is the operator overruling the engine, and the caller
 * (`overrideStepStatus` in workflow.ts) is what enforces the one state it must
 * not touch: a step with a job actually in flight. Returns whether a row changed.
 */
export function overrideStepStatus(id: string, status: OverridableStepStatus): boolean {
	const now = new Date().toISOString();
	return atomically(() => {
		const changed =
			open()
				.prepare(
					`UPDATE steps SET status = ?,
					 finished_at = CASE WHEN ? = 'pending' THEN NULL ELSE COALESCE(finished_at, ?) END,
					 error = CASE WHEN ? = 'done' THEN NULL
					              WHEN ? = 'pending' THEN NULL
					              ELSE COALESCE(error, 'Marked failed manually.') END,
					 status_manual = 1, status_manual_at = ?, retry_at = NULL,
					 ${DESELECT_IF_STATUS_DONE}
					 WHERE id = ?`,
				)
				.run(status, status, now, status, status, now, status, id).changes > 0;
		// A step set back to pending for a new attempt ends the run record of the attempt before, as the other resets do.
		if (changed && status === "pending") open().prepare("UPDATE steps SET run_record = NULL WHERE id = ?").run(id);
		return changed;
	});
}

/** Why a step showed up in the timeout sweep: no sign of activity, the absolute ceiling, or a queue wait that never started. */
export type TimeoutReason = "idle" | "hard" | "queued";

export interface TimeoutCandidate {
	stepId: string;
	workflowId: string;
	reason: TimeoutReason;
}

/**
 * Phase 1 of the stale sweep: lists the steps that MIGHT have to time out. It
 * only reads — nothing is failed here, because the decision needs a fresh
 * filesystem probe the DB can't do (see `expireStale` in workflow.ts, which
 * re-probes each candidate and drops the ones whose agent is demonstrably still
 * working). That split is the whole point of the change: the old version failed
 * every step past a wall clock in the same statement, which is what killed long
 * but healthy runs.
 *
 * Three clocks:
 * - `idle` — a `running` step whose last observed progress (or, until the first
 *   probe lands, its run start) is older than `idleTimeoutMs`.
 * - `hard` — a `running` step older than `hardTimeoutMs` since `started_at`,
 *   however active it looks. Takes precedence over `idle` when both apply.
 * - `queued` — unchanged: a step still waiting on the workdir lock past
 *   `queuedTimeoutMs` (a dead broker that never sent `started`). `queued_at`
 *   being null for non-queued steps keeps them out of that arm.
 */
export function findTimeoutCandidates(limits: {
	idleTimeoutMs: number;
	hardTimeoutMs: number;
	queuedTimeoutMs: number;
}): TimeoutCandidate[] {
	const now = Date.now();
	const idleCutoff = new Date(now - limits.idleTimeoutMs).toISOString();
	const hardCutoff = new Date(now - limits.hardTimeoutMs).toISOString();
	const queuedCutoff = new Date(now - limits.queuedTimeoutMs).toISOString();
	const rows = open()
		.prepare(
			`SELECT id, workflow_id,
			        CASE WHEN status = 'queued' THEN 'queued'
			             WHEN started_at < ? THEN 'hard'
			             ELSE 'idle' END AS reason
			 FROM steps
			 WHERE (status = 'running' AND (COALESCE(last_progress_at, started_at) < ? OR started_at < ?))
			    OR (status = 'queued' AND queued_at < ?)`,
		)
		.all(hardCutoff, idleCutoff, hardCutoff, queuedCutoff) as Record<string, unknown>[];
	return rows.map((r) => ({
		stepId: String(r.id),
		workflowId: String(r.workflow_id),
		reason: String(r.reason) as TimeoutReason,
	}));
}

/**
 * Phase 2: actually fails a step the sweep decided is stuck, with a message
 * that says WHY (idle for how long, since which signal — or the hard cap). Same
 * shape as `failRunningStep`, kept separate so a timeout reads differently from
 * an operator abort in the logs and the UI. Only acts on a step still
 * `running`/`queued`, so a run that answered while we were probing wins.
 */
export function failTimedOutStep(stepId: string, error: string): boolean {
	return failRunningStep(stepId, error);
}

/**
 * Records which steps a run should dispatch. An empty selection means "run
 * nothing" — every step is flagged UNSELECTED, so the sequential engine
 * (`nextPendingStep` only returns a selected step) dispatches nothing at all.
 * Otherwise only the listed steps are selected and the rest are skipped. Ids
 * that don't belong to the workflow are ignored.
 *
 * The one exception is the hub-owned context step. The UI sends an explicit id
 * list built from the step checkboxes, and that list can never contain the
 * context step (it isn't offered as a checkbox), so the plain CASE would
 * deselect it — and `nextPendingStep` only ever returns a SELECTED step, so the
 * workflow would then run perfectly with its background silently missing. That's
 * the worst failure this feature could have, so the kind is forced selected here
 * rather than trusted to every caller. Only in the non-empty branch: "select
 * nothing" still means nothing runs, context included.
 *
 * Note this only governs runs that actually call this function (Start/Resume/
 * Restart). Brand-new steps still default to `selected = 1` at the column
 * level (see `insertStep`/the `selected` column default), so existing
 * workflows nobody has touched with this feature keep running exactly as
 * before.
 */
export interface SetStepSelectionOptions {
	/**
	 * When false, pending/failed steps that are already selected stay selected
	 * even if omitted from `stepIds` — poll sync is expand-only. Explicit
	 * checkbox toggles pass true (default) and may deselect.
	 */
	allowShrink?: boolean;
}

export function setStepSelection(
	workflowId: string,
	stepIds: string[],
	options: SetStepSelectionOptions = {},
): void {
	const database = open();
	const allowShrink = options.allowShrink !== false;

	if (stepIds.length === 0) {
		if (!allowShrink) return;
		database.prepare("UPDATE steps SET selected = 0 WHERE workflow_id = ?").run(workflowId);
		return;
	}

	let ids = stepIds;
	if (!allowShrink) {
		const keepSelected = listSteps(workflowId)
			.filter((s) => (s.status === "pending" || s.status === "failed") && s.selected)
			.map((s) => s.id);
		ids = [...new Set([...stepIds, ...keepSelected])];
	}

	const placeholders = ids.map(() => "?").join(", ");
	database
		.prepare(
			`UPDATE steps SET selected = CASE WHEN id IN (${placeholders}) OR kind = 'context' THEN 1 ELSE 0 END WHERE workflow_id = ?`,
		)
		.run(...ids, workflowId);
}

/**
 * Resets the workflow's *selected* steps back to pending, wiping prior results
 * — used by restart. Only selected steps are touched, so restarting with a
 * subset chosen leaves the unselected steps' results intact and re-runs just
 * the chosen ones. With nothing selected (see `setStepSelection`), no step is
 * selected, so this resets nothing at all.
 *
 * The context step rides along because `setStepSelection` always selects it
 * (unless the selection is empty), and that pairing is deliberate: a restart
 * also resets `context_injected` and drops the session, so a context step left
 * `done` from the OLD conversation would mean nothing ever re-primes the NEW
 * one — and the legacy prepend, which used to cover that, is now disabled for
 * workflows that have a context step. Selected-and-reset is what keeps the two
 * halves of a restart in agreement.
 */
export function resetSteps(workflowId: string): void {
	open()
		.prepare(
			`UPDATE steps SET status = 'pending', result = NULL, error = NULL, session_id = NULL,
			 started_at = NULL, finished_at = NULL, is_manual_run = 0, phase = 'exec', retry_count = 0,
			 last_progress_at = NULL, last_progress_kind = NULL, last_progress_token = NULL,
			 status_manual = 0, status_manual_at = NULL, retry_at = NULL, recovery_count = 0, run_record = NULL,
			 failed_attempt = NULL
			 WHERE workflow_id = ? AND selected = 1`,
		)
		.run(workflowId);
}

/**
 * A restart runs every command and standalone step again, so the reports of the
 * previous run no longer describe anything that will happen. Cleared for the
 * whole workflow, not only the selected steps: an unselected step that still
 * carries an old report would otherwise hand the agent a result from before the
 * restart.
 */
export function clearCommandReports(workflowId: string): void {
	open()
		.prepare(
			"UPDATE steps SET pending_report = NULL, pending_report_delivered = 0 WHERE workflow_id = ? AND kind IN ('command', 'standalone')",
		)
		.run(workflowId);
}

export interface Progress {
	total: number;
	done: number;
	failed: number;
	pct: number;
}

/**
 * Progress over the workflow's REAL work only — every step but the context one
 * (`kind != 'context'`, so a command step counts as the operator's work). The hub-owned
 * context step is plumbing, not a step the operator asked for: counting it would
 * make a 2-step workflow read "0/3", stall the bar at 66% when everything the
 * operator wrote is finished, and put a third step in the completion DM.
 */
export function stepProgress(workflowId: string): Progress {
	const row = open()
		.prepare(
			`SELECT COUNT(*) AS total,
			        SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
			        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
			 FROM steps WHERE workflow_id = ? AND kind != 'context'`,
		)
		.get(workflowId) as Record<string, unknown>;
	const total = Number(row.total ?? 0);
	const done = Number(row.done ?? 0);
	const failed = Number(row.failed ?? 0);
	return { total, done, failed, pct: total === 0 ? 0 : Math.round((done / total) * 100) };
}

/** One workflow's status beside what its steps add up to (see `listStepTallies`). */
export interface StepTally {
	workflowId: string;
	status: WorkflowStatus;
	/** Steps `running`, `queued` or `waiting`, the context step included. */
	inFlight: number;
	/** Steps `pending`, the context step included. */
	pending: number;
	/** The `pending` ones that already consumed a retry (mid-retry-wait). */
	pendingRetry: number;
	/** The same three counts as `stepProgress`: the context step left out. */
	total: number;
	done: number;
	failed: number;
}

/**
 * Every workflow with the counts of its steps, in one query. For the status heal
 * (workflow.ts `healSettledStatuses`), which runs on every workflow GET: loading
 * each workflow's steps, with their descriptions and results, only to count
 * their statuses cost hundreds of milliseconds once there were thousands.
 */
export function listStepTallies(): StepTally[] {
	const rows = open()
		.prepare(
			`SELECT w.id, w.status,
			        COALESCE(SUM(s.status IN ('running', 'queued', 'waiting')), 0) AS in_flight,
			        COALESCE(SUM(s.status = 'pending'), 0) AS pending,
			        COALESCE(SUM(s.status = 'pending' AND s.retry_count > 0), 0) AS pending_retry,
			        COALESCE(SUM(s.kind != 'context'), 0) AS total,
			        COALESCE(SUM(s.kind != 'context' AND s.status = 'done'), 0) AS done,
			        COALESCE(SUM(s.kind != 'context' AND s.status = 'failed'), 0) AS failed
			 FROM workflows w LEFT JOIN steps s ON s.workflow_id = w.id
			 GROUP BY w.id
			 ORDER BY w.created_at DESC, w.rowid DESC`,
		)
		.all() as Record<string, unknown>[];
	return rows.map((r) => ({
		workflowId: String(r.id),
		status: String(r.status) as WorkflowStatus,
		inFlight: Number(r.in_flight),
		pending: Number(r.pending),
		pendingRetry: Number(r.pending_retry),
		total: Number(r.total),
		done: Number(r.done),
		failed: Number(r.failed),
	}));
}

// --- Templates --------------------------------------------------------
//
// A template is a saved (name, tags, ordered step list) triple that seeds the
// same fields as the workflow "+ Add step" form, so a user doesn't have to
// re-type the same steps for every new workflow. Templates never execute —
// no status, no dispatch, no awb hook — so the whole step list is stored as
// one JSON column rather than a child table like `steps`.

function normalizeTemplateTags(tags: unknown): string[] {
	if (!Array.isArray(tags)) return [];
	return tags.map((t) => String(t).trim()).filter((t) => t !== "");
}

/** Command-step inputs as stored: a plain object of strings. Anything else is an empty map, never an error here — the step's inputs are checked against the pipeline when the step is added (see `addStep`). */
function normalizeStepInputs(value: unknown): Record<string, string> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]));
}

/**
 * A stored Failure recovery budget: an integer ≥ 0, with 1 (the step default)
 * for anything absent or unreadable. Used by templates and bundles, which read
 * foreign data and coerce rather than refuse (the API routes validate strictly).
 */
export function normalizeMaxRecoveries(value: unknown): number {
	if (value === undefined || value === null || value === "") return 1;
	const n = Math.floor(Number(value));
	return Number.isFinite(n) ? Math.max(0, n) : 1;
}

/**
 * Refuses a step list with a step of an unknown kind. Every way IN to the
 * templates table calls it; the way out (`rowToTemplate`) does not, because one
 * bad row must not take the whole list down with it.
 */
function assertTemplateStepKinds(steps: unknown, template?: string): void {
	if (!Array.isArray(steps)) return;
	steps.forEach((step, index) => {
		const kind = (step as { kind?: unknown } | null | undefined)?.kind;
		if (kind === undefined || kind === null || isStepKind(kind)) return;
		throw new TemplateStepError(`${template ? `template "${template}", ` : ""}step ${index + 1}: ${unknownStepKind(kind)}`);
	});
}

function normalizeTemplateSteps(steps: unknown): TemplateStep[] {
	if (!Array.isArray(steps)) return [];
	return steps
		.map((s) => {
			const obj = (s ?? {}) as Record<string, unknown>;
			const description = typeof obj.description === "string" ? obj.description.trim() : "";
			const acceptanceCriteria =
				typeof obj.acceptanceCriteria === "string" && obj.acceptanceCriteria.trim() !== ""
					? obj.acceptanceCriteria.trim()
					: null;
			// Opt-in, exactly like `insertStep`: a template stored before this field
			// existed (or one that simply doesn't want the gate) reads as false.
			const manualReview = obj.manualReview === true;
			// Opt-out, exactly like `insertStep`: a template stored before this field
			// existed keeps delegating to a subagent, which is what it used to do.
			const useSubagent = obj.useSubagent !== false;
			const maxRetries = Math.max(0, Math.floor(Number(obj.maxRetries ?? 0)) || 0);
			const retryIntervalSeconds = Math.max(0, Math.floor(Number(obj.retryIntervalSeconds ?? 0)) || 0);
			// Failure recovery, with the step defaults when a template (or a bundle)
			// from before it existed omits them: off, and a budget of one.
			const recoverOnFailure = obj.recoverOnFailure === true;
			const maxRecoveries = normalizeMaxRecoveries(obj.maxRecoveries);
			const notes = normalizeTemplateStepNotes(obj.notes);
			// A template step is an agent step unless it says otherwise. Only a
			// command step keeps a pipeline and inputs, and only a standalone step its
			// own settings; for any other kind they are dropped so a stale field can
			// never seed a step that does not use it. A kind this hub does not know is
			// only ever read back (`assertTemplateStepKinds` refuses to store one), and
			// is kept as it is, so that using the template fails and says why.
			const kind: StepKind = typeof obj.kind === "string" ? (obj.kind as StepKind) : "task";
			// A command step has no agent, so it never carries the agent defaults
			// (see insertStep): the template stores the shape the step will have.
			const pipelineId =
				kind === "command" && typeof obj.pipelineId === "string" && obj.pipelineId.trim() !== ""
					? obj.pipelineId.trim()
					: null;
			const pipelineInputs =
				kind === "command" && pipelineId !== null ? normalizeStepInputs(obj.pipelineInputs) : null;
			const branchTask = (value: unknown): string | null =>
				kind === "command" && typeof value === "string" && value.trim() !== "" ? value.trim() : null;
			const onSuccessTask = branchTask(obj.onSuccessTask);
			const onFailureTask = branchTask(obj.onFailureTask);
			const setting = (value: unknown): string | null => (typeof value === "string" ? value.trim() || null : null);
			return {
				description,
				kind,
				pipelineId,
				pipelineInputs,
				// Only present when set, so a template without branch agents keeps its exact old shape.
				...(onSuccessTask ? { onSuccessTask } : {}),
				...(onFailureTask ? { onFailureTask } : {}),
				...(kind === "standalone"
					? {
							standaloneRunner: setting(obj.standaloneRunner),
							standaloneModel: setting(obj.standaloneModel),
							standalonePermissionMode: setting(obj.standalonePermissionMode),
							standaloneSandbox: setting(obj.standaloneSandbox),
							standaloneEffort: setting(obj.standaloneEffort),
						}
					: {}),
				acceptanceCriteria: kind === "command" ? null : acceptanceCriteria,
				manualReview,
				useSubagent: kind === "task" ? useSubagent : false,
				maxRetries,
				retryIntervalSeconds,
				recoverOnFailure,
				maxRecoveries,
				...(notes.length > 0 ? { notes } : {}),
			};
		})
		// A command step may leave its description empty: the step gets a generated
		// one when it is seeded. It is kept either way, so a command step with no
		// pipeline fails the seed with a message rather than vanishing from it.
		.filter((s) => s.description !== "" || s.kind === "command");
}

function normalizeTemplateTcpIds(tcpIds: unknown): string[] {
	if (!Array.isArray(tcpIds)) return [];
	return [...new Set(tcpIds.map((id) => String(id).trim()).filter((id) => id !== ""))];
}

function readTemplateTcpSelections(row: Record<string, unknown>): TcpSelection[] {
	try {
		const parsed = JSON.parse(String(row.tcp_selections ?? row.mtp_selections ?? "[]"));
		const selections = normalizeTcpSelections(parsed);
		if (selections.length > 0) return selections;
	} catch {
		// fall through to legacy tcp_ids
	}
	let legacyIds: string[] = [];
	try {
		const parsed = JSON.parse(String(row.tcp_ids ?? row.mtp_ids ?? "[]"));
		if (Array.isArray(parsed)) legacyIds = normalizeTemplateTcpIds(parsed);
	} catch {
		// tolerate malformed data
	}
	return tcpIdsToSelections(legacyIds);
}

function rowToTemplate(row: Record<string, unknown>): Template {
	let tags: string[] = [];
	try {
		const parsed = JSON.parse(String(row.tags ?? "[]"));
		if (Array.isArray(parsed)) tags = parsed.map((t) => String(t));
	} catch {
		// Tolerate malformed/legacy data rather than blow up the whole list.
	}
	let steps: TemplateStep[] = [];
	try {
		const parsed = JSON.parse(String(row.steps ?? "[]"));
		if (Array.isArray(parsed)) steps = normalizeTemplateSteps(parsed);
	} catch {
		// Tolerate malformed/legacy data rather than blow up the whole list.
	}
	let tcpSelections = readTemplateTcpSelections(row);
	let resourceSelections: ResourceSelection[] = [];
	try {
		resourceSelections = normalizeResourceSelections(JSON.parse(String(row.resource_selections ?? "[]")));
	} catch {
		// Tolerate malformed/legacy data rather than blow up the whole list.
	}
	return {
		id: String(row.id),
		name: String(row.name),
		tags,
		steps,
		tcpIds: selectionsToTcpIds(tcpSelections),
		tcpSelections,
		resourceSelections,
		origin: row.origin === "server" ? "server" : "local",
		syncSource: typeof row.sync_source === "string" && row.sync_source !== "" ? String(row.sync_source) : null,
		syncedAt: row.synced_at == null || row.synced_at === "" ? null : String(row.synced_at),
		revoked: row.revoked === 1 || row.revoked === true,
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

export function insertTemplate(input: {
	name: string;
	tags?: unknown;
	steps?: unknown;
	tcpIds?: unknown;
	tcpSelections?: unknown;
	resourceSelections?: unknown;
}): Template {
	assertTemplateStepKinds(input.steps);
	const now = new Date().toISOString();
	const tcpSelections =
		input.tcpSelections !== undefined
			? normalizeTcpSelections(input.tcpSelections)
			: tcpIdsToSelections(normalizeTemplateTcpIds(input.tcpIds));
	const template: Template = {
		id: crypto.randomUUID(),
		name: input.name,
		tags: normalizeTemplateTags(input.tags),
		steps: normalizeTemplateSteps(input.steps),
		tcpIds: selectionsToTcpIds(tcpSelections),
		tcpSelections,
		resourceSelections: normalizeResourceSelections(input.resourceSelections),
		origin: "local",
		syncSource: null,
		syncedAt: null,
		revoked: false,
		createdAt: now,
		updatedAt: now,
	};
	open()
		.prepare(
			`INSERT INTO templates (id, name, tags, steps, tcp_ids, tcp_selections, resource_selections, origin, sync_source, synced_at, revoked, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			template.id,
			template.name,
			JSON.stringify(template.tags),
			JSON.stringify(template.steps),
			JSON.stringify(template.tcpIds),
			JSON.stringify(template.tcpSelections),
			JSON.stringify(template.resourceSelections),
			template.origin,
			template.syncSource,
			template.syncedAt,
			template.revoked ? 1 : 0,
			template.createdAt,
			template.updatedAt,
		);
	return template;
}

/**
 * Insert or replace a template under the server's id. A later upsert overwrites
 * the copy and keeps origin=server.
 */
export function upsertServerTemplate(
	id: string,
	input: {
		name: string;
		tags?: unknown;
		steps?: unknown;
		tcpIds?: unknown;
		tcpSelections?: unknown;
		resourceSelections?: unknown;
	},
	source: CatalogSyncSource = "catalog",
): Template {
	assertTemplateStepKinds(input.steps);
	const existing = getTemplate(id);
	const now = new Date().toISOString();
	const tcpSelections =
		input.tcpSelections !== undefined
			? normalizeTcpSelections(input.tcpSelections)
			: tcpIdsToSelections(normalizeTemplateTcpIds(input.tcpIds));
	const template: Template = {
		id,
		name: input.name,
		tags: normalizeTemplateTags(input.tags),
		steps: normalizeTemplateSteps(input.steps),
		tcpIds: selectionsToTcpIds(tcpSelections),
		tcpSelections,
		resourceSelections: normalizeResourceSelections(input.resourceSelections),
		origin: "server",
		syncSource: mergeCatalogSyncSources(existing?.syncSource, source),
		syncedAt: now,
		revoked: false,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	};
	open()
		.prepare(
			`INSERT INTO templates (id, name, tags, steps, tcp_ids, tcp_selections, resource_selections, origin, sync_source, synced_at, revoked, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   name = excluded.name,
			   tags = excluded.tags,
			   steps = excluded.steps,
			   tcp_ids = excluded.tcp_ids,
			   tcp_selections = excluded.tcp_selections,
			   resource_selections = excluded.resource_selections,
			   origin = 'server',
			   sync_source = excluded.sync_source,
			   synced_at = excluded.synced_at,
			   revoked = 0,
			   updated_at = excluded.updated_at`,
		)
		.run(
			template.id,
			template.name,
			JSON.stringify(template.tags),
			JSON.stringify(template.steps),
			JSON.stringify(template.tcpIds),
			JSON.stringify(template.tcpSelections),
			JSON.stringify(template.resourceSelections),
			template.origin,
			template.syncSource,
			template.syncedAt,
			0,
			template.createdAt,
			template.updatedAt,
		);
	return getTemplate(id)!;
}

export function getTemplate(id: string): Template | null {
	const row = open().prepare("SELECT * FROM templates WHERE id = ?").get(id);
	return row ? rowToTemplate(row as Record<string, unknown>) : null;
}

export function listTemplates(): Template[] {
	// See listWorkflows: `rowid DESC` keeps same-millisecond rows newest-first.
	const rows = open().prepare("SELECT * FROM templates ORDER BY created_at DESC, rowid DESC").all();
	return (rows as Record<string, unknown>[]).map(rowToTemplate);
}

/** Partial update — only the fields present in `input` are changed. Returns null if the template doesn't exist. */
export function updateTemplate(
	id: string,
	input: {
		name?: string;
		tags?: unknown;
		steps?: unknown;
		tcpIds?: unknown;
		tcpSelections?: unknown;
		resourceSelections?: unknown;
	},
	options: { allowServerManaged?: boolean } = {},
): Template | null {
	const existing = getTemplate(id);
	if (!existing) return null;
	if (existing.origin === "server" && !options.allowServerManaged) {
		throw new TemplateStoreError("server_managed");
	}
	assertTemplateStepKinds(input.steps);
	const name = input.name !== undefined ? input.name : existing.name;
	const tags = input.tags !== undefined ? normalizeTemplateTags(input.tags) : existing.tags;
	const steps = input.steps !== undefined ? normalizeTemplateSteps(input.steps) : existing.steps;
	let tcpSelections = existing.tcpSelections;
	if (input.tcpSelections !== undefined) tcpSelections = normalizeTcpSelections(input.tcpSelections);
	else if (input.tcpIds !== undefined) tcpSelections = tcpIdsToSelections(normalizeTemplateTcpIds(input.tcpIds));
	const tcpIds = selectionsToTcpIds(tcpSelections);
	const resourceSelections =
		input.resourceSelections !== undefined ? normalizeResourceSelections(input.resourceSelections) : existing.resourceSelections;
	const updatedAt = new Date().toISOString();
	open()
		.prepare(
			"UPDATE templates SET name = ?, tags = ?, steps = ?, tcp_ids = ?, tcp_selections = ?, resource_selections = ?, updated_at = ? WHERE id = ?",
		)
		.run(
			name,
			JSON.stringify(tags),
			JSON.stringify(steps),
			JSON.stringify(tcpIds),
			JSON.stringify(tcpSelections),
			JSON.stringify(resourceSelections),
			updatedAt,
			id,
		);
	return { ...existing, name, tags, steps, tcpIds, tcpSelections, resourceSelections, updatedAt };
}

export function deleteTemplate(id: string, options: { allowServerManaged?: boolean } = {}): boolean {
	const existing = getTemplate(id);
	if (!existing) return false;
	if (existing.origin === "server" && !options.allowServerManaged) {
		throw new TemplateStoreError("server_managed");
	}
	return open().prepare("DELETE FROM templates WHERE id = ?").run(id).changes > 0;
}

/**
 * Runs `fn` inside one SQLite transaction: every write it makes lands, or none
 * does. A throw rolls back and is rethrown. SQLite has no nested BEGIN, so a
 * caller that is already inside a transaction must not call this again.
 */
export function withTransaction<T>(fn: () => T): T {
	const database = open();
	database.exec("BEGIN");
	try {
		const result = fn();
		database.exec("COMMIT");
		return result;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/**
 * `withTransaction`, or `fn` inside the transaction already open. For writes
 * that may run from inside another transaction: the Targets wake code writes
 * from the engine's status changes, some of which happen inside
 * `appendAndRun`'s transaction, and SQLite has no nested BEGIN — so the outer
 * one decides, and a throw anywhere rolls the whole of it back.
 */
export function atomically<T>(fn: () => T): T {
	return open().isTransaction ? fn() : withTransaction(fn);
}

// --- Template export / import -----------------------------------------
//
// A template is already pure, portable data: no filesystem paths, no secrets,
// no session/agent ids, no attachments, no foreign keys — and it never
// executes, it only seeds the "+ Add step" form. So moving one between machines
// is moving JSON, with no environment fixup at either end. All this layer adds
// is an envelope and the rules for reading a foreign one back.
//
// The envelope is versioned from the start, mirroring REPORT_SCHEMA_VERSION in
// reporter.ts. The step shape has already grown twice (`manualReview`,
// `useSubagent`) and both times `normalizeTemplateSteps`'s defaults-on-absence
// behaviour absorbed it silently; an explicit version is what makes the growth
// that CAN'T be absorbed cheap to detect, instead of a file from a future hub
// importing as quietly-wrong data.

/** Marks a file as ours, so a stray JSON dropped on the import control is refused rather than half-read. */
export const TEMPLATE_BUNDLE_KIND = "target.templates";

/**
 * Version of the bundle envelope. Bump when a change can NOT be absorbed by the normalizers' defaults.
 *
 * 2 adds `pipelines[]` and a command step's `pipelineRef` (docs/pipelines.md,
 * "Templates"): the pipelines a template uses travel inside the bundle and are
 * resolved by content hash on import. A version 1 file still imports; its
 * `pipelineId` can only be matched on the machine that exported it.
 */
export const TEMPLATE_BUNDLE_SCHEMA_VERSION = 2;

/**
 * A template step as it sits in a bundle: a stored step, except that a command
 * step names its pipeline by `pipelineRef` (a `pipelines[]` entry of the same
 * bundle), not by the local `pipelineId`. A version 1 bundle has only `pipelineId`.
 * Neither key is ever stored: `normalizeTemplateSteps` keeps only the fields it
 * knows, and `pipelineRef` is resolved to a local id before that runs.
 */
export type TemplateBundleStep = Omit<TemplateStep, "pipelineId"> & {
	pipelineId?: string | null;
	pipelineRef?: string;
};

/**
 * A pipeline embedded in a version 2 bundle. The YAML `source` is the pipeline;
 * there is no trust, no hub id and no secret value in it. `ref` is local to the
 * file (`p1`, `p2`, … in order of first use), not a hub id.
 */
export interface TemplateBundlePipeline {
	ref: string;
	name: string;
	tags: string[];
	source: string;
	/** Informational. An import recomputes the hash from `source` and never trusts this value. */
	sourceHash: string;
}

/**
 * One template inside a bundle. Deliberately WITHOUT the id and the
 * created/updated stamps: those describe a row on the machine that exported it,
 * not the template itself. Carrying the id across would let an import collide
 * with (or silently claim to be) an unrelated local template — see
 * `importTemplates`, which mints a fresh one instead.
 */
export interface TemplateBundleEntry {
	name: string;
	tags: string[];
	steps: TemplateBundleStep[];
	tcpIds: string[];
	tcpSelections: TcpSelection[];
	resourceSelections: ResourceSelection[];
}

export interface TemplateBundle {
	kind: typeof TEMPLATE_BUNDLE_KIND;
	schemaVersion: number;
	exportedAt: string;
	templates: TemplateBundleEntry[];
	/** Version 2 only: the pipelines the templates' command steps use, each listed once. */
	pipelines?: TemplateBundlePipeline[];
}

/** Thrown by `parseTemplateBundle`; `code` is the wire error string the route answers with. */
export class TemplateBundleError extends Error {
	readonly code: string;
	constructor(code: string) {
		super(code);
		this.name = "TemplateBundleError";
		this.code = code;
	}
}

/**
 * Wraps templates in the export envelope, with each command step's local
 * `pipelineId` kept as it is. That id means nothing on another machine, so this
 * is the same-machine envelope only: the export routes use `buildTemplateBundle`
 * (template-bundle.ts), which embeds the pipelines and writes `pipelineRef`.
 */
export function templateBundle(templates: Template[]): TemplateBundle {
	return {
		kind: TEMPLATE_BUNDLE_KIND,
		schemaVersion: TEMPLATE_BUNDLE_SCHEMA_VERSION,
		exportedAt: new Date().toISOString(),
		templates: templates.map((t) => ({
			name: t.name,
			tags: t.tags,
			steps: t.steps,
			tcpIds: t.tcpIds,
			tcpSelections: t.tcpSelections,
			resourceSelections: t.resourceSelections,
		})),
	};
}

/**
 * Reads an untrusted bundle into entries ready for `importTemplates`, or throws
 * a `TemplateBundleError` naming what's wrong with it.
 *
 * It does not read `pipelines[]` or `pipelineRef`: those are resolved by
 * `importTemplateBundle` (template-bundle.ts) BEFORE this runs, which rewrites
 * each command step to a local `pipelineId`. So a step reaching this function
 * with no `pipelineId` simply stays unresolved, and the step's `pipelineRef` is
 * dropped by `normalizeTemplateSteps`, which copies only the fields it knows.
 *
 * The canonical shape is the envelope, but a bare array of templates and a bare
 * single template are accepted too — someone hand-editing a file, or pasting
 * one template out of a bundle, shouldn't be told "invalid" for a shape whose
 * meaning is unambiguous. Everything below the entry level goes through
 * `normalizeTemplateTags`/`normalizeTemplateSteps`, the same functions the CRUD
 * already runs on API input: they coerce types, clamp the retry numbers, drop
 * empty-description steps and default the newer flags when a step from an older
 * hub omits them. A second validation layer here would only be a second place
 * for the two to disagree. The same goes for the one thing they refuse, a step
 * of a kind this hub does not know (`TemplateStepError`), which refuses the
 * whole bundle.
 */
export function parseTemplateBundle(input: unknown): TemplateBundleEntry[] {
	if (input === null || typeof input !== "object") throw new TemplateBundleError("invalid_bundle");

	let rawTemplates: unknown;
	if (Array.isArray(input)) {
		// A bare array of templates.
		rawTemplates = input;
	} else if ("templates" in (input as Record<string, unknown>) || "kind" in (input as Record<string, unknown>)) {
		// An envelope — anything claiming to be one is held to all of its rules.
		const envelope = input as Record<string, unknown>;
		if (envelope.kind !== TEMPLATE_BUNDLE_KIND) throw new TemplateBundleError("unknown_kind");
		// Absent reads as "version 1": the field is required going forward, but a
		// file that predates nothing at all can only be the first version.
		const version = envelope.schemaVersion === undefined ? TEMPLATE_BUNDLE_SCHEMA_VERSION : envelope.schemaVersion;
		if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
			throw new TemplateBundleError("invalid_bundle");
		}
		// Only a NEWER version is refused. An older one is exactly the case the
		// normalizers already handle, so it stays importable.
		if (version > TEMPLATE_BUNDLE_SCHEMA_VERSION) throw new TemplateBundleError("unsupported_schema_version");
		if (!Array.isArray(envelope.templates)) throw new TemplateBundleError("invalid_bundle");
		rawTemplates = envelope.templates;
	} else {
		// A bare single template.
		rawTemplates = [input];
	}

	const entries: TemplateBundleEntry[] = [];
	for (const raw of rawTemplates as unknown[]) {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new TemplateBundleError("invalid_bundle");
		const obj = raw as Record<string, unknown>;
		const name = typeof obj.name === "string" ? obj.name.trim() : "";
		// A nameless template is unusable — it would land in the list as a blank
		// row nobody can identify — and it's the clearest sign the file isn't one
		// of ours, so it fails the whole import rather than being skipped quietly.
		if (name === "") throw new TemplateBundleError("invalid_bundle");
		assertTemplateStepKinds(obj.steps, name);
		entries.push({
			name,
			tags: normalizeTemplateTags(obj.tags),
			steps: normalizeTemplateSteps(obj.steps),
			tcpSelections:
				obj.tcpSelections !== undefined
					? normalizeTcpSelections(obj.tcpSelections)
					: obj.mtpSelections !== undefined
						? normalizeTcpSelections(obj.mtpSelections)
						: tcpIdsToSelections(normalizeTemplateTcpIds(obj.tcpIds ?? obj.mtpIds)),
			tcpIds: selectionsToTcpIds(
				obj.tcpSelections !== undefined
					? normalizeTcpSelections(obj.tcpSelections)
					: obj.mtpSelections !== undefined
						? normalizeTcpSelections(obj.mtpSelections)
						: tcpIdsToSelections(normalizeTemplateTcpIds(obj.tcpIds ?? obj.mtpIds)),
			),
			// Absent in every bundle exported before RCI existed, which reads as
			// "this template attaches no resources" — the same defaults-on-absence rule
			// the step normalizers rely on, so old bundles stay importable.
			// `skillSelections` is the same field under the name RCI shipped with
			// before it grew past skills.
			resourceSelections: normalizeResourceSelections(obj.resourceSelections ?? obj.skillSelections),
		});
	}
	if (entries.length === 0) throw new TemplateBundleError("empty_bundle");
	return entries;
}

/**
 * The prefix a copy of something is proposed under ("Clone - release
 * checklist"). It lives here rather than in workflow.ts (whose `cloneName`
 * still owns the workflow half of it) because template import needs the same
 * convention: one prefix for "this is a copy of that", not two.
 */
export const CLONE_NAME_PREFIX = "Clone - ";

/**
 * A name that isn't already `taken`. An import of a template whose name is free
 * keeps it — that's the common case, importing onto a machine that has never
 * seen it — and only a genuine collision is disambiguated, with the same
 * "Clone - " prefix the workflow clone uses. The numeric suffix is for the
 * third copy onwards, where the prefix alone would collide again.
 */
function uniqueTemplateName(name: string, taken: Set<string>): string {
	if (!taken.has(name)) return name;
	const cloned = `${CLONE_NAME_PREFIX}${name}`;
	if (!taken.has(cloned)) return cloned;
	for (let n = 2; ; n += 1) {
		const candidate = `${cloned} (${n})`;
		if (!taken.has(candidate)) return candidate;
	}
}

/**
 * Stores parsed bundle entries as new templates, newest last, and returns them.
 *
 * Every one gets a fresh id from `insertTemplate` — an import is a copy, never
 * a restore over the top of an existing row, so it can't overwrite or shadow a
 * local template that happens to share the exported one's id.
 */
export function importTemplates(entries: TemplateBundleEntry[]): Template[] {
	// Seeded once and grown as we go, so two same-named templates inside ONE
	// bundle disambiguate against each other too, not just against the DB.
	const taken = new Set(listTemplates().map((t) => t.name));
	const created: Template[] = [];
	for (const entry of entries) {
		const name = uniqueTemplateName(entry.name, taken);
		taken.add(name);
		created.push(
			insertTemplate({
				name,
				tags: entry.tags,
				steps: entry.steps,
				tcpSelections: entry.tcpSelections,
				resourceSelections: entry.resourceSelections,
			}),
		);
	}
	return created;
}

// --- Settings ---------------------------------------------------------
//
// Hub-wide preferences, stored as one JSON blob per key in `settings` (same
// "the whole shape is one column" approach as a template's step list — these
// are read and written whole, never queried by field). Only the notification
// preferences and the keyboard-shortcut bindings live here so far; a future
// setting adds a key, not a table.

/** The single `settings` row the notification preferences live in. */
const NOTIFICATION_SETTINGS_KEY = "notifications";

/** The single `settings` row the keyboard-shortcut bindings live in. */
const SHORTCUT_SETTINGS_KEY = "shortcuts";

/**
 * Per-channel delivery config, keyed by channel id.
 *
 * Slack is the only channel that's been specified (the user asked for four ways
 * to receive notifications but only described this one), so the rest are
 * deliberately absent rather than invented with made-up fields. Adding one is a
 * new key here plus its normalisation below.
 */
export interface NotificationChannels {
	slack: { username: string };
}

export interface NotificationSettings {
	/** Master switch: false means the user wants no notifications at all. */
	enabled: boolean;
	channels: NotificationChannels;
	/** Null until the settings have been saved at least once. */
	updatedAt: string | null;
}

/** What a hub with no saved preferences reports: notifications off, nothing configured. */
export function defaultNotificationSettings(): NotificationSettings {
	return { enabled: false, channels: { slack: { username: "" } }, updatedAt: null };
}

/**
 * Coerces whatever a client sent into the channel shape, trimming each value.
 * An absent/malformed channel becomes its empty config rather than an error —
 * the "is this enough to enable notifications?" judgement belongs to the route
 * (see server.ts), not to storage.
 */
export function normalizeNotificationChannels(channels: unknown): NotificationChannels {
	const obj = (channels ?? {}) as Record<string, unknown>;
	const slack = (obj.slack ?? {}) as Record<string, unknown>;
	return { slack: { username: typeof slack.username === "string" ? slack.username.trim() : "" } };
}

export function getNotificationSettings(): NotificationSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(NOTIFICATION_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultNotificationSettings();
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return {
			enabled: parsed.enabled === true,
			channels: normalizeNotificationChannels(parsed.channels),
			updatedAt: row.updated_at == null ? null : String(row.updated_at),
		};
	} catch {
		// Tolerate malformed/legacy data rather than break the settings page
		// (same rationale as rowToTemplate).
		return defaultNotificationSettings();
	}
}

/** Replaces the stored preferences wholesale and returns what was written. */
export function saveNotificationSettings(input: { enabled: boolean; channels: NotificationChannels }): NotificationSettings {
	const settings: NotificationSettings = {
		enabled: input.enabled,
		channels: normalizeNotificationChannels(input.channels),
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(
			NOTIFICATION_SETTINGS_KEY,
			JSON.stringify({ enabled: settings.enabled, channels: settings.channels }),
			settings.updatedAt,
		);
	return settings;
}

// --- Keyboard shortcut bindings -----------------------------------------
//
// The five hub shortcuts (focus the first workflow, toggle dictation, open the
// create-workflow modal, press a held step's Continue button, press the open
// workflow's Start button) are configurable from the Settings view: the
// operator picks the letter each one fires on. The
// modifier is still Alt or Shift (the hook honours either, never both — see
// useKeyboardShortcuts), so only the key is stored, one per action. Stored the
// same way as the notification preferences: one JSON blob in the `settings`
// table.

/** The actions a shortcut can be bound to — the five the hub ships with. */
export type ShortcutAction =
	| "focusWorkflow"
	| "toggleDictation"
	| "createWorkflow"
	| "continueStep"
	| "startWorkflow";

/** A single binding: which letter fires the action (lowercased on the way in). */
export interface ShortcutBinding {
	key: string;
}

export interface ShortcutSettings {
	/** Master switch: false means the hub ignores keyboard shortcuts entirely. */
	enabled: boolean;
	bindings: Record<ShortcutAction, ShortcutBinding>;
	/** Null until the bindings have been saved at least once. */
	updatedAt: string | null;
}

/**
 * The defaults the hub ships with: shortcuts on, W/R/N — C for the
 * manual-review Continue, and S for the workflow's Start button.
 */
export function defaultShortcutSettings(): ShortcutSettings {
	return {
		enabled: true,
		bindings: {
			focusWorkflow: { key: "w" },
			toggleDictation: { key: "r" },
			createWorkflow: { key: "n" },
			continueStep: { key: "c" },
			startWorkflow: { key: "s" },
		},
		updatedAt: null,
	};
}

const SHORTCUT_KEYS: readonly ShortcutAction[] = [
	"focusWorkflow",
	"toggleDictation",
	"createWorkflow",
	"continueStep",
	"startWorkflow",
];

/**
 * Coerces a single binding a client sent: a single a–z letter, lowercased.
 * Anything else (a number, punctuation, a multi-char string, the wrong type)
 * falls back to that action's default key rather than throwing — the route
 * decides whether a full binding set is valid (e.g. no two actions on the same
 * key), storage just keeps the shape sane.
 */
function normalizeShortcutBinding(action: ShortcutAction, raw: unknown): ShortcutBinding {
	if (typeof raw === "string" && /^[a-z]$/.test(raw)) return { key: raw };
	if (typeof raw === "object" && raw !== null && typeof (raw as Record<string, unknown>).key === "string") {
		const key = ((raw as Record<string, unknown>).key as string).trim().toLowerCase();
		if (/^[a-z]$/.test(key)) return { key };
	}
	return { key: defaultShortcutSettings().bindings[action].key };
}

/**
 * Coerces a whole binding set into shape, falling back per action as above.
 * Absent actions keep their default key, so a client that only sends one
 * binding can't silently blank the others — which is also what makes adding an
 * action (continueStep, then startWorkflow) safe for a hub whose stored blob
 * predates it: the new action reads back on its default key.
 */
export function normalizeShortcutBindings(bindings: unknown): Record<ShortcutAction, ShortcutBinding> {
	const obj = (bindings ?? {}) as Record<string, unknown>;
	const out = {} as Record<ShortcutAction, ShortcutBinding>;
	for (const action of SHORTCUT_KEYS) {
		out[action] = normalizeShortcutBinding(action, obj[action]);
	}
	return out;
}

export function getShortcutSettings(): ShortcutSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(SHORTCUT_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultShortcutSettings();
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return {
			// Legacy blobs predating the master switch lack `enabled` — keep
			// shortcuts on so existing operators are not silently disabled.
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
			bindings: normalizeShortcutBindings(parsed.bindings),
			updatedAt: row.updated_at == null ? null : String(row.updated_at),
		};
	} catch {
		// Tolerate malformed/legacy data rather than break the settings page
		// (same rationale as getNotificationSettings).
		return defaultShortcutSettings();
	}
}

/** Replaces the stored preferences wholesale and returns what was written. */
export function saveShortcutSettings(input: {
	/** Omit to keep whatever is already stored (fresh hubs default to true). */
	enabled?: boolean;
	bindings: Record<ShortcutAction, ShortcutBinding>;
}): ShortcutSettings {
	const previous = getShortcutSettings();
	const settings: ShortcutSettings = {
		enabled: typeof input.enabled === "boolean" ? input.enabled : previous.enabled,
		bindings: normalizeShortcutBindings(input.bindings),
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(
			SHORTCUT_SETTINGS_KEY,
			JSON.stringify({ enabled: settings.enabled, bindings: settings.bindings }),
			settings.updatedAt,
		);
	return settings;
}

// --- Activity reporting (report server) ---------------------------------
//
// The ingest URL, bearer token and related knobs used to live only in `.env`.
// They're editable from the Settings view now and stored here; until the
// operator saves at least once, loadReportConfig() still reads the `.env`
// (see config.ts).

/** The single `settings` row the activity-reporting preferences live in. */
const REPORT_SETTINGS_KEY = "report";

export interface ReportSettings {
	/** Explicit off switch; reporting is only active when this is true AND url is set. */
	enabled: boolean;
	/** Ingest endpoint; empty means disabled. */
	url: string;
	/** Bearer token for the ingest endpoint (never returned by the public API). */
	token: string;
	/** Flush cadence in ms. */
	intervalMs: number;
	includeConversations: ConversationReportMode;
	/** Null until saved at least once from Settings (`.env` still applies until then). */
	updatedAt: string | null;
}

/** What GET /api/settings/report returns — no secret crosses the wire. */
export interface PublicReportSettings {
	enabled: boolean;
	url: string;
	tokenConfigured: boolean;
	intervalMs: number;
	includeConversations: ConversationReportMode;
	updatedAt: string | null;
	/** True while behaviour is still driven by `.env` because nothing was saved here yet. */
	envConfigured: boolean;
}

const DEFAULT_REPORT_INTERVAL_MS = 30_000;
const MIN_REPORT_INTERVAL_MS = 1_000;

export function defaultReportSettings(): ReportSettings {
	return {
		enabled: false,
		url: "",
		token: "",
		intervalMs: DEFAULT_REPORT_INTERVAL_MS,
		includeConversations: "digest",
		updatedAt: null,
	};
}

function normalizeConversationReportMode(raw: unknown): ConversationReportMode {
	if (raw === "off" || raw === "full") return raw;
	return "digest";
}

function normalizeReportIntervalMs(raw: unknown): number {
	const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
	if (!Number.isFinite(n)) return DEFAULT_REPORT_INTERVAL_MS;
	return Math.max(MIN_REPORT_INTERVAL_MS, n);
}

export function getReportSettings(): ReportSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(REPORT_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultReportSettings();
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return {
			enabled: parsed.enabled === true,
			url: typeof parsed.url === "string" ? parsed.url.trim() : "",
			token: typeof parsed.token === "string" ? parsed.token.trim() : "",
			intervalMs: normalizeReportIntervalMs(parsed.intervalMs),
			includeConversations: normalizeConversationReportMode(parsed.includeConversations),
			updatedAt: row.updated_at == null ? null : String(row.updated_at),
		};
	} catch {
		return defaultReportSettings();
	}
}

export function toPublicReportSettings(stored: ReportSettings, envConfigured: boolean): PublicReportSettings {
	return {
		enabled: stored.enabled,
		url: stored.url,
		tokenConfigured: stored.token.length > 0,
		intervalMs: stored.intervalMs,
		includeConversations: stored.includeConversations,
		updatedAt: stored.updatedAt,
		envConfigured,
	};
}

/** Replaces the stored preferences wholesale and returns what was written. */
export function saveReportSettings(input: {
	enabled: boolean;
	url: string;
	token: string;
	intervalMs: number;
	includeConversations: ConversationReportMode;
}): ReportSettings {
	const settings: ReportSettings = {
		enabled: input.enabled,
		url: input.url.trim(),
		token: input.token.trim(),
		intervalMs: normalizeReportIntervalMs(input.intervalMs),
		includeConversations: normalizeConversationReportMode(input.includeConversations),
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(
			REPORT_SETTINGS_KEY,
			JSON.stringify({
				enabled: settings.enabled,
				url: settings.url,
				token: settings.token,
				intervalMs: settings.intervalMs,
				includeConversations: settings.includeConversations,
			}),
			settings.updatedAt,
		);
	return settings;
}

// --- Linked remote-service preferences ------------------------------------

const SYNC_SETTINGS_KEY = "linked_sync";
export interface SyncSettings {
	enabled: boolean;
	updatedAt: string | null;
}

export function getSyncSettings(): SyncSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(SYNC_SETTINGS_KEY) as Record<string, unknown> | undefined;
	if (!row) return { enabled: true, updatedAt: null };
	try {
		const value = JSON.parse(String(row.value)) as Record<string, unknown>;
		return { enabled: value.enabled !== false, updatedAt: row.updated_at == null ? null : String(row.updated_at) };
	} catch {
		return { enabled: true, updatedAt: null };
	}
}

export function saveSyncSettings(input: { enabled: boolean }): SyncSettings {
	const settings = { enabled: input.enabled, updatedAt: new Date().toISOString() };
	open()
		.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
		.run(SYNC_SETTINGS_KEY, JSON.stringify({ enabled: settings.enabled }), settings.updatedAt);
	return settings;
}

// --- Slack delivery credentials (xoxc / xoxd) -----------------------------
//
// How the hub reaches Slack used to live only in `.env`. Editable from
// Settings → Notifications now; until the operator saves at least once,
// loadSlackDeliveryTokens() still reads the environment (see config.ts).

/** The single `settings` row the Slack client-token pair lives in. */
const SLACK_DELIVERY_SETTINGS_KEY = "slack_delivery";

export interface SlackDeliverySettings {
	/** Slack web-client token (`xoxc-…`). Only returned on admin-authenticated GET. */
	xoxcToken: string;
	/** Slack `d` cookie value (`xoxd-…`). Only returned on admin-authenticated GET. */
	xoxdToken: string;
	/** Null until saved at least once from Settings (`.env` still applies until then). */
	updatedAt: string | null;
}

/**
 * What unauthenticated GET /api/settings/notifications/slack-credentials
 * returns — configured flags only; no secret crosses the wire. Admin GET adds
 * effective `xoxc` / `xoxd` strings in the route handler.
 */
export interface PublicSlackDeliverySettings {
	xoxcConfigured: boolean;
	xoxdConfigured: boolean;
	updatedAt: string | null;
	/** True while behaviour is still driven by `.env` because nothing was saved here yet. */
	envConfigured: boolean;
}

export function defaultSlackDeliverySettings(): SlackDeliverySettings {
	return {
		xoxcToken: "",
		xoxdToken: "",
		updatedAt: null,
	};
}

export function getSlackDeliverySettings(): SlackDeliverySettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(SLACK_DELIVERY_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultSlackDeliverySettings();
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return {
			xoxcToken: typeof parsed.xoxcToken === "string" ? parsed.xoxcToken.trim() : "",
			xoxdToken: typeof parsed.xoxdToken === "string" ? parsed.xoxdToken.trim() : "",
			updatedAt: row.updated_at == null ? null : String(row.updated_at),
		};
	} catch {
		return defaultSlackDeliverySettings();
	}
}

export function toPublicSlackDeliverySettings(
	stored: SlackDeliverySettings,
	envConfigured: boolean,
): PublicSlackDeliverySettings {
	return {
		xoxcConfigured: stored.xoxcToken.length > 0,
		xoxdConfigured: stored.xoxdToken.length > 0,
		updatedAt: stored.updatedAt,
		envConfigured,
	};
}

/**
 * Persists the Slack client-token pair. An empty (or omitted) field keeps the
 * previously stored secret so the Settings form can update one half without
 * wiping the other — same UX as the report bearer token.
 */
export function saveSlackDeliverySettings(input: {
	xoxcToken?: string;
	xoxdToken?: string;
}): SlackDeliverySettings {
	const previous = getSlackDeliverySettings();
	const xoxcToken =
		typeof input.xoxcToken === "string" && input.xoxcToken.trim() !== ""
			? input.xoxcToken.trim()
			: previous.xoxcToken;
	const xoxdToken =
		typeof input.xoxdToken === "string" && input.xoxdToken.trim() !== ""
			? input.xoxdToken.trim()
			: previous.xoxdToken;
	const settings: SlackDeliverySettings = {
		xoxcToken,
		xoxdToken,
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(
			SLACK_DELIVERY_SETTINGS_KEY,
			JSON.stringify({
				xoxcToken: settings.xoxcToken,
				xoxdToken: settings.xoxdToken,
			}),
			settings.updatedAt,
		);
	return settings;
}

// --- Copilot token (Settings) ----------------------------------------------
//
// A GitHub token the operator pasted for `copilot` + docker workflows (see
// copilot-token.ts for where it ranks among the other sources). The value is
// a secret: no API response, export or log ever carries it — callers learn
// only whether one is stored.

/** The single `settings` row the pasted Copilot token lives in. */
const COPILOT_TOKEN_SETTINGS_KEY = "copilot_token";

/** The stored Copilot token, or "" when none was pasted. */
export function getCopilotToken(): string {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(COPILOT_TOKEN_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return "";
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return typeof parsed.token === "string" ? parsed.token.trim() : "";
	} catch {
		return "";
	}
}

export function saveCopilotToken(token: string): void {
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(COPILOT_TOKEN_SETTINGS_KEY, JSON.stringify({ token: token.trim() }), new Date().toISOString());
}

export function clearCopilotToken(): void {
	open().prepare("DELETE FROM settings WHERE key = ?").run(COPILOT_TOKEN_SETTINGS_KEY);
}

// --- Docker-friendly hub networking (Settings) ---------------------------
//
// Whether the hub binds on 0.0.0.0 / publishes a docker-bridge sandboxHost.
// Used to live only as TARGET_HUB_DOCKER_FRIENDLY in `.env`. Editable from
// Settings now; until the operator saves at least once, dockerFriendlyHubEnabled()
// still reads the environment (see config.ts).
//
// Changing this preference requires a hub restart: listen address / sandboxHost
// are applied in loadConfig() → syncDockerFriendlyNetworking() at process start.

/** The single `settings` row the docker-friendly networking toggle lives in. */
const DOCKER_FRIENDLY_SETTINGS_KEY = "docker_friendly";

export interface DockerFriendlySettings {
	/** When true, hub uses docker-friendly host/port/sandboxHost on next startup. */
	dockerFriendlyHub: boolean;
	/** Null until saved at least once from Settings (`.env` still applies until then). */
	updatedAt: string | null;
}

export function defaultDockerFriendlySettings(): DockerFriendlySettings {
	return {
		dockerFriendlyHub: false,
		updatedAt: null,
	};
}

export function getDockerFriendlySettings(): DockerFriendlySettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(DOCKER_FRIENDLY_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultDockerFriendlySettings();
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return {
			dockerFriendlyHub: parsed.dockerFriendlyHub === true,
			updatedAt: row.updated_at == null ? null : String(row.updated_at),
		};
	} catch {
		return defaultDockerFriendlySettings();
	}
}

/**
 * Persists the docker-friendly networking toggle and stamps updatedAt.
 * A hub restart is required afterwards for the listen address to change.
 */
export function saveDockerFriendlySettings(input: {
	dockerFriendlyHub: boolean;
}): DockerFriendlySettings {
	const settings: DockerFriendlySettings = {
		dockerFriendlyHub: input.dockerFriendlyHub === true,
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(
			DOCKER_FRIENDLY_SETTINGS_KEY,
			JSON.stringify({ dockerFriendlyHub: settings.dockerFriendlyHub }),
			settings.updatedAt,
		);
	return settings;
}

// --- Docker bind-mount defaults (Settings) --------------------------------

const DOCKER_MOUNT_SETTINGS_KEY = "docker_mounts";

export interface DockerMountSettings {
	mounts: string[];
	updatedAt: string | null;
}

export function defaultDockerMountSettings(): DockerMountSettings {
	return { mounts: [], updatedAt: null };
}

export function getDockerMountSettings(): DockerMountSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(DOCKER_MOUNT_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultDockerMountSettings();
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		const mounts = Array.isArray(parsed.mounts)
			? parsed.mounts.map((entry) => String(entry)).filter((entry) => entry.trim() !== "")
			: [];
		return { mounts, updatedAt: row.updated_at == null ? null : String(row.updated_at) };
	} catch {
		return defaultDockerMountSettings();
	}
}

export function saveDockerMountSettings(mounts: string[]): DockerMountSettings {
	const settings: DockerMountSettings = {
		mounts,
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(DOCKER_MOUNT_SETTINGS_KEY, JSON.stringify({ mounts: settings.mounts }), settings.updatedAt);
	return settings;
}

// --- Agent model allowlist (Settings) -------------------------------------
//
// Per runner: which model ids a workflow may pick, plus operator-added custom
// ids. No row (or no `enabled` list for a runner) means "never saved": every
// seeded/live id reads as enabled, so first-run pickers are not empty. The
// catalog itself lives in model-catalog.ts; this only persists the choice.

const MODEL_ALLOWLIST_SETTINGS_KEY = "agent_models";

export interface AgentModelSettings {
	runners: Record<string, { enabled: string[] | null; custom: string[]; windows: Record<string, number> }>;
	updatedAt: string | null;
}

/** Operator-set context windows keyed by model id; anything but a positive finite number is dropped. */
function windowMap(value: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return out;
	for (const [id, tokens] of Object.entries(value as Record<string, unknown>)) {
		if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) out[id] = Math.round(tokens);
	}
	return out;
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : [];
}

export function getAgentModelSettings(): AgentModelSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(MODEL_ALLOWLIST_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return { runners: {}, updatedAt: null };
	try {
		const parsed = JSON.parse(String(row.value)) as { runners?: Record<string, { enabled?: unknown; custom?: unknown; windows?: unknown }> };
		const runners: AgentModelSettings["runners"] = {};
		for (const [runner, entry] of Object.entries(parsed.runners ?? {})) {
			runners[runner] = { enabled: Array.isArray(entry?.enabled) ? stringList(entry.enabled) : null, custom: stringList(entry?.custom), windows: windowMap(entry?.windows) };
		}
		return { runners, updatedAt: row.updated_at == null ? null : String(row.updated_at) };
	} catch {
		return { runners: {}, updatedAt: null };
	}
}

export function saveAgentModelSettings(runners: AgentModelSettings["runners"]): AgentModelSettings {
	const settings: AgentModelSettings = { runners, updatedAt: new Date().toISOString() };
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(MODEL_ALLOWLIST_SETTINGS_KEY, JSON.stringify({ runners }), settings.updatedAt);
	return settings;
}

// --- Workflow auto-archive (Settings) -------------------------------------
//
// `archive_after_days`: completed/failed workflows idle for longer than this
// many days are archived by the daemon sweep (see `autoArchive`, workflow.ts).
// 0 disables auto-archiving. Stored like every other setting — one JSON blob
// under its own `settings` key.

const ARCHIVE_SETTINGS_KEY = "archive";

/** Default `archive_after_days` when the operator never saved one. */
export const DEFAULT_ARCHIVE_AFTER_DAYS = 30;

export interface ArchiveSettings {
	/** Days of inactivity before a completed/failed workflow is auto-archived; 0 = disabled. */
	archiveAfterDays: number;
	updatedAt: string | null;
}

export function defaultArchiveSettings(): ArchiveSettings {
	return { archiveAfterDays: DEFAULT_ARCHIVE_AFTER_DAYS, updatedAt: null };
}

/**
 * Validates an `archive_after_days` value: a non-negative integer (numeric
 * strings accepted, as a form field would send). Returns null when invalid.
 */
export function normalizeArchiveAfterDays(raw: unknown): number | null {
	const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
	if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return null;
	return n;
}

/**
 * The stored setting, or the default (30) when none was ever saved. A stored
 * value that is malformed/negative reads as 0 (disabled): an unreadable
 * setting must never cause workflows to be archived that the operator didn't
 * ask to archive.
 */
export function getArchiveSettings(): ArchiveSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(ARCHIVE_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultArchiveSettings();
	const updatedAt = row.updated_at == null ? null : String(row.updated_at);
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return { archiveAfterDays: normalizeArchiveAfterDays(parsed.archiveAfterDays) ?? 0, updatedAt };
	} catch {
		return { archiveAfterDays: 0, updatedAt };
	}
}

/** Persists `archive_after_days`. Throws a RangeError for anything but a non-negative integer. */
export function saveArchiveSettings(input: { archiveAfterDays: unknown }): ArchiveSettings {
	const archiveAfterDays = normalizeArchiveAfterDays(input.archiveAfterDays);
	if (archiveAfterDays === null) throw new RangeError("archive_after_days must be a non-negative integer");
	const settings: ArchiveSettings = { archiveAfterDays, updatedAt: new Date().toISOString() };
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(ARCHIVE_SETTINGS_KEY, JSON.stringify({ archiveAfterDays }), settings.updatedAt);
	return settings;
}

// --- Usage protection: the quota gate (Settings) ---------------------------
//
// Whether the hub checks the selected Claude/Codex/Copilot account's subscription
// quota before an agent launch, and the percentage above which a window
// blocks it (see quota-gate.ts, quota-settings.ts, docs/quota.md). Stored like
// every other setting: one JSON blob under its own `settings` key:
//
//   { enabled, thresholdPercent,
//     harnesses: { claude: { enabled, threshold }, codex: {…}, copilot: {…} } }
//
// `enabled` / `thresholdPercent` are the global switch and default threshold
// (defaults: on, 90 %). Each harness may override either one; null means
// "inherit the global value". A blob saved before per-harness settings existed
// (`{ enabled, thresholdPercent }` only) reads as every harness inheriting,
// which is exactly how it behaved; its next save adds the `harnesses` object.

const QUOTA_SETTINGS_KEY = "quota";

/**
 * The harnesses with their own usage-protection settings: the runners that
 * have quota readings (quota.ts QUOTA_RUNNERS; a test keeps the two equal).
 */
export const QUOTA_HARNESSES = Object.freeze(["claude", "codex", "copilot"] as const);
export type QuotaHarness = (typeof QUOTA_HARNESSES)[number];

/** Whether `value` names a harness with its own usage-protection settings. */
export function isQuotaHarness(value: unknown): value is QuotaHarness {
	return typeof value === "string" && (QUOTA_HARNESSES as readonly string[]).includes(value);
}

/** Default quota-gate settings when the operator never saved any. */
export const DEFAULT_QUOTA_SETTINGS: Readonly<{ enabled: boolean; thresholdPercent: number }> = Object.freeze({
	enabled: true,
	thresholdPercent: 90,
});

/** One harness's overrides. null = inherit the global value. */
export interface StoredQuotaHarnessOverride {
	enabled: boolean | null;
	/** An integer from 1 to 100, or null. */
	threshold: number | null;
}

export type StoredQuotaHarnessOverrides = Record<QuotaHarness, StoredQuotaHarnessOverride>;

export interface StoredQuotaSettings {
	/** The global switch. Off disables every check, whatever a harness says. */
	enabled: boolean;
	/** The global default threshold: a window blocks a launch only when its usedPercent is strictly greater than this (1–100). */
	thresholdPercent: number;
	/** Every harness, always present; all-null (inherit) unless the operator overrode it. */
	harnesses: StoredQuotaHarnessOverrides;
	/** Null until saved at least once. Not part of the API object. */
	updatedAt: string | null;
}

/** The partial update `saveStoredQuotaSettings` takes: a field left out keeps its stored value. */
export interface StoredQuotaSettingsUpdate {
	enabled?: unknown;
	thresholdPercent?: unknown;
	harnesses?: Partial<Record<string, { enabled?: unknown; threshold?: unknown }>>;
}

/**
 * A stored global threshold as it is read back: a finite number from 1 to 100.
 * Fractions are still read (a value saved before thresholds became integers
 * keeps blocking exactly where it did); anything else is null. New values must
 * pass `normalizeQuotaThreshold`.
 */
export function normalizeQuotaThresholdPercent(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1 || raw > 100) return null;
	return raw;
}

/** A threshold that may be saved (global or per harness): an integer from 1 to 100. Anything else is null. */
export function normalizeQuotaThreshold(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 100) return null;
	return raw;
}

/** Every harness inheriting both values. */
export function inheritAllQuotaHarnesses(): StoredQuotaHarnessOverrides {
	return Object.fromEntries(
		QUOTA_HARNESSES.map((harness) => [harness, { enabled: null, threshold: null }]),
	) as unknown as StoredQuotaHarnessOverrides;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The stored per-harness overrides. A missing `harnesses` object (a settings
 * blob from before per-harness settings), a missing harness, or a malformed
 * field reads as inherit: never as "off", and never as a threshold nobody set.
 */
function readQuotaHarnessOverrides(raw: unknown): StoredQuotaHarnessOverrides {
	const harnesses = inheritAllQuotaHarnesses();
	if (!isPlainObject(raw)) return harnesses;
	for (const harness of QUOTA_HARNESSES) {
		const entry = Object.prototype.hasOwnProperty.call(raw, harness) ? raw[harness] : undefined;
		if (!isPlainObject(entry)) continue;
		harnesses[harness] = {
			enabled: typeof entry.enabled === "boolean" ? entry.enabled : null,
			threshold: normalizeQuotaThreshold(entry.threshold),
		};
	}
	return harnesses;
}

/**
 * The stored quota-gate settings, or the defaults (on, 90, every harness
 * inheriting) when none were saved. A malformed stored field reads as its
 * default: an unreadable setting must never silently switch usage protection
 * off.
 */
export function getStoredQuotaSettings(): StoredQuotaSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(QUOTA_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return { ...DEFAULT_QUOTA_SETTINGS, harnesses: inheritAllQuotaHarnesses(), updatedAt: null };
	const updatedAt = row.updated_at == null ? null : String(row.updated_at);
	try {
		const parsed = JSON.parse(String(row.value)) as unknown;
		if (!isPlainObject(parsed)) throw new Error("not an object");
		return {
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_QUOTA_SETTINGS.enabled,
			thresholdPercent: normalizeQuotaThresholdPercent(parsed.thresholdPercent) ?? DEFAULT_QUOTA_SETTINGS.thresholdPercent,
			harnesses: readQuotaHarnessOverrides(parsed.harnesses),
			updatedAt,
		};
	} catch {
		return { ...DEFAULT_QUOTA_SETTINGS, harnesses: inheritAllQuotaHarnesses(), updatedAt };
	}
}

/**
 * Persists the quota-gate settings. A field left out keeps its stored value,
 * at every level: a harness left out, or a harness field left out, is
 * untouched; null on a harness field sets it back to inherit. Throws a
 * RangeError for an `enabled` that is not a boolean, a threshold that is not an
 * integer from 1 to 100, an unknown harness, or a harness field that is not
 * its type or null. Nothing is written then: every field is checked first.
 */
export function saveStoredQuotaSettings(input: StoredQuotaSettingsUpdate): StoredQuotaSettings {
	const current = getStoredQuotaSettings();
	let enabled = current.enabled;
	let thresholdPercent = current.thresholdPercent;
	const harnesses = current.harnesses;
	if (input.enabled !== undefined) {
		if (typeof input.enabled !== "boolean") throw new RangeError("enabled must be a boolean");
		enabled = input.enabled;
	}
	if (input.thresholdPercent !== undefined) {
		const threshold = normalizeQuotaThreshold(input.thresholdPercent);
		if (threshold === null) throw new RangeError("thresholdPercent must be an integer from 1 to 100");
		thresholdPercent = threshold;
	}
	if (input.harnesses !== undefined) {
		if (!isPlainObject(input.harnesses)) throw new RangeError("harnesses must be an object");
		for (const [harness, update] of Object.entries(input.harnesses)) {
			if (!isQuotaHarness(harness)) throw new RangeError(`unknown harness: ${harness}`);
			if (!isPlainObject(update)) throw new RangeError(`harnesses.${harness} must be an object`);
			const next = { ...harnesses[harness] };
			if (update.enabled !== undefined) {
				if (update.enabled !== null && typeof update.enabled !== "boolean") {
					throw new RangeError(`harnesses.${harness}.enabled must be a boolean or null`);
				}
				next.enabled = update.enabled;
			}
			if (update.threshold !== undefined) {
				const threshold = update.threshold === null ? null : normalizeQuotaThreshold(update.threshold);
				if (update.threshold !== null && threshold === null) {
					throw new RangeError(`harnesses.${harness}.threshold must be an integer from 1 to 100 or null`);
				}
				next.threshold = threshold;
			}
			harnesses[harness] = next;
		}
	}
	const settings: StoredQuotaSettings = { enabled, thresholdPercent, harnesses, updatedAt: new Date().toISOString() };
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(QUOTA_SETTINGS_KEY, JSON.stringify({ enabled, thresholdPercent, harnesses }), settings.updatedAt);
	return settings;
}

// --- UI catalog visibility (Settings) -----------------------------------

const UI_SETTINGS_KEY = "ui";

export interface UiSettings {
	/** When false, hide the top-level TCP catalog nav (workflow attach unchanged). */
	showTcpCatalog: boolean;
	/** When false, hide the top-level RCI / resource-set catalog nav. */
	showRciCatalog: boolean;
	updatedAt: string | null;
}

/** Defaults: both catalogs hidden until the operator turns them on in Settings. */
export function defaultUiSettings(): UiSettings {
	return { showTcpCatalog: false, showRciCatalog: false, updatedAt: null };
}

function normalizeUiCatalogFlag(raw: unknown, fallback: boolean): boolean {
	if (typeof raw === "boolean") return raw;
	return fallback;
}

export function getUiSettings(): UiSettings {
	const row = open().prepare("SELECT * FROM settings WHERE key = ?").get(UI_SETTINGS_KEY) as
		| Record<string, unknown>
		| undefined;
	if (!row) return defaultUiSettings();
	try {
		const parsed = JSON.parse(String(row.value)) as Record<string, unknown>;
		return {
			showTcpCatalog: normalizeUiCatalogFlag(parsed.showTcpCatalog, false),
			showRciCatalog: normalizeUiCatalogFlag(parsed.showRciCatalog, false),
			updatedAt: row.updated_at == null ? null : String(row.updated_at),
		};
	} catch {
		return defaultUiSettings();
	}
}

/** Replaces the stored UI preferences wholesale and returns what was written. */
export function saveUiSettings(input: { showTcpCatalog: boolean; showRciCatalog: boolean }): UiSettings {
	const settings: UiSettings = {
		showTcpCatalog: normalizeUiCatalogFlag(input.showTcpCatalog, false),
		showRciCatalog: normalizeUiCatalogFlag(input.showRciCatalog, false),
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(
			UI_SETTINGS_KEY,
			JSON.stringify({
				showTcpCatalog: settings.showTcpCatalog,
				showRciCatalog: settings.showRciCatalog,
			}),
			settings.updatedAt,
		);
	return settings;
}

// --- Attachments ------------------------------------------------------
//
// Images the operator pinned to one of the three text inputs a workflow is
// written in: the workflow-level conversation context, and each step's task
// description and acceptance criteria. Only the METADATA lives here — the bytes
// are files under ~/.target/attachments/<workflow_id>/ (see attachments.ts),
// because the whole point of the feature is that the agent can `Read` them from
// a real absolute path, which a BLOB in SQLite could never give it.
//
// `step_id` is NULL for a conversation-context attachment (it belongs to the
// workflow, not to any step) and set for the two per-step fields; `field` says
// which of the three inputs it hangs off. That pair is what the prompt composer
// queries when it builds each labelled image section.

/** Which of the three text inputs an attachment is pinned to. */
export type AttachmentField = "context" | "description" | "acceptance";

export const ATTACHMENT_FIELDS: readonly AttachmentField[] = ["context", "description", "acceptance"];

export interface Attachment {
	id: string;
	workflowId: string;
	/** Null for a conversation-context attachment — that one belongs to the workflow itself. */
	stepId: string | null;
	field: AttachmentField;
	/** Original (sanitised) name, shown in the UI and used to build the on-disk name. */
	filename: string;
	mime: string;
	size: number;
	/** Absolute path of the stored file — this is what reaches the agent's prompt. */
	path: string;
	createdAt: string;
}

function rowToAttachment(row: Record<string, unknown>): Attachment {
	return {
		id: String(row.id),
		workflowId: String(row.workflow_id),
		stepId: row.step_id == null ? null : String(row.step_id),
		field: String(row.field) as AttachmentField,
		filename: String(row.filename),
		mime: String(row.mime),
		size: Number(row.size ?? 0),
		path: String(row.path),
		createdAt: String(row.created_at),
	};
}

export function insertAttachment(input: {
	id: string;
	workflowId: string;
	stepId: string | null;
	field: AttachmentField;
	filename: string;
	mime: string;
	size: number;
	path: string;
}): Attachment {
	const createdAt = new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO attachments (id, workflow_id, step_id, field, filename, mime, size, path, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			input.id,
			input.workflowId,
			input.stepId,
			input.field,
			input.filename,
			input.mime,
			input.size,
			input.path,
			createdAt,
		);
	return { ...input, createdAt };
}

export function getAttachment(id: string): Attachment | null {
	const row = open().prepare("SELECT * FROM attachments WHERE id = ?").get(id) as Record<string, unknown> | undefined;
	return row ? rowToAttachment(row) : null;
}

/** Every attachment of a workflow, both its own and its steps', oldest first. */
export function listWorkflowAttachments(workflowId: string): Attachment[] {
	return (
		open()
			.prepare("SELECT * FROM attachments WHERE workflow_id = ? ORDER BY created_at, id")
			.all(workflowId) as Record<string, unknown>[]
	).map(rowToAttachment);
}

/**
 * The attachments of ONE input: pass `stepId: null` for the workflow's
 * conversation context, or a step id for that step's description/acceptance
 * criteria. This is the query the prompt composer uses, so its ordering
 * (oldest first) is the order the paths appear in the agent's prompt.
 */
export function listFieldAttachments(workflowId: string, stepId: string | null, field: AttachmentField): Attachment[] {
	const sql = `SELECT * FROM attachments WHERE workflow_id = ? AND field = ? AND step_id IS ${
		stepId === null ? "NULL" : "?"
	} ORDER BY created_at, id`;
	const statement = open().prepare(sql);
	const rows = (stepId === null ? statement.all(workflowId, field) : statement.all(workflowId, field, stepId)) as Record<
		string,
		unknown
	>[];
	return rows.map(rowToAttachment);
}

export function listStepAttachments(stepId: string): Attachment[] {
	return (
		open().prepare("SELECT * FROM attachments WHERE step_id = ? ORDER BY created_at, id").all(stepId) as Record<
			string,
			unknown
		>[]
	).map(rowToAttachment);
}

export function deleteAttachment(id: string): boolean {
	return open().prepare("DELETE FROM attachments WHERE id = ?").run(id).changes > 0;
}

export function deleteStepAttachments(stepId: string): void {
	open().prepare("DELETE FROM attachments WHERE step_id = ?").run(stepId);
}

export function deleteWorkflowAttachments(workflowId: string): void {
	open().prepare("DELETE FROM attachments WHERE workflow_id = ?").run(workflowId);
}

// ---------------------------------------------------------------------------
// Activity reporting: durable event queue + instance identity.
// The reporter (reporter.ts) owns the semantics; these are the raw persistence
// primitives it and the daemon build on. See docs/report-server.es.html §5–§7.
// ---------------------------------------------------------------------------

/** One queued activity event, as stored (payload still a JSON string). */
export interface ReportEventRow {
	id: string;
	kind: string;
	workflowId: string | null;
	sessionId: string | null;
	/** JSON string — the event's `data` object as written by emit(). */
	payload: string;
	createdAt: string;
	attempts: number;
}

/** What emit() supplies to enqueue one event. */
export interface NewReportEvent {
	kind: string;
	workflowId?: string | null;
	sessionId?: string | null;
	/** Structured, JSON-serialisable payload; stored verbatim. */
	data: unknown;
}

const INSTANCE_ID_SETTING = "report:instance_id";
const SYNC_CLIENT_TOKEN_KEY = "sync:client_token";
const SYNC_CLIENT_ID_KEY = "sync:client_id";
const OWNER_PERMISSIONS_KEY = "owner_permissions_v1";
const SYNC_STEP_MAP_PREFIX = "sync:step_map:";
const SYNC_APPLIED_COMMANDS_KEY = "sync:applied_commands";

/** Record of a command the sync agent has already applied (idempotency ledger). */
export interface AppliedSyncCommand {
	localId?: string;
	remoteId: string;
	type: string;
	/**
	 * The result data its ack carried (`workflow.quota_recheck`: `{ resumed,
	 * quota_wait }`), kept so a re-delivery of the same command id (its first ack
	 * was lost) is acknowledged with the same answer instead of none.
	 */
	result?: Record<string, unknown>;
}

function readAppliedSyncCommands(): Record<string, AppliedSyncCommand> {
	const row = open().prepare("SELECT value FROM settings WHERE key = ?").get(SYNC_APPLIED_COMMANDS_KEY) as
		| { value: string }
		| undefined;
	if (!row?.value) return {};
	try {
		const parsed = JSON.parse(row.value) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, AppliedSyncCommand> = {};
		for (const [id, raw] of Object.entries(parsed as Record<string, unknown>)) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const rec = raw as Record<string, unknown>;
			if (typeof rec.remoteId !== "string" || typeof rec.type !== "string") continue;
			const result = rec.result;
			out[id] = {
				remoteId: rec.remoteId,
				type: rec.type,
				...(typeof rec.localId === "string" ? { localId: rec.localId } : {}),
				...(result && typeof result === "object" && !Array.isArray(result) ? { result: result as Record<string, unknown> } : {}),
			};
		}
		return out;
	} catch {
		return {};
	}
}

function writeAppliedSyncCommands(map: Record<string, AppliedSyncCommand>): void {
	const now = new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(SYNC_APPLIED_COMMANDS_KEY, JSON.stringify(map), now);
}

export function getAppliedSyncCommand(commandId: string): AppliedSyncCommand | null {
	return readAppliedSyncCommands()[commandId] ?? null;
}

export function markSyncCommandApplied(commandId: string, record: AppliedSyncCommand): void {
	const map = readAppliedSyncCommands();
	map[commandId] = record;
	writeAppliedSyncCommands(map);
}

/** Clear the applied-command ledger (tests). */
export function clearAppliedSyncCommands(): void {
	open().prepare("DELETE FROM settings WHERE key = ?").run(SYNC_APPLIED_COMMANDS_KEY);
}

/** Persisted remote-sync client credentials (issued by POST /api/sync/register). */
export function getSyncCredentials(): { clientId: string | null; token: string | null } {
	const db = open();
	const tokenRow = db.prepare("SELECT value FROM settings WHERE key = ?").get(SYNC_CLIENT_TOKEN_KEY) as
		| { value: string }
		| undefined;
	const idRow = db.prepare("SELECT value FROM settings WHERE key = ?").get(SYNC_CLIENT_ID_KEY) as
		| { value: string }
		| undefined;
	return {
		clientId: idRow?.value?.trim() || null,
		token: tokenRow?.value?.trim() || null,
	};
}

export function saveSyncCredentials(clientId: string, token: string): void {
	const now = new Date().toISOString();
	const db = open();
	const upsert = db.prepare(
		`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
	);
	upsert.run(SYNC_CLIENT_ID_KEY, clientId.trim(), now);
	upsert.run(SYNC_CLIENT_TOKEN_KEY, token.trim(), now);
}

/** Last owner-permissions payload from register/heartbeat (JSON). */
export function getOwnerPermissionsJson(): string | null {
	const row = open().prepare("SELECT value FROM settings WHERE key = ?").get(OWNER_PERMISSIONS_KEY) as
		| { value: string }
		| undefined;
	return row?.value ?? null;
}

export function saveOwnerPermissionsJson(value: string): void {
	const now = new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(OWNER_PERMISSIONS_KEY, value, now);
}

export function clearOwnerPermissionsJson(): void {
	open().prepare("DELETE FROM settings WHERE key = ?").run(OWNER_PERMISSIONS_KEY);
}

const SERVER_CAPABILITIES_KEY = "server_capabilities_v1";

/** Last `server_capabilities` seen on a sync register/heartbeat response (JSON), or null. */
export function getServerCapabilitiesJson(): string | null {
	const row = open().prepare("SELECT value FROM settings WHERE key = ?").get(SERVER_CAPABILITIES_KEY) as
		| { value: string }
		| undefined;
	return row?.value ?? null;
}

export function saveServerCapabilitiesJson(value: string): void {
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(SERVER_CAPABILITIES_KEY, value, new Date().toISOString());
}

export function clearServerCapabilitiesJson(): void {
	open().prepare("DELETE FROM settings WHERE key = ?").run(SERVER_CAPABILITIES_KEY);
}

/** Stable remote step_key → local step id map for one remote workflow. */
export function getSyncStepMap(remoteId: string): Record<string, string> {
	const row = open()
		.prepare("SELECT value FROM settings WHERE key = ?")
		.get(`${SYNC_STEP_MAP_PREFIX}${remoteId}`) as { value: string } | undefined;
	if (!row?.value) return {};
	try {
		const parsed = JSON.parse(row.value) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const entries = Object.entries(parsed as Record<string, unknown>).filter(
				(entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string",
			);
			return Object.fromEntries(entries);
		}
	} catch {
		// Malformed map → treat as empty.
	}
	return {};
}

export function saveSyncStepMap(remoteId: string, map: Record<string, string>): void {
	const now = new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(`${SYNC_STEP_MAP_PREFIX}${remoteId}`, JSON.stringify(map), now);
}

export function setSyncStepKey(remoteId: string, stepKey: string, stepId: string): void {
	const map = getSyncStepMap(remoteId);
	map[stepKey] = stepId;
	saveSyncStepMap(remoteId, map);
}

export function deleteSyncStepMap(remoteId: string): void {
	open().prepare("DELETE FROM settings WHERE key = ?").run(`${SYNC_STEP_MAP_PREFIX}${remoteId}`);
}

/**
 * The stable id this instance reports under. An operator-pinned
 * `TARGET_INSTANCE_ID` always wins (and is persisted so it's stable even if the
 * env later disappears); otherwise one is generated once and reused forever.
 */
export function getOrCreateInstanceId(pinned?: string | null): string {
	const db = open();
	if (pinned && pinned.trim().length > 0) {
		const id = pinned.trim();
		db.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		).run(INSTANCE_ID_SETTING, id, new Date().toISOString());
		return id;
	}
	const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(INSTANCE_ID_SETTING) as
		| { value: string }
		| undefined;
	if (row?.value) return row.value;
	const id = crypto.randomUUID();
	db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run(
		INSTANCE_ID_SETTING,
		id,
		new Date().toISOString(),
	);
	return id;
}

/** Append one event to the outbound queue. Returns its generated id. */
export function enqueueReportEvent(event: NewReportEvent): string {
	const id = crypto.randomUUID();
	open()
		.prepare(
			`INSERT INTO report_events (id, kind, workflow_id, session_id, payload, created_at, attempts)
			 VALUES (?, ?, ?, ?, ?, ?, 0)`,
		)
		.run(
			id,
			event.kind,
			event.workflowId ?? null,
			event.sessionId ?? null,
			JSON.stringify(event.data ?? {}),
			new Date().toISOString(),
		);
	return id;
}

/**
 * Undelivered events that are due (no `next_try_at`, or it's in the past),
 * oldest first, capped at `limit`. This is the flusher's read.
 */
export function pendingReportEvents(limit: number): ReportEventRow[] {
	const rows = open()
		.prepare(
			`SELECT id, kind, workflow_id, session_id, payload, created_at, attempts
			 FROM report_events
			 WHERE delivered_at IS NULL AND (next_try_at IS NULL OR next_try_at <= ?)
			 ORDER BY created_at, id
			 LIMIT ?`,
		)
		.all(new Date().toISOString(), limit) as Record<string, unknown>[];
	return rows.map((r) => ({
		id: String(r.id),
		kind: String(r.kind),
		workflowId: r.workflow_id == null ? null : String(r.workflow_id),
		sessionId: r.session_id == null ? null : String(r.session_id),
		payload: String(r.payload),
		createdAt: String(r.created_at),
		attempts: Number(r.attempts ?? 0),
	}));
}

/** Number of events still waiting to be delivered (for the heartbeat gauge). */
export function pendingReportCount(): number {
	const row = open().prepare("SELECT COUNT(*) AS n FROM report_events WHERE delivered_at IS NULL").get() as {
		n: number;
	};
	return Number(row?.n ?? 0);
}

/** Mark a set of events delivered (idempotent: a re-marked row just updates its timestamp). */
export function markReportEventsDelivered(ids: string[]): void {
	if (ids.length === 0) return;
	const now = new Date().toISOString();
	const db = open();
	const stmt = db.prepare("UPDATE report_events SET delivered_at = ? WHERE id = ?");
	for (const id of ids) stmt.run(now, id);
}

/**
 * A delivery attempt failed: bump the attempt counter and schedule the next try.
 * Applied to a whole batch at once — the transport failed for all of them.
 */
export function markReportEventsRetry(ids: string[], nextTryAt: string): void {
	if (ids.length === 0) return;
	const db = open();
	const stmt = db.prepare("UPDATE report_events SET attempts = attempts + 1, next_try_at = ? WHERE id = ?");
	for (const id of ids) stmt.run(nextTryAt, id);
}

/**
 * Permanently drop events the server rejected as malformed (a 4xx/schema
 * error): retrying an event the ingest will never accept is a poison loop. We
 * delete rather than keep them around forever.
 */
export function dropReportEvents(ids: string[]): void {
	if (ids.length === 0) return;
	const db = open();
	const stmt = db.prepare("DELETE FROM report_events WHERE id = ?");
	for (const id of ids) stmt.run(id);
}

/** Purge delivered events older than the cutoff, so the table can't grow without bound. */
export function purgeDeliveredReportEvents(olderThanIso: string): number {
	return open()
		.prepare("DELETE FROM report_events WHERE delivered_at IS NOT NULL AND delivered_at < ?")
		.run(olderThanIso).changes as number;
}

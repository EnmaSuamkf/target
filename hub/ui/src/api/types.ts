/**
 * Client-side mirror of the shapes `hub/server.ts` actually serialises
 * (`publicWorkflow`, `publicStep`, `publicTemplate`) — not of the DB rows in
 * `hub/db.ts`. The difference matters: the public workflow drops `secret` and
 * `hookUrl` and adds `workdir`, `harness` and `progress`, so mirroring the DB
 * type here would describe fields that never reach the browser.
 */

/**
 * `waiting` is the manual-review hold: a step with the gate on finished its work
 * and passed its judge, so the engine stopped there instead of advancing. It's
 * not terminal and not an error — only the step's Continue button moves it on,
 * which is why it's rendered in the same warning orange as `paused`.
 */
/**
 * `quota_wait` (usage protection): an agent launch was deferred because the
 * selected Claude/Codex/Copilot account is over its quota threshold; the hub resumes it
 * by itself once the quota allows it. Active, never finished or failed. Shown as
 * a neutral "Quota wait" badge, and the workflow's `quotaWait` (below) feeds the
 * detail's Quota wait panel (views/QuotaWaitPanel.tsx).
 */
export type WorkflowStatus = "draft" | "running" | "paused" | "waiting" | "recovering" | "quota_wait" | "completed" | "failed";

/**
 * Failure recovery. `recovering` (above) is the workflow status while a recovery
 * agent works on the plan of a step that failed for good: nothing else is
 * dispatched on the workflow and step editing is refused until it relaunches the
 * workflow or gives up.
 */
export type RecoveryStatus = "running" | "relaunched" | "gave_up";
/** Why the step failed for good: the judge's last rejection, the command step's last failure, or a timeout. */
export type RecoveryFailureKind = "judge_rejected" | "command_failed" | "timeout";

/** One Failure recovery as the hub serialises it (`publicRecovery`). */
export interface Recovery {
	id: string;
	stepId: string;
	status: RecoveryStatus;
	failureKind: RecoveryFailureKind;
	/** Why the step failed (the error the hub recorded). */
	reason: string;
	/** The plan changes it made so far, one "field: before → after" line each. */
	changes: string[];
	/** Its relaunch summary or give-up reason; null while it runs. */
	outcomeReason: string | null;
	result: string | null;
	sessionId: string | null;
	notification: string | null;
	startedAt: string;
	runStartedAt: string | null;
	finishedAt: string | null;
}
export type StepStatus = "pending" | "queued" | "running" | "waiting" | "done" | "failed";

/** Why a step sits at `queued` — present on queued steps only (derived on read). */
export type QueuedReason = "same_workflow_in_flight" | "workdir_lock" | "awaiting_started";

/** The in-flight step holding the workdir lock when `queuedReason` is `workdir_lock`. */
export interface QueueBlocker {
	workflowId: string;
	workflowName: string;
	stepId: string;
}

// --- single-user access layer (mirrors hub/account.ts's PublicAccount) ---

/** What GET /api/auth/status returns — open, and the only thing the landing page needs to choose its call to action. */
export interface AuthStatus {
	setupCompleted: boolean;
}

/** The one account on this machine, as the API returns it. No hashes ever cross the wire. */
export interface Account {
	displayName: string | null;
	recoveryTokenSetAt: string;
	createdAt: string;
}

/**
 * The statuses a human may force by hand, mirroring the server's
 * `OVERRIDABLE_*_STATUSES` (hub/db.ts). Only the settled ones: `running` and
 * `queued` mean "a job is in flight", which no status write can make true, and
 * `waiting` belongs to the manual-review gate and its Continue button. The
 * server validates these again and answers 400, so these arrays only decide
 * what the pickers offer.
 */
export const OVERRIDABLE_STEP_STATUSES = ["done", "failed", "pending"] as const;
export type OverridableStepStatus = (typeof OVERRIDABLE_STEP_STATUSES)[number];

export const OVERRIDABLE_WORKFLOW_STATUSES = ["completed", "failed", "paused", "draft"] as const;
export type OverridableWorkflowStatus = (typeof OVERRIDABLE_WORKFLOW_STATUSES)[number];

/**
 * Which job a `running` step is waiting on: its own execution (`exec`) or the
 * self-evaluation that follows (`judge`). Meaningless while not running — the
 * UI only uses it to show "judging" instead of "running".
 */
export type StepPhase = "exec" | "judge" | "on_success" | "on_failure";

/** Permission modes the create-workflow form may send (server-validated). */
export const PERMISSION_MODES = ["acceptEdits", "auto", "dontAsk", "plan", "bypassPermissions"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * Permission modes a standalone step may name (server-validated). One list
 * longer than the workflow's own: `manual` is a mode the form above does not
 * offer, and `readOnly` is what it writes as "no mode at all".
 */
export const STANDALONE_PERMISSION_MODES = [
	"readOnly",
	"acceptEdits",
	"auto",
	"manual",
	"dontAsk",
	"plan",
	"bypassPermissions",
] as const;
export type StandalonePermissionMode = (typeof STANDALONE_PERMISSION_MODES)[number];

/**
 * Runtimes a workflow's hook can spawn (server-validated). Both share the
 * same step protocol; only the spawned CLI and the session-id shape differ
 * (a claude uuid vs. a free-code `.jsonl` path vs. a cursor chat uuid vs. a bare copilot uuid).
 */
export const RUNNERS = ["claude", "free-code", "cursor", "copilot", "codex"] as const;
export type Runner = (typeof RUNNERS)[number];

/** Whether each runner's CLI is installed on the host (from `GET /api/runners`). */
export interface RunnerAvailability {
	id: Runner;
	installed: boolean;
	/** Enabled models for this agent, present only when the caller asked with `?models=1`. */
	models?: RunnerModel[];
	/**
	 * The reasoning-effort levels this agent takes, in order; empty for an agent
	 * that takes its effort inside the model id (Cursor, free-code). Always sent
	 * by a hub that knows efforts, absent from an older one (see lib/effort.ts).
	 */
	efforts?: string[];
}

/** Where a model id came from: the hub's seed tables, a CLI's own config file, or the operator. */
export type ModelSource = "seed" | "live" | "custom";

export interface RunnerModel {
	id: string;
	label: string;
	source: ModelSource;
}

/** One catalog entry in the Settings allowlist, with whether it is enabled. */
export interface ModelSettingsEntry extends RunnerModel {
	enabled: boolean;
	/** Context window (tokens) in effect: the operator's value, else `defaultWindow`. */
	contextWindow: number;
	/** What the hub uses when the operator sets nothing. */
	defaultWindow: number;
	windowOverridden: boolean;
}

export interface RunnerModelSettings {
	models: ModelSettingsEntry[];
	custom: string[];
}

/** `GET /api/settings/models`: the allowlist per agent. */
export interface ModelSettings {
	runners: Partial<Record<Runner, RunnerModelSettings>>;
	updatedAt: string | null;
}

/** `PUT /api/settings/models` body: enabled catalog ids and custom ids per agent. */
export interface ModelSettingsInput {
	runners: Partial<Record<Runner, { enabled: string[]; custom: string[]; windows: Record<string, number> }>>;
}

/**
 * One conversation already on this machine, from `GET /api/conversations`
 * (hub/conversations.ts) — the conversation a workflow can be created to
 * continue.
 *
 * `sessionId` is the harness's own handle (a uuid for claude, the transcript's
 * absolute path for free-code) and is the only field the API takes back; the
 * rest is what makes the list readable. `workdir` doubles as whether the
 * conversation can be continued at all: the workflow has to run where the
 * conversation ran, so a transcript that never recorded one can't be adopted.
 */
export interface Conversation {
	runner: Runner;
	sessionId: string;
	path: string;
	workdir: string | null;
	title: string;
	updatedAt: string;
	sizeBytes: number;
}

/**
 * The tail of a conversation, for recognising it. NOT what the workflow
 * receives — the workflow resumes the conversation itself, in full.
 */
export interface ConversationPreview {
	text: string;
	turns: number;
	shownTurns: number;
}

/** Whether a workflow can be created to run on a conversation, and why not. */
export interface Adoptability {
	ok: boolean;
	workdir: string | null;
	reason: string | null;
}

/**
 * Where a workflow's agent runs (server-validated). Orthogonal to the runner:
 * `host` is the historical behaviour — the CLI runs as you, on your
 * filesystem — while `docker` runs the same invocation in a container whose
 * only mounts are the workflow's workdir and the harness's own state.
 */
export const SANDBOXES = ["host", "docker"] as const;
export type Sandbox = (typeof SANDBOXES)[number];

/**
 * Whether each sandbox can actually run here (from `GET /api/runners`, which
 * reports both halves of the host's capabilities). `docker` is available only
 * when the hub found a docker binary AND reached its daemon — an unreachable
 * daemon fails a `docker run` exactly as hard as no docker at all.
 */
export interface SandboxAvailability {
	id: Sandbox;
	available: boolean;
}

/** The host capabilities the create form needs before it can render: which agent CLIs, and which sandboxes. */
export interface HostCapabilities {
	runners: RunnerAvailability[];
	sandboxes: SandboxAvailability[];
	/**
	 * True on a hub that can change a workflow's agent, give its Failure recovery
	 * an agent of its own and say which agent ran each step (contracts B1–B6).
	 * Absent on an older hub, which gets none of those controls.
	 */
	workflowAgents?: boolean;
}

/** The change of a workflow's agent waiting for its work to end (contract B1). */
export interface AgentChange {
	runner: string;
	model: string | null;
	effort: string | null;
	requestedAt: string;
}

/** The agent, model and effort a step's last run was dispatched with (contract B6). */
export interface RanWith {
	runner: string;
	model: string | null;
	effort: string | null;
}

export interface Progress {
	done: number;
	total: number;
	pct: number;
	failed: boolean;
}

/** Whether a workflow was created locally or by remote sync. */
export type WorkflowOrigin = "local" | "remote";

/**
 * Which of the three text inputs an image is pinned to: the workflow's
 * conversation context, or a step's task description / acceptance criteria.
 * Mirrors the hub's `AttachmentField`.
 */
export type AttachmentField = "context" | "description" | "acceptance";

/** The image formats the hub accepts — used to filter the file picker and paste/drop. */
export const ATTACHMENT_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** Per-file ceiling the hub enforces (5 MiB); checked client-side so the error is instant. */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/**
 * An image attached to one of a workflow's text inputs, as `publicAttachment`
 * serialises it.
 */
export interface Attachment {
	id: string;
	workflowId: string;
	/** Null for a conversation-context attachment. */
	stepId: string | null;
	field: AttachmentField;
	filename: string;
	mime: string;
	size: number;
	/**
	 * Absolute path of the file on the hub's machine — the very string composed
	 * into the agent's prompt, shown in the UI so it's clear what the agent gets.
	 */
	path: string;
	/** Where to fetch the bytes for a thumbnail (`/api/attachments/:id/content`). */
	url: string;
	createdAt: string;
}

/** What the broker reported when an Abort tried to stop the step's agent. */
export type AbortResultKind =
	| "killed"
	| "cancelled_queued"
	| "not_running"
	| "kill_failed"
	| "unreachable"
	| "not_local";

/**
 * The `abort` object next to the workflow in the abort response. `confirmed` is
 * true only when the agent was verified stopped (`killed`) or a queued job was
 * cancelled before it started (`cancelled_queued`).
 */
export interface AbortOutcome {
	result: AbortResultKind;
	confirmed: boolean;
}

export interface Workflow {
	id: string;
	name: string;
	agentName: string;
	status: WorkflowStatus;
	lastSessionId: string | null;
	/**
	 * The operator's own conversation this workflow continues, when it was created
	 * to run on one; null for a workflow that started from nothing. Its steps are
	 * turns in a thread that predates them.
	 */
	adoptedSessionId: string | null;
	mdPath: string;
	/** Resolved from the awb hook, so it can be absent if the hook is gone. */
	workdir: string | null;
	/**
	 * The directory an operator chose, or null when this workflow runs in its
	 * agent's own sandbox under ~/.target/sandboxes/. What the clone dialog seeds
	 * its workdir field from — `workdir` above belongs to this agent alone.
	 */
	chosenWorkdir: string | null;
	harness: string | null;
	/** "host" for an uncontained agent (the default), "docker" when its steps run in a container. */
	sandbox: Sandbox;
	/** Image backing a docker sandbox; null on the host. */
	image: string | null;
	/** Extra docker bind mounts for this workflow only. */
	dockerMounts: string[];
	/** Default docker bind mounts from Settings, applied to every docker workflow. */
	defaultDockerMounts: string[];
	/** Defaults ∪ workflow extras (and hub-managed paths such as step results). */
	effectiveDockerMounts: string[];
	/** Permission mode its hook spawns with; null means awb's own default (read-only). */
	permissionMode: string | null;
	/** Model its hook spawns with; null means the CLI's own default. */
	model: string | null;
	/** Reasoning effort its hook spawns with; null = the CLI's own default. Absent on an older hub. */
	effort?: string | null;
	/** Model the Failure recovery agent runs with (its `<agentName>-recovery` hook); null = the CLI's default. Absent on an older hub. */
	recoveryModel?: string | null;
	/** Reasoning effort of the Failure recovery agent; null = the CLI's default, never the workflow's. Absent on an older hub. */
	recoveryEffort?: string | null;
	/** The Failure recovery running right now (status `recovering`), or null. */
	recovery?: Recovery | null;
	/**
	 * The change of agent waiting for the work in flight to end, or null. Absent on
	 * an older hub, which has no agent change: then the page draws no Agent control.
	 */
	agentChange?: AgentChange | null;
	/**
	 * The agent the Failure recovery runs with, or null for the workflow's own agent.
	 * Absent on an older hub: then the page draws no recovery agent.
	 */
	recoveryRunner?: string | null;
	progress: Progress;
	/**
	 * The conversation context text; null when there is none. Absent on a row that
	 * only came from the listing (`GET /api/workflows` leaves it out): not loaded
	 * yet, which is not the same as empty. See `mergeWorkflowList`.
	 */
	conversationContext?: string | null;
	/** Whether there is a conversation context, on every row, loaded or not. */
	hasConversationContext: boolean;
	contextInjected: boolean;
	/** TCP packs attached to this workflow's conversation. */
	tcpIds: string[];
	tcpSelections: TcpSelection[];
	/** Resource Sets (RCI) whose resources are injected into this workflow's conversation. */
	resourceSelections: ResourceSelection[];
	/** Images pinned to the conversation context (every `field` is "context"). */
	attachments: Attachment[];
	/**
	 * True when this status was forced by a human instead of derived from the
	 * steps. It's also why the badge stays put: the hub stops re-deriving a
	 * status a person asserted until the engine runs again.
	 */
	statusManual: boolean;
	statusManualAt: string | null;
	origin: WorkflowOrigin;
	remoteId: string | null;
	remoteSyncedAt: string | null;
	/**
	 * When it was archived, or null. A flag beside `status`: an archived workflow
	 * keeps its completed/failed outcome, is hidden from the default list
	 * (GET /api/workflows?archived=exclude) and refuses start/resume/restart/step
	 * run with 409 `archived` until unarchived.
	 */
	archivedAt: string | null;
	/**
	 * The schedule series this workflow belongs to, or null when it was never
	 * scheduled. Absent on a hub that predates scheduling, hence optional.
	 */
	schedule?: WorkflowSchedule | null;
	/** When it runs next — set only on a series' ARMED instance. */
	nextRunAt?: string | null;
	/**
	 * Targets (hub/targets-store.ts): the Target and milestone this workflow is
	 * in, its 1-based place among the milestone's workflows, and the Target it
	 * is the planner of. Null when none; absent on a hub that predates Targets.
	 * `paused` is true while that Target is paused (or pausing); absent on a hub that predates it.
	 */
	target?: { id: string; name: string; paused?: boolean } | null;
	milestone?: MilestoneRef | null;
	milestoneOrder?: number | null;
	plannerOf?: { id: string; name: string; paused?: boolean } | null;
	/**
	 * The launch deferred for quota (docs/quota.md, contract row G3), or null when
	 * none waits. Set while the workflow is `quota_wait`, and kept, with
	 * `pausedByOperator`, while the operator has it paused. Absent on a hub that
	 * predates usage protection.
	 */
	quotaWait?: QuotaWait | null;
	createdAt: string;
	updatedAt: string;
}

// --- Usage protection: the quota wait (hub/quota-wait.ts, docs/quota.md) ------

/** The runners whose quota the hub reads (hub/quota.ts `QUOTA_RUNNERS`). */
export type QuotaRunner = "claude" | "codex" | "copilot";
/** A usage window: the account's 5-hour window or its weekly one; for Copilot its monthly allowance, by unit. */
export type QuotaWindowKind = "five_hour" | "weekly" | "premium_requests" | "ai_credits";
/** What a Copilot account is entitled to; `unknown` is never zero usage. */
export type QuotaEntitlement = "limited" | "unlimited" | "unknown";

/** One window over the threshold when the wait was last checked. */
export interface QuotaBlockingWindow {
	kind: QuotaWindowKind;
	/** A model family the window is limited to (e.g. `opus`), or null for the whole account. */
	scope: string | null;
	/** The provider's unrounded value (90.4 is over 90). */
	usedPercent: number;
	/** When the window resets (ISO 8601 UTC), or null when the provider did not say. */
	resetsAt: string | null;
}

/** What was deferred: the step's own work, its judge, a retry, a branch agent, a recovery. */
export interface QuotaWaitOperation {
	kind: "exec" | "judge" | "retry" | "timeout_retry" | "branch" | "recovery";
	phase: "exec" | "judge" | "on_success" | "on_failure";
	/** A ▶ run (outside the sequential engine). */
	manual: boolean;
	branch: "on_success" | "on_failure" | null;
}

/** A workflow's quota wait as the API serialises it (`publicQuotaWait`), without the replay data. */
export interface QuotaWait {
	id: string;
	runner: QuotaRunner;
	/** The harness whose usage-protection settings deferred the launch (its effective runner; K3). */
	harness: QuotaRunner;
	model: string | null;
	/** An opaque hash of the account, never an email or an id. */
	accountKey: string | null;
	/** The deferred step. */
	stepId: string;
	operation: QuotaWaitOperation;
	/** One line, e.g. "claude five_hour 91% > 90%". */
	reason: string;
	thresholdPercent: number;
	/** The harness's effective threshold the wait was last checked against (= thresholdPercent; K3). */
	effectiveThreshold: number;
	blockingWindows: QuotaBlockingWindow[];
	since: string;
	lastCheckAt: string;
	nextCheckAt: string;
	checks: number;
	pausedByOperator: boolean;
	/**
	 * Where the wait came from (optional; absent on an ordinary wait and from an
	 * older hub): "queued" — a run already sent to the bridge was deferred when
	 * its turn came; "usage_limit" — the provider's usage limit cut a run while
	 * it was working, and the hub continues it after the reset.
	 */
	origin?: QuotaWaitOrigin;
}

/** `QuotaWait.origin`: a deferred queued run, or a run cut by the usage limit. */
export type QuotaWaitOrigin = "queued" | "usage_limit";

/** A harness with its own usage-protection settings: the runners with quota readings (K3). */
export type QuotaHarness = QuotaRunner;

/** Whether a harness's effective values come from its own overrides or all from the global ones (K3). */
export type QuotaSettingsSource = "override" | "inherit";

/** One harness in GET /api/settings/quota (contract row K3). */
export interface QuotaHarnessSettings {
	/** The harness's own switch; null = inherit the global one. */
	enabled: boolean | null;
	/** The harness's own threshold (an integer from 1 to 100); null = inherit the global default. */
	threshold: number | null;
	/** Whether launches on this harness are checked: false whenever the global switch is off. */
	effectiveEnabled: boolean;
	/** The threshold launches on this harness are checked against. */
	effectiveThreshold: number;
	/** "override" when the harness sets enabled and/or threshold itself; "inherit" when both are null. */
	source: QuotaSettingsSource;
}

/** Settings → Quota: GET /api/settings/quota and the PUT answer (contract row K3). */
export interface QuotaSettings {
	/** The global switch. Off: every launch goes ahead without a reading, the per-harness values are kept. */
	enabled: boolean;
	/** The global default threshold (90 initially): a window blocks a launch only when strictly above it. */
	threshold: number;
	/** The same value as `threshold`, for clients written before K3. The UI reads `threshold`. */
	thresholdPercent: number;
	harnesses: Record<QuotaHarness, QuotaHarnessSettings>;
}

/** PUT /api/settings/quota (K3): any part; a field left out keeps its stored value, null on a harness field = inherit. */
export interface QuotaSettingsInput {
	enabled?: boolean;
	threshold?: number;
	harnesses?: Partial<Record<QuotaHarness, { enabled?: boolean | null; threshold?: number | null }>>;
}

/** Why a reading is not `ok` (docs/quota.md "Reason codes"): always "unknown", never "limited". */
export type QuotaReason =
	| "not_logged_in"
	| "token_expired"
	| "unsupported_auth"
	| "cli_missing"
	| "timeout"
	| "malformed"
	| "http_error"
	| "rate_limited"
	| "provider_error";

/** `ok` fresh; `stale` the same account's last good windows after a failed refresh; `unavailable` no usable reading. */
export type QuotaReadingStatus = "ok" | "stale" | "unavailable";

/** One usage window of a reading (contract row Q1). */
export interface QuotaReadingWindow {
	kind: QuotaWindowKind;
	scope: string | null;
	/** Exactly as the provider reports it: no rounding, no clamping. */
	usedPercent: number;
	resetsAt: string | null;
	windowMinutes: number | null;
}

/**
 * A runner's quota reading (GET /api/quota, contract rows Q1/Q6). Carries no
 * token, email, account id, credential path or raw provider output:
 * `accountKey` is an opaque hash and `plan` only a plan name.
 */
export interface QuotaReading {
	runner: QuotaRunner;
	accountKey: string | null;
	plan: string | null;
	status: QuotaReadingStatus;
	reason: QuotaReason | null;
	source: "codex-app-server" | "claude-oauth-usage" | "copilot-account-quota" | "simulated";
	fetchedAt: string | null;
	ageSeconds: number | null;
	windows: QuotaReadingWindow[];
	/** Copilot readings only. Without a `limited` entitlement there are no windows. */
	entitlement?: QuotaEntitlement;
}

/** POST /api/workflows/:id/quota-wait/recheck (contract row G4). */
export interface QuotaRecheckResult {
	/** True when the deferred launch was started (the wait is then gone). */
	resumed: boolean;
	quotaWait: QuotaWait | null;
}

// --- Targets (hub/targets-store.ts; GET/POST /api/targets…) -------------------

/** A Target's stored status. A paused planner is the separate `plannerPaused` flag. */
export type TargetStatus = "draft" | "active" | "achieved" | "abandoned";
/** What a Target shows: `paused` while it is active and its planner is paused. */
export type TargetDisplayStatus = TargetStatus | "paused";
/** Derived from the milestone's workflows on every read; only `skipped` is set by hand. */
export type MilestoneStatus = "skipped" | "planned" | "failed" | "done" | "waiting" | "ready" | "running";
export type MilestoneCreator = "operator" | "planner";
export type TargetLogKind = "wake" | "decision" | "release" | "fail" | "operator";
export type TargetArchivedFilter = "exclude" | "include" | "only";

export interface MilestoneRef {
	id: string;
	position: number;
	title: string;
	status: MilestoneStatus;
}

/** One row of GET /api/targets. */
export interface TargetSummary {
	id: string;
	name: string;
	status: TargetStatus;
	displayStatus: TargetDisplayStatus;
	plannerPaused: boolean;
	plannerWorkflowId: string | null;
	milestoneCount: number;
	milestonesDone: number;
	/** One per milestone, in position order. */
	milestoneStatuses: MilestoneStatus[];
	/** The first milestone that is neither done nor skipped. */
	currentMilestone: MilestoneRef | null;
	updatedAt: string;
	archivedAt?: string | null;
}

export interface MilestoneWorkflow {
	id: string;
	name: string;
	status: WorkflowStatus;
	/** 1-based place in the milestone. */
	order: number;
	progress: { total: number; done: number; failed: number; pct: number };
}

export interface TargetMilestone {
	id: string;
	position: number;
	title: string;
	description: string;
	createdBy: MilestoneCreator;
	skipped: boolean;
	status: MilestoneStatus;
	workflows: MilestoneWorkflow[];
	/** The milestone's latest release. */
	release: { id: string; version: string; tag: string; createdAt: string } | null;
}

export interface TargetReleaseLink {
	label: string;
	url: string;
}

export interface TargetRelease {
	id: string;
	milestoneId: string;
	version: string;
	tag: string;
	notes: string;
	links: TargetReleaseLink[];
	createdAt: string;
}

export interface TargetLogEntry {
	id: string;
	kind: TargetLogKind;
	milestoneId: string | null;
	message: string;
	createdAt: string;
}

/** Why the hub wakes a Target's planner. */
export type TargetWakeReason = "milestone_done" | "milestone_failed" | "operator_note";

/** A wake the hub has not delivered to the planner yet: it is paused, or the wake is about to go out. */
export interface QueuedWake {
	id: string;
	milestoneId: string | null;
	reason: TargetWakeReason;
	/** The note for an operator note; the event's headline for a milestone. */
	summary: string;
	createdAt: string;
}

/**
 * Why Start Target does not apply, or where its launch stands (hub/target-start.ts,
 * `startStateOf`). `blocked` names the blocker in `reason`; `failed` and
 * `unconfirmed` carry the cause in `message` and the time in `at`.
 */
export type TargetStartBlockReason =
	| "target_archived"
	| "no_planner"
	| "planner_archived"
	| "planner_scheduled"
	| "planner_paused"
	| "planner_workflow_paused"
	| "planner_failed"
	| "no_pending_work"
	| "nothing_selected"
	| "target_paused";
export type TargetStart =
	| { state: "ready"; reason: null; message: string; at: null }
	| { state: "blocked"; reason: TargetStartBlockReason; message: string; at: null }
	| { state: "starting"; reason: null; message: string; at: string | null }
	| { state: "failed"; reason: null; message: string; at: string }
	| { state: "unconfirmed"; reason: null; message: string; at: string };

/** One piece of work launched before a Target pause that has not finished. */
export interface TargetPauseRunning {
	workflowId: string;
	workflowName: string;
	stepId: string | null;
	/** The step's place in its workflow, counted from 1 (absent on a hub that predates it). */
	stepNumber?: number | null;
	kind: "step" | "judge" | "pipeline" | "branch" | "recovery";
}

/** One operation a Target pause holds, in the order it was held. */
export interface TargetPauseHeld {
	workflowId: string;
	workflowName: string;
	stepId: string | null;
	/** The step's place in its workflow, counted from 1; null for the engine's next step (absent on a hub that predates it). */
	stepNumber?: number | null;
	kind: "exec" | "judge" | "retry" | "timeout_retry" | "branch" | "recovery" | "pipeline";
	at: string;
}

/**
 * `pause` of a Target's detail: `pausing` while something launched before the pause is still in flight, `paused`
 * while it holds, and `resuming` while the work it held is being launched again (its `message` says why it waits,
 * or is null).
 */
export interface TargetPause {
	state: "pausing" | "paused" | "resuming";
	at: string;
	running: TargetPauseRunning[];
	held: TargetPauseHeld[];
	/** Why a resuming Target waits (the broker does not answer); null otherwise (absent on a hub that predates it). */
	message?: string | null;
}

/** What the Pause Target control offers now: the operator's pause, or its end (absent on a hub that predates it). */
export type TargetPauseAction = "pause" | "resume";

/** GET /api/targets/:id. */
export interface TargetDetail {
	id: string;
	name: string;
	status: TargetStatus;
	displayStatus: TargetDisplayStatus;
	plannerPaused: boolean;
	goal: string;
	doneCriteria: string;
	instructions: string;
	workdirs: string[];
	releaseTagPattern: string;
	planner: { workflowId: string; name: string; status: WorkflowStatus } | null;
	milestones: TargetMilestone[];
	/** Newest first. */
	releases: TargetRelease[];
	/** Newest first, at most 200. */
	log: TargetLogEntry[];
	/** Wakes not delivered yet, oldest first (absent on a hub before planner wakes). */
	queuedWakes?: QueuedWake[];
	/** Start Target's state; null when Start does not apply, absent on a hub that predates it. */
	start?: TargetStart | null;
	/** The pause of the whole Target; null when it is not paused, absent on a hub that predates it. */
	pause?: TargetPause | null;
	/** The Pause Target / Resume Target control: `pause`, `resume`, or null; absent on a hub that predates it. */
	pauseAction?: TargetPauseAction | null;
	createdAt: string;
	updatedAt: string;
	archivedAt?: string | null;
}

/** POST/PATCH /api/targets body: only the fields sent change. */
export interface TargetInput {
	name?: string;
	goal?: string;
	doneCriteria?: string;
	instructions?: string;
	workdirs?: string[];
	releaseTagPattern?: string;
	status?: TargetStatus;
	archived?: boolean;
}

export interface MilestoneInput {
	title?: string;
	description?: string;
	/** 1-based; the ones from there on move down. Absent = at the end. */
	position?: number;
	skipped?: boolean;
}

export interface TargetReleaseInput {
	milestoneId: string;
	version: string;
	tag?: string;
	notes?: string;
	links?: TargetReleaseLink[];
}

export interface TargetLogInput {
	kind: TargetLogKind;
	message: string;
	milestoneId?: string;
}

export interface DeletedTarget {
	ok: true;
	unlinkedWorkflowIds: string[];
	archivedPlannerId: string | null;
}

/**
 * When a schedule runs, in its own timezone's wall clock (the hub's
 * hub/schedule.ts `ScheduleSpec`). `at` is local "YYYY-MM-DDTHH:mm", `time`
 * local "HH:mm", `days` 0 = Sunday … 6 = Saturday.
 */
export type ScheduleSpec =
	| { kind: "once"; at: string }
	| { kind: "daily"; time: string }
	| { kind: "weekly"; days: number[]; time: string };

export type ScheduleKind = ScheduleSpec["kind"];

/**
 * Where an instance stands in its series: `armed` is the next execution (it
 * can't be run by hand), `fired` a past run, `missed` a `once` the hub was
 * offline for (Run now / Reschedule / Dismiss), `broken` a series whose next
 * run couldn't be created, `cancelled` a former schedule that is a normal
 * workflow again.
 */
export type ScheduleState = "armed" | "fired" | "missed" | "broken" | "cancelled";

/** The `schedule` object on a workflow (GET /api/workflows/:id and the list). */
export interface WorkflowSchedule {
	seriesId: string;
	seriesName: string | null;
	spec: ScheduleSpec | null;
	timezone: string | null;
	/** Whether each run gets a reference to the previous run's results. */
	includePrevious: boolean;
	state: ScheduleState | null;
	/** The occurrence this instance runs (or ran) for. */
	scheduledFor: string | null;
	nextRunAt: string | null;
	previousInstanceId: string | null;
	previousRunBlock: string | null;
	/** `server`: created from the server and managed there only — read-only here (409 server_managed). */
	managedBy: "local" | "server";
	announcedAt: string | null;
}

/** Body of PUT /api/workflows/:id/schedule (and of a missed once's reschedule). */
export interface ScheduleInput {
	spec: ScheduleSpec;
	timezone: string;
	includePrevious: boolean;
}

/** One field error of a 400 `invalid_schedule`. */
export interface ScheduleFieldError {
	field: "spec" | "kind" | "at" | "time" | "days" | "timezone" | "includePrevious";
	message: string;
}

/** POST /api/schedule/preview — up to three next runs, as ISO and as the zone's wall clock. */
export interface SchedulePreview {
	timezone: string;
	occurrences: { at: string; local: string }[];
}

/** What a schedule notice reports (the hub's `SCHEDULE_NOTICE_KINDS`). */
export type ScheduleNoticeKind = "missed" | "skipped" | "broken" | "failed";

/**
 * GET /api/schedule-notices — something about a scheduled run the operator
 * should know, kept until acknowledged: runs missed while the hub was offline,
 * a run skipped (`reason` busy / forbidden / stale), a broken series, a failed
 * scheduled run. `detail.message` is the hub's own sentence for it.
 */
export interface ScheduleNotice {
	id: string;
	workflowId: string | null;
	seriesId: string | null;
	kind: ScheduleNoticeKind;
	reason: string | null;
	detail: { message?: string; critical?: boolean; [key: string]: unknown };
	createdAt: string;
	acknowledgedAt: string | null;
}

/** GET /api/workflows/:id/schedule — the series plus every instance of it. */
export interface WorkflowScheduleDetail {
	schedule: WorkflowSchedule | null;
	nextRunAt: string | null;
	instances: {
		id: string;
		name: string;
		status: WorkflowStatus;
		scheduleState: ScheduleState | null;
		scheduledFor: string | null;
	}[];
}

/**
 * What a step row IS. `task` is one the operator wrote — everything the UI has
 * ever shown. `context` is the hub-owned step that delivers the workflow's
 * conversation context as its own turn before every other step: it's pinned
 * above the list, kept out of the run selection and the progress count, and
 * every mutating action on it is refused by the server. `command` runs a
 * pipeline and no agent. `standalone` runs an agent OUTSIDE the workflow's
 * conversation: in a session of its own, with its own agent, model, permissions
 * and sandbox, and its output is handed to the next agent step.
 */
export type StepKind = "task" | "context" | "command" | "standalone";

/**
 * What a standalone step sets for itself. Null = inherited from its workflow.
 * Null on every other kind of step, and absent from a hub that predates it.
 */
export interface StandaloneSettings {
	standaloneRunner: string | null;
	/** A model id enabled for the agent the step runs on. */
	standaloneModel: string | null;
	/** One of `STANDALONE_PERMISSION_MODES`. */
	standalonePermissionMode: string | null;
	/** One of `SANDBOXES`. */
	standaloneSandbox: string | null;
	/**
	 * A level of the agent the step runs on (`efforts` of GET /api/runners). Null
	 * = inherited. Optional, unlike the four above: absent from an older hub, and
	 * then the forms must not send it (see `standaloneSettings`).
	 */
	standaloneEffort?: string | null;
}

/** What a standalone step runs with once everything it inherits is filled in. */
export interface StandaloneEffective {
	runner: string;
	/** Null = the CLI's default. */
	model: string | null;
	/** Null = the CLI's default. Absent on an older hub. */
	effort?: string | null;
	permissionMode: string;
	sandbox: string;
}

/** Theme colours for sticky notes on steps. */
export const STEP_NOTE_THEMES = ["warning", "success", "neutral"] as const;
export type StepNoteTheme = (typeof STEP_NOTE_THEMES)[number];

/** Who wrote a step note: the operator in the UI, or an agent through the MCP `add_step_note` tool. */
export type StepNoteSource = "operator" | "agent";

export interface StepNote {
	id: string;
	content: string;
	theme: StepNoteTheme;
	source: StepNoteSource;
	createdAt: string;
	updatedAt: string;
}

/** Inline note on a template step (no timestamps — copied when the template is used). */
export interface TemplateStepNote {
	id: string;
	content: string;
	theme: StepNoteTheme;
}

export interface Step extends Partial<StandaloneSettings> {
	id: string;
	workflowId: string;
	/**
	 * The agent, model and effort the step's last run was dispatched with, or null
	 * before its first run. Absent on an older hub, which says nothing about it.
	 */
	ranWith?: RanWith | null;
	/** See `StepKind`. Absent on a server that predates it, hence the default at every read site. */
	kind: StepKind;
	orderIndex: number;
	description: string;
	status: StepStatus;
	result: string | null;
	error: string | null;
	sessionId: string | null;
	createdAt: string;
	startedAt: string | null;
	/** When the step was accepted by the broker as `queued` (awaiting the workdir lock / its `started` callback). Null once it has started or for steps never dispatched. */
	queuedAt: string | null;
	finishedAt: string | null;
	manualRun: boolean;
	/** The per-step gate: when on, the step holds at `waiting` once its work is accepted, until a human presses Continue. */
	manualReview: boolean;
	/** On (the default): the step's work is delegated to a subagent. Off: it runs inline in the shared conversation. */
	useSubagent: boolean;
	acceptanceCriteria: string | null;
	/** Images pinned to this step's two inputs; filter by `field` to split them. */
	attachments: Attachment[];
	/** For a command step: the pipeline it runs, its inputs, and whether that pipeline is approved. */
	pipelineId?: string | null;
	pipelineInputs?: Record<string, string> | null;
	/** A command step's branch agents: a task run when the pipeline passes, and one run after each failed run. Null = none. */
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
	pipeline?: { id: string; name: string | null; trusted: boolean } | null;
	/**
	 * A standalone step's four settings with the inherited ones filled in. Null for
	 * every other kind, and when the workflow's hook is not on this machine.
	 */
	standaloneEffective?: StandaloneEffective | null;
	/**
	 * Whether the main conversation has a standalone step's output yet. Null for
	 * every other kind, and until the step is done with one.
	 */
	outputDelivered?: boolean | null;
	maxRetries: number;
	retryIntervalSeconds: number;
	retryCount: number;
	/** Failure recovery: when on, a step that fails for good gets a recovery agent that fixes the plan and relaunches the workflow. Absent on an older hub. */
	recoverOnFailure?: boolean;
	/** How many recoveries this step may use (default 1). */
	maxRecoveries?: number;
	/** How many it has used (hub-owned; reset by a restart). */
	recoveryCount?: number;
	/** When the next attempt of a retry wait is due (ISO-8601 UTC). Only meaningful while `pending`; null or absent otherwise. */
	retryAt?: string | null;
	phase: StepPhase;
	selected: boolean;
	/** True when this status was forced by a human rather than reported by a run. */
	statusManual: boolean;
	statusManualAt: string | null;
	/** When the step's agent was last seen doing something (mtime of the freshest artifact its harness wrote). Null unless it has run. */
	lastProgressAt: string | null;
	/** Which artifact that signal came from. */
	lastProgressKind: ProgressKind | null;
	/** Derived watchdog state — null for anything that isn't `running`. */
	activity: StepActivity | null;
	/** Sticky notes attached to this step. */
	notes: StepNote[];
	/** Why this step is queued — only when `status` is `queued`. */
	queuedReason?: QueuedReason;
	/** Which step holds the workdir lock — only when `queuedReason` is `workdir_lock`. */
	queueBlocker?: QueueBlocker;
}

/**
 * Input for creating or editing a step note. `source` is read by the add route
 * only (missing means operator); the edit route never changes a note's source.
 */
export interface StepNoteInput {
	content: string;
	theme?: StepNoteTheme;
	source?: StepNoteSource;
}

/** Where the hub saw the agent's last sign of life (see the hub's progress.ts). */
export type ProgressKind = "transcript" | "session-file" | "run-log";

/**
 * How alive a `running` step looks. Deliberately separate from `StepStatus`:
 * the badge/progress bar still key off the DB status, and this only adds the
 * "is it actually doing anything?" dimension the old wall-clock timeout lacked.
 */
export type StepActivityState = "running-active" | "running-idle" | "stalled" | "timed-out-hard";

export interface StepActivity {
	state: StepActivityState;
	lastProgressAt: string | null;
	lastProgressKind: ProgressKind | null;
	idleSeconds: number;
	elapsedSeconds: number;
}

export interface TemplateStep extends Partial<StandaloneSettings> {
	description: string;
	acceptanceCriteria: string | null;
	/** Seeds the same flag on the real steps this template creates. */
	manualReview: boolean;
	/** Seeds the subagent toggle on the real steps this template creates. */
	useSubagent: boolean;
	maxRetries: number;
	retryIntervalSeconds: number;
	/** Seeds Failure recovery on the steps this template creates (absent = off / 1). */
	recoverOnFailure?: boolean;
	maxRecoveries?: number;
	/** Sticky notes copied onto workflow steps when this template is used. */
	notes?: TemplateStepNote[];
	/** A template step is an agent step unless this says `command` or `standalone` (see `StepKind`). */
	kind?: StepKind;
	/** Required for a command step: the pipeline it runs. */
	pipelineId?: string | null;
	pipelineInputs?: Record<string, string> | null;
	/** A command step's branch-agent tasks. Absent or null = no agent. */
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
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
	origin?: "local" | "server";
	/** False when a server copy is revoked or the owner cannot use synced resources. */
	usable?: boolean;
	/** True when the server dropped this copy from the role's catalog. */
	revoked?: boolean;
	createdAt: string;
	updatedAt: string;
}

/**
 * The file a template export downloads and an import reads back (the hub's
 * `buildTemplateBundle` in template-bundle.ts, and `parseTemplateBundle` in db.ts).
 *
 * No id and no timestamps per template: those describe a row on the machine
 * that exported it, and the importing hub mints its own. `schemaVersion` is
 * what lets a future field be added without a file from an older hub becoming
 * unreadable — the hub refuses only a version NEWER than the one it knows.
 */
export interface TemplateBundleEntry {
	name: string;
	tags: string[];
	steps: TemplateBundleStep[];
	tcpIds: string[];
	tcpSelections: TcpSelection[];
	resourceSelections: ResourceSelection[];
}

/**
 * A command step in a bundle names its pipeline by `pipelineRef` (a `pipelines`
 * entry of the same file). A version 1 file names it by `pipelineId` instead.
 */
export type TemplateBundleStep = Omit<TemplateStep, "pipelineId"> & {
	pipelineId?: string | null;
	pipelineRef?: string;
};

/** A pipeline embedded in a version 2 bundle. `ref` is local to the file, not a hub id. */
export interface TemplateBundlePipeline {
	ref: string;
	name: string;
	tags: string[];
	source: string;
	/** Informational: the importing hub recomputes it from `source`. */
	sourceHash: string;
}

export interface TemplateBundle {
	kind: "target.templates";
	schemaVersion: number;
	exportedAt: string;
	templates: TemplateBundleEntry[];
	/** Version 2: every pipeline the templates' command steps use, each listed once. */
	pipelines?: TemplateBundlePipeline[];
}

/** What an import did with one embedded pipeline. `created` rows are always untrusted. */
export interface TemplateBundlePipelineResult {
	ref: string;
	action: "created" | "reused";
	pipeline: PipelineSummary;
}

/**
 * Something the import did not do exactly as written, but did not refuse. Shown
 * to the operator as a warning. `unresolved_pipeline` means a command step has no
 * pipeline (`pipelineId: null`); `pipeline_name_conflict` means a local pipeline
 * with the same name but different text exists, and the bundle's text was created
 * as its own pipeline.
 */
export type TemplateImportWarning =
	| { code: "pipeline_name_conflict"; ref: string; name: string }
	| {
			code: "unresolved_pipeline";
			template: string;
			stepIndex: number;
			reason: "missing_ref" | "unknown_id";
	  };

/** The answer to `POST /api/templates/import`. */
export interface TemplateImportResult {
	templates: Template[];
	pipelines: TemplateBundlePipelineResult[];
	warnings: TemplateImportWarning[];
}

/** Which tools from an TCP pack are attached. Null/empty toolNames = all tools. */
export interface TcpSelection {
	tcpId: string;
	toolNames?: string[] | null;
}

export interface TcpToolInput {
	name: string;
	placeholder: string;
	description: string;
	required?: boolean;
}

export interface TcpTool {
	name: string;
	description: string;
	requestTemplate: string;
	inputs: TcpToolInput[];
	tokens: Record<string, string>;
}

export interface Tcp {
	id: string;
	name: string;
	tags: string[];
	tools: TcpTool[];
	/** `server` copies are pushed by remote sync and are read-only locally. */
	origin?: "local" | "server";
	/** False when a server copy is revoked or the owner cannot use synced resources. */
	usable?: boolean;
	/** True when the server dropped this copy from the role's catalog. */
	revoked?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface TcpBundleEntry {
	name: string;
	tags: string[];
	tools: TcpTool[];
}

export interface TcpBundle {
	kind: "target.tcps";
	schemaVersion: number;
	exportedAt: string;
	tcps: TcpBundleEntry[];
}

export interface TcpInput {
	name: string;
	tags: string[];
	tools: TcpTool[];
}

export interface TcpUsageWorkflow {
	id: string;
	name: string;
	contextInjected: boolean;
	toolNames: string[] | null;
}

export interface TcpUsageTemplate {
	id: string;
	name: string;
	toolNames: string[] | null;
}

export interface TcpUsage {
	workflows: TcpUsageWorkflow[];
	templates: TcpUsageTemplate[];
}

// --- RCI (Resources Context Injection) ---
//
// A Resource Set is to resources what a TCP pack is to tools: the unit an operator
// attaches to a workflow or a template. The shapes mirror the TCP ones on
// purpose — the panels, pickers and confirm dialogs are the same interactions.
//
// A resource is Markdown: a skill, an agent definition, or a reference
// document. The kind is a label — all three are injected the same way.

/** Which resources from a set are attached. Null/empty resourceNames = all resources. */
export interface ResourceSelection {
	resourceSetId: string;
	resourceNames?: string[] | null;
}

/** A file that ships inside a resource folder (references/, evals/, scripts/…). */
export interface ResourceFile {
	path: string;
	content: string;
}

export type ResourceKind = "skill" | "agent" | "doc";

export interface Resource {
	name: string;
	description: string;
	kind: ResourceKind;
	/** File name the body is written back as: SKILL.md, code-reviewer.md, … */
	entryFile: string;
	/** The Markdown file, frontmatter included — this is what gets injected. */
	content: string;
	files: ResourceFile[];
}

export interface ResourceSet {
	id: string;
	name: string;
	tags: string[];
	resources: Resource[];
	/** `server` copies are pushed by remote sync and are read-only locally. */
	origin?: "local" | "server";
	/** False when a server copy is revoked or the owner cannot use synced resources. */
	usable?: boolean;
	/** True when the server dropped this copy from the role's catalog. */
	revoked?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface ResourceSetInput {
	name: string;
	tags: string[];
	resources: Resource[];
}

export interface ResourceSetUsageWorkflow {
	id: string;
	name: string;
	contextInjected: boolean;
	resourceNames: string[] | null;
}

export interface ResourceSetUsageTemplate {
	id: string;
	name: string;
	resourceNames: string[] | null;
}

export interface ResourceSetUsage {
	workflows: ResourceSetUsageWorkflow[];
	templates: ResourceSetUsageTemplate[];
}

export interface CatalogSyncDomainResult {
	added: number;
	updated: number;
	removed: number;
	revoked: number;
	skipped: number;
	syncedAt: string;
}

export interface CatalogSyncResult {
	templates: CatalogSyncDomainResult;
	tcp_tools: CatalogSyncDomainResult;
	resource_sets: CatalogSyncDomainResult;
	/** Absent in results saved before the pipelines domain existed. */
	pipelines?: CatalogSyncDomainResult;
}

export interface CatalogSyncStatus {
	syncedAt: string | null;
	templates: CatalogSyncDomainResult | null;
	tcp_tools: CatalogSyncDomainResult | null;
	resource_sets: CatalogSyncDomainResult | null;
	pipelines?: CatalogSyncDomainResult | null;
}

/**
 * Per-channel notification config, keyed by channel id.
 *
 * Slack is the only channel that's been specified, so it's the only one here —
 * the remaining ways to receive notifications were asked for but never
 * described, and inventing their fields would put controls on the page that
 * save nothing. A new channel is a new key (here and in the hub's db.ts).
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

/** Payload accepted by PUT /api/settings/notifications (a full replace). */
export interface NotificationSettingsInput {
	enabled: boolean;
	channels: NotificationChannels;
}

/**
 * Slack delivery tokens (xoxc / xoxd).
 *
 * Flags are always present. Effective `xoxc` / `xoxd` strings are only included
 * when the GET was made with admin auth (Settings seeding); unauthenticated /
 * flags-only consumers never see them.
 */
export interface SlackDeliverySettings {
	xoxcConfigured: boolean;
	xoxdConfigured: boolean;
	updatedAt: string | null;
	/** True while the hub is still using usable `.env` tokens (nothing saved here yet). */
	envConfigured: boolean;
	/** Effective token — only present on admin-authenticated GET. */
	xoxc?: string;
	/** Effective token — only present on admin-authenticated GET. */
	xoxd?: string;
}

/** Payload accepted by PUT /api/settings/notifications/slack-credentials. */
export interface SlackDeliverySettingsInput {
	/** Omit or leave empty to keep the stored xoxc token. */
	xoxc?: string;
	/** Omit or leave empty to keep the stored xoxd token. */
	xoxd?: string;
}

/**
 * Result of POST /api/settings/notifications/test — same shape as the hub's
 * NotificationResult (expected Slack failures are `sent: false`, not HTTP 500).
 */
export type NotificationConnectionTestResult =
	| { sent: true }
	| { sent: false; reason: string; detail?: string };

/** The actions a hub shortcut can be bound to — the five the hub ships with. */
export type ShortcutAction =
	| "focusWorkflow"
	| "toggleDictation"
	| "createWorkflow"
	| "continueStep"
	| "startWorkflow";

/** A single shortcut binding: the letter that fires the action (lowercased). */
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

/** Payload accepted by PUT /api/settings/shortcuts (a full replace). */
export interface ShortcutSettingsInput {
	/** Omit to keep whatever is already stored. */
	enabled?: boolean;
	bindings: Record<ShortcutAction, ShortcutBinding>;
}

/** Conversation privacy when reporting activity to a central server. */
export type ConversationReportMode = "off" | "digest" | "full";

export const CONVERSATION_REPORT_MODES = ["off", "digest", "full"] as const;

/** Activity-reporting preferences (ingest URL and related knobs). */
export interface ReportSettings {
	enabled: boolean;
	url: string;
	/** Whether a bearer token is stored — the secret itself is never returned. */
	tokenConfigured: boolean;
	intervalMs: number;
	includeConversations: ConversationReportMode;
	updatedAt: string | null;
	/** True while the hub is still reading these values from `.env`. */
	envConfigured: boolean;
}

/** Docker-friendly hub networking (0.0.0.0 bind + sandboxHost). */
export interface DockerFriendlySettings {
	dockerFriendlyHub: boolean;
	updatedAt: string | null;
	/** True while behaviour is still driven by `TARGET_HUB_DOCKER_FRIENDLY` in `.env`. */
	envConfigured: boolean;
}

/** Payload accepted by PUT /api/settings/docker-friendly. */
export interface DockerFriendlySettingsInput {
	dockerFriendlyHub: boolean;
}

/** Default docker bind-mount paths (Settings). */
export interface DockerMountSettings {
	mounts: string[];
	updatedAt: string | null;
}

export interface DockerMountSettingsInput {
	mounts: string[];
}

/** Top-level TCP / RCI catalog visibility in the header nav. */
export interface UiSettings {
	showTcpCatalog: boolean;
	showRciCatalog: boolean;
	updatedAt: string | null;
}

export interface UiSettingsInput {
	showTcpCatalog: boolean;
	showRciCatalog: boolean;
}

/** GET /api/settings/archive — completed/failed workflows idle this many days are auto-archived; 0 = off. */
export interface ArchiveSettings {
	archive_after_days: number;
	updatedAt: string | null;
}

/** Payload accepted by PUT /api/settings/archive (a non-negative integer, else 400). */
export interface ArchiveSettingsInput {
	archive_after_days: number;
}

/** `GET /api/workflows?archived=` — which workflows the list returns (server default: `exclude`). */
export type ArchivedFilter = "exclude" | "include" | "only";

/** Payload accepted by PUT /api/settings/report (a full replace). */
export interface ReportSettingsInput {
	enabled: boolean;
	url: string;
	/** Omit or leave empty to keep the stored token. */
	token?: string;
	intervalMs: number;
	includeConversations: ConversationReportMode;
}

export interface SyncSettings {
	enabled: boolean;
	updatedAt: string | null;
}

/** Redacted optional-server link state; credentials never cross the hub API. */
export type DeviceLinkState =
	| "local_unconfigured"
	| "awaiting_authorization"
	| "connected"
	| "temporarily_disconnected"
	| "relink_required"
	| "disconnected_locally";

export interface DeviceLinkStatus {
	state: DeviceLinkState;
	origin: string | null;
	deviceName: string | null;
	deviceId: string | null;
	scopes: Array<"ingest:write" | "sync:write">;
	credentialVersion: number | null;
	createdAt: string | null;
	connectedAt: string | null;
	lastRemoteActivityAt: string | null;
	legacy: { reportingConfigured: boolean; syncConfigured: boolean };
	remoteCleanupPending: boolean;
	reason: "none" | "local_identity_unavailable" | "sync_registration_failed" | "remote_transport_unavailable";
}

export type DeviceLinkOutcomeCode =
	| "browser_opened"
	| "open_browser_manually"
	| "waiting_for_approval"
	| "connected"
	| "approval_denied"
	| "approval_expired"
	| "cancelled"
	| "server_unavailable"
	| "relink_required";

export interface DeviceLinkOutcome {
	status: DeviceLinkStatus;
	code: DeviceLinkOutcomeCode;
	browserUrl?: string;
}

/**
 * Client-scoped permission IDs from target-server's `client.*` catalogue.
 * The workflow-agent setting `PermissionMode` (acceptEdits / …) is unrelated.
 */
export const CLIENT_PERMISSIONS = [
	"client.read",
	"client.workflows.create",
	"client.workflows.steps.add",
	"client.workflows.steps.edit",
	"client.workflows.manage",
	"client.workflows.execute",
	"client.templates.create",
	"client.templates.edit",
	"client.templates.delete",
	"client.templates.import",
	"client.templates.export",
	"client.tcp-tools.create",
	"client.tcp-tools.edit",
	"client.tcp-tools.delete",
	"client.tcp-tools.import",
	"client.tcp-tools.export",
	"client.rci.create",
	"client.rci.edit",
	"client.rci.delete",
	"client.rci.import",
	"client.rci.export",
] as const;

export type ClientPermission = (typeof CLIENT_PERMISSIONS)[number];

/** Owner-role enforcement mode from GET /api/permissions. */
export type PermissionsMode = "unrestricted" | "enforced" | "read_only";

export interface PermissionCatalogEntry {
	id: string;
	label: string;
	description: string;
}

export interface PermissionCatalogGroup {
	id: string;
	scope: string;
	label: string;
	description: string;
	permissions: PermissionCatalogEntry[];
}

/** Body of GET /api/permissions. */
export interface PermissionsState {
	mode: PermissionsMode;
	linkState: DeviceLinkState;
	ownerId: string | null;
	permissions: string[];
	granted: { groups: PermissionCatalogGroup[] };
	receivedAt: string | null;
	staleAfter: string | null;
}

/** Token usage for the workflow's session, read off the harness transcript. */
export interface TokenUsage {
	turns: number;
	contextTokens: number;
	/** True when `contextTokens` is the hub's estimate, not the harness's own reading (Cursor — see hub/transcript.ts). */
	contextEstimated: boolean;
	/** Derived from `model`, not a constant — see hub/models.ts. */
	contextWindow: number;
	/** Model id the last turn ran on, as the harness wrote it; null before the first turn. */
	model: string | null;
	totalInputTokens: number;
	outputTokens: number;
	includesSubagents: boolean;
	/** ISO timestamp of the last compaction of this conversation, or null if it was never compacted. */
	lastCompactionAt: string | null;
	compactions: number;
}

export interface SessionInfo {
	sessionId: string | null;
	harness: string | null;
	sandbox: Sandbox;
	image: string | null;
	usage: TokenUsage | null;
	/** Latest compaction boundary the hub has recorded for this workflow. */
	lastCompactionAt: string | null;
	/** A compaction the next step hasn't re-injected the conversation context for yet. */
	compactionPending: boolean;
}

/**
 * One step's own conversation, from GET .../steps/:stepId/conversation: what
 * "Open conversation" would open, without opening it. `SessionInfo` above is
 * always the workflow's MAIN conversation, so for a standalone step, which runs
 * in a session of its own, this is the only place to look.
 */
export interface StepConversation {
	/** Null until the step has reported a session. */
	sessionId: string | null;
	harness: string | null;
	model: string | null;
	workdir: string | null;
	sandbox: Sandbox;
	image: string | null;
	usage: TokenUsage | null;
	/** Null when there is no transcript to read on this machine. */
	preview: ConversationPreview | null;
	/** The command that resumes it in a terminal; null when there is none. */
	resumeCommand: string | null;
}

/** One level of the server-side directory listing (GET /api/fs/dirs). */
export interface DirListing {
	/** Absolute, resolved path of the listed directory. */
	path: string;
	/** Absolute parent path, or null at the filesystem root. */
	parent: string | null;
	/** The hub user's home directory (for the picker's "Home" shortcut). */
	home: string;
	/** Subdirectory names (visible first, then hidden, both sorted). */
	dirs: string[];
	/** File names, same ordering — only present when the caller asked for them. */
	files?: string[];
}

/** Payload accepted by POST /api/workflows. */
export interface CreateWorkflowInput {
	name: string;
	workdir?: string;
	permissionMode?: PermissionMode;
	/** Model id enabled for the runner (Settings > Agent models); omitted means the CLI default. */
	model?: string;
	/** Failure recovery's model (enabled for the runner); omitted means the CLI default. */
	recoveryModel?: string;
	/**
	 * The agent the Failure recovery runs with; omitted = the workflow's own agent. Sent only to a hub that says
	 * `workflowAgents` (see lib/agent.ts).
	 */
	recoveryRunner?: string;
	/** Failure recovery's reasoning effort, a level of its agent; omitted = the CLI default. Only with `workflowAgents`. */
	recoveryEffort?: string;
	/** A level of the runner (`efforts` of GET /api/runners); omitted means the CLI default. Never sent to an older hub. */
	effort?: string;
	/** Which CLI the workflow's hook spawns; the server defaults to "claude". */
	runner?: Runner;
	/** Where that CLI runs; the server defaults to "host" (and writes no sandbox block at all). */
	sandbox?: Sandbox;
	/** Image for a docker sandbox; the server falls back to its own default image. */
	image?: string;
	/** Extra docker bind mounts for this workflow, on top of Settings defaults. */
	dockerMounts?: string[];
	templateId?: string;
	/**
	 * Create the workflow to RUN ON this existing conversation: the server adopts
	 * that session, so the workflow's first step resumes it and the agent starts
	 * with the conversation's full history. Sending this also fixes `runner` and
	 * `workdir` to the conversation's own — the server refuses a request that
	 * asks for different ones rather than overriding them silently.
	 */
	conversation?: { runner: Runner; sessionId: string };
	/** The Targets milestone the new workflow joins (last in it); omitted = in no target. */
	milestoneId?: string;
	/**
	 * The operator's own framing of the adoption ("from here on, do X"), delivered
	 * as the context step's turn inside the adopted conversation. Only meaningful
	 * together with `conversation` — a workflow still cannot be created with a
	 * free-text context (that's PATCH /api/workflows/:id/context).
	 */
	conversationNote?: string;
	/**
	 * Required confirmation when permissionMode is "bypassPermissions", or when
	 * the template has a standalone step that asks for more than this workflow.
	 */
	acceptBypassRisk?: boolean;
}

/**
 * What POST /api/workflows/:id/clone accepts: the new-workflow form's runtime
 * fields, minus the two that decide where a workflow's steps and context come
 * from. A clone's come from the workflow it copies, which is what a clone is —
 * so `templateId` and `conversation` have no meaning here.
 *
 * The clone dialog sends every one of these keys, empty string included,
 * because absent and empty mean different things to that endpoint: absent
 * inherits the source's value, empty is an explicit "make it the default".
 * That's what lets a field be CLEARED in the dialog.
 */
export interface CloneWorkflowInput {
	name: string;
	/** Empty means "give the clone its own sandbox" rather than the source's directory. */
	workdir: string;
	runner: Runner;
	/** Omitted keeps the source's model (same runner only); empty means the CLI default. */
	model?: string;
	/** Omitted keeps the source's Failure recovery model; empty means the CLI default. */
	recoveryModel?: string;
	/** The clone's Failure recovery agent: omitted keeps the source's; empty means the clone's own agent. Only with `workflowAgents`. */
	recoveryRunner?: string;
	/** The clone's Failure recovery effort, by the same rule as `recoveryModel`. Only with `workflowAgents`. */
	recoveryEffort?: string;
	/** Omitted keeps the source's effort (same runner only); empty means the CLI default. Never sent to an older hub. */
	effort?: string;
	sandbox: Sandbox;
	/** Empty means the runner's default image. Only read for a docker sandbox. */
	image: string;
	/** Extra docker bind mounts for the clone; only used when sandbox is docker. */
	dockerMounts?: string[];
	/** Empty means read-only — awb's own default — not "whatever the source had". */
	permissionMode: "" | PermissionMode;
	/**
	 * Required confirmation when permissionMode is "bypassPermissions", or when
	 * the clone leaves a copied standalone step asking for more than it has.
	 */
	acceptBypassRisk?: boolean;
	/**
	 * The Targets milestone the clone joins. Never inherited: omitted, the clone
	 * is in no milestone (scheduled runs are clones too).
	 */
	milestoneId?: string;
}

/**
 * Images picked in an add-step form, held until the step exists.
 *
 * A step's attachments hang off its id, and an add-step form has no step yet —
 * so the files are staged here and uploaded straight after the create POST
 * returns. Keyed by which of the step's two inputs they belong to.
 */
export interface StagedStepImages {
	description: File[];
	acceptance: File[];
}

/** The verification config shared by step create and step edit. */
export interface StepConfigInput extends Partial<StandaloneSettings> {
	/**
	 * Absent means an agent step, as before (and, on an edit, the kind the step
	 * already has). A command step is `"command"` with a pipeline; a standalone
	 * step is `"standalone"`, with the `standalone*` settings it doesn't inherit.
	 */
	kind?: "task" | "command" | "standalone";
	pipelineId?: string;
	pipelineInputs?: Record<string, string>;
	/** A command step's branch-agent tasks. Null clears one. */
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
	description: string;
	acceptanceCriteria?: string;
	/** Omitting it leaves the stored gate untouched; the forms always send it, so a toggle-off really turns it off. */
	manualReview?: boolean;
	/** Same rule for the subagent toggle: omitted leaves it as stored, and the forms always send it (default true). */
	useSubagent?: boolean;
	maxRetries?: number;
	retryIntervalSeconds?: number;
	/** Failure recovery toggle; omitted leaves it as stored. The forms always send it. */
	recoverOnFailure?: boolean;
	/** Integer ≥ 0; omitted leaves it as stored. */
	maxRecoveries?: number;
	/** Required confirmation when a standalone step asks for more than its workflow has. */
	acceptBypassRisk?: boolean;
}

export interface TemplateInput {
	name: string;
	tags: string[];
	steps: TemplateStep[];
	tcpIds?: string[];
	tcpSelections?: TcpSelection[];
	resourceSelections?: ResourceSelection[];
}

/**
 * Engine action the single Start button maps to, given a workflow's status.
 * The endpoints are unchanged — this only spares the operator from knowing
 * which one applies (`start` refuses a completed/failed workflow, `resume`
 * only fits a paused one).
 */
export type StartAction = "start" | "resume" | "restart";

export function startActionFor(status: WorkflowStatus): StartAction | null {
	if (status === "draft") return "start";
	if (status === "paused") return "resume";
	if (status === "completed" || status === "failed") return "restart";
	// `running` and `waiting` have no Start: the engine owns the first, and the
	// second is released by the held step's own Continue button (the server
	// refuses a Start on a workflow waiting for a manual review). Nor does
	// `quota_wait`: its deferred launch resumes by itself (the server answers 409).
	return null;
}

// --- Copilot token (copilot + docker workflows) ---

/** Where the hub found the GitHub token a copilot docker workflow needs. */
export type CopilotTokenSource = "env" | "settings" | "gh";
export type CopilotTokenType = "oauth" | "fine-grained" | "classic" | "unknown";

/**
 * GET /api/copilot/token-status — non-secret facts only. The token itself (or
 * any part of it) never crosses the API, so nothing here can be displayed as one.
 */
export interface CopilotTokenStatus {
	available: boolean;
	source: CopilotTokenSource | null;
	/** Which environment variable held it; only for source `env`. */
	envName: string | null;
	tokenType: CopilotTokenType | null;
	/** False for a classic `ghp_` token (Copilot CLI rejects it) and when nothing was found. */
	usable: boolean;
	warning: string | null;
	ghInstalled: boolean;
	ghLoggedIn: boolean;
	storedInSettings: boolean;
}

/** The structured 400 of POST /api/workflows (and clone) when a copilot docker workflow has no usable token. */
export interface CopilotTokenRequired {
	error: "copilot_token_required";
	message: string;
	actions: string[];
	status: CopilotTokenStatus;
}


// --- pipelines (docs/pipelines.md, "UI", "HTTP API") ---

/** One declared input of a pipeline, as the summary carries it. */
export interface PipelineInputDecl {
	description: string;
	required: boolean;
	default: string | null;
}

/** A row of the pipeline list: no source, so a long list stays light. */
export interface PipelineSummary {
	id: string;
	name: string;
	tags: string[];
	origin: "local" | "server";
	/** True only when the operator approved exactly the current text. */
	trusted: boolean;
	revoked: boolean;
	inputs: Record<string, PipelineInputDecl>;
	syncSource: string | null;
	syncedAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface PipelineValidationError {
	line: number | null;
	path: string;
	message: string;
}

/** One pipeline with its text, for the editor. */
export interface PipelineDetail extends PipelineSummary {
	source: string;
	sourceHash: string;
	trustedHash: string | null;
	/** The validator's view of the stored text. Empty for a valid pipeline. */
	errors: PipelineValidationError[];
	referencedBy: { steps: string[]; templates: string[] };
}

export interface SecretSummary {
	name: string;
	isSet: true;
	updatedAt: string;
}

export interface PipelineRunJobStep {
	index: number;
	name: string;
	status: "pending" | "running" | "success" | "failed" | "skipped";
	exitCode: number | null;
	startedAt: string | null;
	finishedAt: string | null;
}

/** One attempt of a command step. The log is fetched separately, per job step. */
export interface PipelineRun {
	id: string;
	stepId: string;
	workflowId: string;
	attempt: number;
	pipelineId: string;
	sourceHash: string;
	conclusion: "success" | "failure" | null;
	cancelled: boolean;
	error: string | null;
	startedAt: string;
	finishedAt: string | null;
	steps: PipelineRunJobStep[];
}

// --- the Target memory (Catalog → Memory, docs/memory.md) ---

/** One `##` or `###` section of a memory file. A subsection's heading is `Projects / <project>`. */
export interface MemorySection {
	heading: string;
	level: 2 | 3;
	text: string;
}

/** GET /api/memory/:name — the whole file (or one section with `?section=`). */
export interface MemoryFile {
	name: string;
	/** First 16 hex characters of the content's sha256; every write sends it back as `baseVersion`. */
	version: string;
	bytes: number;
	content: string;
	sections: MemorySection[];
	/** Set above 20 KiB (the cap is 24 KiB). */
	warning?: string;
	section?: string;
}

/** The answer to a PUT or a restore: the new file, plus the history entry the write added. */
export interface MemoryWriteResult extends MemoryFile {
	historyId: string;
}

/**
 * One history entry: the file as it was BEFORE the write made at `at` by
 * `source` (`ui`, `build-workflow`, `create-workflow` or `restore`) for `reason`.
 * `version` is the version of that saved text.
 */
export interface MemoryHistoryEntry {
	id: string;
	at: string;
	source: string;
	reason: string;
	version: string;
}

export interface MemoryHistoryDetail extends MemoryHistoryEntry {
	content: string;
	bytes: number;
}

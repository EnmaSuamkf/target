/**
 * HTTP listener for The Target Project hub: JSON API + the UI's static page.
 *
 * Routes:
 *   GET    /health                                   → liveness
 *   GET    /api/auth/status                           → { setupCompleted } — open
 *   POST   /api/auth/setup                            → first-run account creation (open ONLY while no account exists; 409 after)
 *   POST   /api/auth/login                            → password-only login → session cookie
 *   POST   /api/auth/logout                           → kill the session (cookie + row)
 *   GET    /api/auth/me                               → the account, session-gated
 *   POST   /api/auth/password/reset                   → recovery-token password reset (open, per-IP throttled)
 *   GET    /api/permissions                           → owner-role mode for the UI (admin token; no permission required)
 *   GET    /api/workflows                             → list (with progress %, without conversationContext: see /:id); ?archived=exclude|include|only (default exclude; else 400)
 *   GET    /api/runners                               → which agent CLIs (claude/free-code/cursor/copilot) are installed on this host, for the create form; ?models=1 also attaches each agent's enabled models[]; every agent always carries efforts[], its reasoning-effort levels in order (empty for cursor and free-code, which take the effort in the model id), with or without ?models=1; and workflowAgents: true on a hub that can change a workflow's agent (the page and the create dialog draw those controls only with it)
 *   POST   /api/workflows                             → create (admin token) — makes the awb hook too; optional templateId seeds its steps; optional milestoneId links it; optional effort (on the hook) and recoveryEffort, each a level of the runner
 *   GET    /api/workflows/:id                          → detail + steps
 *   GET    /api/workflows/:id/session-info                → harness + session id + token usage of the current/last session
 *   POST   /api/workflows/:id/open-terminal              → spawn a local terminal resuming the current/last session (admin token)
 *   DELETE /api/workflows/:id                          → remove: deletes its awb hook + .md file + DB rows (admin token)
 *   POST   /api/workflows/:id/clone                    → copy it (steps included) into a new "Clone - <name>" workflow with its own agent (admin token); never in a milestone unless milestoneId is sent
 *   PATCH  /api/workflows/:id/name                     → rename it (admin token)
 *   PATCH  /api/workflows/:id/agent                    → change the agent: {runner, model, effort, recoveryModel, recoveryEffort}, only runner required (admin token). Answer {workflow, applied}: applied true at rest; with work in flight the change is stored as the workflow's agentChange and applied when that work has ended (applied false). A second PATCH replaces it. 400 for the current agent or a refused value (the create route's messages); 403 without client.workflows.manage
 *   DELETE /api/workflows/:id/agent                    → cancel the pending agent change (admin token); 409 no_agent_change when none is pending
 *   POST   /api/workflows/:id/steps/:stepId/retry-agent → retry a FAILED step with another agent: {scope: "step" | "workflow", runner, model, effort} (client.workflows.steps.edit and client.workflows.execute; scope "workflow" also client.workflows.manage). Scope "step": the step is reopened as a standalone step with that agent, model and effort (inherited permissions and sandbox, no subagent) and runs; the workflow keeps its agent and session, and its next agent step gets the output once. Scope "workflow": the workflow's agent changes (B1, at rest) and the step is reopened and runs on it, with its handoff. Either way the failed attempt (its agent, its last answer cut at 8 KiB with the path of its file, the reason) goes into the prompt once, when the run has not seen it; the workflow goes on with its selected steps, as Start does. Answers as the reopen route: 200 {step, workflow, applied}; 400 for a command step with scope "step" (it names scope "workflow"), a step that is not failed, an invalid agent, model or effort, or an invalid scope; 403 without the permission; a refused retry changes nothing
 *   PATCH  /api/workflows/:id/model                    → set (or clear with "") the model this workflow's hook spawns with (admin token)
 *   PATCH  /api/workflows/:id/effort                   → set (or clear with null/"") the reasoning effort this workflow's hook spawns with: {effort} (admin token; refused while a step runs, like the model)
 *   PATCH  /api/workflows/:id/docker-mounts            → replace this workflow's extra docker bind mounts (admin token)
 *   PATCH  /api/workflows/:id/context                  → set the conversation context preamble (admin token)
 *   POST   /api/workflows/:id/steps                    → add a step (admin token); optional afterStepId inserts it right after that step
 *   POST   /api/workflows/:id/steps/from-template       → append a template's steps (admin token)
 *   PATCH  /api/workflows/:id/steps/:stepId             → edit a step's description (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/notes        → add a sticky note (admin token; optional source operator|agent, default operator)
 *   PATCH  /api/workflows/:id/steps/:stepId/notes/:noteId → edit a sticky note (admin token)
 *   DELETE /api/workflows/:id/steps/:stepId/notes/:noteId → remove a sticky note (admin token)
 *   DELETE /api/workflows/:id/steps/:stepId             → remove a pending step (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/run         → run one step now, outside the sequential order (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/abort        → abort a step stuck running, or reject one waiting for its review (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/fail-attempt → a command step's on-success agent fails its own attempt {reason}: retries, then Failure recovery (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/open-terminal  → spawn a local terminal resuming THIS step's session (admin token)
 *   GET    /api/workflows/:id/steps/:stepId/conversation   → THIS step's session: agent, usage, preview and resume command, without opening anything (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/continue      → release a step waiting for its manual review (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/status        → force a step's status by hand (admin token)
 *   POST   /api/workflows/:id/steps/:stepId/move          → move a pending step one place up/down (admin token)
 *   POST   /api/workflows/:id/status                    → force the workflow's status by hand (admin token)
 *   PUT    /api/workflows/:id/selection                 → sync the run selection with the checkboxes as they stand now (admin token)
 *   POST   /api/workflows/:id/start                    → begin/continue sequential dispatch (admin token)
 *   POST   /api/workflows/:id/pause                    → stop dispatching further steps (admin token)
 *   POST   /api/workflows/:id/resume                   → undo pause (admin token)
 *   POST   /api/workflows/:id/restart                  → reset all steps, start over (admin token)
 *                                                        (start/resume/restart and steps/:stepId/run answer 409 {error:"archived"} on an archived workflow)
 *   POST   /api/workflows/:id/archive                  → archive a completed/failed workflow (admin token; 409 not_archivable otherwise)
 *   POST   /api/workflows/:id/unarchive                → clear the archive flag (admin token)
 *   GET    /api/workflows/:id/schedule                 → the workflow's schedule/series (+ its instances), or schedule: null
 *   PUT    /api/workflows/:id/schedule                 → schedule it / change its schedule: {spec, timezone, includePrevious} (execute+manage; 400 invalid_schedule with field errors; 409 server_managed)
 *   DELETE /api/workflows/:id/schedule                 → cancel its schedule; it becomes a normal workflow (execute+manage; 409 server_managed)
 *   POST   /api/workflows/:id/schedule/run-now         → run a MISSED once now (execute+manage; 409 not_missed otherwise)
 *   POST   /api/workflows/:id/schedule/reschedule      → re-arm a MISSED once: {spec, timezone, includePrevious} (execute+manage; 409 not_missed / server_managed)
 *   POST   /api/workflows/:id/schedule/dismiss         → give up on a MISSED once; it becomes a normal workflow (execute+manage; 409 not_missed)
 *                                                        (start/resume/restart and steps/:stepId/run answer 409 {error:"scheduled_armed"} on a schedule's armed instance)
 *   GET    /api/schedule-notices                       → schedule notices, newest first; ?unacknowledged=1 only the open ones; ?seriesId= one series
 *   POST   /api/schedule-notices/:id/ack               → acknowledge a notice (admin token)
 *   POST   /api/schedule/preview                       → the next 3 runs of {spec, timezone}: ISO + local "YYYY-MM-DD HH:mm" (admin token; 400 invalid_schedule)
 *   POST   /api/steps/:id/result                       → awb's result callback (?token=<per-step token>); {notStarted:true} is a no-op
 *   POST   /api/steps/:id/preflight                    → awb's pre-start check of a queued run (?token=<per-step token>): {proceed:true} or {proceed:false, reason:"quota_wait"}
 *   PATCH  /api/workflows/:id/recovery-model           → set (or clear with null/"") the Failure recovery model; creates/updates the <agentName>-recovery hook (admin token)
 *   PATCH  /api/workflows/:id/recovery-agent            → set the Failure recovery's agent: {recoveryRunner, recoveryModel, recoveryEffort}; null runner = the workflow's agent; the model and level are checked against the recovery's agent (create route messages); refused while a recovery runs (admin token)
 *   PATCH  /api/workflows/:id/recovery-effort         → set (or clear with null/"") the Failure recovery's reasoning effort: {recoveryEffort}; creates/updates the <agentName>-recovery hook; null = the CLI default, never the workflow's effort (admin token)
 *   GET    /api/workflows/:id/recoveries               → Failure recovery history (admin token)
 *   POST   /api/workflows/:id/recovery/abort           → stop a running Failure recovery; it settles as gave up (admin token)
 *   POST   /api/workflows/:id/quota-wait/recheck       → recheck its quota wait now (refresh, every applicable window): 200 {resumed, quotaWait}; 409 {error:"no_quota_wait"} without one (execute, like resume)
 *   POST   /api/workflows/:id/steps/:stepId/reopen     → put a failed step back to pending, retryCount 0, recoveryCount kept (admin token)
 *   POST   /api/recoveries/:id/started|result|preflight → awb's callbacks and pre-start check for a recovery run (?token=<per-recovery callback token>)
 *   *      /api/recovery/:workflowId/...               → the Failure recovery API (Bearer <recovery token> ONLY; see recovery.ts)
 *   GET    /api/workflows/:id/recovery/memory          → the operator's workflow memory, read-only, for that workflow's running recovery (Bearer <recovery token> ONLY; 401 without, 403 any other token)
 *   GET    /api/memory                                 → the memory files {files:[{name,bytes,updatedAt,version}]} (docs/memory.md)
 *   GET    /api/memory/:name                           → one memory file {name,version,bytes,content,sections,warning?}; ?section=<heading> only that section
 *   PATCH  /api/memory/:name                           → section operations {baseVersion,reason,source,operatorApproved,ops} (client.memory.edit)
 *   PUT    /api/memory/:name                           → whole-file save from the UI {baseVersion,content,reason} (client.memory.edit)
 *   GET    /api/memory/:name/history[/:id]             → the history, newest first / one entry with its content
 *   POST   /api/memory/:name/history/:id/restore       → bring an entry back {baseVersion,reason} (client.memory.edit)
 *   GET    /api/targets                                → Targets list with milestone progress; ?q= filters by name/goal, ?archived=exclude|include|only
 *   POST   /api/targets                                → create {name, goal?, doneCriteria?, instructions?, workdirs?, releaseTagPattern?, status?} → 201 (client.targets.manage)
 *   GET    /api/targets/:id                            → detail: milestones (derived status, workflows, release), releases, log, planner, queuedWakes, start (target-start.ts)
 *   POST   /api/targets/:id/start                      → Start Target (target-start.ts): launch the planner's ticked steps, make it active → 200 {target, started, activated}; 404; 409 target_start_blocked {reason, message}; 502 planner_launch_failed (refused) or planner_launch_unconfirmed (no answer) (client.targets.manage and client.workflows.execute)
 *   POST   /api/targets/:id/pause                      → Pause Target (target-pause.ts): nothing new starts until resumed → 200 {target, paused}; 404; 409 target_pause_blocked {reason, message} (draft, achieved, abandoned, archived) (client.targets.manage and client.workflows.execute)
 *   POST   /api/targets/:id/resume                     → Resume Target (target-resume.ts): ends the pause, what it held is marked to be released; answers at once → 200 {target, resumed}; 404 unknown_target (client.targets.manage and client.workflows.execute).
 *   PATCH  /api/targets/:id                            → edit the same fields (+ archived) (client.targets.manage)
 *   DELETE /api/targets/:id                            → delete; its workflows are unlinked, its planner archived (client.targets.manage)
 *   POST   /api/targets/:id/milestones                 → add {title, description?, position?, createdBy?} → 201 (client.targets.manage)
 *   PATCH  /api/targets/:id/milestones/:mid            → edit {title?, description?, skipped?} (client.targets.manage)
 *   DELETE /api/targets/:id/milestones/:mid            → delete an empty milestone; 409 milestone_not_empty (client.targets.manage)
 *   PUT    /api/targets/:id/milestones/order           → reorder {milestoneIds} (exactly the target's milestones) (client.targets.manage)
 *   POST   /api/targets/:id/releases                   → record {milestoneId, version, tag?, notes?, links?} → 201 (client.targets.manage)
 *   POST   /api/targets/:id/log                        → add {kind, message, milestoneId?} → 201; kind operator wakes the planner (client.targets.manage)
 *   PUT    /api/targets/:id/planner                    → set or clear {workflowId|null} (client.targets.manage)
 *   POST   /api/targets/:id/planner/pause|resume       → pause (wakes queue) or resume (queued wakes delivered, in order) (client.targets.manage)
 *   PATCH  /api/workflows/:id/milestone                → link {milestoneId, order?} or unlink {milestoneId: null} (client.targets.manage or client.workflows.manage)
 *   GET    /api/templates                              → list templates (optional ?q= filters by name/tag)
 *   POST   /api/catalog/sync                            → pull the linked server's catalog (operator + a client.*.sync permission; 409 if not linked; 502 if the server is too old)
 *   GET    /api/catalog/sync/status                     → last catalog pull time and per-domain summary
 *   POST   /api/templates                               → create a template (admin token)
 *   GET    /api/templates/:id                            → template detail
 *   GET    /api/fs/dirs?path=<dir>&files=1                → list subdirectories (+files with files=1; admin token; for the UI's pickers)
 *   PATCH  /api/templates/:id                            → update a template (admin token)
 *   DELETE /api/templates/:id                            → remove a template (admin token)
 *   GET    /api/settings/notifications                     → notification preferences (master switch + per-channel config)
 *   PUT    /api/settings/notifications                     → replace the notification preferences (admin token)
 *   GET    /api/settings/notifications/slack-credentials   → Slack delivery tokens (flags; admin also gets effective xoxc/xoxd)
 *   PUT    /api/settings/notifications/slack-credentials   → replace Slack delivery tokens (admin token; blank keeps existing)
 *   GET    /api/copilot/token-status                      → non-secret facts about the GitHub token copilot+docker would use (admin token)
 *   PUT    /api/settings/copilot-token                    → store a pasted GitHub token {token}; classic ghp_ rejected (admin token; never echoed back)
 *   DELETE /api/settings/copilot-token                    → forget the stored token (admin token)
 *   POST   /api/copilot/gh-login                          → open a local terminal running `gh auth login --web` (admin token)
 *   POST   /api/settings/notifications/test                → send a Slack connection-test DM (admin token)
 *   GET    /api/settings/shortcuts                        → keyboard-shortcut preferences (master switch + key per action)
 *   PUT    /api/settings/shortcuts                        → replace the shortcut preferences (admin token)
 *   GET    /api/settings/report                           → activity-reporting preferences (ingest URL + related knobs)
 *   PUT    /api/settings/report                           → replace the activity-reporting preferences (admin token)
 *   GET    /api/settings/docker-mounts                    → default docker bind-mount paths (applied to every docker workflow)
 *   PUT    /api/settings/docker-mounts                    → replace the default docker bind-mount paths (admin token)
 *   GET    /api/settings/models                           → per-agent model allowlist (catalog with enabled flags + custom ids)
 *   PUT    /api/settings/models                           → replace the allowlist (admin token)
 *   GET    /api/settings/docker-friendly                  → docker-friendly hub networking toggle (0.0.0.0 bind; restart required)
 *   PUT    /api/settings/docker-friendly                  → replace docker-friendly hub networking toggle (admin token; restart required)
 *   GET    /api/settings/ui                               → UI catalog visibility (TCP / RCI top-level nav)
 *   PUT    /api/settings/ui                               → replace UI catalog visibility (admin token)
 *   GET    /api/settings/archive                          → auto-archive preference ({archive_after_days}; default 30, 0 = off)
 *   PUT    /api/settings/archive                          → replace auto-archive preference (admin token; 400 unless a non-negative integer)
 *   GET    /api/settings/quota                            → usage-protection settings (K3, quota-settings.ts): {enabled, threshold, thresholdPercent (= threshold, for old clients), harnesses: {claude, codex, copilot}}, each harness {enabled, threshold (null = inherit), effectiveEnabled, effectiveThreshold, source: "override"|"inherit"} (defaults true / 90, all inherit)
 *   PUT    /api/settings/quota                            → save a partial {enabled?, threshold? (or the old thresholdPercent?): integer 1–100, harnesses?: {<harness>: {enabled?: boolean|null, threshold?: 1–100|null}}} → the saved settings as GET (execute or manage, like pause; 400 {error:"invalid_quota_settings", message})
 *   GET    /api/quota                                     → subscription quota readings {readings:[claude, codex, copilot]} (docs/quota.md); ?refresh=1 bypasses the 60 s cache (one shared provider call per account); provider problems are readings with status "unavailable"/"stale", never 5xx
 *   GET    /api/quota/:runner                             → one QuotaReading for claude, codex or copilot; 404 {error:"quota_unsupported_runner"} for any other runner; ?refresh=1 as above
 *   GET    /                                           → ui/index.html
 *
 * Every route except /health, the /api/auth stack and the awb per-step-token
 * callbacks requires the operator: a login-session cookie or the admin bearer
 * token (single-user model — see usershandler.html). Without one they all
 * answer 401 {"error":"login_required"}.
 *
 * Before any of that routing, the request has to name this hub. A Host that
 * isn't one of the names in `allowedHostNames` on the port this connection
 * arrived on is 403 {"error":"forbidden_host"}. POST/PUT/PATCH/DELETE are
 * 403 {"error":"cross_origin"} when Origin is present and isn't one of this
 * hub's own origins, or when Sec-Fetch-Site is cross-site. A missing Origin
 * (CLI, MCP, awb, curl) is allowed. JSON bodies must be
 * Content-Type: application/json or the route answers 415. See
 * docs/authentication.md.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
	AttachmentError,
	getAttachment,
	listFieldAttachments,
	listStepAttachments,
	listWorkflowAttachments,
	MAX_ATTACHMENT_BYTES,
	removeAttachment,
	saveAttachment,
} from "./attachments.ts";
import {
	availableRunners,
	availableSandboxes,
	dockerAvailableNow,
	runnerInstalledNow,
	explainRunError,
	harnessResumeCommand,
	harnessResumeEnv,
	harnessResumeSecretEnv,
	hookRuntime,
	sandboxTokenProblem,
	type SandboxTokenProblem,
	PUBLISHABLE_PERMISSION_MODES,
	type PublishablePermissionMode,
	PUBLISHABLE_RUNNERS,
	PUBLISHABLE_SANDBOXES,
	type PublishableRunner,
	type PublishableSandbox,
} from "./awb.ts";
import { needsContextReinjection, observeCompaction } from "./compaction.ts";
import type { HubConfig } from "./config.ts";
import {
	DOCKER_FRIENDLY_SANDBOX_HOST_DEFAULT,
	dockerFriendlyHubEnabled,
	isInsecureReportUrl,
	loadReportConfigFromEnv,
	loadSlackDeliveryTokensFromEnv,
} from "./config.ts";
import { dockerHostAddress } from "./sandbox-net.ts";
import { disconnectDeviceLink, pollDeviceLink, startDeviceLink } from "./device-link-client.ts";
import { getDeviceLinkStatus } from "./device-link.ts";
import { CatalogSyncError, getCatalogSyncStatus, syncServerCatalog } from "./catalog-sync.ts";
import { canUseServerResources, publicPermissionsState, resolvePermissionMode } from "./owner-permissions.ts";
import { adoptability, findConversation, listConversations, readConversationPreview } from "./conversations.ts";
import {
	AccountError,
	createAccount,
	createSession,
	deleteAllSessions,
	deleteSession,
	getAccount,
	isSetupComplete,
	MIN_PASSWORD_LENGTH,
	resetPasswordWithToken,
	resolveSession,
	verifyAccountPassword,
} from "./account.ts";
import { hashRecoveryToken } from "./auth.ts";
import {
	promoteQueuedToRunning,
	stepAcceptsRunCredential,
	deleteTemplate,
	ARCHIVED_FILTERS,
	getArchiveSettings,
	getAgentModelSettings,
	getDockerMountSettings,
	getDockerFriendlySettings,
	getNotificationSettings,
	getReportSettings,
	getSyncSettings,
	getShortcutSettings,
	getUiSettings,
	getWorkflow,
	insertTemplate,
	getTemplate,
	listSteps,
	listTemplates,
	listWorkflows,
	normalizeNotificationChannels,
	normalizeShortcutBindings,
	OVERRIDABLE_STEP_STATUSES,
	OVERRIDABLE_WORKFLOW_STATUSES,
	saveArchiveSettings,
	saveAgentModelSettings,
	saveDockerMountSettings,
	saveDockerFriendlySettings,
	saveNotificationSettings,
	saveReportSettings,
	saveSyncSettings,
	toPublicReportSettings,
	clearCopilotToken,
	getSlackDeliverySettings,
	saveCopilotToken,
	saveSlackDeliverySettings,
	toPublicSlackDeliverySettings,
	saveShortcutSettings,
	saveUiSettings,
	stepProgress,
	TemplateBundleError,
	TemplateStepError,
	updateTemplate,
	type Attachment,
	type AttachmentField,
	ATTACHMENT_FIELDS,
	type OverridableStepStatus,
	type OverridableWorkflowStatus,
	type ShortcutAction,
	type StandaloneFields,
	type Step,
	type StepKind,
	type Template,
	type Workflow,
} from "./db.ts";
import { ModelSettingsError, enabledModelsByRunner, modelProblem, modelSettingsView, parseModelAllowlist, validModelId } from "./model-catalog.ts";
import { effortProblem, effortTypeProblem, normalizeEffort, runnerEfforts } from "./effort.ts";
import { DockerMountError, effectiveDockerMounts, parseDockerMountsInput, resyncAllDockerWorkflowMounts } from "./docker-mounts.ts";
import { executeTcpTool } from "./tcp-executor.ts";
import { findTcpTool } from "./tcp-catalog.ts";
import { executeLocalTcpTool, isLocalTcpTool } from "./tcp-local.ts";
import {
	deleteTcp,
	getTcp,
	importTcps,
	insertTcp,
	listTcps,
	listWorkflowTcpIds,
	listWorkflowTcpSelections,
	tcpBundle,
	TcpBundleError,
	normalizeTcpSelections,
	tcpIdsToSelections,
	parseTcpBundle,
	applyTemplateTcpsToWorkflow,
	setWorkflowTcpSelections,
	updateTcp,
	workflowMayExecuteTool,
	type Tcp,
	type TcpSelection,
} from "./tcp-store.ts";
import { getTcpUsage } from "./tcp-usage.ts";
import { buildTemplateBundle, importTemplateBundle } from "./template-bundle.ts";
import {
	approvePipeline,
	deletePipeline,
	getPipeline,
	importPipelines,
	insertPipeline,
	isTrusted,
	listPipelines,
	parsePipelineBundle,
	pipelineBundle,
	pipelineSpec,
	pipelineUsage,
	PipelineStoreError,
	updatePipeline,
	type Pipeline,
} from "./pipeline-store.ts";
import { deleteSecret, listSecrets, PipelineSecretError, setSecret } from "./pipeline-secrets.ts";
import {
	addMilestone,
	addTargetLog,
	createTarget,
	deleteMilestone,
	getMilestone,
	listTargets,
	recordTargetRelease,
	reorderMilestones,
	setTargetPlanner,
	setTargetPlannerPaused,
	setWorkflowMilestone,
	targetErrorStatus,
	TargetStoreError,
	updateMilestone,
	updateTarget,
	workflowTargetLink,
	workflowTargetLinks,
	type TargetArchivedFilter,
	type TargetDetail,
	type TargetInput,
	type WorkflowTargetLink,
} from "./targets-store.ts";
import { reportTargetRemoved } from "./target-report.ts";
import { deliverPendingWakes, queueOperatorNoteWake } from "./target-wake.ts";
import {
	PlannerLaunchFailed,
	PlannerLaunchUnconfirmed,
	startTarget,
	targetDetailWithStart,
	TargetStartBlocked,
} from "./target-start.ts";
import { pauseTarget } from "./target-pause.ts";
import { resumeTarget } from "./target-resume.ts";
import { startTargetRelease } from "./workflow.ts";
import { TargetPausedError } from "./target-guard.ts";
import { getPipelineRun, listPipelineRunsForStep, type PipelineRun } from "./pipeline-runs.ts";
import { parsePipeline } from "./pipeline-yaml.ts";
import { redactSecrets } from "./redact.ts";
import { QUOTA_RUNNERS, ageQuotaReading, isQuotaRunner, readQuota } from "./quota.ts";
import { QuotaSettingsError, describeQuotaSettings, getQuotaSettingsView, parseQuotaSettingsUpdate } from "./quota-settings.ts";
import { getActiveQuotaWait, publicQuotaWait } from "./quota-wait.ts";
import { markStepRunStarted } from "./quota-preflight.ts";
import {
	applyTemplateResourcesToWorkflow,
	deleteResourceSet,
	getResourceSet,
	insertResourceSet,
	listResourceSets,
	listWorkflowResourceSelections,
	normalizeResourceSelections,
	setWorkflowResourceSelections,
	updateResourceSet,
	type ResourceSet,
	type ResourceSelection,
} from "./rci-store.ts";
import { getResourceSetUsage } from "./rci-usage.ts";
import { importResourcesFromFolder, MAX_RESOURCE_SET_BYTES, ResourceImportError } from "./rci-import.ts";
import { sendTestNotification } from "./notifier.ts";
import { stepActivity } from "./progress.ts";
import type { Logger } from "./runner.ts";
import { NoTerminalEmulatorError, openResumeTerminal } from "./terminal.ts";
import {
	CLASSIC_TOKEN_MESSAGE,
	classifyToken,
	copilotTokenStatus,
	ghInstalled,
} from "./copilot-token.ts";
import { conversationRuntimeOf, effectiveRecoveryRunner, inheritedRuntime, mainConversationOf, standaloneRuntime } from "./standalone.ts";
import { standaloneOutputDelivered } from "./standalone-report.ts";
import { canReadTokenUsage, readTokenUsage, sessionTranscriptFile } from "./transcript.ts";
import {
	authenticateRecovery,
	RecoveryApiError,
	recoveryAddNote,
	recoveryAddStep,
	recoveryDeleteStep,
	recoveryEditStep,
	recoveryMoveStep,
	recoveryReopenStep,
	recoveryView,
} from "./recovery.ts";
import { getRecovery, getRunningRecovery, listRecoveries, type Recovery } from "./db.ts";
import {
	abortStep,
	requestCommandAttemptFailure,
	addStep,
	archiveWorkflow,
	cloneWorkflow,
	continueStep,
	createWorkflow,
	editStep,
	expireStale,
	forceStepStatus,
	forceWorkflowStatus,
	moveStep,
	onStepResult,
	operatorWorkdir,
	pauseWorkflow,
	reconcileContextStep,
	removeStep,
	removeTarget,
	removeWorkflow,
	renameWorkflow,
	reportWorkflowMeta,
	restartWorkflow,
	resolveQueuedReason,
	resumeWorkflow,
	runStep,
	setConversationContext,
	setWorkflowStepSelection,
	startWorkflow,
	unarchiveWorkflow,
	updateWorkflowDockerMounts,
	updateWorkflowEffort,
	updateWorkflowModel,
	updateWorkflowRecoveryAgent,
	updateWorkflowRecoveryEffort,
	updateWorkflowRecoveryModel,
	retryStepWithAgent,
	requestWorkflowAgent,
	cancelWorkflowAgent,
	WorkflowNoAgentChangeError,
	type AgentChangeInput,
	reopenStep,
	abortRecovery,
	relaunchFromRecovery,
	settleRecoveryGaveUp,
	onRecoveryResult,
	onRecoveryStarted,
	preflightRecoveryRun,
	preflightStepRun,
	reclaimDeferredRun,
	reclaimHeldRecovery,
	WorkflowRecoveringError,
	WorkflowQuotaWaitError,
	recheckQuotaWait,
	applyQuotaSettingsUpdate,
	WorkflowArchivedError,
	WorkflowScheduledArmedError,
	cancelSchedule,
	ScheduleServerManagedError,
	ScheduleValidationError,
	setSchedule,
	type SetScheduleInput,
	WorkflowError,
	WorkflowNotArchivableError,
	type CloneOverrides,
	assertStepsCanBeAdded,
	checkStandaloneSettings,
	templateStepOptions,
	WorkflowEscalationError,
	acceptInFlightRun,
	followUnconfirmedLaunch,
} from "./workflow.ts";
import {
	getStep,
	listStepNotes,
	normalizeStepNoteSource,
	normalizeStepNoteTheme,
	type ArchivedFilter,
	type StepNoteTheme,
} from "./db.ts";
import {
	acknowledgeNotice,
	listNotices,
	listSeriesInstances,
	type ScheduleNotice,
} from "./db.ts";
import { formatInZone, nextOccurrence, validateSchedule, type ScheduleSpec } from "./schedule.ts";
import { dismissMissed, rescheduleMissed, runMissedNow, ScheduleNotMissedError } from "./scheduler.ts";
import { addStepNote, editStepNote, removeStepNote, StepNoteError } from "./step-notes.ts";
import {
	listMemoryFiles,
	listMemoryHistory,
	MemoryError,
	patchMemory,
	putMemory,
	readMemory,
	readMemoryHistory,
	restoreMemory,
} from "./memory.ts";

/**
 * The UI is a React app (hub/ui) built by Vite into hub/ui/dist. The hub only
 * ever serves those built files — it has no bundler and no build step of its
 * own, so `npm run target:install` is what produces this directory.
 */
const UI_DIR = path.join(import.meta.dirname, "ui", "dist");
const UI_FILE = path.join(UI_DIR, "index.html");

/**
 * Body limit for the attachment upload route. The image arrives base64-encoded
 * inside JSON, which inflates it by 4/3, so this is the real per-file ceiling
 * (`MAX_ATTACHMENT_BYTES`) plus that overhead plus room for the surrounding
 * fields. `attachments.ts` still enforces the true limit on the DECODED bytes —
 * this only stops the server buffering an absurd request before it can.
 */
const MAX_ATTACHMENT_BODY_BYTES = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 64 * 1024;

/**
 * Body limit for the routes that carry a whole catalogue rather than the
 * handful of operator-typed fields `maxInputBytes` was sized for (64 KiB — a
 * step description). A TCP pack is the tool list of a real MCP server, and one
 * of those (Atlassian, GitHub, …) is hundreds of KiB of JSON schema on its own;
 * a template bundle carries steps plus the TCP and resource selections behind
 * them. Under the old ceiling every one of those imports came back
 * `payload_too_large`.
 *
 * Deliberately the same number the folder importer already enforces on a
 * Resource Set, so the three importable things share one ceiling instead of
 * each having a limit the operator has to learn separately.
 */
const MAX_CATALOG_BODY_BYTES = MAX_RESOURCE_SET_BYTES;

/**
 * Body limit for the memory writes. The file itself is capped at 24 KiB
 * (`MEMORY_MAX_BYTES`, refused with 413 by hub/memory.ts); this leaves room for
 * JSON escaping, so a file a little over the cap still gets the memory's own
 * 413 with its "condense it" message instead of the generic one.
 */
const MAX_MEMORY_BODY_BYTES = 256 * 1024;

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
};

/**
 * Serves a file from the built UI directory, or returns false when there's
 * nothing to serve.
 *
 * The resolved path is checked to still be inside `UI_DIR`, so a crafted
 * `/assets/../../..` can't read outside the build output. Vite fingerprints
 * asset filenames, so everything under `/assets/` is immutable and cached hard
 * while `index.html` is never cached (it's what points at the current hashes).
 */
function serveStatic(res: http.ServerResponse, pathname: string): boolean {
	const relative = pathname.replace(/^\/+/, "");
	if (relative === "") return false;

	const resolved = path.resolve(UI_DIR, relative);
	if (resolved !== UI_DIR && !resolved.startsWith(UI_DIR + path.sep)) return false;

	let stat: fs.Stats;
	try {
		stat = fs.statSync(resolved);
	} catch {
		return false;
	}
	if (!stat.isFile()) return false;

	const immutable = pathname.startsWith("/assets/");
	res.writeHead(200, {
		"content-type": CONTENT_TYPES[path.extname(resolved).toLowerCase()] ?? "application/octet-stream",
		"content-length": stat.size,
		"cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
	});
	fs.createReadStream(resolved).pipe(res);
	return true;
}

// A small "target" bullseye served as the page favicon (see /favicon.svg).
// Recoloured for the light UI — the old near-black tile was drawn for the
// previous dark theme and looked like a hole punched in the tab strip.
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="7" fill="#4f46e5"/>
  <circle cx="16" cy="16" r="9.5" fill="none" stroke="#ffffff" stroke-width="2.4"/>
  <circle cx="16" cy="16" r="4.5" fill="none" stroke="#ffffff" stroke-width="2.4"/>
  <circle cx="16" cy="16" r="1.6" fill="#ffffff"/>
</svg>`;

function timingSafeEqualStr(a: string, b: string): boolean {
	const ab = Buffer.from(a);
	const bb = Buffer.from(b);
	if (ab.length !== bb.length) return false;
	return crypto.timingSafeEqual(ab, bb);
}

function bearerToken(headers: http.IncomingHttpHeaders): string {
	return String(headers.authorization ?? "").replace(/^Bearer\s+/i, "");
}

/** The cookie carrying the opaque login-session token (see account.ts). */
const SESSION_COOKIE = "target_session";
const SESSION_COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60;

function cookieValue(headers: http.IncomingHttpHeaders, name: string): string {
	const header = headers.cookie;
	if (!header) return "";
	for (const part of header.split(";")) {
		const [key, ...rest] = part.trim().split("=");
		if (key === name) return rest.join("=");
	}
	return "";
}

/** Answers whether the request carries a live login session (lazy expiry runs inside resolveSession). */
function hasSession(headers: http.IncomingHttpHeaders): boolean {
	const token = cookieValue(headers, SESSION_COOKIE);
	return token !== "" && resolveSession(token);
}

function sessionCookieHeader(token: string): string {
	// HttpOnly keeps the token out of JS reach (XSS exfiltration); SameSite=Strict
	// blocks CSRF. `Secure` is omitted deliberately: the hub serves plain HTTP on
	// 127.0.0.1, where the flag would stop the cookie being set at all.
	return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_SEC}`;
}

function clearSessionCookieHeader(): string {
	return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

// --- password-reset throttle (in-memory) ---
//
// The reset endpoint is open by design. Three buckets limit guessing without
// letting one client behind a shared address (proxy, docker bridge) freeze
// every other client for the old 15-minute-and-doubling hold:
//
// - one bucket per recovery token: 5 failures lock THAT token for 15 minutes,
//   doubling on repeat, capped at 6h. Guessing a token stays expensive.
// - one bucket per client address: 5 failures hold that address for
//   RESET_ADDRESS_LOCK_MS (a short hold, not doubled). After it expires, a
//   different token from the same address can try again.
// - one global bucket: RESET_GLOBAL_MAX_FAILURES failures impose
//   RESET_GLOBAL_LOCK_MS on everyone, then the counter resets. A distributed
//   flood is slowed; the hold does not grow into hours.
//
// In-memory is enough — an attacker who can restart the hub already owns the
// machine. A locked attempt is 429 with retryAfterSec.
const resetBuckets = new Map<string, { failures: number; lockedUntil: number }>();
const RESET_MAX_FAILURES = 5;
export const RESET_ADDRESS_LOCK_MS = 30_000;
const RESET_TOKEN_BASE_LOCK_MS = 15 * 60 * 1000;
const RESET_TOKEN_MAX_LOCK_MS = 6 * 60 * 60 * 1000;
export const RESET_GLOBAL_MAX_FAILURES = 20;
export const RESET_GLOBAL_LOCK_MS = 10_000;
const RESET_ADDRESS_PREFIX = "addr:";
const RESET_TOKEN_PREFIX = "token:";
const RESET_GLOBAL_KEY = "global";

let resetClock: () => number = () => Date.now();
let clientAddressOverride: ((req: http.IncomingMessage) => string | undefined) | null = null;

/** Test seam: the clock the reset buckets compare against. Null restores Date.now. */
export function setResetThrottleClockForTests(clock: (() => number) | null): void {
	resetClock = clock ?? (() => Date.now());
}

/**
 * Test seam: where the hub reads the client address for setup and the reset
 * throttle. Null restores `req.socket.remoteAddress`. Not an HTTP header —
 * nothing on the wire can set this.
 */
export function setClientAddressForTests(read: ((req: http.IncomingMessage) => string | undefined) | null): void {
	clientAddressOverride = read;
}

/** Drops every reset bucket and both test seams. */
export function resetResetThrottleForTests(): void {
	resetBuckets.clear();
	resetClock = () => Date.now();
	clientAddressOverride = null;
}

function clientAddress(req: http.IncomingMessage): string {
	const raw = clientAddressOverride ? clientAddressOverride(req) : req.socket.remoteAddress;
	return raw && raw.trim() !== "" ? raw.trim() : "unknown";
}

/** 127.0.0.0/8, ::1, and IPv4-mapped loopback. `localhost` counts too. */
function isLoopbackAddress(address: string | undefined): boolean {
	if (!address) return false;
	let name = address.trim().toLowerCase();
	if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
	const zone = name.indexOf("%");
	if (zone !== -1) name = name.slice(0, zone);
	if (name.startsWith("::ffff:")) name = name.slice("::ffff:".length);
	if (name === "localhost" || name === "::1" || name === "0:0:0:0:0:0:0:1") return true;
	const parts = name.split(".");
	if (parts.length !== 4 || parts[0] !== "127") return false;
	return parts.every((part) => /^\d+$/.test(part) && Number(part) <= 255);
}

/** True when this hub is bound somewhere a non-loopback client can open a socket. */
function hubListensBeyondLoopback(host: string): boolean {
	return !isLoopbackAddress(host);
}

function resetBucketWait(key: string, now: number): number {
	const rec = resetBuckets.get(key);
	if (!rec) return 0;
	const waitMs = rec.lockedUntil - now;
	return waitMs > 0 ? Math.ceil(waitMs / 1000) : 0;
}

/** Seconds the caller must wait; 0 = allowed. `tokenHash` is omitted before the body is read. */
function checkResetThrottle(address: string, tokenHash: string | null): number {
	const now = resetClock();
	const waits = [resetBucketWait(RESET_ADDRESS_PREFIX + address, now), resetBucketWait(RESET_GLOBAL_KEY, now)];
	if (tokenHash) waits.push(resetBucketWait(RESET_TOKEN_PREFIX + tokenHash, now));
	return Math.max(...waits);
}

function lockSeconds(lockedUntil: number, now: number): number {
	return Math.max(0, Math.ceil((lockedUntil - now) / 1000));
}

/** Counts one failed reset attempt. Returns the longest lock it just left in force, in seconds. */
function registerResetFailure(address: string, tokenHash: string): number {
	const now = resetClock();
	const addr = resetBuckets.get(RESET_ADDRESS_PREFIX + address) ?? { failures: 0, lockedUntil: 0 };
	addr.failures += 1;
	if (addr.failures % RESET_MAX_FAILURES === 0) addr.lockedUntil = now + RESET_ADDRESS_LOCK_MS;
	resetBuckets.set(RESET_ADDRESS_PREFIX + address, addr);

	const token = resetBuckets.get(RESET_TOKEN_PREFIX + tokenHash) ?? { failures: 0, lockedUntil: 0 };
	token.failures += 1;
	if (token.failures % RESET_MAX_FAILURES === 0) {
		const lockCount = token.failures / RESET_MAX_FAILURES;
		const lockMs = Math.min(RESET_TOKEN_BASE_LOCK_MS * 2 ** (lockCount - 1), RESET_TOKEN_MAX_LOCK_MS);
		token.lockedUntil = now + lockMs;
	}
	resetBuckets.set(RESET_TOKEN_PREFIX + tokenHash, token);

	const global = resetBuckets.get(RESET_GLOBAL_KEY) ?? { failures: 0, lockedUntil: 0 };
	global.failures += 1;
	if (global.failures >= RESET_GLOBAL_MAX_FAILURES) {
		global.lockedUntil = now + RESET_GLOBAL_LOCK_MS;
		global.failures = 0;
	}
	resetBuckets.set(RESET_GLOBAL_KEY, global);

	return Math.max(lockSeconds(addr.lockedUntil, now), lockSeconds(token.lockedUntil, now), lockSeconds(global.lockedUntil, now));
}

function resetThrottleClear(address: string, tokenHash: string): void {
	resetBuckets.delete(RESET_ADDRESS_PREFIX + address);
	resetBuckets.delete(RESET_TOKEN_PREFIX + tokenHash);
}

/**
 * Whether the request may touch the machine's data. Two credentials count,
 * and under the single-user model they're the same operator either way:
 * the legacy admin bearer token (automation/scripts, the transition path) or
 * a valid login-session cookie (what the UI uses after setup + login).
 */
/**
 * The 400 for a copilot+docker workflow with no usable GitHub token. `error`
 * stays a plain string code for old clients; `message`, `actions` and the
 * (token-free) `status` let the UI offer "Sign in with GitHub CLI" / "Paste a token".
 */
function sendTokenRequired(res: http.ServerResponse, problem: SandboxTokenProblem): void {
	sendJson(res, 400, problem);
}

/** What "Sign in with GitHub CLI" runs in the terminal. A constant: never built from request input. */
const GH_LOGIN_COMMAND = "gh auth login --web --hostname github.com";

function isAdmin(cfg: HubConfig, headers: http.IncomingHttpHeaders): boolean {
	const provided = bearerToken(headers);
	if (provided.length > 0 && timingSafeEqualStr(provided, cfg.adminToken)) return true;
	return hasSession(headers);
}

/**
 * True when the request is authenticated by the browser session and NOT by the
 * admin bearer token. Pipeline trust decisions use this rather than `isAdmin`:
 * the bearer token is held by the MCP server and so by agents, and an agent must
 * never be able to approve a pipeline that runs on the host (docs/pipelines.md,
 * "Trust"). A request that presents the bearer token is never a session caller,
 * even if it also carries a cookie.
 */
function isSessionCaller(cfg: HubConfig, headers: http.IncomingHttpHeaders): boolean {
	const provided = bearerToken(headers);
	if (provided.length > 0 && timingSafeEqualStr(provided, cfg.adminToken)) return false;
	return hasSession(headers);
}

/**
 * Operator auth plus the linked owner's role. Replaces the per-route `isAdmin`
 * check on mutating (and export) paths. Unlinked hubs stay unrestricted.
 */
function requirePermission(
	cfg: HubConfig,
	req: http.IncomingMessage,
	res: http.ServerResponse,
	...ids: string[]
): boolean {
	if (!isAdmin(cfg, req.headers)) {
		sendJson(res, 401, { error: "unauthorized" });
		return false;
	}
	const mode = resolvePermissionMode();
	if (mode.mode === "unrestricted") return true;
	if (mode.mode === "enforced" && ids.some((id) => mode.permissions.has(id))) return true;
	sendJson(res, 403, { error: "forbidden", permission: ids[0], mode: mode.mode });
	return false;
}

/**
 * Like `requirePermission`, but EVERY id must be granted rather than any one.
 * Scheduling is both running work and managing the workflow (D22): a role
 * that may only execute would otherwise be able to make the hub run things
 * unattended forever, and one that may only manage could schedule runs it
 * isn't allowed to start. The 403 names the first permission missing.
 */
function requireAllPermissions(
	cfg: HubConfig,
	req: http.IncomingMessage,
	res: http.ServerResponse,
	...ids: string[]
): boolean {
	if (!isAdmin(cfg, req.headers)) {
		sendJson(res, 401, { error: "unauthorized" });
		return false;
	}
	const mode = resolvePermissionMode();
	if (mode.mode === "unrestricted") return true;
	const missing = mode.mode === "enforced" ? ids.find((id) => !mode.permissions.has(id)) : ids[0];
	if (missing === undefined) return true;
	sendJson(res, 403, { error: "forbidden", permission: missing, mode: mode.mode });
	return false;
}

/** The permissions every schedule mutation needs (D22). */
const SCHEDULE_PERMISSIONS = ["client.workflows.execute", "client.workflows.manage"] as const;

/**
 * The shared error answer of the schedule mutations: field errors are a 400
 * `invalid_schedule` carrying `fields`; a server-managed series (D15), a
 * missed-only action on something that wasn't missed, and an archived workflow
 * are 409 conflicts, each by type; any other engine refusal (in progress,
 * adopted conversation, a past run) a 400.
 */
function sendScheduleError(res: http.ServerResponse, err: unknown): void {
	if (err instanceof ScheduleValidationError) {
		sendJson(res, 400, { error: "invalid_schedule", message: err.message, fields: err.fields });
	} else if (err instanceof ScheduleServerManagedError) {
		sendJson(res, 409, { error: "server_managed", message: err.message });
	} else if (err instanceof ScheduleNotMissedError) {
		sendJson(res, 409, { error: "not_missed", message: err.message });
	} else if (err instanceof WorkflowArchivedError) {
		sendJson(res, 409, { error: "archived", message: err.message });
	} else {
		sendWorkflowError(res, err);
	}
}

/** A PUT/reschedule body as `setSchedule` input; shape checks are left to it. */
function readScheduleInput(body: Record<string, unknown>): SetScheduleInput {
	return {
		spec: body.spec as SetScheduleInput["spec"],
		timezone: body.timezone as string,
		...(body.includePrevious === undefined ? {} : { includePrevious: body.includePrevious as boolean }),
	};
}

/**
 * How an attachment reaches the browser. `path` is the absolute file on this
 * machine — the same string composed into the agent's prompt, shown in the UI so
 * an operator can see exactly what the agent was given — and `url` is where the
 * thumbnail is fetched from.
 */
function publicAttachment(attachment: Attachment): Record<string, unknown> {
	return {
		id: attachment.id,
		workflowId: attachment.workflowId,
		stepId: attachment.stepId,
		field: attachment.field,
		filename: attachment.filename,
		mime: attachment.mime,
		size: attachment.size,
		path: attachment.path,
		url: `/api/attachments/${attachment.id}/content`,
		createdAt: attachment.createdAt,
	};
}

/**
 * A workflow as the API shows it. `links` is the Targets index a listing built
 * once (`workflowTargetLinks`); without it the link is looked up for this one
 * workflow.
 */
function publicWorkflow(workflow: Workflow, links?: Map<string, WorkflowTargetLink>): Record<string, unknown> {
	const runtime = hookRuntime(workflow.hookUrl);
	const link = links ? (links.get(workflow.id) ?? NO_TARGET_LINK) : workflowTargetLink(workflow.id);
	return {
		id: workflow.id,
		name: workflow.name,
		agentName: workflow.agentName,
		status: workflow.status,
		lastSessionId: workflow.lastSessionId,
		// The operator's own conversation this workflow continues, when it was
		// created from one. Exposed because it changes what the workflow IS: its
		// steps are turns in a thread that existed before it, so "Open conversation"
		// opens something with history the hub never wrote, and a restart goes back
		// to that conversation rather than to a blank one.
		adoptedSessionId: workflow.adoptedSessionId,
		mdPath: workflow.mdPath,
		workdir: runtime.workdir,
		// The directory an operator CHOSE, as opposed to the per-agent sandbox this
		// workflow fell back to — null when it's on its own. The clone dialog seeds
		// its workdir field from this and not from `workdir` above: that one belongs
		// to this agent alone, and offering it to a second agent would put two
		// independent runs in one directory.
		chosenWorkdir: operatorWorkdir(runtime.workdir, workflow.agentName),
		harness: runtime.harness,
		// Lives in the hook rather than on the row, and is read back so the clone
		// dialog can open showing the permissions this workflow actually runs with.
		permissionMode: runtime.permissionMode,
		// The model this workflow's hook spawns with; null = the CLI's default.
		model: runtime.model,
		// The reasoning effort this workflow's hook spawns with (effort.ts); null = the CLI's default.
		effort: runtime.effort,
		// Failure recovery's model (its `<agentName>-recovery` hook); null = the CLI's default.
		recoveryModel: workflow.recoveryModel,
		// Failure recovery's reasoning effort; null = the CLI's default, never the workflow's effort.
		recoveryEffort: workflow.recoveryEffort,
		// The agent the Failure recovery runs with (B5): null = the workflow's own agent.
		recoveryRunner: workflow.recoveryRunner,
		// The agent change waiting for the workflow's work to end (B1), or null: the agent it names, its model and
		// its effort (null = the CLI's default), and when it was asked for.
		agentChange: workflow.agentChange
			? {
					runner: workflow.agentChange.runner,
					model: workflow.agentChange.model,
					effort: workflow.agentChange.effort,
					requestedAt: workflow.agentChange.requestedAt,
				}
			: null,
		// Usage protection: the launch a quota wait holds right now (contract row
		// G3, without its replay internals), or null. Also while paused.
		quotaWait: publicQuotaWait(getActiveQuotaWait(workflow.id)),
		// The Failure recovery running right now, or null.
		recovery: (() => {
			const running = workflow.status === "recovering" ? getRunningRecovery(workflow.id) : null;
			return running ? publicRecovery(running) : null;
		})(),
		// "host" rather than null when there's no sandbox block: the UI shows a
		// containment badge, and "unknown" would read as a warning where the
		// honest answer is "the default, on this machine".
		sandbox: runtime.sandbox?.kind ?? "host",
		image: runtime.sandbox?.image ?? null,
		dockerMounts: workflow.dockerMounts,
		defaultDockerMounts: getDockerMountSettings().mounts,
		effectiveDockerMounts:
			runtime.sandbox?.kind === "docker"
				? effectiveDockerMounts(workflow.agentName, workflow.dockerMounts)
				: [],
		progress: stepProgress(workflow.id),
		conversationContext: workflow.conversationContext,
		// Whether there is one, for the listing, which leaves the text out
		// (see `listedWorkflow`).
		hasConversationContext: workflow.conversationContext !== null,
		contextInjected: workflow.contextInjected,
		// Images pinned to the conversation-context field (field always "context";
		// a step's own attachments ride on the step, see publicStep).
		attachments: listFieldAttachments(workflow.id, null, "context").map(publicAttachment),
		// Whether this status was forced by a human rather than derived from the
		// steps — the UI marks it, and it's why the badge doesn't move on the next
		// poll (see `reconcileStatus`).
		statusManual: workflow.statusManual,
		statusManualAt: workflow.statusManualAt,
		origin: workflow.origin,
		remoteId: workflow.remoteId,
		remoteSyncedAt: workflow.remoteSyncedAt,
		tcpIds: listWorkflowTcpIds(workflow.id),
		tcpSelections: listWorkflowTcpSelections(workflow.id),
		resourceSelections: listWorkflowResourceSelections(workflow.id),
		// When it was archived, or null. A flag beside `status`, never a status of
		// its own: the completed/failed outcome still reads back while archived.
		archivedAt: workflow.archivedAt,
		// The schedule series this workflow belongs to (null when it never was
		// scheduled), and — computed — when it runs next: only an ARMED instance
		// has a next run; a fired, missed or cancelled one keeps its stored
		// schedule fields as history but runs next never.
		schedule: publicSchedule(workflow),
		nextRunAt: workflow.scheduleState === "armed" ? workflow.nextRunAt : null,
		// Targets (targets-store.ts): the Target and milestone this workflow is in
		// (null when it is in none), its 1-based place among the milestone's
		// workflows, and the Target it is the planner of (null when none).
		target: link.target,
		milestone: link.milestone,
		milestoneOrder: link.milestoneOrder,
		plannerOf: link.plannerOf,
		createdAt: workflow.createdAt,
		updatedAt: workflow.updatedAt,
	};
}

/**
 * A workflow as `GET /api/workflows` lists it: `publicWorkflow` without the
 * conversation context text, which was over 90% of a listing the UI polls every
 * 2s. The key is left out rather than null, because null means "it has none":
 * `hasConversationContext` says that, and `GET /api/workflows/:id` has the text.
 */
function listedWorkflow(workflow: Workflow, links: Map<string, WorkflowTargetLink>): Record<string, unknown> {
	const { conversationContext: _text, ...listed } = publicWorkflow(workflow, links);
	return listed;
}

function publicSchedule(workflow: Workflow): Record<string, unknown> | null {
	if (!workflow.seriesId) return null;
	return {
		seriesId: workflow.seriesId,
		seriesName: workflow.seriesName,
		spec: workflow.schedule,
		timezone: workflow.scheduleTimezone,
		includePrevious: workflow.includePrevious,
		state: workflow.scheduleState,
		scheduledFor: workflow.scheduledFor,
		nextRunAt: workflow.nextRunAt,
		previousInstanceId: workflow.previousInstanceId,
		previousRunBlock: workflow.previousRunBlock,
		// `server`: created from the server and managed only there (D15) — the UI
		// shows it read-only, and local schedule edits answer 409 server_managed.
		managedBy: workflow.managedBy,
		announcedAt: workflow.announcedAt,
	};
}

function publicNotice(notice: ScheduleNotice): Record<string, unknown> {
	return { ...notice };
}

/**
 * What a standalone step runs with: its own settings, or its workflow's where
 * it has none (a null model is the CLI's default). Null for every other kind,
 * and when the workflow's hook is not on this machine.
 */
function standaloneEffective(step: Step): Record<string, string | null> | null {
	if (step.kind !== "standalone") return null;
	const workflow = getWorkflow(step.workflowId);
	const runs = workflow ? standaloneRuntime(step, workflow) : null;
	return runs && { runner: runs.runner, model: runs.model, effort: runs.effort, permissionMode: runs.permissionMode, sandbox: runs.sandbox };
}

function publicStep(step: Step, cfg: HubConfig): Record<string, unknown> {
	const queued = resolveQueuedReason(step);
	return {
		id: step.id,
		workflowId: step.workflowId,
		// "task" (what the operator wrote) or "context" (the hub-owned step that
		// delivers the workflow's background before everything else). The UI needs
		// it to pin that row, drop it from the selection maths and hide the actions
		// the server would refuse anyway.
		kind: step.kind,
		// The command step's pipeline and inputs. Null for every other kind. `pipeline`
		// is the summary the UI shows; `trusted` says whether it would run now.
		pipelineId: step.pipelineId,
		pipelineInputs: step.pipelineInputs,
		// A command step's branch agents (docs/pipelines.md, "Branch agents"). Null = none.
		onSuccessTask: step.onSuccessTask,
		onFailureTask: step.onFailureTask,
		pipeline: pipelineSummaryFor(step.pipelineId),
		// A standalone step's own settings (null = inherited from its workflow), and
		// what it runs with once those are filled in. All null for every other kind.
		standaloneRunner: step.standaloneRunner,
		standaloneModel: step.standaloneModel,
		standalonePermissionMode: step.standalonePermissionMode,
		standaloneSandbox: step.standaloneSandbox,
		standaloneEffort: step.standaloneEffort,
		standaloneEffective: standaloneEffective(step),
		orderIndex: step.orderIndex,
		description: step.description,
		status: step.status,
		result: step.result,
		// Whether the main conversation has a standalone step's output yet. Null for
		// every other kind, and until the step is done with one.
		outputDelivered: standaloneOutputDelivered(step),
		error: step.error,
		sessionId: step.sessionId,
		// The agent, model and effort of the step's last run (B6): null before its first run.
		ranWith: step.ranWith,
		createdAt: step.createdAt,
		startedAt: step.startedAt,
		queuedAt: step.queuedAt,
		finishedAt: step.finishedAt,
		manualRun: step.manualRun,
		manualReview: step.manualReview,
		// Whether this step's work is delegated to a subagent (default) or run
		// inline on the shared session.
		useSubagent: step.useSubagent,
		acceptanceCriteria: step.acceptanceCriteria,
		// Images pinned to this step's two text inputs, in one list discriminated by
		// `field` ("description" | "acceptance") — the UI filters it per textarea.
		attachments: listStepAttachments(step.id).map(publicAttachment),
		maxRetries: step.maxRetries,
		retryIntervalSeconds: step.retryIntervalSeconds,
		retryCount: step.retryCount,
		// Failure recovery ("Recover on failure"), its budget and the recoveries used.
		recoverOnFailure: step.recoverOnFailure,
		maxRecoveries: step.maxRecoveries,
		recoveryCount: step.recoveryCount,
		// When the next attempt of a retry wait is due (ISO-8601 UTC), or null. Only
		// meaningful while the step is `pending`; the UI counts down to it.
		retryAt: step.retryAt,
		phase: step.phase,
		selected: step.selected,
		// Set by the manual status override, so the UI can mark a status a person
		// asserted rather than one a run reported.
		statusManual: step.statusManual,
		statusManualAt: step.statusManualAt,
		// Progress watchdog (see progress.ts): when the agent was last seen doing
		// something and what the derived activity state is. `activity` is null for
		// anything that isn't `running` — there's nothing to watch.
		lastProgressAt: step.lastProgressAt,
		lastProgressKind: step.lastProgressKind,
		activity: stepActivity(step, cfg),
		...(queued ?? {}),
		notes: listStepNotes(step.id).map((n) => ({
			id: n.id,
			content: n.content,
			theme: n.theme,
			source: n.source,
			createdAt: n.createdAt,
			updatedAt: n.updatedAt,
		})),
	};
}

function publicTcpUsage(usage: import("./tcp-usage.ts").TcpUsage): import("./tcp-usage.ts").TcpUsage {
	return usage;
}

function catalogCopyUsable(item: { origin?: string; revoked?: boolean }): boolean {
	if (item.origin !== "server") return true;
	return canUseServerResources() && item.revoked !== true;
}

function rejectUnusableServerResource(res: http.ServerResponse, resourceId: string): true {
	sendJson(res, 403, { error: "server_resource_disabled", resourceId });
	return true;
}

function firstUnusableAddedTcp(workflowId: string, selections: TcpSelection[]): string | null {
	const current = new Set(listWorkflowTcpSelections(workflowId).map((selection) => selection.tcpId));
	for (const selection of selections) {
		if (current.has(selection.tcpId)) continue;
		const tcp = getTcp(selection.tcpId);
		if (tcp && !catalogCopyUsable(tcp)) return tcp.id;
	}
	return null;
}

function firstUnusableAddedResourceSet(workflowId: string, selections: ResourceSelection[]): string | null {
	const current = new Set(listWorkflowResourceSelections(workflowId).map((selection) => selection.resourceSetId));
	for (const selection of selections) {
		if (current.has(selection.resourceSetId)) continue;
		const set = getResourceSet(selection.resourceSetId);
		if (set && !catalogCopyUsable(set)) return set.id;
	}
	return null;
}

function firstUnusableTemplateRef(tcpSelections: unknown, resourceSelections: unknown): string | null {
	const tcpList =
		Array.isArray(tcpSelections) && tcpSelections.every((item) => typeof item === "string")
			? tcpIdsToSelections(tcpSelections as string[])
			: normalizeTcpSelections(tcpSelections);
	for (const selection of tcpList) {
		const tcp = getTcp(selection.tcpId);
		if (tcp && !catalogCopyUsable(tcp)) return tcp.id;
	}
	for (const selection of normalizeResourceSelections(resourceSelections)) {
		const set = getResourceSet(selection.resourceSetId);
		if (set && !catalogCopyUsable(set)) return set.id;
	}
	return null;
}

/**
 * A pipeline without its text: what the list and the catalog need. The source
 * is served only by the detail route, so a list response is never a bulk dump of
 * every script on the hub.
 */
function publicPipelineSummary(p: Pipeline): Record<string, unknown> {
	// The declared inputs, so the step editor can offer one field per input without
	// parsing YAML in the browser. Empty when the stored text does not validate.
	const spec = pipelineSpec(p);
	const inputs = spec
		? Object.fromEntries(
				Object.entries(spec.inputs).map(([name, input]) => [
					name,
					{ description: input.description, required: input.required, default: input.default },
				]),
			)
		: {};
	return {
		id: p.id,
		name: p.name,
		tags: p.tags,
		inputs,
		origin: p.origin,
		trusted: isTrusted(p),
		revoked: p.revoked,
		syncSource: p.syncSource,
		syncedAt: p.syncedAt,
		createdAt: p.createdAt,
		updatedAt: p.updatedAt,
	};
}

/** The full pipeline, for the detail and save responses. Never carries a secret value (pipelines do not hold any). */
function publicPipeline(p: Pipeline): Record<string, unknown> {
	return {
		...publicPipelineSummary(p),
		source: p.source,
		sourceHash: p.sourceHash,
		trustedHash: p.trustedHash,
	};
}

/** A run for the API: its attempt and job steps, without the on-disk log path. */
function publicPipelineRun(run: PipelineRun): Record<string, unknown> {
	return {
		id: run.id,
		stepId: run.stepId,
		workflowId: run.workflowId,
		attempt: run.attempt,
		pipelineId: run.pipelineId,
		sourceHash: run.sourceHash,
		conclusion: run.conclusion,
		cancelled: run.cancelled,
		error: run.error,
		startedAt: run.startedAt,
		finishedAt: run.finishedAt,
		steps: run.steps.map((s) => ({
			index: s.index,
			name: s.name,
			status: s.status,
			exitCode: s.exitCode,
			startedAt: s.startedAt,
			finishedAt: s.finishedAt,
		})),
	};
}

/**
 * Maps a pipeline-store or secret error onto its HTTP answer. Anything else is
 * a bug, answered as a 500 so the request is never left without a response.
 */
function sendPipelineError(res: http.ServerResponse, err: unknown): void {
	if (err instanceof PipelineStoreError) {
		switch (err.code) {
			case "invalid_pipeline":
				sendJson(res, 400, { error: "invalid_pipeline", errors: err.errors });
				return;
			case "stale_hash":
				sendJson(res, 409, { error: "stale_hash" });
				return;
			case "in_use":
				sendJson(res, 409, { error: "in_use", references: err.references });
				return;
			case "server_managed":
				sendJson(res, 409, { error: "server_managed" });
				return;
			case "unsupported_schema_version":
			case "invalid_bundle":
				sendJson(res, 400, { error: err.code });
				return;
		}
	}
	if (err instanceof PipelineSecretError) {
		sendJson(res, err.code === "missing_secret" ? 409 : 400, { error: err.code, message: err.message });
		return;
	}
	sendJson(res, 500, { error: "internal" });
}

/** The answer to a refused memory read or write: the store's status and `{ error, message, ... }`. */
function sendMemoryError(res: http.ServerResponse, err: unknown): void {
	if (err instanceof MemoryError) {
		sendJson(res, err.status, err.body());
		return;
	}
	sendJson(res, 500, { error: "internal", message: String((err as Error)?.message ?? err) });
}

function publicTcp(tcp: Tcp): Record<string, unknown> {
	return {
		id: tcp.id,
		name: tcp.name,
		tags: tcp.tags,
		tools: tcp.tools,
		origin: tcp.origin,
		usable: catalogCopyUsable(tcp),
		revoked: tcp.revoked === true,
		createdAt: tcp.createdAt,
		updatedAt: tcp.updatedAt,
	};
}

function publicResourceSet(set: ResourceSet): Record<string, unknown> {
	return {
		id: set.id,
		name: set.name,
		tags: set.tags,
		resources: set.resources,
		origin: set.origin,
		usable: catalogCopyUsable(set),
		revoked: set.revoked === true,
		createdAt: set.createdAt,
		updatedAt: set.updatedAt,
	};
}

/**
 * Runs a write that stores template steps, answering 400 with the reason when
 * one of them is of a kind this hub does not know (`TemplateStepError`). Null
 * then; what `store` returned otherwise. Any other error is the caller's.
 */
function storeTemplate<T>(res: http.ServerResponse, store: () => T): T | null {
	try {
		return store();
	} catch (err) {
		if (!(err instanceof TemplateStepError)) throw err;
		sendJson(res, 400, { error: err.message, code: err.code });
		return null;
	}
}

function publicTemplate(template: Template): Record<string, unknown> {
	return {
		id: template.id,
		name: template.name,
		tags: template.tags,
		steps: template.steps,
		tcpIds: template.tcpIds,
		tcpSelections: template.tcpSelections,
		resourceSelections: template.resourceSelections,
		origin: template.origin,
		usable: catalogCopyUsable(template),
		revoked: template.revoked === true,
		createdAt: template.createdAt,
		updatedAt: template.updatedAt,
	};
}

/** Reads the optional run config (acceptance criteria + manual-review gate + subagent toggle + retry budget + retry wait) from a step create/edit body. */
/** What a step create or edit body says about the step's kind, and the settings only one kind has. */
interface StepKindFields extends Partial<StandaloneFields> {
	kind?: StepKind;
	pipelineId?: string | null;
	pipelineInputs?: Record<string, string> | null;
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
	acceptBypassRisk?: boolean;
}

/**
 * The kind of a step create or edit body, and its command and standalone
 * fields. Only the fields the client sent are returned, so an edit that omits
 * them leaves the stored step alone. A bad shape is a WorkflowError, which the
 * routes answer as a 400.
 */
function readKindFields(body: Record<string, unknown>): StepKindFields {
	const out: StepKindFields = {};
	// A command step's branch agents (docs/pipelines.md, "Branch agents"). Only
	// sent fields are returned; null or a blank string clears the agent.
	for (const key of ["onSuccessTask", "onFailureTask"] as const) {
		if (!(key in body)) continue;
		const value = body[key];
		if (value !== null && typeof value !== "string") throw new WorkflowError(`${key} must be a string or null`);
		out[key] = typeof value === "string" && value.trim() !== "" ? value : null;
	}
	if ("kind" in body) {
		if (body.kind !== "task" && body.kind !== "command" && body.kind !== "standalone") {
			throw new WorkflowError("kind must be \"task\", \"command\" or \"standalone\"");
		}
		out.kind = body.kind;
	}
	// A standalone step's settings; null or a blank string = inherited.
	for (const key of ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox", "standaloneEffort"] as const) {
		if (!(key in body)) continue;
		const value = body[key];
		if (value !== null && typeof value !== "string") throw new WorkflowError(`${key} must be a string or null`);
		out[key] = typeof value === "string" ? value.trim() || null : null;
	}
	if (body.acceptBypassRisk === true) out.acceptBypassRisk = true;
	if ("pipelineId" in body) {
		out.pipelineId = typeof body.pipelineId === "string" && body.pipelineId !== "" ? body.pipelineId : null;
	}
	if ("pipelineInputs" in body) {
		const value = body.pipelineInputs;
		if (value === null) {
			out.pipelineInputs = null;
		} else if (
			typeof value !== "object" ||
			Array.isArray(value) ||
			Object.values(value as Record<string, unknown>).some((v) => typeof v !== "string")
		) {
			throw new WorkflowError("pipelineInputs must be an object whose values are strings");
		} else {
			out.pipelineInputs = { ...(value as Record<string, string>) };
		}
	}
	return out;
}

/** The light pipeline summary a step payload carries: enough to show the name and whether it runs. */
function pipelineSummaryFor(pipelineId: string | null): { id: string; name: string | null; trusted: boolean } | null {
	if (!pipelineId) return null;
	const pipeline = getPipeline(pipelineId);
	if (!pipeline) return { id: pipelineId, name: null, trusted: false };
	return { id: pipeline.id, name: pipeline.name, trusted: isTrusted(pipeline) };
}

function readStepConfig(body: Record<string, unknown>): {
	acceptanceCriteria?: string | null;
	manualReview?: boolean;
	useSubagent?: boolean;
	maxRetries?: number;
	retryIntervalSeconds?: number;
	recoverOnFailure?: boolean;
	maxRecoveries?: number;
} {
	const config: {
		acceptanceCriteria?: string | null;
		manualReview?: boolean;
		useSubagent?: boolean;
		maxRetries?: number;
		retryIntervalSeconds?: number;
		recoverOnFailure?: boolean;
		maxRecoveries?: number;
	} = {};
	// Failure recovery. Strict, unlike the older fields: a value that isn't what
	// it says is a 400, never silently coerced. Omitted = unchanged on an edit.
	if ("recoverOnFailure" in body && body.recoverOnFailure !== undefined) {
		if (typeof body.recoverOnFailure !== "boolean") throw new WorkflowError("recoverOnFailure must be a boolean");
		config.recoverOnFailure = body.recoverOnFailure;
	}
	if ("maxRecoveries" in body && body.maxRecoveries !== undefined) {
		const value = body.maxRecoveries;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
			throw new WorkflowError("maxRecoveries must be an integer ≥ 0");
		}
		config.maxRecoveries = value;
	}
	if ("acceptanceCriteria" in body) {
		config.acceptanceCriteria = typeof body.acceptanceCriteria === "string" ? body.acceptanceCriteria : null;
	}
	// Only when the client actually sent the field — an edit that omits it must
	// leave the gate as it was, never silently clear it (see `editStep`).
	if ("manualReview" in body) config.manualReview = body.manualReview === true;
	// Same "only when actually sent" rule, mirrored: absent leaves the stored
	// toggle alone, and since the toggle defaults to ON only an explicit `false`
	// makes a step run inline.
	if ("useSubagent" in body) config.useSubagent = body.useSubagent !== false;
	if (body.maxRetries != null && Number.isFinite(Number(body.maxRetries))) {
		config.maxRetries = Math.max(0, Math.floor(Number(body.maxRetries)));
	}
	if (body.retryIntervalSeconds != null && Number.isFinite(Number(body.retryIntervalSeconds))) {
		config.retryIntervalSeconds = Math.max(0, Math.floor(Number(body.retryIntervalSeconds)));
	}
	return config;
}

/**
 * The shared error answer of the run entry points (start/resume/restart and a
 * step's ▶ run): an archived workflow is a 409 `{"error":"archived"}` and a
 * schedule's armed instance a 409 `{"error":"scheduled_armed"}` — conflicts
 * with the workflow's state, distinguished by type (see `WorkflowArchivedError`
 * / `WorkflowScheduledArmedError`) — any other engine refusal a 400, anything
 * else 500.
 */
function sendRunError(res: http.ServerResponse, err: unknown): void {
	if (err instanceof TargetPausedError) {
		sendJson(res, 409, { error: "target_paused", message: err.message });
		return;
	}
	if (err instanceof WorkflowRecoveringError) {
		sendJson(res, 409, { error: "recovering", message: err.message });
		return;
	}
	if (err instanceof WorkflowQuotaWaitError) {
		sendJson(res, 409, { error: "quota_wait", message: err.message });
		return;
	}
	if (err instanceof WorkflowArchivedError) {
		sendJson(res, 409, { error: "archived", message: err.message });
		return;
	}
	if (err instanceof WorkflowScheduledArmedError) {
		sendJson(res, 409, { error: "scheduled_armed", message: err.message });
		return;
	}
	sendWorkflowError(res, err);
}

/**
 * The generic answer to an engine refusal: 409 `{"error":"recovering"}` while a
 * Failure recovery owns the workflow, any other `WorkflowError` a 400, anything
 * else a 500.
 */
function sendWorkflowError(res: http.ServerResponse, err: unknown): void {
	// createWorkflow/cloneWorkflow refuse an unknown `milestoneId` with the
	// Targets store's own code (404 unknown_milestone), before creating anything.
	if (err instanceof TargetStoreError) {
		sendTargetError(res, err);
		return;
	}
	if (err instanceof WorkflowRecoveringError) {
		sendJson(res, 409, { error: "recovering", message: err.message });
		return;
	}
	if (err instanceof WorkflowQuotaWaitError) {
		sendJson(res, 409, { error: "quota_wait", message: err.message });
		return;
	}
	if (err instanceof WorkflowEscalationError) {
		// The code lets the UI offer to confirm it, instead of only showing the text.
		sendJson(res, 400, { error: err.message, code: "accept_bypass_risk_required" });
		return;
	}
	if (err instanceof WorkflowNoAgentChangeError) {
		sendJson(res, 409, { error: "no_agent_change", message: err.message });
		return;
	}
	sendJson(res, err instanceof WorkflowError ? 400 : 500, { error: String((err as Error).message ?? err) });
}

/**
 * The answer for a Targets refusal: the store's code as `error`, with the field
 * errors of a 400 `invalid_target` and the workflows that keep a milestone from
 * being deleted (409 `milestone_not_empty`). Anything else is a 500.
 */
/**
 * Delivers a Target's pending wakes for a route (target-wake.ts). Never
 * rejects: a wake that could not be delivered stays queued and is logged, and
 * the change the request made stands.
 */
async function deliverWakes(cfg: HubConfig, log: Logger, targetId: string): Promise<void> {
	try {
		await deliverPendingWakes(targetId, { cfg, log });
	} catch (err) {
		log(`target ${targetId}: wake delivery failed: ${String(err)}`, "warning");
	}
}

/**
 * After a workflow can take steps again (unarchived, its schedule cancelled):
 * when it is a Target's planner, the wakes it was refusing go to it now.
 */
async function deliverHeldWakes(cfg: HubConfig, log: Logger, workflowId: string): Promise<void> {
	const planned = workflowTargetLink(workflowId).plannerOf;
	if (planned) await deliverWakes(cfg, log, planned.id);
}

/**
 * The answer for a refused Start Target: 409 `target_start_blocked` with its
 * reason (nothing changed), 502 `planner_launch_failed` (the Target keeps its
 * status); anything else as the Targets routes answer it.
 */
function sendStartError(res: http.ServerResponse, err: unknown): void {
	if (err instanceof TargetStartBlocked) {
		sendJson(res, 409, { error: "target_start_blocked", reason: err.reason, message: err.message });
		return;
	}
	if (err instanceof PlannerLaunchFailed) {
		sendJson(res, 502, { error: "planner_launch_failed", message: err.message });
		return;
	}
	if (err instanceof PlannerLaunchUnconfirmed) {
		sendJson(res, 502, { error: "planner_launch_unconfirmed", message: err.message });
		return;
	}
	sendTargetError(res, err);
}

function sendTargetError(res: http.ServerResponse, err: unknown): void {
	if (err instanceof TargetStoreError) {
		const payload: Record<string, unknown> = { error: err.code };
		if (err.code === "invalid_target") payload.errors = err.errors;
		if (err.code === "milestone_not_empty") payload.workflowIds = err.workflowIds;
		if (err.code === "target_pause_blocked") payload.reason = err.reason;
		if (err.code === "target_pause_blocked" || err.code === "target_paused" || err.code === "target_resuming") {
			payload.message = err.message;
		}
		sendJson(res, targetErrorStatus(err.code), payload);
		return;
	}
	sendJson(res, 500, { error: String((err as Error).message ?? err) });
}

const TARGET_ARCHIVED_FILTERS: readonly TargetArchivedFilter[] = ["exclude", "include", "only"];

/** The Target fields a POST/PATCH body may carry, passed to the store as they came (it validates them). */
function targetInputFrom(body: Record<string, unknown>, allowArchived: boolean): TargetInput {
	const input: TargetInput = {};
	for (const key of ["name", "goal", "doneCriteria", "instructions", "workdirs", "releaseTagPattern", "status"] as const) {
		if (key in body) input[key] = body[key];
	}
	if (allowArchived && "archived" in body) input.archived = body.archived;
	return input;
}

/** One milestone of a Target's detail, as the milestone routes answer it. */
function milestoneOfDetail(detail: TargetDetail | null, milestoneId: string): TargetDetail["milestones"][number] | null {
	return detail?.milestones.find((m) => m.id === milestoneId) ?? null;
}

const NO_TARGET_LINK: WorkflowTargetLink = { target: null, milestone: null, milestoneOrder: null, plannerOf: null };

/** A recovery attempt as the operator API shows it — never its token hash or callback token. */
function publicRecovery(recovery: Recovery): Record<string, unknown> {
	return {
		id: recovery.id,
		stepId: recovery.stepId,
		status: recovery.status,
		failureKind: recovery.failureKind,
		reason: recovery.reason,
		changes: recovery.changes,
		outcomeReason: recovery.outcomeReason,
		result: recovery.result,
		sessionId: recovery.sessionId,
		notification: recovery.notification,
		startedAt: recovery.startedAt,
		runStartedAt: recovery.runStartedAt,
		finishedAt: recovery.finishedAt,
	};
}

/** Answers a recovery API refusal (or anything unexpected) for the recovery routes. */
function sendRecoveryError(res: http.ServerResponse, err: unknown): void {
	if (err instanceof RecoveryApiError) {
		sendJson(res, err.status, { error: err.code, message: err.message });
		return;
	}
	if (err instanceof WorkflowError) {
		sendJson(res, 400, { error: "refused", message: err.message });
		return;
	}
	sendJson(res, 500, { error: String((err as Error).message ?? err) });
}

/** Wire shape of the auto-archive setting (snake_case key, as the API documents it). */
function publicArchiveSettings(settings: { archiveAfterDays: number; updatedAt: string | null }): Record<string, unknown> {
	return { archive_after_days: settings.archiveAfterDays, updatedAt: settings.updatedAt };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
}

function isJsonContentType(value: string | string[] | undefined): boolean {
	if (typeof value !== "string") return false;
	const media = value.split(";")[0]?.trim().toLowerCase() ?? "";
	return media === "application/json";
}

/**
 * Bridge contract row B2: a failed run stopped by the provider's usage limit
 * carries `failure: { kind: "usage_limit", resetsAt: <ISO or null> }`. Anything
 * else (no field: an ordinary failure, a transient 429, an older bridge; another
 * kind) is not a usage-limit cut.
 */
function usageLimitFailure(raw: unknown): { resetsAt: string | null } | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const failure = raw as { kind?: unknown; resetsAt?: unknown };
	if (failure.kind !== "usage_limit") return undefined;
	return { resetsAt: typeof failure.resetsAt === "string" ? failure.resetsAt : null };
}

function readJsonBody(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	maxBytes: number,
	onBody: (body: Record<string, unknown>) => void | Promise<void>,
): void {
	// A browser on another port is the same site as this hub, so it can POST
	// `text/plain` (a "simple" request) with no CORS preflight and with the
	// session cookie attached. Refusing anything but application/json here
	// makes that body a 415 before it is parsed. Callers that already send
	// application/json — the UI, the CLI, the MCP server, awb — are unchanged.
	// `application/json; charset=utf-8` counts; the parameters are ignored.
	if (!isJsonContentType(req.headers["content-type"])) {
		sendJson(res, 415, { error: "unsupported_media_type" });
		req.resume();
		return;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	let aborted = false;
	req.on("data", (chunk: Buffer) => {
		if (aborted) return;
		size += chunk.length;
		if (size > maxBytes) {
			aborted = true;
			sendJson(res, 413, { error: "payload_too_large" });
			req.destroy();
			return;
		}
		chunks.push(chunk);
	});
	req.on("end", () => {
		if (aborted) return;
		try {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			if (typeof body !== "object" || body === null) throw new Error("not an object");
			const handled = onBody(body as Record<string, unknown>);
			// An async handler (one that waits on a probe) fails the same way a sync throw does.
			if (handled) handled.catch(() => sendJson(res, 400, { error: "invalid_json" }));
		} catch {
			sendJson(res, 400, { error: "invalid_json" });
		}
	});
	req.on("error", () => {
		if (!aborted) sendJson(res, 400, { error: "bad_request" });
	});
}

/**
 * Why `model` can't be used for `runner`, or null when it can. Only ids Settings
 * has enabled for that runner are accepted (so an id is never invented), which
 * is also why a picker can't offer something this refuses.
 */
function modelRejection(runner: string, model: string): string | null {
	return modelProblem(runner, model, getAgentModelSettings().runners);
}

/**
 * Reads the body of `PATCH /api/workflows/:id/agent` (contract B1) into the change it asks for, or the 400
 * message for a value of the wrong type or an agent that does not exist. Only `runner` is required; an
 * absent or null model or effort is the new agent's CLI default. The model, the effort and the rest that
 * depend on the agent are checked by `agentChangeProblem`.
 */
function agentChangeInputOf(body: Record<string, unknown>, ownRecoveryAgent = false): AgentChangeInput | string {
	if (typeof body.runner !== "string" || body.runner === "") {
		return `runner is required (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})`;
	}
	if (!PUBLISHABLE_RUNNERS.includes(body.runner as PublishableRunner)) {
		return `invalid runner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})`;
	}
	const runner = body.runner;
	// The texts of the create route (POST /api/workflows), word for word.
	if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
		return "invalid model (expected a model id string)";
	}
	// With a Failure recovery agent of its own (B5) the recovery's model and effort are not read from this request: they stay.
	if (!ownRecoveryAgent && body.recoveryModel !== undefined && body.recoveryModel !== null && typeof body.recoveryModel !== "string") {
		return "invalid recoveryModel (expected a model id string)";
	}
	const effortError = effortProblem(runner, body.effort, "effort");
	if (effortError) return effortError;
	const recoveryEffortError = ownRecoveryAgent ? null : effortProblem(runner, body.recoveryEffort, "recoveryEffort");
	if (recoveryEffortError) return recoveryEffortError;
	const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
	return {
		runner,
		model: text(body.model),
		effort: normalizeEffort(body.effort),
		recoveryModel: ownRecoveryAgent ? null : text(body.recoveryModel),
		recoveryEffort: ownRecoveryAgent ? null : normalizeEffort(body.recoveryEffort),
	};
}

/**
 * Why an agent change to `input` is refused, or null when it is allowed (contract B1). The values are checked
 * as the create route checks them, with the same messages: the agent must be installed here (unless the
 * workflow runs in docker, whose image ships it), a docker workflow needs docker, a copilot one in docker needs
 * its GitHub token, and the model must be enabled for the agent (for the recovery too, B5).
 */
async function agentChangeProblem(
	input: AgentChangeInput,
	sandbox: PublishableSandbox,
): Promise<{ error: string } | { token: SandboxTokenProblem } | null> {
	if (sandbox === "docker" && !(await dockerAvailableNow())) {
		return {
			error:
				"docker is not available on this host (no docker on PATH, or the daemon isn't running), so a docker workflow's steps could not run. Start Docker and retry, or create this workflow on the host sandbox.",
		};
	}
	const tokenProblem = sandboxTokenProblem(input.runner, sandbox);
	if (tokenProblem) return { token: tokenProblem };
	if (sandbox !== "docker" && !(await runnerInstalledNow(input.runner as PublishableRunner))) {
		return {
			error: `runner '${input.runner}' is not installed on this host (install it or use sandbox: docker with an image that ships it)`,
		};
	}
	if (input.model) {
		if (!validModelId(input.model)) return { error: "invalid model id" };
		const rejection = modelRejection(input.runner, input.model);
		if (rejection) return { error: rejection };
	}
	if (input.recoveryModel) {
		if (!validModelId(input.recoveryModel)) return { error: "invalid recoveryModel id" };
		const rejection = modelRejection(input.runner, input.recoveryModel);
		if (rejection) return { error: `recoveryModel: ${rejection}` };
	}
	return null;
}

/** The body of `PATCH /api/workflows/:id/recovery-agent` (contract B5): the Failure recovery's agent, model and effort. */
interface RecoveryAgentInput {
	/** The CLI the recovery runs with; null = the workflow's own agent. */
	runner: PublishableRunner | null;
	model: string | null;
	/** The effort as sent: checked against the recovery's agent by `recoveryAgentProblem`. */
	effortRaw: unknown;
}

/**
 * Reads the body of the recovery-agent route into the agent it asks for, or the 400 message for a value of the wrong
 * type or an agent that does not exist. Every field is optional: an absent or null model or effort is the CLI default.
 */
function recoveryAgentInputOf(body: Record<string, unknown>): RecoveryAgentInput | string {
	const raw = body.recoveryRunner;
	const hasRunner = raw !== undefined && raw !== null && raw !== "";
	if (hasRunner && (typeof raw !== "string" || !PUBLISHABLE_RUNNERS.includes(raw as PublishableRunner))) {
		return `invalid recoveryRunner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})`;
	}
	// The texts of the create route (POST /api/workflows), word for word.
	if (body.recoveryModel !== undefined && body.recoveryModel !== null && typeof body.recoveryModel !== "string") {
		return "invalid recoveryModel (expected a model id string)";
	}
	const model = typeof body.recoveryModel === "string" && body.recoveryModel.trim() !== "" ? body.recoveryModel.trim() : null;
	return { runner: hasRunner ? (raw as PublishableRunner) : null, model, effortRaw: body.recoveryEffort };
}

/**
 * Why a Failure recovery agent is refused, or null when it is allowed (contract B5). The values are checked against the
 * agent the recovery runs with, as the create route checks them: the level must be one of that agent's; in docker the
 * agent's token must be there; on the host it must be installed; the model must be enabled for it. Same messages as the
 * create route's `recoveryModel` and `recoveryEffort`.
 */
async function recoveryAgentProblem(
	input: RecoveryAgentInput,
	sandbox: PublishableSandbox,
	workflowAgent: string | null,
): Promise<{ error: string } | { token: SandboxTokenProblem } | null> {
	const agent = input.runner ?? workflowAgent ?? "claude";
	const effortError = effortProblem(agent, input.effortRaw, "recoveryEffort");
	if (effortError) return { error: effortError };
	if (sandbox === "docker" && !(await dockerAvailableNow())) {
		return {
			error:
				"docker is not available on this host (no docker on PATH, or the daemon isn't running), so a docker workflow's steps could not run. Start Docker and retry, or create this workflow on the host sandbox.",
		};
	}
	const tokenProblem = sandboxTokenProblem(agent, sandbox);
	if (tokenProblem) return { token: tokenProblem };
	if (sandbox !== "docker" && !(await runnerInstalledNow(agent as PublishableRunner))) {
		return { error: `runner '${agent}' is not installed on this host (install it or use sandbox: docker with an image that ships it)` };
	}
	if (input.model) {
		if (!validModelId(input.model)) return { error: "invalid recoveryModel id" };
		const rejection = modelRejection(agent, input.model);
		if (rejection) return { error: `recoveryModel: ${rejection}` };
	}
	return null;
}

/**
 * Reads the runtime fields of a clone body into `CloneOverrides`, answering the
 * request itself and returning null when one of them is refused.
 *
 * Same fields and same rules as POST /api/workflows — the clone dialog is the
 * new-workflow form — but the semantics differ where it counts, which is why
 * this is its own parser rather than a share with the create route: there, an
 * absent field and an empty one both mean "the default"; here an ABSENT field
 * inherits the source's value and an empty one is an explicit "make it the
 * default". A clone moved off `bypassPermissions` back to read-only has to be
 * able to say so, and it can only say it by sending the key empty.
 */
async function parseCloneOverrides(body: Record<string, unknown>, res: http.ServerResponse): Promise<CloneOverrides | null> {
	const overrides: CloneOverrides = {};
	// Empty string = "no directory of my own", i.e. give the clone its own
	// per-agent sandbox rather than the source's checkout.
	if ("workdir" in body) {
		const raw = typeof body.workdir === "string" ? body.workdir.trim() : "";
		overrides.workdir = raw === "" ? null : raw.replace(/^~(?=\/|$)/, os.homedir());
	}
	if ("name" in body) {
		const raw = typeof body.name === "string" ? body.name.trim() : "";
		// A clone with no name would be nameless; `cloneWorkflow` would happily
		// take "" and `createWorkflow` would then throw a 500-shaped error.
		if (raw === "") {
			sendJson(res, 400, { error: "name is required" });
			return null;
		}
		overrides.name = raw;
	}
	if ("permissionMode" in body) {
		const raw = typeof body.permissionMode === "string" ? body.permissionMode : "";
		if (raw !== "" && !PUBLISHABLE_PERMISSION_MODES.includes(raw as PublishablePermissionMode)) {
			sendJson(res, 400, { error: `invalid permissionMode (allowed: ${PUBLISHABLE_PERMISSION_MODES.join(", ")})` });
			return null;
		}
		// Inherited or not, bypassPermissions is arbitrary command execution on
		// this machine and has to be opted into for THIS workflow — a clone is a
		// second agent with a second sandbox, not a continuation of the first.
		if (raw === "bypassPermissions" && body.acceptBypassRisk !== true) {
			sendJson(res, 400, {
				error:
					"bypassPermissions disables every permission check for this workflow's steps. Send acceptBypassRisk: true to confirm you want that.",
			});
			return null;
		}
		overrides.permissionMode = raw === "" ? null : (raw as PublishablePermissionMode);
	}
	if ("runner" in body) {
		const raw = typeof body.runner === "string" ? body.runner : "";
		if (raw !== "" && !PUBLISHABLE_RUNNERS.includes(raw as PublishableRunner)) {
			sendJson(res, 400, { error: `invalid runner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})` });
			return null;
		}
		overrides.runner = raw === "" ? null : (raw as PublishableRunner);
	}
	// Empty = "CLI default"; absent = inherit the source's model (when the runner
	// is unchanged). Whether the id is enabled is checked by the route, which
	// knows the source's runner.
	if ("model" in body) {
		if (body.model !== null && typeof body.model !== "string") {
			sendJson(res, 400, { error: "invalid model (expected a model id string, or empty for the CLI default)" });
			return null;
		}
		const raw = typeof body.model === "string" ? body.model.trim() : "";
		if (raw !== "" && !validModelId(raw)) {
			sendJson(res, 400, { error: "invalid model id" });
			return null;
		}
		overrides.model = raw === "" ? null : raw;
	}
	// Failure recovery's model, by the same rule: empty/null = CLI default, absent = inherit.
	if ("recoveryModel" in body) {
		if (body.recoveryModel !== null && typeof body.recoveryModel !== "string") {
			sendJson(res, 400, { error: "invalid recoveryModel (expected a model id string, or empty for the CLI default)" });
			return null;
		}
		const raw = typeof body.recoveryModel === "string" ? body.recoveryModel.trim() : "";
		if (raw !== "" && !validModelId(raw)) {
			sendJson(res, 400, { error: "invalid recoveryModel id" });
			return null;
		}
		overrides.recoveryModel = raw === "" ? null : raw;
	}
	// The reasoning efforts, by the same three-valued rule: empty/null = CLI
	// default, absent = inherit the source's (while the agent is the same). Whether
	// the level is one of the clone's runner's is checked by the route.
	// Failure recovery's own agent (B5), by the same rule: empty/null = the clone's own agent, absent = inherit the source's.
	if ("recoveryRunner" in body) {
		if (body.recoveryRunner !== null && typeof body.recoveryRunner !== "string") {
			sendJson(res, 400, { error: `invalid recoveryRunner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})` });
			return null;
		}
		const raw = typeof body.recoveryRunner === "string" ? body.recoveryRunner.trim() : "";
		if (raw !== "" && !PUBLISHABLE_RUNNERS.includes(raw as PublishableRunner)) {
			sendJson(res, 400, { error: `invalid recoveryRunner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})` });
			return null;
		}
		overrides.recoveryRunner = raw === "" ? null : (raw as PublishableRunner);
	}
	for (const field of ["effort", "recoveryEffort"] as const) {
		if (!(field in body)) continue;
		const typeProblem = effortTypeProblem(body[field], field);
		if (typeProblem) {
			sendJson(res, 400, { error: typeProblem });
			return null;
		}
		overrides[field] = normalizeEffort(body[field]);
	}
	if ("sandbox" in body) {
		const raw = typeof body.sandbox === "string" ? body.sandbox : "";
		if (raw !== "" && !PUBLISHABLE_SANDBOXES.includes(raw as PublishableSandbox)) {
			sendJson(res, 400, { error: `invalid sandbox (allowed: ${PUBLISHABLE_SANDBOXES.join(", ")})` });
			return null;
		}
		overrides.sandbox = raw === "" ? null : (raw as PublishableSandbox);
	}
	if ("image" in body) {
		const raw = typeof body.image === "string" ? body.image.trim() : "";
		overrides.image = raw === "" ? null : raw;
	}
	// The milestone the clone joins. Never inherited: absent, null or empty
	// leaves the clone in no milestone (targets-store.ts).
	if ("milestoneId" in body && body.milestoneId !== null && body.milestoneId !== "") {
		if (typeof body.milestoneId !== "string") {
			sendJson(res, 400, { error: "invalid_target", errors: [{ field: "milestoneId", message: "must be a milestone id" }] });
			return null;
		}
		if (!getMilestone(body.milestoneId)) {
			sendJson(res, 404, { error: "unknown_milestone" });
			return null;
		}
		overrides.milestoneId = body.milestoneId;
	}
	if ("dockerMounts" in body) {
		try {
			overrides.dockerMounts = body.dockerMounts == null ? null : parseDockerMountsInput(body.dockerMounts);
		} catch (err) {
			const message = err instanceof DockerMountError ? err.message : "invalid dockerMounts";
			sendJson(res, 400, { error: message });
			return null;
		}
	}
	// Same host checks the create route makes, for the same reason: a clone whose
	// container has no daemon, or whose CLI isn't installed here, is a workflow
	// that dies at its first step. Only checked when the field was actually sent —
	// an inherited runtime already exists on this machine.
	if (overrides.sandbox === "docker" && !(await dockerAvailableNow())) {
		sendJson(res, 400, {
			error:
				"docker is not available on this host (no docker on PATH, or the daemon isn't running), so a docker workflow's steps could not run. Start Docker and retry, or clone this workflow onto the host sandbox.",
		});
		return null;
	}
	if (overrides.sandbox === "docker" && overrides.runner) {
		const tokenProblem = sandboxTokenProblem(overrides.runner, "docker");
		if (tokenProblem) {
			sendTokenRequired(res, tokenProblem);
			return null;
		}
	}
	if (overrides.sandbox === "host" && overrides.runner !== undefined) {
		const runner = overrides.runner ?? "claude";
		if (!(await runnerInstalledNow(runner))) {
			sendJson(res, 400, {
				error: `runner '${runner}' is not installed on this host (install it or use sandbox: docker with an image that ships it)`,
			});
			return null;
		}
	}
	return overrides;
}

/** Loopback names the browser UI, Electron, the CLI, MCP, and awb callbacks use. */
const LOOPBACK_HOST_NAMES = ["localhost", "127.0.0.1", "::1"] as const;
/** Published inside every sandboxed `docker run` (see hub/awb.ts) and by Docker Desktop. */
const DOCKER_INTERNAL_HOST = "host.docker.internal";

function normalizeHostName(raw: string | undefined | null): string | null {
	if (raw == null) return null;
	let name = raw.trim().toLowerCase();
	if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
	if (name.endsWith(".")) name = name.slice(0, -1);
	const zone = name.indexOf("%");
	if (zone !== -1) name = name.slice(0, zone);
	if (name === "") return null;
	return name;
}

function isWildcardBind(host: string): boolean {
	const name = normalizeHostName(host);
	return name === "0.0.0.0" || name === "::";
}

/**
 * Hostnames a request may use for this hub. The port is checked separately
 * against the port the connection arrived on, so nothing here is tied to 8893.
 *
 * `cfg.host` is what the CLI and Electron put in the URL (including `0.0.0.0`
 * when docker-friendly networking is on). `cfg.sandboxHost` and the docker
 * bridge address are what a sandboxed agent uses to call back.
 * `host.docker.internal` is the name the broker publishes inside the container.
 * A wildcard bind also accepts this machine's own interface addresses, so a
 * browser that opened the UI on a LAN address still matches.
 */
function allowedHostNames(cfg: HubConfig): Set<string> {
	const names = new Set<string>([...LOOPBACK_HOST_NAMES, DOCKER_INTERNAL_HOST]);
	const add = (raw: string | null | undefined) => {
		const name = normalizeHostName(raw);
		if (name) names.add(name);
	};
	add(cfg.host);
	add(cfg.sandboxHost);
	add(DOCKER_FRIENDLY_SANDBOX_HOST_DEFAULT);
	add(dockerHostAddress());
	if (isWildcardBind(cfg.host)) {
		for (const addrs of Object.values(os.networkInterfaces())) {
			for (const addr of addrs ?? []) {
				if (addr.internal) continue;
				add(addr.address);
			}
		}
	}
	return names;
}

function parsePort(raw: string): number | null {
	if (!/^[0-9]+$/.test(raw)) return null;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	return port;
}

/** Host header split into a name and an explicit port. A missing port is the HTTP default, 80. */
function parseHostHeader(raw: string | string[] | undefined): { name: string; port: number } | null {
	if (typeof raw !== "string") return null;
	const value = raw.trim();
	if (value === "" || /[\s,]/.test(value)) return null;
	let name: string;
	let port: number | null;
	if (value.startsWith("[")) {
		const end = value.indexOf("]");
		if (end <= 1) return null;
		name = value.slice(1, end);
		const rest = value.slice(end + 1);
		if (rest === "") port = 80;
		else if (!rest.startsWith(":")) return null;
		else port = parsePort(rest.slice(1));
	} else {
		const colon = value.lastIndexOf(":");
		if (colon === -1) {
			name = value;
			port = 80;
		} else if (value.indexOf(":") !== colon) {
			return null;
		} else {
			name = value.slice(0, colon);
			port = parsePort(value.slice(colon + 1));
		}
	}
	if (name === "" || port === null) return null;
	return { name, port };
}

function connectionPort(req: http.IncomingMessage, cfg: HubConfig): number {
	const local = req.socket?.localPort;
	if (typeof local === "number" && local > 0) return local;
	return cfg.port;
}

interface AcceptedHost {
	/** Raw Host header, safe to use as the base of `new URL`. */
	header: string;
	port: number;
}

function acceptedHost(cfg: HubConfig, req: http.IncomingMessage): AcceptedHost | null {
	const raw = req.headers.host;
	const parsed = parseHostHeader(raw);
	if (!parsed || typeof raw !== "string") return null;
	const port = connectionPort(req, cfg);
	if (parsed.port !== port) return null;
	const name = normalizeHostName(parsed.name);
	if (!name || !allowedHostNames(cfg).has(name)) return null;
	return { header: raw.trim(), port };
}

function headerText(value: string | string[] | undefined): string | undefined {
	if (typeof value === "string") return value.trim().toLowerCase();
	if (Array.isArray(value)) return value.join(",").trim().toLowerCase();
	return undefined;
}

function isCrossSite(value: string | string[] | undefined): boolean {
	const text = headerText(value);
	if (!text) return false;
	return text.split(",").some((part) => part.trim() === "cross-site");
}

function allowedOrigins(cfg: HubConfig, port: number): Set<string> {
	const origins = new Set<string>();
	for (const name of allowedHostNames(cfg)) {
		const host = name.includes(":") ? `[${name}]` : name;
		origins.add(`http://${host}:${port}`);
	}
	return origins;
}

/**
 * State-changing browser requests must be from this hub's own origin.
 * No Origin header means a non-browser client (CLI, MCP, awb, curl, a
 * sandboxed agent) and is allowed. `Sec-Fetch-Site: cross-site` is refused
 * even when Origin was stripped. Another port on 127.0.0.1 is same-site for
 * cookies but a different origin, so it is refused here.
 */
function stateChangingOriginAllowed(cfg: HubConfig, req: http.IncomingMessage, port: number): boolean {
	if (isCrossSite(req.headers["sec-fetch-site"])) return false;
	const origin = headerText(req.headers.origin);
	if (origin === undefined || origin === "") return true;
	return allowedOrigins(cfg, port).has(origin);
}

function isStateChangingMethod(method: string | undefined): boolean {
	return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

export function createServer(cfg: HubConfig, log: Logger): http.Server {
	// Every line this server hands its logger passes through redaction, so a
	// step credential echoed in an agent error cannot land in the log.
	const emit = log;
	log = (message, type) => emit(redactSecrets(message), type);
	return http.createServer((req, res) => {
		try {
			handleRequest(cfg, log, req, res);
		} catch (err) {
			log(`request handler error: ${String(err)}`, "error");
			if (!res.headersSent) sendJson(res, 400, { error: "bad_request" });
			else res.end();
		}
	});
}

function handleRequest(cfg: HubConfig, log: Logger, req: http.IncomingMessage, res: http.ServerResponse): void {
	const host = acceptedHost(cfg, req);
	if (!host) {
		sendJson(res, 403, { error: "forbidden_host" });
		req.resume();
		return;
	}
	if (isStateChangingMethod(req.method) && !stateChangingOriginAllowed(cfg, req, host.port)) {
		sendJson(res, 403, { error: "cross_origin" });
		req.resume();
		return;
	}
	const url = new URL(req.url ?? "/", `http://${host.header}`);
	const parts = url.pathname.split("/").filter(Boolean);

	if (req.method === "GET" && url.pathname === "/health") {
		sendJson(res, 200, { ok: true, workflows: listWorkflows().length });
		return;
	}

	if (req.method === "GET" && url.pathname === "/") {
		try {
			const html = fs.readFileSync(UI_FILE);
			res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
			res.end(html);
		} catch {
			res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
			res.end(
				"target-hub is running, but the web UI isn't built.\n\nBuild it with:\n  npm run target:install\n\n(or, from hub/ui: npm install && npm run build)\n\nThe API is available meanwhile.",
			);
		}
		return;
	}

	// Favicon — a small "target" bullseye. The page links to /favicon.svg
	// explicitly; /favicon.ico is served as 204 to silence the default request
	// browsers make (otherwise it 404s and clutters the console/network tab).
	if (req.method === "GET" && url.pathname === "/favicon.svg") {
		res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" });
		res.end(FAVICON_SVG);
		return;
	}
	if (req.method === "GET" && url.pathname === "/favicon.ico") {
		res.writeHead(204, { "content-type": "image/x-icon" });
		res.end();
		return;
	}

	// Built UI assets (/assets/... plus anything else Vite emitted). Checked
	// before the catch-all 404 so the single-page app can load its own bundle.
	if (req.method === "GET" && parts[0] !== "api" && serveStatic(res, url.pathname)) {
		return;
	}

	if (parts[0] !== "api") {
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/device-link ---------------------------------------------------
	// The only public representation is the redacted status/outcome. Pairing
	// credentials and the device private key remain in device-link.ts.
	if (parts[1] === "device-link" && !parts[2] && req.method === "GET") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		sendJson(res, 200, { status: getDeviceLinkStatus() });
		return;
	}
	if (parts[1] === "device-link" && parts[2] === "start" && !parts[3] && req.method === "POST") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			void startDeviceLink({
				origin: typeof body.origin === "string" ? body.origin : "",
				deviceName: typeof body.deviceName === "string" ? body.deviceName : os.hostname(),
			})
				.then((outcome) => sendJson(res, 200, { outcome }))
				.catch(() => sendJson(res, 400, { error: "invalid_device_link_request" }));
		});
		return;
	}
	if (parts[1] === "device-link" && parts[2] === "poll" && !parts[3] && req.method === "POST") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		void pollDeviceLink()
			.then((outcome) => sendJson(res, 200, { outcome }))
			.catch(() => sendJson(res, 200, { outcome: { status: getDeviceLinkStatus(), code: "relink_required" } }));
		return;
	}
	if (parts[1] === "device-link" && !parts[2] && req.method === "DELETE") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		void disconnectDeviceLink().then((outcome) => sendJson(res, 200, { outcome }));
		return;
	}

	// --- /api/permissions ---------------------------------------------------
	// The UI reads this to know what the linked owner's role allows. It is
	// operator-gated (same as GET /api/device-link) but not role-gated: this
	// is how the client learns the role. The body is only public metadata.
	if (parts[1] === "catalog" && parts[2] === "sync" && parts[3] === "status" && !parts[4] && req.method === "GET") {
		// Same operator gate as GET /api/permissions and POST /api/catalog/sync.
		// `unauthorized` (not `login_required`) so the UI's 2s poll does not
		// treat a signed-out tick as "the session was lost".
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		sendJson(res, 200, getCatalogSyncStatus());
		return;
	}

	if (parts[1] === "catalog" && parts[2] === "sync" && !parts[3] && req.method === "POST") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		if (resolvePermissionMode().mode !== "enforced") {
			sendJson(res, 409, { error: "not_linked" });
			return;
		}
		if (!requirePermission(cfg, req, res, "client.templates.sync", "client.tcp-tools.sync", "client.rci.sync", "client.pipelines.sync")) {
			return;
		}
		void syncServerCatalog()
			.then((result) => sendJson(res, 200, result))
			.catch((err) => {
				if (err instanceof CatalogSyncError) {
					if (err.code === "catalog_sync_unsupported") {
						sendJson(res, 502, { error: "catalog_sync_unsupported" });
						return;
					}
					if (err.code === "not_linked") {
						sendJson(res, 409, { error: "not_linked" });
						return;
					}
					if (err.code === "forbidden" || err.code === "owner_required") {
						sendJson(res, 403, { error: err.code });
						return;
					}
				}
				sendJson(res, 502, { error: String((err as Error).message ?? err) });
			});
		return;
	}

	if (parts[1] === "permissions" && !parts[2] && req.method === "GET") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		sendJson(res, 200, publicPermissionsState());
		return;
	}

	// --- /api/steps/:id/started (awb callback; per-step token, no admin) ---
	//
	// The broker POSTs `{started: true}` here the instant the run actually
	// begins (after the workdir `flock` is acquired). That flips a `queued` step
	// to `running` and starts its timeout clock at the true run start — so a
	// step queued behind another on the same workdir isn't timed out while
	// still waiting its turn. Authenticated with the same per-step token as the
	// result callback. A late/extra `started` for a step that's no longer
	// `queued` (already running, done, aborted, etc.) is a no-op. Best-effort:
	// if this callback is lost, the result callback still settles the step
	// (see `onStepResult`'s `queued` branch) and the `queuedTimeoutMs` safety
	// net eventually fails it.
	//
	// The token is the one `dispatchStep` issued for THIS run. It is not
	// checked against the step's status: a late `started` or `result` for the
	// run that is finishing must still authenticate, and `onStepResult` drops
	// it once the step is no longer `queued` or `running`. The next dispatch
	// rotates the token, which is what rejects the previous run.

	if (parts[1] === "steps" && parts[2] && parts[3] === "started" && req.method === "POST") {
		const step = getStep(parts[2]);
		const token = url.searchParams.get("token") ?? "";
		if (!step || !token || !timingSafeEqualStr(token, step.callbackToken)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		// A run that reports in while its dispatch still waits for the hook is taken as launched (workflow.ts).
		acceptInFlightRun(step.id);
		// The run of an unconfirmed Start launch reported in: its step is followed (workflow.ts).
		followUnconfirmedLaunch(step.id);
		let promoted = promoteQueuedToRunning(step.id);
		// A run its pre-start check deferred, started all the same (the answer
		// never reached the broker): the hub follows the run and drops the wait.
		if (!promoted && step.status === "pending") promoted = reclaimDeferredRun(step.id, token, log);
		// The run's agent executes now: a pre-start check of it can no longer defer it.
		markStepRunStarted(step.id, token);
		if (promoted) log(`step ${step.id} started (queued -> running)`);
		sendJson(res, 200, { ok: true, promoted });
		return;
	}

	// --- /api/steps/:id/preflight (awb's pre-start check; per-step token, no admin) ---
	//
	// Rule H1, bridge contract row B1 (quota-preflight.ts, workflow.ts
	// `preflightStepRun`). A broker that advertises the `preflight` capability
	// POSTs `{ preflight: true, jobId }` here once the run holds its workdir lock
	// and before the agent executes, and waits up to 20 s. The answer is
	// `{ proceed: true }`, or `{ proceed: false, reason: "quota_wait" }` once a
	// quota wait holds the run's operation (stored before answering); within
	// 15 s. A stale or unknown token is a 401, which the broker reads as "start
	// the run": it never defers anything.
	if (parts[1] === "steps" && parts[2] && parts[3] === "preflight" && !parts[4] && req.method === "POST") {
		const step = getStep(parts[2]);
		const token = url.searchParams.get("token") ?? "";
		if (!step || !token || !timingSafeEqualStr(token, step.callbackToken)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		readJsonBody(req, res, 64 * 1024, async (body) => {
			if (typeof body.jobId === "string" && body.jobId !== step.id) log(`step ${step.id}: pre-start check names another job id; checked as this step's run`, "warning");
			const answer = await preflightStepRun(step.id, token, log);
			sendJson(res, 200, answer);
		});
		return;
	}

	// --- /api/steps/:id/result (awb callback; per-step token, no admin) ---

	if (parts[1] === "steps" && parts[2] && parts[3] === "result" && req.method === "POST") {
		const step = getStep(parts[2]);
		const token = url.searchParams.get("token") ?? "";
		if (!step || !token || !timingSafeEqualStr(token, step.callbackToken)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		readJsonBody(req, res, 4 * 1024 * 1024, (body) => {
			const ok = body.ok === true;
			const result =
				body.result == null
					? undefined
					: typeof body.result === "string"
						? body.result
						: JSON.stringify(body.result);
			// The broker did not start the run: its pre-start check answered not to
			// proceed (B1), and the quota wait stored before that answer holds the
			// operation. Nothing to settle, whatever the order or repetition of the
			// callbacks (a run the wait already resumed has a new token: 401 above).
			if (body.notStarted === true) {
				log(`step ${step.id}: its run was not started by the broker (pre-start check) — nothing to settle`);
				sendJson(res, 200, { ok: true, ignored: "not_started" });
				return;
			}
			// A run its pre-start check deferred that ran all the same: follow it.
			if (getStep(step.id)?.status === "pending") reclaimDeferredRun(step.id, token, log);
			// The broker forwards the CLI's own stderr, which is what makes a
			// failure diagnosable at all — but docker's missing-image text names
			// the wrong fix, so it is annotated here, at the one place every
			// failure text enters the hub.
			const error = ok
				? undefined
				: explainRunError(String(body.error ?? (body.exitCode != null ? `exit ${body.exitCode}` : "run failed")));
			const usageLimit = ok ? undefined : usageLimitFailure(body.failure);
			void onStepResult(
				step.id,
				{ ok, result, error, sessionId: typeof body.session_id === "string" ? body.session_id : undefined, ...(usageLimit ? { usageLimit } : {}) },
				cfg,
				log,
			);
			log(`step ${step.id} ${ok ? "done" : `failed (${error})${usageLimit ? " — cut by the usage limit" : ""}`}`);
			sendJson(res, 200, { ok: true });
		});
		return;
	}

	// --- /api/recoveries/:id/started|result (awb callbacks of a Failure recovery run) ---
	//
	// Same shape as the step callbacks above, authenticated by the recovery's own
	// callback token (minted with the recovery, never shown to the agent). The
	// result callback settles a recovery that has not relaunched as "gave up".

	if (
		parts[1] === "recoveries" &&
		parts[2] &&
		(parts[3] === "started" || parts[3] === "result" || parts[3] === "preflight") &&
		!parts[4] &&
		req.method === "POST"
	) {
		const recovery = getRecovery(parts[2]);
		const token = url.searchParams.get("token") ?? "";
		if (!recovery || !token || !timingSafeEqualStr(token, recovery.callbackToken)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		if (parts[3] === "started") {
			// A run its pre-start check deferred, started all the same (the answer
			// never reached the broker): the hub follows the run and drops the wait.
			reclaimHeldRecovery(recovery.id, log);
			const promoted = onRecoveryStarted(recovery.id);
			sendJson(res, 200, { ok: true, promoted });
			return;
		}
		// The pre-start check of the recovery run (rule H1; see /api/steps/:id/preflight).
		if (parts[3] === "preflight") {
			readJsonBody(req, res, 64 * 1024, async () => {
				const answer = await preflightRecoveryRun(recovery.id, token, log);
				sendJson(res, 200, answer);
			});
			return;
		}
		readJsonBody(req, res, 4 * 1024 * 1024, (body) => {
			// Not started by the broker (B1): nothing to settle. A recovery the check
			// deferred no longer exists (its token is a 401 above).
			if (body.notStarted === true) {
				log(`recovery ${recovery.id}: its run was not started by the broker (pre-start check) — nothing to settle`);
				sendJson(res, 200, { ok: true, ignored: "not_started" });
				return;
			}
			const ok = body.ok === true;
			const result =
				body.result == null ? undefined : typeof body.result === "string" ? body.result : JSON.stringify(body.result);
			const error = ok
				? undefined
				: explainRunError(String(body.error ?? (body.exitCode != null ? `exit ${body.exitCode}` : "run failed")));
			const usageLimit = ok ? undefined : usageLimitFailure(body.failure);
			void onRecoveryResult(
				recovery.id,
				{ ok, result, error, sessionId: typeof body.session_id === "string" ? body.session_id : undefined, ...(usageLimit ? { usageLimit } : {}) },
				log,
			);
			log(`recovery ${recovery.id} turn ended (${ok ? "ok" : `failed: ${error}`})`);
			sendJson(res, 200, { ok: true });
		});
		return;
	}

	// --- GET /api/workflows/:id/recovery/memory (the memory, for a Failure recovery) ---
	//
	// The operator's workflow memory (docs/memory.md), read-only, for the
	// recovery agent of THIS workflow: its prompt's request 0. Above the operator
	// gate for the same reason as the recovery API below: that agent holds only
	// its recovery token, valid for this workflow while its recovery runs. No
	// token is a 401; any other token, the admin token included, is a 403
	// (`authenticateRecovery`). The body is the same as GET /api/memory/workflows.
	if (
		parts[1] === "workflows" &&
		parts[2] &&
		parts[3] === "recovery" &&
		parts[4] === "memory" &&
		!parts[5] &&
		req.method === "GET"
	) {
		try {
			authenticateRecovery(parts[2], req.headers);
		} catch (err) {
			sendRecoveryError(res, err);
			return;
		}
		try {
			sendJson(res, 200, readMemory("workflows", { section: url.searchParams.get("section") }));
		} catch (err) {
			sendMemoryError(res, err);
		}
		return;
	}

	// --- /api/recovery/:workflowId/... (the Failure recovery API) ---
	//
	// Above the operator gate because its only caller is the recovery agent,
	// which holds no session and must never be handed the admin token. It
	// authenticates with `Authorization: Bearer <recovery token>` — valid for this
	// workflow and only while its recovery runs — and with nothing else: the
	// admin token is refused here like any other wrong token (see recovery.ts).
	//
	//   GET    /api/recovery/:wf                         → the workflow, its steps and the failed step's details
	//   PATCH  /api/recovery/:wf/steps/:stepId           → edit the failed step or a pending step {reason, ...fields}
	//   POST   /api/recovery/:wf/steps                   → add a step {reason, description, ..., afterStepId?}
	//   DELETE /api/recovery/:wf/steps/:stepId           → delete a pending step {reason}
	//   POST   /api/recovery/:wf/steps/:stepId/move      → move a pending step {direction, reason}
	//   POST   /api/recovery/:wf/steps/:stepId/notes     → add a note {content}
	//   POST   /api/recovery/:wf/steps/:stepId/reopen    → reopen the failed step {reason}
	//   POST   /api/recovery/:wf/relaunch                → relaunch the workflow {summary}
	//   POST   /api/recovery/:wf/give-up                 → give up {reason}
	if (parts[1] === "recovery" && parts[2]) {
		const recoveryWorkflowId = parts[2];
		let recovery: Recovery;
		try {
			recovery = authenticateRecovery(recoveryWorkflowId, req.headers);
		} catch (err) {
			sendRecoveryError(res, err);
			req.resume();
			return;
		}
		const sub = parts[3];
		const stepId = sub === "steps" ? parts[4] : undefined;
		const action = sub === "steps" ? parts[5] : undefined;
		const tooDeep = sub === "steps" ? parts.length > 6 : parts.length > 4;
		if (tooDeep) {
			sendJson(res, 404, { error: "not_found" });
			req.resume();
			return;
		}
		if (!sub && req.method === "GET") {
			try {
				sendJson(res, 200, recoveryView(recovery));
			} catch (err) {
				sendRecoveryError(res, err);
			}
			return;
		}
		const withBody = (handler: (body: Record<string, unknown>) => unknown): void => {
			// A DELETE may come without a body; it then reads as {} (and fails on the missing reason).
			if (req.method === "DELETE" && !req.headers["content-type"]) {
				try {
					const out = handler({});
					if (out instanceof Promise) out.catch((err: unknown) => sendRecoveryError(res, err));
				} catch (err) {
					sendRecoveryError(res, err);
				}
				req.resume();
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				try {
					const out = handler(body);
					if (out instanceof Promise) out.catch((err: unknown) => sendRecoveryError(res, err));
				} catch (err) {
					sendRecoveryError(res, err);
				}
			});
		};
		if (sub === "steps" && !stepId && req.method === "POST") {
			withBody(async (body) => sendJson(res, 200, await recoveryAddStep(recovery, body)));
			return;
		}
		if (sub === "steps" && stepId && !action && req.method === "PATCH") {
			withBody(async (body) => sendJson(res, 200, await recoveryEditStep(recovery, stepId, body)));
			return;
		}
		if (sub === "steps" && stepId && !action && req.method === "DELETE") {
			withBody((body) => sendJson(res, 200, recoveryDeleteStep(recovery, stepId, body)));
			return;
		}
		if (sub === "steps" && stepId && action === "move" && req.method === "POST") {
			withBody((body) => sendJson(res, 200, recoveryMoveStep(recovery, stepId, body)));
			return;
		}
		if (sub === "steps" && stepId && action === "notes" && req.method === "POST") {
			withBody((body) => sendJson(res, 200, recoveryAddNote(recovery, stepId, body)));
			return;
		}
		if (sub === "steps" && stepId && action === "reopen" && req.method === "POST") {
			withBody((body) => sendJson(res, 200, recoveryReopenStep(recovery, stepId, body, log)));
			return;
		}
		if (sub === "relaunch" && req.method === "POST") {
			withBody(async (body) => {
				const summary = typeof body.summary === "string" ? body.summary : "";
				const outcome = await relaunchFromRecovery(recovery.id, summary, cfg, log);
				sendJson(res, 200, { ok: true, workflowStatus: outcome.workflow.status, changes: outcome.changes });
			});
			return;
		}
		if (sub === "give-up" && req.method === "POST") {
			withBody(async (body) => {
				const reason = typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason.trim() : "";
				if (!reason) throw new RecoveryApiError(400, "reason_required", "say why the recovery gives up in \"reason\"");
				const settled = await settleRecoveryGaveUp(recovery.id, `the recovery agent gave up: ${reason}`, log);
				if (!settled) throw new RecoveryApiError(403, "invalid_recovery_token", "this recovery has ended");
				sendJson(res, 200, { ok: true, workflowStatus: getWorkflow(recoveryWorkflowId)?.status ?? null });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		req.resume();
		return;
	}

	// --- /api/auth/* — the single-user access layer (plan: usershandler.html) ---
	//
	// Status/setup/login/reset are OPEN routes — they're how a session comes to
	// exist at all — but setup closes permanently once the singleton account row
	// exists, and login/reset carry their own brute-force limits (lockout
	// counters on the auth row for login, a per-IP throttle here for reset).
	// `me`/`logout` need a session and check for it themselves. Everything NOT
	// under /api/auth (and not an awb per-step-token callback) falls under the
	// gate that follows this block.

	if (parts[1] === "auth" && parts[2] === "status" && !parts[3] && req.method === "GET") {
		sendJson(res, 200, { setupCompleted: isSetupComplete() });
		return;
	}

	if (parts[1] === "auth" && parts[2] === "setup" && !parts[3] && req.method === "POST") {
		// Bound to loopback, only a local client can connect at all. Bound beyond
		// loopback (docker-friendly 0.0.0.0, or any other non-loopback host), a
		// LAN client could otherwise create the account and own the hub. Setup
		// stays on the host; sign-in afterwards is unchanged.
		if (hubListensBeyondLoopback(cfg.host) && !isLoopbackAddress(clientAddress(req))) {
			sendJson(res, 403, {
				error: "setup_loopback_only",
				message:
					"First-run setup is only available from this computer. On the machine running the hub, open http://127.0.0.1 and the hub's port and create the account there. Other machines can sign in after that.",
			});
			req.resume();
			return;
		}
		// The door closes the moment the account exists — checked before even
		// reading the body, and enforced again by the singleton CHECK constraint
		// inside createAccount, so a raced double setup loses to a 409 either way.
		if (isSetupComplete()) {
			sendJson(res, 409, { error: "setup_already_completed" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const password = typeof body.password === "string" ? body.password : "";
			if (password.length < MIN_PASSWORD_LENGTH) {
				sendJson(res, 400, { error: `password must be at least ${MIN_PASSWORD_LENGTH} characters` });
				return;
			}
			const displayName =
				typeof body.displayName === "string" && body.displayName.trim() !== "" ? body.displayName.trim() : null;
			if (displayName !== null && displayName.length > 64) {
				sendJson(res, 400, { error: "displayName must be at most 64 characters" });
				return;
			}
			try {
				const { account, recoveryToken } = createAccount({ password, displayName });
				// Set up = signed in: issue the session now so the user lands on the
				// workflows screen after saving their recovery token.
				const session = createSession();
				res.setHeader("set-cookie", sessionCookieHeader(session.token));
				log("account created (first-run setup completed)");
				sendJson(res, 200, { account, recoveryToken });
			} catch (err) {
				if (err instanceof AccountError) {
					sendJson(res, 409, { error: err.code });
					return;
				}
				sendJson(res, 500, { error: String((err as Error).message ?? err) });
			}
		});
		return;
	}

	if (parts[1] === "auth" && parts[2] === "login" && !parts[3] && req.method === "POST") {
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const password = typeof body.password === "string" ? body.password : "";
			const verdict = verifyAccountPassword(password);
			if (!verdict.ok) {
				// Uniform failure for every wrong-password case; a lockout is
				// distinguishable only by the 429 + retryAfterSec, never by wording.
				if (verdict.retryAfterSec !== null) {
					sendJson(res, 429, { error: "too_many_attempts", retryAfterSec: verdict.retryAfterSec });
					return;
				}
				sendJson(res, 401, { error: "invalid_credentials" });
				return;
			}
			const session = createSession();
			res.setHeader("set-cookie", sessionCookieHeader(session.token));
			log("login successful");
			sendJson(res, 200, { account: getAccount() });
		});
		return;
	}

	if (parts[1] === "auth" && parts[2] === "logout" && !parts[3] && req.method === "POST") {
		// Server-side invalidation, not just cookie clearing — the row dies here.
		const token = cookieValue(req.headers, SESSION_COOKIE);
		if (token) deleteSession(token);
		res.setHeader("set-cookie", clearSessionCookieHeader());
		sendJson(res, 200, { ok: true });
		return;
	}

	if (parts[1] === "auth" && parts[2] === "me" && !parts[3] && req.method === "GET") {
		if (!hasSession(req.headers)) {
			sendJson(res, 401, { error: "login_required" });
			return;
		}
		sendJson(res, 200, { account: getAccount() });
		return;
	}

	// The forgot-password route: open by design (it's the recovery channel), so
	// it carries the reset throttle (per token, short per address, short global).
	if (parts[1] === "auth" && parts[2] === "password" && parts[3] === "reset" && !parts[4] && req.method === "POST") {
		const throttleAddress = clientAddress(req);
		const retryAfterSec = checkResetThrottle(throttleAddress, null);
		if (retryAfterSec > 0) {
			sendJson(res, 429, { error: "too_many_attempts", retryAfterSec });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const recoveryToken = typeof body.recoveryToken === "string" ? body.recoveryToken : "";
			const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
			if (newPassword.length < MIN_PASSWORD_LENGTH) {
				sendJson(res, 400, { error: `newPassword must be at least ${MIN_PASSWORD_LENGTH} characters` });
				return;
			}
			const outcome = resetPasswordWithToken(recoveryToken, newPassword);
			if (!outcome) {
				const lockedForSec = registerResetFailure(throttleAddress, hashRecoveryToken(recoveryToken));
				if (lockedForSec > 0) {
					sendJson(res, 429, { error: "too_many_attempts", retryAfterSec: lockedForSec });
					return;
				}
				sendJson(res, 401, { error: "invalid_token" });
				return;
			}
			resetThrottleClear(throttleAddress, hashRecoveryToken(recoveryToken));
			// Less friction after a reset: the user is logged straight in (every
			// OTHER session was just killed by the reset itself).
			const session = createSession();
			res.setHeader("set-cookie", sessionCookieHeader(session.token));
			log("password reset via recovery token");
			sendJson(res, 200, { account: outcome.account, recoveryToken: outcome.recoveryToken });
		});
		return;
	}

	// --- /api/tcps/execute (run an attached tool) ---
	//
	// Above the access gate because one of its two callers is not the operator.
	//
	// The operator is one: the UI's "execute" button, `isAdmin`, unscoped — they
	// may run any tool on their own machine. The other is the agent of a step
	// whose run is `queued` or `running` (any phase), through the url the TCP
	// catalog in its prompt was built with. That caller is the whole reason this
	// route can't sit below the gate: the agent holds no login session and must
	// never be handed the admin token, so it authenticates the same way awb's
	// callbacks do — the per-step `callbackToken` — and is scoped to the tools
	// its own workflow attached. The token rotates on every dispatch
	// (`rotateStepCallbackToken`), and a match is not enough: `done`, `failed`
	// (including an abort), `waiting`, and `pending` (including a retry wait)
	// are refused with `step_not_running`. The blast radius of a leaked prompt
	// is therefore this run of this workflow's own selection, and nothing else.
	//
	// This is also the only path by which a tool call can happen at all: the hub
	// never reads the agent's output, so an agent that merely *writes* a call has
	// not made one. It has to send this request itself.
	if (parts[1] === "tcps" && parts[2] === "execute" && !parts[3] && req.method === "POST") {
		const stepId = url.searchParams.get("stepId") ?? "";
		const stepToken = url.searchParams.get("token") ?? "";
		const callingStep = stepId ? getStep(stepId) : null;
		const tokenMatches =
			callingStep !== null && stepToken !== "" && timingSafeEqualStr(stepToken, callingStep.callbackToken);
		const viaStep = tokenMatches && callingStep !== null && stepAcceptsRunCredential(callingStep);
		if (tokenMatches && !viaStep && !isAdmin(cfg, req.headers)) {
			sendJson(res, 403, { error: "step_not_running" });
			return;
		}
		if (!viaStep && !requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			void (async () => {
				const tcpId = typeof body.tcpId === "string" ? body.tcpId : "";
				const toolName = typeof body.toolName === "string" ? body.toolName : "";
				if (!tcpId || !toolName) {
					sendJson(res, 400, { error: "tcpId and toolName are required" });
					return;
				}
				// The scope of a step's credential. Checked before the tool is even
				// looked up, so an agent can't probe which tcpIds exist on this machine
				// by telling 404 and 403 apart.
				if (viaStep && callingStep && !workflowMayExecuteTool(callingStep.workflowId, tcpId, toolName)) {
					sendJson(res, 403, { error: "tool_not_attached_to_workflow" });
					return;
				}
				const found = findTcpTool(tcpId, toolName);
				if (!found) {
					sendJson(res, 404, { error: "unknown_tool" });
					return;
				}
				const request = {
					toolName,
					inputs: typeof body.inputs === "object" && body.inputs ? (body.inputs as Record<string, string>) : undefined,
					input: typeof body.input === "string" ? body.input : undefined,
				};
				let workdir: string | null = null;
				if (viaStep && callingStep) {
					const workflow = getWorkflow(callingStep.workflowId);
					if (workflow) workdir = hookRuntime(workflow.hookUrl).workdir;
				}
				const result = isLocalTcpTool(found.tool)
					? executeLocalTcpTool(found.tool, request, { workdir, caller: viaStep ? "step" : "operator" })
					: await executeTcpTool(found.tool, request);
				sendJson(res, 200, { result });
			})().catch((err) => {
				sendJson(res, 500, { error: String((err as Error).message ?? err) });
			});
		});
		return;
	}

	// --- the access gate ---
	//
	// Everything below serves or mutates this machine's data, so it requires the
	// operator: a valid login session OR the admin bearer token (isAdmin covers
	// both). The only routes above this line are the auth stack, the awb
	// per-step-token callbacks, TCP execution, and the Failure recovery API with
	// its read-only memory route — all of which authenticate on their own.
	if (!isAdmin(cfg, req.headers)) {
		sendJson(res, 401, { error: "login_required" });
		return;
	}

	// --- /api/quota, /api/quota/:runner (subscription quota readings) ---
	//
	// Behind the access gate above, like every operator route. A reading is
	// built from the account each runner uses on this machine (quota.ts and its
	// providers); readQuota never throws for provider problems, so a failed,
	// expired or timed-out read is a 200 with status "unavailable" or "stale".
	// The readings carry no token, email, account id, path or raw provider
	// output, and nothing here is logged. ?refresh=1 bypasses the TTL; the core
	// still shares one provider call per account. See docs/quota.md.
	if (parts[1] === "quota" && !parts[3] && req.method === "GET") {
		const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
		const runner = parts[2];
		if (runner !== undefined && !isQuotaRunner(runner)) {
			sendJson(res, 404, { error: "quota_unsupported_runner" });
			return;
		}
		(async () => {
			if (runner !== undefined && isQuotaRunner(runner)) {
				sendJson(res, 200, await readQuota(runner, { refresh }));
				return;
			}
			// One runner can answer long before the other (a timeout): age both as
			// of now, so the earlier one's ageSeconds and stale status stay true.
			const readings = (await Promise.all(QUOTA_RUNNERS.map((each) => readQuota(each, { refresh })))).map(ageQuotaReading);
			sendJson(res, 200, { readings });
		})().catch(() => {
			// Only a hub bug lands here (providers never throw through readQuota).
			if (!res.headersSent) sendJson(res, 500, { error: "internal" });
		});
		return;
	}

	// --- /api/attachments/:id/content (serve an attached image) ---
	//
	// Deliberately NOT admin-gated, like every other read route here (GET
	// /api/workflows/:id is open too): the UI shows these as <img> thumbnails, and
	// an <img> tag cannot carry an Authorization header, so gating this would mean
	// no thumbnails at all. Only the bytes of a file the operator themselves
	// uploaded are served, and only by opaque uuid — never an arbitrary path.
	if (parts[1] === "attachments" && parts[2] && parts[3] === "content" && !parts[4] && req.method === "GET") {
		const attachment = getAttachment(parts[2]);
		if (!attachment) {
			sendJson(res, 404, { error: "unknown_attachment" });
			return;
		}
		let stat: fs.Stats;
		try {
			stat = fs.statSync(attachment.path);
		} catch {
			// Row without a file: the upload half-failed or someone cleaned
			// ~/.target by hand. Say so rather than serving an empty 200.
			sendJson(res, 410, { error: "attachment_file_missing" });
			return;
		}
		res.writeHead(200, {
			"content-type": attachment.mime,
			"content-length": stat.size,
			// Immutable: an attachment's bytes never change — a new image is a new id.
			"cache-control": "private, max-age=31536000, immutable",
			"content-disposition": `inline; filename="${attachment.filename.replace(/"/g, "")}"`,
		});
		fs.createReadStream(attachment.path).pipe(res);
		return;
	}

	// --- /api/attachments/:id (remove an attached image) ---

	if (parts[1] === "attachments" && parts[2] && !parts[3] && req.method === "DELETE") {
		// Read the row BEFORE deleting it: removing the last context image can leave
		// a workflow with no background at all, and the context step then has to go
		// with it — but afterwards there's nothing left to say which workflow that
		// was, or that this was a context attachment in the first place.
		const doomed = getAttachment(parts[2]);
		if (!doomed) {
			sendJson(res, 404, { error: "unknown_attachment" });
			return;
		}
		const attachmentPermission =
			doomed.field === "context" ? "client.workflows.manage" : "client.workflows.steps.edit";
		if (!requirePermission(cfg, req, res, attachmentPermission)) {
			return;
		}
		if (!removeAttachment(parts[2])) {
			sendJson(res, 404, { error: "unknown_attachment" });
			return;
		}
		if (doomed?.field === "context") reconcileContextStep(doomed.workflowId);
		log(`attachment ${parts[2]} deleted`);
		sendJson(res, 200, { ok: true });
		return;
	}

	// Templates, TCP packs and Resource Sets all move around as whole documents
	// — an export bundle, a pack of tool schemas, a set of file contents — so
	// they get the catalogue ceiling rather than the step-description one.
	const catalogMaxBytes = Math.max(cfg.maxInputBytes, MAX_CATALOG_BODY_BYTES);

	// --- /api/templates ---

	if (parts[1] === "templates") {
		if (!parts[2]) {
			if (req.method === "GET") {
				const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
				let templates = listTemplates();
				if (q) {
					templates = templates.filter(
						(t) => t.name.toLowerCase().includes(q) || t.tags.some((tag) => tag.toLowerCase().includes(q)),
					);
				}
				sendJson(res, 200, { templates: templates.map(publicTemplate) });
				return;
			}
			if (req.method === "POST") {
				if (!requirePermission(cfg, req, res, "client.templates.create")) {
					return;
				}
				readJsonBody(req, res, catalogMaxBytes, (body) => {
					const name = typeof body.name === "string" ? body.name.trim() : "";
					if (!name) {
						sendJson(res, 400, { error: "name is required" });
						return;
					}
					const blockedRef = firstUnusableTemplateRef(body.tcpSelections ?? body.tcpIds, body.resourceSelections);
					if (blockedRef) {
						rejectUnusableServerResource(res, blockedRef);
						return;
					}
					const template = storeTemplate(res, () =>
						insertTemplate({
							name,
							tags: body.tags,
							steps: body.steps,
							tcpIds: body.tcpIds,
							tcpSelections: body.tcpSelections,
							resourceSelections: body.resourceSelections,
						}),
					);
					if (!template) return;
					log(`template '${template.name}' (${template.id}) created`);
					sendJson(res, 200, { template: publicTemplate(template) });
				});
				return;
			}
			sendJson(res, 404, { error: "not_found" });
			return;
		}

		// --- /api/templates/export and /api/templates/import ---
		//
		// Both sit where a template id would, and can never be mistaken for one:
		// an id is a uuid. They're matched before `templateId` is read for exactly
		// that reason.
		//
		// A bundle is portable data, not a machine-specific dump — see the export
		// section in db.ts — so exporting is a read like GET /api/templates (the
		// blanket access gate above already requires the operator), while importing
		// creates rows and is admin-gated like every other write here.

		if (parts[2] === "export" && !parts[3] && req.method === "GET") {
			if (!requirePermission(cfg, req, res, "client.templates.export")) {
				return;
			}
			sendJson(res, 200, buildTemplateBundle(listTemplates().filter((template) => template.origin !== "server")));
			return;
		}

		if (parts[2] === "import" && !parts[3] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.templates.import")) {
				return;
			}
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				let result: ReturnType<typeof importTemplateBundle> | null;
				try {
					// Pipelines and templates land in one transaction (template-bundle.ts): a refused
					// bundle leaves nothing behind, and a pipeline is never approved by an import.
					result = storeTemplate(res, () => importTemplateBundle(body));
					if (!result) return;
				} catch (err) {
					// The parser's `code` IS the wire error ("unknown_kind",
					// "unsupported_schema_version", …) so the UI can say which of them
					// the file failed on rather than a flat "bad file". An embedded pipeline
					// that does not validate answers `invalid_pipeline` with every error.
					if (err instanceof TemplateBundleError) {
						sendJson(res, 400, { error: err.code });
						return;
					}
					if (err instanceof PipelineStoreError) {
						sendPipelineError(res, err);
						return;
					}
					throw err;
				}
				const { templates, pipelines, warnings } = result;
				const created = pipelines.filter((p) => p.action === "created").length;
				const reused = pipelines.length - created;
				log(
					`imported ${templates.length} template(s): ${templates.map((t) => `'${t.name}' (${t.id})`).join(", ")}; ` +
						`pipelines created ${created}, reused ${reused}`,
				);
				sendJson(res, 200, {
					templates: templates.map(publicTemplate),
					pipelines: pipelines.map((p) => ({
						ref: p.ref,
						action: p.action,
						pipeline: publicPipelineSummary(p.pipeline),
					})),
					warnings,
				});
			});
			return;
		}

		const templateId = parts[2];

		if (parts[3] === "export" && !parts[4] && req.method === "GET") {
			if (!requirePermission(cfg, req, res, "client.templates.export")) {
				return;
			}
			const template = getTemplate(templateId);
			if (!template) {
				sendJson(res, 404, { error: "unknown_template" });
				return;
			}
			if (template.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			sendJson(res, 200, buildTemplateBundle([template]));
			return;
		}

		if (!parts[3] && req.method === "GET") {
			const template = getTemplate(templateId);
			if (!template) {
				sendJson(res, 404, { error: "unknown_template" });
				return;
			}
			sendJson(res, 200, { template: publicTemplate(template) });
			return;
		}

		if (!parts[3] && (req.method === "PATCH" || req.method === "PUT")) {
			if (!requirePermission(cfg, req, res, "client.templates.edit")) {
				return;
			}
			const existingTemplate = getTemplate(templateId);
			if (!existingTemplate) {
				sendJson(res, 404, { error: "unknown_template" });
				return;
			}
			if (existingTemplate.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				const input: {
					name?: string;
					tags?: unknown;
					steps?: unknown;
					tcpIds?: unknown;
					tcpSelections?: unknown;
					resourceSelections?: unknown;
				} = {};
				if (typeof body.name === "string") {
					const trimmed = body.name.trim();
					if (!trimmed) {
						sendJson(res, 400, { error: "name is required" });
						return;
					}
					input.name = trimmed;
				}
				if ("tags" in body) input.tags = body.tags;
				if ("steps" in body) input.steps = body.steps;
				if ("tcpSelections" in body) input.tcpSelections = body.tcpSelections;
				else if ("tcpIds" in body) input.tcpIds = body.tcpIds;
				if ("resourceSelections" in body) input.resourceSelections = body.resourceSelections;
				const nextTcp = "tcpSelections" in input || "tcpIds" in input ? input.tcpSelections ?? input.tcpIds : existingTemplate.tcpSelections;
				const nextRci = "resourceSelections" in input ? input.resourceSelections : existingTemplate.resourceSelections;
				const blockedRef = firstUnusableTemplateRef(nextTcp, nextRci);
				if (blockedRef) {
					rejectUnusableServerResource(res, blockedRef);
					return;
				}
				const template = storeTemplate(res, () => updateTemplate(templateId, input));
				if (res.headersSent) return;
				if (!template) {
					sendJson(res, 404, { error: "unknown_template" });
					return;
				}
				sendJson(res, 200, { template: publicTemplate(template) });
			});
			return;
		}

		if (!parts[3] && req.method === "DELETE") {
			if (!requirePermission(cfg, req, res, "client.templates.delete")) {
				return;
			}
			const existingTemplate = getTemplate(templateId);
			if (!existingTemplate) {
				sendJson(res, 404, { error: "unknown_template" });
				return;
			}
			if (existingTemplate.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			const removed = deleteTemplate(templateId);
			if (!removed) {
				sendJson(res, 404, { error: "unknown_template" });
				return;
			}
			log(`template ${templateId} deleted`);
			sendJson(res, 200, { ok: true });
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/pipelines, /api/secrets, /api/pipeline-runs (docs/pipelines.md, "HTTP API") ---
	//
	// Trust is decided here, by the caller, and nowhere else: a save or an approve
	// that comes from the browser session is trusted; one that comes with the admin
	// bearer token is not (see `isSessionCaller`). Every write below also goes
	// through `requirePermission`, so a linked hub's owner needs the manage
	// permission as well.
	if (parts[1] === "pipelines") {
		const pipelineId = parts[2];

		if (!pipelineId && req.method === "GET") {
			sendJson(res, 200, { pipelines: listPipelines().map(publicPipelineSummary) });
			return;
		}

		if (!pipelineId && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.pipelines.create")) return;
			const session = isSessionCaller(cfg, req.headers);
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				if (typeof body.source !== "string") {
					sendJson(res, 400, { error: "source is required" });
					return;
				}
				try {
					const pipeline = insertPipeline({ source: body.source, tags: body.tags, approve: session });
					log(`pipeline '${pipeline.name}' (${pipeline.id}) saved${session ? " and approved" : " (untrusted until approved)"}`);
					sendJson(res, 200, { pipeline: publicPipeline(pipeline) });
				} catch (err) {
					sendPipelineError(res, err);
				}
			});
			return;
		}

		// Routes whose second segment is a word, not an id. Checked before the
		// `:id` routes below so `export` is never read as a pipeline id.
		if (pipelineId === "validate" && !parts[3] && req.method === "POST") {
			// Checking text writes nothing, so either authoring right may use it.
			if (!requirePermission(cfg, req, res, "client.pipelines.create", "client.pipelines.edit")) return;
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				if (typeof body.source !== "string") {
					sendJson(res, 400, { error: "source is required" });
					return;
				}
				// Saves nothing: the editor gets the same errors a save would, on their lines.
				const result = parsePipeline(body.source);
				sendJson(res, 200, { ok: result.ok, errors: result.ok ? [] : result.errors });
			});
			return;
		}

		if (pipelineId === "export" && !parts[3] && req.method === "GET") {
			if (!requirePermission(cfg, req, res, "client.pipelines.export")) return;
			sendJson(res, 200, pipelineBundle(listPipelines().filter((p) => p.origin !== "server")));
			return;
		}

		if (pipelineId === "import" && !parts[3] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.pipelines.import")) return;
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				try {
					// `pipelines` keeps its shape for existing callers; `results` says, per entry,
					// whether the row is new (`created`, untrusted) or already here (`reused`).
					const results = importPipelines(parsePipelineBundle(body));
					const created = results.map((result) => result.pipeline);
					log(
						`imported ${results.length} pipeline(s): ${results.map((r) => `'${r.pipeline.name}' (${r.pipeline.id}) ${r.action}`).join(", ")}`,
					);
					sendJson(res, 200, {
						pipelines: created.map(publicPipelineSummary),
						results: results.map((r) => ({ action: r.action, pipeline: publicPipelineSummary(r.pipeline) })),
					});
				} catch (err) {
					sendPipelineError(res, err);
				}
			});
			return;
		}

		if (pipelineId && parts[3] === "approve" && !parts[4] && req.method === "POST") {
			// Session only, and checked before the permission: a bearer-only caller
			// gets the same answer whatever the owner's permissions are.
			if (!isSessionCaller(cfg, req.headers)) {
				sendJson(res, 403, { error: "session_required" });
				return;
			}
			if (!requirePermission(cfg, req, res, "client.workflows.manage")) return;
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				if (typeof body.sourceHash !== "string") {
					sendJson(res, 400, { error: "sourceHash is required" });
					return;
				}
				try {
					const pipeline = approvePipeline(pipelineId, body.sourceHash);
					if (!pipeline) {
						sendJson(res, 404, { error: "unknown_pipeline" });
						return;
					}
					log(`pipeline '${pipeline.name}' (${pipeline.id}) approved`);
					sendJson(res, 200, { pipeline: publicPipeline(pipeline) });
				} catch (err) {
					sendPipelineError(res, err);
				}
			});
			return;
		}

		if (pipelineId && !parts[3] && req.method === "GET") {
			const pipeline = getPipeline(pipelineId);
			if (!pipeline) {
				sendJson(res, 404, { error: "unknown_pipeline" });
				return;
			}
			// The validator's view of the stored text. A valid pipeline has none.
			const check = parsePipeline(pipeline.source);
			sendJson(res, 200, {
				pipeline: {
					...publicPipeline(pipeline),
					errors: check.ok ? [] : check.errors,
					referencedBy: pipelineUsage(pipelineId),
				},
			});
			return;
		}

		if (pipelineId && !parts[3] && (req.method === "PUT" || req.method === "PATCH")) {
			if (!requirePermission(cfg, req, res, "client.pipelines.edit")) return;
			const existing = getPipeline(pipelineId);
			if (!existing) {
				sendJson(res, 404, { error: "unknown_pipeline" });
				return;
			}
			if (existing.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			const session = isSessionCaller(cfg, req.headers);
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				const sourceGiven = typeof body.source === "string";
				if ("source" in body && !sourceGiven) {
					sendJson(res, 400, { error: "source must be text" });
					return;
				}
				try {
					const pipeline = updatePipeline(pipelineId, {
						source: sourceGiven ? (body.source as string) : undefined,
						tags: "tags" in body ? body.tags : undefined,
						// Only a save that changes the text is an approval, and only from the session.
						approve: session && sourceGiven,
					});
					if (!pipeline) {
						sendJson(res, 404, { error: "unknown_pipeline" });
						return;
					}
					sendJson(res, 200, { pipeline: publicPipeline(pipeline) });
				} catch (err) {
					sendPipelineError(res, err);
				}
			});
			return;
		}

		if (pipelineId && !parts[3] && req.method === "DELETE") {
			if (!requirePermission(cfg, req, res, "client.pipelines.delete")) return;
			const existing = getPipeline(pipelineId);
			if (!existing) {
				sendJson(res, 404, { error: "unknown_pipeline" });
				return;
			}
			if (existing.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			try {
				deletePipeline(pipelineId);
				sendJson(res, 200, { ok: true });
			} catch (err) {
				sendPipelineError(res, err);
			}
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/memory (docs/memory.md) ---
	//
	// The operator's standing rules for Target workflows, one Markdown file per
	// name under targetDir()/memory. Reads take any authenticated caller (the
	// gate above); every write needs `client.memory.edit`, carries the version it
	// was based on, and goes to the file's history first (hub/memory.ts).
	if (parts[1] === "memory") {
		const memoryName = parts[2];
		const historyId = parts[4];

		if (!memoryName && req.method === "GET") {
			try {
				sendJson(res, 200, { files: listMemoryFiles() });
			} catch (err) {
				sendMemoryError(res, err);
			}
			return;
		}

		if (memoryName && !parts[3] && req.method === "GET") {
			try {
				sendJson(res, 200, readMemory(memoryName, { section: url.searchParams.get("section") }));
			} catch (err) {
				sendMemoryError(res, err);
			}
			return;
		}

		if (memoryName && !parts[3] && req.method === "PATCH") {
			if (!requirePermission(cfg, req, res, "client.memory.edit")) return;
			readJsonBody(req, res, MAX_MEMORY_BODY_BYTES, (body) => {
				try {
					const saved = patchMemory(memoryName, body);
					log(`memory '${memoryName}' changed by ${String(body.source)} (${saved.version}, history ${saved.historyId})`);
					sendJson(res, 200, saved);
				} catch (err) {
					sendMemoryError(res, err);
				}
			});
			return;
		}

		if (memoryName && !parts[3] && req.method === "PUT") {
			if (!requirePermission(cfg, req, res, "client.memory.edit")) return;
			readJsonBody(req, res, MAX_MEMORY_BODY_BYTES, (body) => {
				try {
					const saved = putMemory(memoryName, body);
					log(`memory '${memoryName}' saved from the UI (${saved.version}, history ${saved.historyId})`);
					sendJson(res, 200, saved);
				} catch (err) {
					sendMemoryError(res, err);
				}
			});
			return;
		}

		if (memoryName && parts[3] === "history" && !historyId && req.method === "GET") {
			try {
				sendJson(res, 200, listMemoryHistory(memoryName));
			} catch (err) {
				sendMemoryError(res, err);
			}
			return;
		}

		if (memoryName && parts[3] === "history" && historyId && !parts[5] && req.method === "GET") {
			try {
				sendJson(res, 200, readMemoryHistory(memoryName, historyId));
			} catch (err) {
				sendMemoryError(res, err);
			}
			return;
		}

		if (memoryName && parts[3] === "history" && historyId && parts[5] === "restore" && !parts[6] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.memory.edit")) return;
			readJsonBody(req, res, MAX_MEMORY_BODY_BYTES, (body) => {
				try {
					const saved = restoreMemory(memoryName, historyId, body);
					log(`memory '${memoryName}' restored from ${historyId} (${saved.version}, history ${saved.historyId})`);
					sendJson(res, 200, saved);
				} catch (err) {
					sendMemoryError(res, err);
				}
			});
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	if (parts[1] === "secrets") {
		const secretName = parts[2];

		if (!secretName && req.method === "GET") {
			// Names and whether each is set. The store cannot return a value from here.
			if (!requirePermission(cfg, req, res, "client.workflows.manage")) return;
			sendJson(res, 200, { secrets: listSecrets() });
			return;
		}

		if (secretName && !parts[3] && req.method === "PUT") {
			if (!isSessionCaller(cfg, req.headers)) {
				sendJson(res, 403, { error: "session_required" });
				return;
			}
			if (!requirePermission(cfg, req, res, "client.workflows.manage")) return;
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				if (typeof body.value !== "string") {
					sendJson(res, 400, { error: "value is required" });
					return;
				}
				try {
					const info = setSecret(secretName, body.value);
					log(`secret '${info.name}' set`);
					sendJson(res, 200, { secret: info });
				} catch (err) {
					sendPipelineError(res, err);
				}
			});
			return;
		}

		if (secretName && !parts[3] && req.method === "DELETE") {
			if (!isSessionCaller(cfg, req.headers)) {
				sendJson(res, 403, { error: "session_required" });
				return;
			}
			if (!requirePermission(cfg, req, res, "client.workflows.manage")) return;
			try {
				if (!deleteSecret(secretName)) {
					sendJson(res, 404, { error: "unknown_secret" });
					return;
				}
				log(`secret '${secretName}' deleted`);
				sendJson(res, 200, { ok: true });
			} catch (err) {
				sendPipelineError(res, err);
			}
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	if (parts[1] === "steps" && parts[2] && parts[3] === "pipeline-runs" && !parts[4] && req.method === "GET") {
		if (!getStep(parts[2])) {
			sendJson(res, 404, { error: "unknown_step" });
			return;
		}
		sendJson(res, 200, { runs: listPipelineRunsForStep(parts[2]).map(publicPipelineRun) });
		return;
	}

	if (parts[1] === "pipeline-runs" && parts[2] && parts[3] === "log" && !parts[4] && req.method === "GET") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) return;
		const run = getPipelineRun(parts[2]);
		if (!run) {
			sendJson(res, 404, { error: "unknown_run" });
			return;
		}
		if (!run.logPath || !fs.existsSync(run.logPath)) {
			sendJson(res, 404, { error: "no_log" });
			return;
		}
		let bytes = fs.readFileSync(run.logPath);
		const stepParam = url.searchParams.get("step");
		if (stepParam !== null) {
			// One job step's section, by the offset and length the run recorded for it.
			const index = Number(stepParam);
			const job = run.steps.find((s) => s.index === index);
			if (!Number.isInteger(index) || !job) {
				sendJson(res, 404, { error: "unknown_step" });
				return;
			}
			bytes = bytes.subarray(job.logOffset, job.logOffset + job.logLength);
		}
		// Redacted again on the way out: a value registered after the log was written still gets masked.
		res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
		res.end(redactSecrets(bytes.toString("utf8")));
		return;
	}

	// --- /api/targets (targets-store.ts; docs/hub-permissions.md, "Targets") ---
	//
	// A Target is a goal with ordered milestones 1..N, each grouping workflows.
	// Reads are never permission-gated (the access gate above still asks for the
	// operator); every write needs `client.targets.manage`, which an unlinked hub
	// grants. Refusals carry the store's codes: 400 invalid_target (with
	// `errors`), 404 unknown_target / unknown_milestone / unknown_workflow, 409
	// milestone_not_empty / workflow_is_planner / workflow_in_milestone.
	if (parts[1] === "targets") {
		const targetId = parts[2];

		if (!targetId && req.method === "GET") {
			const archived = url.searchParams.get("archived") ?? "exclude";
			if (!TARGET_ARCHIVED_FILTERS.includes(archived as TargetArchivedFilter)) {
				sendJson(res, 400, {
					error: "invalid_target",
					errors: [{ field: "archived", message: `must be one of ${TARGET_ARCHIVED_FILTERS.join(", ")}` }],
				});
				return;
			}
			const q = url.searchParams.get("q") ?? undefined;
			sendJson(res, 200, { targets: listTargets({ q, archived: archived as TargetArchivedFilter }) });
			return;
		}

		if (!targetId && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				try {
					const target = createTarget(targetInputFrom(body, false));
					log(`target '${target.name}' (${target.id}) created`);
					sendJson(res, 201, { target: targetDetailWithStart(target.id) });
				} catch (err) {
					sendTargetError(res, err);
				}
			});
			return;
		}

		if (!targetId) {
			sendJson(res, 404, { error: "not_found" });
			return;
		}

		if (!parts[3] && req.method === "GET") {
			const target = targetDetailWithStart(targetId);
			if (!target) {
				sendJson(res, 404, { error: "unknown_target" });
				return;
			}
			sendJson(res, 200, { target });
			return;
		}

		// Pause Target (target-pause.ts): from now on nothing new starts in the Target; what runs finishes.
		if (parts[3] === "pause" && !parts[4] && req.method === "POST") {
			if (!requireAllPermissions(cfg, req, res, "client.targets.manage", "client.workflows.execute")) return;
			try {
				const outcome = pauseTarget(targetId, log);
				if (outcome.paused) log(`target '${outcome.target.name}' (${targetId}) paused`);
				sendJson(res, 200, { target: targetDetailWithStart(targetId), paused: outcome.paused });
			} catch (err) {
				sendTargetError(res, err);
			}
			return;
		}

		// Resume Target (target-resume.ts): ends the pause; what it held is marked to be released. Answers at once.
		if (parts[3] === "resume" && !parts[4] && req.method === "POST") {
			if (!requireAllPermissions(cfg, req, res, "client.targets.manage", "client.workflows.execute")) return;
			try {
				const outcome = resumeTarget(targetId, log);
				// The answer goes first: the held work is launched after it, in the background (workflow.ts startTargetRelease).
				if (outcome.resumed) setImmediate(() => startTargetRelease(targetId, cfg, log));
				sendJson(res, 200, { target: targetDetailWithStart(targetId), resumed: outcome.resumed });
			} catch (err) {
				sendTargetError(res, err);
			}
			return;
		}

		// Start Target (target-start.ts): the planner's ticked steps launch once, then the Target is active.
		if (parts[3] === "start" && !parts[4] && req.method === "POST") {
			if (!requireAllPermissions(cfg, req, res, "client.targets.manage", "client.workflows.execute")) return;
			startTarget(targetId, cfg, log).then(
				(outcome) => sendJson(res, 200, { target: outcome.target, started: outcome.started, activated: outcome.activated }),
				(err: unknown) => sendStartError(res, err),
			);
			return;
		}

		if (!parts[3] && req.method === "PATCH") {
			if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
			readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
				try {
					updateTarget(targetId, targetInputFrom(body, true));
					// Back to active (or unarchived): wakes it left pending go out now.
					await deliverWakes(cfg, log, targetId);
					sendJson(res, 200, { target: targetDetailWithStart(targetId) });
				} catch (err) {
					sendTargetError(res, err);
				}
			});
			return;
		}

		if (!parts[3] && req.method === "DELETE") {
			if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
			try {
				const deleted = removeTarget(targetId);
				// The report server drops it, and learns its workflows are in no Target now.
				reportTargetRemoved(targetId);
				for (const id of deleted.unlinkedWorkflowIds) reportWorkflowMeta(id);
				log(
					`target '${deleted.target.name}' (${targetId}) deleted — ${deleted.unlinkedWorkflowIds.length} workflow(s) unlinked` +
						(deleted.archivedPlannerId ? `, planner ${deleted.archivedPlannerId} archived` : ""),
				);
				sendJson(res, 200, {
					ok: true,
					unlinkedWorkflowIds: deleted.unlinkedWorkflowIds,
					archivedPlannerId: deleted.archivedPlannerId,
				});
			} catch (err) {
				sendTargetError(res, err);
			}
			return;
		}

		if (parts[3] === "milestones") {
			const milestoneId = parts[4];

			// `order` is a word, not an id: checked before the `:mid` routes.
			if (milestoneId === "order" && !parts[5] && req.method === "PUT") {
				if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
				readJsonBody(req, res, cfg.maxInputBytes, (body) => {
					try {
						reorderMilestones(targetId, body.milestoneIds);
						sendJson(res, 200, { target: targetDetailWithStart(targetId) });
					} catch (err) {
						sendTargetError(res, err);
					}
				});
				return;
			}

			if (!milestoneId && req.method === "POST") {
				if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
				readJsonBody(req, res, cfg.maxInputBytes, (body) => {
					try {
						const milestone = addMilestone(targetId, {
							title: body.title,
							description: body.description,
							position: body.position,
							createdBy: body.createdBy,
						});
						const target = targetDetailWithStart(targetId);
						sendJson(res, 201, { milestone: milestoneOfDetail(target, milestone.id), target });
					} catch (err) {
						sendTargetError(res, err);
					}
				});
				return;
			}

			if (milestoneId && !parts[5] && req.method === "PATCH") {
				if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
				readJsonBody(req, res, cfg.maxInputBytes, (body) => {
					try {
						updateMilestone(targetId, milestoneId, {
							title: body.title,
							description: body.description,
							skipped: body.skipped,
						});
						const target = targetDetailWithStart(targetId);
						sendJson(res, 200, { milestone: milestoneOfDetail(target, milestoneId), target });
					} catch (err) {
						sendTargetError(res, err);
					}
				});
				return;
			}

			if (milestoneId && !parts[5] && req.method === "DELETE") {
				if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
				try {
					deleteMilestone(targetId, milestoneId);
					sendJson(res, 200, { ok: true, target: targetDetailWithStart(targetId) });
				} catch (err) {
					sendTargetError(res, err);
				}
				return;
			}
		}

		if (parts[3] === "releases" && !parts[4] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				try {
					const release = recordTargetRelease(targetId, {
						milestoneId: body.milestoneId,
						version: body.version,
						tag: body.tag,
						notes: body.notes,
						links: body.links,
					});
					const { targetId: _targetId, ...publicRelease } = release;
					sendJson(res, 201, { release: publicRelease, target: targetDetailWithStart(targetId) });
				} catch (err) {
					sendTargetError(res, err);
				}
			});
			return;
		}

		if (parts[3] === "log" && !parts[4] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
			readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
				try {
					const entry = addTargetLog(targetId, { kind: body.kind, message: body.message, milestoneId: body.milestoneId });
					// An operator note wakes the planner (target-wake.ts); the answer
					// waits for the delivery, like Start waits for its dispatch.
					const viaMcp = req.headers["x-target-client"] === "mcp";
					if (queueOperatorNoteWake(targetId, entry, { viaMcp })) await deliverWakes(cfg, log, targetId);
					const { targetId: _targetId, ...publicEntry } = entry;
					sendJson(res, 201, { entry: publicEntry, target: targetDetailWithStart(targetId) });
				} catch (err) {
					sendTargetError(res, err);
				}
			});
			return;
		}

		if (parts[3] === "planner" && !parts[4] && req.method === "PUT") {
			if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
			readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
				if (!("workflowId" in body)) {
					sendJson(res, 400, {
						error: "invalid_target",
						errors: [{ field: "workflowId", message: "is required (a workflow id, or null to clear it)" }],
					});
					return;
				}
				try {
					setTargetPlanner(targetId, body.workflowId === "" ? null : (body.workflowId as string | null));
					// Wakes left pending without a planner go to the new one.
					await deliverWakes(cfg, log, targetId);
					sendJson(res, 200, { target: targetDetailWithStart(targetId) });
				} catch (err) {
					sendTargetError(res, err);
				}
			});
			return;
		}

		if (parts[3] === "planner" && (parts[4] === "pause" || parts[4] === "resume") && !parts[5] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.targets.manage")) return;
			try {
				setTargetPlannerPaused(targetId, parts[4] === "pause");
			} catch (err) {
				sendTargetError(res, err);
				return;
			}
			// Resume delivers what the pause queued, in order (target-wake.ts); the
			// answer waits for it, so it no longer lists them as queued.
			const delivered = parts[4] === "resume" ? deliverWakes(cfg, log, targetId) : Promise.resolve();
			void delivered.then(() => sendJson(res, 200, { target: targetDetailWithStart(targetId) }));
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/tcps ---

	if (parts[1] === "tcps") {
		if (!parts[2]) {
			if (req.method === "GET") {
				const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
				let tcps = listTcps();
				if (q) {
					tcps = tcps.filter(
						(m) => m.name.toLowerCase().includes(q) || m.tags.some((tag) => tag.toLowerCase().includes(q)),
					);
				}
				sendJson(res, 200, { tcps: tcps.map(publicTcp) });
				return;
			}
			if (req.method === "POST") {
				if (!requirePermission(cfg, req, res, "client.tcp-tools.create")) {
					return;
				}
				readJsonBody(req, res, catalogMaxBytes, (body) => {
					const name = typeof body.name === "string" ? body.name.trim() : "";
					if (!name) {
						sendJson(res, 400, { error: "name is required" });
						return;
					}
					const tcp = insertTcp({ name, tags: body.tags, tools: body.tools });
					log(`tcp '${tcp.name}' (${tcp.id}) created`);
					sendJson(res, 200, { tcp: publicTcp(tcp) });
				});
				return;
			}
			sendJson(res, 404, { error: "not_found" });
			return;
		}

		if (parts[2] === "export" && !parts[3] && req.method === "GET") {
			if (!requirePermission(cfg, req, res, "client.tcp-tools.export")) {
				return;
			}
			sendJson(res, 200, tcpBundle(listTcps().filter((tcp) => tcp.origin !== "server")));
			return;
		}

		if (parts[2] === "import" && !parts[3] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.tcp-tools.import")) {
				return;
			}
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				let entries;
				try {
					entries = parseTcpBundle(body);
				} catch (err) {
					if (err instanceof TcpBundleError) {
						sendJson(res, 400, { error: err.code });
						return;
					}
					throw err;
				}
				const created = importTcps(entries);
				log(`imported ${created.length} tcp(s): ${created.map((m) => `'${m.name}' (${m.id})`).join(", ")}`);
				sendJson(res, 200, { tcps: created.map(publicTcp) });
			});
			return;
		}

		const tcpId = parts[2];

		if (parts[3] === "usage" && !parts[4] && req.method === "GET") {
			const tcp = getTcp(tcpId);
			if (!tcp) {
				sendJson(res, 404, { error: "unknown_tcp" });
				return;
			}
			const toolsRaw = url.searchParams.get("tools");
			const toolNames = toolsRaw
				? toolsRaw
						.split(",")
						.map((name) => name.trim())
						.filter((name) => name !== "")
				: undefined;
			const usage = getTcpUsage(tcpId, toolNames);
			if (!usage) {
				sendJson(res, 404, { error: "unknown_tcp" });
				return;
			}
			sendJson(res, 200, { usage: publicTcpUsage(usage) });
			return;
		}

		if (parts[3] === "export" && !parts[4] && req.method === "GET") {
			if (!requirePermission(cfg, req, res, "client.tcp-tools.export")) {
				return;
			}
			const tcp = getTcp(tcpId);
			if (!tcp) {
				sendJson(res, 404, { error: "unknown_tcp" });
				return;
			}
			if (tcp.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			sendJson(res, 200, tcpBundle([tcp]));
			return;
		}

		if (!parts[3] && req.method === "GET") {
			const tcp = getTcp(tcpId);
			if (!tcp) {
				sendJson(res, 404, { error: "unknown_tcp" });
				return;
			}
			sendJson(res, 200, { tcp: publicTcp(tcp) });
			return;
		}

		if (!parts[3] && (req.method === "PATCH" || req.method === "PUT")) {
			if (!requirePermission(cfg, req, res, "client.tcp-tools.edit")) {
				return;
			}
			const existingTcp = getTcp(tcpId);
			if (!existingTcp) {
				sendJson(res, 404, { error: "unknown_tcp" });
				return;
			}
			if (existingTcp.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				const input: { name?: string; tags?: unknown; tools?: unknown } = {};
				if (typeof body.name === "string") {
					const trimmed = body.name.trim();
					if (!trimmed) {
						sendJson(res, 400, { error: "name is required" });
						return;
					}
					input.name = trimmed;
				}
				if ("tags" in body) input.tags = body.tags;
				if ("tools" in body) input.tools = body.tools;
				const tcp = updateTcp(tcpId, input);
				if (!tcp) {
					sendJson(res, 404, { error: "unknown_tcp" });
					return;
				}
				sendJson(res, 200, { tcp: publicTcp(tcp) });
			});
			return;
		}

		if (!parts[3] && req.method === "DELETE") {
			if (!requirePermission(cfg, req, res, "client.tcp-tools.delete")) {
				return;
			}
			const existingTcp = getTcp(tcpId);
			if (!existingTcp) {
				sendJson(res, 404, { error: "unknown_tcp" });
				return;
			}
			if (existingTcp.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			const removed = deleteTcp(tcpId);
			if (!removed) {
				sendJson(res, 404, { error: "unknown_tcp" });
				return;
			}
			log(`tcp ${tcpId} deleted`);
			sendJson(res, 200, { ok: true });
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/resourcesets (RCI) ---
	//
	// Mostly the same route shape as /api/tcps — list, create, per-id
	// get/patch/delete, usage — because the two are the same kind of thing from
	// the operator's side. The deliberate divergences: a set has no export and
	// no bundle import (a Resource Set is made here or not at all), and `scan`
	// has no TCP counterpart, because resources live on disk as Markdown files
	// and folders, and importing one means reading it into the set being edited.

	// A Resource Set body carries whole file contents — a SKILL.md plus its
	// references and evals — so it takes `catalogMaxBytes` for the same reason a
	// TCP pack does: `maxInputBytes` (sized for a step description) would reject
	// any real set. That ceiling is the folder importer's own, which is the
	// actual limit on how big a set can be.

	if (parts[1] === "resourcesets") {
		if (!parts[2]) {
			if (req.method === "GET") {
				const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
				let sets = listResourceSets();
				if (q) {
					sets = sets.filter(
						(s) => s.name.toLowerCase().includes(q) || s.tags.some((tag) => tag.toLowerCase().includes(q)),
					);
				}
				sendJson(res, 200, { resourceSets: sets.map(publicResourceSet) });
				return;
			}
			if (req.method === "POST") {
				if (!requirePermission(cfg, req, res, "client.rci.create")) {
					return;
				}
				readJsonBody(req, res, catalogMaxBytes, (body) => {
					const name = typeof body.name === "string" ? body.name.trim() : "";
					if (!name) {
						sendJson(res, 400, { error: "name is required" });
						return;
					}
					const set = insertResourceSet({ name, tags: body.tags, resources: body.resources });
					log(`resources set '${set.name}' (${set.id}) created`);
					sendJson(res, 200, { resourceSet: publicResourceSet(set) });
				});
				return;
			}
			sendJson(res, 404, { error: "not_found" });
			return;
		}

		// Reads resources off this machine's disk — a tree of them, one skill or
		// agent folder, or a single `.md` — and hands them back *without* storing
		// anything. Import belongs to a set now: the editor drops what comes back
		// into the set being written and the operator saves it like any other
		// edit, so there is no way to conjure a set out of a file. The folder on
		// disk is left untouched either way: RCI copies the resource in, it never
		// installs it.
		if (parts[2] === "scan" && !parts[3] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.rci.create")) {
				return;
			}
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				const target = typeof body.path === "string" ? body.path.trim() : "";
				if (!target) {
					sendJson(res, 400, { error: "path is required" });
					return;
				}
				let imported;
				try {
					imported = importResourcesFromFolder(target);
				} catch (err) {
					if (err instanceof ResourceImportError) {
						sendJson(res, 400, { error: err.code });
						return;
					}
					throw err;
				}
				log(`scanned ${target} — ${imported.resources.length} resource(s)`);
				sendJson(res, 200, { suggestedName: imported.suggestedName, resources: imported.resources });
			});
			return;
		}

		const resourceSetId = parts[2];

		if (parts[3] === "usage" && !parts[4] && req.method === "GET") {
			const resourcesRaw = url.searchParams.get("resources");
			const resourceNames = resourcesRaw
				? resourcesRaw
						.split(",")
						.map((name) => name.trim())
						.filter((name) => name !== "")
				: undefined;
			const usage = getResourceSetUsage(resourceSetId, resourceNames);
			if (!usage) {
				sendJson(res, 404, { error: "unknown_resource_set" });
				return;
			}
			sendJson(res, 200, { usage });
			return;
		}

		if (!parts[3] && req.method === "GET") {
			const set = getResourceSet(resourceSetId);
			if (!set) {
				sendJson(res, 404, { error: "unknown_resource_set" });
				return;
			}
			sendJson(res, 200, { resourceSet: publicResourceSet(set) });
			return;
		}

		if (!parts[3] && (req.method === "PATCH" || req.method === "PUT")) {
			if (!requirePermission(cfg, req, res, "client.rci.edit")) {
				return;
			}
			const existingSet = getResourceSet(resourceSetId);
			if (!existingSet) {
				sendJson(res, 404, { error: "unknown_resource_set" });
				return;
			}
			if (existingSet.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			readJsonBody(req, res, catalogMaxBytes, (body) => {
				const input: { name?: string; tags?: unknown; resources?: unknown } = {};
				if (typeof body.name === "string") {
					const trimmed = body.name.trim();
					if (!trimmed) {
						sendJson(res, 400, { error: "name is required" });
						return;
					}
					input.name = trimmed;
				}
				if ("tags" in body) input.tags = body.tags;
				if ("resources" in body) input.resources = body.resources;
				const set = updateResourceSet(resourceSetId, input);
				if (!set) {
					sendJson(res, 404, { error: "unknown_resource_set" });
					return;
				}
				sendJson(res, 200, { resourceSet: publicResourceSet(set) });
			});
			return;
		}

		if (!parts[3] && req.method === "DELETE") {
			if (!requirePermission(cfg, req, res, "client.rci.delete")) {
				return;
			}
			const existingSet = getResourceSet(resourceSetId);
			if (!existingSet) {
				sendJson(res, 404, { error: "unknown_resource_set" });
				return;
			}
			if (existingSet.origin === "server") {
				sendJson(res, 409, { error: "server_managed" });
				return;
			}
			const removed = deleteResourceSet(resourceSetId);
			if (!removed) {
				sendJson(res, 404, { error: "unknown_resource_set" });
				return;
			}
			log(`resources set ${resourceSetId} deleted`);
			sendJson(res, 200, { ok: true });
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/notifications ---
	//
	// The notification preferences behind the UI's Settings view: one master
	// switch plus the per-channel config it gates (see `NotificationChannels` in
	// db.ts — Slack is the only channel specified so far). Reading is open, like
	// GET /api/templates; the PUT replaces the whole object and is admin-gated
	// like every other mutating route.
	//
	// Enabling notifications with no Slack username is rejected rather than
	// stored: "on, but with nowhere to deliver" is a half-saved state the UI
	// would then show back as valid.

	if (parts[1] === "settings" && parts[2] === "notifications" && !parts[3]) {
		if (req.method === "GET") {
			sendJson(res, 200, { settings: getNotificationSettings() });
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const enabled = body.enabled === true;
				// Omitting `channels` keeps whatever is stored, so a client that only
				// flips the switch can't silently wipe the configured username.
				const channels =
					"channels" in body ? normalizeNotificationChannels(body.channels) : getNotificationSettings().channels;
				if (enabled && channels.slack.username === "") {
					sendJson(res, 400, { error: "slack username is required when notifications are enabled" });
					return;
				}
				const settings = saveNotificationSettings({ enabled, channels });
				log(`notification settings updated (notifications ${enabled ? "enabled" : "disabled"})`);
				sendJson(res, 200, { settings });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}


	// --- /api/copilot/token-status, /api/copilot/gh-login, /api/settings/copilot-token ---
	//
	// The GitHub token a copilot + docker workflow needs (see copilot-token.ts).
	// Everything here is admin-gated and none of it ever returns or logs the
	// token: the status carries non-secret facts only, PUT answers with that
	// same status, and the pasted value is stored in the settings table.

	if (parts[1] === "copilot" && parts[2] === "token-status" && !parts[3] && req.method === "GET") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		sendJson(res, 200, { status: copilotTokenStatus() });
		return;
	}

	if (parts[1] === "settings" && parts[2] === "copilot-token" && !parts[3]) {
		if (req.method !== "PUT" && req.method !== "DELETE") {
			sendJson(res, 404, { error: "not_found" });
			return;
		}
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		if (req.method === "DELETE") {
			clearCopilotToken();
			log("copilot token removed from settings");
			sendJson(res, 200, { status: copilotTokenStatus() });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const token = typeof body.token === "string" ? body.token.trim() : "";
			if (token === "") {
				sendJson(res, 400, { error: "token is required" });
				return;
			}
			if (/\s/.test(token)) {
				sendJson(res, 400, { error: "token must not contain whitespace or newlines" });
				return;
			}
			if (classifyToken(token) === "classic") {
				sendJson(res, 400, { error: CLASSIC_TOKEN_MESSAGE });
				return;
			}
			saveCopilotToken(token);
			log("copilot token stored in settings");
			sendJson(res, 200, { status: copilotTokenStatus() });
		});
		return;
	}

	// Opens a real terminal on this machine (the hub is a local single-user
	// tool, like "Open conversation") for the operator to finish gh's browser /
	// device flow. The command is a constant: nothing from the request reaches it.
	if (parts[1] === "copilot" && parts[2] === "gh-login" && !parts[3] && req.method === "POST") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		if (!ghInstalled()) {
			sendJson(res, 400, {
				error: "gh_not_installed",
				message: "GitHub CLI (gh) is not installed. Install it from https://cli.github.com and try again, or paste a token instead.",
			});
			return;
		}
		(async () => {
			try {
				await openResumeTerminal(os.homedir(), GH_LOGIN_COMMAND);
				log("gh auth login terminal opened");
				sendJson(res, 202, { opened: true });
			} catch (err) {
				const noTerminal = err instanceof NoTerminalEmulatorError;
				sendJson(res, noTerminal ? 409 : 500, { error: String((err as Error).message ?? err) });
			}
		})();
		return;
	}

	// --- /api/settings/notifications/slack-credentials ---
	//
	// Slack web-client tokens (xoxc / xoxd) used for direct delivery. Nested under
	// notifications because Settings → Notifications is where operators configure
	// how Slack is reached. Unauthenticated GET returns configured flags only —
	// raw tokens never leave without a valid admin bearer. Admin GET includes the
	// effective `xoxc` / `xoxd` strings (Settings DB after first save, else the
	// usable `.env` pair) so Settings can seed password fields. The PUT is
	// admin-gated; blank keeps existing. Until the operator saves at least once,
	// GET reflects usable `.env` tokens via envConfigured + the configured flags.
	// Never log the raw token values.

	if (
		parts[1] === "settings" &&
		parts[2] === "notifications" &&
		parts[3] === "slack-credentials" &&
		!parts[4]
	) {
		if (req.method === "GET") {
			const admin = isAdmin(cfg, req.headers);
			const stored = getSlackDeliverySettings();
			let effective = stored;
			let envConfigured = false;
			if (stored.updatedAt == null) {
				const env = loadSlackDeliveryTokensFromEnv();
				envConfigured = env.xoxc !== "" && env.xoxd !== "";
				effective = {
					xoxcToken: env.xoxc,
					xoxdToken: env.xoxd,
					updatedAt: null,
				};
			}
			const publicSettings = toPublicSlackDeliverySettings(effective, envConfigured);
			if (admin) {
				sendJson(res, 200, {
					settings: {
						...publicSettings,
						xoxc: effective.xoxcToken,
						xoxd: effective.xoxdToken,
					},
				});
			} else {
				sendJson(res, 200, { settings: publicSettings });
			}
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const previous = getSlackDeliverySettings();
				const env = previous.updatedAt == null ? loadSlackDeliveryTokensFromEnv() : null;
				const xoxcRaw = typeof body.xoxc === "string" ? body.xoxc : undefined;
				const xoxdRaw = typeof body.xoxd === "string" ? body.xoxd : undefined;
				// First save from Settings while `.env` still holds a half — keep it
				// when the client sends blank (same pattern as the report token).
				let xoxcToken = xoxcRaw;
				let xoxdToken = xoxdRaw;
				if ((xoxcToken == null || xoxcToken.trim() === "") && previous.xoxcToken === "" && env?.xoxc) {
					xoxcToken = env.xoxc;
				}
				if ((xoxdToken == null || xoxdToken.trim() === "") && previous.xoxdToken === "" && env?.xoxd) {
					xoxdToken = env.xoxd;
				}
				const saved = saveSlackDeliverySettings({ xoxcToken, xoxdToken });
				log("slack delivery credentials updated");
				sendJson(res, 200, { settings: toPublicSlackDeliverySettings(saved, false) });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/notifications/test ---
	//
	// Admin-only one-shot Slack DM so Settings → Notifications can prove the
	// transport works without waiting for a real manual-review / completed
	// notification. Optional body `{ username }` tests an unsaved draft handle;
	// otherwise the saved notification username is used. Bypasses the master
	// enabled switch (operator asked explicitly). Expected Slack failures are
	// 200 `{ sent: false, reason, detail? }` — not 500. Never log tokens.

	if (parts[1] === "settings" && parts[2] === "notifications" && parts[3] === "test" && !parts[4]) {
		if (req.method === "POST") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const username = typeof body.username === "string" ? body.username : undefined;
				void sendTestNotification({ username }).then((result) => {
					sendJson(res, 200, result);
					if (result.sent) {
						log("slack connection test sent");
					} else {
						log(
							`slack connection test not sent (${result.reason}${result.detail ? `: ${result.detail}` : ""})`,
						);
					}
				});
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/shortcuts ---
	//
	// The keyboard-shortcut preferences behind the UI's Settings view: a master
	// enable switch plus one key per action (focus the first workflow, toggle
	// dictation, open the create-workflow modal, press a held step's Continue,
	// press the workflow's Start). The modifier is still Alt or Shift — only the
	// letter is stored. Reading is open, like the notification preferences; the
	// PUT replaces the preferences and is admin-gated like every other mutating
	// route. Omitting `enabled` or `bindings` keeps whatever is stored.
	//
	// Two actions on the same key is rejected rather than stored: whichever fired
	// would be ambiguous, and the Settings form shows the clash inline first, but
	// the route guards it too so a hand-rolled PUT can't land an ambiguous set.

	if (parts[1] === "settings" && parts[2] === "shortcuts" && !parts[3]) {
		if (req.method === "GET") {
			sendJson(res, 200, { settings: getShortcutSettings() });
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const current = getShortcutSettings();
				// Omitting `enabled` keeps whatever is stored (fresh hubs default on).
				const enabled = "enabled" in body ? body.enabled === true : current.enabled;
				// Omitting `bindings` keeps whatever is stored, so a client that only
				// flips the master switch can't silently wipe the keys.
				const bindings =
					"bindings" in body ? normalizeShortcutBindings(body.bindings) : current.bindings;
				const keys = new Set<string>();
				for (const action of [
					"focusWorkflow",
					"toggleDictation",
					"createWorkflow",
					"continueStep",
					"startWorkflow",
				] as ShortcutAction[]) {
					const key = bindings[action].key;
					if (keys.has(key)) {
						sendJson(res, 400, {
							error: `two shortcuts share the key "${key}" — each action needs its own key`,
						});
						return;
					}
					keys.add(key);
				}
				const settings = saveShortcutSettings({ enabled, bindings });
				log(
					`shortcut settings updated (shortcuts ${enabled ? "enabled" : "disabled"}; ${Object.entries(
						settings.bindings,
					)
						.map(([action, binding]) => `${action}=${binding.key}`)
						.join(", ")})`,
				);
				sendJson(res, 200, { settings });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/report ---
	//
	// Activity reporting to a central server (TARGET_REPORT_* in the old `.env`
	// world). Reading is open; the PUT replaces the whole object and is
	// admin-gated. The bearer token is never returned — only whether one is set.
	// Until the operator saves at least once, GET reflects the effective `.env`
	// values so existing installs see what's running without editing files.

	if (parts[1] === "settings" && parts[2] === "report" && !parts[3]) {
		if (req.method === "GET") {
			const stored = getReportSettings();
			if (stored.updatedAt != null) {
				sendJson(res, 200, { settings: toPublicReportSettings(stored, false) });
				return;
			}
			const env = loadReportConfigFromEnv();
			sendJson(res, 200, {
				settings: toPublicReportSettings(
					{
						enabled: env.enabled,
						url: env.url,
						token: env.token,
						intervalMs: env.intervalMs,
						includeConversations: env.includeConversations,
						updatedAt: null,
					},
					true,
				),
			});
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const enabled = body.enabled === true;
				const url = typeof body.url === "string" ? body.url.trim() : "";
				if (enabled && url === "" && getDeviceLinkStatus().state !== "connected") {
					sendJson(res, 400, { error: "report server URL is required when reporting is enabled" });
					return;
				}
				if (url !== "") {
					try {
						const parsed = new URL(url);
						if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
							sendJson(res, 400, { error: "report server URL must be http:// or https://" });
							return;
						}
					} catch {
						sendJson(res, 400, { error: "report server URL is not a valid URL" });
						return;
					}
					if (isInsecureReportUrl(url)) {
						log("report server URL is plaintext http:// to a non-loopback host — prefer https", "warning");
					}
				}
				const previous = getReportSettings();
				const env = previous.updatedAt == null ? loadReportConfigFromEnv() : null;
				let token = previous.token;
				if (typeof body.token === "string" && body.token.trim() !== "") {
					token = body.token.trim();
				} else if (token === "" && env && env.token !== "") {
					// First save from Settings while `.env` still holds the secret — keep it.
					token = env.token;
				}
				const rawInterval = body.intervalMs;
				const intervalMs =
					typeof rawInterval === "number" && Number.isFinite(rawInterval)
						? Math.max(1_000, rawInterval)
						: previous.updatedAt != null
							? previous.intervalMs
							: (env?.intervalMs ?? 30_000);
				const rawMode = body.includeConversations;
				const includeConversations =
					rawMode === "off" || rawMode === "full"
						? rawMode
						: previous.updatedAt != null
							? previous.includeConversations
							: (env?.includeConversations ?? "digest");
				const saved = saveReportSettings({ enabled, url, token, intervalMs, includeConversations });
				log(`activity reporting settings updated (reporting ${enabled && url ? "enabled" : "disabled"})`);
				sendJson(res, 200, { settings: toPublicReportSettings(saved, false) });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/sync ---
	if (parts[1] === "settings" && parts[2] === "sync" && !parts[3]) {
		if (req.method === "GET") {
			sendJson(res, 200, { settings: getSyncSettings() });
			return;
		}
		if (req.method === "PUT") {
			if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				if (typeof body.enabled !== "boolean") {
					sendJson(res, 400, { error: "enabled must be boolean" });
					return;
				}
				sendJson(res, 200, { settings: saveSyncSettings({ enabled: body.enabled }) });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/docker-mounts ---
	//
	// Default host paths bind-mounted into every docker workflow's container.
	// Per-workflow extras are stored on the workflow row and merged at sync time.

	if (parts[1] === "settings" && parts[2] === "docker-mounts" && !parts[3]) {
		if (req.method === "GET") {
			sendJson(res, 200, { settings: getDockerMountSettings() });
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				try {
					const mounts = parseDockerMountsInput(body.mounts ?? []);
					const settings = saveDockerMountSettings(mounts);
					resyncAllDockerWorkflowMounts(listWorkflows());
					log(`docker bind-mount defaults updated (${mounts.length} path(s))`);
					sendJson(res, 200, { settings });
				} catch (err) {
					const message = err instanceof DockerMountError ? err.message : "invalid mounts";
					sendJson(res, 400, { error: message });
				}
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}


	// --- /api/settings/models ---
	//
	// The per-agent model allowlist. Workflows pick ONE enabled model for their
	// agent (or the CLI default); this is only what they may pick from. Never
	// saved = every seeded/live id enabled.

	if (parts[1] === "settings" && parts[2] === "models" && !parts[3]) {
		const modelSettingsPayload = () => {
			const saved = getAgentModelSettings();
			return { settings: { runners: modelSettingsView(saved.runners), updatedAt: saved.updatedAt } };
		};
		if (req.method === "GET") {
			sendJson(res, 200, modelSettingsPayload());
			return;
		}
		if (req.method === "PUT") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				try {
					saveAgentModelSettings(parseModelAllowlist(body));
					log("agent model allowlist updated");
					sendJson(res, 200, modelSettingsPayload());
				} catch (err) {
					if (err instanceof ModelSettingsError) sendJson(res, 400, { error: err.code, message: err.message });
					else throw err;
				}
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/docker-friendly ---
	//
	// Toggle docker-friendly hub networking (0.0.0.0 bind + sandboxHost for docker
	// sandboxes). Dedicated from docker-mounts so that route stays about paths.
	// Settings win after the first save; until then TARGET_HUB_DOCKER_FRIENDLY
	// still applies (see dockerFriendlyHubEnabled in config.ts).
	//
	// Changing this requires a hub restart: loadConfig() applies host/port/
	// sandboxHost only at process start via syncDockerFriendlyNetworking().

	if (parts[1] === "settings" && parts[2] === "docker-friendly" && !parts[3]) {
		if (req.method === "GET") {
			const stored = getDockerFriendlySettings();
			if (stored.updatedAt != null) {
				sendJson(res, 200, { settings: { ...stored, envConfigured: false } });
				return;
			}
			// Nothing saved in Settings yet — reflect the effective env-driven value and
			// surface envConfigured when TARGET_HUB_DOCKER_FRIENDLY is actually set.
			const envRaw = (process.env.TARGET_HUB_DOCKER_FRIENDLY ?? "").trim();
			const envConfigured = envRaw !== "";
			sendJson(res, 200, {
				settings: {
					dockerFriendlyHub: dockerFriendlyHubEnabled(),
					updatedAt: null,
					envConfigured,
				},
			});
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const dockerFriendlyHub = body.dockerFriendlyHub === true;
				const settings = saveDockerFriendlySettings({ dockerFriendlyHub });
				log(
					`docker-friendly networking ${dockerFriendlyHub ? "enabled" : "disabled"} (hub restart required to rebind)`,
				);
				sendJson(res, 200, { settings: { ...settings, envConfigured: false } });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/archive ---
	//
	// `archive_after_days`: completed/failed workflows idle longer than this are
	// archived by the daemon sweep (`autoArchive`). 0 disables it; default 30.

	if (parts[1] === "settings" && parts[2] === "archive" && !parts[3]) {
		if (req.method === "GET") {
			sendJson(res, 200, { settings: publicArchiveSettings(getArchiveSettings()) });
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				try {
					const settings = saveArchiveSettings({ archiveAfterDays: body.archive_after_days });
					log(
						settings.archiveAfterDays === 0
							? "auto-archive disabled"
							: `auto-archive after ${settings.archiveAfterDays} day(s) of inactivity`,
					);
					sendJson(res, 200, { settings: publicArchiveSettings(settings) });
				} catch (err) {
					if (err instanceof RangeError) {
						sendJson(res, 400, { error: err.message });
						return;
					}
					sendJson(res, 500, { error: String((err as Error).message ?? err) });
				}
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/quota ---
	//
	// Usage protection (quota-gate.ts, quota-settings.ts, contract row K3):
	// whether an agent launch is checked against the selected account's
	// subscription quota, and the percentage a window must exceed (strictly) to
	// defer it — globally and per harness (claude, codex, copilot; null =
	// inherit the global value). Behind the access gate like every settings
	// route (401 login_required without the operator). The write changes what
	// the hub may launch, so it takes the same permission check as pausing a
	// workflow. Any field may be left out (it keeps its stored value); the old
	// {enabled, thresholdPercent} body still works. A bad value saves nothing
	// and answers 400 {error: "invalid_quota_settings", message}. A save that
	// changes a harness's effective values re-evaluates that harness's pending
	// quota waits once, after the answer (workflow.ts `applyQuotaSettingsUpdate`).

	if (parts[1] === "settings" && parts[2] === "quota" && !parts[3]) {
		if (req.method === "GET") {
			sendJson(res, 200, getQuotaSettingsView());
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!requirePermission(cfg, req, res, "client.workflows.execute", "client.workflows.manage")) {
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				let settings: ReturnType<typeof getQuotaSettingsView>;
				let recheck: ReturnType<typeof applyQuotaSettingsUpdate>["recheck"];
				try {
					({ settings, recheck } = applyQuotaSettingsUpdate(parseQuotaSettingsUpdate(body), cfg, log));
				} catch (err) {
					if (err instanceof QuotaSettingsError || err instanceof RangeError) {
						sendJson(res, 400, { error: "invalid_quota_settings", message: err.message });
						return;
					}
					throw err;
				}
				log(`quota settings updated (${describeQuotaSettings(settings)})`);
				sendJson(res, 200, settings);
				void recheck.catch((err: unknown) => log(`quota waits recheck after the settings change failed: ${String(err)}`, "error"));
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/settings/ui ---
	//
	// Whether TCP / RCI catalog UI is shown (header, workflow, template attach).
	// Stored selections and MCP/API behaviour are unchanged when hidden.

	if (parts[1] === "settings" && parts[2] === "ui" && !parts[3]) {
		if (req.method === "GET") {
			sendJson(res, 200, { settings: getUiSettings() });
			return;
		}
		if (req.method === "PUT" || req.method === "PATCH") {
			if (!isAdmin(cfg, req.headers)) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const current = getUiSettings();
				const showTcpCatalog =
					"showTcpCatalog" in body
						? typeof body.showTcpCatalog === "boolean"
							? body.showTcpCatalog
							: current.showTcpCatalog
						: current.showTcpCatalog;
				const showRciCatalog =
					"showRciCatalog" in body
						? typeof body.showRciCatalog === "boolean"
							? body.showRciCatalog
							: current.showRciCatalog
						: current.showRciCatalog;
				const settings = saveUiSettings({ showTcpCatalog, showRciCatalog });
				log(
					`UI settings updated (TCP catalog ${settings.showTcpCatalog ? "visible" : "hidden"}, RCI catalog ${settings.showRciCatalog ? "visible" : "hidden"})`,
				);
				sendJson(res, 200, { settings });
			});
			return;
		}
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/fs/dirs (directory picker for the create-workflow form) ---
	//
	// Lists the subdirectories of a path on the hub's machine so the UI can
	// offer a click-through directory browser instead of forcing the operator
	// to type the workdir by hand. Exposes filesystem structure, so it's
	// admin-gated like every other route that touches the operator's machine.
	// `~` expands to the hub user's home; an empty/missing path starts there.
	//
	// `?files=1` adds the directory's regular files and Unix sockets. Off by
	// default because the
	// workdir picker only ever wants directories, and a node_modules listing
	// would be thousands of names it has no use for; RCI's resource picker asks
	// for them because a SKILL.md is one of the things it can import.

	if (parts[1] === "fs" && parts[2] === "dirs" && !parts[3] && req.method === "GET") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		const raw = (url.searchParams.get("path") ?? "").trim();
		const expanded = raw === "" ? os.homedir() : raw.replace(/^~(?=\/|$)/, os.homedir());
		const resolved = path.resolve(expanded);
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(resolved, { withFileTypes: true });
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			sendJson(res, 400, {
				error:
					code === "ENOENT"
						? `no such directory: ${resolved}`
						: code === "ENOTDIR"
							? `not a directory: ${resolved}`
							: code === "EACCES"
								? `permission denied: ${resolved}`
								: `cannot read directory: ${resolved}`,
			});
			return;
		}
		const dirs = entries
			.filter((entry) => {
				if (entry.isDirectory()) return true;
				if (!entry.isSymbolicLink()) return false;
				// Follow symlinks only far enough to know they point at a directory.
				try {
					return fs.statSync(path.join(resolved, entry.name)).isDirectory();
				} catch {
					return false;
				}
			})
			.map((entry) => entry.name)
			.sort((a, b) => {
				// Hidden directories after visible ones, both alphabetically.
				const aHidden = a.startsWith(".");
				const bHidden = b.startsWith(".");
				if (aHidden !== bHidden) return aHidden ? 1 : -1;
				return a.localeCompare(b);
			});
		const parent = path.dirname(resolved);
		const body: { path: string; parent: string | null; home: string; dirs: string[]; files?: string[] } = {
			path: resolved,
			parent: parent === resolved ? null : parent,
			home: os.homedir(),
			dirs,
		};
		if (url.searchParams.get("files") === "1") {
			body.files = entries
				.filter((entry) => {
					if (entry.isFile() || entry.isSocket()) return true;
					if (!entry.isSymbolicLink()) return false;
					try {
						return fs.statSync(path.join(resolved, entry.name)).isSocket();
					} catch {
						return false;
					}
				})
				.map((entry) => entry.name)
				.sort((a, b) => {
					const aHidden = a.startsWith(".");
					const bHidden = b.startsWith(".");
					if (aHidden !== bHidden) return aHidden ? 1 : -1;
					return a.localeCompare(b);
				});
		}
		sendJson(res, 200, body);
		return;
	}

	// Which runners are installed on this host, so the create form can show
	// only the agents the operator can actually run. Read-only and ungated
	// (no admin token): it reports nothing the browser doesn't already know
	// about the machine it's running on, and the form needs it before any
	// admin action is even possible.
	//
	// `sandboxes` rides along on the same route rather than getting its own:
	// it answers the same question about the same machine for the same form,
	// and the form needs both before it can render — one round trip, one
	// "couldn't reach the hub" failure mode to handle instead of two.
	//
	// `models` stays off unless `?models=1`. Building the catalog reads each
	// CLI's config on the event loop (Cursor's cli-config.json in particular),
	// and the workflow page and the create form used to do that on every open
	// just to learn which agents and sandboxes exist. The Model picker's
	// "List models" button is what asks for it.
	if (parts[1] === "runners" && !parts[2] && req.method === "GET") {
		const includeModels = url.searchParams.get("models") === "1";
		const modelsByRunner = includeModels ? enabledModelsByRunner(getAgentModelSettings().runners) : null;
		// `efforts` is a fixed table (effort.ts), never a CLI's configuration, so
		// it comes with every answer: the Effort picker needs it as soon as the
		// form knows the agent.
		const runners = availableRunners().map((runner) => ({
			...runner,
			efforts: [...runnerEfforts(runner.id)],
			...(modelsByRunner ? { models: modelsByRunner[runner.id] ?? [] } : {}),
		}));
		// `workflowAgents`: this hub knows a workflow's agent can change, the Failure recovery's own agent and a step's record
		// of the agent that ran it (contracts B1 to B6). The page and the create dialog draw those controls only with it.
		sendJson(res, 200, { runners, sandboxes: availableSandboxes(), workflowAgents: true });
		return;
	}

	// --- /api/conversations ---
	//
	// The harness conversations already on this machine, so a workflow can be
	// created FROM one (see conversations.ts). Three routes, matching the three
	// things the create form does with them: list the ones belonging to the
	// selected agent, show what would actually be imported, and reopen one in a
	// real terminal so the operator can confirm by eye that it's the right
	// conversation before committing to it.
	//
	// All three are admin-gated, unlike GET /api/runners next to them: that route
	// reports which CLIs are installed, these return the CONTENT of the
	// operator's conversations (and the third spawns a process on their desktop).

	if (parts[1] === "conversations") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		// Which harness's conversations. Required on the two read routes and
		// validated against the same list a workflow's runner is, because it selects
		// the on-disk layout to walk and the resume command to build. (The POST
		// below takes it from the body instead, like every other mutating route.)
		const runner = (url.searchParams.get("runner") ?? "").trim() as PublishableRunner;
		if (req.method === "GET" && !PUBLISHABLE_RUNNERS.includes(runner)) {
			sendJson(res, 400, { error: `invalid runner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})` });
			return;
		}

		if (!parts[2] && req.method === "GET") {
			// `no-store`, unlike every other GET here: this list changes whenever the
			// operator says anything to any agent, and the whole point of reopening
			// the form is to see the conversation you just had. A cached response —
			// the browser may heuristically reuse one, since this has no validator —
			// would answer "your new conversation isn't there" with stale bytes.
			res.setHeader("cache-control", "no-store");
			const { conversations, total } = listConversations(runner);
			sendJson(res, 200, { conversations, total });
			return;
		}

		// The tail of the conversation, so the operator can see WHERE IT GOT TO
		// before committing a workflow to carrying on from there. Not "what will be
		// imported": nothing is imported anymore — the workflow resumes this exact
		// session (see conversations.ts) — so this is identification only, and it
		// reports whether that resume is possible at all.
		if (parts[2] === "preview" && !parts[3] && req.method === "GET") {
			const sessionId = url.searchParams.get("sessionId") ?? "";
			const conversation = findConversation(runner, sessionId);
			if (!conversation) {
				sendJson(res, 404, { error: "unknown_conversation" });
				return;
			}
			const preview = readConversationPreview(conversation);
			sendJson(res, 200, { conversation, preview, adoptable: adoptability(conversation) });
			return;
		}

		// Reopens the conversation in a terminal on this machine — the same
		// mechanism as a workflow's "Open conversation" button (terminal.ts), but
		// pointed at a conversation that has no workflow yet. `cd`'d into the
		// conversation's OWN workdir, which for claude is what makes `--resume`
		// find the transcript at all.
		if (parts[2] === "open-terminal" && !parts[3] && req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				const bodyRunner = typeof body.runner === "string" ? body.runner : "";
				if (!PUBLISHABLE_RUNNERS.includes(bodyRunner as PublishableRunner)) {
					sendJson(res, 400, { error: `invalid runner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})` });
					return;
				}
				const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
				// Resolved through the index rather than trusted: a free-code session
				// id is an absolute path, so this is what stops an arbitrary one being
				// handed to the terminal launcher.
				const conversation = findConversation(bodyRunner as PublishableRunner, sessionId);
				if (!conversation) {
					sendJson(res, 404, { error: "unknown_conversation" });
					return;
				}
				// No workdir in the transcript (an old or truncated one): fall back to
				// home rather than refusing. For free-code the session id is an absolute
				// path so the resume still finds it; for claude the resume may miss,
				// which the harness reports in the terminal the operator is watching.
				// Cursor needs the workdir to build `agent --resume … --workspace …`.
				const workdir = conversation.workdir ?? os.homedir();
				const command = harnessResumeCommand(conversation.runner, conversation.sessionId, null, workdir);
				if (!command) {
					sendJson(res, 400, { error: "unknown_harness" });
					return;
				}
				void (async () => {
					try {
						await openResumeTerminal(workdir, command, harnessResumeEnv(conversation.runner));
						sendJson(res, 200, { ok: true, sessionId: conversation.sessionId, workdir });
					} catch (err) {
						sendJson(res, 500, { error: String((err as Error).message ?? err) });
					}
				})();
			});
			return;
		}

		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/schedule-notices ---
	//
	// Persistent notices about scheduled runs (missed, skipped, broken, failed).
	// Listing is open like every other read. Acknowledging needs the admin token
	// but no owner permission: it changes nothing about any workflow, and the
	// "skipped: stale/forbidden" notices appear precisely when the hub reads as
	// read-only — they must still be dismissable then.

	if (parts[1] === "schedule-notices" && !parts[2] && req.method === "GET") {
		const notices = listNotices({
			includeAcknowledged: url.searchParams.get("unacknowledged") !== "1",
			...(url.searchParams.get("seriesId") ? { seriesId: String(url.searchParams.get("seriesId")) } : {}),
		});
		sendJson(res, 200, { notices: notices.map(publicNotice) });
		return;
	}

	if (parts[1] === "schedule-notices" && parts[2] && parts[3] === "ack" && !parts[4] && req.method === "POST") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		const notice = acknowledgeNotice(parts[2]);
		if (!notice) {
			sendJson(res, 404, { error: "unknown_notice" });
			return;
		}
		sendJson(res, 200, { notice: publicNotice(notice) });
		return;
	}

	// --- /api/schedule/preview ---
	//
	// The next three runs a schedule would produce, so the form can show "runs
	// next: …" before anything is saved. Pure computation — admin token, no owner
	// permission. A `once` yields at most one; a `once` in the past, none.

	if (parts[1] === "schedule" && parts[2] === "preview" && !parts[3] && req.method === "POST") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const fields = validateSchedule(body.spec, body.timezone);
			if (fields.length > 0) {
				sendJson(res, 400, { error: "invalid_schedule", message: fields.map((f) => f.message).join("; "), fields });
				return;
			}
			const spec = body.spec as ScheduleSpec;
			const timezone = String(body.timezone);
			const occurrences: { at: string; local: string }[] = [];
			let after = new Date();
			while (occurrences.length < 3) {
				const next = nextOccurrence(spec, timezone, after);
				if (!next) break;
				occurrences.push({ at: next.toISOString(), local: formatInZone(next, timezone) });
				after = next;
			}
			sendJson(res, 200, { timezone, occurrences });
		});
		return;
	}

	if (parts[1] !== "workflows") {
		sendJson(res, 404, { error: "not_found" });
		return;
	}

	// --- /api/workflows ---

	if (!parts[2]) {
		if (req.method === "GET") {
			// Archived workflows are hidden from the list by default; `?archived=include`
			// adds them back, `?archived=only` is the archive view. Filtered in SQL.
			const archivedParam = url.searchParams.get("archived") ?? "exclude";
			if (!ARCHIVED_FILTERS.includes(archivedParam as ArchivedFilter)) {
				sendJson(res, 400, { error: `invalid archived filter (allowed: ${ARCHIVED_FILTERS.join(", ")})` });
				return;
			}
			expireStale(cfg, log);
			const targetLinks = workflowTargetLinks();
			sendJson(res, 200, {
				workflows: listWorkflows({ archived: archivedParam as ArchivedFilter }).map((w) => listedWorkflow(w, targetLinks)),
			});
			return;
		}
		if (req.method === "POST") {
			if (!requirePermission(cfg, req, res, "client.workflows.create")) {
				return;
			}
			readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
				const name = typeof body.name === "string" ? body.name : "";
				// Optional: the Targets milestone the new workflow joins, last in it.
				// Checked here so an unknown one is a 404 before any hook is made.
				let milestoneId: string | undefined;
				if (body.milestoneId !== undefined && body.milestoneId !== null && body.milestoneId !== "") {
					if (typeof body.milestoneId !== "string") {
						sendJson(res, 400, { error: "invalid_target", errors: [{ field: "milestoneId", message: "must be a milestone id" }] });
						return;
					}
					if (!getMilestone(body.milestoneId)) {
						sendJson(res, 404, { error: "unknown_milestone" });
						return;
					}
					milestoneId = body.milestoneId;
				}
				// `let`: adopting a conversation replaces this with that conversation's
				// own directory, which is not a preference but a requirement (see the
				// `conversation` block below).
				let workdir =
					typeof body.workdir === "string" && body.workdir.trim() !== ""
						? body.workdir.trim().replace(/^~(?=\/|$)/, os.homedir())
						: undefined;
				let permissionMode: PublishablePermissionMode | undefined;
				if (typeof body.permissionMode === "string" && body.permissionMode !== "") {
					if (!PUBLISHABLE_PERMISSION_MODES.includes(body.permissionMode as PublishablePermissionMode)) {
						sendJson(res, 400, {
							error: `invalid permissionMode (allowed: ${PUBLISHABLE_PERMISSION_MODES.join(", ")})`,
						});
						return;
					}
					// bypassPermissions gives every step of this workflow arbitrary
					// command execution on this machine; it must be opted into
					// explicitly, not just selected.
					if (body.permissionMode === "bypassPermissions" && body.acceptBypassRisk !== true) {
						sendJson(res, 400, {
							error:
								"bypassPermissions disables every permission check for this workflow's steps. Send acceptBypassRisk: true to confirm you want that.",
						});
						return;
					}
					permissionMode = body.permissionMode as PublishablePermissionMode;
				}
				// Optional: which CLI this workflow's hook spawns. Validated against
				// the runners awb actually ships adapters for; unset means claude.
				let runner: PublishableRunner | undefined;
				if (typeof body.runner === "string" && body.runner !== "") {
					if (!PUBLISHABLE_RUNNERS.includes(body.runner as PublishableRunner)) {
						sendJson(res, 400, { error: `invalid runner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})` });
						return;
					}
					runner = body.runner as PublishableRunner;
				}
				// Optional: the model this workflow's agent runs. Omitted or empty means
				// the CLI's own default (nothing is written on the hook). Whether it is
				// enabled for the final runner is checked just before creation, once an
				// adopted conversation has had its say about the runner.
				let model: string | undefined;
				if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
					sendJson(res, 400, { error: "invalid model (expected a model id string)" });
					return;
				}
				if (typeof body.model === "string" && body.model.trim() !== "") {
					model = body.model.trim();
					if (!validModelId(model)) {
						sendJson(res, 400, { error: "invalid model id" });
						return;
					}
				}
				// Optional: the agent the Failure recovery runs with (B5). Absent or empty = the workflow's own agent.
				let recoveryRunner: PublishableRunner | undefined;
				if (body.recoveryRunner !== undefined && body.recoveryRunner !== null && body.recoveryRunner !== "") {
					if (typeof body.recoveryRunner !== "string" || !PUBLISHABLE_RUNNERS.includes(body.recoveryRunner as PublishableRunner)) {
						sendJson(res, 400, { error: `invalid recoveryRunner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})` });
						return;
					}
					recoveryRunner = body.recoveryRunner as PublishableRunner;
				}
				// Optional: the Failure recovery model. Same rules as `model`, checked
				// against the final runner just before creation.
				let recoveryModel: string | undefined;
				if (body.recoveryModel !== undefined && body.recoveryModel !== null && typeof body.recoveryModel !== "string") {
					sendJson(res, 400, { error: "invalid recoveryModel (expected a model id string)" });
					return;
				}
				if (typeof body.recoveryModel === "string" && body.recoveryModel.trim() !== "") {
					recoveryModel = body.recoveryModel.trim();
					if (!validModelId(recoveryModel)) {
						sendJson(res, 400, { error: "invalid recoveryModel id" });
						return;
					}
				}
				// Optional: the reasoning effort of the workflow (on its hook) and of its
				// Failure recovery. Empty or null = the CLI default; recovery never
				// takes the workflow's. Whether the level is one of the runner's is
				// checked against the final runner just before creation.
				for (const field of ["effort", "recoveryEffort"] as const) {
					const typeProblem = effortTypeProblem(body[field], field);
					if (typeProblem) {
						sendJson(res, 400, { error: typeProblem });
						return;
					}
				}
				const effort = normalizeEffort(body.effort);
				const recoveryEffort = normalizeEffort(body.recoveryEffort);
				// Optional: create the workflow to RUN ON an existing conversation of
				// the operator's. The named transcript is resolved here and its session
				// id becomes the workflow's `adoptedSessionId`, which seeds
				// `lastSessionId` — so the first step dispatches as a resume of that
				// conversation and the agent starts with its whole history, rather than
				// with a summary of it (see conversations.ts, "Adoption, not import").
				//
				// Resolved BEFORE the runtime checks below, because it decides two of
				// them: the runner must be the harness that wrote the transcript, and
				// the workdir must be the directory the conversation ran in — the
				// harness looks a session up relative to it. Both are taken from the
				// conversation rather than asked for; a request that explicitly asks
				// for something else is refused rather than silently overridden, since
				// the alternative is a workflow that quietly runs somewhere the
				// operator didn't choose.
				//
				// `conversationNote` is the operator's own framing of the adoption,
				// and it is still the ONLY prose a create accepts (acceptance criterion
				// #8 — arbitrary context is set on an existing workflow, via PATCH).
				// It becomes the workflow's conversation context, delivered by the
				// hub-owned context step as its own turn inside the adopted
				// conversation.
				let adoptedSessionId: string | undefined;
				let conversationContext: string | undefined;
				const source = body.conversation as { runner?: unknown; sessionId?: unknown } | null | undefined;
				if (source && typeof source === "object") {
					const sourceRunner = typeof source.runner === "string" ? source.runner : "";
					if (!PUBLISHABLE_RUNNERS.includes(sourceRunner as PublishableRunner)) {
						sendJson(res, 400, {
							error: `invalid conversation.runner (allowed: ${PUBLISHABLE_RUNNERS.join(", ")})`,
						});
						return;
					}
					if (runner && runner !== sourceRunner) {
						sendJson(res, 400, {
							error: `this workflow would run on a ${sourceRunner} conversation, so its runner has to be ${sourceRunner} — ${runner} cannot resume that session`,
						});
						return;
					}
					const sessionId = typeof source.sessionId === "string" ? source.sessionId : "";
					// Same index-resolution guard as the /api/conversations routes: a
					// free-code session id is an absolute path, so it is never trusted
					// as one.
					const conversation = findConversation(sourceRunner as PublishableRunner, sessionId);
					if (!conversation) {
						sendJson(res, 404, { error: "unknown_conversation" });
						return;
					}
					const adoptable = adoptability(conversation);
					if (!adoptable.ok || !adoptable.workdir) {
						sendJson(res, 400, { error: `this conversation can't be continued by a workflow: ${adoptable.reason}` });
						return;
					}
					if (workdir && workdir !== adoptable.workdir) {
						sendJson(res, 400, {
							error: `a workflow continuing this conversation has to run in ${adoptable.workdir} — the harness resumes the session relative to that directory`,
						});
						return;
					}
					runner = conversation.runner;
					workdir = adoptable.workdir;
					adoptedSessionId = conversation.sessionId;
					const note =
						typeof body.conversationNote === "string" && body.conversationNote.trim() !== ""
							? body.conversationNote.trim()
							: null;
					if (note) conversationContext = note;
				}
				// Optional: where that CLI runs — on the host (default, unchanged) or
				// in a container. Orthogonal to the runner, so it's validated the same
				// way and against its own list.
				let sandbox: PublishableSandbox | undefined;
				if (typeof body.sandbox === "string" && body.sandbox !== "") {
					if (!PUBLISHABLE_SANDBOXES.includes(body.sandbox as PublishableSandbox)) {
						sendJson(res, 400, { error: `invalid sandbox (allowed: ${PUBLISHABLE_SANDBOXES.join(", ")})` });
						return;
					}
					sandbox = body.sandbox as PublishableSandbox;
				}
				// A docker workflow needs a reachable daemon on THIS machine, since
				// the broker runs here and shells out to `docker run` per step. The
				// UI already hides the option when the probe says no, but the check
				// belongs here too: the API is reachable without it, and the
				// alternative to failing now is failing at the first step's spawn
				// with docker's own text — which, for the default images, is a
				// registry-login error for something that is only ever built locally.
				if (sandbox === "docker" && !(await dockerAvailableNow())) {
					sendJson(res, 400, {
						error:
							"docker is not available on this host (no docker on PATH, or the daemon isn't running), so a docker workflow's steps could not run. Start Docker and retry, or create this workflow on the host sandbox.",
					});
					return;
				}
				// Copilot inside a container can't use the host keyring login: the hub
				// has to find a GitHub token (env, Settings or gh) to hand it in. Fail
				// here with the fix rather than at the first step.
				const tokenProblem = sandboxTokenProblem(runner ?? "claude", sandbox);
				if (tokenProblem) {
					sendTokenRequired(res, tokenProblem);
					return;
				}
				// Failure recovery's own agent (B5) runs in this sandbox too: a copilot one in docker needs its token as well.
				if (recoveryRunner && recoveryRunner !== (runner ?? "claude")) {
					const recoveryTokenProblem = sandboxTokenProblem(recoveryRunner, sandbox);
					if (recoveryTokenProblem) {
						sendTokenRequired(res, recoveryTokenProblem);
						return;
					}
				}
				// Host sandbox: the runner's CLI has to actually be installed on THIS
				// machine, because the broker — which runs here in phase 1 — later
				// execs that binary directly; a runner not on PATH is doomed to fail at
				// the first step's spawn with an opaque "run failed" (the real
				// `spawn <binary> ENOENT` stays buried in the broker log). Skipped for
				// `sandbox: "docker"`: the image ships its own binary, so probing the
				// host PATH would wrongly block a valid container workflow. The
				// effective runner is the one the hook will spawn — `runner` when set,
				// claude otherwise (the default the form would have selected).
				const effectiveRunner: PublishableRunner = runner ?? "claude";
				if ((sandbox ?? "host") !== "docker") {
					const installed = await runnerInstalledNow(effectiveRunner);
					if (!installed) {
						sendJson(res, 400, {
							error: `runner '${effectiveRunner}' is not installed on this host (install it or use sandbox: docker with an image that ships it)`,
						});
						return;
					}
				}
				if (recoveryRunner && recoveryRunner !== effectiveRunner && (sandbox ?? "host") !== "docker") {
					if (!(await runnerInstalledNow(recoveryRunner))) {
						sendJson(res, 400, {
							error: `runner '${recoveryRunner}' is not installed on this host (install it or use sandbox: docker with an image that ships it)`,
						});
						return;
					}
				}
				// The image is only meaningful for a docker sandbox; it's a hook field
				// (a docker tag / name), never a path or a command, so it's taken as
				// an opaque trimmed string.
				const image = typeof body.image === "string" && body.image.trim() !== "" ? body.image.trim() : undefined;
				let dockerMounts: string[] | undefined;
				if (body.dockerMounts !== undefined) {
					try {
						dockerMounts = parseDockerMountsInput(body.dockerMounts);
					} catch (err) {
						const message = err instanceof DockerMountError ? err.message : "invalid dockerMounts";
						sendJson(res, 400, { error: message });
						return;
					}
				}
				// Optional: seed the new workflow with a template's steps (same order,
				// same judge config), leaving the template itself untouched — a
				// template's name/tags never carry over, only its steps.
				let template: Template | null = null;
				if (typeof body.templateId === "string" && body.templateId !== "") {
					template = getTemplate(body.templateId);
					if (!template) {
						sendJson(res, 404, { error: "unknown_template" });
						return;
					}
					if (!catalogCopyUsable(template)) {
						rejectUnusableServerResource(res, template.id);
						return;
					}
					const blockedRef = firstUnusableTemplateRef(template.tcpSelections, template.resourceSelections);
					if (blockedRef) {
						rejectUnusableServerResource(res, blockedRef);
						return;
					}
				}
				if (model) {
					const rejection = modelRejection(runner ?? "claude", model);
					if (rejection) {
						sendJson(res, 400, { error: rejection });
						return;
					}
				}
				// The Failure recovery runs with its own agent when it names one, else with the workflow's (B5): its model and
				// its effort are checked against that agent.
				const effectiveRecovery = recoveryRunner ?? runner ?? "claude";
				if (recoveryModel) {
					const rejection = modelRejection(effectiveRecovery, recoveryModel);
					if (rejection) {
						sendJson(res, 400, { error: `recoveryModel: ${rejection}` });
						return;
					}
				}
				for (const [field, level] of [
					["effort", effort],
					["recoveryEffort", recoveryEffort],
				] as const) {
					const problem = effortProblem(field === "recoveryEffort" ? effectiveRecovery : (runner ?? "claude"), level, field);
					if (problem) {
						sendJson(res, 400, { error: problem });
						return;
					}
				}
				try {
					// A standalone step of the template that asks for more than this workflow
					// will have. The same confirmation as the workflow's own bypass mode.
					const consent = { acceptBypassRisk: body.acceptBypassRisk === true };
					if (template) {
						await assertStepsCanBeAdded(
							template.steps,
							{ runner: effectiveRunner, permissionMode: permissionMode ?? null, sandbox: sandbox ?? "host" },
							consent,
						);
					}
					const workflow = createWorkflow(name, {
						workdir,
						permissionMode,
						...(model ? { model } : {}),
						runner,
						sandbox,
						image,
						...(dockerMounts !== undefined ? { dockerMounts } : {}),
						conversationContext,
						adoptedSessionId,
						...(recoveryRunner ? { recoveryRunner } : {}),
						...(recoveryModel ? { recoveryModel } : {}),
						...(effort ? { effort } : {}),
						...(recoveryEffort ? { recoveryEffort } : {}),
						...(milestoneId ? { milestoneId } : {}),
					});
					if (template) {
						for (const step of template.steps) {
							addStep(workflow.id, step.description, { ...templateStepOptions(step), ...consent });
						}
						if (template.tcpSelections.length > 0) applyTemplateTcpsToWorkflow(workflow.id, template.tcpSelections);
						if (template.resourceSelections.length > 0)
							applyTemplateResourcesToWorkflow(workflow.id, template.resourceSelections);
					}
					log(`workflow '${workflow.name}' (${workflow.id}) created — agent '${workflow.agentName}'`);
					sendJson(res, 200, { workflow: publicWorkflow(workflow) });
				} catch (err) {
					sendWorkflowError(res, err);
				}
			});
			return;
		}
	}

	const workflowId = parts[2];

	if (workflowId && !parts[3] && req.method === "GET") {
		expireStale(cfg, log);
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		sendJson(res, 200, { workflow: publicWorkflow(workflow), steps: listSteps(workflowId).map((s) => publicStep(s, cfg)) });
		return;
	}

	if (workflowId && !parts[3] && req.method === "DELETE") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		try {
			removeWorkflow(workflowId);
			log(`workflow ${workflowId} deleted`);
			sendJson(res, 200, { ok: true });
		} catch (err) {
			sendWorkflowError(res, err);
		}
		return;
	}

	// --- /api/workflows/:id/milestone ---
	//
	// Puts the workflow in a Targets milestone ({ milestoneId, order? }) or takes
	// it out ({ milestoneId: null }). Either Targets or workflow management may
	// do it. A Target's planner cannot be in a milestone (409 workflow_is_planner).

	if (workflowId && parts[3] === "milestone" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.targets.manage", "client.workflows.manage")) return;
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			if (!("milestoneId" in body) || (body.milestoneId !== null && typeof body.milestoneId !== "string")) {
				sendJson(res, 400, {
					error: "invalid_target",
					errors: [{ field: "milestoneId", message: "is required (a milestone id, or null to unlink)" }],
				});
				return;
			}
			try {
				const milestoneId = body.milestoneId === "" ? null : (body.milestoneId as string | null);
				setWorkflowMilestone(workflowId, milestoneId, body.order);
				// workflow.updated carries target_id/milestone_id (docs/targets.md, "Reporting").
				reportWorkflowMeta(workflowId);
				const workflow = getWorkflow(workflowId);
				if (!workflow) {
					sendJson(res, 404, { error: "unknown_workflow" });
					return;
				}
				log(`workflow ${workflowId} ${milestoneId ? `linked to milestone ${milestoneId}` : "unlinked from its milestone"}`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendTargetError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/clone ---
	//
	// Copies the workflow's DEFINITION — every step in order, the conversation
	// context, the pinned images, the runtime its agent runs under — into a new
	// workflow with an agent and hook of its own. Nothing a run produced comes
	// across: the clone is `draft` with every step `pending`, because
	// `cloneWorkflow` builds it through `createWorkflow`/`addStep` rather than
	// duplicating rows. The original is untouched.
	//
	// The body is optional and carries the same runtime fields as POST
	// /api/workflows, because the UI's clone dialog IS the new-workflow form:
	// name, workdir, runner, sandbox, image and permission mode may all be
	// changed on the way out. A field left out of the body is inherited from the
	// source; sent empty it means "the default" (see `CloneOverrides`). An empty
	// body clones as-is, which is what `POST .../clone` with no body has always
	// done. Steps and context are not settable here — copying them is the point.

	if (workflowId && parts[3] === "clone" && !parts[4] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.create")) {
			return;
		}
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
			const overrides = await parseCloneOverrides(body, res);
			if (!overrides) return; // already answered with the reason
			// An explicit model must be enabled for the runner the clone will have.
			// An inherited one is not re-checked: Settings may have disabled it since,
			// and the source already runs with it.
			if (overrides.model) {
				const sourceHarness = hookRuntime(getWorkflow(workflowId)!.hookUrl).harness;
				const sourceRunner = PUBLISHABLE_RUNNERS.includes(sourceHarness as PublishableRunner) ? sourceHarness : "claude";
				const rejection = modelRejection(overrides.runner ?? sourceRunner ?? "claude", overrides.model);
				if (rejection) {
					sendJson(res, 400, { error: rejection });
					return;
				}
			}
			// The clone's runner as cloneWorkflow resolves it, and the agent its Failure recovery runs with (B5): the clone's
			// own when it names one, else the clone's agent. The recovery's model and effort are checked against that agent.
			const cloneSource = getWorkflow(workflowId)!;
			const cloneSourceHarness = hookRuntime(cloneSource.hookUrl).harness;
			const cloneSourceRunner = PUBLISHABLE_RUNNERS.includes(cloneSourceHarness as PublishableRunner) ? (cloneSourceHarness as string) : "claude";
			const cloneRunnerOf = overrides.runner === undefined ? cloneSourceRunner : (overrides.runner ?? "claude");
			const cloneRecoveryAgent = (overrides.recoveryRunner === undefined ? cloneSource.recoveryRunner : overrides.recoveryRunner) ?? cloneRunnerOf;
			if (overrides.recoveryModel) {
				const rejection = modelRejection(cloneRecoveryAgent, overrides.recoveryModel);
				if (rejection) {
					sendJson(res, 400, { error: `recoveryModel: ${rejection}` });
					return;
				}
			}
			// An explicit level must be one of the clone's runner's. An inherited one
			// only comes across while the agent is the same (cloneWorkflow). The
			// clone's runner as cloneWorkflow resolves it: absent = the source's,
			// empty (null) = the default agent, Claude.
			for (const field of ["effort", "recoveryEffort"] as const) {
				if (!overrides[field]) continue;
				const sourceHarness = hookRuntime(getWorkflow(workflowId)!.hookUrl).harness;
				const sourceRunner = PUBLISHABLE_RUNNERS.includes(sourceHarness as PublishableRunner) ? sourceHarness : "claude";
				const cloneRunner = overrides.runner === undefined ? sourceRunner : (overrides.runner ?? "claude");
				const problem = effortProblem(field === "recoveryEffort" ? cloneRecoveryAgent : cloneRunner, overrides[field], field);
				if (problem) {
					sendJson(res, 400, { error: problem });
					return;
				}
			}
			// The clone's Failure recovery agent, when the clone names one, is checked the way the create route checks it (B5): on
			// the host it must be installed, and a copilot one in docker needs its token. An inherited one was already here.
			if (overrides.recoveryRunner && overrides.recoveryRunner !== cloneRunnerOf) {
				const cloneSandbox = overrides.sandbox === undefined ? (hookRuntime(cloneSource.hookUrl).sandbox ? "docker" : "host") : (overrides.sandbox ?? "host");
				if (cloneSandbox !== "docker" && !(await runnerInstalledNow(overrides.recoveryRunner))) {
					sendJson(res, 400, {
						error: `runner '${overrides.recoveryRunner}' is not installed on this host (install it or use sandbox: docker with an image that ships it)`,
					});
					return;
				}
				const recoveryTokenProblem = sandboxTokenProblem(overrides.recoveryRunner, cloneSandbox);
				if (recoveryTokenProblem) {
					sendTokenRequired(res, recoveryTokenProblem);
					return;
				}
			}
			try {
				const clone = cloneWorkflow(workflowId, overrides, { acceptBypassRisk: body.acceptBypassRisk === true });
				log(`workflow ${workflowId} cloned as '${clone.name}' (${clone.id}) — agent '${clone.agentName}'`);
				sendJson(res, 200, {
					workflow: publicWorkflow(clone),
					steps: listSteps(clone.id).map((s) => publicStep(s, cfg)),
				});
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/name ---
	//
	// Renames the workflow. The label only: its agent, hook URL and `.md` path
	// keep the slug they were created with (see `renameWorkflow`), so this is safe
	// at any status, including mid-run.

	if (workflowId && parts[3] === "name" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const name = typeof body.name === "string" ? body.name : "";
			try {
				const workflow = renameWorkflow(workflowId, name);
				log(`workflow ${workflowId} renamed to '${workflow.name}'`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/agent ---
	//
	// Changes the agent of an existing workflow (contract B1): the CLI its steps run with, with its model and its
	// effort, and the Failure recovery's model and effort (B5). Written at rest at once (`applied: true`); with work
	// in flight it is stored (`applied: false`, the workflow's `agentChange`) and applied when that work has ended,
	// before anything else is launched. The same permission as the model route. A DELETE cancels the pending change.

	if (workflowId && parts[3] === "agent" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const existing = getWorkflow(workflowId);
		if (!existing) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
			const parsed = agentChangeInputOf(body, existing.recoveryRunner !== null);
			if (typeof parsed === "string") {
				sendJson(res, 400, { error: parsed });
				return;
			}
			const runs = hookRuntime(existing.hookUrl).harness;
			if (parsed.runner === runs) {
				sendJson(res, 400, {
					error: `the workflow already runs ${runs}: change its model and effort with their own controls`,
				});
				return;
			}
			const sandbox: PublishableSandbox = hookRuntime(existing.hookUrl).sandbox ? "docker" : "host";
			const problem = await agentChangeProblem(parsed, sandbox);
			if (problem) {
				if ("token" in problem) sendTokenRequired(res, problem.token);
				else sendJson(res, 400, { error: problem.error });
				return;
			}
			try {
				const answer = requestWorkflowAgent(workflowId, parsed, log, cfg);
				sendJson(res, 200, { workflow: publicWorkflow(answer.workflow), applied: answer.applied });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- DELETE /api/workflows/:id/agent ---
	//
	// Cancels the pending agent change: nothing of the workflow changes. 409 `no_agent_change` when none is pending.

	if (workflowId && parts[3] === "agent" && !parts[4] && req.method === "DELETE") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		try {
			const workflow = cancelWorkflowAgent(workflowId, log);
			sendJson(res, 200, { workflow: publicWorkflow(workflow) });
		} catch (err) {
			sendWorkflowError(res, err);
		}
		return;
	}

	// --- /api/workflows/:id/model ---
	//
	// Changes the model on an existing workflow's hook; the runner stays fixed.
	// Applies from the next spawn. The id must be enabled for the workflow's
	// runner, EXCEPT the one it already has: Settings disabling an id never
	// strips it from a workflow, and re-saving it must not fail.

	if (workflowId && parts[3] === "model" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const existing = getWorkflow(workflowId);
		if (!existing) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
				sendJson(res, 400, { error: "invalid model (expected a model id string, or empty for the CLI default)" });
				return;
			}
			const model = typeof body.model === "string" ? body.model.trim() : "";
			const runtime = hookRuntime(existing.hookUrl);
			if (model !== "") {
				if (!validModelId(model)) {
					sendJson(res, 400, { error: "invalid model id" });
					return;
				}
				const runner = PUBLISHABLE_RUNNERS.includes(runtime.harness as PublishableRunner) ? (runtime.harness as string) : "claude";
				const rejection = model === runtime.model ? null : modelRejection(runner, model);
				if (rejection) {
					sendJson(res, 400, { error: rejection });
					return;
				}
			}
			try {
				const workflow = updateWorkflowModel(workflowId, model === "" ? null : model);
				log(`workflow ${workflowId} model set to ${model === "" ? "CLI default" : model}`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/recovery-model ---
	//
	// Sets (or clears with null / "") the model the workflow's Failure recovery
	// runs with, and creates or refreshes its `<agentName>-recovery` awb hook (a
	// copy of the workflow's hook with that model). Same validation as the
	// workflow model: the id must be enabled for the runner, except the one it
	// already has.

	if (workflowId && parts[3] === "recovery-model" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const existing = getWorkflow(workflowId);
		if (!existing) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const raw = "recoveryModel" in body ? body.recoveryModel : body.model;
			if (raw !== undefined && raw !== null && typeof raw !== "string") {
				sendJson(res, 400, { error: "invalid recoveryModel (expected a model id string, or null/empty for the CLI default)" });
				return;
			}
			const model = typeof raw === "string" ? raw.trim() : "";
			if (model !== "") {
				if (!validModelId(model)) {
					sendJson(res, 400, { error: "invalid model id" });
					return;
				}
				// The model is checked against the agent the recovery runs with (B5): its own, or the workflow's.
				const recoveryAgent = effectiveRecoveryRunner(existing);
				const runner = PUBLISHABLE_RUNNERS.includes(recoveryAgent as PublishableRunner) ? (recoveryAgent as string) : "claude";
				const rejection = model === existing.recoveryModel ? null : modelRejection(runner, model);
				if (rejection) {
					sendJson(res, 400, { error: rejection });
					return;
				}
			}
			try {
				const workflow = updateWorkflowRecoveryModel(workflowId, model === "" ? null : model);
				log(`workflow ${workflowId} recovery model set to ${model === "" ? "CLI default" : model}`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/effort ---
	//
	// Sets (or clears with null / "") the reasoning effort on an existing
	// workflow's hook, next to its model. Same permission and same answers as the
	// model route: applies from the next spawn on, so it is refused while a step
	// runs or is queued, and never touches a run in flight. The level must be one
	// of the workflow's runner's (effort.ts); Cursor and free-code have none, and
	// the answer says that their effort goes in the model id.

	if (workflowId && parts[3] === "effort" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const existing = getWorkflow(workflowId);
		if (!existing) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const runtime = hookRuntime(existing.hookUrl);
			const runner = PUBLISHABLE_RUNNERS.includes(runtime.harness as PublishableRunner) ? (runtime.harness as string) : "claude";
			const problem = effortProblem(runner, body.effort, "effort");
			if (problem) {
				sendJson(res, 400, { error: problem });
				return;
			}
			const effort = normalizeEffort(body.effort);
			try {
				const workflow = updateWorkflowEffort(workflowId, effort);
				log(`workflow ${workflowId} effort set to ${effort ?? "CLI default"}`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/recovery-agent ---
	//
	// Sets the agent the workflow's Failure recovery runs with (contract B5): its CLI, its model and its effort, in one
	// write of its recovery hook. A null or empty runner is the workflow's own agent. Checked as the create route checks
	// them, against the recovery's agent (see recoveryAgentProblem). Refused while a recovery runs, which is not touched.
	// Same permission as the other recovery routes (client.workflows.manage).

	if (workflowId && parts[3] === "recovery-agent" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const existing = getWorkflow(workflowId);
		if (!existing) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
			const parsed = recoveryAgentInputOf(body);
			if (typeof parsed === "string") {
				sendJson(res, 400, { error: parsed });
				return;
			}
			const sandbox: PublishableSandbox = hookRuntime(existing.hookUrl).sandbox ? "docker" : "host";
			const problem = await recoveryAgentProblem(parsed, sandbox, hookRuntime(existing.hookUrl).harness);
			if (problem) {
				if ("token" in problem) sendTokenRequired(res, problem.token);
				else sendJson(res, 400, { error: problem.error });
				return;
			}
			try {
				const workflow = updateWorkflowRecoveryAgent(workflowId, {
					runner: parsed.runner,
					model: parsed.model,
					effort: normalizeEffort(parsed.effortRaw),
				});
				log(`workflow ${workflowId} recovery agent set to ${parsed.runner ?? "the workflow's agent"}`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/recovery-effort ---
	//
	// Sets (or clears with null / "") the reasoning effort the workflow's Failure
	// recovery runs with, and creates or refreshes its `<agentName>-recovery` awb
	// hook with it. Same permission and same answers as the recovery-model route.
	// Null is the CLI's default and never the workflow's own effort: recovery
	// does not inherit it.

	if (workflowId && parts[3] === "recovery-effort" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const existing = getWorkflow(workflowId);
		if (!existing) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			// The level is checked against the agent the recovery runs with (B5): its own, or the workflow's.
			const recoveryAgent = effectiveRecoveryRunner(existing);
			const runner = PUBLISHABLE_RUNNERS.includes(recoveryAgent as PublishableRunner) ? (recoveryAgent as string) : "claude";
			const problem = effortProblem(runner, body.recoveryEffort, "recoveryEffort");
			if (problem) {
				sendJson(res, 400, { error: problem });
				return;
			}
			const effort = normalizeEffort(body.recoveryEffort);
			try {
				const workflow = updateWorkflowRecoveryEffort(workflowId, effort);
				log(`workflow ${workflowId} recovery effort set to ${effort ?? "CLI default"}`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/recoveries (Failure recovery history) ---

	if (workflowId && parts[3] === "recoveries" && !parts[4] && req.method === "GET") {
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		sendJson(res, 200, { recoveries: listRecoveries(workflowId).map(publicRecovery) });
		return;
	}

	// --- /api/workflows/:id/quota-wait/recheck (usage protection, contract row G4) ---
	//
	// Reads the deferred launch's quota again with refresh and evaluates every
	// applicable window: still blocked, the wait is updated and kept; otherwise
	// the deferred operation is resumed, exactly once (workflow.ts
	// `recheckQuotaWait`). A wait the operator paused is only re-read: Resume
	// launches it. Same permission as Resume.

	if (workflowId && parts[3] === "quota-wait" && parts[4] === "recheck" && !parts[5] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		if (!getActiveQuotaWait(workflowId)) {
			sendJson(res, 409, { error: "no_quota_wait" });
			return;
		}
		void recheckQuotaWait(workflowId, cfg, log, "api")
			.then((result) => sendJson(res, 200, { resumed: result.resumed, quotaWait: result.quotaWait }))
			.catch((err: unknown) => sendWorkflowError(res, err));
		return;
	}

	// --- /api/workflows/:id/recovery/abort (stop a running recovery; it settles as gave up) ---

	if (workflowId && parts[3] === "recovery" && parts[4] === "abort" && !parts[5] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		void abortRecovery(workflowId, log)
			.then((workflow) => sendJson(res, 200, { workflow: publicWorkflow(workflow) }))
			.catch((err: unknown) => sendWorkflowError(res, err));
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/reopen ---
	//
	// Puts a failed step back to pending with its retries reset (retryCount 0),
	// keeping its recovery count. Unlike forcing the status to pending, the step
	// gets its whole retry budget back.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "reopen" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.edit")) {
			return;
		}
		try {
			const step = reopenStep(workflowId, parts[4], log);
			sendJson(res, 200, { step: publicStep(step, cfg), workflow: publicWorkflow(getWorkflow(workflowId) as Workflow) });
		} catch (err) {
			sendWorkflowError(res, err);
		}
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/retry-agent ---
	//
	// Retries a failed step with another agent (contract B4; the header documents the answers). The values are checked as
	// the agent route checks them (`agentChangeInputOf`, `agentChangeProblem`), before anything changes.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "retry-agent" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.edit")) {
			return;
		}
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		const stepId = parts[4];
		readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
			const scope = body.scope;
			if (scope !== "step" && scope !== "workflow") {
				sendJson(res, 400, { error: 'invalid scope (allowed: "step", "workflow")' });
				return;
			}
			if (scope === "workflow" && !requirePermission(cfg, req, res, "client.workflows.manage")) {
				return;
			}
			const parsed = agentChangeInputOf(body);
			if (typeof parsed === "string") {
				sendJson(res, 400, { error: parsed });
				return;
			}
			const existing = getWorkflow(workflowId);
			const step = getStep(stepId);
			if (!existing || !step || step.workflowId !== workflowId) {
				sendJson(res, 404, { error: "unknown_step" });
				return;
			}
			const sandbox: PublishableSandbox = hookRuntime(existing.hookUrl).sandbox ? "docker" : "host";
			const problem = await agentChangeProblem(parsed, sandbox);
			if (problem) {
				if ("token" in problem) sendTokenRequired(res, problem.token);
				else sendJson(res, 400, { error: problem.error });
				return;
			}
			try {
				const answer = await retryStepWithAgent(workflowId, stepId, scope, parsed, cfg, log);
				log(`workflow ${workflowId} step ${stepId} retried with ${parsed.runner} (scope ${scope})`);
				sendJson(res, 200, { step: publicStep(answer.step, cfg), workflow: publicWorkflow(answer.workflow), applied: answer.applied });
			} catch (err) {
				sendRunError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/docker-mounts ---

	if (workflowId && parts[3] === "docker-mounts" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			try {
				const mounts = parseDockerMountsInput(body.mounts ?? []);
				const workflow = updateWorkflowDockerMounts(workflowId, mounts);
				log(`workflow ${workflowId} docker mounts updated (${mounts.length} extra path(s))`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				if (err instanceof DockerMountError) {
					sendJson(res, 400, { error: err.message });
					return;
				}
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/context ---
	//
	// Edits a workflow's conversation context — the preamble injected before
	// the first step of a fresh conversation (see runner.ts). The context is
	// editable only BEFORE it's been injected: once `context_injected` is true
	// the agent is already operating under it, so editing is rejected (the UI
	// locks the field and disables Save). To change it, restart the workflow
	// first (restart resets the flag and starts a fresh conversation). Send an
	// empty string to clear it (only while still editable).

	if (workflowId && parts[3] === "tcps" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		if (workflow.contextInjected && listWorkflowTcpSelections(workflowId).length > 0) {
			sendJson(res, 400, { error: "context already injected" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			let selections;
			if ("tcpSelections" in body) {
				if (!Array.isArray(body.tcpSelections)) {
					sendJson(res, 400, { error: "tcpSelections must be an array" });
					return;
				}
				selections = normalizeTcpSelections(body.tcpSelections);
			} else if ("tcpIds" in body) {
				const raw = body.tcpIds;
				if (!Array.isArray(raw)) {
					sendJson(res, 400, { error: "tcpIds must be an array" });
					return;
				}
				selections = raw.map((id) => ({ tcpId: String(id) })).filter((s) => s.tcpId !== "");
			} else {
				sendJson(res, 400, { error: "tcpSelections or tcpIds is required" });
				return;
			}
			const blockedTcp = firstUnusableAddedTcp(workflowId, selections);
			if (blockedTcp) {
				rejectUnusableServerResource(res, blockedTcp);
				return;
			}
			try {
				setWorkflowTcpSelections(workflowId, selections);
				log(`workflow ${workflowId} TCP attachments updated (${selections.length})`);
				sendJson(res, 200, { workflow: publicWorkflow(getWorkflow(workflowId)!) });
			} catch (err) {
				const message = String((err as Error).message ?? err);
				sendJson(res, message.startsWith("unknown_tcp:") ? 404 : 400, { error: message });
			}
		});
		return;
	}

	if (workflowId && parts[3] === "resourcesets" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		// Same lock as TCP: once the context has been injected the agent is already
		// running under whatever was attached, so changing the attachment would
		// describe a conversation that doesn't exist.
		if (workflow.contextInjected) {
			sendJson(res, 400, { error: "context already injected" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			if (!("resourceSelections" in body)) {
				sendJson(res, 400, { error: "resourceSelections is required" });
				return;
			}
			if (!Array.isArray(body.resourceSelections)) {
				sendJson(res, 400, { error: "resourceSelections must be an array" });
				return;
			}
			const selections = normalizeResourceSelections(body.resourceSelections);
			const blockedSet = firstUnusableAddedResourceSet(workflowId, selections);
			if (blockedSet) {
				rejectUnusableServerResource(res, blockedSet);
				return;
			}
			try {
				setWorkflowResourceSelections(workflowId, selections);
				log(`workflow ${workflowId} RCI attachments updated (${selections.length})`);
				sendJson(res, 200, { workflow: publicWorkflow(getWorkflow(workflowId)!) });
			} catch (err) {
				const message = String((err as Error).message ?? err);
				sendJson(res, message.startsWith("unknown_resource_set:") ? 404 : 400, { error: message });
			}
		});
		return;
	}

	if (workflowId && parts[3] === "context" && !parts[4] && (req.method === "PATCH" || req.method === "PUT")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const context = typeof body.conversationContext === "string" ? body.conversationContext : null;
			try {
				const workflow = setConversationContext(workflowId, context);
				log(`workflow ${workflowId} conversation context updated`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/attachments ---
	//
	// Pins an image to one of the three text inputs of this workflow: its
	// conversation context (`field: "context"`, no stepId), or a step's task
	// description / acceptance criteria (`field: "description" | "acceptance"`
	// plus that step's `stepId`).
	//
	// Base64 in a JSON body rather than multipart: every other route here speaks
	// JSON through `readJsonBody`, and multipart would mean a parser this server
	// doesn't have. The cost is the 4/3 inflation, which is why this route gets its
	// own body limit instead of `cfg.maxInputBytes` (64 KiB — smaller than any real
	// screenshot). `data` accepts a bare base64 string or a full
	// `data:image/png;base64,...` URL, since that's what the browser's FileReader
	// hands back.
	if (workflowId && parts[3] === "attachments" && !parts[4] && req.method === "POST") {
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, MAX_ATTACHMENT_BODY_BYTES, (body) => {
			const field = String(body.field ?? "");
			if (!ATTACHMENT_FIELDS.includes(field as AttachmentField)) {
				sendJson(res, 400, { error: `invalid field (allowed: ${ATTACHMENT_FIELDS.join(", ")})` });
				return;
			}
			const attachmentPermission =
				field === "context" ? "client.workflows.manage" : "client.workflows.steps.edit";
			if (!requirePermission(cfg, req, res, attachmentPermission)) {
				return;
			}
			const stepId = typeof body.stepId === "string" && body.stepId !== "" ? body.stepId : null;
			if (stepId !== null) {
				// The step must exist AND belong to this workflow — otherwise an
				// attachment could be hung off another workflow's step, where no prompt
				// would ever read it.
				const step = getStep(stepId);
				if (!step || step.workflowId !== workflowId) {
					sendJson(res, 404, { error: "unknown_step" });
					return;
				}
			}
			// Same freeze as editing the context text (see setConversationContext):
			// once the preamble has been injected the agent is already running under
			// it, so a newly attached image would never reach it. Refusing is honest;
			// storing it would look like it worked.
			if (field === "context" && workflow.contextInjected) {
				sendJson(res, 400, { error: "context already injected" });
				return;
			}
			const raw = typeof body.data === "string" ? body.data : "";
			// Tolerate a full data URL, and take the mime from it when the caller
			// didn't send one explicitly.
			const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(raw.trim());
			const base64 = (dataUrl ? dataUrl[2] : raw).replace(/\s+/g, "");
			const mime = typeof body.mime === "string" && body.mime !== "" ? body.mime : (dataUrl?.[1] ?? "");
			if (base64 === "") {
				sendJson(res, 400, { error: "data is required (base64 image bytes)" });
				return;
			}
			let data: Buffer;
			try {
				data = Buffer.from(base64, "base64");
			} catch {
				sendJson(res, 400, { error: "data is not valid base64" });
				return;
			}
			try {
				const attachment = saveAttachment({
					workflowId,
					stepId,
					field: field as AttachmentField,
					filename: typeof body.filename === "string" ? body.filename : "image",
					mime,
					data,
				});
				// An images-only conversation context is a real context (see
				// `contextPreamble`), so pinning the first context image is what brings
				// the context step into existence — the text path can't be the only
				// trigger or that workflow's background would never be delivered.
				if (field === "context") reconcileContextStep(workflowId);
				log(
					`attachment ${attachment.id} (${attachment.mime}, ${attachment.size}B) pinned to ${field}${
						stepId ? ` of step ${stepId}` : ""
					} of workflow ${workflowId} -> ${attachment.path}`,
				);
				sendJson(res, 200, { attachment: publicAttachment(attachment) });
			} catch (err) {
				sendJson(res, err instanceof AttachmentError ? 400 : 500, { error: String((err as Error).message ?? err) });
			}
		});
		return;
	}

	// --- /api/workflows/:id/attachments (list, for a client that wants them all at once) ---

	if (workflowId && parts[3] === "attachments" && !parts[4] && req.method === "GET") {
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		sendJson(res, 200, { attachments: listWorkflowAttachments(workflowId).map(publicAttachment) });
		return;
	}

	// --- /api/workflows/:id/session-info ---
	//
	// Read-only summary (harness, session id, token usage) for the "Open
	// conversation" block — no admin token needed, same as GET
	// /api/workflows/:id, since nothing here mutates state or launches a
	// process on the operator's machine.

	if (workflowId && parts[3] === "session-info" && !parts[4] && req.method === "GET") {
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		// The session the conversation view reads, with the agent it belongs to (B6).
		const { sessionId, runtime } = mainConversationOf(workflow);
		// The UI polls this route, so it's also where a compaction gets noticed
		// without waiting for another step to be dispatched — an operator watching
		// a long-running workflow should see the boundary the moment it lands, not
		// on the next dispatch. `observeCompaction` only writes when the boundary is
		// newer than the stored one, so polling this doesn't write on every poll.
		const observed = observeCompaction(workflow, sessionId, log, runtime.harness);
		sendJson(res, 200, {
			sessionId,
			harness: runtime.harness,
			sandbox: runtime.sandbox?.kind ?? "host",
			image: runtime.sandbox?.image ?? null,
			usage:
				sessionId && canReadTokenUsage(runtime.workdir, sessionId, runtime.harness)
					? readTokenUsage(runtime.workdir ?? "", sessionId, runtime.harness)
					: null,
			lastCompactionAt: observed.lastCompactionAt,
			/** True between observing a boundary and the next dispatch re-stating the conversation context. */
			compactionPending: needsContextReinjection(observed),
		});
		return;
	}

	// --- /api/workflows/:id/open-terminal ---
	//
	// Spawns a terminal emulator on this machine (see terminal.ts), already
	// `cd`'d into the workdir of whichever step ran most recently, running that
	// harness's resume command. That's the shared session for a sequential run,
	// but for an on-demand ▶ run it's that run's own fresh session (which
	// `lastSessionId` never tracks), so we resolve it from the steps rather
	// than only from `lastSessionId`. Only possible once a session id exists: a
	// step still on its first run doesn't have one yet, because awb only
	// reports it in the completion callback. This launches a real OS process on
	// the operator's desktop, so it's admin-gated like every other mutating
	// action even though nothing in the DB changes.

	if (workflowId && parts[3] === "open-terminal" && !parts[4] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		// The session the terminal resumes, with the agent it belongs to (B6): its CLI resumes it.
		const { sessionId, runtime } = mainConversationOf(workflow);
		if (!sessionId) {
			sendJson(res, 400, { error: "no_session_yet" });
			return;
		}
		if (!runtime.workdir) {
			sendJson(res, 400, { error: "unknown_workdir" });
			return;
		}
		// The sandbox is carried into the resume command: a workflow whose steps
		// ran in a container has its session inside that container's view of the
		// world, so the terminal has to enter the same one.
		const resumeCommand = harnessResumeCommand(runtime.harness, sessionId, runtime.sandbox, runtime.workdir);
		if (!resumeCommand) {
			sendJson(res, 400, { error: "unknown_harness" });
			return;
		}
		const workdir = runtime.workdir;
		(async () => {
			try {
				await openResumeTerminal(workdir, resumeCommand, harnessResumeEnv(runtime.harness), harnessResumeSecretEnv(runtime.harness, runtime.sandbox));
				sendJson(res, 200, { ok: true, sessionId, workdir });
			} catch (err) {
				sendJson(res, 500, { error: String((err as Error).message ?? err) });
			}
		})();
		return;
	}

	// --- /api/workflows/:id/steps ---

	if (workflowId && parts[3] === "steps" && !parts[4] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.add")) {
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
			const description = typeof body.description === "string" ? body.description : "";
			// `afterStepId` inserts the new step directly after that one instead of
			// appending it at the end — the "add a step after the one I'm reviewing"
			// path, so the fix runs next rather than last. Omitted = append, which is
			// what every other caller does.
			const afterStepId = typeof body.afterStepId === "string" && body.afterStepId !== "" ? body.afterStepId : null;
			try {
				const options = { ...readStepConfig(body), ...readKindFields(body), afterStepId };
				await checkStandaloneSettings(workflowId, options);
				const step = addStep(workflowId, description, options);
				sendJson(res, 200, { step: publicStep(step, cfg) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/steps/from-template (append a template's steps to an existing workflow) ---

	if (workflowId && parts[3] === "steps" && parts[4] === "from-template" && !parts[5] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.add")) {
			return;
		}
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
			const templateId = typeof body.templateId === "string" ? body.templateId : "";
			const template = getTemplate(templateId);
			if (!template) {
				sendJson(res, 404, { error: "unknown_template" });
				return;
			}
			if (!catalogCopyUsable(template)) {
				rejectUnusableServerResource(res, template.id);
				return;
			}
			const blockedRef = firstUnusableTemplateRef(template.tcpSelections, template.resourceSelections);
			if (blockedRef) {
				rejectUnusableServerResource(res, blockedRef);
				return;
			}
			try {
				// Checked before the first step is added: a template whose pipeline is
				// gone, or whose standalone step may not run here, fails the seed whole,
				// rather than part-way through it.
				const consent = { acceptBypassRisk: body.acceptBypassRisk === true };
				await assertStepsCanBeAdded(template.steps, inheritedRuntime(workflow), consent);
				// Every template step is appended, every time. Repeating a template is a
				// normal thing to want — the same review-and-fix checklist run for a
				// second round, a deploy template applied per environment — and a step
				// dropped because its wording matched one already in the list left the
				// workflow quietly missing work the operator asked for.
				let added = 0;
				for (const step of template.steps) {
					addStep(workflowId, step.description, { ...templateStepOptions(step), ...consent });
					added++;
				}
				if (template.tcpSelections.length > 0) applyTemplateTcpsToWorkflow(workflowId, template.tcpSelections);
				if (template.resourceSelections.length > 0) applyTemplateResourcesToWorkflow(workflowId, template.resourceSelections);
				sendJson(res, 200, {
					workflow: publicWorkflow(getWorkflow(workflowId) as Workflow),
					steps: listSteps(workflowId).map((s) => publicStep(s, cfg)),
					added,
				});
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "notes" && parts[6] && req.method === "PATCH") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.edit")) {
			return;
		}
		const stepId = parts[4];
		const noteId = parts[6];
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const content = typeof body.content === "string" ? body.content : "";
			const theme = "theme" in body ? normalizeStepNoteTheme(body.theme) : undefined;
			try {
				const note = editStepNote(workflowId, stepId, noteId, content, theme);
				sendJson(res, 200, { note });
			} catch (err) {
				sendJson(res, err instanceof StepNoteError ? 400 : 500, { error: String((err as Error).message ?? err) });
			}
		});
		return;
	}

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "notes" && parts[6] && req.method === "DELETE") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.edit")) {
			return;
		}
		const stepId = parts[4];
		const noteId = parts[6];
		try {
			removeStepNote(workflowId, stepId, noteId);
			sendJson(res, 200, { ok: true });
		} catch (err) {
			sendJson(res, err instanceof StepNoteError ? 400 : 500, { error: String((err as Error).message ?? err) });
		}
		return;
	}

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "notes" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.edit")) {
			return;
		}
		const stepId = parts[4];
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const content = typeof body.content === "string" ? body.content : "";
			const theme = normalizeStepNoteTheme(body.theme);
			// Missing means operator; anything that is not one of the two sources is refused.
			const source = normalizeStepNoteSource(body.source === undefined ? "operator" : body.source);
			if (source === null) {
				sendJson(res, 400, { error: "invalid_source" });
				return;
			}
			try {
				const note = addStepNote(workflowId, stepId, content, theme, source);
				sendJson(res, 200, { note });
			} catch (err) {
				sendJson(res, err instanceof StepNoteError ? 400 : 500, { error: String((err as Error).message ?? err) });
			}
		});
		return;
	}

	if (workflowId && parts[3] === "steps" && parts[4] && req.method === "PATCH") {
		if (!requirePermission(cfg, req, res, "client.workflows.steps.edit")) {
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, async (body) => {
			const description = typeof body.description === "string" ? body.description : "";
			try {
				const options = { ...readStepConfig(body), ...readKindFields(body) };
				await checkStandaloneSettings(workflowId, options, parts[4]);
				const step = editStep(workflowId, parts[4], description, options);
				sendJson(res, 200, { step: publicStep(step, cfg) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	if (workflowId && parts[3] === "steps" && parts[4] && req.method === "DELETE") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		try {
			removeStep(workflowId, parts[4]);
			sendJson(res, 200, { ok: true });
		} catch (err) {
			sendWorkflowError(res, err);
		}
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/run (run this step now, outside the sequential order) ---

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "run" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		const stepId = parts[4];
		(async () => {
			try {
				await runStep(workflowId, stepId, cfg, log);
				const step = getStep(stepId);
				if (!step) {
					sendJson(res, 404, { error: "unknown_step" });
					return;
				}
				sendJson(res, 200, { step: publicStep(step, cfg) });
			} catch (err) {
				sendRunError(res, err);
			}
		})();
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/continue (release a step held by its manual review) ---
	//
	// The "Continue" button on a step sitting in `waiting`: its work finished and
	// its judge (if any) accepted it, but the step carries the Manual review gate,
	// so the engine stopped there. This is the only way past it — the step goes
	// `done` and the workflow resumes (next step dispatched, or `completed`).
	// Admin-gated like every other mutating action. Async because releasing the
	// gate advances the workflow, which dispatches the next step.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "continue" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		(async () => {
			try {
				const step = await continueStep(workflowId, parts[4], cfg, log);
				log(`workflow ${workflowId} step ${parts[4]} continued past its manual review`);
				sendJson(res, 200, { step: publicStep(step, cfg) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		})();
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/abort (abort a stuck step, or reject a held one) ---
	//
	// For a step whose dispatch never called back (a hung exec or judge) or
	// that's still queued on the workdir lock, this force-fails it so the
	// operator can re-run it via ▶ without restarting the whole workflow.
	// Preserves the step's session id, and kills the spawned process on the
	// broker (so an orphaned agent stops holding the workdir `flock`).
	//
	// On a step `waiting` at its manual-review gate the same route means the
	// other half of that decision: Continue approves the result, Abort refuses it
	// and stops the workflow (see `abortStep`). One route because it's one button
	// on the step, and because which of the two applies is a fact about the
	// step's status, not something the caller should have to know.
	// Admin-gated (mutating). Async because the broker kill is a network call.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "abort" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		(async () => {
			try {
				const { workflow, abort } = await abortStep(workflowId, parts[4], log);
				log(`workflow ${workflowId} step ${parts[4]} aborted`);
				sendJson(res, 200, { workflow: publicWorkflow(workflow), abort });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		})();
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/fail-attempt (an on-success agent fails its own run) ---
	//
	// A command step's on-success agent checks the pipeline's result (a QA run,
	// say) and finds it must not pass. Abort and a manual "failed" are operator
	// decisions and never start Failure recovery; this is the step's own verdict.
	// The agent calls it, then ends its turn; the attempt then settles as a failed
	// run (re-run while retries last, then recovery or a failed workflow).
	// Only valid while that agent runs. Admin-gated (mutating).

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "fail-attempt" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			try {
				const reason = typeof body.reason === "string" ? body.reason : "";
				const step = requestCommandAttemptFailure(workflowId, parts[4], reason);
				log(`workflow ${workflowId} step ${parts[4]}: on-success agent failed the attempt`);
				sendJson(res, 200, { ok: true, stepId: step.id, settles: "when the on-success agent's turn ends" });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/open-terminal (talk to THIS step's agent) ---
	//
	// The workflow-level "Open conversation" resumes whichever session ran most
	// recently. That's the right answer from the header, and the wrong one from a
	// step held at its manual-review gate: the operator is looking at one step's
	// result and wants to talk to the agent about THAT — and by the time they
	// press it, another step may well have produced a newer session. So this
	// resolves the session from the step itself and is otherwise identical to the
	// workflow route (same runtime, same sandbox, same resume command). A step
	// that never reported a session (never run, or still on its first dispatch —
	// awb only reports one in the completion callback) answers `no_session_yet`.
	// Admin-gated: it launches a real process on the operator's desktop.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "open-terminal" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		const step = getStep(parts[4]);
		if (!step || step.workflowId !== workflowId) {
			sendJson(res, 404, { error: "unknown_step" });
			return;
		}
		if (!step.sessionId) {
			sendJson(res, 400, { error: "no_session_yet" });
			return;
		}
		// The hook this step runs on: its own, for a standalone step.
		// The agent the step's session belongs to (B6): its CLI reads and resumes it.
		const runtime = conversationRuntimeOf(step, workflow);
		if (!runtime.workdir) {
			sendJson(res, 400, { error: "unknown_workdir" });
			return;
		}
		const resumeCommand = harnessResumeCommand(runtime.harness, step.sessionId, runtime.sandbox, runtime.workdir);
		if (!resumeCommand) {
			sendJson(res, 400, { error: "unknown_harness" });
			return;
		}
		const workdir = runtime.workdir;
		const sessionId = step.sessionId;
		(async () => {
			try {
				await openResumeTerminal(workdir, resumeCommand, harnessResumeEnv(runtime.harness), harnessResumeSecretEnv(runtime.harness, runtime.sandbox));
				sendJson(res, 200, { ok: true, sessionId, workdir });
			} catch (err) {
				sendJson(res, 500, { error: String((err as Error).message ?? err) });
			}
		})();
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/conversation (read THIS step's conversation) ---
	//
	// What the route above opens, without opening it: the step's session, the
	// agent it belongs to, what it has used, its text, and the command that would
	// resume it. The workflow's `session-info` answers for the main conversation
	// only, so for a standalone step, which runs in a session of its own, this is
	// the one place to look. A step with no session yet answers with `sessionId`
	// and `preview` null. Admin-gated although it only reads: like
	// /api/conversations, it returns the content of a conversation.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "conversation" && !parts[6] && req.method === "GET") {
		if (!isAdmin(cfg, req.headers)) {
			sendJson(res, 401, { error: "unauthorized" });
			return;
		}
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		const step = getStep(parts[4]);
		if (!step || step.workflowId !== workflowId) {
			sendJson(res, 404, { error: "unknown_step" });
			return;
		}
		// The agent the step's session belongs to (B6): its CLI reads and resumes it.
		const runtime = conversationRuntimeOf(step, workflow);
		const sessionId = step.sessionId;
		const file = sessionId ? sessionTranscriptFile(runtime.workdir, sessionId, runtime.harness) : null;
		sendJson(res, 200, {
			sessionId,
			harness: runtime.harness,
			model: runtime.model,
			workdir: runtime.workdir,
			sandbox: runtime.sandbox?.kind ?? "host",
			image: runtime.sandbox?.image ?? null,
			usage:
				sessionId && canReadTokenUsage(runtime.workdir, sessionId, runtime.harness)
					? readTokenUsage(runtime.workdir ?? "", sessionId, runtime.harness)
					: null,
			preview:
				sessionId && file && fs.existsSync(file)
					? readConversationPreview(
							{
								runner: (runtime.harness ?? "claude") as PublishableRunner,
								sessionId,
								path: file,
								workdir: runtime.workdir,
								title: "",
								updatedAt: "",
								sizeBytes: 0,
							},
							// All of it: the note a shortened preview starts with is about
							// picking the conversation of a new workflow.
							Number.MAX_SAFE_INTEGER,
						)
					: null,
			resumeCommand: harnessResumeCommand(runtime.harness, sessionId, runtime.sandbox, runtime.workdir),
		});
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/status (force a step's status by hand) ---
	//
	// The correction path for a step the engine got wrong: the agent did the work
	// but the run was cut short or its callback never landed, so the step reads
	// `failed`. Body: {"status": "done" | "failed" | "pending"}. Never dispatches
	// anything — see the manual-override block in workflow.ts for the full
	// semantics. Synchronous: it's a DB write plus the .md rewrite.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "status" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const stepId = parts[4];
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const status = String(body.status ?? "") as OverridableStepStatus;
			if (!OVERRIDABLE_STEP_STATUSES.includes(status)) {
				sendJson(res, 400, { error: `status must be one of: ${OVERRIDABLE_STEP_STATUSES.join(", ")}` });
				return;
			}
			try {
				const step = forceStepStatus(workflowId, stepId, status, log);
				sendJson(res, 200, { step: publicStep(step, cfg) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/steps/:stepId/move (reorder a step by one place) ---
	//
	// Body: {"direction": "up" | "down"}. Swaps the step with its neighbouring
	// task step, so a step no longer has to live where it was created. Only
	// pending steps move, and only past other pending ones — see `moveStep` in
	// workflow.ts. Returns the whole step list, because a swap changes two rows
	// and the UI renders them by order.

	if (workflowId && parts[3] === "steps" && parts[4] && parts[5] === "move" && !parts[6] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		const stepId = parts[4];
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const direction = String(body.direction ?? "");
			if (direction !== "up" && direction !== "down") {
				sendJson(res, 400, { error: 'direction must be "up" or "down"' });
				return;
			}
			try {
				moveStep(workflowId, stepId, direction);
				sendJson(res, 200, { steps: listSteps(workflowId).map((s) => publicStep(s, cfg)) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/status (force the workflow's status by hand) ---
	//
	// Same idea one level up, for the workflow badge itself. Body:
	// {"status": "completed" | "failed" | "paused" | "draft"}. The status is
	// pinned against re-derivation until the engine next writes one of its own.
	// Declared before the {start,pause,resume,restart} block only for symmetry
	// with the step route above; the paths don't overlap.

	if (workflowId && parts[3] === "status" && !parts[4] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const status = String(body.status ?? "") as OverridableWorkflowStatus;
			if (!OVERRIDABLE_WORKFLOW_STATUSES.includes(status)) {
				sendJson(res, 400, { error: `status must be one of: ${OVERRIDABLE_WORKFLOW_STATUSES.join(", ")}` });
				return;
			}
			try {
				const workflow = forceWorkflowStatus(workflowId, status, log);
				sendJson(res, 200, { workflow: publicWorkflow(workflow) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/selection (sync the checkboxes mid-run) ---
	//
	// The checkboxes' answer to "what should run" is no longer something the
	// server learns only at Start/Resume/Restart: every toggle lands here, so
	// unticking a step while the run is in flight really keeps the engine from
	// dispatching it (and ticking a pending step really picks it up). It writes
	// the flags and nothing else — it never dispatches, aborts or re-derives a
	// status.

	if (workflowId && parts[3] === "selection" && !parts[4] && (req.method === "PUT" || req.method === "PATCH")) {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const stepIds = Array.isArray(body.stepIds)
				? body.stepIds.filter((id): id is string => typeof id === "string")
				: [];
			const allowShrink = body.allowShrink !== false;
			try {
				const steps = setWorkflowStepSelection(workflowId, stepIds, { allowShrink });
				sendJson(res, 200, { steps: steps.map((s) => publicStep(s, cfg)) });
			} catch (err) {
				sendWorkflowError(res, err);
			}
		});
		return;
	}

	// --- /api/workflows/:id/{start,pause,resume,restart} ---

	if (workflowId && ["start", "pause", "resume", "restart"].includes(parts[3]) && !parts[4] && req.method === "POST") {
		const action = parts[3] as "start" | "pause" | "resume" | "restart";
		if (action === "pause") {
			if (!requirePermission(cfg, req, res, "client.workflows.execute", "client.workflows.manage")) {
				return;
			}
		} else if (!requirePermission(cfg, req, res, "client.workflows.execute")) {
			return;
		}
		// Start/resume/restart may carry a `stepIds` selection: run only those
		// steps. Pause ignores the body. An empty/missing selection = run none
		// (see `setStepSelection` in db.ts).
		readJsonBody(req, res, cfg.maxInputBytes, (body) => {
			const stepIds = Array.isArray(body.stepIds)
				? body.stepIds.filter((id): id is string => typeof id === "string")
				: [];
			(async () => {
				try {
					const workflow =
						action === "start"
							? await startWorkflow(workflowId, cfg, log, stepIds)
							: action === "pause"
								? pauseWorkflow(workflowId)
								: action === "resume"
									? await resumeWorkflow(workflowId, cfg, log, stepIds)
									: await restartWorkflow(workflowId, cfg, log, stepIds);
					sendJson(res, 200, { workflow: publicWorkflow(workflow) });
				} catch (err) {
					sendRunError(res, err);
				}
			})();
		});
		return;
	}

	// --- /api/workflows/:id/{archive,unarchive} ---
	//
	// Archiving files a finished (completed/failed) workflow away: hidden from the
	// default list, refused by start/resume/restart/▶ until unarchived. A flag,
	// not a status — see `archiveWorkflow`. Archiving an archived workflow and
	// unarchiving a live one are both no-ops that answer 200.

	if (workflowId && (parts[3] === "archive" || parts[3] === "unarchive") && !parts[4] && req.method === "POST") {
		if (!requirePermission(cfg, req, res, "client.workflows.manage")) {
			return;
		}
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		(async () => {
			try {
				const workflow = parts[3] === "archive" ? archiveWorkflow(workflowId) : unarchiveWorkflow(workflowId);
				log(`workflow ${workflowId} ${parts[3]}d`);
				if (parts[3] === "unarchive") await deliverHeldWakes(cfg, log, workflowId);
				sendJson(res, 200, { workflow: publicWorkflow(getWorkflow(workflowId) ?? workflow) });
			} catch (err) {
				if (err instanceof WorkflowNotArchivableError) {
					sendJson(res, 409, { error: "not_archivable", message: err.message });
					return;
				}
				sendWorkflowError(res, err);
			}
		})();
		return;
	}

	// --- /api/workflows/:id/schedule ---
	//
	// Scheduling turns the workflow into the ARMED instance of a series: the next
	// execution, which the scheduler fires at `nextRunAt` and which can't be run
	// by hand meanwhile (D2). Every mutation needs execute AND manage (D22); a
	// series created from the server is managed there only (409 server_managed).

	if (workflowId && parts[3] === "schedule" && !parts[4] && req.method === "GET") {
		const workflow = getWorkflow(workflowId);
		if (!workflow) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		const instances = workflow.seriesId
			? listSeriesInstances(workflow.seriesId).map((w) => ({
					id: w.id,
					name: w.name,
					status: w.status,
					scheduleState: w.scheduleState,
					scheduledFor: w.scheduledFor,
				}))
			: [];
		sendJson(res, 200, {
			schedule: publicSchedule(workflow),
			nextRunAt: workflow.scheduleState === "armed" ? workflow.nextRunAt : null,
			instances,
		});
		return;
	}

	if (
		workflowId &&
		parts[3] === "schedule" &&
		(!parts[4] ? req.method === "PUT" || req.method === "DELETE" : req.method === "POST") &&
		(!parts[4] || parts[4] === "run-now" || parts[4] === "reschedule" || parts[4] === "dismiss") &&
		!parts[5]
	) {
		if (!requireAllPermissions(cfg, req, res, ...SCHEDULE_PERMISSIONS)) {
			return;
		}
		if (!getWorkflow(workflowId)) {
			sendJson(res, 404, { error: "unknown_workflow" });
			return;
		}
		const action = parts[4] ?? (req.method === "PUT" ? "set" : "cancel");
		const respond = (workflow: Workflow) => sendJson(res, 200, { workflow: publicWorkflow(workflow) });
		if (action === "set" || action === "reschedule") {
			readJsonBody(req, res, cfg.maxInputBytes, (body) => {
				try {
					const input = readScheduleInput(body);
					const workflow =
						action === "set" ? setSchedule(workflowId, input) : rescheduleMissed(workflowId, input);
					log(`workflow ${workflowId} scheduled (${workflow.nextRunAt})`);
					respond(workflow);
				} catch (err) {
					sendScheduleError(res, err);
				}
			});
			return;
		}
		(async () => {
			try {
				const workflow =
					action === "cancel"
						? cancelSchedule(workflowId)
						: action === "dismiss"
							? dismissMissed(workflowId)
							: await runMissedNow(workflowId, cfg, log);
				log(`workflow ${workflowId} schedule ${action}`);
				if (action === "cancel") await deliverHeldWakes(cfg, log, workflowId);
				respond(getWorkflow(workflow.id) ?? workflow);
			} catch (err) {
				sendScheduleError(res, err);
			}
		})();
		return;
	}

	sendJson(res, 404, { error: "not_found" });
}

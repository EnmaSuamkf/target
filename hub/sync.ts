/**
 * Remote-sync agent — client side of the hybrid push/pull protocol (see
 * target-server/docs/remote-sync.md).
 *
 * On each interval tick: register (when needed), heartbeat, poll commands,
 * apply them via the local workflow engine, ack results, and push events for
 * remote-origin workflow state changes.
 */
import * as crypto from "node:crypto";
import * as os from "node:os";
import {
	availableRunners,
	hookRuntime,
	PUBLISHABLE_RUNNERS,
	type PublishableRunner,
	type PublishableSandbox,
} from "./awb.ts";
import { type HubConfig, type SyncConfig } from "./config.ts";
import { deviceHeaders, handleDeviceAuthResponse, remoteAuth } from "./device-auth.ts";
import { getDeviceLinkStatus, markDeviceRemoteRecovered, setDeviceLinkRemoteState } from "./device-link.ts";
import { recordOwnerSnapshot } from "./owner-permissions.ts";
import { recordServerCapabilities, resetServerCapabilitiesCache, serverSupportsEvent } from "./server-capabilities.ts";
import { loadEffectiveSyncConfig } from "./remote-config.ts";
import { validateSchedule, type ScheduleSpec } from "./schedule.ts";
import { recordScheduleNotice, setScheduleNoticeListener } from "./scheduler.ts";
import {
	clearAppliedSyncCommands,
	deleteSyncStepMap,
	getAgentModelSettings,
	getAppliedSyncCommand,
	getArmedInstance,
	getOrCreateInstanceId,
	getStep,
	getSyncStepMap,
	getTemplate,
	getWorkflow,
	getWorkflowByRemoteId,
	isStepKind,
	listSeriesInstances,
	listSteps,
	listWorkflows,
	markSyncCommandApplied,
	saveSyncCredentials,
	saveSyncStepMap,
	setSyncStepKey,
	setWorkflowRemoteMeta,
	STEP_KINDS,
	unknownStepKind,
	updateWorkflowSchedule,
	type OverridableStepStatus,
	type OverridableWorkflowStatus,
	normalizeTemplateStepNotes,
	type ScheduleNotice,
	type StepKind,
	type Workflow,
} from "./db.ts";
import { enabledModels, validModelId } from "./model-catalog.ts";
import { effortProblem, normalizeEffort } from "./effort.ts";
import { getActiveQuotaWait } from "./quota-wait.ts";
import { normalizeResourceSelections } from "./rci-selection.ts";
import {
	applyTemplateResourcesToWorkflow,
	deleteResourceSet,
	listWorkflowResourceSelections,
	setWorkflowResourceSelections,
	upsertServerResourceSet,
} from "./rci-store.ts";
import { normalizeTcpSelections } from "./tcp-selection.ts";
import { inheritedRuntime, standaloneFieldsFromWire, standaloneWireFields, type InheritedRuntime } from "./standalone.ts";
import {
	applyTemplateTcpsToWorkflow,
	deleteTcp,
	listWorkflowTcpSelections,
	setWorkflowTcpSelections,
	upsertServerTcp,
} from "./tcp-store.ts";
import { TARGET_VERSION } from "./version.ts";
import {
	addStep,
	abortStep,
	assertStepsCanBeAdded,
	cancelSchedule,
	checkStandaloneSettings,
	continueStep,
	createWorkflow,
	editStep,
	forceStepStatus,
	forceWorkflowStatus,
	moveStep,
	operatorWorkdir,
	pauseWorkflow,
	quotaWaitSnapshot,
	recheckQuotaWait,
	removeStep,
	removeWorkflow,
	renameWorkflow,
	restartWorkflow,
	resumeWorkflow,
	runStep,
	setConversationContext,
	setSchedule,
	setWorkflowArchiveListener,
	startWorkflow,
	templateStepOptions,
	type StepMoveDirection,
	WorkflowError,
} from "./workflow.ts";

/** A command returned by GET /api/sync/commands. */
export interface SyncCommand {
	id: string;
	type: string;
	remote_id: string;
	sequence: number;
	payload: Record<string, unknown>;
	status: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface SyncTickOptions {
	config?: SyncConfig;
	hubConfig?: HubConfig;
	fetchImpl?: FetchLike;
	log?: (message: string, level?: "info" | "warning" | "error") => void;
}

const SYNC_TIMEOUT_MS = 15_000;
const workflowStatusCache = new Map<string, string>();
const stepStatusCache = new Map<string, string>();
const pendingEvents: SyncOutboundEvent[] = [];
/** series_id → the `workflow.schedule_changed` snapshot last queued for it. */
const scheduleSnapshotCache = new Map<string, string>();

/** Command types the executor understands (mirrors target-server blueprint). */
export const SYNC_COMMAND_TYPES = [
	"workflow.create",
	"workflow.create_with_steps",
	"workflow.apply_template",
	"workflow.delete",
	"workflow.rename",
	"workflow.set_context",
	"workflow.start",
	"workflow.pause",
	"workflow.resume",
	// Usage protection (contract row S3): recheck a workflow's quota wait now.
	"workflow.quota_recheck",
	"workflow.restart",
	"workflow.set_selection",
	"workflow.set_status",
	"step.add",
	"step.edit",
	"step.remove",
	"step.move",
	"step.run",
	"step.abort",
	"step.continue",
	"step.set_status",
	"workflow.set_schedule",
	"workflow.cancel_schedule",
	"tcp-tool.upsert",
	"tcp-tool.delete",
	"resource-set.upsert",
	"resource-set.delete",
] as const;

export type SyncCommandType = (typeof SYNC_COMMAND_TYPES)[number];

export interface CommandApplyResult {
	localId?: string;
	/** `step.abort` only: the broker kill verdict. */
	abort?: { result: string; confirmed: boolean };
	/**
	 * The command's result data, sent as the ack's `result` (snake_case). Only
	 * the commands that answer something set it: `workflow.quota_recheck`
	 * (`{ resumed, quota_wait }`). A no-op re-delivery (the first ack was lost)
	 * repeats the result of the first run, kept in the applied-command ledger.
	 */
	result?: Record<string, unknown>;
	/** True when this command_id was already applied — handler was not re-run. */
	noop: boolean;
}

type HandlerResult = { localId?: string; abort?: { result: string; confirmed: boolean }; result?: Record<string, unknown> };

/**
 * A command refused with a machine-readable code, sent as the ack's
 * `error.code` next to its message (e.g. `no_quota_wait`). Any other error is
 * acknowledged with its message only, as before.
 */
export class SyncCommandError extends WorkflowError {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "SyncCommandError";
		this.code = code;
	}
}

type CommandHandler = (
	command: SyncCommand,
	hubConfig: HubConfig,
	log: SyncTickOptions["log"],
) => Promise<HandlerResult> | HandlerResult;

interface SyncOutboundEvent {
	id: string;
	type: string;
	remote_id?: string;
	payload: Record<string, unknown>;
	created_at: string;
	/** Queued through `queueGatedEvent` — re-checked against the server's list at flush. Not sent. */
	gated?: boolean;
}

export { serverSupportsEvent };

function logMessage(
	log: SyncTickOptions["log"],
	message: string,
	level: "info" | "warning" | "error" = "info",
): void {
	log?.(message, level);
}

export function syncUrl(base: string, path: string): string {
	return `${base.replace(/\/$/, "")}${path}`;
}

export async function syncFetch(
	url: string,
	init: RequestInit,
	fetchImpl: FetchLike,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SYNC_TIMEOUT_MS);
	try {
		return await fetchImpl(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

export function authHeaders(token: string, method: string, path: string, body = ""): Record<string, string> {
	const signed = remoteAuth("sync:write").kind === "device" ? deviceHeaders(method, path, body) : null;
	return {
		...(signed ?? { authorization: `Bearer ${token}` }),
		"content-type": "application/json",
	};
}

function queueEvent(event: Omit<SyncOutboundEvent, "id" | "created_at">): void {
	pendingEvents.push({
		id: crypto.randomUUID(),
		created_at: new Date().toISOString(),
		...event,
	});
}

/**
 * THE gate for every event type newer than the original sync contract
 * (design D13). The server rejects a WHOLE `POST /api/sync/events` batch with
 * 400 when one event has a type it doesn't know, and since the hub re-queues a
 * failed batch, a single unknown type stalls all event sync for this client.
 * So a new type is only queued when the server's last register/heartbeat
 * listed it in `server_capabilities.events`, and `pushEvents` drops any gated
 * event the server stopped advertising before it flushes (e.g. a downgrade
 * between queue and flush). Returns whether the event was queued.
 *
 * Every event type added from now on MUST go through here. The pre-existing
 * types (client.heartbeat, command.ack, workflow.created/status_changed,
 * step.status_changed, resource upsert/delete events, …) use `queueEvent`
 * directly: every server version accepts them, including older servers that
 * send no `server_capabilities` at all.
 */
function queueGatedEvent(event: Omit<SyncOutboundEvent, "id" | "created_at" | "gated">): boolean {
	if (!serverSupportsEvent(event.type)) return false;
	queueEvent({ ...event, gated: true });
	return true;
}

/**
 * `workflow.archived` / `workflow.unarchived` for a remote-origin workflow whose
 * archive flag just changed (registered below as workflow.ts's archive
 * listener, so the manual routes and the daemon's auto-archive sweep all land
 * here). Local-origin workflows never reach the server. Gated: only sent to a
 * server that advertises the type.
 */
export function emitWorkflowArchiveEvent(workflow: Workflow): boolean {
	if (workflow.origin !== "remote" || !workflow.remoteId) return false;
	const archived = workflow.archivedAt !== null;
	return queueGatedEvent({
		type: archived ? "workflow.archived" : "workflow.unarchived",
		remote_id: workflow.remoteId,
		payload: { archived_at: archived ? workflow.archivedAt : null },
	});
}

setWorkflowArchiveListener(emitWorkflowArchiveEvent);

function parseRunner(agent: unknown): PublishableRunner | undefined {
	if (typeof agent !== "string" || !agent.trim()) return undefined;
	const value = agent.trim();
	if ((PUBLISHABLE_RUNNERS as readonly string[]).includes(value)) return value as PublishableRunner;
	throw new WorkflowError(`unknown agent '${value}'`);
}

function parseSandbox(sandbox: unknown): PublishableSandbox | undefined {
	if (typeof sandbox !== "string" || !sandbox.trim()) return undefined;
	const value = sandbox.trim();
	if (value === "host" || value === "docker") return value;
	throw new WorkflowError(`unknown sandbox '${value}'`);
}

/**
 * The Failure recovery fields of a remote step payload (`step.add`, `step.edit`,
 * the steps of `workflow.create_with_steps`): `recover_on_failure` (boolean) and
 * `max_recoveries` (integer ≥ 0). An absent (or null) field comes back
 * undefined, so `addStep` applies the step defaults (off, 1) and `editStep`
 * keeps the stored value. A field of the wrong type is refused, like the
 * hub's own step routes refuse it.
 */
function remoteRecoveryFields(payload: Record<string, unknown>): { recoverOnFailure?: boolean; maxRecoveries?: number } {
	const fields: { recoverOnFailure?: boolean; maxRecoveries?: number } = {};
	const toggle = payload.recover_on_failure;
	if (toggle !== undefined && toggle !== null) {
		if (typeof toggle !== "boolean") throw new WorkflowError("recover_on_failure must be a boolean");
		fields.recoverOnFailure = toggle;
	}
	const budget = payload.max_recoveries;
	if (budget !== undefined && budget !== null) {
		if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 0) {
			throw new WorkflowError("max_recoveries must be an integer ≥ 0");
		}
		fields.maxRecoveries = budget;
	}
	return fields;
}

/**
 * The `recovery_model` of a remote `workflow.create` (Failure recovery's model):
 * absent, null or empty = none (the CLI default). A value must be a model id
 * enabled for the workflow's runner in Settings > Agent models, exactly what the
 * hub's own create route accepts, so the server can never invent one.
 */
function parseRemoteRecoveryModel(raw: unknown, runner: PublishableRunner | undefined): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new WorkflowError("recovery_model must be a model id string or null");
	const model = raw.trim();
	if (model === "") return undefined;
	if (!validModelId(model)) throw new WorkflowError("invalid recovery_model id");
	const effectiveRunner = runner ?? "claude";
	if (!enabledModels(effectiveRunner, getAgentModelSettings().runners).some((m) => m.id === model)) {
		throw new WorkflowError(`recovery_model '${model}' is not enabled for ${effectiveRunner}`);
	}
	return model;
}

/**
 * The `recovery_effort` of a remote `workflow.create` (Failure recovery's
 * effort, contract row E5): absent, null or empty = none (the CLI default). A
 * value must be one of the workflow's runner's levels, exactly what the hub's
 * own create route accepts.
 */
function parseRemoteRecoveryEffort(raw: unknown, runner: PublishableRunner | undefined): string | undefined {
	const problem = effortProblem(runner ?? "claude", raw, "recovery_effort");
	if (problem) throw new WorkflowError(problem);
	return normalizeEffort(raw) ?? undefined;
}

/** A server series' instance: the only kind whose schedule events reach the server. */
function isServerSeriesInstance(workflow: Workflow | null | undefined): workflow is Workflow & { remoteId: string; seriesId: string } {
	return (
		!!workflow &&
		workflow.origin === "remote" &&
		!!workflow.remoteId &&
		!!workflow.seriesId &&
		workflow.managedBy === "server"
	);
}

/**
 * `schedule.run_missed` / `schedule.run_skipped` for a server series, as the
 * scheduler records the notice (registered below as its notice listener).
 * Gated (D13). Other notice kinds have no event of their own: a broken series
 * reaches the server as its `workflow.schedule_changed` state, and a failed run
 * as the instance's ordinary status events.
 */
export function emitScheduleNoticeEvent(notice: ScheduleNotice): boolean {
	if (notice.kind !== "missed" && notice.kind !== "skipped") return false;
	const workflow = notice.workflowId ? getWorkflow(notice.workflowId) : null;
	if (!isServerSeriesInstance(workflow)) return false;
	if (notice.kind === "missed") {
		const occurrences = Array.isArray(notice.detail.occurrences) ? notice.detail.occurrences : [];
		return queueGatedEvent({
			type: "schedule.run_missed",
			remote_id: workflow.remoteId,
			payload: { series_id: workflow.seriesId, occurrences },
		});
	}
	return queueGatedEvent({
		type: "schedule.run_skipped",
		remote_id: workflow.remoteId,
		payload: {
			series_id: workflow.seriesId,
			reason: notice.reason,
			...(typeof notice.detail.occurrence === "string" ? { occurrence: notice.detail.occurrence } : {}),
		},
	});
}

setScheduleNoticeListener(emitScheduleNoticeEvent);

/** remote_id → local workflow id (null when not mapped yet). */
export function resolveLocalWorkflowId(remoteId: string): string | null {
	return getWorkflowByRemoteId(remoteId)?.id ?? null;
}

function resolveLocalWorkflow(remoteId: string): Workflow {
	const workflow = getWorkflowByRemoteId(remoteId);
	if (!workflow) throw new WorkflowError(`remote workflow '${remoteId}' is not mapped locally`);
	return workflow;
}

/**
 * The workflow a step command edits or runs. A scheduled instance that has
 * already fired is a past run: the server's command was aimed at the series'
 * next run and raced the fire (D17) — the edit belongs on the new armed
 * instance, so it is refused rather than silently landing on history.
 */
function resolveStepCommandWorkflow(remoteId: string): Workflow {
	const workflow = resolveLocalWorkflow(remoteId);
	if (workflow.scheduleState === "fired") throw new WorkflowError("instance_already_fired");
	return workflow;
}

function resolveStepId(remoteId: string, stepKey: string): string {
	const map = getSyncStepMap(remoteId);
	const stepId = map[stepKey];
	if (!stepId) throw new WorkflowError(`unknown step_key '${stepKey}' for remote '${remoteId}'`);
	return stepId;
}

type SyncLogger = (message: string) => void;

/** Pick start/resume/restart — Start only runs pending steps; done steps need a restart. */
async function runSelectedSteps(
	workflow: Workflow,
	stepIds: string[],
	hubConfig: HubConfig,
	log: SyncLogger,
): Promise<Workflow> {
	const selected = listSteps(workflow.id).filter((s) => stepIds.includes(s.id));
	const hasNonPending = selected.some((s) => s.status !== "pending");
	if (workflow.status === "paused") {
		if (hasNonPending) return restartWorkflow(workflow.id, hubConfig, log, stepIds);
		return resumeWorkflow(workflow.id, hubConfig, log, stepIds);
	}
	if (workflow.status === "completed" || workflow.status === "failed" || hasNonPending) {
		return restartWorkflow(workflow.id, hubConfig, log, stepIds);
	}
	return startWorkflow(workflow.id, hubConfig, log, stepIds);
}

/** Map operator step_keys to local step ids (required for run commands). */
function resolveRunStepIds(remoteId: string, payload: Record<string, unknown>): string[] {
	if (!Array.isArray(payload.step_keys)) {
		throw new WorkflowError("step_keys required — select steps on the server dashboard");
	}
	const keys = payload.step_keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0);
	if (!keys.length) throw new WorkflowError("step_keys must include at least one step");
	return keys.map((k) => resolveStepId(remoteId, k));
}

function parseSeriesId(payload: Record<string, unknown>): string {
	const seriesId = typeof payload.series_id === "string" ? payload.series_id.trim() : "";
	if (!seriesId) throw new WorkflowError("series_id is required");
	return seriesId;
}

/**
 * The instance of a series that carries its live schedule: the armed one (the
 * next execution) or — when the series is waiting on a decision — its `missed`
 * once or `broken` instance. Null when the series is unknown here, or has no
 * live schedule any more (cancelled).
 */
function liveSeriesInstance(seriesId: string): Workflow | null {
	const armed = getArmedInstance(seriesId);
	if (armed) return armed;
	const waiting = listSeriesInstances(seriesId).filter(
		(w) => w.scheduleState === "missed" || w.scheduleState === "broken",
	);
	return waiting.at(-1) ?? null;
}

/** A server-sent schedule as `setSchedule` input, refused (acked failed) when invalid. */
function parseRemoteSchedule(payload: Record<string, unknown>): {
	spec: ScheduleSpec;
	timezone: string;
	includePrevious?: boolean;
} {
	const errors = validateSchedule(payload.spec, payload.timezone);
	if (payload.include_previous !== undefined && typeof payload.include_previous !== "boolean") {
		errors.push({ field: "includePrevious", message: "include_previous must be a boolean" });
	}
	if (errors.length > 0) {
		throw new WorkflowError(`invalid schedule: ${errors.map((e) => `${e.field}: ${e.message}`).join("; ")}`);
	}
	return {
		spec: payload.spec as ScheduleSpec,
		timezone: payload.timezone as string,
		...(payload.include_previous === undefined ? {} : { includePrevious: payload.include_previous as boolean }),
	};
}

function moveStepToIndex(workflowId: string, stepId: string, targetIndex: number): void {
	for (;;) {
		const step = listSteps(workflowId).find((s) => s.id === stepId);
		if (!step) throw new WorkflowError("step disappeared");
		if (step.orderIndex === targetIndex) return;
		const direction: StepMoveDirection = step.orderIndex > targetIndex ? "up" : "down";
		moveStep(workflowId, stepId, direction);
	}
}

/**
 * Runner inventory the server uses to populate the remote-workflow agent picker.
 * Read from the availability cache (`availableRunners` never probes), so a
 * register or heartbeat can't stall the sync loop on a slow CLI.
 */
function syncRunnerCapabilities(): { runners: ReturnType<typeof availableRunners> } {
	return { runners: availableRunners() };
}

/**
 * Capabilities advertised on register and heartbeat (sync/v2 resource commands).
 * `step_kinds` is what a server has to look for before it sends a step of any
 * kind but an agent step: a hub that doesn't list one would refuse it, and an
 * older hub, which has no such list, would run it as an agent step.
 */
export function syncClientCapabilities() {
	return {
		commands: [...SYNC_COMMAND_TYPES],
		step_kinds: [...STEP_KINDS],
		...syncRunnerCapabilities(),
		resources: { version: 2 as const, tcp_tools: true, resource_sets: true, pipelines: true },
	};
}

// Older servers validate each advertised command against a closed list, on
// both register and heartbeat. Retry once, only for explicit command errors.
// Probe again after an hour so a server upgrade needs no hub restart.
let commandExclusions: { url: string; until: number; commands: Set<SyncCommandType> } | undefined;

async function postCapabilities(
	config: SyncConfig,
	path: "/api/sync/register" | "/api/sync/heartbeat",
	token: string | null,
	payload: Record<string, unknown>,
	fetchImpl: FetchLike,
	log: SyncTickOptions["log"],
) {
	const capabilities = syncClientCapabilities();
	const excluded = new Set<SyncCommandType>();
	if (commandExclusions?.url === config.url && commandExclusions.until > Date.now()) {
		for (const command of commandExclusions.commands) excluded.add(command);
	}
	const send = async () => {
		const commands = capabilities.commands.filter((command) => !excluded.has(command));
		const body = JSON.stringify({ ...payload, capabilities: { ...capabilities, commands } });
		// Each attempt needs a fresh device signature over its exact body.
		const headers = token === null ? { "content-type": "application/json" } : authHeaders(token, "POST", path, body);
		const res = await syncFetch(syncUrl(config.url, path), { method: "POST", headers, body }, fetchImpl);
		const errorBody = res.ok ? null : await res.json().catch(() => null);
		return { res, errorBody, commands };
	};
	const first = await send();
	const errors = first.errorBody?.errors;
	if (first.res.status !== 400 || !Array.isArray(errors) || !errors.length) return first;
	for (const error of errors) {
		const match = typeof error?.field === "string" && /^capabilities\.commands\.(\d+)$/.exec(error.field);
		const command = match && first.commands[Number(match[1])];
		if (error?.code !== "any.only" || !command) return first;
		excluded.add(command);
	}
	const retry = await send();
	if (retry.res.ok) {
		commandExclusions = { url: config.url, until: Date.now() + 3_600_000, commands: excluded };
		logMessage(log, `remote sync: server does not support ${[...excluded].join(", ")}. Retrying these capabilities in one hour.`);
	}
	return retry;
}

function parseResourceEnvelope(payload: Record<string, unknown>): {
	id: string;
	name: string;
	data: Record<string, unknown>;
} {
	const raw = payload.resource;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkflowError("resource is required");
	}
	const resource = raw as Record<string, unknown>;
	const id = typeof resource.id === "string" ? resource.id.trim() : "";
	const name = typeof resource.name === "string" ? resource.name.trim() : "";
	if (!id || !name) throw new WorkflowError("resource id and name are required");
	const data =
		resource.data && typeof resource.data === "object" && !Array.isArray(resource.data)
			? (resource.data as Record<string, unknown>)
			: {};
	return { id, name, data };
}

function parseResourceId(payload: Record<string, unknown>): string {
	const id = typeof payload.resource_id === "string" ? payload.resource_id.trim() : "";
	if (!id) throw new WorkflowError("resource_id is required");
	return id;
}

async function ensureRegistered(
	config: SyncConfig,
	fetchImpl: FetchLike,
	log?: SyncTickOptions["log"],
): Promise<string> {
	const device = remoteAuth("sync:write").kind === "device";
	if (!device && config.token.length > 0) return config.token;
	const instanceId = getOrCreateInstanceId(process.env.TARGET_INSTANCE_ID ?? null);
	let res: Response;
	let errorBody: unknown;
	try {
		({ res, errorBody } = await postCapabilities(
			config,
			"/api/sync/register",
			device ? "" : null,
			{ name: osHostname(), instance_id: instanceId, version: TARGET_VERSION },
			fetchImpl,
			log,
		));
	} catch {
		if (device) setDeviceLinkRemoteState("temporarily_disconnected", "remote_transport_unavailable");
		logMessage(log, "remote sync registration failed at /api/sync/register (transport)", "warning");
		throw new Error("sync register transport failed");
	}
	const errorCode = errorBody && typeof errorBody === "object" ? (errorBody as { error?: unknown }).error : undefined;
	handleDeviceAuthResponse(res.status, errorCode);
	if (!res.ok) {
		if (device && res.status >= 500) setDeviceLinkRemoteState("temporarily_disconnected", "remote_transport_unavailable");
		logMessage(log, `remote sync registration failed at /api/sync/register (${res.status})`, "warning");
		throw new Error(`sync register failed (${res.status})`);
	}
	const response = (await res.json()) as { client_id?: string; client_token?: string; owner?: unknown };
	if (!response.client_id) throw new Error("sync register returned no client id");
	recordServerCapabilities(response);
	const link = getDeviceLinkStatus();
	recordOwnerSnapshot(response.owner, link.deviceId ?? "", link.origin ?? config.url);
	if (device) {
		markDeviceRemoteRecovered();
		logMessage(log, `remote sync registered as device client ${response.client_id}`);
		return "";
	}
	if (!response.client_token) throw new Error("sync register returned no token");
	saveSyncCredentials(response.client_id, response.client_token);
	logMessage(log, `remote sync registered as client ${response.client_id}`);
	return response.client_token;
}

function osHostname(): string {
	try {
		return os.hostname();
	} catch {
		return "target-client";
	}
}

function clientAvailability(): "idle" | "busy" {
	const busy = listWorkflows().some(
		(w) => w.status === "running" || w.status === "waiting" || w.status === "recovering" || w.status === "quota_wait",
	);
	return busy ? "busy" : "idle";
}

async function sendHeartbeat(
	config: SyncConfig,
	token: string,
	fetchImpl: FetchLike,
	log: SyncTickOptions["log"],
): Promise<void> {
	const activeRemoteIds = listWorkflows()
		.filter(
			(w) =>
				w.origin === "remote" &&
				w.remoteId &&
				(w.status === "running" || w.status === "waiting" || w.status === "recovering" || w.status === "quota_wait"),
		)
		.map((w) => w.remoteId as string);
	const { res } = await postCapabilities(
		config,
		"/api/sync/heartbeat",
		token,
		{
			status: clientAvailability(),
			version: TARGET_VERSION,
			instance_id: getOrCreateInstanceId(process.env.TARGET_INSTANCE_ID ?? null),
			active_remote_ids: activeRemoteIds,
		},
		fetchImpl,
		log,
	);
	handleDeviceAuthResponse(res.status);
	if (!res.ok) {
		throw new Error(`sync heartbeat failed (${res.status})`);
	}
	let payload: unknown = null;
	try {
		payload = await res.json();
	} catch {
		// Unparseable body: keep the last known capabilities/owner.
		return;
	}
	recordServerCapabilities(payload);
	try {
		const owner =
			payload && typeof payload === "object" && "owner" in payload
				? (payload as { owner?: unknown }).owner
				: undefined;
		const link = getDeviceLinkStatus();
		recordOwnerSnapshot(owner, link.deviceId ?? "", link.origin ?? config.url);
	} catch {
		// A missing or malformed owner field must not fail the tick.
	}
}

async function pollCommands(
	config: SyncConfig,
	token: string,
	fetchImpl: FetchLike,
): Promise<SyncCommand[]> {
	const res = await syncFetch(
		syncUrl(config.url, "/api/sync/commands"),
		{ headers: authHeaders(token, "GET", "/api/sync/commands") },
		fetchImpl,
	);
	handleDeviceAuthResponse(res.status);
	if (!res.ok) {
		throw new Error(`sync poll failed (${res.status})`);
	}
	const body = (await res.json()) as { commands?: SyncCommand[] };
	return body.commands ?? [];
}

async function ackCommand(
	config: SyncConfig,
	token: string,
	command: SyncCommand,
	result: { status: "applied" | "failed"; localId?: string; error?: string; errorCode?: string; result?: Record<string, unknown> },
	fetchImpl: FetchLike,
): Promise<void> {
	const body: Record<string, unknown> = { status: result.status };
	if (result.localId) body.local_id = result.localId;
	if (command.remote_id) body.remote_id = command.remote_id;
	// A command's result data (`workflow.quota_recheck`: { resumed, quota_wait }).
	if (result.result) body.result = result.result;
	const error = result.error ? { message: result.error, ...(result.errorCode ? { code: result.errorCode } : {}) } : null;
	if (error) body.error = error;
	const encoded = JSON.stringify(body);
	const path = `/api/sync/commands/${command.id}/ack`;
	const res = await syncFetch(
		syncUrl(config.url, `/api/sync/commands/${command.id}/ack`),
		{ method: "POST", headers: authHeaders(token, "POST", path, encoded), body: encoded },
		fetchImpl,
	);
	handleDeviceAuthResponse(res.status);
	if (!res.ok) {
		throw new Error(`sync ack failed (${res.status})`);
	}
	queueEvent({
		type: "command.ack",
		remote_id: command.remote_id,
		payload: {
			command_id: command.id,
			status: result.status === "applied" ? "acked" : "failed",
			// The `command.ack` event carries no result data: the server's schema
			// for it has no such field. The error's code rides along.
			...(error ? { error } : {}),
		},
	});
}

async function pushEvents(
	config: SyncConfig,
	token: string,
	fetchImpl: FetchLike,
	log?: SyncTickOptions["log"],
): Promise<void> {
	collectLocalStateEvents();
	collectInstanceAnnouncements();
	collectScheduleChanges();
	for (let i = pendingEvents.length - 1; i >= 0; i--) {
		const event = pendingEvents[i]!;
		if (event.gated && !serverSupportsEvent(event.type)) pendingEvents.splice(i, 1);
	}
	if (pendingEvents.length === 0) return;
	const batch = pendingEvents.splice(0, 100);
	const body = JSON.stringify({
		batch_id: crypto.randomUUID(),
		events: batch.map((e) => ({
			id: e.id,
			type: e.type,
			remote_id: e.remote_id,
			payload: e.payload,
			created_at: e.created_at,
		})),
	});
	const res = await syncFetch(
		syncUrl(config.url, "/api/sync/events"),
		{
			method: "POST",
			headers: authHeaders(token, "POST", "/api/sync/events", body),
			body,
		},
		fetchImpl,
	);
	handleDeviceAuthResponse(res.status);
	if (!res.ok) {
		pendingEvents.unshift(...batch);
		throw new Error(`sync events push failed (${res.status})`);
	}
	applyAnnouncementOutcomes(await res.json().catch(() => null), log);
}

// --- schedule.instance_created (D18) -------------------------------------------
//
// The hub mints the remote_id of every instance after a server series' first
// (see `remoteSeriesInstance` in workflow.ts), so the server only learns of one
// when the hub says so. The announcement is derived from STATE, not queued at
// clone time: `pendingEvents` lives in memory and a restart would lose it, but
// `announced_at IS NULL` survives — every tick re-announces whatever the server
// has not confirmed yet. The deterministic event id makes a resend (after a
// restart, or a push whose response was lost) a `duplicate` on the server
// instead of a second instance, and `announced_at` is only ever set from the
// server's answer.

const INSTANCE_CREATED_PREFIX = "instance-created:";

/**
 * Queues `schedule.instance_created` for every server-series instance the
 * server has not confirmed yet. Skipped:
 *  - an instance already queued (same deterministic id) — once per cycle;
 *  - a `cancelled` one: the server cancelled the series before hearing of it,
 *    and would only refuse it;
 *  - every instance of a series that is `broken`: it was refused once (or its
 *    next run couldn't be created) and re-announcing would only repeat the
 *    refusal and its notice on every tick until someone re-arms the series.
 */
function collectInstanceAnnouncements(): void {
	if (!serverSupportsEvent("schedule.instance_created")) return;
	const workflows = listWorkflows();
	const brokenSeries = new Set(
		workflows.filter((w) => w.scheduleState === "broken" && w.seriesId).map((w) => w.seriesId!),
	);
	for (const workflow of workflows) {
		if (workflow.origin !== "remote" || !workflow.remoteId || workflow.managedBy !== "server") continue;
		if (!workflow.seriesId || workflow.announcedAt !== null) continue;
		if (workflow.scheduleState === "cancelled" || brokenSeries.has(workflow.seriesId)) continue;
		const id = `${INSTANCE_CREATED_PREFIX}${workflow.remoteId}`;
		if (pendingEvents.some((e) => e.id === id)) continue;
		pendingEvents.push({
			id,
			type: "schedule.instance_created",
			remote_id: workflow.remoteId,
			payload: instanceCreatedPayload(workflow),
			created_at: new Date().toISOString(),
			gated: true,
		});
	}
}

/** An object of string values (a command step's inputs), or an empty one. */
function stringRecord(value: unknown): Record<string, string> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][],
	);
}

/** The D18 payload: enough for the server to create its remote-workflow row for
 * the instance and address its steps by step_key. */
function instanceCreatedPayload(workflow: Workflow): Record<string, unknown> {
	const previous = workflow.previousInstanceId ? getWorkflow(workflow.previousInstanceId) : null;
	const runtime = hookRuntime(workflow.hookUrl);
	const keyByStepId = new Map(
		Object.entries(getSyncStepMap(workflow.remoteId!)).map(([key, stepId]) => [stepId, key]),
	);
	const steps = listSteps(workflow.id)
		.filter((s) => s.kind !== "context" && keyByStepId.has(s.id))
		.map((s) => ({
			step_key: keyByStepId.get(s.id)!,
			description: s.description,
			acceptance_criteria: s.acceptanceCriteria,
			manual_review: s.manualReview,
			use_subagent: s.useSubagent,
			max_retries: s.maxRetries,
			retry_interval_seconds: s.retryIntervalSeconds,
			// Failure recovery (contract with target-server): the toggle and its budget.
			recover_on_failure: s.recoverOnFailure === true,
			max_recoveries: s.maxRecoveries ?? 1,
			// A standalone step, under the same names as in the plan snapshot.
			...(s.kind === "standalone" ? { kind: s.kind, ...standaloneWireFields(s) } : {}),
		}));
	return {
		series_id: workflow.seriesId,
		previous_remote_id: previous?.remoteId ?? null,
		name: workflow.name,
		scheduled_for: workflow.scheduledFor,
		schedule: {
			spec: workflow.schedule,
			timezone: workflow.scheduleTimezone,
			include_previous: workflow.includePrevious,
		},
		agent: runtime.harness,
		sandbox: runtime.sandbox ? "docker" : "host",
		conversation_context: workflow.conversationContext,
		steps,
		tcp_selections: listWorkflowTcpSelections(workflow.id),
		resource_selections: listWorkflowResourceSelections(workflow.id),
	};
}

/**
 * `workflow.schedule_changed` {series_id, state, next_run_at}, derived from
 * state like the status events: each tick compares every server series'
 * CURRENT instance — its live one (armed, missed or broken), else its latest —
 * with the snapshot last sent, so set, rescheduled, cancelled, re-armed after a
 * fire/miss/skip and broken all surface without hooking each code path. The
 * cache is not seeded at boot: the first tick after a restart re-sends every
 * series' snapshot, which the server just upserts, and changes made while the
 * hub was down (or while the server didn't advertise the type) are not lost.
 * An instance the server hasn't confirmed yet waits: its announcement carries
 * the schedule, and an event about a remote_id the server doesn't know would
 * only be refused.
 */
function collectScheduleChanges(): void {
	if (!serverSupportsEvent("workflow.schedule_changed")) return;
	const seriesIds = new Set(
		listWorkflows()
			.filter(isServerSeriesInstance)
			.map((w) => w.seriesId),
	);
	for (const seriesId of seriesIds) {
		const current = liveSeriesInstance(seriesId) ?? listSeriesInstances(seriesId).at(-1) ?? null;
		if (!isServerSeriesInstance(current) || current.announcedAt === null) continue;
		const snapshot = `${current.remoteId}|${current.scheduleState}|${current.nextRunAt}`;
		if (scheduleSnapshotCache.get(seriesId) === snapshot) continue;
		if (
			queueGatedEvent({
				type: "workflow.schedule_changed",
				remote_id: current.remoteId,
				payload: { series_id: seriesId, state: current.scheduleState, next_run_at: current.nextRunAt },
			})
		) {
			scheduleSnapshotCache.set(seriesId, snapshot);
		}
	}
}

/** Ids in a `{accepted, rejected, duplicates}` list: plain ids or `{id, reason}` entries. */
function responseEntries(list: unknown): Array<{ id: string; reason: string | null }> {
	if (!Array.isArray(list)) return [];
	const out: Array<{ id: string; reason: string | null }> = [];
	for (const entry of list) {
		if (typeof entry === "string") out.push({ id: entry, reason: null });
		else if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") {
			const reason = (entry as { reason?: unknown }).reason;
			out.push({ id: (entry as { id: string }).id, reason: typeof reason === "string" ? reason : null });
		}
	}
	return out;
}

/**
 * Reads the server's verdict on the announcements in a pushed batch. Accepted
 * or duplicate (it already has the instance — e.g. a resend after a restart)
 * both mean "the server knows it": `announced_at` is set. Rejected means the
 * server refused the instance (D19: series unknown, cancelled or not this
 * client's) — the series can't be kept in step with the server any more, so it
 * is marked `broken` and a critical notice says why. Only instance-created ids
 * are acted on; every other event keeps today's handling.
 */
function applyAnnouncementOutcomes(response: unknown, log: SyncTickOptions["log"]): void {
	if (!response || typeof response !== "object") return;
	const r = response as Record<string, unknown>;
	const remoteIdOf = (id: string) => (id.startsWith(INSTANCE_CREATED_PREFIX) ? id.slice(INSTANCE_CREATED_PREFIX.length) : null);
	const now = new Date().toISOString();
	for (const { id } of [...responseEntries(r.accepted), ...responseEntries(r.duplicates)]) {
		const remoteId = remoteIdOf(id);
		const workflow = remoteId ? getWorkflowByRemoteId(remoteId) : null;
		if (workflow && workflow.announcedAt === null) {
			updateWorkflowSchedule(workflow.id, { announcedAt: now }, { touch: false });
		}
	}
	for (const { id, reason } of responseEntries(r.rejected)) {
		const remoteId = remoteIdOf(id);
		const workflow = remoteId ? getWorkflowByRemoteId(remoteId) : null;
		if (!workflow?.seriesId) continue;
		breakRefusedSeries(workflow, reason ?? "rejected", log);
	}
}

function breakRefusedSeries(instance: Workflow, reason: string, log: SyncTickOptions["log"]): void {
	// The series' live instance is the one that would fire next — the refused
	// instance itself, or (if the refused one already fired) the clone armed
	// after it. Breaking it stops the series until the server re-arms it.
	const live = liveSeriesInstance(instance.seriesId!) ?? instance;
	if (live.scheduleState === "armed" || live.scheduleState === "missed") {
		updateWorkflowSchedule(live.id, { scheduleState: "broken", nextRunAt: null });
	} else if (live.scheduleState !== "broken") {
		updateWorkflowSchedule(live.id, { scheduleState: "broken" });
	}
	const seriesName = instance.seriesName ?? instance.name;
	recordScheduleNotice((m, level) => logMessage(log, m, level), {
		workflowId: live.id,
		seriesId: instance.seriesId,
		kind: "broken",
		reason: "announcement_rejected",
		detail: {
			critical: true,
			error: reason,
			remoteId: instance.remoteId,
			message: `The schedule "${seriesName}" is broken: the server refused its run "${instance.name}" (${reason}). It won't run again until it is rescheduled from the server.`,
		},
	});
	logMessage(log, `sync: server refused instance ${instance.remoteId} of series ${instance.seriesId} (${reason}) — series broken`, "error");
}

function collectLocalStateEvents(): void {
	for (const workflow of listWorkflows()) {
		if (workflow.origin !== "remote" || !workflow.remoteId) continue;
		const prev = workflowStatusCache.get(workflow.id);
		if (prev !== workflow.status) {
			if (prev !== undefined) {
				queueEvent({
					type: "workflow.status_changed",
					remote_id: workflow.remoteId,
					payload: { from: prev, to: workflow.status },
				});
			}
			workflowStatusCache.set(workflow.id, workflow.status);
		}
		const stepMap = getSyncStepMap(workflow.remoteId);
		for (const [stepKey, stepId] of Object.entries(stepMap)) {
			const step = listSteps(workflow.id).find((s) => s.id === stepId);
			if (!step || step.kind === "context") continue;
			const cacheKey = `${workflow.remoteId}:${stepKey}`;
			const prevStep = stepStatusCache.get(cacheKey);
			if (prevStep === step.status) continue;
			if (prevStep !== undefined) {
				queueEvent({
					type: "step.status_changed",
					remote_id: workflow.remoteId,
					payload: { step_key: stepKey, from: prevStep, to: step.status },
				});
			}
			stepStatusCache.set(cacheKey, step.status);
		}
	}
}

function createRemoteWorkflow(
	remoteId: string,
	payload: Record<string, unknown>,
): Workflow {
	const existing = getWorkflowByRemoteId(remoteId);
	if (existing) return existing;

	const name = typeof payload.name === "string" ? payload.name : "";
	if (!name.trim()) throw new WorkflowError("name is required");
	const workdir = typeof payload.workdir === "string" ? payload.workdir : undefined;
	const runner = parseRunner(payload.agent);
	const sandbox = parseSandbox(payload.sandbox);
	const conversationContext =
		typeof payload.conversation_context === "string" ? payload.conversation_context : undefined;
	const recoveryModel = parseRemoteRecoveryModel(payload.recovery_model, runner);
	const recoveryEffort = parseRemoteRecoveryEffort(payload.recovery_effort, runner);

	const workflow = createWorkflow(name, {
		workdir,
		runner,
		sandbox,
		conversationContext: conversationContext ?? null,
		...(recoveryModel ? { recoveryModel } : {}),
		...(recoveryEffort ? { recoveryEffort } : {}),
	});
	const now = new Date().toISOString();
	const updated = setWorkflowRemoteMeta(workflow.id, {
		origin: "remote",
		remoteId,
		remoteSyncedAt: now,
	});
	if (!updated) throw new WorkflowError("workflow disappeared after create");
	const reportedWorkdir = operatorWorkdir(workdir ?? null, updated.agentName);
	queueEvent({
		type: "workflow.created",
		remote_id: remoteId,
		payload: {
			name: updated.name,
			origin: "remote",
			...(reportedWorkdir ? { workdir: reportedWorkdir } : {}),
			recovery_model: updated.recoveryModel ?? null,
			recovery_effort: updated.recoveryEffort ?? null,
		},
	});
	workflowStatusCache.set(updated.id, updated.status);
	return updated;
}

/** The `kind` of a remote step payload; undefined when it names none. One this hub doesn't have is refused. */
function remoteStepKind(payload: Record<string, unknown>): (typeof STEP_KINDS)[number] | undefined {
	const kind = payload.kind;
	if (kind === undefined || kind === null) return undefined;
	if (!isStepKind(kind)) throw new WorkflowError(unknownStepKind(kind));
	return kind;
}

/**
 * What `addStep` takes to add the step a remote payload describes (`step.add`,
 * the steps of `workflow.create_with_steps`). Without a `kind` it is an agent
 * step, as every one was before there were others.
 *
 * The actor is the server's, which is what keeps it from adding a standalone
 * step that asks for more than its workflow has.
 */
function remoteStepOptions(payload: Record<string, unknown>) {
	const kind = remoteStepKind(payload) ?? "task";
	const isCommand = kind === "command";
	return {
		kind,
		acceptanceCriteria:
			!isCommand && typeof payload.acceptance_criteria === "string" ? payload.acceptance_criteria : null,
		manualReview: payload.manual_review === true,
		// Only an agent step has a subagent, whatever the server's form defaults to.
		useSubagent: kind === "task" ? payload.use_subagent !== false : false,
		maxRetries: typeof payload.max_retries === "number" ? payload.max_retries : 0,
		retryIntervalSeconds:
			typeof payload.retry_interval_seconds === "number" ? payload.retry_interval_seconds : 0,
		// Failure recovery: absent = the step defaults (off, a budget of 1).
		...remoteRecoveryFields(payload),
		templateNotes: Array.isArray(payload.notes) ? normalizeTemplateStepNotes(payload.notes) : undefined,
		// A command step (docs/pipelines.md, "Phase 2"): the pipeline it runs, and
		// maybe its branch agents.
		...(isCommand
			? {
					pipelineId: typeof payload.pipeline_id === "string" ? payload.pipeline_id : null,
					pipelineInputs: stringRecord(payload.pipeline_inputs),
					onSuccessTask: typeof payload.on_success_task === "string" ? payload.on_success_task : null,
					onFailureTask: typeof payload.on_failure_task === "string" ? payload.on_failure_task : null,
				}
			: {}),
		// A standalone step's settings. On any other kind `addStep` refuses them.
		...standaloneFieldsFromWire(payload),
		actor: "server" as const,
	};
}

/**
 * What a standalone step would inherit in the workflow a create command makes,
 * which has to be known before it is made: a list of steps that can't all be
 * added must leave nothing behind. A workflow the server creates is Read-only
 * (`createRemoteWorkflow` sets no permission mode). One that is already here,
 * because the command was sent again, answers for itself.
 */
function remoteRuntime(remoteId: string, payload: Record<string, unknown>): InheritedRuntime | null {
	const existing = getWorkflowByRemoteId(remoteId);
	if (existing) return inheritedRuntime(existing);
	return {
		runner: parseRunner(payload.agent) ?? "claude",
		permissionMode: null,
		sandbox: parseSandbox(payload.sandbox) ?? "host",
	};
}

const COMMAND_HANDLERS: Record<SyncCommandType, CommandHandler> = {
	"workflow.create": (command) => {
		const workflow = createRemoteWorkflow(command.remote_id, command.payload);
		return { localId: workflow.id };
	},
	"workflow.create_with_steps": async (command) => {
		const remoteId = command.remote_id;
		const raws = Array.isArray(command.payload.steps) ? command.payload.steps : [];
		const steps = raws.flatMap((raw) => {
			if (!raw || typeof raw !== "object") return [];
			const step = raw as Record<string, unknown>;
			const stepKey = typeof step.step_key === "string" ? step.step_key : "";
			const description = typeof step.description === "string" ? step.description : "";
			if (!stepKey || !description.trim()) return [];
			const orderIndex = typeof step.order_index === "number" ? step.order_index : null;
			return [{ stepKey, description, orderIndex, options: remoteStepOptions(step) }];
		});
		await assertStepsCanBeAdded(
			steps.map(({ description, options }) => ({ description, ...options })),
			remoteRuntime(remoteId, command.payload),
			{ actor: "server" },
			"step",
		);
		const workflow = createRemoteWorkflow(remoteId, command.payload);
		for (const { stepKey, description, orderIndex, options } of steps) {
			const added = addStep(workflow.id, description, options);
			setSyncStepKey(remoteId, stepKey, added.id);
			if (orderIndex !== null) moveStepToIndex(workflow.id, added.id, orderIndex);
		}
		return { localId: workflow.id };
	},
	"workflow.apply_template": async (command) => {
		const remoteId = command.remote_id;
		const payload = command.payload;
		const templateId = typeof payload.template_id === "string" ? payload.template_id : "";
		const template = getTemplate(templateId);
		if (!template) throw new WorkflowError("unknown template");
		const name =
			(typeof payload.name === "string" && payload.name.trim()) || template.name || "From template";
		await assertStepsCanBeAdded(template.steps, remoteRuntime(remoteId, payload), { actor: "server" });
		const workflow = createRemoteWorkflow(remoteId, { ...payload, name });
		for (const step of template.steps) {
			addStep(workflow.id, step.description, { ...templateStepOptions(step), actor: "server" });
		}
		if (template.tcpSelections.length > 0) applyTemplateTcpsToWorkflow(workflow.id, template.tcpSelections);
		if (template.resourceSelections.length > 0) {
			applyTemplateResourcesToWorkflow(workflow.id, template.resourceSelections);
		}
		return { localId: workflow.id };
	},
	"workflow.delete": (command) => {
		const remoteId = command.remote_id;
		const workflow = getWorkflowByRemoteId(remoteId);
		if (!workflow) {
			// Already removed on this client (or never synced) — treat as success so
			// the server drops its remote-workflow row instead of reverting to draft.
			deleteSyncStepMap(remoteId);
			return { localId: undefined };
		}
		const localId = workflow.id;
		removeWorkflow(localId);
		deleteSyncStepMap(remoteId);
		workflowStatusCache.delete(localId);
		return { localId };
	},
	"workflow.rename": (command) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const name = typeof command.payload.name === "string" ? command.payload.name : "";
		return { localId: renameWorkflow(workflow.id, name).id };
	},
	"workflow.set_context": (command) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const context =
			typeof command.payload.conversation_context === "string"
				? command.payload.conversation_context
				: null;
		return { localId: setConversationContext(workflow.id, context).id };
	},
	"workflow.start": async (command, hubConfig, log) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const stepIds = resolveRunStepIds(command.remote_id, command.payload);
		const updated = await runSelectedSteps(workflow, stepIds, hubConfig, (m) => logMessage(log, m));
		workflowStatusCache.set(updated.id, updated.status);
		return { localId: updated.id };
	},
	"workflow.pause": (command) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const updated = pauseWorkflow(workflow.id);
		workflowStatusCache.set(updated.id, updated.status);
		return { localId: updated.id };
	},
	"workflow.resume": async (command, hubConfig, log) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const stepIds = resolveRunStepIds(command.remote_id, command.payload);
		const updated = await resumeWorkflow(workflow.id, hubConfig, (m) => logMessage(log, m), stepIds);
		workflowStatusCache.set(updated.id, updated.status);
		return { localId: updated.id };
	},
	// Usage protection (contract row S3): the server's "Recheck now". Addressed,
	// shaped and permitted like `workflow.resume` (its remote_id, an optional
	// `step_keys` the recheck has no use for, no hub-side permission beyond the
	// device's sync scope that every command needs). It runs the recheck of
	// POST /api/workflows/:id/quota-wait/recheck (contract row G4): one refreshed
	// reading, every applicable window; still over → the wait is updated and
	// kept; otherwise the deferred operation is launched, exactly once even when
	// the hub's own tick rechecks at the same moment (the claim in
	// `performQuotaRecheck`). Acked with `{ resumed, quota_wait }` (quota_wait:
	// the G5 data object, state "waiting", or null); no wait → failed with
	// `no_quota_wait`.
	"workflow.quota_recheck": async (command, hubConfig, log) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		if (command.payload.step_keys !== undefined && !Array.isArray(command.payload.step_keys)) {
			throw new WorkflowError("step_keys must be an array of step keys");
		}
		if (!getActiveQuotaWait(workflow.id)) {
			throw new SyncCommandError("no_quota_wait", "this workflow has no quota wait to recheck");
		}
		const outcome = await recheckQuotaWait(workflow.id, hubConfig, (m) => logMessage(log, m), "remote");
		const after = getWorkflow(workflow.id);
		if (after) workflowStatusCache.set(after.id, after.status);
		return {
			localId: workflow.id,
			result: { resumed: outcome.resumed, quota_wait: outcome.resumed ? null : quotaWaitSnapshot(workflow.id) },
		};
	},
	"workflow.restart": async (command, hubConfig, log) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const stepIds = resolveRunStepIds(command.remote_id, command.payload);
		const updated = await restartWorkflow(workflow.id, hubConfig, (m) => logMessage(log, m), stepIds);
		workflowStatusCache.set(updated.id, updated.status);
		return { localId: updated.id };
	},
	"workflow.set_selection": (command) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const payload = command.payload;
		if (payload.tcp_selections != null) {
			setWorkflowTcpSelections(workflow.id, normalizeTcpSelections(payload.tcp_selections));
		}
		if (payload.resource_selections != null) {
			setWorkflowResourceSelections(workflow.id, normalizeResourceSelections(payload.resource_selections));
		}
		return { localId: workflow.id };
	},
	"workflow.set_status": (command, _hubConfig, log) => {
		const workflow = resolveLocalWorkflow(command.remote_id);
		const status = typeof command.payload.status === "string" ? command.payload.status : "";
		const updated = forceWorkflowStatus(
			workflow.id,
			status as OverridableWorkflowStatus,
			(m) => logMessage(log, m),
		);
		workflowStatusCache.set(updated.id, updated.status);
		return { localId: updated.id };
	},
	"step.add": async (command) => {
		const remoteId = command.remote_id;
		const payload = command.payload;
		const workflow = resolveStepCommandWorkflow(remoteId);
		const stepKey = typeof payload.step_key === "string" ? payload.step_key : "";
		const description = typeof payload.description === "string" ? payload.description : "";
		const options = remoteStepOptions(payload);
		await checkStandaloneSettings(workflow.id, options);
		const added = addStep(workflow.id, description, options);
		setSyncStepKey(remoteId, stepKey, added.id);
		if (typeof payload.order_index === "number") {
			moveStepToIndex(workflow.id, added.id, payload.order_index);
		}
		return { localId: workflow.id };
	},
	"step.edit": async (command) => {
		const remoteId = command.remote_id;
		const payload = command.payload;
		const workflow = resolveStepCommandWorkflow(remoteId);
		const stepId = resolveStepId(remoteId, String(payload.step_key ?? ""));
		const existing = getStep(stepId);
		if (!existing) throw new WorkflowError("unknown step");
		const description =
			typeof payload.description === "string" ? payload.description : existing.description;
		// The kind only changes when the server names another one.
		const kind: StepKind = remoteStepKind(payload) ?? existing.kind;
		const options = {
			kind,
			acceptanceCriteria:
				typeof payload.acceptance_criteria === "string" ? payload.acceptance_criteria : undefined,
			manualReview: typeof payload.manual_review === "boolean" ? payload.manual_review : undefined,
			// A standalone step has none to turn on, whatever the server's form sends.
			useSubagent:
				kind !== "standalone" && typeof payload.use_subagent === "boolean" ? payload.use_subagent : undefined,
			maxRetries: typeof payload.max_retries === "number" ? payload.max_retries : undefined,
			retryIntervalSeconds:
				typeof payload.retry_interval_seconds === "number" ? payload.retry_interval_seconds : undefined,
			// Failure recovery: only when the server sent them, so an edit that omits
			// them keeps the stored toggle and budget.
			...remoteRecoveryFields(payload),
			// Branch agents of a command step: only when the server sent them.
			...(existing.kind === "command" && "on_success_task" in payload
				? { onSuccessTask: typeof payload.on_success_task === "string" ? payload.on_success_task : null }
				: {}),
			...(existing.kind === "command" && "on_failure_task" in payload
				? { onFailureTask: typeof payload.on_failure_task === "string" ? payload.on_failure_task : null }
				: {}),
			// A standalone step's settings: omitted = kept, null = inherited.
			...standaloneFieldsFromWire(payload),
			// The server's, which keeps it away from a standalone step that asks, or
			// would ask, for more than its workflow has.
			actor: "server" as const,
		};
		await checkStandaloneSettings(workflow.id, options, stepId);
		editStep(workflow.id, stepId, description, options);
		return { localId: workflow.id };
	},
	"step.remove": (command) => {
		const remoteId = command.remote_id;
		const payload = command.payload;
		const workflow = resolveStepCommandWorkflow(remoteId);
		const stepId = resolveStepId(remoteId, String(payload.step_key ?? ""));
		removeStep(workflow.id, stepId);
		const map = getSyncStepMap(remoteId);
		delete map[String(payload.step_key ?? "")];
		saveSyncStepMap(remoteId, map);
		return { localId: workflow.id };
	},
	"step.move": (command) => {
		const remoteId = command.remote_id;
		const payload = command.payload;
		const workflow = resolveStepCommandWorkflow(remoteId);
		const stepId = resolveStepId(remoteId, String(payload.step_key ?? ""));
		if (typeof payload.to_index !== "number") throw new WorkflowError("to_index is required");
		moveStepToIndex(workflow.id, stepId, payload.to_index);
		return { localId: workflow.id };
	},
	"step.run": async (command, hubConfig, log) => {
		const remoteId = command.remote_id;
		const workflow = resolveStepCommandWorkflow(remoteId);
		const stepId = resolveStepId(remoteId, String(command.payload.step_key ?? ""));
		await runStep(workflow.id, stepId, hubConfig, (m) => logMessage(log, m));
		return { localId: workflow.id };
	},
	"step.abort": async (command, _hubConfig, log) => {
		const remoteId = command.remote_id;
		const workflow = resolveLocalWorkflow(remoteId);
		const stepId = resolveStepId(remoteId, String(command.payload.step_key ?? ""));
		const { workflow: updated, abort } = await abortStep(workflow.id, stepId, (m) => logMessage(log, m));
		return { localId: updated.id, abort: abort ?? undefined };
	},
	"step.continue": async (command, hubConfig, log) => {
		const remoteId = command.remote_id;
		const workflow = resolveLocalWorkflow(remoteId);
		const stepId = resolveStepId(remoteId, String(command.payload.step_key ?? ""));
		await continueStep(workflow.id, stepId, hubConfig, (m) => logMessage(log, m));
		return { localId: workflow.id };
	},
	"step.set_status": (command, _hubConfig, log) => {
		const remoteId = command.remote_id;
		const workflow = resolveLocalWorkflow(remoteId);
		const stepId = resolveStepId(remoteId, String(command.payload.step_key ?? ""));
		const status = typeof command.payload.status === "string" ? command.payload.status : "";
		forceStepStatus(workflow.id, stepId, status as OverridableStepStatus, (m) => logMessage(log, m));
		return { localId: workflow.id };
	},
	// Schedule commands address the SERIES, not a workflow (D17): by the time the
	// command arrives the instance the server last saw may already have fired and
	// been replaced by a newer armed one. Applying to the series' CURRENT live
	// instance means a command that races a fire still lands on the next run.
	"workflow.set_schedule": (command) => {
		const seriesId = parseSeriesId(command.payload);
		const input = parseRemoteSchedule(command.payload);
		const live = liveSeriesInstance(seriesId);
		if (live) {
			// Only a series the server created is the server's to change (D15); a
			// local series never has a server id, so this is a mismatch, not a race.
			if (live.managedBy !== "server") throw new WorkflowError(`series ${seriesId} is managed by this hub`);
			return { localId: setSchedule(live.id, input, { actor: "server" }).id };
		}
		if (listSeriesInstances(seriesId).length > 0) {
			throw new WorkflowError(`series ${seriesId} has no upcoming run (it was cancelled)`);
		}
		// A new series: command.remote_id names the workflow that becomes its
		// first armed instance, under the id the server chose (D16).
		const workflow = resolveLocalWorkflow(command.remote_id);
		// A cancelled instance went back to being a normal workflow and may start a
		// new series; any other instance already has one.
		if (workflow.seriesId && workflow.scheduleState !== "cancelled") {
			throw new WorkflowError(`workflow already belongs to series ${workflow.seriesId}`);
		}
		const updated = setSchedule(workflow.id, { ...input, seriesId }, { actor: "server" });
		// The server created this instance, so it already knows it: only the
		// instances the hub clones later are announced (D18).
		updateWorkflowSchedule(updated.id, { announcedAt: new Date().toISOString() }, { touch: false });
		return { localId: updated.id };
	},
	"workflow.cancel_schedule": (command) => {
		const seriesId = parseSeriesId(command.payload);
		const live = liveSeriesInstance(seriesId);
		if (!live) {
			// Already cancelled here, or never scheduled on this client: either way
			// there is nothing left to run, which is what the server asked for.
			return { localId: listSeriesInstances(seriesId).at(-1)?.id };
		}
		if (live.managedBy !== "server") throw new WorkflowError(`series ${seriesId} is managed by this hub`);
		return { localId: cancelSchedule(live.id, { actor: "server" }).id };
	},
	"tcp-tool.upsert": (command) => {
		const resource = parseResourceEnvelope(command.payload);
		const tcp = upsertServerTcp(
			resource.id,
			{
				name: resource.name,
				tags: resource.data.tags,
				tools: resource.data.tools,
			},
			"workflow",
		);
		queueEvent({
			type: "tcp-tool.upserted",
			payload: { resource: { id: tcp.id, name: tcp.name, data: { tags: tcp.tags, tools: tcp.tools } } },
		});
		return {};
	},
	"tcp-tool.delete": (command) => {
		const resourceId = parseResourceId(command.payload);
		deleteTcp(resourceId, { allowServerManaged: true });
		queueEvent({
			type: "tcp-tool.deleted",
			payload: { resource_id: resourceId },
		});
		return {};
	},
	"resource-set.upsert": (command) => {
		const resource = parseResourceEnvelope(command.payload);
		const set = upsertServerResourceSet(
			resource.id,
			{
				name: resource.name,
				tags: resource.data.tags,
				resources: resource.data.resources,
			},
			"workflow",
		);
		queueEvent({
			type: "resource-set.upserted",
			payload: {
				resource: { id: set.id, name: set.name, data: { tags: set.tags, resources: set.resources } },
			},
		});
		return {};
	},
	"resource-set.delete": (command) => {
		const resourceId = parseResourceId(command.payload);
		deleteResourceSet(resourceId, { allowServerManaged: true });
		queueEvent({
			type: "resource-set.deleted",
			payload: { resource_id: resourceId },
		});
		return {};
	},
};

async function dispatchCommand(
	command: SyncCommand,
	hubConfig: HubConfig,
	log: SyncTickOptions["log"],
): Promise<HandlerResult> {
	const handler = COMMAND_HANDLERS[command.type as SyncCommandType];
	if (!handler) throw new WorkflowError(`unsupported command type '${command.type}'`);
	return handler(command, hubConfig, log);
}

/**
 * Apply one sync command with idempotency: a duplicate command_id is a no-op
 * (the handler is not re-run; the prior local_id is returned, and so is the
 * prior result data, so a command whose first ack was lost — the server sends
 * it again — is still acknowledged with what it did, e.g. contract row S3's
 * `{ resumed, quota_wait }`).
 */
export async function executeSyncCommand(
	command: SyncCommand,
	hubConfig: HubConfig,
	log?: SyncTickOptions["log"],
): Promise<CommandApplyResult> {
	const prior = getAppliedSyncCommand(command.id);
	if (prior) {
		const localId = prior.localId ?? resolveLocalWorkflowId(command.remote_id) ?? undefined;
		return { localId, noop: true, ...(prior.result ? { result: prior.result } : {}) };
	}
	const result = await dispatchCommand(command, hubConfig, log);
	markSyncCommandApplied(command.id, {
		localId: result.localId,
		remoteId: command.remote_id,
		type: command.type,
		...(result.result ? { result: result.result } : {}),
	});
	return { ...result, noop: false };
}

/**
 * One remote-sync cycle: register, heartbeat, poll/apply/ack commands, push events.
 */
export async function runSyncTick(options: SyncTickOptions = {}): Promise<void> {
	const config = options.config ?? loadEffectiveSyncConfig();
	if (!config.enabled) return;
	if (remoteAuth("sync:write").kind === "blocked") return;
	const fetchImpl = options.fetchImpl ?? fetch;
	const log = options.log;
	const hubConfig = options.hubConfig;
	if (!hubConfig) throw new Error("runSyncTick requires hubConfig");

	let token = config.token;
	if (remoteAuth("sync:write").kind === "device") token = await ensureRegistered(config, fetchImpl, log);
	else if (!token) token = await ensureRegistered(config, fetchImpl, log);

	await sendHeartbeat(config, token, fetchImpl, log);

	const commands = await pollCommands(config, token, fetchImpl);
	for (const command of commands) {
		try {
			const result = await executeSyncCommand(command, hubConfig, log);
			await ackCommand(
				config,
				token,
				command,
				{ status: "applied", localId: result.localId, ...(result.result ? { result: result.result } : {}) },
				fetchImpl,
			);
			if (!result.noop) {
				logMessage(log, `sync applied ${command.type} for remote ${command.remote_id}`);
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			logMessage(log, `sync command ${command.id} failed: ${message}`, "warning");
			const errorCode = err instanceof SyncCommandError ? err.code : undefined;
			await ackCommand(config, token, command, { status: "failed", error: message, ...(errorCode ? { errorCode } : {}) }, fetchImpl);
		}
	}

	await pushEvents(config, token, fetchImpl, log);
}

/** Seed status cache for workflows already on disk (daemon startup). */
export function initSyncStateCache(): void {
	// Re-read the persisted server capabilities (survives restarts).
	resetServerCapabilitiesCache();
	for (const workflow of listWorkflows()) {
		workflowStatusCache.set(workflow.id, workflow.status);
		if (workflow.origin !== "remote" || !workflow.remoteId) continue;
		const stepMap = getSyncStepMap(workflow.remoteId);
		for (const [stepKey, stepId] of Object.entries(stepMap)) {
			const step = listSteps(workflow.id).find((s) => s.id === stepId);
			if (!step) continue;
			stepStatusCache.set(`${workflow.remoteId}:${stepKey}`, step.status);
		}
	}
}

/** Reset in-memory sync state and the applied-command ledger (tests). */
export function resetSyncExecutorState(): void {
	commandExclusions = undefined;
	workflowStatusCache.clear();
	stepStatusCache.clear();
	scheduleSnapshotCache.clear();
	pendingEvents.length = 0;
	clearAppliedSyncCommands();
}

/** Copy of the queued, not-yet-pushed events (tests / diagnostics). */
export function pendingSyncEvents(): Array<{ type: string; remote_id?: string; payload: Record<string, unknown> }> {
	return pendingEvents.map((e) => ({ type: e.type, remote_id: e.remote_id, payload: { ...e.payload } }));
}

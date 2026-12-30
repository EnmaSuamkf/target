/**
 * Thin typed wrapper over the hub's HTTP API (`hub/server.ts`).
 *
 * Two things it centralises, because getting them wrong is the main source of
 * confusing UI bugs:
 *
 * - **Auth.** Mutating routes accept either `Authorization: Bearer <adminToken>`
 *   or the login session cookie. When a token is stored in localStorage under
 *   `targetAdminToken` it is sent as Bearer (automation / legacy path); otherwise
 *   the session cookie from setup/login is used (desktop and browser after login).
 * - **Errors.** Every failure is normalised into `ApiError` carrying the
 *   server's `error` string, so callers show the real reason ("context already
 *   injected", "no_session_yet") instead of a bare status code.
 */
import type {
	AbortOutcome,
	Account,
	Adoptability,
	ArchivedFilter,
	ArchiveSettings,
	ArchiveSettingsInput,
	Attachment,
	AttachmentField,
	AuthStatus,
	CatalogSyncResult,
	CatalogSyncStatus,
	CloneWorkflowInput,
	Conversation,
	ConversationPreview,
	CreateWorkflowInput,
	DeletedTarget,
	DockerMountSettings,
	DockerMountSettingsInput,
	ModelSettings,
	ModelSettingsInput,
	DeviceLinkOutcome,
	DeviceLinkStatus,
	DockerFriendlySettings,
	DockerFriendlySettingsInput,
	DirListing,
	HostCapabilities,
	NotificationConnectionTestResult,
	NotificationSettings,
	NotificationSettingsInput,
	CopilotTokenStatus,
	SlackDeliverySettings,
	SlackDeliverySettingsInput,
	Recovery,
	ReportSettings,
	ReportSettingsInput,
	SyncSettings,
	OverridableStepStatus,
	OverridableWorkflowStatus,
	Runner,
	ScheduleInput,
	ScheduleNotice,
	SchedulePreview,
	ScheduleSpec,
	SessionInfo,
	ShortcutSettings,
	ShortcutSettingsInput,
	UiSettings,
	UiSettingsInput,
	PermissionsState,
	QuotaReading,
	QuotaRecheckResult,
	QuotaSettings,
	QuotaSettingsInput,
	Step,
	StepConfigInput,
	StepConversation,
	StepNote,
	StepNoteInput,
	Resource,
	ResourceSelection,
	ResourceSet,
	ResourceSetInput,
	MemoryFile,
	MemoryHistoryDetail,
	MemoryHistoryEntry,
	MemoryWriteResult,
	PipelineDetail,
	PipelineRun,
	PipelineSummary,
	PipelineValidationError,
	ResourceSetUsage,
	SecretSummary,
	Tcp,
	TcpBundle,
	TcpInput,
	TcpSelection,
	TcpUsage,
	Template,
	TemplateBundle,
	TemplateImportResult,
	TemplateInput,
	MilestoneInput,
	TargetArchivedFilter,
	TargetDetail,
	TargetInput,
	TargetLogInput,
	TargetReleaseInput,
	TargetSummary,
	Workflow,
	WorkflowScheduleDetail,
} from "./types.ts";

const TOKEN_KEY = "targetAdminToken";

export class ApiError extends Error {
	readonly status: number;
	/** The server's parsed body, when there was one — some errors carry more than the `error` string (e.g. `retryAfterSec` on a 429). */
	readonly payload: unknown;
	/** Role id the hub required, when the server answered 403 `{ error: "forbidden", permission }`. */
	readonly permission: string | null;
	/** Permission mode from that same 403 (`enforced` / `read_only`). */
	readonly mode: string | null;
	constructor(status: number, message: string, payload?: unknown) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.payload = payload;
		const body = payload && typeof payload === "object" ? (payload as { permission?: unknown; mode?: unknown }) : null;
		this.permission = status === 403 && typeof body?.permission === "string" ? body.permission : null;
		this.mode = status === 403 && typeof body?.mode === "string" ? body.mode : null;
	}
	/** True when the call failed only because the admin token is missing/wrong. */
	get isAuth(): boolean {
		return this.status === 401;
	}
	/** Seconds the server asked us to wait before retrying (429 answers). */
	get retryAfterSec(): number | null {
		if (this.status !== 429 || !this.payload || typeof this.payload !== "object") return null;
		const value = (this.payload as { retryAfterSec?: unknown }).retryAfterSec;
		return typeof value === "number" && Number.isFinite(value) ? value : null;
	}
}

/**
 * Called when any request is answered `401 login_required` — the session
 * expired (or was killed by a password reset in another browser) while the app
 * was open. App.tsx registers its "back to the login screen" transition here;
 * without it, an expired session would just look like every action failing.
 */
let authLostHandler: (() => void) | null = null;

export function setAuthLostHandler(handler: () => void): void {
	authLostHandler = handler;
}

export function getAdminToken(): string {
	try {
		return (localStorage.getItem(TOKEN_KEY) ?? "").trim();
	} catch {
		// Private mode / storage disabled — the app still works, it just has to
		// ask for the token again on every mutating action.
		return "";
	}
}

export function setAdminToken(token: string): void {
	try {
		localStorage.setItem(TOKEN_KEY, token.trim());
	} catch {
		// Non-fatal, see getAdminToken.
	}
}

export function clearAdminToken(): void {
	try {
		localStorage.removeItem(TOKEN_KEY);
	} catch {
		// Non-fatal, see getAdminToken.
	}
}

async function request<T>(path: string, init: RequestInit & { admin?: boolean; skipAuthLost?: boolean } = {}): Promise<T> {
	const { admin = false, skipAuthLost = false, headers, body, ...rest } = init;
	const finalHeaders = new Headers(headers);
	if (body !== undefined) finalHeaders.set("content-type", "application/json");
	if (admin) {
		const token = getAdminToken();
		// Bearer when present; otherwise rely on the login session cookie
		// (credentials: "same-origin" below). Server isAdmin() accepts either.
		if (token) finalHeaders.set("authorization", `Bearer ${token}`);
	}

	let res: Response;
	try {
		// credentials made explicit: the login session rides a cookie, and the
		// default (same-origin) is exactly right — stated so it survives refactors.
		res = await fetch(path, {
			...rest,
			headers: finalHeaders,
			credentials: "same-origin",
			...(body !== undefined ? { body } : {}),
		});
	} catch (err) {
		// Network-level failure (hub down, connection reset) never has a status.
		throw new ApiError(0, err instanceof Error ? err.message : String(err));
	}

	if (res.status === 204) return undefined as T;

	const payload = (await res.json().catch(() => null)) as unknown;
	if (!res.ok) {
		const message =
			payload && typeof payload === "object" && "error" in payload
				? String((payload as { error: unknown }).error)
				: `request failed (${res.status})`;
		if (!skipAuthLost && res.status === 401 && message === "login_required" && authLostHandler) authLostHandler();
		throw new ApiError(res.status, message, payload);
	}
	return payload as T;
}

const json = (value: unknown): string => JSON.stringify(value);

// --- workflows ---

/**
 * The workflow list. The hub hides archived workflows unless asked
 * (`archived` defaults to `exclude` server-side); the app shell passes
 * `include` so a selected archived workflow stays resolvable and the rail /
 * All workflows page can switch to their "Archived" filter without a refetch.
 */
export async function listWorkflows(options: { archived?: ArchivedFilter } = {}): Promise<Workflow[]> {
	const query = options.archived ? `?archived=${encodeURIComponent(options.archived)}` : "";
	const data = await request<{ workflows: Workflow[] }>(`/api/workflows${query}`);
	return data.workflows;
}

/**
 * What this host can actually run — which agent CLIs are installed, and which
 * sandboxes are usable — so the create form offers only those. One request for
 * both: the form needs them together and neither is useful on its own.
 *
 * Models are left out unless `models` is set. Listing them reads each CLI's
 * config and is what the "List models" button asks for; opening a workflow or
 * the create form must not pay for it.
 */
export async function listHostCapabilities(options?: { models?: boolean }): Promise<HostCapabilities> {
	const query = options?.models ? "?models=1" : "";
	return await request<HostCapabilities>(`/api/runners${query}`);
}

// --- conversations (the source a workflow can be created from) ---
//
// Admin-gated, unlike listHostCapabilities above: these return the CONTENT of the
// operator's own conversations, and the last one spawns a terminal on their
// desktop.

/**
 * This machine's `runner` conversations, newest first, with `total` — how many
 * exist, so the form can say when the list it's showing is not all of them.
 */
export function listConversations(runner: Runner): Promise<{ conversations: Conversation[]; total: number }> {
	return request<{ conversations: Conversation[]; total: number }>(
		`/api/conversations?runner=${encodeURIComponent(runner)}`,
		{ admin: true },
	);
}

/**
 * The tail of a conversation, so the operator can check where it got to before
 * committing a workflow to carrying on from there — plus whether it can be
 * carried on at all. Identification only: the workflow resumes the real session.
 */
export function previewConversation(
	runner: Runner,
	sessionId: string,
): Promise<{ conversation: Conversation; preview: ConversationPreview; adoptable: Adoptability }> {
	const query = `runner=${encodeURIComponent(runner)}&sessionId=${encodeURIComponent(sessionId)}`;
	return request<{ conversation: Conversation; preview: ConversationPreview; adoptable: Adoptability }>(
		`/api/conversations/preview?${query}`,
		{ admin: true },
	);
}

/**
 * Reopens the conversation in a terminal on this machine, so the operator can
 * see with their own eyes that it's the one they meant before creating a
 * workflow from it.
 */
export function openConversationTerminal(
	runner: Runner,
	sessionId: string,
): Promise<{ ok: true; sessionId: string; workdir: string }> {
	return request<{ ok: true; sessionId: string; workdir: string }>("/api/conversations/open-terminal", {
		method: "POST",
		admin: true,
		body: json({ runner, sessionId }),
	});
}

export function getWorkflow(id: string): Promise<{ workflow: Workflow; steps: Step[] }> {
	return request<{ workflow: Workflow; steps: Step[] }>(`/api/workflows/${id}`);
}

export async function createWorkflow(input: CreateWorkflowInput): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>("/api/workflows", {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.workflow;
}

export function deleteWorkflow(id: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/workflows/${id}`, { method: "DELETE", admin: true });
}

/**
 * Copies the workflow — every step in order, its context, its images — into a
 * new workflow with an agent of its own. Nothing a run produced comes across:
 * the clone is a draft with every step pending. Returns the clone, so the
 * caller can open it.
 *
 * `input` is what the clone dialog collected on the new-workflow form; it is
 * sent whole, empty fields included, because the endpoint reads an absent key
 * as "inherit the source's" and an empty one as "make it the default". Omit it
 * entirely to clone as-is, under "Clone - <name>".
 */
export async function cloneWorkflow(id: string, input?: CloneWorkflowInput): Promise<Workflow> {
	const data = await request<{ workflow: Workflow; steps: Step[] }>(`/api/workflows/${id}/clone`, {
		method: "POST",
		admin: true,
		...(input ? { body: json(input) } : {}),
	});
	return data.workflow;
}

/** Renames the workflow. Its agent, hook and status file keep the name they were created with. */
export async function renameWorkflow(id: string, name: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/name`, {
		method: "PATCH",
		admin: true,
		body: json({ name }),
	});
	return data.workflow;
}

/**
 * Files a finished (completed or failed) workflow away: hidden from the default
 * list and refused by start/resume/restart/step run until unarchived. 409
 * `not_archivable` for any other status.
 */
export async function archiveWorkflow(id: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/archive`, {
		method: "POST",
		admin: true,
	});
	return data.workflow;
}

/** Brings an archived workflow back into the list so it can run again. */
export async function unarchiveWorkflow(id: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/unarchive`, {
		method: "POST",
		admin: true,
	});
	return data.workflow;
}

// --- schedules ---

/** The workflow's schedule series (null when never scheduled) and the series' instances. */
export async function getWorkflowSchedule(id: string): Promise<WorkflowScheduleDetail> {
	return request<WorkflowScheduleDetail>(`/api/workflows/${id}/schedule`);
}

/**
 * Schedules a workflow, or changes the schedule of its armed instance. Needs
 * client.workflows.execute AND client.workflows.manage. 400 `invalid_schedule`
 * carries `fields` in the error payload; 409 `server_managed` for a series the
 * server owns.
 */
export async function setWorkflowSchedule(id: string, input: ScheduleInput): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/schedule`, {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.workflow;
}

/** Cancels the schedule: the armed instance becomes a normal workflow again. */
export async function cancelWorkflowSchedule(id: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/schedule`, {
		method: "DELETE",
		admin: true,
	});
	return data.workflow;
}

/**
 * A missed `once` (the hub was offline at its time) waits for one of three
 * choices. Run now starts it — the one manual run an unfired scheduled instance
 * allows; Reschedule re-arms it at a new time; Dismiss gives up on it and it
 * becomes a normal workflow. Each answers 409 `not_missed` when it no longer is.
 */
export async function runMissedScheduleNow(id: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/schedule/run-now`, { method: "POST", admin: true });
	return data.workflow;
}

export async function rescheduleMissedSchedule(id: string, input: ScheduleInput): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/schedule/reschedule`, {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.workflow;
}

export async function dismissMissedSchedule(id: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/schedule/dismiss`, { method: "POST", admin: true });
	return data.workflow;
}

/** The schedule notices nobody has acknowledged yet, newest first. */
export async function listScheduleNotices(): Promise<ScheduleNotice[]> {
	const data = await request<{ notices: ScheduleNotice[] }>("/api/schedule-notices?unacknowledged=1");
	return data.notices;
}

/** Acknowledges a notice: it leaves the banner. Changes nothing about any workflow. */
export async function acknowledgeScheduleNotice(id: string): Promise<ScheduleNotice> {
	const data = await request<{ notice: ScheduleNotice }>(`/api/schedule-notices/${id}/ack`, { method: "POST", admin: true });
	return data.notice;
}

/** The next (up to) three runs a schedule would produce — nothing is saved. */
export async function previewSchedule(spec: ScheduleSpec, timezone: string): Promise<SchedulePreview> {
	return request<SchedulePreview>("/api/schedule/preview", {
		method: "POST",
		admin: true,
		body: json({ spec, timezone }),
	});
}

/**
 * `start` / `resume` / `restart` carry the step selection; `pause` ignores it.
 * An empty `stepIds` means "run nothing" — a deliberate no-op, not "run
 * everything" (see `setStepSelection` in hub/db.ts).
 */
export async function runWorkflowAction(
	id: string,
	action: "start" | "pause" | "resume" | "restart",
	stepIds: string[] = [],
): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/${action}`, {
		method: "POST",
		admin: true,
		body: json({ stepIds }),
	});
	return data.workflow;
}

/**
 * Syncs the run selection with the checkboxes as they stand right now — called
 * on every toggle, so a step unticked mid-run is really skipped by the engine
 * (and a pending one ticked mid-run is really picked up). Writes the flags and
 * nothing else: it never starts, stops or re-derives anything.
 */
export async function setStepSelection(
	id: string,
	stepIds: string[],
	options?: { allowShrink?: boolean },
): Promise<Step[]> {
	const data = await request<{ steps: Step[] }>(`/api/workflows/${id}/selection`, {
		method: "PUT",
		admin: true,
		body: json({ stepIds, allowShrink: options?.allowShrink !== false }),
	});
	return data.steps;
}

/** Editable only until it's been injected; the server answers 400 after that. */
export async function setConversationContext(id: string, conversationContext: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/context`, {
		method: "PATCH",
		admin: true,
		body: json({ conversationContext }),
	});
	return data.workflow;
}

/**
 * Forces the workflow's status by hand — for when the engine's verdict is
 * wrong (a run that ran out of tokens, a callback that never landed). It
 * doesn't run anything; it only records the status, and the hub then leaves
 * that status alone until the workflow is run again. Refused (400) while a step
 * is still in flight.
 */
export async function setWorkflowStatus(id: string, status: OverridableWorkflowStatus): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${id}/status`, {
		method: "POST",
		admin: true,
		body: json({ status }),
	});
	return data.workflow;
}

export function getSessionInfo(id: string): Promise<SessionInfo> {
	return request<SessionInfo>(`/api/workflows/${id}/session-info`);
}

/** Spawns a real terminal on the operator's machine — hence admin-gated. */
export function openTerminal(id: string): Promise<unknown> {
	return request<unknown>(`/api/workflows/${id}/open-terminal`, { method: "POST", admin: true });
}

// --- steps ---

/**
 * Appends a step, or — with `afterStepId` — threads one in directly after that
 * step, pushing the rest down. The second form is how a step is added from the
 * one held at its manual-review gate: the new step lands next in the run, so the
 * Continue that releases the gate dispatches it before whatever followed.
 */
export async function addStep(workflowId: string, input: StepConfigInput, afterStepId?: string): Promise<Step> {
	const data = await request<{ step: Step }>(`/api/workflows/${workflowId}/steps`, {
		method: "POST",
		admin: true,
		body: json(afterStepId ? { ...input, afterStepId } : input),
	});
	return data.step;
}

export async function editStep(workflowId: string, stepId: string, input: StepConfigInput): Promise<Step> {
	const data = await request<{ step: Step }>(`/api/workflows/${workflowId}/steps/${stepId}`, {
		method: "PATCH",
		admin: true,
		body: json(input),
	});
	return data.step;
}

export async function addStepNote(
	workflowId: string,
	stepId: string,
	input: StepNoteInput,
): Promise<StepNote> {
	const data = await request<{ note: StepNote }>(`/api/workflows/${workflowId}/steps/${stepId}/notes`, {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.note;
}

export async function editStepNote(
	workflowId: string,
	stepId: string,
	noteId: string,
	input: StepNoteInput,
): Promise<StepNote> {
	const data = await request<{ note: StepNote }>(`/api/workflows/${workflowId}/steps/${stepId}/notes/${noteId}`, {
		method: "PATCH",
		admin: true,
		body: json(input),
	});
	return data.note;
}

export function removeStepNote(workflowId: string, stepId: string, noteId: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/workflows/${workflowId}/steps/${stepId}/notes/${noteId}`, {
		method: "DELETE",
		admin: true,
	});
}

export function removeStep(workflowId: string, stepId: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/workflows/${workflowId}/steps/${stepId}`, { method: "DELETE", admin: true });
}

/**
 * Moves a step one place earlier (`up`) or later (`down`), swapping it with its
 * neighbour. Only a pending step can move, and only past another pending one —
 * anything else answers 400, which is why the arrows are disabled rather than
 * hidden on a step that has already run. Returns the whole reordered list,
 * since a swap changes two rows.
 */
export async function moveStep(workflowId: string, stepId: string, direction: "up" | "down"): Promise<Step[]> {
	const data = await request<{ steps: Step[] }>(`/api/workflows/${workflowId}/steps/${stepId}/move`, {
		method: "POST",
		admin: true,
		body: json({ direction }),
	});
	return data.steps;
}

/**
 * Runs one step now, outside the sequential order (the old ▶ dispatch). Used to
 * retry a step after Abort cleared a stuck queue, or to re-run a failed step
 * without restarting the whole workflow.
 */
export async function runStep(workflowId: string, stepId: string): Promise<Step> {
	const data = await request<{ step: Step }>(`/api/workflows/${workflowId}/steps/${stepId}/run`, {
		method: "POST",
		admin: true,
	});
	return data.step;
}

/**
 * Releases a step held at its manual-review gate: it goes `done` and the
 * workflow resumes. Only a `waiting` step can be continued — anything else
 * answers 400, which is why the button only appears on that status.
 */
export async function continueStep(workflowId: string, stepId: string): Promise<Step> {
	const data = await request<{ step: Step }>(`/api/workflows/${workflowId}/steps/${stepId}/continue`, {
		method: "POST",
		admin: true,
	});
	return data.step;
}

/**
 * Forces one step's status by hand: "the agent did do this" (`done`), "it
 * didn't" (`failed`) or "put it back in the queue" (`pending`). Never
 * re-dispatches the step — a step corrected to `done` is not re-run, and one
 * put back to `pending` only runs on the next Start. Refused (400) while the
 * step has a job in flight; abort it first.
 */
export async function setStepStatus(
	workflowId: string,
	stepId: string,
	status: OverridableStepStatus,
): Promise<Step> {
	const data = await request<{ step: Step }>(`/api/workflows/${workflowId}/steps/${stepId}/status`, {
		method: "POST",
		admin: true,
		body: json({ status }),
	});
	return data.step;
}

/**
 * Opens a terminal resuming THIS step's own session, rather than the workflow's
 * most recent one — what "talk to the agent about this step" means when the step
 * is held for review and a newer session may already exist. Answers 400
 * `no_session_yet` for a step that never reported one.
 */
export function openStepTerminal(workflowId: string, stepId: string): Promise<unknown> {
	return request<unknown>(`/api/workflows/${workflowId}/steps/${stepId}/open-terminal`, {
		method: "POST",
		admin: true,
	});
}

/**
 * Reads a step's own conversation without opening anything. Admin-gated like
 * `openStepTerminal` above: it returns what was said in it.
 */
export function getStepConversation(workflowId: string, stepId: string): Promise<StepConversation> {
	return request<StepConversation>(`/api/workflows/${workflowId}/steps/${stepId}/conversation`, { admin: true });
}

/**
 * Force-fails a step whose dispatch never called back, preserving its session —
 * and, on a step held at its manual-review gate, refuses the result instead:
 * the step fails and the workflow stops with it. Same route either way; the
 * server decides from the step's status.
 */
export async function abortStep(
	workflowId: string,
	stepId: string,
): Promise<{ workflow: Workflow; abort: AbortOutcome | null }> {
	// `abort` is absent when a step held at its manual-review gate is rejected
	// (nothing was running to stop) and null-safe for an older hub.
	const data = await request<{ workflow: Workflow; abort?: AbortOutcome | null }>(
		`/api/workflows/${workflowId}/steps/${stepId}/abort`,
		{ method: "POST", admin: true },
	);
	return { workflow: data.workflow, abort: data.abort ?? null };
}

/**
 * Appends all of a template's steps, whether or not the workflow already has steps worded the same way.
 *
 * The hub refuses a template with a standalone step that asks for more than the
 * workflow has, unless `acceptBypassRisk` says the operator agreed to it.
 */
export function addStepsFromTemplate(
	workflowId: string,
	templateId: string,
	options?: { acceptBypassRisk?: boolean },
): Promise<{ workflow: Workflow; steps: Step[]; added: number }> {
	return request<{ workflow: Workflow; steps: Step[]; added: number }>(
		`/api/workflows/${workflowId}/steps/from-template`,
		{
			method: "POST",
			admin: true,
			body: json({ templateId, ...(options?.acceptBypassRisk ? { acceptBypassRisk: true } : {}) }),
		},
	);
}

// --- attachments (images pinned to a text input) ---

/**
 * Reads a `File` as the bare base64 the upload route wants.
 *
 * FileReader's `readAsDataURL` is the only way to get base64 out of a File
 * without hand-rolling a Uint8Array→base64 loop, so the `data:...;base64,`
 * prefix is stripped here rather than shipped (the server tolerates either, but
 * sending the bare payload keeps the request smaller and the intent obvious).
 */
function fileToBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(new ApiError(0, `could not read ${file.name}`));
		reader.onload = () => {
			const result = String(reader.result ?? "");
			const comma = result.indexOf(",");
			resolve(comma === -1 ? result : result.slice(comma + 1));
		};
		reader.readAsDataURL(file);
	});
}

/**
 * Pins one image to a text input of a workflow.
 *
 * `stepId` must be omitted for `field: "context"` and given for the two
 * per-step fields — the server rejects the mismatch, since an attachment on the
 * wrong owner is one no prompt would ever read.
 */
export async function uploadAttachment(
	workflowId: string,
	input: { field: AttachmentField; stepId?: string | null; file: File },
): Promise<Attachment> {
	const data = await fileToBase64(input.file);
	const payload = await request<{ attachment: Attachment }>(`/api/workflows/${workflowId}/attachments`, {
		method: "POST",
		admin: true,
		body: json({
			field: input.field,
			...(input.stepId ? { stepId: input.stepId } : {}),
			filename: input.file.name || "image",
			// A pasted screenshot's File has the right type but an empty name, so the
			// mime has to come from the File rather than be guessed from the name.
			mime: input.file.type,
			data,
		}),
	});
	return payload.attachment;
}

export function deleteAttachment(id: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/attachments/${id}`, { method: "DELETE", admin: true });
}

// --- filesystem (directory picker) ---

/**
 * Lists the subdirectories of `path` on the hub's machine. Empty path (or
 * "~") starts at the hub user's home. Admin-gated: it exposes filesystem
 * structure, so it needs the same token as every mutating route.
 *
 * `withFiles` adds the directory's regular files — what RCI's resource picker
 * needs to show a SKILL.md, and what the workdir picker has no use for.
 */
export function listDirs(path?: string, withFiles = false): Promise<DirListing> {
	const params = new URLSearchParams();
	if (path && path.trim() !== "") params.set("path", path.trim());
	if (withFiles) params.set("files", "1");
	const query = params.size > 0 ? `?${params.toString()}` : "";
	return request<DirListing>(`/api/fs/dirs${query}`, { admin: true });
}

// --- templates ---

/**
 * `q` filters server-side on name and tags. The templates view still filters
 * locally as you type (instant, no round-trip) and only uses this for the
 * initial load, but the parameter is here because the API supports it.
 */
export async function listTemplates(q?: string): Promise<Template[]> {
	const query = q && q.trim() !== "" ? `?q=${encodeURIComponent(q.trim())}` : "";
	const data = await request<{ templates: Template[] }>(`/api/templates${query}`);
	return data.templates;
}

export async function createTemplate(input: TemplateInput): Promise<Template> {
	const data = await request<{ template: Template }>("/api/templates", {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.template;
}

export async function updateTemplate(id: string, input: TemplateInput): Promise<Template> {
	const data = await request<{ template: Template }>(`/api/templates/${id}`, {
		method: "PATCH",
		admin: true,
		body: json(input),
	});
	return data.template;
}

export function deleteTemplate(id: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/templates/${id}`, { method: "DELETE", admin: true });
}

/**
 * The export bundle for one template. Fetched as JSON rather than linked to
 * directly: the route is behind the login session, and it's the caller that
 * turns the bundle into a downloaded file (see `downloadJson` in TemplatesView),
 * so the same call also serves anything that just wants to look at the shape.
 */
export function exportTemplate(id: string): Promise<TemplateBundle> {
	return request<TemplateBundle>(`/api/templates/${id}/export`);
}

/** The same envelope, holding every template on this hub. */
export function exportAllTemplates(): Promise<TemplateBundle> {
	return request<TemplateBundle>("/api/templates/export");
}

/**
 * Stores a bundle's templates as new ones and returns what the import did — the
 * templates with fresh ids (a colliding name disambiguated by the hub), the
 * embedded pipelines (`created` untrusted, or `reused` when identical text was
 * already here) and the warnings. `bundle` is whatever was parsed out of the
 * chosen file: the hub validates it and answers 400 with the reason
 * (`unknown_kind`, `unsupported_schema_version`, `invalid_bundle`), or
 * `invalid_pipeline` when an embedded pipeline does not validate.
 */
export async function importTemplates(bundle: unknown): Promise<TemplateImportResult> {
	return request<TemplateImportResult>("/api/templates/import", {
		method: "POST",
		admin: true,
		body: json(bundle),
	});
}

// --- tcps ---

export async function listTcps(q?: string): Promise<Tcp[]> {
	const query = q && q.trim() !== "" ? `?q=${encodeURIComponent(q.trim())}` : "";
	const data = await request<{ tcps: Tcp[] }>(`/api/tcps${query}`);
	return data.tcps;
}

export async function createTcp(input: TcpInput): Promise<Tcp> {
	const data = await request<{ tcp: Tcp }>("/api/tcps", { method: "POST", admin: true, body: json(input) });
	return data.tcp;
}

export async function updateTcp(id: string, input: TcpInput): Promise<Tcp> {
	const data = await request<{ tcp: Tcp }>(`/api/tcps/${id}`, { method: "PATCH", admin: true, body: json(input) });
	return data.tcp;
}

export async function getTcpUsage(id: string, toolNames?: string[]): Promise<TcpUsage> {
	const query =
		toolNames && toolNames.length > 0 ? `?tools=${encodeURIComponent(toolNames.join(","))}` : "";
	const data = await request<{ usage: TcpUsage }>(`/api/tcps/${id}/usage${query}`);
	return data.usage;
}

export function deleteTcp(id: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/tcps/${id}`, { method: "DELETE", admin: true });
}

export function exportTcp(id: string): Promise<TcpBundle> {
	return request<TcpBundle>(`/api/tcps/${id}/export`);
}

export function exportAllTcps(): Promise<TcpBundle> {
	return request<TcpBundle>("/api/tcps/export");
}

export async function importTcps(bundle: unknown): Promise<Tcp[]> {
	const data = await request<{ tcps: Tcp[] }>("/api/tcps/import", { method: "POST", admin: true, body: json(bundle) });
	return data.tcps;
}

export async function setWorkflowTcpSelections(workflowId: string, tcpSelections: TcpSelection[]): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/tcps`, {
		method: "PATCH",
		admin: true,
		body: json({ tcpSelections }),
	});
	return data.workflow;
}

/** @deprecated Sends whole-pack selections only. Prefer setWorkflowTcpSelections. */
export async function setWorkflowTcps(workflowId: string, tcpIds: string[]): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/tcps`, {
		method: "PATCH",
		admin: true,
		body: json({ tcpIds }),
	});
	return data.workflow;
}

// --- resource sets (RCI) ---

export async function listResourceSets(q?: string): Promise<ResourceSet[]> {
	const query = q ? `?q=${encodeURIComponent(q)}` : "";
	const data = await request<{ resourceSets: ResourceSet[] }>(`/api/resourcesets${query}`);
	return data.resourceSets;
}

export async function createResourceSet(input: ResourceSetInput): Promise<ResourceSet> {
	const data = await request<{ resourceSet: ResourceSet }>("/api/resourcesets", { method: "POST", admin: true, body: json(input) });
	return data.resourceSet;
}

export async function updateResourceSet(id: string, input: ResourceSetInput): Promise<ResourceSet> {
	const data = await request<{ resourceSet: ResourceSet }>(`/api/resourcesets/${id}`, {
		method: "PATCH",
		admin: true,
		body: json(input),
	});
	return data.resourceSet;
}

export async function getResourceSetUsage(id: string, resourceNames?: string[]): Promise<ResourceSetUsage> {
	const query = resourceNames && resourceNames.length > 0 ? `?resources=${encodeURIComponent(resourceNames.join(","))}` : "";
	const data = await request<{ usage: ResourceSetUsage }>(`/api/resourcesets/${id}/usage${query}`);
	return data.usage;
}

export function deleteResourceSet(id: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/resourcesets/${id}`, { method: "DELETE", admin: true });
}

/**
 * Reads resources off the hub's machine — a folder of resources, one resource folder, or
 * a SKILL.md — and returns them without storing anything. The set editor merges
 * what comes back into the set it is editing; saving that set is the only write.
 */
export async function scanResources(path: string): Promise<{ suggestedName: string; resources: Resource[] }> {
	return request<{ suggestedName: string; resources: Resource[] }>("/api/resourcesets/scan", {
		method: "POST",
		admin: true,
		body: json({ path }),
	});
}

export async function setWorkflowResourceSelections(
	workflowId: string,
	resourceSelections: ResourceSelection[],
): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/resourcesets`, {
		method: "PATCH",
		admin: true,
		body: json({ resourceSelections }),
	});
	return data.workflow;
}

// --- settings ---

export function syncServerResources(): Promise<CatalogSyncResult> {
	return request<CatalogSyncResult>("/api/catalog/sync", { method: "POST", admin: true });
}

export function getCatalogSyncStatus(): Promise<CatalogSyncStatus> {
	// The 2s poll calls this while signed out (landing, login). A 401 must not
	// trip the session-lost handler — that would bounce the page every tick.
	return request<CatalogSyncStatus>("/api/catalog/sync/status", { skipAuthLost: true });
}

export async function getDeviceLinkStatus(): Promise<DeviceLinkStatus> {
	const data = await request<{ status: DeviceLinkStatus }>("/api/device-link", { admin: true });
	return data.status;
}

/** Owner-role mode for the UI. Admin-gated, not role-gated. */
export async function getPermissions(): Promise<PermissionsState> {
	return request<PermissionsState>("/api/permissions", { admin: true });
}

export async function startDeviceLink(input: { origin: string; deviceName?: string }): Promise<DeviceLinkOutcome> {
	const data = await request<{ outcome: DeviceLinkOutcome }>("/api/device-link/start", {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.outcome;
}

export async function pollDeviceLink(): Promise<DeviceLinkOutcome> {
	const data = await request<{ outcome: DeviceLinkOutcome }>("/api/device-link/poll", { method: "POST", admin: true });
	return data.outcome;
}

export async function cancelDeviceLink(): Promise<DeviceLinkOutcome> {
	const data = await request<{ outcome: DeviceLinkOutcome }>("/api/device-link", { method: "DELETE", admin: true });
	return data.outcome;
}

/** Notification preferences: the master switch plus the config it gates. */
export async function getNotificationSettings(): Promise<NotificationSettings> {
	const data = await request<{ settings: NotificationSettings }>("/api/settings/notifications");
	return data.settings;
}

/**
 * Replaces the stored preferences. The server refuses `enabled: true` with an
 * empty Slack username (400), so the Settings form validates that inline first
 * rather than relying on the round-trip to say no.
 */
export async function saveNotificationSettings(input: NotificationSettingsInput): Promise<NotificationSettings> {
	const data = await request<{ settings: NotificationSettings }>("/api/settings/notifications", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

/**
 * Slack delivery credentials. Without `admin: true`, the response is flags-only
 * (no raw tokens). Settings should pass `{ admin: true }` so effective xoxc/xoxd
 * are returned for seeding the password fields.
 */
export async function getSlackDeliverySettings(
	opts: { admin?: boolean } = {},
): Promise<SlackDeliverySettings> {
	const data = await request<{ settings: SlackDeliverySettings }>(
		"/api/settings/notifications/slack-credentials",
		opts.admin ? { admin: true } : {},
	);
	return data.settings;
}

/**
 * Replaces stored Slack delivery tokens. Empty / omitted fields keep the
 * previously saved secret. Response is flags-only (no raw tokens).
 */
export async function saveSlackDeliverySettings(
	input: SlackDeliverySettingsInput,
): Promise<SlackDeliverySettings> {
	const data = await request<{ settings: SlackDeliverySettings }>(
		"/api/settings/notifications/slack-credentials",
		{
			method: "PUT",
			admin: true,
			body: json(input),
		},
	);
	return data.settings;
}

// --- Copilot token (copilot + docker workflows) ---
//
// None of these ever returns the token: the status is non-secret facts, and the
// PUT answers with that same status. The pasted value goes out once, in the body.

/** What the hub would use as the GitHub token for copilot in docker, and what is missing. */
export async function getCopilotTokenStatus(): Promise<CopilotTokenStatus> {
	const data = await request<{ status: CopilotTokenStatus }>("/api/copilot/token-status", { admin: true });
	return data.status;
}

/** Stores a pasted token in Settings. The hub rejects classic `ghp_` tokens (400). */
export async function saveCopilotToken(token: string): Promise<CopilotTokenStatus> {
	const data = await request<{ status: CopilotTokenStatus }>("/api/settings/copilot-token", {
		method: "PUT",
		admin: true,
		body: json({ token }),
	});
	return data.status;
}

export async function deleteCopilotToken(): Promise<CopilotTokenStatus> {
	const data = await request<{ status: CopilotTokenStatus }>("/api/settings/copilot-token", {
		method: "DELETE",
		admin: true,
	});
	return data.status;
}

/** Opens a terminal on the hub's machine running `gh auth login --web`; 202 once it launched. */
export function startGhLogin(): Promise<{ opened: true }> {
	return request<{ opened: true }>("/api/copilot/gh-login", { method: "POST", admin: true });
}

/**
 * Sends a one-shot Slack connection-test DM via
 * POST /api/settings/notifications/test. Optional `username` tests an unsaved
 * draft handle; otherwise the saved notification username is used. Does not
 * persist settings.
 */
export async function testNotificationConnection(
	input?: { username?: string },
): Promise<NotificationConnectionTestResult> {
	return request<NotificationConnectionTestResult>("/api/settings/notifications/test", {
		method: "POST",
		admin: true,
		body: json(input ?? {}),
	});
}

/** Keyboard-shortcut bindings: one key per action. */
export async function getShortcutSettings(): Promise<ShortcutSettings> {
	const data = await request<{ settings: ShortcutSettings }>("/api/settings/shortcuts");
	return data.settings;
}

/**
 * Replaces the stored bindings. The server refuses a set where two actions
 * share a key (400), so the Settings form checks for that clash inline first.
 */
export async function saveShortcutSettings(input: ShortcutSettingsInput): Promise<ShortcutSettings> {
	const data = await request<{ settings: ShortcutSettings }>("/api/settings/shortcuts", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

/** Activity-reporting preferences: ingest URL and related knobs. */
export async function getReportSettings(): Promise<ReportSettings> {
	const data = await request<{ settings: ReportSettings }>("/api/settings/report");
	return data.settings;
}

/**
 * Replaces the stored activity-reporting preferences. The server refuses
 * `enabled: true` with an empty URL (400).
 */
export async function saveReportSettings(input: ReportSettingsInput): Promise<ReportSettings> {
	const data = await request<{ settings: ReportSettings }>("/api/settings/report", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

export async function getSyncSettings(): Promise<SyncSettings> {
	const data = await request<{ settings: SyncSettings }>("/api/settings/sync");
	return data.settings;
}

export async function saveSyncSettings(input: { enabled: boolean }): Promise<SyncSettings> {
	const data = await request<{ settings: SyncSettings }>("/api/settings/sync", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

/** Settings view alias — keeps the linked-consent contract off that file. */
export async function writeSyncEnabled(enabled: boolean): Promise<SyncSettings> {
	return saveSyncSettings({ enabled });
}

/** Docker-friendly hub networking toggle (restart required after save). */
export async function getDockerFriendlySettings(): Promise<DockerFriendlySettings> {
	const data = await request<{ settings: DockerFriendlySettings }>("/api/settings/docker-friendly");
	return data.settings;
}

/**
 * Replaces the docker-friendly networking preference. The listen address only
 * changes after a hub restart.
 */
export async function saveDockerFriendlySettings(
	input: DockerFriendlySettingsInput,
): Promise<DockerFriendlySettings> {
	const data = await request<{ settings: DockerFriendlySettings }>("/api/settings/docker-friendly", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

export async function getDockerMountSettings(): Promise<DockerMountSettings> {
	const data = await request<{ settings: DockerMountSettings }>("/api/settings/docker-mounts");
	return data.settings;
}

const DEFAULT_UI_SETTINGS: UiSettings = {
	showTcpCatalog: false,
	showRciCatalog: false,
	updatedAt: null,
};

/** UI catalog visibility (TCP / RCI header nav). */
export async function getUiSettings(): Promise<UiSettings> {
	try {
		const data = await request<{ settings: UiSettings }>("/api/settings/ui");
		return data.settings;
	} catch (err) {
		// Hubs started before this route existed answer 404 — use defaults (both
		// catalogs hidden) so the rest of Settings (and the app) still loads.
		if (err instanceof ApiError && err.status === 404) return DEFAULT_UI_SETTINGS;
		throw err;
	}
}

export async function saveUiSettings(input: UiSettingsInput): Promise<UiSettings> {
	const data = await request<{ settings: UiSettings }>("/api/settings/ui", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

const DEFAULT_ARCHIVE_SETTINGS: ArchiveSettings = {
	archive_after_days: 30,
	updatedAt: null,
};

/** Auto-archive: completed/failed workflows idle this many days are archived; 0 = off. */
export async function getArchiveSettings(): Promise<ArchiveSettings> {
	try {
		const data = await request<{ settings: ArchiveSettings }>("/api/settings/archive");
		return data.settings;
	} catch (err) {
		// Hubs started before this route existed answer 404 — fall back to the
		// server default so the rest of Settings still loads.
		if (err instanceof ApiError && err.status === 404) return DEFAULT_ARCHIVE_SETTINGS;
		throw err;
	}
}

export async function saveArchiveSettings(input: ArchiveSettingsInput): Promise<ArchiveSettings> {
	const data = await request<{ settings: ArchiveSettings }>("/api/settings/archive", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

export async function saveDockerMountSettings(input: DockerMountSettingsInput): Promise<DockerMountSettings> {
	const data = await request<{ settings: DockerMountSettings }>("/api/settings/docker-mounts", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

export async function getModelSettings(): Promise<ModelSettings> {
	const data = await request<{ settings: ModelSettings }>("/api/settings/models");
	return data.settings;
}

export async function saveModelSettings(input: ModelSettingsInput): Promise<ModelSettings> {
	const data = await request<{ settings: ModelSettings }>("/api/settings/models", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
	return data.settings;
}

/** Sets a workflow's model (empty string = CLI default). Applies from its next spawn. */
export async function updateWorkflowModel(workflowId: string, model: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/model`, {
		method: "PATCH",
		admin: true,
		body: json({ model }),
	});
	return data.workflow;
}

/**
 * Sets the model the workflow's Failure recovery agent runs with (empty string
 * = CLI default; the hub stores null). The hub keeps its `<agentName>-recovery`
 * hook in step with it.
 */
export async function updateWorkflowRecoveryModel(workflowId: string, recoveryModel: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/recovery-model`, {
		method: "PATCH",
		admin: true,
		body: json({ recoveryModel: recoveryModel === "" ? null : recoveryModel }),
	});
	return data.workflow;
}

/**
 * Sets the reasoning effort the workflow's agent runs with (empty string = the
 * CLI default; the hub stores null). Applies from its next spawn; the model is
 * left as it is.
 */
export async function updateWorkflowEffort(workflowId: string, effort: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/effort`, {
		method: "PATCH",
		admin: true,
		body: json({ effort: effort === "" ? null : effort }),
	});
	return data.workflow;
}

/**
 * Sets the reasoning effort of the workflow's Failure recovery (empty string =
 * the CLI default, never the workflow's own effort). The hub keeps its
 * `<agentName>-recovery` hook in step with it.
 */
export async function updateWorkflowRecoveryEffort(workflowId: string, recoveryEffort: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/recovery-effort`, {
		method: "PATCH",
		admin: true,
		body: json({ recoveryEffort: recoveryEffort === "" ? null : recoveryEffort }),
	});
	return data.workflow;
}

/** The body of PATCH /api/workflows/:id/agent: the new agent, its model and its effort, null = its CLI default (contract B1). */
export interface WorkflowAgentInput {
	runner: string;
	model: string | null;
	effort: string | null;
}

/**
 * Changes the workflow's agent with its model and effort in ONE request. `applied` is true when it took effect at
 * once; false when the change waits for the work in flight to end (`workflow.agentChange`).
 */
export async function setWorkflowAgent(workflowId: string, input: WorkflowAgentInput): Promise<{ workflow: Workflow; applied: boolean }> {
	return request<{ workflow: Workflow; applied: boolean }>(`/api/workflows/${workflowId}/agent`, {
		method: "PATCH",
		admin: true,
		body: json(input),
	});
}

/** Cancels the change of agent waiting for the work in flight (DELETE .../agent). 409 when none is pending. */
export async function cancelWorkflowAgent(workflowId: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/agent`, { method: "DELETE", admin: true });
	return data.workflow;
}

/** The body of POST .../steps/:stepId/retry-agent (contract B4). */
export interface RetryStepWithAgentInput {
	scope: "step" | "workflow";
	runner: string;
	model: string | null;
	effort: string | null;
}

/** Retries a failed step with another agent: only this step, or from here on. */
export async function retryStepWithAgent(
	workflowId: string,
	stepId: string,
	input: RetryStepWithAgentInput,
): Promise<{ step: Step; workflow: Workflow; applied: boolean | null }> {
	return request<{ step: Step; workflow: Workflow; applied: boolean | null }>(
		`/api/workflows/${workflowId}/steps/${stepId}/retry-agent`,
		{ method: "POST", admin: true, body: json(input) },
	);
}

/** The body of PATCH /api/workflows/:id/recovery-agent (contract B5): null runner = the workflow's own agent. */
export interface RecoveryAgentInput {
	recoveryRunner: string | null;
	recoveryModel: string | null;
	recoveryEffort: string | null;
}

/** Sets the agent the Failure recovery runs with, with its model and effort, in one request. */
export async function updateWorkflowRecoveryAgent(workflowId: string, input: RecoveryAgentInput): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/recovery-agent`, {
		method: "PATCH",
		admin: true,
		body: json(input),
	});
	return data.workflow;
}

/** The workflow's Failure recovery history, oldest first. */
export async function listRecoveries(workflowId: string): Promise<Recovery[]> {
	const data = await request<{ recoveries: Recovery[] }>(`/api/workflows/${workflowId}/recoveries`, { admin: true });
	return data.recoveries;
}

/** Stops the running Failure recovery; the hub settles it as gave up (the step stays failed). */
export async function abortRecovery(workflowId: string): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/recovery/abort`, {
		method: "POST",
		admin: true,
	});
	return data.workflow;
}

/**
 * Rechecks a workflow's quota wait now (POST …/quota-wait/recheck, contract row
 * G4): the hub reads the deferred launch's quota with refresh. Still over the
 * threshold → `{ resumed: false, quotaWait }` (updated); otherwise the deferred
 * launch starts, once → `{ resumed: true, quotaWait: null }`. A wait the
 * operator paused only records the reading (Resume launches it). A workflow
 * without a wait answers 409 `no_quota_wait`. Same permission as Resume.
 */
export async function recheckQuotaWait(workflowId: string): Promise<QuotaRecheckResult> {
	return await request<QuotaRecheckResult>(`/api/workflows/${workflowId}/quota-wait/recheck`, {
		method: "POST",
		admin: true,
	});
}

/**
 * Settings → Quota (contract row K3): the global switch and default threshold,
 * and each harness's overrides with its effective values and their source.
 */
export async function getQuotaSettings(): Promise<QuotaSettings> {
	return await request<QuotaSettings>("/api/settings/quota");
}

/**
 * Saves the quota settings (K3: any part of `{ enabled, threshold, harnesses }`;
 * null on a harness field = inherit). A bad value saves nothing and answers 400
 * `invalid_quota_settings` with a `message`; the write needs the permission of
 * pausing a workflow (client.workflows.execute or manage). A change re-evaluates
 * the pending quota waits it affects, on the hub, after the answer.
 */
export async function saveQuotaSettings(input: QuotaSettingsInput): Promise<QuotaSettings> {
	return await request<QuotaSettings>("/api/settings/quota", {
		method: "PUT",
		admin: true,
		body: json(input),
	});
}

/**
 * Every runner's quota reading (GET /api/quota: claude, codex, copilot). `refresh`
 * bypasses the hub's 60 s cache (?refresh=1). A provider problem is a reading
 * with status `unavailable` or `stale` and a reason code, never an error.
 */
export async function getQuotaReadings(options: { refresh?: boolean } = {}): Promise<QuotaReading[]> {
	const data = await request<{ readings: QuotaReading[] }>(`/api/quota${options.refresh ? "?refresh=1" : ""}`);
	return data.readings;
}

/**
 * Reopens a failed step: back to pending with its retries reset (retryCount 0),
 * keeping its Failure recovery count. Unlike forcing it to pending, the step
 * gets its whole retry budget back. Start the workflow to run it.
 */
export async function reopenStep(workflowId: string, stepId: string): Promise<{ step: Step; workflow: Workflow }> {
	return request<{ step: Step; workflow: Workflow }>(`/api/workflows/${workflowId}/steps/${stepId}/reopen`, {
		method: "POST",
		admin: true,
	});
}

export async function updateWorkflowDockerMounts(workflowId: string, mounts: string[]): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${workflowId}/docker-mounts`, {
		method: "PATCH",
		admin: true,
		body: json({ mounts }),
	});
	return data.workflow;
}

// --- auth (the single-user access layer) ---
//
// None of these take `admin: true`: setup/login/reset are open by design (they
// are how a session comes to exist), and me/logout authenticate with the
// session cookie itself, which `request` already sends (same-origin default).

/** Whether the one account exists yet — drives landing-vs-login on load. */
export async function getAuthStatus(): Promise<AuthStatus> {
	return await request<AuthStatus>("/api/auth/status");
}

/**
 * First-run setup. The response carries the recovery token IN THE CLEAR — the
 * only time it ever crosses the wire — so the caller must hand it to the
 * save-your-token screen and then drop it. Answers 409 once the account exists.
 */
export async function setupAccount(input: {
	password: string;
	displayName?: string;
}): Promise<{ account: Account; recoveryToken: string }> {
	return await request<{ account: Account; recoveryToken: string }>("/api/auth/setup", {
		method: "POST",
		body: json(input),
	});
}

/** Password-only login (single-user: there is nothing a username could select). */
export async function login(password: string): Promise<{ account: Account }> {
	return await request<{ account: Account }>("/api/auth/login", { method: "POST", body: json({ password }) });
}

export async function logout(): Promise<{ ok: true }> {
	return await request<{ ok: true }>("/api/auth/logout", { method: "POST" });
}

/** The account behind the current session cookie; 401 login_required when there isn't one. */
export async function getAccount(): Promise<{ account: Account }> {
	return await request<{ account: Account }>("/api/auth/me");
}

/**
 * The forgot-password path: the saved recovery token stands in for an e-mail
 * channel. On success the response carries the ROTATED token in the clear (the
 * old one is dead) and the user is already signed in (every other session was
 * killed by the reset).
 */
export async function resetPassword(input: {
	recoveryToken: string;
	newPassword: string;
}): Promise<{ account: Account; recoveryToken: string }> {
	return await request<{ account: Account; recoveryToken: string }>("/api/auth/password/reset", {
		method: "POST",
		body: json(input),
	});
}

// --- the Target memory (Catalog → Memory, docs/memory.md) ---
//
// Reads need any signed-in caller; writes need client.memory.edit. Every write
// carries the version it was based on: a stale one is answered 409 with the
// current `version`, a refused text 400 or 413 with the hub's `message`.

const memoryPath = (name: string): string => `/api/memory/${encodeURIComponent(name)}`;

export function getMemory(name = "workflows"): Promise<MemoryFile> {
	return request<MemoryFile>(memoryPath(name), { admin: true });
}

/** Whole-file save (the hub records it with source `ui`). */
export function saveMemory(name: string, input: { baseVersion: string; content: string; reason: string }): Promise<MemoryWriteResult> {
	return request<MemoryWriteResult>(memoryPath(name), {
		method: "PUT",
		admin: true,
		body: json({ baseVersion: input.baseVersion, content: input.content, reason: input.reason }),
	});
}

/** Newest first. */
export function listMemoryHistory(name = "workflows"): Promise<MemoryHistoryEntry[]> {
	return request<MemoryHistoryEntry[]>(`${memoryPath(name)}/history`, { admin: true });
}

export function getMemoryHistoryEntry(name: string, id: string): Promise<MemoryHistoryDetail> {
	return request<MemoryHistoryDetail>(`${memoryPath(name)}/history/${encodeURIComponent(id)}`, { admin: true });
}

/** Brings a history entry back; the restore is itself a write with its own entry. */
export function restoreMemory(name: string, id: string, input: { baseVersion: string; reason: string }): Promise<MemoryWriteResult> {
	return request<MemoryWriteResult>(`${memoryPath(name)}/history/${encodeURIComponent(id)}/restore`, {
		method: "POST",
		admin: true,
		body: json({ baseVersion: input.baseVersion, reason: input.reason }),
	});
}

// --- pipelines and secrets (docs/pipelines.md, "UI", "HTTP API") ---
//
// Pipeline writes, approvals and secrets go WITHOUT the admin bearer token, on
// purpose: the hub approves a pipeline only for a browser session
// (`isSessionCaller`), so a save from this UI is trusted because the operator
// wrote it here, and an approve answers 403 `session_required` for a bearer.

export async function listPipelines(): Promise<PipelineSummary[]> {
	const data = await request<{ pipelines: PipelineSummary[] }>("/api/pipelines");
	return data.pipelines;
}

export async function getPipeline(id: string): Promise<PipelineDetail> {
	const data = await request<{ pipeline: PipelineDetail }>(`/api/pipelines/${encodeURIComponent(id)}`);
	return data.pipeline;
}

export function validatePipeline(source: string): Promise<{ ok: boolean; errors: PipelineValidationError[] }> {
	return request<{ ok: boolean; errors: PipelineValidationError[] }>("/api/pipelines/validate", {
		method: "POST",
		body: json({ source }),
	});
}

export async function createPipeline(source: string, tags: string[] = []): Promise<PipelineDetail> {
	const data = await request<{ pipeline: PipelineDetail }>("/api/pipelines", {
		method: "POST",
		body: json({ source, tags }),
	});
	return data.pipeline;
}

export async function updatePipeline(id: string, source: string): Promise<PipelineDetail> {
	const data = await request<{ pipeline: PipelineDetail }>(`/api/pipelines/${encodeURIComponent(id)}`, {
		method: "PUT",
		body: json({ source }),
	});
	return data.pipeline;
}

/** Approves the given source. The hub refuses it (409) when the text has changed since `sourceHash` was read. */
export async function approvePipeline(id: string, sourceHash: string): Promise<PipelineDetail> {
	const data = await request<{ pipeline: PipelineDetail }>(`/api/pipelines/${encodeURIComponent(id)}/approve`, {
		method: "POST",
		body: json({ sourceHash }),
	});
	return data.pipeline;
}

export function deletePipeline(id: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function exportPipelines(): Promise<unknown> {
	return request<unknown>("/api/pipelines/export");
}

export async function importPipelines(bundle: unknown): Promise<PipelineSummary[]> {
	const data = await request<{ pipelines: PipelineSummary[] }>("/api/pipelines/import", {
		method: "POST",
		body: json(bundle),
	});
	return data.pipelines;
}

export async function listSecrets(): Promise<SecretSummary[]> {
	const data = await request<{ secrets: SecretSummary[] }>("/api/secrets");
	return data.secrets;
}

/** Writes or replaces a value. The value is sent once and never comes back. */
export function setSecret(name: string, value: string): Promise<{ secret: SecretSummary }> {
	return request<{ secret: SecretSummary }>(`/api/secrets/${encodeURIComponent(name)}`, {
		method: "PUT",
		body: json({ value }),
	});
}

export function deleteSecret(name: string): Promise<{ ok: true }> {
	return request<{ ok: true }>(`/api/secrets/${encodeURIComponent(name)}`, { method: "DELETE" });
}

export async function listStepPipelineRuns(stepId: string): Promise<PipelineRun[]> {
	const data = await request<{ runs: PipelineRun[] }>(`/api/steps/${encodeURIComponent(stepId)}/pipeline-runs`);
	return data.runs;
}

/** One job step's redacted log, as plain text. Lazy: only asked for when a row is opened. */
export async function getPipelineRunLog(runId: string, jobIndex: number): Promise<string> {
	const res = await fetch(`/api/pipeline-runs/${encodeURIComponent(runId)}/log?step=${jobIndex}`, {
		credentials: "same-origin",
	});
	if (!res.ok) throw new ApiError(res.status, `request failed (${res.status})`);
	return res.text();
}

// --- Targets (hub/targets-store.ts; docs/hub-permissions.md, "Targets") ---
//
// Reads are open to any signed-in caller; every write needs
// client.targets.manage (the workflow link also takes client.workflows.manage).
// Each write answers with the Target's whole detail, so a view can show the
// result without a second request.

const targetPath = (id: string): string => `/api/targets/${encodeURIComponent(id)}`;

export async function listTargets(options: { q?: string; archived?: TargetArchivedFilter } = {}): Promise<TargetSummary[]> {
	const params = new URLSearchParams();
	if (options.q) params.set("q", options.q);
	if (options.archived) params.set("archived", options.archived);
	const query = params.toString();
	const data = await request<{ targets: TargetSummary[] }>(`/api/targets${query ? `?${query}` : ""}`);
	return data.targets;
}

export async function getTarget(id: string): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(targetPath(id));
	return data.target;
}

export async function createTarget(input: TargetInput & { name: string }): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>("/api/targets", { method: "POST", admin: true, body: json(input) });
	return data.target;
}

export async function updateTarget(id: string, input: TargetInput): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(targetPath(id), { method: "PATCH", admin: true, body: json(input) });
	return data.target;
}

/** Deletes the Target: its workflows stay (unlinked) and its planner workflow is archived. */
export function deleteTarget(id: string): Promise<DeletedTarget> {
	return request<DeletedTarget>(targetPath(id), { method: "DELETE", admin: true });
}

export async function addMilestone(targetId: string, input: MilestoneInput & { title: string }): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(`${targetPath(targetId)}/milestones`, {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.target;
}

export async function updateMilestone(targetId: string, milestoneId: string, input: MilestoneInput): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(
		`${targetPath(targetId)}/milestones/${encodeURIComponent(milestoneId)}`,
		{ method: "PATCH", admin: true, body: json(input) },
	);
	return data.target;
}

/** Deletes an empty milestone; one with workflows answers 409 `milestone_not_empty`. */
export async function deleteMilestone(targetId: string, milestoneId: string): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(
		`${targetPath(targetId)}/milestones/${encodeURIComponent(milestoneId)}`,
		{ method: "DELETE", admin: true },
	);
	return data.target;
}

/** Puts the milestones in this order; the list must be exactly the Target's milestones. */
export async function reorderMilestones(targetId: string, milestoneIds: string[]): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(`${targetPath(targetId)}/milestones/order`, {
		method: "PUT",
		admin: true,
		body: json({ milestoneIds }),
	});
	return data.target;
}

export async function recordTargetRelease(targetId: string, input: TargetReleaseInput): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(`${targetPath(targetId)}/releases`, {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.target;
}

export async function addTargetLog(targetId: string, input: TargetLogInput): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(`${targetPath(targetId)}/log`, {
		method: "POST",
		admin: true,
		body: json(input),
	});
	return data.target;
}

/** POST /api/targets/:id/pause: the Target with its pause; `paused` is false when the Target was already paused. */
export interface PauseTargetResult {
	target: TargetDetail;
	paused: boolean;
}

/** POST /api/targets/:id/resume: the Target with its pause ended; `resumed` is true only for the request that ended it. */
export interface ResumeTargetResult {
	target: TargetDetail;
	resumed: boolean;
}

/** POST /api/targets/:id/start: the Target's detail, and what this request did. */
export interface StartTargetResult {
	target: TargetDetail;
	/** True only for the request that launched the planner's steps. */
	started: boolean;
	/** True only for the request that made the Target active. */
	activated: boolean;
}

/**
 * Start Target: launches the planner's ticked steps and makes the Target active.
 * Refusals answer 409 `target_start_blocked` (nothing changed) and 502
 * `planner_launch_failed` / `planner_launch_unconfirmed` (the state says why).
 */
export function startTarget(targetId: string): Promise<StartTargetResult> {
	return request<StartTargetResult>(`${targetPath(targetId)}/start`, { method: "POST", admin: true });
}

/** Pause Target: nothing new starts until it is resumed. 200 `{ target, paused }`; `paused` is false for a request that changed nothing. */
export function pauseTarget(targetId: string): Promise<PauseTargetResult> {
	return request<PauseTargetResult>(`${targetPath(targetId)}/pause`, { method: "POST", admin: true });
}

/** Resume Target: ends the pause; what it held goes on by itself. 200 `{ target, resumed }`; `resumed` is true only for the request that ended the pause. */
export function resumeTarget(targetId: string): Promise<ResumeTargetResult> {
	return request<ResumeTargetResult>(`${targetPath(targetId)}/resume`, { method: "POST", admin: true });
}

/** Sets the Target's planner workflow, or clears it with null. */
export async function setTargetPlanner(targetId: string, workflowId: string | null): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(`${targetPath(targetId)}/planner`, {
		method: "PUT",
		admin: true,
		body: json({ workflowId }),
	});
	return data.target;
}

export async function pauseTargetPlanner(targetId: string): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(`${targetPath(targetId)}/planner/pause`, { method: "POST", admin: true });
	return data.target;
}

export async function resumeTargetPlanner(targetId: string): Promise<TargetDetail> {
	const data = await request<{ target: TargetDetail }>(`${targetPath(targetId)}/planner/resume`, { method: "POST", admin: true });
	return data.target;
}

/** Puts a workflow in a milestone (optionally at a 1-based order), or takes it out with null. */
export async function setWorkflowMilestone(workflowId: string, milestoneId: string | null, order?: number): Promise<Workflow> {
	const data = await request<{ workflow: Workflow }>(`/api/workflows/${encodeURIComponent(workflowId)}/milestone`, {
		method: "PATCH",
		admin: true,
		body: json(order === undefined ? { milestoneId } : { milestoneId, order }),
	});
	return data.workflow;
}

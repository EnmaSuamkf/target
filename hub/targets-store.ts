/**
 * Persistence for Targets: a goal with ordered milestones 1..N, where each
 * milestone groups one or more workflows and is done when all of them are
 * completed (docs/targets-plan.es.html, "Modelo de datos").
 *
 * Six tables of its own, created on first use by `ensureTargetsSchema()` the
 * way tcp-store.ts and rci-store.ts do it — `targets`, `milestones`,
 * `target_releases`, `target_log`, `target_wakes` (the planner's durable
 * wake queue, driven by target-wake.ts) and `target_held` (the operations a
 * pause of the whole Target held, target-pause.ts) — plus two columns on `workflows`
 * (`milestone_id`, `milestone_order`) that db.ts's `open()` adds, because a
 * workflow belongs to at most one milestone and its Target is the milestone's.
 * `targets.reported_digest` and `target_log.reported_at` belong to the
 * activity report (target-report.ts): what was last queued for the server.
 *
 * What is never stored is a milestone's status: `deriveMilestoneStatus` works
 * it out from the linked workflows' statuses on every read, so it can't drift
 * from them. Only `skipped` is set by hand.
 *
 * Edge rules kept here (and in db.ts's `deleteWorkflow`):
 *  - deleting a workflow takes its link with it (the link is a column on its
 *    row) and renumbers the milestone's remaining workflows;
 *  - a clone never inherits the link; it joins a milestone only when one is
 *    named for it (workflow.ts `createWorkflow`/`cloneWorkflow`);
 *  - deleting a Target unlinks its workflows (they keep existing); workflow.ts
 *    `removeTarget` then archives its planner, unless it has live work;
 *  - a milestone with linked workflows cannot be deleted (`milestone_not_empty`);
 *  - a Target's planner workflow cannot be linked to a milestone
 *    (`workflow_is_planner`).
 *
 * Validation and refusals throw `TargetStoreError` with a code, like
 * `PipelineStoreError`; `targetErrorStatus` maps a code to its HTTP status.
 */

import * as crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
	atomically,
	getWorkflow,
	open,
	renumberMilestoneWorkflows,
	stepProgress,
	withTransaction,
	type Progress,
	type WorkflowStatus,
} from "./db.ts";

// --- Vocabulary ----------------------------------------------------------

export const TARGET_STATUSES = ["draft", "active", "achieved", "abandoned"] as const;
export type TargetStatus = (typeof TARGET_STATUSES)[number];

/** What a Target shows: `paused` while it is `active` and its planner is paused, else its status. */
export type TargetDisplayStatus = TargetStatus | "paused";

/**
 * Where a Target's pause stands (target-pause.ts, target-resume.ts): `paused` while the
 * operator's pause holds (pausing or paused); `resuming` once Resume ended it and what it
 * held is still to be released. Null when the Target is not paused.
 */
export type PauseHold = "paused" | "resuming";

export const MILESTONE_CREATORS = ["operator", "planner"] as const;
export type MilestoneCreator = (typeof MILESTONE_CREATORS)[number];

export const TARGET_LOG_KINDS = ["wake", "decision", "release", "fail", "operator"] as const;
export type TargetLogKind = (typeof TARGET_LOG_KINDS)[number];

export const MILESTONE_STATUSES = ["skipped", "planned", "failed", "done", "waiting", "ready", "running"] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

/** Why the hub wakes a Target's planner (target-wake.ts). */
export const TARGET_WAKE_REASONS = ["milestone_done", "milestone_failed", "operator_note"] as const;
export type TargetWakeReason = (typeof TARGET_WAKE_REASONS)[number];

/** `pending` until a planner step carries it; then `delivered`, for good. */
export type TargetWakeStatus = "pending" | "delivered";

/**
 * The kinds of work a pause of the whole Target holds (target-pause.ts): the
 * kinds of the quota wait (quota-wait.ts QUOTA_WAIT_OPERATION_KINDS), and a
 * command step's pipeline run. An `exec` held with no step is the engine's turn:
 * the next step is chosen when the turn is taken again.
 */
export const HELD_OPERATION_KINDS = ["exec", "judge", "retry", "timeout_retry", "branch", "recovery", "pipeline"] as const;
export type HeldOperationKind = (typeof HELD_OPERATION_KINDS)[number];

/** Why a pause of the Target is refused (409 `target_pause_blocked`). */
export const TARGET_PAUSE_BLOCK_REASONS = ["target_draft", "target_achieved", "target_abandoned", "target_archived"] as const;
export type TargetPauseBlockReason = (typeof TARGET_PAUSE_BLOCK_REASONS)[number];

/** The log entry a pause writes (kind `wake`). */
export const TARGET_PAUSED_LOG_MESSAGE = "Target paused: nothing new starts until it is resumed";

/** What a change of a paused Target says (409 `target_paused`). */
export const TARGET_PAUSED_CHANGE_MESSAGE =
	"The Target is paused: its status, its archive, its planner and its workflow links cannot change until it is resumed.";

/** The log entry a resume writes (kind `wake`). */
export const TARGET_RESUMED_LOG_MESSAGE = "Target resumed: the held work goes on";

/** What a change of a resuming Target says (409 `target_resuming`): its held work is still to be released. */
export const TARGET_RESUMING_CHANGE_MESSAGE =
	"The Target is resuming: its held work is still to be released. Its archive, its planner and its workflow links cannot change until it is released.";

/** Newest-first log entries a detail read returns. */
export const TARGET_LOG_LIMIT = 200;

const MAX_NAME = 200;
const MAX_TEXT = 20_000;
const MAX_VERSION = 100;
const MAX_TAG = 200;
const MAX_LINKS = 50;
const MAX_URL = 2_000;
const MAX_LOG_MESSAGE = 4_000;
const MAX_WORKDIRS = 50;

// --- Records -------------------------------------------------------------

export interface Target {
	id: string;
	name: string;
	goal: string;
	doneCriteria: string;
	instructions: string;
	workdirs: string[];
	releaseTagPattern: string;
	status: TargetStatus;
	plannerWorkflowId: string | null;
	/** The planner-only pause (Pause planner). */
	plannerPaused: boolean;
	/**
	 * When the operator paused the whole Target (the Target pause, target-pause.ts). It stays set while the
	 * Target resumes: `pauseHoldOf` says which of the two it is.
	 */
	pausedAt: string | null;
	/** When the operator resumed it, while what it held is still to be released (target-resume.ts); null otherwise. */
	resumedAt: string | null;
	createdAt: string;
	updatedAt: string;
	archivedAt: string | null;
}

export interface Milestone {
	id: string;
	targetId: string;
	/** 1..N without gaps within its Target. */
	position: number;
	title: string;
	description: string;
	createdBy: MilestoneCreator;
	skipped: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface ReleaseLink {
	label: string;
	url: string;
}

export interface TargetRelease {
	id: string;
	targetId: string;
	milestoneId: string;
	version: string;
	tag: string;
	notes: string;
	links: ReleaseLink[];
	createdAt: string;
}

export interface TargetLogEntry {
	id: string;
	targetId: string;
	milestoneId: string | null;
	kind: TargetLogKind;
	message: string;
	createdAt: string;
}

/**
 * One wake of a Target's planner, kept until a planner step carries it (the
 * durable queue of target-wake.ts). `message` is what the wake says: for a
 * milestone, the event as it stood when it happened (the headline, its
 * workflows and its release); for an operator note, the note.
 */
export interface TargetWake {
	id: string;
	targetId: string;
	milestoneId: string | null;
	reason: TargetWakeReason;
	message: string;
	status: TargetWakeStatus;
	createdAt: string;
	deliveredAt: string | null;
	/** The planner step that carries it, once delivered. */
	plannerStepId: string | null;
}

// --- Read models (the HTTP section of the contract) -----------------------

export interface MilestoneRef {
	id: string;
	position: number;
	title: string;
	status: MilestoneStatus;
}

export interface TargetListItem {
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
	/** The first milestone, by position, that is neither done nor skipped. */
	currentMilestone: MilestoneRef | null;
	updatedAt: string;
	archivedAt: string | null;
}

export interface MilestoneWorkflow {
	id: string;
	name: string;
	status: WorkflowStatus;
	order: number;
	progress: Progress;
}

export interface MilestoneDetail {
	id: string;
	position: number;
	title: string;
	description: string;
	createdBy: MilestoneCreator;
	skipped: boolean;
	status: MilestoneStatus;
	workflows: MilestoneWorkflow[];
	/** The milestone's latest release, or null. */
	release: { id: string; version: string; tag: string; createdAt: string } | null;
}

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
	milestones: MilestoneDetail[];
	/** Newest first. */
	releases: Omit<TargetRelease, "targetId">[];
	/** Newest first, at most `TARGET_LOG_LIMIT`. */
	log: Omit<TargetLogEntry, "targetId">[];
	/** Wakes not delivered yet (the planner is paused, or the hub has not got to them), oldest first. */
	queuedWakes: QueuedWake[];
	createdAt: string;
	updatedAt: string;
	archivedAt: string | null;
}

/** A pending wake as the detail shows it. */
export interface QueuedWake {
	id: string;
	milestoneId: string | null;
	reason: TargetWakeReason;
	/** The note's text for an operator note; the event's first line for a milestone. */
	summary: string;
	createdAt: string;
}

/** What a workflow shows about its Target (publicWorkflow). */
export interface WorkflowTargetLink {
	/** `paused`: the Target's pause shows as paused (`pauseHoldOf`); a resuming Target is not. */
	target: { id: string; name: string; paused: boolean } | null;
	milestone: MilestoneRef | null;
	milestoneOrder: number | null;
	plannerOf: { id: string; name: string; paused: boolean } | null;
}

// --- Errors --------------------------------------------------------------

export type TargetStoreErrorCode =
	| "invalid_target"
	| "unknown_target"
	| "unknown_milestone"
	| "unknown_workflow"
	| "milestone_not_empty"
	| "workflow_is_planner"
	| "workflow_in_milestone"
	| "target_pause_blocked"
	| "target_paused"
	| "target_resuming";

export interface TargetFieldError {
	field: string;
	message: string;
}

export class TargetStoreError extends Error {
	readonly code: TargetStoreErrorCode;
	/** For `invalid_target`: every field the caller must fix. */
	readonly errors: TargetFieldError[];
	/** For `milestone_not_empty`: the workflows still linked to it. */
	readonly workflowIds: string[];
	/** For `target_pause_blocked`: why the Target cannot be paused. */
	readonly reason: TargetPauseBlockReason | null;

	constructor(
		code: TargetStoreErrorCode,
		detail: { errors?: TargetFieldError[]; workflowIds?: string[]; reason?: TargetPauseBlockReason; message?: string } = {},
	) {
		super(detail.message ?? code);
		this.name = "TargetStoreError";
		this.code = code;
		this.errors = detail.errors ?? [];
		this.workflowIds = detail.workflowIds ?? [];
		this.reason = detail.reason ?? null;
	}
}

/** The HTTP status each refusal maps to. */
export function targetErrorStatus(code: TargetStoreErrorCode): 400 | 404 | 409 {
	switch (code) {
		case "invalid_target":
			return 400;
		case "unknown_target":
		case "unknown_milestone":
		case "unknown_workflow":
			return 404;
		default:
			return 409;
	}
}

function invalid(errors: TargetFieldError[]): TargetStoreError {
	return new TargetStoreError("invalid_target", { errors });
}

// --- Schema --------------------------------------------------------------

const ensured = new WeakSet<DatabaseSync>();

/**
 * Creates the Targets tables when missing. Idempotent, and cheap after the
 * first call on a connection: every store function calls it, like tcp-store.ts.
 * The `workflows.milestone_id`/`milestone_order` columns are added by db.ts's
 * `open()` (addWorkflowColumn), which this calls first.
 */
export function ensureTargetsSchema(): void {
	const db = open();
	if (ensured.has(db)) return;
	db.exec(`
		CREATE TABLE IF NOT EXISTS targets (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			goal TEXT NOT NULL DEFAULT '',
			done_criteria TEXT NOT NULL DEFAULT '',
			instructions TEXT NOT NULL DEFAULT '',
			workdirs TEXT NOT NULL DEFAULT '[]',
			release_tag_pattern TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'draft',
			planner_workflow_id TEXT NULL,
			planner_paused INTEGER NOT NULL DEFAULT 0,
			created_at TEXT,
			updated_at TEXT,
			archived_at TEXT NULL,
			reported_digest TEXT NULL
		);
		CREATE TABLE IF NOT EXISTS milestones (
			id TEXT PRIMARY KEY,
			target_id TEXT NOT NULL,
			position INTEGER NOT NULL,
			title TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			created_by TEXT NOT NULL DEFAULT 'operator',
			skipped INTEGER NOT NULL DEFAULT 0,
			created_at TEXT,
			updated_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_milestones_target ON milestones(target_id, position);
		CREATE TABLE IF NOT EXISTS target_releases (
			id TEXT PRIMARY KEY,
			target_id TEXT,
			milestone_id TEXT,
			version TEXT NOT NULL,
			tag TEXT NOT NULL DEFAULT '',
			notes TEXT NOT NULL DEFAULT '',
			links TEXT NOT NULL DEFAULT '[]',
			created_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_target_releases_target ON target_releases(target_id, created_at);
		CREATE TABLE IF NOT EXISTS target_log (
			id TEXT PRIMARY KEY,
			target_id TEXT,
			milestone_id TEXT NULL,
			kind TEXT NOT NULL,
			message TEXT NOT NULL,
			created_at TEXT,
			reported_at TEXT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_target_log_target ON target_log(target_id, created_at);
		CREATE TABLE IF NOT EXISTS target_wakes (
			id TEXT PRIMARY KEY,
			target_id TEXT NOT NULL,
			milestone_id TEXT NULL,
			reason TEXT NOT NULL,
			message TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'pending',
			created_at TEXT,
			delivered_at TEXT NULL,
			planner_step_id TEXT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_target_wakes_target ON target_wakes(target_id, status, created_at);
	`);
	// Reporting (target-report.ts), added after the tables first shipped: a
	// database from then gets the columns here. Existing log entries start
	// unreported, so the first report pass sends them once.
	addColumnIfMissing(db, "targets", "reported_digest", "reported_digest TEXT NULL");
	addColumnIfMissing(db, "target_log", "reported_at", "reported_at TEXT NULL");
	db.exec("CREATE INDEX IF NOT EXISTS idx_target_log_unreported ON target_log(created_at) WHERE reported_at IS NULL");
	// The Start attempt of Start Target (target-start.ts, "Start attempt"): open while
	// its launch is in flight, after a refusal or an unconfirmed launch, and until
	// the first real step of the planner is accepted. Kept across restarts.
	addColumnIfMissing(db, "targets", "start_phase", "start_phase TEXT NULL");
	addColumnIfMissing(db, "targets", "start_step_id", "start_step_id TEXT NULL");
	addColumnIfMissing(db, "targets", "start_cause", "start_cause TEXT NULL");
	addColumnIfMissing(db, "targets", "start_at", "start_at TEXT NULL");
	addColumnIfMissing(db, "targets", "start_plan", "start_plan TEXT NULL");
	db.exec("CREATE INDEX IF NOT EXISTS idx_targets_start_step ON targets(start_step_id)");
	// The Target pause (target-pause.ts): when the operator paused the whole Target, and
	// the operations that pause holds. A held operation is one per workflow and step
	// (`step_key` is '' for the engine's turn), in the order it was held (rowid).
	addColumnIfMissing(db, "targets", "paused_at", "paused_at TEXT NULL");
	// The resume of a paused Target (target-resume.ts): set when Resume ends the pause while what it held is
	// still to be released. `paused_at` stays set until nothing is held (settleResumedTargets).
	addColumnIfMissing(db, "targets", "resumed_at", "resumed_at TEXT NULL");
	db.exec(`
		CREATE TABLE IF NOT EXISTS target_held (
			id TEXT PRIMARY KEY,
			target_id TEXT NOT NULL,
			workflow_id TEXT NOT NULL,
			step_id TEXT NULL,
			step_key TEXT NOT NULL,
			kind TEXT NOT NULL,
			replay TEXT NOT NULL DEFAULT 'null',
			held_at TEXT NOT NULL,
			UNIQUE (workflow_id, step_key)
		);
		CREATE INDEX IF NOT EXISTS idx_target_held_target ON target_held(target_id);
	`);
	// A wake held by a Target pause is logged once, when the hub first sees it held (target-wake.ts).
	addColumnIfMissing(db, "target_wakes", "pause_logged", "pause_logged INTEGER NOT NULL DEFAULT 0");
	ensured.add(db);
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
	const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
	if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}


// --- Derived status ------------------------------------------------------

/**
 * A milestone's status, from its skip flag and its linked workflows' statuses.
 * The first rule that matches wins:
 *
 *  1. `skipped` — the skip flag is set;
 *  2. `planned` — no linked workflows;
 *  3. `failed`  — some workflow failed and none is running, recovering or
 *                 waiting for quota (`quota_wait`: a deferred launch that
 *                 resumes on its own, so the milestone is still active);
 *  4. `done`    — all are completed;
 *  5. `waiting` — some is waiting (a manual-review gate);
 *  6. `ready`   — all are drafts (nothing started);
 *  7. `running` — anything else: some running/recovering/paused/quota_wait,
 *                 or a mix of completed and not started.
 */
export function deriveMilestoneStatus(skipped: boolean, workflowStatuses: readonly WorkflowStatus[]): MilestoneStatus {
	if (skipped) return "skipped";
	if (workflowStatuses.length === 0) return "planned";
	const some = (status: WorkflowStatus) => workflowStatuses.includes(status);
	const all = (status: WorkflowStatus) => workflowStatuses.every((s) => s === status);
	if (some("failed") && !some("running") && !some("recovering") && !some("quota_wait")) return "failed";
	if (all("completed")) return "done";
	if (some("waiting")) return "waiting";
	if (all("draft")) return "ready";
	return "running";
}

/** `paused` while the Target is active and either pause is on: the planner-only one, or the Target pause. */
export function displayStatusOf(status: TargetStatus, plannerPaused: boolean, targetPaused = false): TargetDisplayStatus {
	return status === "active" && (plannerPaused || targetPaused) ? "paused" : status;
}

/**
 * Where a Target's pause stands, from its two columns: `paused_at` set and `resumed_at`
 * null is the operator's pause (pausing or paused); with `resumed_at` set it is resuming.
 * Null when the Target is not paused.
 */
export function pauseHoldOf(target: Target): PauseHold | null {
	if (target.pausedAt === null) return null;
	return target.resumedAt === null ? "paused" : "resuming";
}

// --- Row mapping ---------------------------------------------------------

function parseJsonArray(value: unknown): unknown[] {
	try {
		const parsed: unknown = JSON.parse(String(value ?? "[]"));
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function rowToTarget(row: Record<string, unknown>): Target {
	const status = TARGET_STATUSES.includes(row.status as TargetStatus) ? (row.status as TargetStatus) : "draft";
	return {
		id: String(row.id),
		name: String(row.name),
		goal: String(row.goal ?? ""),
		doneCriteria: String(row.done_criteria ?? ""),
		instructions: String(row.instructions ?? ""),
		workdirs: parseJsonArray(row.workdirs).map(String),
		releaseTagPattern: String(row.release_tag_pattern ?? ""),
		status,
		plannerWorkflowId: row.planner_workflow_id == null ? null : String(row.planner_workflow_id),
		plannerPaused: Number(row.planner_paused ?? 0) === 1,
		pausedAt: row.paused_at == null ? null : String(row.paused_at),
		resumedAt: row.resumed_at == null ? null : String(row.resumed_at),
		createdAt: String(row.created_at ?? ""),
		updatedAt: String(row.updated_at ?? ""),
		archivedAt: row.archived_at == null ? null : String(row.archived_at),
	};
}

function rowToMilestone(row: Record<string, unknown>): Milestone {
	return {
		id: String(row.id),
		targetId: String(row.target_id),
		position: Number(row.position),
		title: String(row.title),
		description: String(row.description ?? ""),
		createdBy: row.created_by === "planner" ? "planner" : "operator",
		skipped: Number(row.skipped ?? 0) === 1,
		createdAt: String(row.created_at ?? ""),
		updatedAt: String(row.updated_at ?? ""),
	};
}

function rowToRelease(row: Record<string, unknown>): TargetRelease {
	return {
		id: String(row.id),
		targetId: String(row.target_id),
		milestoneId: String(row.milestone_id),
		version: String(row.version),
		tag: String(row.tag ?? ""),
		notes: String(row.notes ?? ""),
		links: parseJsonArray(row.links)
			.filter((l): l is Record<string, unknown> => l !== null && typeof l === "object")
			.map((l) => ({ label: String(l.label ?? ""), url: String(l.url ?? "") })),
		createdAt: String(row.created_at ?? ""),
	};
}

function rowToLog(row: Record<string, unknown>): TargetLogEntry {
	return {
		id: String(row.id),
		targetId: String(row.target_id),
		milestoneId: row.milestone_id == null ? null : String(row.milestone_id),
		kind: TARGET_LOG_KINDS.includes(row.kind as TargetLogKind) ? (row.kind as TargetLogKind) : "operator",
		message: String(row.message),
		createdAt: String(row.created_at ?? ""),
	};
}

function rowToWake(row: Record<string, unknown>): TargetWake {
	return {
		id: String(row.id),
		targetId: String(row.target_id),
		milestoneId: row.milestone_id == null ? null : String(row.milestone_id),
		reason: TARGET_WAKE_REASONS.includes(row.reason as TargetWakeReason)
			? (row.reason as TargetWakeReason)
			: "operator_note",
		message: String(row.message ?? ""),
		status: row.status === "delivered" ? "delivered" : "pending",
		createdAt: String(row.created_at ?? ""),
		deliveredAt: row.delivered_at == null ? null : String(row.delivered_at),
		plannerStepId: row.planner_step_id == null ? null : String(row.planner_step_id),
	};
}

// --- Validation ----------------------------------------------------------

/** Fields accepted by create/update. Typed `unknown`: request bodies are passed straight in and checked here. */
export interface TargetInput {
	name?: unknown;
	goal?: unknown;
	doneCriteria?: unknown;
	instructions?: unknown;
	workdirs?: unknown;
	releaseTagPattern?: unknown;
	status?: unknown;
	/** Archive (true) or unarchive (false) the Target. */
	archived?: unknown;
}

interface TargetChanges {
	name?: string;
	goal?: string;
	doneCriteria?: string;
	instructions?: string;
	workdirs?: string[];
	releaseTagPattern?: string;
	status?: TargetStatus;
	archived?: boolean;
}

/** An optional text field: absent stays absent, null clears it, anything else must be a string. */
function optionalText(
	errors: TargetFieldError[],
	field: string,
	value: unknown,
	max: number,
): string | undefined {
	if (value === undefined) return undefined;
	if (value === null) return "";
	if (typeof value !== "string") {
		errors.push({ field, message: "must be a string" });
		return undefined;
	}
	const text = value.trim();
	if (text.length > max) {
		errors.push({ field, message: `must be at most ${max} characters` });
		return undefined;
	}
	return text;
}

/** A required text field (when `required`) that must not be blank. */
function requiredText(
	errors: TargetFieldError[],
	field: string,
	value: unknown,
	max: number,
	required: boolean,
): string | undefined {
	if (value === undefined && !required) return undefined;
	if (typeof value !== "string" || value.trim() === "") {
		errors.push({ field, message: "is required" });
		return undefined;
	}
	const text = value.trim();
	if (text.length > max) {
		errors.push({ field, message: `must be at most ${max} characters` });
		return undefined;
	}
	return text;
}

function optionalBoolean(errors: TargetFieldError[], field: string, value: unknown): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		errors.push({ field, message: "must be true or false" });
		return undefined;
	}
	return value;
}

function validateTargetInput(input: TargetInput, creating: boolean): TargetChanges {
	if (input === null || typeof input !== "object" || Array.isArray(input)) {
		throw invalid([{ field: "body", message: "must be an object" }]);
	}
	const errors: TargetFieldError[] = [];
	const changes: TargetChanges = {};
	const name = requiredText(errors, "name", input.name, MAX_NAME, creating);
	if (name !== undefined) changes.name = name;
	const goal = optionalText(errors, "goal", input.goal, MAX_TEXT);
	if (goal !== undefined) changes.goal = goal;
	const doneCriteria = optionalText(errors, "doneCriteria", input.doneCriteria, MAX_TEXT);
	if (doneCriteria !== undefined) changes.doneCriteria = doneCriteria;
	const instructions = optionalText(errors, "instructions", input.instructions, MAX_TEXT);
	if (instructions !== undefined) changes.instructions = instructions;
	const pattern = optionalText(errors, "releaseTagPattern", input.releaseTagPattern, MAX_TAG);
	if (pattern !== undefined) changes.releaseTagPattern = pattern;
	if (input.workdirs !== undefined) {
		if (input.workdirs === null) {
			changes.workdirs = [];
		} else if (!Array.isArray(input.workdirs) || input.workdirs.some((w) => typeof w !== "string")) {
			errors.push({ field: "workdirs", message: "must be a list of directory paths" });
		} else {
			const workdirs = [...new Set((input.workdirs as string[]).map((w) => w.trim()).filter((w) => w !== ""))];
			if (workdirs.length > MAX_WORKDIRS) errors.push({ field: "workdirs", message: `at most ${MAX_WORKDIRS} directories` });
			else changes.workdirs = workdirs;
		}
	}
	if (input.status !== undefined) {
		if (TARGET_STATUSES.includes(input.status as TargetStatus)) changes.status = input.status as TargetStatus;
		else errors.push({ field: "status", message: `must be one of ${TARGET_STATUSES.join(", ")}` });
	}
	const archived = optionalBoolean(errors, "archived", input.archived);
	if (archived !== undefined) changes.archived = archived;
	if (errors.length > 0) throw invalid(errors);
	return changes;
}

function optionalPosition(errors: TargetFieldError[], field: string, value: unknown): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		errors.push({ field, message: "must be a whole number from 1" });
		return undefined;
	}
	return value;
}

// --- Internal reads ------------------------------------------------------

function now(): string {
	return new Date().toISOString();
}

function readTarget(id: string): Target | null {
	const row = open().prepare("SELECT * FROM targets WHERE id = ?").get(id);
	return row ? rowToTarget(row as Record<string, unknown>) : null;
}

function requireTarget(id: unknown): Target {
	const target = typeof id === "string" ? readTarget(id) : null;
	if (!target) throw new TargetStoreError("unknown_target");
	return target;
}

function readMilestone(id: string): Milestone | null {
	const row = open().prepare("SELECT * FROM milestones WHERE id = ?").get(id);
	return row ? rowToMilestone(row as Record<string, unknown>) : null;
}

/** The milestone, which must belong to `targetId`. */
function requireMilestone(targetId: string, milestoneId: unknown): Milestone {
	const milestone = typeof milestoneId === "string" ? readMilestone(milestoneId) : null;
	if (!milestone || milestone.targetId !== targetId) throw new TargetStoreError("unknown_milestone");
	return milestone;
}

function milestonesOf(targetId: string): Milestone[] {
	return (
		open()
			.prepare("SELECT * FROM milestones WHERE target_id = ? ORDER BY position, created_at, rowid")
			.all(targetId) as Record<string, unknown>[]
	).map(rowToMilestone);
}

interface LinkedRow {
	id: string;
	name: string;
	status: WorkflowStatus;
	milestoneId: string;
	order: number;
}

/** Every workflow linked to one of `milestoneIds`, grouped by milestone and in order. */
function linkedWorkflows(milestoneIds: readonly string[]): Map<string, LinkedRow[]> {
	const grouped = new Map<string, LinkedRow[]>();
	if (milestoneIds.length === 0) return grouped;
	const placeholders = milestoneIds.map(() => "?").join(", ");
	const rows = open()
		.prepare(
			`SELECT id, name, status, milestone_id, milestone_order FROM workflows
			 WHERE milestone_id IN (${placeholders})
			 ORDER BY milestone_order IS NULL, milestone_order, created_at, rowid`,
		)
		.all(...milestoneIds) as Record<string, unknown>[];
	for (const row of rows) {
		const milestoneId = String(row.milestone_id);
		const list = grouped.get(milestoneId) ?? [];
		list.push({
			id: String(row.id),
			name: String(row.name),
			status: row.status as WorkflowStatus,
			milestoneId,
			order: list.length + 1,
		});
		grouped.set(milestoneId, list);
	}
	return grouped;
}

function statusOf(milestone: Milestone, linked: Map<string, LinkedRow[]>): MilestoneStatus {
	return deriveMilestoneStatus(
		milestone.skipped,
		(linked.get(milestone.id) ?? []).map((w) => w.status),
	);
}

function touchTarget(targetId: string, at: string = now()): void {
	open().prepare("UPDATE targets SET updated_at = ? WHERE id = ?").run(at, targetId);
}

/** Rewrites a Target's milestone positions to 1..N in the given order (default: current order). */
function renumberMilestones(targetId: string, orderedIds?: readonly string[]): void {
	const ids = orderedIds ?? milestonesOf(targetId).map((m) => m.id);
	const update = open().prepare("UPDATE milestones SET position = ? WHERE id = ?");
	ids.forEach((id, index) => update.run(index + 1, id));
}

// --- Milestone status changes ----------------------------------------------

/**
 * A milestone whose derived status changed because of a link or skip change
 * (not a workflow's own status transition: workflow.ts's status listener
 * reports those).
 */
export interface MilestoneStatusChange {
	milestoneId: string;
	from: MilestoneStatus;
	to: MilestoneStatus;
}

export type MilestoneStatusListener = (change: MilestoneStatusChange) => void;
let milestoneListener: MilestoneStatusListener | null = null;

/**
 * Registers the one listener told when a milestone's derived status changes
 * through its links or its skip flag: a workflow linked, moved or unlinked, a
 * linked workflow deleted, `skipped` set or cleared. target-wake.ts wakes the
 * planner from it, as it does for status transitions, so a milestone that
 * becomes done because its last running workflow was unlinked still wakes it.
 * Called after the change is committed. `null` removes it.
 */
export function setMilestoneStatusListener(listener: MilestoneStatusListener | null): void {
	milestoneListener = listener;
}

/**
 * Runs `change` and tells the listener about every milestone in
 * `milestoneIds` whose derived status it changed. A milestone that no longer
 * exists afterwards is not reported. A throwing listener never undoes the
 * change.
 */
export function watchMilestones<T>(milestoneIds: readonly (string | null | undefined)[], change: () => T): T {
	ensureTargetsSchema();
	const ids = [...new Set(milestoneIds.filter((id): id is string => typeof id === "string" && id !== ""))];
	if (!milestoneListener || ids.length === 0) return change();
	const before = milestoneStatuses(ids);
	const result = change();
	const after = milestoneStatuses(ids);
	for (const [milestoneId, from] of before) {
		const to = after.get(milestoneId);
		if (to === undefined || to === from) continue;
		try {
			milestoneListener?.({ milestoneId, from, to });
		} catch {
			// The listener logs its own failures; the change stands.
		}
	}
	return result;
}

function milestoneStatuses(ids: readonly string[]): Map<string, MilestoneStatus> {
	const linked = linkedWorkflows(ids);
	const statuses = new Map<string, MilestoneStatus>();
	for (const id of ids) {
		const milestone = readMilestone(id);
		if (milestone) statuses.set(id, statusOf(milestone, linked));
	}
	return statuses;
}

/**
 * Planner workflows of the Targets that can still wake them: not archived,
 * `draft` or `active`. workflow.ts `autoArchive` leaves these alone: a planner
 * sits `completed` between wakes, sometimes for longer than the archive window.
 */
export function livePlannerIds(): Set<string> {
	ensureTargetsSchema();
	const rows = open()
		.prepare(
			`SELECT planner_workflow_id AS id FROM targets
			 WHERE planner_workflow_id IS NOT NULL AND archived_at IS NULL AND status IN ('draft', 'active')`,
		)
		.all() as { id: string }[];
	return new Set(rows.map((r) => String(r.id)));
}

/** The Target whose planner `workflowId` is, if any. */
function plannerTargetOf(workflowId: string): Target | null {
	const row = open().prepare("SELECT * FROM targets WHERE planner_workflow_id = ? LIMIT 1").get(workflowId);
	return row ? rowToTarget(row as Record<string, unknown>) : null;
}

// --- Targets -------------------------------------------------------------

export function getTarget(id: string): Target | null {
	ensureTargetsSchema();
	return readTarget(id);
}

export function createTarget(input: TargetInput): Target {
	ensureTargetsSchema();
	const changes = validateTargetInput(input, true);
	const at = now();
	const id = crypto.randomUUID();
	open()
		.prepare(
			`INSERT INTO targets (id, name, goal, done_criteria, instructions, workdirs, release_tag_pattern, status,
			   planner_workflow_id, planner_paused, created_at, updated_at, archived_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
		)
		.run(
			id,
			changes.name ?? "",
			changes.goal ?? "",
			changes.doneCriteria ?? "",
			changes.instructions ?? "",
			JSON.stringify(changes.workdirs ?? []),
			changes.releaseTagPattern ?? "",
			changes.status ?? "draft",
			at,
			at,
			changes.archived ? at : null,
		);
	return readTarget(id) as Target;
}

/**
 * The refusal of a change that a Target pause holds: 409 `target_paused` while it is paused,
 * `target_resuming` while what it held is still to be released (the change waits for that).
 */
function pausedRefusal(target: Target): TargetStoreError {
	return pauseHoldOf(target) === "resuming"
		? new TargetStoreError("target_resuming", { message: TARGET_RESUMING_CHANGE_MESSAGE })
		: new TargetStoreError("target_paused", { message: TARGET_PAUSED_CHANGE_MESSAGE });
}

export function updateTarget(id: string, input: TargetInput): Target {
	ensureTargetsSchema();
	const target = requireTarget(id);
	const changes = validateTargetInput(input, false);
	// A paused Target stays active and unarchived: its status and its archive wait for the resume. While it resumes its
	// status can change (P8); its archive still waits until nothing is left to release.
	const statusChange = changes.status !== undefined && changes.status !== "active";
	if (target.pausedAt !== null && ((statusChange && pauseHoldOf(target) === "paused") || changes.archived === true)) {
		throw pausedRefusal(target);
	}
	const sets: string[] = [];
	const params: (string | number | null)[] = [];
	const set = (column: string, value: string | number | null) => {
		sets.push(`${column} = ?`);
		params.push(value);
	};
	if (changes.name !== undefined) set("name", changes.name);
	if (changes.goal !== undefined) set("goal", changes.goal);
	if (changes.doneCriteria !== undefined) set("done_criteria", changes.doneCriteria);
	if (changes.instructions !== undefined) set("instructions", changes.instructions);
	if (changes.workdirs !== undefined) set("workdirs", JSON.stringify(changes.workdirs));
	if (changes.releaseTagPattern !== undefined) set("release_tag_pattern", changes.releaseTagPattern);
	if (changes.status !== undefined) set("status", changes.status);
	const at = now();
	if (changes.archived !== undefined) set("archived_at", changes.archived ? (target.archivedAt ?? at) : null);
	if (sets.length === 0) return target;
	set("updated_at", at);
	open()
		.prepare(`UPDATE targets SET ${sets.join(", ")} WHERE id = ?`)
		.run(...params, id);
	return readTarget(id) as Target;
}

export function setTargetStatus(id: string, status: unknown): Target {
	if (status === undefined) throw invalid([{ field: "status", message: "is required" }]);
	return updateTarget(id, { status });
}

export interface DeletedTarget {
	target: Target;
	/** Workflows that were in its milestones; they still exist, unlinked. */
	unlinkedWorkflowIds: string[];
	/** Its planner workflow, which still exists; null when it had none (or it no longer exists). */
	plannerWorkflowId: string | null;
}

/**
 * Deletes a Target with its milestones, releases and log. Its workflows are
 * unlinked, not deleted. Its planner is left as it is: archiving it is
 * workflow.ts `removeTarget`'s, which knows the archive listener and spares a
 * planner with live work.
 */
export function deleteTarget(id: string): DeletedTarget {
	ensureTargetsSchema();
	const target = requireTarget(id);
	if (target.pausedAt !== null) throw pausedRefusal(target);
	return withTransaction(() => {
		const database = open();
		const at = now();
		const unlinked = (
			database
				.prepare(
					`SELECT id FROM workflows WHERE milestone_id IN (SELECT id FROM milestones WHERE target_id = ?)
					 ORDER BY created_at, rowid`,
				)
				.all(id) as { id: string }[]
		).map((r) => r.id);
		database
			.prepare(
				`UPDATE workflows SET milestone_id = NULL, milestone_order = NULL, updated_at = ?
				 WHERE milestone_id IN (SELECT id FROM milestones WHERE target_id = ?)`,
			)
			.run(at, id);
		database.prepare("DELETE FROM target_releases WHERE target_id = ?").run(id);
		database.prepare("DELETE FROM target_log WHERE target_id = ?").run(id);
		database.prepare("DELETE FROM target_wakes WHERE target_id = ?").run(id);
		database.prepare("DELETE FROM target_held WHERE target_id = ?").run(id);
		database.prepare("DELETE FROM milestones WHERE target_id = ?").run(id);
		database.prepare("DELETE FROM targets WHERE id = ?").run(id);
		const plannerWorkflowId = target.plannerWorkflowId && getWorkflow(target.plannerWorkflowId) ? target.plannerWorkflowId : null;
		return { target, unlinkedWorkflowIds: unlinked, plannerWorkflowId };
	});
}

// --- Start attempt (target-start.ts) --------------------------------------

/**
 * The phases of a Start attempt. `starting`: a launch is in flight (or was, when
 * the hub stopped). `accepted`: the broker took the planner's context and the
 * Target is not yet active (the hub is between the two; a restart activates it).
 * `launched`: the broker took the launch and the Target is active; the first real
 * step has not been taken yet. `failed`: the broker certainly did not take the
 * launch; the planner was put back. `unconfirmed`: the broker may have taken it
 * and gave no answer. `cancelling`: a new Start is asking the broker to cancel an
 * unconfirmed run. Null: no attempt.
 */
export const START_PHASES = ["starting", "accepted", "launched", "failed", "unconfirmed", "cancelling"] as const;
export type StartPhase = (typeof START_PHASES)[number];

/** What a Start launches, and the planner's status before it: a refused launch puts that status back. */
export interface StartPlan {
	/** The ticked pending steps the launch may run, in order. */
	stepIds: string[];
	/** The planner's status before the launch. */
	preStatus: WorkflowStatus;
}

export interface StartAttempt {
	targetId: string;
	plannerWorkflowId: string;
	phase: StartPhase;
	/** The step the attempt is about: in flight, or the one that failed or may be running. */
	stepId: string | null;
	/** Why the launch failed, as the engine recorded it. */
	cause: string | null;
	at: string;
	plan: StartPlan;
}

function rowToAttempt(row: Record<string, unknown>): StartAttempt | null {
	const phase = START_PHASES.find((p) => p === row.start_phase);
	if (!phase || row.planner_workflow_id == null) return null;
	let plan: StartPlan = { stepIds: [], preStatus: "draft" };
	try {
		const parsed = JSON.parse(String(row.start_plan ?? "null")) as Partial<StartPlan> | null;
		if (parsed && Array.isArray(parsed.stepIds)) {
			plan = { stepIds: parsed.stepIds.map(String), preStatus: parsed.preStatus ?? "draft" };
		}
	} catch {
		// An unreadable plan leaves nothing to put back: the attempt keeps its phase.
	}
	return {
		targetId: String(row.id),
		plannerWorkflowId: String(row.planner_workflow_id),
		phase,
		stepId: row.start_step_id == null ? null : String(row.start_step_id),
		cause: row.start_cause == null ? null : String(row.start_cause),
		at: String(row.start_at ?? ""),
		plan,
	};
}

/** The Start attempt of a Target, or null when it has none. */
export function startAttemptOf(targetId: string): StartAttempt | null {
	ensureTargetsSchema();
	const row = open().prepare("SELECT * FROM targets WHERE id = ?").get(targetId);
	return row ? rowToAttempt(row as Record<string, unknown>) : null;
}

/** The Start attempt of the Target whose planner is `workflowId`, or null. */
export function startAttemptOfPlanner(workflowId: string): StartAttempt | null {
	ensureTargetsSchema();
	const row = open().prepare("SELECT * FROM targets WHERE planner_workflow_id = ? AND start_phase IS NOT NULL LIMIT 1").get(workflowId);
	return row ? rowToAttempt(row as Record<string, unknown>) : null;
}

/**
 * The attempt that holds `stepId` while its run may be on the broker (unconfirmed,
 * or being cancelled by a new Start): the only steps whose late callbacks are followed.
 */
export function startAttemptOfStep(stepId: string): StartAttempt | null {
	ensureTargetsSchema();
	const row = open()
		.prepare("SELECT * FROM targets WHERE start_step_id = ? AND start_phase IN ('unconfirmed', 'cancelling') LIMIT 1")
		.get(stepId);
	return row ? rowToAttempt(row as Record<string, unknown>) : null;
}

/** The Targets that hold a Start attempt, whatever its phase. */
export function targetsWithStartAttempt(): string[] {
	ensureTargetsSchema();
	return (open().prepare("SELECT id FROM targets WHERE start_phase IS NOT NULL").all() as { id: string }[]).map((r) => String(r.id));
}

/** Opens a Start attempt in phase `starting` on `stepId`, with the plan to put back on a refusal. */
export function beginStartAttempt(targetId: string, plan: StartPlan, stepId: string, at: string = now()): void {
	ensureTargetsSchema();
	open()
		.prepare("UPDATE targets SET start_phase = 'starting', start_step_id = ?, start_cause = NULL, start_at = ?, start_plan = ? WHERE id = ?")
		.run(stepId, at, JSON.stringify(plan), targetId);
}

/**
 * Moves the Target's attempt to `phase`. `stepId` and `cause` keep their values
 * unless given; `at` is now unless given. The plan is kept. A launch that becomes
 * refused or unconfirmed is written to the Target's log once, as a `fail` entry.
 */
export function setStartAttemptPhase(
	targetId: string,
	phase: StartPhase,
	fields: { stepId?: string | null; cause?: string | null; at?: string } = {},
): void {
	const current = startAttemptOf(targetId);
	if (!current) return;
	const cause = fields.cause === undefined ? current.cause : fields.cause;
	const at = fields.at ?? now();
	open()
		.prepare("UPDATE targets SET start_phase = ?, start_step_id = ?, start_cause = ?, start_at = ? WHERE id = ?")
		.run(phase, fields.stepId === undefined ? current.stepId : fields.stepId, cause, at, targetId);
	if (current.phase !== phase && (phase === "failed" || phase === "unconfirmed")) {
		recordTargetLog(targetId, null, "fail", launchOutcomeMessage(phase, cause), at);
	}
}

function launchOutcomeMessage(phase: "failed" | "unconfirmed", cause: string | null): string {
	const why = cause ?? "no reason recorded";
	return phase === "failed"
		? `Start refused: ${why}.`
		: `Start unconfirmed: ${why}. The broker may have the run: the next Start asks it to cancel that run first.`;
}

/**
 * The broker took the launch and the Target is active: the attempt becomes `launched`,
 * so a restart does not activate the Target again once the operator has set it back.
 * Only an `accepted` attempt changes.
 */
export function markAttemptLaunched(targetId: string): void {
	ensureTargetsSchema();
	open().prepare("UPDATE targets SET start_phase = 'launched' WHERE id = ? AND start_phase = 'accepted'").run(targetId);
}

/** The Target whose planner is `workflowId`, by its id; null when none has it. */
export function targetIdOfPlanner(workflowId: string): string | null {
	ensureTargetsSchema();
	const row = open().prepare("SELECT id FROM targets WHERE planner_workflow_id = ? LIMIT 1").get(workflowId) as { id: string } | undefined;
	return row ? String(row.id) : null;
}

/** Closes the Target's Start attempt: nothing of it is open any more. */
export function clearStartAttempt(targetId: string): void {
	ensureTargetsSchema();
	open()
		.prepare("UPDATE targets SET start_phase = NULL, start_step_id = NULL, start_cause = NULL, start_at = NULL, start_plan = NULL WHERE id = ?")
		.run(targetId);
}

// --- Planner -------------------------------------------------------------

/**
 * Sets (or clears, with null) a Target's planner workflow. A workflow plans at
 * most one Target (`workflow_is_planner`) and a planner sits outside every
 * milestone, so a workflow that is in one is refused (`workflow_in_milestone`).
 * A planner must be able to take the steps a wake appends, so an archived
 * workflow or a schedule's armed instance is refused too (`invalid_target`):
 * either would refuse every wake and hold its Target's queue.
 */
export function setTargetPlanner(targetId: string, workflowId: string | null): Target {
	ensureTargetsSchema();
	const target = requireTarget(targetId);
	if (workflowId !== null) {
		if (typeof workflowId !== "string" || workflowId.trim() === "") {
			throw invalid([{ field: "workflowId", message: "must be a workflow id or null" }]);
		}
		const workflow = getWorkflow(workflowId);
		if (!workflow) throw new TargetStoreError("unknown_workflow");
		if (workflow.milestoneId) throw new TargetStoreError("workflow_in_milestone");
		if (workflow.archivedAt !== null) {
			throw invalid([{ field: "workflowId", message: "is archived: unarchive it first, or a wake could not run on it" }]);
		}
		if (workflow.scheduleState === "armed") {
			throw invalid([{ field: "workflowId", message: "is the armed instance of a schedule: cancel its schedule first, or a wake could not run on it" }]);
		}
		const other = plannerTargetOf(workflowId);
		if (other && other.id !== targetId) throw new TargetStoreError("workflow_is_planner");
	}
	// Replacing or clearing the planner waits for the resume; naming the same one changes nothing.
	if (target.pausedAt !== null && workflowId !== target.plannerWorkflowId) throw pausedRefusal(target);
	const previous = readTarget(targetId)?.plannerWorkflowId ?? null;
	open()
		.prepare("UPDATE targets SET planner_workflow_id = ?, updated_at = ? WHERE id = ?")
		.run(workflowId, now(), targetId);
	// A Start attempt is about the planner it launched: another planner starts afresh.
	if (previous !== workflowId) clearStartAttempt(targetId);
	return readTarget(targetId) as Target;
}

export function setTargetPlannerPaused(targetId: string, paused: boolean): Target {
	ensureTargetsSchema();
	requireTarget(targetId);
	open()
		.prepare("UPDATE targets SET planner_paused = ?, updated_at = ? WHERE id = ?")
		.run(paused ? 1 : 0, now(), targetId);
	return readTarget(targetId) as Target;
}

// --- Milestones ----------------------------------------------------------

export interface MilestoneInput {
	title?: unknown;
	description?: unknown;
	position?: unknown;
	createdBy?: unknown;
	skipped?: unknown;
}

export function getMilestone(id: string): Milestone | null {
	ensureTargetsSchema();
	return readMilestone(id);
}

export function listMilestones(targetId: string): Milestone[] {
	ensureTargetsSchema();
	requireTarget(targetId);
	return milestonesOf(targetId);
}

/**
 * Adds a milestone at `position` (1-based; the ones from there on move down
 * one), or at the end when it is absent or past the end.
 */
export function addMilestone(targetId: string, input: MilestoneInput): Milestone {
	ensureTargetsSchema();
	requireTarget(targetId);
	if (input === null || typeof input !== "object") throw invalid([{ field: "body", message: "must be an object" }]);
	const errors: TargetFieldError[] = [];
	const title = requiredText(errors, "title", input.title, MAX_NAME, true);
	const description = optionalText(errors, "description", input.description, MAX_TEXT) ?? "";
	const position = optionalPosition(errors, "position", input.position);
	let createdBy: MilestoneCreator = "operator";
	if (input.createdBy !== undefined && input.createdBy !== null) {
		if (MILESTONE_CREATORS.includes(input.createdBy as MilestoneCreator)) createdBy = input.createdBy as MilestoneCreator;
		else errors.push({ field: "createdBy", message: `must be one of ${MILESTONE_CREATORS.join(", ")}` });
	}
	if (errors.length > 0) throw invalid(errors);
	const id = crypto.randomUUID();
	withTransaction(() => {
		const ordered = milestonesOf(targetId).map((m) => m.id);
		const index = position === undefined ? ordered.length : Math.min(position - 1, ordered.length);
		const at = now();
		open()
			.prepare(
				`INSERT INTO milestones (id, target_id, position, title, description, created_by, skipped, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
			)
			.run(id, targetId, index + 1, title as string, description, createdBy, at, at);
		ordered.splice(index, 0, id);
		renumberMilestones(targetId, ordered);
		touchTarget(targetId, at);
	});
	return readMilestone(id) as Milestone;
}

/** Edits a milestone's title, description or skip flag. */
export function updateMilestone(targetId: string, milestoneId: string, input: MilestoneInput): Milestone {
	ensureTargetsSchema();
	requireTarget(targetId);
	const milestone = requireMilestone(targetId, milestoneId);
	if (input === null || typeof input !== "object") throw invalid([{ field: "body", message: "must be an object" }]);
	const errors: TargetFieldError[] = [];
	const title = requiredText(errors, "title", input.title, MAX_NAME, false);
	const description = optionalText(errors, "description", input.description, MAX_TEXT);
	const skipped = optionalBoolean(errors, "skipped", input.skipped);
	if (errors.length > 0) throw invalid(errors);
	const sets: string[] = [];
	const params: (string | number)[] = [];
	if (title !== undefined) {
		sets.push("title = ?");
		params.push(title);
	}
	if (description !== undefined) {
		sets.push("description = ?");
		params.push(description);
	}
	if (skipped !== undefined) {
		sets.push("skipped = ?");
		params.push(skipped ? 1 : 0);
	}
	if (sets.length === 0) return milestone;
	const at = now();
	watchMilestones([milestone.id], () => {
		open()
			.prepare(`UPDATE milestones SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
			.run(...params, at, milestone.id);
		touchTarget(targetId, at);
	});
	return readMilestone(milestone.id) as Milestone;
}

/**
 * Deletes an empty milestone and closes the gap in the positions. One that
 * still has workflows is refused (`milestone_not_empty`): unlink or move them
 * first. Its releases go with it; log entries and wakes about it stay, detached.
 */
export function deleteMilestone(targetId: string, milestoneId: string): Milestone {
	ensureTargetsSchema();
	requireTarget(targetId);
	const milestone = requireMilestone(targetId, milestoneId);
	const workflowIds = (
		open().prepare("SELECT id FROM workflows WHERE milestone_id = ? ORDER BY milestone_order").all(milestone.id) as {
			id: string;
		}[]
	).map((r) => r.id);
	if (workflowIds.length > 0) throw new TargetStoreError("milestone_not_empty", { workflowIds });
	withTransaction(() => {
		const database = open();
		database.prepare("DELETE FROM target_releases WHERE milestone_id = ?").run(milestone.id);
		database.prepare("UPDATE target_log SET milestone_id = NULL WHERE milestone_id = ?").run(milestone.id);
		database.prepare("UPDATE target_wakes SET milestone_id = NULL WHERE milestone_id = ?").run(milestone.id);
		database.prepare("DELETE FROM milestones WHERE id = ?").run(milestone.id);
		renumberMilestones(targetId);
		touchTarget(targetId);
	});
	return milestone;
}

/** Puts a Target's milestones in the given order. The list must be exactly its milestones, each once. */
export function reorderMilestones(targetId: string, milestoneIds: unknown): Milestone[] {
	ensureTargetsSchema();
	requireTarget(targetId);
	const current = milestonesOf(targetId).map((m) => m.id);
	if (!Array.isArray(milestoneIds) || milestoneIds.some((id) => typeof id !== "string")) {
		throw invalid([{ field: "milestoneIds", message: "must be a list of milestone ids" }]);
	}
	const ids = milestoneIds as string[];
	const known = new Set(current);
	const errors: TargetFieldError[] = [];
	if (new Set(ids).size !== ids.length) errors.push({ field: "milestoneIds", message: "lists a milestone twice" });
	const foreign = ids.filter((id) => !known.has(id));
	if (foreign.length > 0) errors.push({ field: "milestoneIds", message: `not milestones of this target: ${foreign.join(", ")}` });
	const missing = current.filter((id) => !ids.includes(id));
	if (missing.length > 0) errors.push({ field: "milestoneIds", message: `missing milestones: ${missing.join(", ")}` });
	if (errors.length > 0) throw invalid(errors);
	withTransaction(() => {
		renumberMilestones(targetId, ids);
		touchTarget(targetId);
	});
	return milestonesOf(targetId);
}

/** Swaps a milestone with its neighbour above or below. At either end it is a no-op. */
export function moveMilestone(targetId: string, milestoneId: string, direction: unknown): Milestone[] {
	ensureTargetsSchema();
	requireTarget(targetId);
	const milestone = requireMilestone(targetId, milestoneId);
	if (direction !== "up" && direction !== "down") {
		throw invalid([{ field: "direction", message: "must be up or down" }]);
	}
	const ids = milestonesOf(targetId).map((m) => m.id);
	const index = ids.indexOf(milestone.id);
	const other = direction === "up" ? index - 1 : index + 1;
	if (other < 0 || other >= ids.length) return milestonesOf(targetId);
	[ids[index], ids[other]] = [ids[other], ids[index]];
	return reorderMilestones(targetId, ids);
}

// --- Workflow links ------------------------------------------------------

/** The milestone a new workflow is about to join: it must exist. Checked before anything is created. */
export function requireMilestoneForLink(milestoneId: unknown): Milestone {
	ensureTargetsSchema();
	if (typeof milestoneId !== "string" || milestoneId.trim() === "") {
		throw invalid([{ field: "milestoneId", message: "must be a milestone id" }]);
	}
	const milestone = readMilestone(milestoneId);
	if (!milestone) throw new TargetStoreError("unknown_milestone");
	return milestone;
}

/**
 * Links a workflow to a milestone (or unlinks it with null). `order` is its
 * 1-based position among the milestone's workflows; the ones from there on
 * move down. Without `order` it goes last, or stays where it is when it is
 * already in that milestone. Both milestones involved keep positions 1..k.
 */
export function setWorkflowMilestone(workflowId: string, milestoneId: string | null, order?: unknown): WorkflowTargetLink {
	ensureTargetsSchema();
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new TargetStoreError("unknown_workflow");
	const errors: TargetFieldError[] = [];
	const position = optionalPosition(errors, "order", order);
	if (errors.length > 0) throw invalid(errors);
	const previous = workflow.milestoneId;
	const previousMilestone = previous ? readMilestone(previous) : null;
	// Unlinking a workflow of a paused Target, or moving it to another Target, waits for the resume.
	// Linking one into a paused Target, or moving it between milestones of the same Target, does not.
	const pausedSource = previousMilestone ? readTarget(previousMilestone.targetId) : null;
	if (pausedSource?.pausedAt != null && (milestoneId === null || requireMilestoneForLink(milestoneId).targetId !== pausedSource.id)) {
		throw pausedRefusal(pausedSource);
	}
	if (milestoneId === null) {
		if (previous) {
			watchMilestones([previous], () =>
				withTransaction(() => {
					const at = now();
					open()
						.prepare("UPDATE workflows SET milestone_id = NULL, milestone_order = NULL, updated_at = ? WHERE id = ?")
						.run(at, workflowId);
					renumberMilestoneWorkflows(previous);
					if (previousMilestone) touchTarget(previousMilestone.targetId, at);
				}),
			);
		}
		return workflowTargetLink(workflowId);
	}
	const milestone = requireMilestoneForLink(milestoneId);
	if (plannerTargetOf(workflowId)) throw new TargetStoreError("workflow_is_planner");
	if (previous === milestone.id && position === undefined) return workflowTargetLink(workflowId);
	const watched = previous && previous !== milestone.id ? [previous, milestone.id] : [milestone.id];
	watchMilestones(watched, () => withTransaction(() => {
		const database = open();
		const at = now();
		const siblings = (
			database
				.prepare(
					`SELECT id FROM workflows WHERE milestone_id = ? AND id != ?
					 ORDER BY milestone_order IS NULL, milestone_order, created_at, rowid`,
				)
				.all(milestone.id, workflowId) as { id: string }[]
		).map((r) => r.id);
		const index = position === undefined ? siblings.length : Math.min(position - 1, siblings.length);
		siblings.splice(index, 0, workflowId);
		database
			.prepare("UPDATE workflows SET milestone_id = ?, updated_at = ? WHERE id = ?")
			.run(milestone.id, at, workflowId);
		const update = database.prepare("UPDATE workflows SET milestone_order = ? WHERE id = ?");
		siblings.forEach((id, i) => update.run(i + 1, id));
		if (previous && previous !== milestone.id) {
			renumberMilestoneWorkflows(previous);
			if (previousMilestone && previousMilestone.targetId !== milestone.targetId) {
				touchTarget(previousMilestone.targetId, at);
			}
		}
		touchTarget(milestone.targetId, at);
	}));
	return workflowTargetLink(workflowId);
}

/** What one workflow shows about its Target: the milestone it is in, or the Target it plans. */
export function workflowTargetLink(workflowId: string): WorkflowTargetLink {
	ensureTargetsSchema();
	const unlinked: WorkflowTargetLink = { target: null, milestone: null, milestoneOrder: null, plannerOf: null };
	const workflow = getWorkflow(workflowId);
	if (!workflow) return unlinked;
	const planned = plannerTargetOf(workflowId);
	const plannerOf = planned ? { id: planned.id, name: planned.name, paused: pauseHoldOf(planned) === "paused" } : null;
	const milestone = workflow.milestoneId ? readMilestone(workflow.milestoneId) : null;
	const target = milestone ? readTarget(milestone.targetId) : null;
	if (!milestone || !target) return { ...unlinked, plannerOf };
	const linked = linkedWorkflows([milestone.id]);
	const order = (linked.get(milestone.id) ?? []).find((w) => w.id === workflowId)?.order ?? null;
	return {
		target: { id: target.id, name: target.name, paused: pauseHoldOf(target) === "paused" },
		milestone: { id: milestone.id, position: milestone.position, title: milestone.title, status: statusOf(milestone, linked) },
		milestoneOrder: order,
		plannerOf,
	};
}

/**
 * The same for every workflow that is in a milestone or plans a Target, in a
 * few queries — for listings, where one lookup per workflow would add up.
 * Workflows absent from the map are in no Target.
 */
export function workflowTargetLinks(): Map<string, WorkflowTargetLink> {
	ensureTargetsSchema();
	const database = open();
	const targets = new Map(
		(database.prepare("SELECT * FROM targets").all() as Record<string, unknown>[])
			.map(rowToTarget)
			.map((t) => [t.id, t]),
	);
	const milestones = (database.prepare("SELECT * FROM milestones").all() as Record<string, unknown>[]).map(rowToMilestone);
	const linked = linkedWorkflows(milestones.map((m) => m.id));
	const links = new Map<string, WorkflowTargetLink>();
	for (const milestone of milestones) {
		const target = targets.get(milestone.targetId);
		if (!target) continue;
		const ref: MilestoneRef = {
			id: milestone.id,
			position: milestone.position,
			title: milestone.title,
			status: statusOf(milestone, linked),
		};
		for (const workflow of linked.get(milestone.id) ?? []) {
			links.set(workflow.id, {
				target: { id: target.id, name: target.name, paused: pauseHoldOf(target) === "paused" },
				milestone: ref,
				milestoneOrder: workflow.order,
				plannerOf: null,
			});
		}
	}
	for (const target of targets.values()) {
		if (!target.plannerWorkflowId) continue;
		const existing = links.get(target.plannerWorkflowId);
		const plannerOf = { id: target.id, name: target.name, paused: pauseHoldOf(target) === "paused" };
		links.set(
			target.plannerWorkflowId,
			existing ? { ...existing, plannerOf } : { target: null, milestone: null, milestoneOrder: null, plannerOf },
		);
	}
	return links;
}

// --- Releases and log ----------------------------------------------------

export interface ReleaseInput {
	milestoneId?: unknown;
	version?: unknown;
	tag?: unknown;
	notes?: unknown;
	links?: unknown;
}

/**
 * Records a milestone's release (and a `release` log entry saying so). A
 * milestone normally gets one; recording another keeps both, and the
 * milestone shows the latest.
 */
export function recordTargetRelease(targetId: string, input: ReleaseInput): TargetRelease {
	ensureTargetsSchema();
	requireTarget(targetId);
	if (input === null || typeof input !== "object") throw invalid([{ field: "body", message: "must be an object" }]);
	const errors: TargetFieldError[] = [];
	if (input.milestoneId === undefined || input.milestoneId === null || input.milestoneId === "") {
		errors.push({ field: "milestoneId", message: "is required" });
	}
	const version = requiredText(errors, "version", input.version, MAX_VERSION, true);
	const tag = optionalText(errors, "tag", input.tag, MAX_TAG) ?? "";
	const notes = optionalText(errors, "notes", input.notes, MAX_TEXT) ?? "";
	const links: ReleaseLink[] = [];
	if (input.links !== undefined && input.links !== null) {
		if (!Array.isArray(input.links) || input.links.length > MAX_LINKS) {
			errors.push({ field: "links", message: `must be a list of at most ${MAX_LINKS} {label, url}` });
		} else {
			input.links.forEach((link: unknown, i: number) => {
				const entry = link as Record<string, unknown> | null;
				const url = entry && typeof entry === "object" && typeof entry.url === "string" ? entry.url.trim() : "";
				const label = entry && typeof entry === "object" && typeof entry.label === "string" ? entry.label.trim() : "";
				if (url === "" || url.length > MAX_URL || label.length > MAX_NAME) {
					errors.push({ field: `links[${i}]`, message: "needs a url (and an optional label)" });
				} else if (!isWebUrl(url)) {
					// The Targets tab renders it as a link, on a page that holds the admin token.
					errors.push({ field: `links[${i}]`, message: "url must be an http:// or https:// address" });
				} else {
					links.push({ label: label || url, url });
				}
			});
		}
	}
	if (errors.length > 0) throw invalid(errors);
	const milestone = requireMilestone(targetId, input.milestoneId);
	const id = crypto.randomUUID();
	withTransaction(() => {
		const at = now();
		open()
			.prepare(
				`INSERT INTO target_releases (id, target_id, milestone_id, version, tag, notes, links, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(id, targetId, milestone.id, version as string, tag, notes, JSON.stringify(links), at);
		insertLog(targetId, milestone.id, "release", `Release ${version}${tag ? ` (tag ${tag})` : ""} recorded for M${milestone.position} · ${milestone.title}.`, at);
		touchTarget(targetId, at);
	});
	return rowToRelease(open().prepare("SELECT * FROM target_releases WHERE id = ?").get(id) as Record<string, unknown>);
}

function isWebUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

export function listTargetReleases(targetId: string): TargetRelease[] {
	ensureTargetsSchema();
	requireTarget(targetId);
	return (
		open()
			.prepare("SELECT * FROM target_releases WHERE target_id = ? ORDER BY created_at DESC, rowid DESC")
			.all(targetId) as Record<string, unknown>[]
	).map(rowToRelease);
}

export interface LogInput {
	kind?: unknown;
	message?: unknown;
	milestoneId?: unknown;
}

function insertLog(targetId: string, milestoneId: string | null, kind: TargetLogKind, message: string, at: string): string {
	const id = crypto.randomUUID();
	open()
		.prepare("INSERT INTO target_log (id, target_id, milestone_id, kind, message, created_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(id, targetId, milestoneId, kind, message, at);
	return id;
}

/** Adds an entry to a Target's log (its timeline). */
export function addTargetLog(targetId: string, input: LogInput): TargetLogEntry {
	ensureTargetsSchema();
	requireTarget(targetId);
	if (input === null || typeof input !== "object") throw invalid([{ field: "body", message: "must be an object" }]);
	const errors: TargetFieldError[] = [];
	if (!TARGET_LOG_KINDS.includes(input.kind as TargetLogKind)) {
		errors.push({ field: "kind", message: `must be one of ${TARGET_LOG_KINDS.join(", ")}` });
	}
	const message = requiredText(errors, "message", input.message, MAX_LOG_MESSAGE, true);
	if (errors.length > 0) throw invalid(errors);
	const milestoneId =
		input.milestoneId === undefined || input.milestoneId === null || input.milestoneId === ""
			? null
			: requireMilestone(targetId, input.milestoneId).id;
	const at = now();
	const id = withTransaction(() => {
		const logId = insertLog(targetId, milestoneId, input.kind as TargetLogKind, message as string, at);
		touchTarget(targetId, at);
		return logId;
	});
	return rowToLog(open().prepare("SELECT * FROM target_log WHERE id = ?").get(id) as Record<string, unknown>);
}

/** Newest first. */
export function listTargetLog(targetId: string, limit: number = TARGET_LOG_LIMIT): TargetLogEntry[] {
	ensureTargetsSchema();
	requireTarget(targetId);
	return (
		open()
			.prepare("SELECT * FROM target_log WHERE target_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
			.all(targetId, limit) as Record<string, unknown>[]
	).map(rowToLog);
}

/**
 * The hub's own log writes (wake, fail): no request body to validate, and the
 * message is the hub's, cut to the log's limit. Joins a transaction already open.
 */
export function recordTargetLog(
	targetId: string,
	milestoneId: string | null,
	kind: TargetLogKind,
	message: string,
	at: string = now(),
): TargetLogEntry {
	ensureTargetsSchema();
	const id = atomically(() => {
		const logId = insertLog(targetId, milestoneId, kind, message.slice(0, MAX_LOG_MESSAGE), at);
		touchTarget(targetId, at);
		return logId;
	});
	return rowToLog(open().prepare("SELECT * FROM target_log WHERE id = ?").get(id) as Record<string, unknown>);
}

/** A Target's operator notes created after `since` (all of them when null), oldest first. */
export function operatorNotesSince(targetId: string, since: string | null): TargetLogEntry[] {
	ensureTargetsSchema();
	return (
		open()
			.prepare(
				`SELECT * FROM target_log WHERE target_id = ? AND kind = 'operator' AND (? IS NULL OR created_at > ?)
				 ORDER BY created_at, rowid`,
			)
			.all(targetId, since, since) as Record<string, unknown>[]
	).map(rowToLog);
}

// --- Wakes (the planner's durable queue; target-wake.ts drives it) ---------

/** The workflows of one milestone, in order, with their statuses. */
export function milestoneWorkflowStatuses(milestoneId: string): { id: string; name: string; status: WorkflowStatus }[] {
	ensureTargetsSchema();
	return (linkedWorkflows([milestoneId]).get(milestoneId) ?? []).map(({ id, name, status }) => ({ id, name, status }));
}

/** The milestone's latest release, or null. */
export function latestMilestoneRelease(milestoneId: string): TargetRelease | null {
	ensureTargetsSchema();
	const row = open()
		.prepare("SELECT * FROM target_releases WHERE milestone_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
		.get(milestoneId);
	return row ? rowToRelease(row as Record<string, unknown>) : null;
}

export interface WakeInput {
	targetId: string;
	milestoneId: string | null;
	reason: TargetWakeReason;
	message: string;
	at?: string;
}

/** Queues a wake as `pending`. Joins a transaction already open. */
export function insertTargetWake(input: WakeInput): TargetWake {
	ensureTargetsSchema();
	const id = crypto.randomUUID();
	open()
		.prepare(
			`INSERT INTO target_wakes (id, target_id, milestone_id, reason, message, status, created_at, delivered_at, planner_step_id)
			 VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
		)
		.run(id, input.targetId, input.milestoneId, input.reason, input.message, input.at ?? now());
	return getTargetWake(id) as TargetWake;
}

export function getTargetWake(id: string): TargetWake | null {
	ensureTargetsSchema();
	const row = open().prepare("SELECT * FROM target_wakes WHERE id = ?").get(id);
	return row ? rowToWake(row as Record<string, unknown>) : null;
}

/** A Target's wakes in the order they were queued, optionally only those with `status`. */
export function listTargetWakes(targetId: string, status?: TargetWakeStatus): TargetWake[] {
	ensureTargetsSchema();
	const rows = status
		? open()
				.prepare("SELECT * FROM target_wakes WHERE target_id = ? AND status = ? ORDER BY created_at, rowid")
				.all(targetId, status)
		: open().prepare("SELECT * FROM target_wakes WHERE target_id = ? ORDER BY created_at, rowid").all(targetId);
	return (rows as Record<string, unknown>[]).map(rowToWake);
}

/** The Targets that have wakes still pending, by their oldest one. */
export function targetsWithPendingWakes(): string[] {
	ensureTargetsSchema();
	return (
		open()
			.prepare(
				`SELECT target_id, MIN(created_at) AS first FROM target_wakes WHERE status = 'pending'
				 GROUP BY target_id ORDER BY first`,
			)
			.all() as { target_id: string }[]
	).map((r) => r.target_id);
}

/**
 * Marks a pending wake delivered by `plannerStepId`. False when it is not
 * pending any more (someone delivered it first): the caller must not deliver it
 * again. Joins a transaction already open.
 */
export function markTargetWakeDelivered(id: string, plannerStepId: string, at: string = now()): boolean {
	ensureTargetsSchema();
	return (
		open()
			.prepare(
				"UPDATE target_wakes SET status = 'delivered', delivered_at = ?, planner_step_id = ? WHERE id = ? AND status = 'pending'",
			)
			.run(at, plannerStepId, id).changes > 0
	);
}

/** The first line of a wake's message: the note, or the milestone's headline. */
function wakeSummary(wake: TargetWake): string {
	return wake.message.split("\n", 1)[0] ?? "";
}

// --- Reporting (target-report.ts) ------------------------------------------

/** One milestone as a report snapshot needs it. */
export interface TargetReportMilestone {
	milestone: Milestone;
	status: MilestoneStatus;
	/** Its linked workflows, in milestone order. */
	workflowIds: string[];
	/** Its latest release, or null. */
	release: TargetRelease | null;
}

/** Everything a Target's report snapshot is built from. */
export interface TargetReportSource {
	target: Target;
	/** In position order. */
	milestones: TargetReportMilestone[];
	/** Digest of the last snapshot queued for reporting; null when none was. */
	reportedDigest: string | null;
}

/**
 * Every Target (or the one `targetId` names) with its milestones, their
 * workflows and latest releases, in four queries whatever the count: the
 * report pass reads this on every tick.
 */
export function targetReportSources(targetId?: string): TargetReportSource[] {
	ensureTargetsSchema();
	const database = open();
	const params: string[] = targetId === undefined ? [] : [targetId];
	const where = targetId === undefined ? "" : "WHERE target_id = ?";
	const targetRows = (
		targetId === undefined
			? database.prepare("SELECT * FROM targets ORDER BY created_at, rowid").all()
			: database.prepare("SELECT * FROM targets WHERE id = ?").all(targetId)
	) as Record<string, unknown>[];
	if (targetRows.length === 0) return [];
	const milestones = (
		database.prepare(`SELECT * FROM milestones ${where} ORDER BY position, created_at, rowid`).all(...params) as Record<
			string,
			unknown
		>[]
	).map(rowToMilestone);
	const linked = linkedWorkflows(milestones.map((m) => m.id));
	const latest = new Map<string, TargetRelease>();
	const releases = (
		database
			.prepare(`SELECT * FROM target_releases ${where} ORDER BY created_at DESC, rowid DESC`)
			.all(...params) as Record<string, unknown>[]
	).map(rowToRelease);
	for (const release of releases) if (!latest.has(release.milestoneId)) latest.set(release.milestoneId, release);
	return targetRows.map((row) => {
		const target = rowToTarget(row);
		return {
			target,
			milestones: milestones
				.filter((m) => m.targetId === target.id)
				.map((milestone) => ({
					milestone,
					status: statusOf(milestone, linked),
					workflowIds: (linked.get(milestone.id) ?? []).map((w) => w.id),
					release: latest.get(milestone.id) ?? null,
				})),
			reportedDigest: row.reported_digest == null ? null : String(row.reported_digest),
		};
	});
}

/** Records the digest of the snapshot just queued for a Target. Leaves `updated_at` alone. */
export function setTargetReportedDigest(targetId: string, digest: string): void {
	ensureTargetsSchema();
	open().prepare("UPDATE targets SET reported_digest = ? WHERE id = ?").run(digest, targetId);
}

/** Log entries never queued for reporting, oldest first, at most `limit`. */
export function unreportedTargetLog(limit: number): TargetLogEntry[] {
	ensureTargetsSchema();
	return (
		open()
			.prepare("SELECT * FROM target_log WHERE reported_at IS NULL ORDER BY created_at, rowid LIMIT ?")
			.all(limit) as Record<string, unknown>[]
	).map(rowToLog);
}

/** Marks log entries as queued for reporting, so no later pass sends them again. */
export function markTargetLogReported(ids: readonly string[], at: string = now()): void {
	ensureTargetsSchema();
	const update = open().prepare("UPDATE target_log SET reported_at = ? WHERE id = ?");
	for (const id of ids) update.run(at, id);
}

// --- Read models ---------------------------------------------------------

export type TargetArchivedFilter = "exclude" | "include" | "only";

/**
 * The Targets list, most recently changed first. `q` matches the name or the
 * goal, case-insensitively. Archived Targets are left out unless asked for.
 */
export function listTargets(options: { q?: string; archived?: TargetArchivedFilter } = {}): TargetListItem[] {
	ensureTargetsSchema();
	const database = open();
	const archived = options.archived ?? "exclude";
	const where =
		archived === "exclude" ? "WHERE archived_at IS NULL" : archived === "only" ? "WHERE archived_at IS NOT NULL" : "";
	let targets = (
		database.prepare(`SELECT * FROM targets ${where} ORDER BY updated_at DESC, rowid DESC`).all() as Record<
			string,
			unknown
		>[]
	).map(rowToTarget);
	const q = options.q?.trim().toLowerCase();
	if (q) targets = targets.filter((t) => t.name.toLowerCase().includes(q) || t.goal.toLowerCase().includes(q));
	if (targets.length === 0) return [];
	const placeholders = targets.map(() => "?").join(", ");
	const milestones = (
		database
			.prepare(`SELECT * FROM milestones WHERE target_id IN (${placeholders}) ORDER BY position, created_at, rowid`)
			.all(...targets.map((t) => t.id)) as Record<string, unknown>[]
	).map(rowToMilestone);
	const linked = linkedWorkflows(milestones.map((m) => m.id));
	return targets.map((target) => {
		const own = milestones.filter((m) => m.targetId === target.id);
		const statuses = own.map((m) => statusOf(m, linked));
		const currentIndex = statuses.findIndex((s) => s !== "done" && s !== "skipped");
		const current = currentIndex === -1 ? null : own[currentIndex];
		return {
			id: target.id,
			name: target.name,
			status: target.status,
			displayStatus: displayStatusOf(target.status, target.plannerPaused, pauseHoldOf(target) === "paused"),
			plannerPaused: target.plannerPaused,
			plannerWorkflowId: target.plannerWorkflowId,
			milestoneCount: own.length,
			milestonesDone: statuses.filter((s) => s === "done").length,
			milestoneStatuses: statuses,
			currentMilestone: current
				? { id: current.id, position: current.position, title: current.title, status: statuses[currentIndex] }
				: null,
			updatedAt: target.updatedAt,
			archivedAt: target.archivedAt,
		};
	});
}

/** One Target with its milestones (each with its workflows and latest release), releases, log and planner. */
export function getTargetDetail(id: string): TargetDetail | null {
	ensureTargetsSchema();
	const target = readTarget(id);
	if (!target) return null;
	const database = open();
	const milestones = milestonesOf(id);
	const linked = linkedWorkflows(milestones.map((m) => m.id));
	const releases = (
		database
			.prepare("SELECT * FROM target_releases WHERE target_id = ? ORDER BY created_at DESC, rowid DESC")
			.all(id) as Record<string, unknown>[]
	).map(rowToRelease);
	const log = (
		database
			.prepare("SELECT * FROM target_log WHERE target_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
			.all(id, TARGET_LOG_LIMIT) as Record<string, unknown>[]
	).map(rowToLog);
	const plannerWorkflow = target.plannerWorkflowId ? getWorkflow(target.plannerWorkflowId) : null;
	return {
		id: target.id,
		name: target.name,
		status: target.status,
		displayStatus: displayStatusOf(target.status, target.plannerPaused, pauseHoldOf(target) === "paused"),
		plannerPaused: target.plannerPaused,
		goal: target.goal,
		doneCriteria: target.doneCriteria,
		instructions: target.instructions,
		workdirs: target.workdirs,
		releaseTagPattern: target.releaseTagPattern,
		planner: plannerWorkflow
			? { workflowId: plannerWorkflow.id, name: plannerWorkflow.name, status: plannerWorkflow.status }
			: null,
		milestones: milestones.map((milestone) => {
			const latest = releases.find((r) => r.milestoneId === milestone.id) ?? null;
			return {
				id: milestone.id,
				position: milestone.position,
				title: milestone.title,
				description: milestone.description,
				createdBy: milestone.createdBy,
				skipped: milestone.skipped,
				status: statusOf(milestone, linked),
				workflows: (linked.get(milestone.id) ?? []).map((w) => ({
					id: w.id,
					name: w.name,
					status: w.status,
					order: w.order,
					progress: stepProgress(w.id),
				})),
				release: latest
					? { id: latest.id, version: latest.version, tag: latest.tag, createdAt: latest.createdAt }
					: null,
			};
		}),
		releases: releases.map(({ targetId: _targetId, ...release }) => release),
		log: log.map(({ targetId: _targetId, ...entry }) => entry),
		queuedWakes: listTargetWakes(id, "pending").map((wake) => ({
			id: wake.id,
			milestoneId: wake.milestoneId,
			reason: wake.reason,
			summary: wakeSummary(wake),
			createdAt: wake.createdAt,
		})),
		createdAt: target.createdAt,
		updatedAt: target.updatedAt,
		archivedAt: target.archivedAt,
	};
}

// --- Target pause (target-pause.ts) -----------------------------------------

const PAUSE_BLOCK_MESSAGES: Record<TargetPauseBlockReason, string> = {
	target_draft: "This Target is a draft: only an active Target can be paused.",
	target_achieved: "This Target is achieved, so there is nothing to pause.",
	target_abandoned: "This Target is abandoned, so there is nothing to pause.",
	target_archived: "This Target is archived. Unarchive it to pause it.",
};

/** Why the Target cannot be paused now, or null when it can. */
function pauseBlockOf(target: Target): TargetPauseBlockReason | null {
	if (target.status === "draft") return "target_draft";
	if (target.status === "achieved") return "target_achieved";
	if (target.status === "abandoned") return "target_abandoned";
	if (target.archivedAt !== null) return "target_archived";
	return null;
}

export interface TargetPauseOutcome {
	target: Target;
	/** True only for the call that paused it: a repeated pause changes nothing, not even the time. */
	paused: boolean;
}

/**
 * Pauses the whole Target: stores the time and writes the one log entry. The check
 * and the write are one synchronous step, so once this answers, no launch of the
 * Target can pass the guard of target-pause.ts. Refused (`target_pause_blocked`)
 * unless the Target is active and not archived. It kills, cancels and changes
 * nothing else; the Target stays `active`.
 */
export function pauseTargetRow(targetId: string, at: string = now()): TargetPauseOutcome {
	ensureTargetsSchema();
	const target = requireTarget(targetId);
	if (pauseHoldOf(target) === "paused") return { target, paused: false };
	const reason = pauseBlockOf(target);
	if (reason) throw new TargetStoreError("target_pause_blocked", { reason, message: PAUSE_BLOCK_MESSAGES[reason] });
	atomically(() => {
		// A pause again while resuming takes the resume back: what is still held stays held, in its order.
		open().prepare("UPDATE targets SET paused_at = ?, resumed_at = NULL WHERE id = ?").run(at, targetId);
		recordTargetLog(targetId, null, "wake", TARGET_PAUSED_LOG_MESSAGE, at);
	});
	return { target: readTarget(targetId) as Target, paused: true };
}

export interface TargetResumeOutcome {
	target: Target;
	/** True only for the call that ended the pause: a repeated resume, or one for a Target that is not paused, changes nothing. */
	resumed: boolean;
}

/**
 * Ends the operator's pause of a Target (target-resume.ts). One transaction: the
 * resume is stored (the pause ends and what it held is marked to be released, through
 * `resumed_at`) and the one log entry is written. Nothing is launched here. A Target
 * with nothing held is settled at once: its pause ends completely.
 */
export function resumeTargetRow(targetId: string, at: string = now()): TargetResumeOutcome {
	ensureTargetsSchema();
	const target = requireTarget(targetId);
	if (pauseHoldOf(target) !== "paused") return { target, resumed: false };
	atomically(() => {
		open().prepare("UPDATE targets SET resumed_at = ? WHERE id = ?").run(at, targetId);
		recordTargetLog(targetId, null, "wake", TARGET_RESUMED_LOG_MESSAGE, at);
		settleResumedTargets();
	});
	return { target: readTarget(targetId) as Target, resumed: true };
}

/**
 * Ends the resume of every resuming Target that has nothing held left: its pause
 * (`paused_at`) and its resume (`resumed_at`) clear together, so the launch guard lets
 * its work go on as it did before the pause. Called after every change that drops held
 * operations, so a resuming Target never waits for work that no longer exists.
 */
export function settleResumedTargets(): void {
	open()
		.prepare(
			`UPDATE targets SET paused_at = NULL, resumed_at = NULL
			 WHERE resumed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM target_held h WHERE h.target_id = targets.id)`,
		)
		.run();
}

/**
 * The paused Target a workflow belongs to: the one whose planner it is, or the one
 * whose milestone it is in (skipped milestones included). Read on every call, so a
 * workflow linked during the pause is covered at once. Null when none is paused
 * for it.
 *
 * A scheduled run is a clone, and a clone is in no milestone (cloning never copies
 * the link). So a workflow of a schedule's series belongs to the paused Target when
 * any workflow of its series is in one of that Target's milestones: the due run of
 * a linked workflow is held like the linked workflow's own launches.
 */
export function pausedTargetOfWorkflow(workflowId: string): Target | null {
	ensureTargetsSchema();
	const row = open()
		.prepare(
			`SELECT * FROM targets WHERE paused_at IS NOT NULL AND (
			   planner_workflow_id = ?1
			   OR id IN (
			     SELECT m.target_id FROM milestones m JOIN workflows w ON w.milestone_id = m.id
			     WHERE w.id = ?1
			        OR (w.series_id IS NOT NULL AND w.series_id IN (SELECT series_id FROM workflows WHERE id = ?1 AND series_id IS NOT NULL))
			   )
			 ) LIMIT 1`,
		)
		.get(workflowId);
	return row ? rowToTarget(row as Record<string, unknown>) : null;
}

/**
 * Refuses removing a workflow that a paused Target holds: removing its planner would clear the planner,
 * and removing one of its milestone's workflows would unlink it. Both wait for the resume (P7). Changes
 * nothing. A database that never had Targets has nothing paused, and its tables are not created here.
 */
export function refuseRemovalWhilePaused(workflowId: string): void {
	const table = open().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'targets'").get();
	if (!table) return;
	ensureTargetsSchema();
	const held = open()
		.prepare(
			`SELECT * FROM targets WHERE paused_at IS NOT NULL AND (
			   planner_workflow_id = ?1
			   OR id IN (SELECT m.target_id FROM milestones m JOIN workflows w ON w.milestone_id = m.id WHERE w.id = ?1)
			 ) LIMIT 1`,
		)
		.get(workflowId);
	if (held) throw pausedRefusal(rowToTarget(held as Record<string, unknown>));
}

/**
 * The other workflows of a workflow's schedule series (its clones, the armed occurrence): a paused
 * Target's guard covers them through the series (`pausedTargetOfWorkflow`), so its detail lists them too.
 */
export function seriesMembersOf(workflowId: string): string[] {
	ensureTargetsSchema();
	const rows = open()
		.prepare("SELECT id FROM workflows WHERE series_id IS NOT NULL AND series_id = (SELECT series_id FROM workflows WHERE id = ?) AND id != ?")
		.all(workflowId, workflowId) as Record<string, unknown>[];
	return rows.map((row) => String(row.id));
}

/**
 * Whether a workflow holds an operation of a paused Target. Its badge is owned by
 * that hold: the status repairs and reads leave it alone (workflow.ts reconcileStatus).
 */
export function holdsOperationOf(workflowId: string): boolean {
	ensureTargetsSchema();
	return open().prepare("SELECT 1 FROM target_held WHERE workflow_id = ? LIMIT 1").get(workflowId) !== undefined;
}

/**
 * Drops a workflow's held engine turn, when its run has nothing left to launch (it
 * completed). Its other held operations are not touched. Returns how many went.
 */
export function dropHeldTurn(workflowId: string): number {
	ensureTargetsSchema();
	const dropped = Number(open().prepare("DELETE FROM target_held WHERE workflow_id = ? AND step_key = ''").run(workflowId).changes);
	settleResumedTargets();
	return dropped;
}

/** The workflows of a Target: its planner first, then its milestones' workflows in milestone order. */
export function targetWorkflowIds(targetId: string): string[] {
	ensureTargetsSchema();
	const database = open();
	const planner = database.prepare("SELECT planner_workflow_id AS id FROM targets WHERE id = ?").get(targetId) as
		| { id: string | null }
		| undefined;
	const linked = (
		database
			.prepare(
				`SELECT w.id FROM workflows w JOIN milestones m ON w.milestone_id = m.id
				 WHERE m.target_id = ?
				 ORDER BY m.position, w.milestone_order IS NULL, w.milestone_order, w.created_at, w.rowid`,
			)
			.all(targetId) as { id: string }[]
	).map((r) => String(r.id));
	return planner?.id ? [String(planner.id), ...linked] : linked;
}

/** The kinds of work a pause holds, as a row keeps them (see `HeldOperation`). */
export interface HeldOperation {
	id: string;
	targetId: string;
	workflowId: string;
	/** The step the operation belongs to; null for the engine's turn (the next step is chosen when it is taken again). */
	stepId: string | null;
	kind: HeldOperationKind;
	/** What launching it again needs, as it would have been launched (the quota wait's replay data for the kind). */
	replay: unknown;
	heldAt: string;
}

export interface HoldOperationInput {
	targetId: string;
	workflowId: string;
	stepId: string | null;
	kind: HeldOperationKind;
	replay: unknown;
	at?: string;
}

function rowToHeld(row: Record<string, unknown>): HeldOperation {
	let replay: unknown = null;
	try {
		replay = JSON.parse(String(row.replay ?? "null")) as unknown;
	} catch {
		replay = null;
	}
	return {
		id: String(row.id),
		targetId: String(row.target_id),
		workflowId: String(row.workflow_id),
		stepId: row.step_id == null ? null : String(row.step_id),
		kind: HELD_OPERATION_KINDS.includes(row.kind as HeldOperationKind) ? (row.kind as HeldOperationKind) : "exec",
		replay,
		heldAt: String(row.held_at ?? ""),
	};
}

/**
 * Holds an operation of a paused Target. At most one per workflow and step: the
 * same event twice holds it once, and the first one stands. Returns the held
 * operation, or null when this workflow and step already hold one. Joins a
 * transaction already open.
 */
export function holdOperation(input: HoldOperationInput): HeldOperation | null {
	ensureTargetsSchema();
	const id = crypto.randomUUID();
	const inserted = open()
		.prepare(
			`INSERT OR IGNORE INTO target_held (id, target_id, workflow_id, step_id, step_key, kind, replay, held_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			id,
			input.targetId,
			input.workflowId,
			input.stepId,
			input.stepId ?? "",
			input.kind,
			JSON.stringify(input.replay ?? null),
			input.at ?? now(),
		).changes;
	if (inserted === 0) return null;
	return rowToHeld(open().prepare("SELECT * FROM target_held WHERE id = ?").get(id) as Record<string, unknown>);
}

/** The operations a Target's pause holds, in the order they were held. */
export function listHeldOperations(targetId: string): HeldOperation[] {
	ensureTargetsSchema();
	return (
		open().prepare("SELECT * FROM target_held WHERE target_id = ? ORDER BY rowid").all(targetId) as Record<string, unknown>[]
	).map(rowToHeld);
}

/** The held operations of one step, in the order they were held. */
/** The engine's held turn of a workflow (a row with no step), if it holds one. */
export function heldTurnOfWorkflow(workflowId: string): HeldOperation | null {
	ensureTargetsSchema();
	const row = open()
		.prepare("SELECT * FROM target_held WHERE workflow_id = ? AND step_id IS NULL AND kind = 'exec' ORDER BY rowid LIMIT 1")
		.get(workflowId);
	return row ? rowToHeld(row as Record<string, unknown>) : null;
}

/**
 * Drops the cut run's session from the held operations of a workflow (those of one kind, when given). A held run that the
 * usage limit cut resumes its own session, which belongs to the agent that was cut: a change of that agent ends it, so the
 * held run goes on in a new conversation (B2). The replay keeps everything else.
 */
export function clearHeldCutSessions(workflowId: string, kind?: string): void {
	ensureTargetsSchema();
	const rows = open().prepare("SELECT id, kind, replay FROM target_held WHERE workflow_id = ?").all(workflowId) as {
		id: string;
		kind: string;
		replay: string | null;
	}[];
	for (const row of rows) {
		if (kind !== undefined && row.kind !== kind) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(String(row.replay ?? "null"));
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		const replay = parsed as { cut?: { sessionId?: unknown } };
		if (!replay.cut || !replay.cut.sessionId) continue;
		setHeldReplay(row.id, { ...replay, cut: { ...replay.cut, sessionId: null } });
	}
}

export function heldOperationsOfStep(stepId: string): HeldOperation[] {
	ensureTargetsSchema();
	return (
		open().prepare("SELECT * FROM target_held WHERE step_id = ? ORDER BY rowid").all(stepId) as Record<string, unknown>[]
	).map(rowToHeld);
}

/** The steps of a workflow that hold an operation: the engine skips them, their hold owns them. */
export function heldStepIdsOf(workflowId: string): Set<string> {
	ensureTargetsSchema();
	const rows = open().prepare("SELECT step_id FROM target_held WHERE workflow_id = ? AND step_id IS NOT NULL").all(workflowId) as {
		step_id: string;
	}[];
	return new Set(rows.map((r) => String(r.step_id)));
}

/** Whether a held operation with this id is still held. */
export function heldOperationExists(id: string): boolean {
	ensureTargetsSchema();
	return open().prepare("SELECT 1 FROM target_held WHERE id = ?").get(id) !== undefined;
}

/** Replaces the replay data of a held operation (the release stores what it sent before a request). */
export function setHeldReplay(id: string, replay: unknown): void {
	ensureTargetsSchema();
	open().prepare("UPDATE target_held SET replay = ? WHERE id = ?").run(JSON.stringify(replay ?? null), id);
}

/**
 * Sets keys of a held row's replay data: the release's markers (the request it sent, the recovery the row names).
 * A key set to `undefined` is removed, so a cleared marker leaves the replay as it was before it was set. Stored in
 * the same row, so a stop leaves the marker and the row together.
 */
export function patchHeldReplay(id: string, patch: Record<string, unknown>): void {
	ensureTargetsSchema();
	const row = open().prepare("SELECT replay FROM target_held WHERE id = ?").get(id) as { replay?: unknown } | undefined;
	if (!row) return;
	let current: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(String(row.replay ?? "null")) as unknown;
		if (typeof parsed === "object" && parsed !== null) current = { ...(parsed as Record<string, unknown>) };
	} catch {
		current = {};
	}
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) delete current[key];
		else current[key] = value;
	}
	setHeldReplay(id, current);
}

/** The Targets whose resume is stored (paused and resuming): their held work is not released yet, or not all of it. */
export function listResumingTargetIds(): string[] {
	ensureTargetsSchema();
	return (
		open().prepare("SELECT id FROM targets WHERE paused_at IS NOT NULL AND resumed_at IS NOT NULL ORDER BY rowid").all() as { id: string }[]
	).map((row) => String(row.id));
}

/** Whether a workflow holds an operation other than `exceptId` (the release's own hold, when it is being launched). */
export function holdsOperationOtherThan(workflowId: string, exceptId: string | undefined): boolean {
	if (exceptId === undefined) return holdsOperationOf(workflowId);
	ensureTargetsSchema();
	return open().prepare("SELECT 1 FROM target_held WHERE workflow_id = ? AND id != ? LIMIT 1").get(workflowId, exceptId) !== undefined;
}

/**
 * Drops one held operation and holds the operation that waited for its step in its place (the release's deferred
 * launch, target-guard.ts), in one transaction: the step's key cannot be held twice, so the old row goes first, and
 * the Target settles only once the replacement is stored. Returns the replacement, or null.
 */
export function replaceHeldOperation(id: string, next: HoldOperationInput | null): HeldOperation | null {
	ensureTargetsSchema();
	return atomically(() => {
		open().prepare("DELETE FROM target_held WHERE id = ?").run(id);
		const stored = next ? holdOperation(next) : null;
		settleResumedTargets();
		return stored;
	});
}

/** Drops one held operation (its run started anyway, or it was taken back). Returns whether it was there. */
export function dropHeldOperation(id: string): boolean {
	ensureTargetsSchema();
	const dropped = open().prepare("DELETE FROM target_held WHERE id = ?").run(id).changes > 0;
	settleResumedTargets();
	return dropped;
}

/**
 * Drops every held operation of one step: its step was aborted, reset, deleted or
 * forced by the operator, so what was held for it can never run. Returns how many went.
 */
export function dropHeldOperationsOfStep(stepId: string): number {
	ensureTargetsSchema();
	const dropped = Number(open().prepare("DELETE FROM target_held WHERE step_id = ?").run(stepId).changes);
	settleResumedTargets();
	return dropped;
}

/** Drops every held operation of a workflow (the workflow was removed). Returns how many went. */
export function dropHeldOperationsOfWorkflow(workflowId: string): number {
	ensureTargetsSchema();
	const dropped = Number(open().prepare("DELETE FROM target_held WHERE workflow_id = ?").run(workflowId).changes);
	settleResumedTargets();
	return dropped;
}

/** Marks a held wake as logged, so the log says once that the Target pause holds it. True the first time only. */
export function markWakeHeldLogged(id: string): boolean {
	ensureTargetsSchema();
	return open().prepare("UPDATE target_wakes SET pause_logged = 1 WHERE id = ? AND pause_logged = 0").run(id).changes > 0;
}

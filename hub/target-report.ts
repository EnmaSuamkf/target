/**
 * Targets on the activity report (docs/targets.md, "Reporting"): what the hub
 * tells target-server about its Targets through `/ingest`, so the dashboard can
 * draw them. Three events, all with `workflow_id: null` (like the heartbeat):
 *
 *  - `target.snapshot` — the whole Target as the dashboard shows it: its
 *    fields, its milestones in position order with their derived status, their
 *    workflows and latest release. Never the free-text `instructions` nor the
 *    `workdirs`: they can carry paths and internal rules. `goal` and
 *    `done_criteria` are cut to 600 characters.
 *  - `target.log` — one per `target_log` row (wake, decision, release, fail,
 *    operator), its message cut to 500 characters.
 *  - `target.removed` — the Target was deleted on the hub.
 *
 * (The fourth piece, `target_id`/`milestone_id` on `workflow.updated`, lives
 * with the rest of that event in workflow.ts.)
 *
 * Snapshots and log entries go out from one pass, `reportTargets`, that the
 * daemon runs on every report tick right before the flush, rather than from
 * each place that changes a Target: a Target changes through its routes, the
 * planner's MCP calls, the wakes, and every status transition of every linked
 * workflow (the engine's, the run controls', a deleted workflow). One pass that
 * compares sees all of them, and the wire is the same — events only leave at
 * the flush anyway. Several changes between two ticks make one snapshot.
 *
 * A snapshot is sent only when it differs from the last one queued, by a
 * digest of its data, kept twice like `reportPlan`'s: in memory (the fast path,
 * no write when nothing changed) and in `targets.reported_digest` (so a restart
 * does not re-send every unchanged Target). A log entry is marked
 * `reported_at` once queued. Both markers are written in the same transaction
 * as the queue insert, which goes through `enqueueReportEvent` (it throws)
 * rather than `emit` (which swallows a failed insert): a snapshot or entry that
 * could not be queued is never recorded as sent, and the next pass retries it.
 * Nothing is read or marked while reporting is off,
 * so turning it on later sends what was missed. The decision to emit is the
 * effective report config's (`loadEffectiveReportConfig`): a device-linked hub
 * reports to its server, an unlinked one to its legacy URL.
 */
import * as crypto from "node:crypto";
import type { ReportConfig } from "./config.ts";
import { atomically, enqueueReportEvent } from "./db.ts";
import { loadEffectiveReportConfig } from "./remote-config.ts";
import { emit } from "./reporter.ts";
import {
	markTargetLogReported,
	pauseHoldOf,
	setTargetReportedDigest,
	targetReportSources,
	unreportedTargetLog,
	type MilestoneCreator,
	type MilestoneStatus,
	type TargetLogEntry,
	type TargetLogKind,
	type TargetReportSource,
	type TargetStatus,
} from "./targets-store.ts";

/** `goal` and `done_criteria` are cut to this many characters. */
export const REPORT_TEXT_MAX = 600;
/** A `target.log` message is cut to this many characters. */
export const REPORT_LOG_MESSAGE_MAX = 500;
/** Log entries one pass queues at most; a backlog drains over the next ticks. */
export const REPORT_LOG_ROWS_PER_PASS = 500;

/** `data` of a `target.snapshot` (docs/targets.md, "Reporting"). */
export interface TargetSnapshot {
	target_id: string;
	name: string;
	status: TargetStatus;
	planner_paused: boolean;
	goal: string;
	done_criteria: string;
	planner_workflow_id: string | null;
	release_tag_pattern: string;
	milestones: TargetSnapshotMilestone[];
	updated_at: string;
}

export interface TargetSnapshotMilestone {
	milestone_id: string;
	position: number;
	title: string;
	status: MilestoneStatus;
	created_by: MilestoneCreator;
	skipped: boolean;
	workflow_ids: string[];
	release: { version: string; tag: string; created_at: string } | null;
}

/** `data` of a `target.log`. */
export interface TargetLogEvent {
	target_id: string;
	milestone_id: string | null;
	kind: TargetLogKind;
	message: string;
	created_at: string;
}

/**
 * `text` in at most `max` characters: when it is longer, its first `max - 1`
 * and an ellipsis, so the dashboard shows that it goes on. Never splits a
 * surrogate pair.
 */
export function cutText(text: string, max: number): string {
	if (text.length <= max) return text;
	let head = text.slice(0, max - 1);
	const last = head.charCodeAt(head.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
	return `${head}…`;
}

/** The snapshot of one Target, exactly the reported fields. */
export function buildTargetSnapshot(source: TargetReportSource): TargetSnapshot {
	const { target } = source;
	return {
		target_id: target.id,
		name: target.name,
		status: target.status,
		// Either pause holds the planner's wakes (target-pause.ts): the server shows the Target as paused. A resumed
		// Target is not paused for the server, even while its held work is still released (target-resume.ts).
		planner_paused: target.plannerPaused || pauseHoldOf(target) === "paused",
		goal: cutText(target.goal, REPORT_TEXT_MAX),
		done_criteria: cutText(target.doneCriteria, REPORT_TEXT_MAX),
		planner_workflow_id: target.plannerWorkflowId,
		release_tag_pattern: target.releaseTagPattern,
		milestones: source.milestones.map(({ milestone, status, workflowIds, release }) => ({
			milestone_id: milestone.id,
			position: milestone.position,
			title: milestone.title,
			status,
			created_by: milestone.createdBy,
			skipped: milestone.skipped,
			workflow_ids: workflowIds,
			release: release ? { version: release.version, tag: release.tag, created_at: release.createdAt } : null,
		})),
		updated_at: target.updatedAt,
	};
}

/** The snapshot `reportTargets` would send for `targetId` now, or null when there is no such Target. */
export function targetSnapshot(targetId: string): TargetSnapshot | null {
	const [source] = targetReportSources(targetId);
	return source ? buildTargetSnapshot(source) : null;
}

/** `data` of the `target.log` for one log entry. */
export function buildTargetLogEvent(entry: TargetLogEntry): TargetLogEvent {
	return {
		target_id: entry.targetId,
		milestone_id: entry.milestoneId,
		kind: entry.kind,
		message: cutText(entry.message, REPORT_LOG_MESSAGE_MAX),
		created_at: entry.createdAt,
	};
}

/** The digest a snapshot is deduplicated by. The object's key order is fixed by `buildTargetSnapshot`. */
export function snapshotDigest(snapshot: TargetSnapshot): string {
	return crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

/** Digest of the last snapshot this process queued (or found already queued) per Target. */
const lastDigest = new Map<string, string>();

/** Forgets the in-memory digests, as a restart does (tests). */
export function resetTargetReportCacheForTests(): void {
	lastDigest.clear();
}

export interface TargetReportSummary {
	snapshots: number;
	logs: number;
}

/**
 * One report pass: a `target.snapshot` for every Target whose snapshot
 * changed since the last one queued, then a `target.log` for every log entry
 * not queued yet (oldest first, at most `REPORT_LOG_ROWS_PER_PASS`). A no-op
 * while reporting is off. Never throws: a Target that fails to build is
 * skipped and tried again next pass.
 */
export function reportTargets(config: ReportConfig = loadEffectiveReportConfig()): TargetReportSummary {
	const summary: TargetReportSummary = { snapshots: 0, logs: 0 };
	if (!config.enabled) return summary;
	let sources: TargetReportSource[];
	try {
		sources = targetReportSources();
	} catch {
		return summary;
	}
	for (const source of sources) {
		try {
			if (reportSnapshot(source)) summary.snapshots++;
		} catch {
			// Best-effort, like every report hook: the next pass tries again.
		}
	}
	try {
		summary.logs = reportLogEntries();
	} catch {
		// Same: the entries stay unreported and go out next pass.
	}
	return summary;
}

function reportSnapshot(source: TargetReportSource): boolean {
	const targetId = source.target.id;
	const snapshot = buildTargetSnapshot(source);
	const digest = snapshotDigest(snapshot);
	if (lastDigest.get(targetId) === digest) return false;
	if (source.reportedDigest === digest) {
		lastDigest.set(targetId, digest);
		return false;
	}
	atomically(() => {
		enqueueReportEvent({ kind: "target.snapshot", workflowId: null, sessionId: null, data: snapshot });
		setTargetReportedDigest(targetId, digest);
	});
	lastDigest.set(targetId, digest);
	return true;
}

function reportLogEntries(): number {
	const entries = unreportedTargetLog(REPORT_LOG_ROWS_PER_PASS);
	if (entries.length === 0) return 0;
	atomically(() => {
		for (const entry of entries) {
			enqueueReportEvent({ kind: "target.log", workflowId: null, sessionId: null, data: buildTargetLogEvent(entry) });
		}
		markTargetLogReported(entries.map((e) => e.id));
	});
	return entries.length;
}

/**
 * Tells the server a Target was deleted (`target.removed`). Called by the
 * delete route right after `removeTarget`. A no-op while reporting is off.
 */
export function reportTargetRemoved(targetId: string, config: ReportConfig = loadEffectiveReportConfig()): void {
	lastDigest.delete(targetId);
	emit("target.removed", { workflowId: null, sessionId: null, data: { target_id: targetId } }, config);
}

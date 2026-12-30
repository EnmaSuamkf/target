/**
 * Tests for target-report.ts — Targets on the activity report (docs/targets.md,
 * "Reporting"): `target.snapshot` with exactly the reported fields (never
 * `instructions` or `workdirs`; goal and done criteria cut to 600), sent only
 * when it changed (in-memory digest plus `targets.reported_digest`, so also
 * not after a restart), one `target.log` per log row (message cut to 500),
 * `target.removed` on delete, and `target_id`/`milestone_id` on
 * `workflow.updated` — all decided by the effective report config.
 *
 * Runs against a throwaway TARGET_HOME/AWB_HOME (its own SQLite file; hooks
 * point at a closed port), with reporting on through the legacy env URL unless
 * a test says otherwise. Nothing is sent anywhere: the events stay in the
 * durable queue (`report_events`), which is what these tests read.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-target-report-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ port: 1, hooks: {} }));

// A database from before reporting: the Targets tables as they first shipped,
// without `targets.reported_digest` and `target_log.reported_at`, with one
// Target and one log entry. Seeded before db.ts is imported, so the first
// test runs against the real upgrade path.
{
	const legacy = new DatabaseSync(path.join(tmpHome, "target.db"));
	legacy.exec(`
		CREATE TABLE targets (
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
			archived_at TEXT NULL
		);
		CREATE TABLE target_log (
			id TEXT PRIMARY KEY,
			target_id TEXT,
			milestone_id TEXT NULL,
			kind TEXT NOT NULL,
			message TEXT NOT NULL,
			created_at TEXT
		);
	`);
	const at = "2026-12-01T10:00:00.000Z";
	legacy
		.prepare("INSERT INTO targets (id, name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)")
		.run("legacy-target", "From before reporting", at, at);
	legacy
		.prepare("INSERT INTO target_log (id, target_id, milestone_id, kind, message, created_at) VALUES (?, ?, NULL, 'decision', ?, ?)")
		.run("legacy-log", "legacy-target", "an old decision", at);
	legacy.close();
}

const { deleteWorkflow, insertWorkflow, open, pendingReportEvents, setWorkflowStatus } = await import("./db.ts");
const {
	addMilestone,
	addTargetLog,
	createTarget,
	deleteMilestone,
	moveMilestone,
	recordTargetLog,
	recordTargetRelease,
	setTargetPlanner,
	setTargetPlannerPaused,
	setTargetStatus,
	setWorkflowMilestone,
	updateMilestone,
	updateTarget,
} = await import("./targets-store.ts");
const {
	REPORT_LOG_MESSAGE_MAX,
	REPORT_TEXT_MAX,
	cutText,
	reportTargets,
	resetTargetReportCacheForTests,
	targetSnapshot,
} = await import("./target-report.ts");
const { announceWorkflows, createWorkflow, reportWorkflowMeta } = await import("./workflow.ts");
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");

const cfg = loadConfig();
const server = createServer(cfg, () => {});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind a port");
const baseUrl = `http://127.0.0.1:${address.port}`;

test.after(() => {
	deleteDeviceLink();
	server.close();
});

async function call(method: string, route: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
	const res = await fetch(`${baseUrl}${route}`, {
		method,
		headers: {
			authorization: `Bearer ${cfg.adminToken}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { status: res.status, json, text };
}

function enableReporting(): void {
	process.env.TARGET_REPORT_URL = "https://ingest.example.com/ingest";
	process.env.TARGET_REPORT_TOKEN = "secret";
}

function disableReporting(): void {
	delete process.env.TARGET_REPORT_URL;
	delete process.env.TARGET_REPORT_TOKEN;
}

enableReporting();

interface QueuedEvent {
	kind: string;
	workflowId: string | null;
	sessionId: string | null;
	data: any;
	raw: string;
}

/** Every queued event of `kind`, oldest first, with its data parsed. */
function queued(kind: string): QueuedEvent[] {
	return pendingReportEvents(10_000)
		.filter((e) => e.kind === kind)
		.map((e) => ({ kind: e.kind, workflowId: e.workflowId, sessionId: e.sessionId, data: JSON.parse(e.payload), raw: e.payload }));
}

function snapshotsOf(targetId: string): QueuedEvent[] {
	return queued("target.snapshot").filter((e) => e.data.target_id === targetId);
}

function logsOf(targetId: string): QueuedEvent[] {
	return queued("target.log").filter((e) => e.data.target_id === targetId);
}

function updatesOf(workflowId: string): QueuedEvent[] {
	return queued("workflow.updated").filter((e) => e.workflowId === workflowId);
}

/** Empties the durable outbox, so each check only sees what happened since. */
function clearQueue(): void {
	open().prepare("DELETE FROM report_events").run();
}

let seq = 0;

/** A workflow wired straight into the DB (no awb hook), optionally with a status. */
function makeWorkflow(name = "workflow"): string {
	const id = `wf-report-${++seq}`;
	insertWorkflow({
		id,
		name: `${name} ${seq}`,
		agentName: `agent-report-${seq}`,
		hookUrl: "http://127.0.0.1:1/hook",
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	return id;
}

/** A reported Target with two milestones, and the queue emptied after its first snapshot. */
function reportedTarget(name: string) {
	const target = createTarget({ name, status: "active", goal: "the goal", doneCriteria: "the criteria" });
	const m1 = addMilestone(target.id, { title: "First" });
	const m2 = addMilestone(target.id, { title: "Second" });
	reportTargets();
	assert.equal(snapshotsOf(target.id).length, 1, "the new Target is reported once");
	clearQueue();
	return { target, m1, m2 };
}

/** One report pass; returns the snapshots it queued for `targetId`. */
function passFor(targetId: string): any[] {
	clearQueue();
	reportTargets();
	return snapshotsOf(targetId).map((e) => e.data);
}

test("a database from before reporting gets the columns; its Targets and old log entries are sent once", () => {
	clearQueue();
	reportTargets();
	const columns = (table: string) =>
		(open().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
	assert.ok(columns("targets").includes("reported_digest"));
	assert.ok(columns("target_log").includes("reported_at"));
	const snapshots = snapshotsOf("legacy-target");
	assert.equal(snapshots.length, 1);
	assert.equal(snapshots[0].data.name, "From before reporting");
	assert.deepEqual(
		logsOf("legacy-target").map((e) => e.data),
		[{ target_id: "legacy-target", milestone_id: null, kind: "decision", message: "an old decision", created_at: "2026-12-01T10:00:00.000Z" }],
	);
	clearQueue();
	reportTargets();
	assert.equal(snapshotsOf("legacy-target").length + logsOf("legacy-target").length, 0, "and only once");
});

const SNAPSHOT_FIELDS = [
	"done_criteria",
	"goal",
	"milestones",
	"name",
	"planner_paused",
	"planner_workflow_id",
	"release_tag_pattern",
	"status",
	"target_id",
	"updated_at",
];
const MILESTONE_FIELDS = ["created_by", "milestone_id", "position", "release", "skipped", "status", "title", "workflow_ids"];

test("target.snapshot carries exactly the reported fields, milestones in position order, and never instructions or workdirs", () => {
	clearQueue();
	const target = createTarget({
		name: "Snapshot fields",
		status: "active",
		goal: "Ship the thing",
		doneCriteria: "It is shipped",
		instructions: "QA-secret-instructions: never leave the hub",
		workdirs: ["/tmp/QA-secret-dir"],
		releaseTagPattern: "thing-v0.N.0",
	});
	const later = addMilestone(target.id, { title: "Later", createdBy: "planner" });
	const first = addMilestone(target.id, { title: "First", position: 1 });
	const a = makeWorkflow("in first");
	const b = makeWorkflow("in first too");
	setWorkflowMilestone(a, first.id);
	setWorkflowMilestone(b, first.id, 1);
	setWorkflowStatus(a, "running");

	reportTargets();

	const events = snapshotsOf(target.id);
	assert.equal(events.length, 1);
	const [event] = events;
	assert.equal(event.workflowId, null);
	assert.equal(event.sessionId, null);
	assert.deepEqual(Object.keys(event.data).sort(), SNAPSHOT_FIELDS);
	for (const milestone of event.data.milestones) assert.deepEqual(Object.keys(milestone).sort(), MILESTONE_FIELDS);
	const stored = open().prepare("SELECT updated_at FROM targets WHERE id = ?").get(target.id) as { updated_at: string };
	assert.deepEqual(event.data, {
		target_id: target.id,
		name: "Snapshot fields",
		status: "active",
		planner_paused: false,
		goal: "Ship the thing",
		done_criteria: "It is shipped",
		planner_workflow_id: null,
		release_tag_pattern: "thing-v0.N.0",
		milestones: [
			{
				milestone_id: first.id,
				position: 1,
				title: "First",
				status: "running",
				created_by: "operator",
				skipped: false,
				workflow_ids: [b, a],
				release: null,
			},
			{
				milestone_id: later.id,
				position: 2,
				title: "Later",
				status: "planned",
				created_by: "planner",
				skipped: false,
				workflow_ids: [],
				release: null,
			},
		],
		updated_at: stored.updated_at,
	});
	assert.deepEqual(targetSnapshot(target.id), event.data, "targetSnapshot is what the pass sends");
	for (const e of pendingReportEvents(10_000)) {
		assert.ok(!e.payload.includes("QA-secret-instructions"), `${e.kind} leaks the instructions`);
		assert.ok(!e.payload.includes("/tmp/QA-secret-dir"), `${e.kind} leaks the workdirs`);
	}
});

test("goal and done criteria are cut to 600 characters, shorter texts are sent whole", () => {
	clearQueue();
	const long = "g".repeat(800);
	const target = createTarget({ name: "Long texts", goal: long, doneCriteria: "d".repeat(601) });
	reportTargets();
	const [event] = snapshotsOf(target.id);
	assert.equal(event.data.goal.length, REPORT_TEXT_MAX);
	assert.equal(event.data.goal, `${"g".repeat(REPORT_TEXT_MAX - 1)}…`);
	assert.equal(event.data.done_criteria.length, REPORT_TEXT_MAX);
	assert.ok(event.data.done_criteria.startsWith("d".repeat(REPORT_TEXT_MAX - 1)));

	const exact = createTarget({ name: "Exact texts", goal: "x".repeat(600), doneCriteria: "" });
	reportTargets();
	const [exactEvent] = snapshotsOf(exact.id);
	assert.equal(exactEvent.data.goal, "x".repeat(600), "600 characters are not cut");
	assert.equal(exactEvent.data.done_criteria, "");
});

test("cutText never splits a surrogate pair", () => {
	const text = `${"a".repeat(8)}😀😀`;
	const cut = cutText(text, 10);
	assert.ok(cut.length <= 10);
	assert.equal(cut, `${"a".repeat(8)}…`);
	assert.equal(cutText("short", 10), "short");
});

test("an unchanged Target is not sent again: not on the next pass, nor after a restart", () => {
	const { target } = reportedTarget("Dedup");
	assert.deepEqual(passFor(target.id), [], "no change, no snapshot");
	assert.deepEqual(passFor(target.id), [], "still none");

	const row = open().prepare("SELECT reported_digest FROM targets WHERE id = ?").get(target.id) as {
		reported_digest: string | null;
	};
	assert.match(row.reported_digest ?? "", /^[0-9a-f]{64}$/, "the digest is persisted");

	// A restart: the in-memory digests are gone, the persisted one is not.
	resetTargetReportCacheForTests();
	assert.deepEqual(passFor(target.id), [], "a restart does not re-send an unchanged Target");

	// A change made while the hub was down still goes out after the restart.
	updateTarget(target.id, { name: "Dedup renamed" });
	resetTargetReportCacheForTests();
	const after = passFor(target.id);
	assert.equal(after.length, 1);
	assert.equal(after[0].name, "Dedup renamed");
	assert.deepEqual(passFor(target.id), []);
});

test("every kind of change sends one new snapshot that shows it", () => {
	const { target, m1, m2 } = reportedTarget("Changes");
	const planner = makeWorkflow("planner");
	const w1 = makeWorkflow("linked");
	const w2 = makeWorkflow("linked too");

	const changes: [string, () => void, (snapshot: any) => void][] = [
		["the Target's fields", () => updateTarget(target.id, { name: "Changes 2", goal: "new goal" }), (s) => {
			assert.equal(s.name, "Changes 2");
			assert.equal(s.goal, "new goal");
		}],
		["its status", () => setTargetStatus(target.id, "achieved"), (s) => assert.equal(s.status, "achieved")],
		["its planner", () => setTargetPlanner(target.id, planner), (s) => assert.equal(s.planner_workflow_id, planner)],
		["planner paused", () => setTargetPlannerPaused(target.id, true), (s) => assert.equal(s.planner_paused, true)],
		["a milestone renamed", () => updateMilestone(target.id, m1.id, { title: "First, renamed" }), (s) =>
			assert.equal(s.milestones[0].title, "First, renamed")],
		["a milestone added", () => addMilestone(target.id, { title: "Third" }), (s) => {
			assert.equal(s.milestones.length, 3);
			assert.equal(s.milestones[2].title, "Third");
		}],
		["milestones reordered", () => moveMilestone(target.id, m2.id, "up"), (s) =>
			assert.deepEqual(s.milestones.map((m: any) => m.milestone_id).slice(0, 2), [m2.id, m1.id])],
		["a milestone skipped", () => updateMilestone(target.id, m2.id, { skipped: true }), (s) => {
			assert.equal(s.milestones[0].skipped, true);
			assert.equal(s.milestones[0].status, "skipped");
		}],
		["a workflow linked", () => setWorkflowMilestone(w1, m1.id), (s) => {
			const m = s.milestones.find((x: any) => x.milestone_id === m1.id);
			assert.deepEqual(m.workflow_ids, [w1]);
			assert.equal(m.status, "ready");
		}],
		["another linked first", () => setWorkflowMilestone(w2, m1.id, 1), (s) =>
			assert.deepEqual(s.milestones.find((x: any) => x.milestone_id === m1.id).workflow_ids, [w2, w1])],
		["a linked workflow's status", () => setWorkflowStatus(w1, "running"), (s) =>
			assert.equal(s.milestones.find((x: any) => x.milestone_id === m1.id).status, "running")],
		["a release", () => recordTargetRelease(target.id, { milestoneId: m1.id, version: "v0.1.0", tag: "changes-v0.1.0" }), (s) => {
			const release = s.milestones.find((x: any) => x.milestone_id === m1.id).release;
			assert.equal(release.version, "v0.1.0");
			assert.equal(release.tag, "changes-v0.1.0");
			assert.match(release.created_at, /^\d{4}-\d\d-\d\dT/);
			assert.deepEqual(Object.keys(release).sort(), ["created_at", "tag", "version"]);
		}],
		["a workflow unlinked", () => setWorkflowMilestone(w2, null), (s) =>
			assert.deepEqual(s.milestones.find((x: any) => x.milestone_id === m1.id).workflow_ids, [w1])],
		["a linked workflow deleted", () => deleteWorkflow(w1), (s) => {
			const m = s.milestones.find((x: any) => x.milestone_id === m1.id);
			assert.deepEqual(m.workflow_ids, []);
			assert.equal(m.status, "planned");
		}],
		["an empty milestone deleted", () => deleteMilestone(target.id, m2.id), (s) =>
			assert.ok(!s.milestones.some((x: any) => x.milestone_id === m2.id))],
	];
	for (const [what, change, check] of changes) {
		change();
		const snapshots = passFor(target.id);
		assert.equal(snapshots.length, 1, `${what}: one new snapshot`);
		check(snapshots[0]);
		assert.deepEqual(passFor(target.id), [], `${what}: nothing more without another change`);
	}
});

test("target.log: one per log row with the message cut to 500, never sent twice", () => {
	const { target, m1 } = reportedTarget("Log");
	const note = addTargetLog(target.id, { kind: "decision", message: "n".repeat(700), milestoneId: m1.id });
	const hub = recordTargetLog(target.id, null, "wake", "M1 done → planner (step 3)");
	reportTargets();

	const logs = logsOf(target.id);
	assert.equal(logs.length, 2, "one event per row");
	// Events queued in the same millisecond leave in id order, so find each by its kind.
	const first = logs.find((e) => e.data.kind === "decision") as QueuedEvent;
	const second = logs.find((e) => e.data.kind === "wake") as QueuedEvent;
	assert.equal(first.workflowId, null);
	assert.equal(first.sessionId, null);
	assert.deepEqual(Object.keys(first.data).sort(), ["created_at", "kind", "message", "milestone_id", "target_id"]);
	assert.equal(first.data.kind, "decision");
	assert.equal(first.data.milestone_id, m1.id);
	assert.equal(first.data.created_at, note.createdAt);
	assert.equal(first.data.message.length, REPORT_LOG_MESSAGE_MAX);
	assert.equal(first.data.message, `${"n".repeat(REPORT_LOG_MESSAGE_MAX - 1)}…`);
	assert.deepEqual(second.data, {
		target_id: target.id,
		milestone_id: null,
		kind: "wake",
		message: "M1 done → planner (step 3)",
		created_at: hub.createdAt,
	});

	clearQueue();
	reportTargets();
	assert.equal(logsOf(target.id).length, 0, "a reported row is not sent again");
	resetTargetReportCacheForTests();
	reportTargets();
	assert.equal(logsOf(target.id).length, 0, "nor after a restart");

	// A release writes its own log row: it goes out with the new snapshot.
	clearQueue();
	recordTargetRelease(target.id, { milestoneId: m1.id, version: "v1.0.0" });
	reportTargets();
	assert.deepEqual(
		logsOf(target.id).map((e) => e.data.kind),
		["release"],
	);
	assert.equal(snapshotsOf(target.id).length, 1);
});

test("a snapshot or log entry that could not be queued is not marked as sent: the next pass sends it", () => {
	const { target, m1 } = reportedTarget("Queue down");
	addTargetLog(target.id, { kind: "decision", message: "kept for later", milestoneId: m1.id });
	const marks = () => ({
		digest: open().prepare("SELECT reported_digest AS d FROM targets WHERE id = ?").get(target.id)?.d,
		unreported: open().prepare("SELECT COUNT(*) AS n FROM target_log WHERE target_id = ? AND reported_at IS NULL").get(target.id)?.n,
	});
	const before = marks();
	assert.equal(before.unreported, 1);
	open().exec("CREATE TRIGGER queue_down BEFORE INSERT ON report_events BEGIN SELECT RAISE(ABORT, 'queue down'); END");
	try {
		assert.deepEqual(reportTargets(), { snapshots: 0, logs: 0 }, "the pass reports what it queued, and never throws");
		assert.deepEqual(marks(), before, "nothing is marked as sent");
	} finally {
		open().exec("DROP TRIGGER queue_down");
	}
	assert.equal(snapshotsOf(target.id).length, 0);

	reportTargets();
	assert.equal(snapshotsOf(target.id).length, 1, "the snapshot goes out once the queue takes it");
	assert.deepEqual(
		logsOf(target.id).map((e) => e.data.message),
		["kept for later"],
	);
	assert.equal(marks().unreported, 0);
});

test("target.removed when a Target is deleted; its workflows are re-announced with no Target", async () => {
	const { target, m1 } = reportedTarget("Removed");
	const linked = makeWorkflow("in removed");
	setWorkflowMilestone(linked, m1.id);
	reportWorkflowMeta(linked);
	assert.equal(updatesOf(linked).at(-1)?.data.target_id, target.id);
	reportTargets();
	clearQueue();

	const res = await call("DELETE", `/api/targets/${target.id}`);
	assert.equal(res.status, 200, res.text);

	const removed = queued("target.removed");
	assert.equal(removed.length, 1);
	assert.equal(removed[0].workflowId, null);
	assert.equal(removed[0].sessionId, null);
	assert.deepEqual(removed[0].data, { target_id: target.id });
	const updates = updatesOf(linked);
	assert.equal(updates.length, 1, "the unlinked workflow is re-announced");
	assert.equal(updates[0].data.target_id, null);
	assert.equal(updates[0].data.milestone_id, null);

	clearQueue();
	reportTargets();
	assert.equal(snapshotsOf(target.id).length, 0, "a deleted Target is never snapshotted again");
});

test("workflow.updated carries target_id and milestone_id: on link, on unlink, and on create into a milestone", async () => {
	const { target, m1, m2 } = reportedTarget("Workflow fields");
	const workflowId = makeWorkflow("linked by route");

	const link = await call("PUT", `/api/workflows/${workflowId}/milestone`, { milestoneId: m1.id });
	assert.equal(link.status, 200, link.text);
	let updates = updatesOf(workflowId);
	assert.equal(updates.length, 1);
	assert.equal(updates[0].workflowId, workflowId);
	assert.deepEqual(Object.keys(updates[0].data).sort(), [
		"agent",
		"agent_name",
		"image",
		"milestone_id",
		"name",
		"recovery_agent",
		"recovery_effort",
		"recovery_model",
		"sandbox",
		"target_id",
	]);
	assert.equal(updates[0].data.recovery_agent, null, "the workflow's own agent (contract A3)");
	assert.equal(updates[0].data.target_id, target.id);
	assert.equal(updates[0].data.milestone_id, m1.id);

	clearQueue();
	const move = await call("PUT", `/api/workflows/${workflowId}/milestone`, { milestoneId: m2.id });
	assert.equal(move.status, 200, move.text);
	updates = updatesOf(workflowId);
	assert.equal(updates.length, 1);
	assert.equal(updates[0].data.milestone_id, m2.id);

	clearQueue();
	const same = await call("PUT", `/api/workflows/${workflowId}/milestone`, { milestoneId: m2.id });
	assert.equal(same.status, 200, same.text);
	assert.equal(updatesOf(workflowId).length, 0, "the same link again is not re-announced");

	clearQueue();
	const unlink = await call("PUT", `/api/workflows/${workflowId}/milestone`, { milestoneId: null });
	assert.equal(unlink.status, 200, unlink.text);
	updates = updatesOf(workflowId);
	assert.equal(updates.length, 1);
	assert.equal(updates[0].data.target_id, null);
	assert.equal(updates[0].data.milestone_id, null);

	clearQueue();
	const created = createWorkflow("Created into M1", { workdir: tmpHome, milestoneId: m1.id });
	const createdUpdates = updatesOf(created.id);
	assert.equal(createdUpdates.length, 1, "a workflow created into a milestone is announced with it");
	assert.equal(createdUpdates[0].data.target_id, target.id);
	assert.equal(createdUpdates[0].data.milestone_id, m1.id);

	// The startup announce agrees: nothing left to re-send for either.
	clearQueue();
	announceWorkflows();
	assert.equal(updatesOf(workflowId).length, 0);
	assert.equal(updatesOf(created.id).length, 0);
});

test("reporting off: nothing is queued or marked, and turning it on sends what was missed", () => {
	disableReporting();
	try {
		clearQueue();
		const target = createTarget({ name: "While off" });
		addTargetLog(target.id, { kind: "operator", message: "written while off" });
		const workflowId = makeWorkflow("linked while off");
		const milestone = addMilestone(target.id, { title: "Only" });
		setWorkflowMilestone(workflowId, milestone.id);
		reportWorkflowMeta(workflowId);
		reportTargets();
		assert.equal(pendingReportEvents(10_000).length, 0, "nothing is queued");
		const row = open().prepare("SELECT reported_digest FROM targets WHERE id = ?").get(target.id) as {
			reported_digest: string | null;
		};
		assert.equal(row.reported_digest, null, "no digest is persisted");

		enableReporting();
		reportTargets();
		assert.equal(snapshotsOf(target.id).length, 1);
		assert.deepEqual(
			logsOf(target.id).map((e) => e.data.message),
			["written while off"],
		);
		reportWorkflowMeta(workflowId);
		assert.equal(updatesOf(workflowId).at(-1)?.data.target_id, target.id);
	} finally {
		enableReporting();
	}
});

test("emission follows the effective report config: a device-linked hub without a legacy URL reports Targets", () => {
	disableReporting();
	try {
		clearQueue();
		beginDeviceLink({ origin: "https://server.example", deviceName: "target-report" });
		activateDeviceCredential({ deviceId: "dev_target_report", deviceSecret: "secret", scopes: ["ingest:write"], credentialVersion: 1 });
		const target = createTarget({ name: "Linked" });
		const milestone = addMilestone(target.id, { title: "M1" });
		addTargetLog(target.id, { kind: "decision", message: "linked note" });
		const workflowId = makeWorkflow("linked hub");
		setWorkflowMilestone(workflowId, milestone.id);
		reportWorkflowMeta(workflowId);
		reportTargets();
		assert.equal(snapshotsOf(target.id).length, 1, "target.snapshot goes out through the device link");
		assert.equal(logsOf(target.id).length, 1, "target.log too");
		assert.equal(updatesOf(workflowId).at(-1)?.data.milestone_id, milestone.id, "and workflow.updated");
	} finally {
		deleteDeviceLink();
		enableReporting();
	}
});

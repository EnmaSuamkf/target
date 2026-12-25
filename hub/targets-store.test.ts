/**
 * Tests for targets-store.ts: the Targets tables, the derived milestone
 * status, gap-free positions, the workflow ↔ milestone link and its edge rules
 * (delete, clone, deleting a Target, the planner), and the in-place upgrade of
 * an existing database.
 *
 * Same convention as report-announce-digest-migration.test.ts: a `workflows`
 * table as it looked before Targets existed is seeded first, THEN db.ts is
 * imported, so every assertion below runs against the real upgrade path. Runs
 * against a throwaway TARGET_HOME/AWB_HOME, so nothing here touches the
 * operator's real ~/.target or broker config.
 */
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TargetStoreError as TargetStoreErrorType } from "./targets-store.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-targets-store-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

{
	const legacy = new DatabaseSync(path.join(tmpHome, "target.db"));
	legacy.exec(`
		CREATE TABLE workflows (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			agent_name TEXT NOT NULL UNIQUE,
			hook_url TEXT NOT NULL,
			secret TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'draft',
			last_session_id TEXT,
			md_path TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
	`);
	const now = new Date().toISOString();
	const insert = legacy.prepare(
		"INSERT INTO workflows (id, name, agent_name, hook_url, secret, status, md_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	insert.run("legacy-wf", "from before Targets", "legacy-agent", "http://127.0.0.1:1/hook", "s", "completed", path.join(tmpHome, "legacy.md"), now, now);
	insert.run("legacy-wf-2", "deleted before Targets is used", "legacy-agent-2", "http://127.0.0.1:1/hook", "s", "draft", path.join(tmpHome, "legacy-2.md"), now, now);
	legacy.close();
}

const { deleteWorkflow, getWorkflow, insertStep, insertWorkflow, listWorkflows, open, setWorkflowStatus } = await import("./db.ts");
const store = await import("./targets-store.ts");
const { archiveWorkflow, cloneWorkflow, createWorkflow, removeTarget, setSchedule, setWorkflowArchiveListener } = await import("./workflow.ts");
const {
	addMilestone,
	addTargetLog,
	createTarget,
	deleteMilestone,
	deleteTarget,
	deriveMilestoneStatus,
	displayStatusOf,
	ensureTargetsSchema,
	getTargetDetail,
	listMilestones,
	listTargets,
	moveMilestone,
	recordTargetRelease,
	reorderMilestones,
	setTargetPlanner,
	setTargetPlannerPaused,
	setTargetStatus,
	setWorkflowMilestone,
	TARGET_LOG_LIMIT,
	TargetStoreError,
	updateMilestone,
	updateTarget,
	workflowTargetLink,
	workflowTargetLinks,
} = store;

type WorkflowStatus = NonNullable<ReturnType<typeof getWorkflow>>["status"];

function columns(table: string): string[] {
	return (open().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

function tableExists(table: string): boolean {
	return Boolean(open().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function storeError(fn: () => unknown): TargetStoreErrorType {
	try {
		fn();
	} catch (err) {
		assert.ok(err instanceof TargetStoreError, `expected a TargetStoreError, got ${String(err)}`);
		return err;
	}
	assert.fail("expected the call to throw");
}

function codeOf(fn: () => unknown): string {
	return storeError(fn).code;
}

/** A bare workflow row (no awb hook), optionally with a status. */
function wf(name: string, status?: WorkflowStatus): string {
	const id = crypto.randomUUID();
	insertWorkflow({
		id,
		name,
		agentName: `agent-${id}`,
		hookUrl: "http://127.0.0.1:1/hook",
		secret: "s",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	if (status) setWorkflowStatus(id, status);
	return id;
}

function positions(targetId: string): [string, number][] {
	return listMilestones(targetId).map((m) => [m.title, m.position]);
}

function milestoneWorkflows(targetId: string, milestoneId: string): [string, number][] {
	const milestone = getTargetDetail(targetId)?.milestones.find((m) => m.id === milestoneId);
	assert.ok(milestone, "milestone in the detail");
	return milestone.workflows.map((w) => [w.name, w.order]);
}

function milestoneStatus(targetId: string, milestoneId: string): string | undefined {
	return getTargetDetail(targetId)?.milestones.find((m) => m.id === milestoneId)?.status;
}

// --- Upgrade --------------------------------------------------------------

test("an existing database without the tables and columns is upgraded in place by open()", () => {
	open();
	const workflowColumns = columns("workflows");
	assert.ok(workflowColumns.includes("milestone_id"), "workflows.milestone_id added");
	assert.ok(workflowColumns.includes("milestone_order"), "workflows.milestone_order added");
	const indexes = (open().prepare("PRAGMA index_list(workflows)").all() as { name: string }[]).map((i) => i.name);
	assert.ok(indexes.includes("idx_workflows_milestone"), "index on workflows.milestone_id");

	const legacy = getWorkflow("legacy-wf");
	assert.ok(legacy, "the pre-upgrade workflow is still readable");
	assert.equal(legacy.status, "completed");
	assert.equal(legacy.milestoneId, null);
	assert.equal(legacy.milestoneOrder, null);

	// Nothing has used Targets yet: deleting a workflow must not need the tables.
	assert.equal(tableExists("targets"), false);
	assert.equal(deleteWorkflow("legacy-wf-2"), true);
	assert.equal(getWorkflow("legacy-wf-2"), null);

	ensureTargetsSchema();
	ensureTargetsSchema(); // idempotent
	assert.deepEqual(columns("targets"), [
		"id",
		"name",
		"goal",
		"done_criteria",
		"instructions",
		"workdirs",
		"release_tag_pattern",
		"status",
		"planner_workflow_id",
		"planner_paused",
		"created_at",
		"updated_at",
		"archived_at",
		// What target-report.ts last queued for the report server.
		"reported_digest",
		"start_phase",
		"start_step_id",
		"start_cause",
		"start_at",
		"start_plan",
		// The Target pause (target-pause.ts): when the operator paused the whole Target.
		"paused_at",
		"resumed_at",
	]);
	assert.deepEqual(columns("milestones"), [
		"id",
		"target_id",
		"position",
		"title",
		"description",
		"created_by",
		"skipped",
		"created_at",
		"updated_at",
	]);
	assert.deepEqual(columns("target_releases"), [
		"id",
		"target_id",
		"milestone_id",
		"version",
		"tag",
		"notes",
		"links",
		"created_at",
	]);
	assert.deepEqual(columns("target_log"), ["id", "target_id", "milestone_id", "kind", "message", "created_at", "reported_at"]);
	assert.deepEqual(listTargets(), []);
	assert.deepEqual(workflowTargetLink("legacy-wf"), { target: null, milestone: null, milestoneOrder: null, plannerOf: null });
});

// --- Derived status -------------------------------------------------------

test("the derived milestone status applies the rules in order", () => {
	const cases: [boolean, WorkflowStatus[], string][] = [
		// 1. skipped wins over everything
		[true, [], "skipped"],
		[true, ["failed", "completed"], "skipped"],
		[true, ["running"], "skipped"],
		// 2. no workflows
		[false, [], "planned"],
		// 3. some failed and none running/recovering
		[false, ["failed"], "failed"],
		[false, ["failed", "completed"], "failed"],
		[false, ["failed", "draft"], "failed"],
		[false, ["failed", "waiting"], "failed"],
		[false, ["failed", "paused"], "failed"],
		[false, ["failed", "running"], "running"],
		[false, ["failed", "recovering"], "running"],
		// 4. all completed
		[false, ["completed"], "done"],
		[false, ["completed", "completed", "completed"], "done"],
		// 5. some waiting
		[false, ["waiting"], "waiting"],
		[false, ["waiting", "completed"], "waiting"],
		[false, ["waiting", "draft"], "waiting"],
		[false, ["waiting", "running"], "waiting"],
		// 6. all draft
		[false, ["draft"], "ready"],
		[false, ["draft", "draft"], "ready"],
		// 7. anything else
		[false, ["running"], "running"],
		[false, ["recovering"], "running"],
		[false, ["paused"], "running"],
		[false, ["completed", "draft"], "running"],
		[false, ["completed", "paused"], "running"],
		[false, ["draft", "running"], "running"],
	];
	for (const [skipped, statuses, expected] of cases) {
		assert.equal(
			deriveMilestoneStatus(skipped, statuses),
			expected,
			`skipped=${skipped} workflows=[${statuses.join(", ")}]`,
		);
	}
});

test("displayStatus is paused only while active with the planner paused", () => {
	assert.equal(displayStatusOf("active", true), "paused");
	assert.equal(displayStatusOf("active", false), "active");
	assert.equal(displayStatusOf("draft", true), "draft");
	assert.equal(displayStatusOf("achieved", true), "achieved");
	assert.equal(displayStatusOf("abandoned", false), "abandoned");
});

// --- Targets --------------------------------------------------------------

test("targets: create, read, update and validate", () => {
	const target = createTarget({ name: "  T-crud  " });
	assert.equal(target.name, "T-crud");
	assert.equal(target.status, "draft");
	assert.equal(target.goal, "");
	assert.deepEqual(target.workdirs, []);
	assert.equal(target.plannerWorkflowId, null);
	assert.equal(target.plannerPaused, false);
	assert.match(target.id, /^[0-9a-f-]{36}$/);

	const listed = listTargets().find((t) => t.id === target.id);
	assert.ok(listed);
	assert.equal(listed.milestoneCount, 0);
	assert.equal(listed.milestonesDone, 0);
	assert.deepEqual(listed.milestoneStatuses, []);
	assert.equal(listed.currentMilestone, null);
	assert.equal(listed.displayStatus, "draft");

	const updated = updateTarget(target.id, {
		goal: "Ship it",
		doneCriteria: "Tests green",
		instructions: "No docker",
		releaseTagPattern: "t-v0.N.0",
		workdirs: ["/tmp/a", " /tmp/b ", "/tmp/a", ""],
		status: "active",
	});
	assert.equal(updated.goal, "Ship it");
	assert.equal(updated.doneCriteria, "Tests green");
	assert.equal(updated.instructions, "No docker");
	assert.equal(updated.releaseTagPattern, "t-v0.N.0");
	assert.deepEqual(updated.workdirs, ["/tmp/a", "/tmp/b"]);
	assert.equal(updated.status, "active");
	assert.equal(setTargetStatus(target.id, "achieved").status, "achieved");

	const badStatus = storeError(() => updateTarget(target.id, { status: "paused" }));
	assert.equal(badStatus.code, "invalid_target");
	assert.deepEqual(badStatus.errors.map((e) => e.field), ["status"]);
	assert.equal(codeOf(() => createTarget({ goal: "no name" })), "invalid_target");
	assert.equal(codeOf(() => createTarget({ name: "   " })), "invalid_target");
	assert.equal(codeOf(() => updateTarget(target.id, { name: "" })), "invalid_target");
	assert.equal(codeOf(() => updateTarget(target.id, { workdirs: "/tmp" })), "invalid_target");
	assert.equal(codeOf(() => updateTarget(target.id, { goal: 42 })), "invalid_target");
	assert.equal(codeOf(() => updateTarget("nope", { goal: "x" })), "unknown_target");
	assert.equal(codeOf(() => setTargetStatus("nope", "active")), "unknown_target");
	assert.equal(getTargetDetail("nope"), null);

	// Search and archive.
	assert.ok(listTargets({ q: "ship" }).some((t) => t.id === target.id), "q matches the goal");
	assert.ok(!listTargets({ q: "zzz" }).some((t) => t.id === target.id));
	updateTarget(target.id, { archived: true });
	assert.ok(!listTargets().some((t) => t.id === target.id), "archived targets are hidden by default");
	assert.ok(listTargets({ archived: "only" }).some((t) => t.id === target.id));
	updateTarget(target.id, { archived: false });
	assert.ok(listTargets().some((t) => t.id === target.id));
});

// --- Milestones -----------------------------------------------------------

test("milestones keep positions 1..N without gaps", () => {
	const target = createTarget({ name: "T-positions" });
	const m1 = addMilestone(target.id, { title: "M1" });
	const m2 = addMilestone(target.id, { title: "M2" });
	const m3 = addMilestone(target.id, { title: "M3", createdBy: "planner" });
	assert.deepEqual(positions(target.id), [["M1", 1], ["M2", 2], ["M3", 3]]);
	assert.equal(m3.createdBy, "planner");
	assert.equal(m1.createdBy, "operator");

	const m0 = addMilestone(target.id, { title: "M0", position: 1 });
	assert.deepEqual(positions(target.id), [["M0", 1], ["M1", 2], ["M2", 3], ["M3", 4]]);
	addMilestone(target.id, { title: "M-mid", position: 3 });
	assert.deepEqual(positions(target.id), [["M0", 1], ["M1", 2], ["M-mid", 3], ["M2", 4], ["M3", 5]]);
	const last = addMilestone(target.id, { title: "M-last", position: 99 });
	assert.equal(last.position, 6, "a position past the end appends");

	assert.equal(codeOf(() => addMilestone(target.id, { title: "bad", position: 0 })), "invalid_target");
	assert.equal(codeOf(() => addMilestone(target.id, { title: "bad", position: 1.5 })), "invalid_target");
	assert.equal(codeOf(() => addMilestone(target.id, { title: "" })), "invalid_target");
	assert.equal(codeOf(() => addMilestone(target.id, { title: "bad", createdBy: "robot" })), "invalid_target");
	assert.equal(codeOf(() => addMilestone("nope", { title: "x" })), "unknown_target");

	// Delete empty milestones: the gap closes.
	const mid = listMilestones(target.id).find((m) => m.title === "M-mid");
	assert.ok(mid);
	deleteMilestone(target.id, mid.id);
	deleteMilestone(target.id, last.id);
	assert.deepEqual(positions(target.id), [["M0", 1], ["M1", 2], ["M2", 3], ["M3", 4]]);

	// Reorder with a permutation.
	reorderMilestones(target.id, [m3.id, m1.id, m0.id, m2.id]);
	assert.deepEqual(positions(target.id), [["M3", 1], ["M1", 2], ["M0", 3], ["M2", 4]]);
	const missing = storeError(() => reorderMilestones(target.id, [m3.id, m1.id, m0.id]));
	assert.equal(missing.code, "invalid_target");
	assert.match(missing.errors.map((e) => e.message).join(" "), /missing/);
	assert.equal(codeOf(() => reorderMilestones(target.id, [m3.id, m1.id, m0.id, m0.id])), "invalid_target");
	assert.equal(codeOf(() => reorderMilestones(target.id, [m3.id, m1.id, m0.id, m2.id, "foreign"])), "invalid_target");
	assert.equal(codeOf(() => reorderMilestones(target.id, "nope")), "invalid_target");
	assert.deepEqual(positions(target.id), [["M3", 1], ["M1", 2], ["M0", 3], ["M2", 4]], "a refused reorder changes nothing");

	// Move up and down, with no-ops at the ends.
	moveMilestone(target.id, m0.id, "up");
	assert.deepEqual(positions(target.id), [["M3", 1], ["M0", 2], ["M1", 3], ["M2", 4]]);
	moveMilestone(target.id, m0.id, "down");
	assert.deepEqual(positions(target.id), [["M3", 1], ["M1", 2], ["M0", 3], ["M2", 4]]);
	moveMilestone(target.id, m3.id, "up");
	moveMilestone(target.id, m2.id, "down");
	assert.deepEqual(positions(target.id), [["M3", 1], ["M1", 2], ["M0", 3], ["M2", 4]]);
	assert.equal(codeOf(() => moveMilestone(target.id, m0.id, "left")), "invalid_target");

	// A milestone of another target is unknown here.
	const other = createTarget({ name: "T-other" });
	const foreign = addMilestone(other.id, { title: "X" });
	assert.equal(codeOf(() => deleteMilestone(target.id, foreign.id)), "unknown_milestone");
	assert.equal(codeOf(() => updateMilestone(target.id, foreign.id, { title: "y" })), "unknown_milestone");
});

test("milestones: edit title and description, skip and unskip", () => {
	const target = createTarget({ name: "T-edit" });
	const m = addMilestone(target.id, { title: "Draft title", description: "first" });
	const edited = updateMilestone(target.id, m.id, { title: "Final title", description: "second" });
	assert.equal(edited.title, "Final title");
	assert.equal(edited.description, "second");
	assert.equal(milestoneStatus(target.id, m.id), "planned");
	assert.equal(updateMilestone(target.id, m.id, { skipped: true }).skipped, true);
	assert.equal(milestoneStatus(target.id, m.id), "skipped");
	updateMilestone(target.id, m.id, { skipped: false });
	assert.equal(milestoneStatus(target.id, m.id), "planned");
	assert.equal(codeOf(() => updateMilestone(target.id, m.id, { skipped: "yes" })), "invalid_target");
	assert.equal(codeOf(() => updateMilestone(target.id, m.id, { title: "  " })), "invalid_target");
});

// --- Links ----------------------------------------------------------------

test("linking workflows keeps their order 1..k in each milestone", () => {
	const target = createTarget({ name: "T-links" });
	const m1 = addMilestone(target.id, { title: "M1" });
	const m2 = addMilestone(target.id, { title: "M2" });
	const w1 = wf("W1");
	const w2 = wf("W2");
	const w3 = wf("W3");

	const link = setWorkflowMilestone(w1, m1.id, 1);
	assert.deepEqual(link.target, { id: target.id, name: "T-links", paused: false });
	assert.deepEqual(link.milestone, { id: m1.id, position: 1, title: "M1", status: "ready" });
	assert.equal(link.milestoneOrder, 1);
	assert.equal(link.plannerOf, null);
	setWorkflowMilestone(w2, m1.id, 2);
	assert.deepEqual(milestoneWorkflows(target.id, m1.id), [["W1", 1], ["W2", 2]]);
	assert.equal(getWorkflow(w2)?.milestoneId, m1.id);
	assert.equal(getWorkflow(w2)?.milestoneOrder, 2);

	// Inserting at 1 moves the others down; no order appends.
	setWorkflowMilestone(w3, m1.id, 1);
	assert.deepEqual(milestoneWorkflows(target.id, m1.id), [["W3", 1], ["W1", 2], ["W2", 3]]);
	// Same milestone without an order: stays where it is.
	setWorkflowMilestone(w3, m1.id);
	assert.deepEqual(milestoneWorkflows(target.id, m1.id), [["W3", 1], ["W1", 2], ["W2", 3]]);
	// Moving inside the milestone.
	setWorkflowMilestone(w3, m1.id, 3);
	assert.deepEqual(milestoneWorkflows(target.id, m1.id), [["W1", 1], ["W2", 2], ["W3", 3]]);

	// Relink W2 to M2: M1 closes the gap.
	setWorkflowMilestone(w2, m2.id);
	assert.deepEqual(milestoneWorkflows(target.id, m1.id), [["W1", 1], ["W3", 2]]);
	assert.deepEqual(milestoneWorkflows(target.id, m2.id), [["W2", 1]]);
	assert.equal(workflowTargetLink(w2).milestone?.id, m2.id);

	// Unlink W1.
	const unlinked = setWorkflowMilestone(w1, null);
	assert.deepEqual(unlinked, { target: null, milestone: null, milestoneOrder: null, plannerOf: null });
	assert.equal(getWorkflow(w1)?.milestoneId, null);
	assert.equal(getWorkflow(w1)?.milestoneOrder, null);
	assert.deepEqual(milestoneWorkflows(target.id, m1.id), [["W3", 1]]);
	// Unlinking an unlinked workflow is a no-op.
	assert.deepEqual(setWorkflowMilestone(w1, null).milestone, null);

	assert.equal(codeOf(() => setWorkflowMilestone(w1, "no-such-milestone")), "unknown_milestone");
	assert.equal(codeOf(() => setWorkflowMilestone("no-such-workflow", m1.id)), "unknown_workflow");
	assert.equal(codeOf(() => setWorkflowMilestone(w1, m1.id, 0)), "invalid_target");
	assert.equal(getWorkflow(w1)?.milestoneId, null, "a refused link changes nothing");

	// The bulk index agrees with the single lookup.
	const links = workflowTargetLinks();
	assert.deepEqual(links.get(w2), workflowTargetLink(w2));
	assert.deepEqual(links.get(w3), workflowTargetLink(w3));
	assert.equal(links.has(w1), false);
});

test("a Target's planner cannot be linked, and a linked workflow cannot be a planner", () => {
	const target = createTarget({ name: "T-planner" });
	const m = addMilestone(target.id, { title: "M1" });
	const planner = wf("Planner");
	const linked = wf("Linked");
	setWorkflowMilestone(linked, m.id);

	assert.equal(setTargetPlanner(target.id, planner).plannerWorkflowId, planner);
	assert.equal(codeOf(() => setWorkflowMilestone(planner, m.id)), "workflow_is_planner");
	assert.equal(getWorkflow(planner)?.milestoneId, null);
	assert.deepEqual(workflowTargetLink(planner).plannerOf, { id: target.id, name: "T-planner", paused: false });
	assert.deepEqual(workflowTargetLinks().get(planner)?.plannerOf, { id: target.id, name: "T-planner", paused: false });

	const other = createTarget({ name: "T-planner-2" });
	assert.equal(codeOf(() => setTargetPlanner(other.id, planner)), "workflow_is_planner");
	assert.equal(codeOf(() => setTargetPlanner(other.id, linked)), "workflow_in_milestone");
	assert.equal(codeOf(() => setTargetPlanner(other.id, "no-such-workflow")), "unknown_workflow");
	assert.equal(codeOf(() => setTargetPlanner("no-such-target", planner)), "unknown_target");

	const detail = getTargetDetail(target.id);
	assert.deepEqual(detail?.planner, { workflowId: planner, name: "Planner", status: "draft" });

	assert.equal(setTargetPlanner(target.id, null).plannerWorkflowId, null);
	assert.equal(workflowTargetLink(planner).plannerOf, null);
	setWorkflowMilestone(planner, m.id); // no longer a planner: linkable
	assert.equal(getWorkflow(planner)?.milestoneId, m.id);
});

test("a milestone with linked workflows cannot be deleted", () => {
	const target = createTarget({ name: "T-not-empty" });
	const m1 = addMilestone(target.id, { title: "M1" });
	const m2 = addMilestone(target.id, { title: "M2" });
	const w = wf("W");
	setWorkflowMilestone(w, m1.id);
	const refused = storeError(() => deleteMilestone(target.id, m1.id));
	assert.equal(refused.code, "milestone_not_empty");
	assert.deepEqual(refused.workflowIds, [w]);
	assert.deepEqual(positions(target.id), [["M1", 1], ["M2", 2]]);
	setWorkflowMilestone(w, null);
	deleteMilestone(target.id, m1.id);
	assert.deepEqual(positions(target.id), [["M2", 1]]);
	assert.equal(m2.position, 2);
});

// --- Status through the read models ---------------------------------------

test("list and detail derive each milestone's status from its workflows", () => {
	const target = createTarget({ name: "T-status", status: "active" });
	const planned = addMilestone(target.id, { title: "planned" });
	const m = addMilestone(target.id, { title: "work" });
	const skipped = addMilestone(target.id, { title: "skipped" });
	updateMilestone(target.id, skipped.id, { skipped: true });
	const a = wf("A");
	const b = wf("B");
	setWorkflowMilestone(a, m.id);
	setWorkflowMilestone(b, m.id);

	const listed = () => listTargets().find((t) => t.id === target.id);
	assert.equal(milestoneStatus(target.id, planned.id), "planned");
	assert.equal(milestoneStatus(target.id, m.id), "ready");
	assert.deepEqual(listed()?.milestoneStatuses, ["planned", "ready", "skipped"]);
	assert.deepEqual(listed()?.currentMilestone, { id: planned.id, position: 1, title: "planned", status: "planned" });

	setWorkflowStatus(a, "completed");
	assert.equal(milestoneStatus(target.id, m.id), "running");
	setWorkflowStatus(b, "waiting");
	assert.equal(milestoneStatus(target.id, m.id), "waiting");
	setWorkflowStatus(b, "running");
	assert.equal(milestoneStatus(target.id, m.id), "running");
	setWorkflowStatus(a, "failed");
	assert.equal(milestoneStatus(target.id, m.id), "running", "a failure while another runs is still running");
	setWorkflowStatus(b, "completed");
	assert.equal(milestoneStatus(target.id, m.id), "failed");
	assert.deepEqual(listed()?.milestoneStatuses, ["planned", "failed", "skipped"]);
	setWorkflowStatus(a, "completed");
	assert.equal(milestoneStatus(target.id, m.id), "done");

	// With the planned one skipped too, nothing is current.
	updateMilestone(target.id, planned.id, { skipped: true });
	assert.deepEqual(listed()?.milestoneStatuses, ["skipped", "done", "skipped"]);
	assert.equal(listed()?.milestonesDone, 1);
	assert.equal(listed()?.milestoneCount, 3);
	assert.equal(listed()?.currentMilestone, null);

	const detail = getTargetDetail(target.id);
	assert.ok(detail);
	const work = detail.milestones.find((x) => x.id === m.id);
	assert.deepEqual(
		work?.workflows.map((w) => ({ name: w.name, status: w.status, order: w.order, progress: w.progress })),
		[
			{ name: "A", status: "completed", order: 1, progress: { total: 0, done: 0, failed: 0, pct: 0 } },
			{ name: "B", status: "completed", order: 2, progress: { total: 0, done: 0, failed: 0, pct: 0 } },
		],
	);
	assert.equal(detail.displayStatus, "active");
});

// --- Edge rules -----------------------------------------------------------

test("deleteWorkflow removes the link, renumbers the rest and recalculates the status", () => {
	const target = createTarget({ name: "T-delete-workflow" });
	const m = addMilestone(target.id, { title: "M" });
	const w1 = wf("W1", "completed");
	const w2 = wf("W2", "failed");
	const w3 = wf("W3", "completed");
	for (const id of [w1, w2, w3]) setWorkflowMilestone(id, m.id);
	assert.equal(milestoneStatus(target.id, m.id), "failed");

	assert.equal(deleteWorkflow(w2), true);
	assert.deepEqual(milestoneWorkflows(target.id, m.id), [["W1", 1], ["W3", 2]]);
	assert.deepEqual(
		(open().prepare("SELECT milestone_order FROM workflows WHERE milestone_id = ? ORDER BY milestone_order").all(m.id) as {
			milestone_order: number;
		}[]).map((r) => r.milestone_order),
		[1, 2],
		"stored orders have no gap",
	);
	assert.equal(milestoneStatus(target.id, m.id), "done", "status recalculated without the deleted workflow");
	assert.equal(open().prepare("SELECT COUNT(*) AS n FROM workflows WHERE id = ?").get(w2)?.n, 0);

	// A deleted planner is forgotten by its Target.
	const planner = wf("Planner");
	setTargetPlanner(target.id, planner);
	deleteWorkflow(planner);
	assert.equal(store.getTarget(target.id)?.plannerWorkflowId, null);
	assert.equal(getTargetDetail(target.id)?.planner, null);
});

test("clone never copies the link unless a milestoneId is given; create links when given one", () => {
	const target = createTarget({ name: "T-clone" });
	const m1 = addMilestone(target.id, { title: "M1" });
	const m2 = addMilestone(target.id, { title: "M2" });

	const source = createWorkflow("Clone source", { milestoneId: m1.id });
	assert.equal(source.milestoneId, m1.id);
	assert.equal(source.milestoneOrder, 1);
	const first = createWorkflow("Goes first", { milestoneId: m1.id, milestoneOrder: 1 });
	assert.equal(first.milestoneOrder, 1);
	assert.deepEqual(milestoneWorkflows(target.id, m1.id), [["Goes first", 1], ["Clone source", 2]]);

	const plain = cloneWorkflow(source.id);
	assert.equal(plain.milestoneId, null, "a clone does not inherit the link");
	assert.equal(plain.milestoneOrder, null);
	assert.equal(workflowTargetLink(plain.id).target, null);

	const linked = cloneWorkflow(source.id, { milestoneId: m2.id });
	assert.equal(linked.milestoneId, m2.id);
	assert.equal(linked.milestoneOrder, 1);
	const same = cloneWorkflow(source.id, { milestoneId: m1.id });
	assert.equal(same.milestoneId, m1.id);
	assert.equal(same.milestoneOrder, 3, "joins last");

	// An unknown milestone is refused before anything is created.
	const before = listWorkflows().length;
	assert.equal(codeOf(() => createWorkflow("Nowhere", { milestoneId: "no-such-milestone" })), "unknown_milestone");
	assert.equal(codeOf(() => cloneWorkflow(source.id, { milestoneId: "no-such-milestone" })), "unknown_milestone");
	assert.equal(listWorkflows().length, before);
});

test("deleting a Target unlinks its workflows and leaves its planner workflow in place", () => {
	const target = createTarget({ name: "T-delete" });
	const keep = createTarget({ name: "T-keep" });
	const m1 = addMilestone(target.id, { title: "M1" });
	const m2 = addMilestone(target.id, { title: "M2" });
	const keepMilestone = addMilestone(keep.id, { title: "K1" });
	const w1 = wf("W1");
	const w2 = wf("W2");
	const wKeep = wf("W-keep");
	setWorkflowMilestone(w1, m1.id);
	setWorkflowMilestone(w2, m2.id);
	setWorkflowMilestone(wKeep, keepMilestone.id);
	const planner = wf("Planner");
	setTargetPlanner(target.id, planner);
	recordTargetRelease(target.id, { milestoneId: m1.id, version: "v0.1.0" });
	addTargetLog(target.id, { kind: "operator", message: "note" });

	const result = deleteTarget(target.id);
	assert.deepEqual(new Set(result.unlinkedWorkflowIds), new Set([w1, w2]));
	assert.equal(result.plannerWorkflowId, planner);

	for (const id of [w1, w2]) {
		const workflow = getWorkflow(id);
		assert.ok(workflow, "the workflow still exists");
		assert.equal(workflow.milestoneId, null);
		assert.equal(workflow.milestoneOrder, null);
		assert.equal(workflowTargetLink(id).target, null);
	}
	assert.equal(getWorkflow(planner)?.archivedAt, null, "archiving it is removeTarget's");
	assert.equal(workflowTargetLink(planner).plannerOf, null);
	assert.equal(getTargetDetail(target.id), null);
	for (const table of ["milestones", "target_releases", "target_log"]) {
		assert.equal(
			open().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE target_id = ?`).get(target.id)?.n,
			0,
			`no ${table} rows left`,
		);
	}
	assert.equal(codeOf(() => deleteTarget(target.id)), "unknown_target");

	// The other Target is untouched.
	assert.equal(getWorkflow(wKeep)?.milestoneId, keepMilestone.id);
	assert.equal(getTargetDetail(keep.id)?.milestones.length, 1);
});

test("removeTarget archives an idle planner through the archive listener, and leaves one with live work alone", () => {
	const archivedIds: string[] = [];
	setWorkflowArchiveListener((workflow) => archivedIds.push(workflow.id));
	try {
		const removeWith = (planner: string) => {
			const target = createTarget({ name: `T-remove-${planner}` });
			setTargetPlanner(target.id, planner);
			return () => removeTarget(target.id);
		};
		for (const status of ["draft", "completed", "failed", "paused"] as const) {
			const planner = wf(`Idle ${status}`, status);
			assert.equal(removeWith(planner)().archivedPlannerId, planner, `a ${status} planner is archived`);
			assert.ok(getWorkflow(planner)?.archivedAt);
			assert.equal(getWorkflow(planner)?.status, status, "the status is kept");
			assert.equal(archivedIds.at(-1), planner, "the archive listener hears of it");
		}
		archivedIds.length = 0;

		for (const status of ["running", "waiting", "recovering"] as const) {
			const planner = wf(`Live ${status}`, status);
			assert.equal(removeWith(planner)().archivedPlannerId, null, `a ${status} planner is not archived`);
			assert.equal(getWorkflow(planner)?.archivedAt, null);
			assert.equal(workflowTargetLink(planner).plannerOf, null, "it is only no longer a planner");
		}

		const inFlight = wf("Paused, step in flight", "paused");
		const step = insertStep(inFlight, "still running");
		open().prepare("UPDATE steps SET status = 'running' WHERE id = ?").run(step.id);
		assert.equal(removeWith(inFlight)().archivedPlannerId, null);
		assert.equal(getWorkflow(inFlight)?.archivedAt, null);

		const armed = wf("Armed", "completed");
		insertStep(armed, "scheduled work");
		const remove = removeWith(armed);
		setSchedule(armed, { spec: { kind: "daily", time: "09:00" }, timezone: "UTC" });
		assert.equal(remove().archivedPlannerId, null);
		assert.equal(getWorkflow(armed)?.archivedAt, null);
		assert.equal(getWorkflow(armed)?.scheduleState, "armed", "its schedule still fires");
		assert.deepEqual(archivedIds, [], "nothing was archived");
	} finally {
		setWorkflowArchiveListener(null);
	}
});

test("a planner must be able to take a wake: an archived or schedule-armed workflow is refused", () => {
	const target = createTarget({ name: "T-planner-refused" });
	const archived = wf("Archived", "completed");
	archiveWorkflow(archived);
	const armed = wf("Armed", "completed");
	insertStep(armed, "scheduled work");
	setSchedule(armed, { spec: { kind: "daily", time: "09:00" }, timezone: "UTC" });
	for (const id of [archived, armed]) {
		const err = storeError(() => setTargetPlanner(target.id, id));
		assert.equal(err.code, "invalid_target");
		assert.deepEqual(err.errors?.map((e) => e.field), ["workflowId"]);
	}
	assert.equal(store.getTarget(target.id)?.plannerWorkflowId, null);
});

test("link and skip changes report the milestones whose derived status they changed", () => {
	const target = createTarget({ name: "T-watch" });
	const a = addMilestone(target.id, { title: "A" });
	const b = addMilestone(target.id, { title: "B" });
	const completed = wf("Completed", "completed");
	const running = wf("Running", "running");
	const changes: [string, string, string][] = [];
	const titleOf = new Map([[a.id, "A"], [b.id, "B"]]);
	store.setMilestoneStatusListener(({ milestoneId, from, to }) => {
		changes.push([titleOf.get(milestoneId) ?? milestoneId, from, to]);
		throw new Error("a listener's failure never undoes the change");
	});
	const seen = () => changes.splice(0);
	try {
		setWorkflowMilestone(completed, a.id);
		assert.deepEqual(seen(), [["A", "planned", "done"]]);
		setWorkflowMilestone(running, a.id);
		assert.deepEqual(seen(), [["A", "done", "running"]]);
		setWorkflowMilestone(running, a.id, 1);
		assert.deepEqual(seen(), [], "a reorder changes no status");
		setWorkflowMilestone(running, b.id);
		assert.deepEqual(seen(), [["A", "running", "done"], ["B", "planned", "running"]], "a move reports both milestones");
		setWorkflowMilestone(running, null);
		assert.deepEqual(seen(), [["B", "running", "planned"]]);
		updateMilestone(target.id, a.id, { skipped: true });
		updateMilestone(target.id, a.id, { title: "A2" });
		updateMilestone(target.id, a.id, { skipped: false });
		assert.deepEqual(seen(), [["A", "done", "skipped"], ["A", "skipped", "done"]]);
		assert.equal(getWorkflow(completed)?.milestoneId, a.id);
	} finally {
		store.setMilestoneStatusListener(null);
	}
});

// --- Releases, log, planner pause -----------------------------------------

test("releases are recorded per milestone and show on it", () => {
	const target = createTarget({ name: "T-releases" });
	const m1 = addMilestone(target.id, { title: "M1" });
	const other = createTarget({ name: "T-releases-other" });
	const foreign = addMilestone(other.id, { title: "X" });

	assert.equal(codeOf(() => recordTargetRelease(target.id, { milestoneId: m1.id })), "invalid_target");
	assert.equal(codeOf(() => recordTargetRelease(target.id, { version: "v1" })), "invalid_target");
	assert.equal(
		codeOf(() => recordTargetRelease(target.id, { milestoneId: m1.id, version: "v1", links: [{ label: "x" }] })),
		"invalid_target",
	);
	assert.equal(codeOf(() => recordTargetRelease(target.id, { milestoneId: foreign.id, version: "v1" })), "unknown_milestone");
	assert.equal(codeOf(() => recordTargetRelease("nope", { milestoneId: m1.id, version: "v1" })), "unknown_target");

	const release = recordTargetRelease(target.id, {
		milestoneId: m1.id,
		version: "v0.1.0",
		tag: "t-v0.1.0",
		notes: "first",
		links: [{ label: "PR", url: "https://example.com/pr/1" }, { url: "https://example.com/tag" }],
	});
	assert.equal(release.version, "v0.1.0");
	assert.deepEqual(release.links, [
		{ label: "PR", url: "https://example.com/pr/1" },
		{ label: "https://example.com/tag", url: "https://example.com/tag" },
	]);
	let detail = getTargetDetail(target.id);
	assert.deepEqual(detail?.milestones[0].release, {
		id: release.id,
		version: "v0.1.0",
		tag: "t-v0.1.0",
		createdAt: release.createdAt,
	});
	assert.equal(detail?.releases.length, 1);
	assert.equal(detail?.log[0].kind, "release", "recording a release logs it");
	assert.equal(detail?.log[0].milestoneId, m1.id);

	const second = recordTargetRelease(target.id, { milestoneId: m1.id, version: "v0.1.1" });
	detail = getTargetDetail(target.id);
	assert.equal(detail?.milestones[0].release?.id, second.id, "the milestone shows its latest release");
	assert.deepEqual(detail?.releases.map((r) => r.version), ["v0.1.1", "v0.1.0"], "newest first");
});

test("a release's links take only http and https URLs", () => {
	const target = createTarget({ name: "T-links" });
	const m = addMilestone(target.id, { title: "M1" });
	for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "vscode://x/y", "example.com/pr/1"]) {
		const err = storeError(() => recordTargetRelease(target.id, { milestoneId: m.id, version: "v1", links: [{ label: "PR", url }] }));
		assert.equal(err.code, "invalid_target", url);
		assert.deepEqual(err.errors?.map((e) => e.field), ["links[0]"], url);
	}
	assert.equal(store.listTargetReleases(target.id).length, 0);
	const links = [
		{ label: "PR", url: "https://example.com/pr/1" },
		{ label: "Local", url: "HTTP://127.0.0.1:8893/x" },
	];
	assert.deepEqual(recordTargetRelease(target.id, { milestoneId: m.id, version: "v1", links }).links, links);
});

test("the log is newest first, capped, and validates its kind", () => {
	const target = createTarget({ name: "T-log" });
	const m = addMilestone(target.id, { title: "M" });
	const first = addTargetLog(target.id, { kind: "operator", message: "first" });
	const second = addTargetLog(target.id, { kind: "decision", message: "second", milestoneId: m.id });
	assert.equal(first.milestoneId, null);
	assert.equal(second.milestoneId, m.id);
	assert.deepEqual(getTargetDetail(target.id)?.log.map((e) => e.message), ["second", "first"]);

	assert.equal(codeOf(() => addTargetLog(target.id, { kind: "gossip", message: "x" })), "invalid_target");
	assert.equal(codeOf(() => addTargetLog(target.id, { kind: "operator", message: " " })), "invalid_target");
	assert.equal(codeOf(() => addTargetLog(target.id, { kind: "operator", message: "x", milestoneId: "nope" })), "unknown_milestone");

	for (let i = 0; i < TARGET_LOG_LIMIT + 5; i++) addTargetLog(target.id, { kind: "wake", message: `wake ${i}` });
	const log = getTargetDetail(target.id)?.log ?? [];
	assert.equal(log.length, TARGET_LOG_LIMIT);
	assert.equal(log[0].message, `wake ${TARGET_LOG_LIMIT + 4}`);
});

test("pausing the planner shows the target as paused without changing its status", () => {
	const target = createTarget({ name: "T-pause", status: "active" });
	const paused = setTargetPlannerPaused(target.id, true);
	assert.equal(paused.plannerPaused, true);
	assert.equal(paused.status, "active");
	assert.equal(getTargetDetail(target.id)?.displayStatus, "paused");
	assert.equal(listTargets().find((t) => t.id === target.id)?.displayStatus, "paused");
	const resumed = setTargetPlannerPaused(target.id, false);
	assert.equal(resumed.plannerPaused, false);
	assert.equal(getTargetDetail(target.id)?.displayStatus, "active");
	assert.equal(codeOf(() => setTargetPlannerPaused("nope", true)), "unknown_target");
});

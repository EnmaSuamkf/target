/**
 * The Targets tab (hub/ui/src/views/TargetsView.tsx): the pure helpers behind
 * its list and dialogs (hub/ui/src/lib/targets.ts), the controls the detail must
 * offer, the permission gating (disabled with the permission as title, never
 * hidden), the App wiring that opens a workflow in the Workflows view, and the
 * Targets API in the UI client.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const {
	linkableWorkflows,
	milestonePositionOptions,
	milestoneSummary,
	movedMilestoneOrder,
	parseWorkdirs,
	stepsLabel,
	targetProgress,
} = await import("./ui/src/lib/targets.ts");

const uiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui");
const read = (rel: string): string => fs.readFileSync(path.join(uiRoot, "src", rel), "utf8");

test("targetProgress counts done of the milestones still in the plan and names the current one", () => {
	const progress = targetProgress({
		status: "active",
		milestoneStatuses: ["done", "skipped", "running", "planned"],
		currentMilestone: { id: "m3", position: 3, title: "Live status", status: "running" },
	});
	assert.deepEqual(progress.segments, ["done", "running", "planned"], "skipped milestones are not segments");
	assert.equal(progress.done, 1);
	assert.equal(progress.total, 3);
	assert.equal(progress.label, "1 of 3 milestones · M3 Live status");

	assert.equal(
		targetProgress({ status: "achieved", milestoneStatuses: ["done"], currentMilestone: null }).label,
		"1 of 1 milestone",
	);
	assert.equal(
		targetProgress({
			status: "achieved",
			milestoneStatuses: ["done", "planned"],
			currentMilestone: { id: "m2", position: 2, title: "Left over", status: "planned" },
		}).label,
		"1 of 2 milestones",
		"an achieved target names no current milestone",
	);
	assert.equal(targetProgress({ status: "draft", milestoneStatuses: [], currentMilestone: null }).label, "No milestones yet");
});

test("linkableWorkflows offers only workflows in no target and planning none, filtered and by name", () => {
	const workflows = [
		{ id: "w3", name: "Zeta", status: "draft" as const, target: null, plannerOf: null },
		{ id: "w1", name: "alpha docs", status: "completed" as const, target: null, plannerOf: null },
		{ id: "w2", name: "Beta", status: "draft" as const, target: { id: "t1", name: "T1" }, plannerOf: null },
		{ id: "w4", name: "Planner", status: "draft" as const, target: null, plannerOf: { id: "t1", name: "T1" } },
		{ id: "w5", name: "Old hub", status: "draft" as const },
	];
	assert.deepEqual(
		linkableWorkflows(workflows, "").map((w) => w.id),
		["w1", "w5", "w3"],
	);
	assert.deepEqual(
		linkableWorkflows(workflows, "  ALPHA ").map((w) => w.id),
		["w1"],
	);
	assert.deepEqual(linkableWorkflows(workflows, "beta"), [], "a workflow in a target is never offered");
});

test("movedMilestoneOrder swaps with the neighbour and refuses at the ends", () => {
	assert.deepEqual(movedMilestoneOrder(["a", "b", "c"], "b", "up"), ["b", "a", "c"]);
	assert.deepEqual(movedMilestoneOrder(["a", "b", "c"], "b", "down"), ["a", "c", "b"]);
	assert.equal(movedMilestoneOrder(["a", "b", "c"], "a", "up"), null);
	assert.equal(movedMilestoneOrder(["a", "b", "c"], "c", "down"), null);
	assert.equal(movedMilestoneOrder(["a", "b"], "x", "up"), null);
});

test("milestone labels: workflows done, creator, steps, positions, workdirs", () => {
	const progress = { total: 4, done: 1, failed: 0, pct: 25 };
	assert.equal(
		milestoneSummary({
			createdBy: "planner",
			workflows: [
				{ id: "a", name: "A", status: "completed", order: 1, progress },
				{ id: "b", name: "B", status: "running", order: 2, progress },
			],
		}),
		"1/2 workflows · created by the planner",
	);
	assert.equal(milestoneSummary({ createdBy: "operator", workflows: [] }), "no workflows · created by you");
	assert.equal(stepsLabel({ done: 3, total: 7 }), "3/7 steps");
	assert.equal(stepsLabel({ done: 0, total: 1 }), "0/1 step");
	assert.deepEqual(
		milestonePositionOptions([
			{ position: 1, title: "One" },
			{ position: 2, title: "Two" },
		]),
		[
			{ value: 1, label: "Before M1 · One" },
			{ value: 2, label: "Before M2 · Two" },
			{ value: 3, label: "At the end" },
		],
	);
	assert.deepEqual(parseWorkdirs(" /a \n\n/b\n/a\n"), ["/a", "/b"]);
});

test("the detail offers every control of the plan, gated by permission and never hidden", () => {
	const view = read("views/TargetsView.tsx");
	for (const label of [
		"Pause planner",
		"Resume planner",
		"Create the planner with /target",
		"Add milestone",
		"Edit goal",
		"Archive",
		"Delete",
		"Link workflow",
		"Move up",
		"Move down",
		"Skip",
		"Releases",
		"Planner log",
		"Goal",
		"Done when",
		"Instructions",
		"Planner",
		"Agent",
		"Progress",
		"Release tags",
		"Search targets…",
		"No targets yet",
	]) {
		assert.ok(view.includes(label), `TargetsView shows "${label}"`);
	}
	// Disabled with the permission as the title, like PipelinesView — never hidden.
	assert.match(view, /disabled=\{!canManage/);
	assert.match(view, /requires\(MANAGE\)/);
	assert.match(view, /const MANAGE = "client\.targets\.manage"/);
	assert.match(view, /requires\(\.\.\.LINK_PERMISSIONS\)/);
	assert.match(view, /LINK_PERMISSIONS = \["client\.targets\.manage", "client\.workflows\.manage"\]/);
	assert.doesNotMatch(view, /canManage && \(?\s*<button/, "a control is never rendered only when allowed");
	// The Link dialog lists only workflows that are in no target.
	assert.match(view, /linkableWorkflows\(workflows, query\)/);
	// Statuses come from the hub (derived), and the segment bar draws one per milestone.
	assert.match(view, /<StatusPill status=\{milestone\.status\} \/>/);
	assert.match(view, /<SegmentBar statuses=\{progress\.segments\} \/>/);
});

test("clicking a workflow in Targets switches the view to Workflows with it selected", () => {
	const app = read("App.tsx");
	assert.match(app, /<TargetsView workflows=\{workflows\} onOpenWorkflow=\{openWorkflowFromTargets\} focus=\{targetFocus\} \/>/);
	assert.match(
		app,
		/const openWorkflowFromTargets = \(id: string\): void => \{\s*setSelectedId\(id\);\s*setView\("workflows"\);\s*\};/,
	);
	const view = read("views/TargetsView.tsx");
	assert.match(view, /onClick=\{\(\) => onOpenWorkflow\(w\.id\)\}/);
	assert.doesNotMatch(view, /href=\{`#\/w\//, "no plain #/w/<id> link, which would not switch the view");
});

test("the UI client has the Targets API", () => {
	const client = read("api/client.ts");
	for (const [fn, route] of [
		["listTargets", "/api/targets"],
		["getTarget", "targetPath(id)"],
		["createTarget", '"/api/targets", { method: "POST"'],
		["updateTarget", 'method: "PATCH"'],
		["deleteTarget", 'method: "DELETE"'],
		["addMilestone", "/milestones`"],
		["updateMilestone", "/milestones/${encodeURIComponent(milestoneId)}"],
		["deleteMilestone", "/milestones/${encodeURIComponent(milestoneId)}"],
		["reorderMilestones", "/milestones/order"],
		["recordTargetRelease", "/releases"],
		["addTargetLog", "/log"],
		["setTargetPlanner", "/planner`"],
		["pauseTargetPlanner", "/planner/pause"],
		["resumeTargetPlanner", "/planner/resume"],
		["setWorkflowMilestone", "/milestone`"],
	] as const) {
		assert.match(client, new RegExp(`export (async )?function ${fn}\\(`), `${fn} exists`);
		assert.ok(client.includes(route), `${fn} uses ${route}`);
	}
	const types = read("api/types.ts");
	for (const name of ["TargetSummary", "TargetDetail", "TargetMilestone", "TargetRelease", "TargetLogEntry", "MilestoneStatus"]) {
		assert.match(types, new RegExp(`export (interface|type) ${name}\\b`), `${name} is typed`);
	}
	assert.match(types, /target\?: \{ id: string; name: string \} \| null;/, "Workflow carries its target");
	assert.match(types, /plannerOf\?: \{ id: string; name: string \} \| null;/, "Workflow carries plannerOf");
});

test("QA fix: the Releases column keeps its content at the top next to a taller Planner log", () => {
	const css = read("views/TargetsView.module.css");
	assert.match(css, /\.section \{[^}]*align-content: start;/, "a section never spreads its rows over a taller neighbour's height");
	assert.match(css, /\.columns \{[^}]*align-items: start;/);
});

test("a paused planner shows paused and its queued wakes; resume empties them (they come from the detail)", () => {
	const view = read("views/TargetsView.tsx");
	const types = read("api/types.ts");
	assert.match(types, /queuedWakes\?: QueuedWake\[\];/, "the detail carries the wakes not delivered yet");
	assert.match(types, /export type TargetWakeReason = "milestone_done" \| "milestone_failed" \| "operator_note";/);
	assert.ok(view.includes('aria-label="Queued wakes"'), "a Queued wakes section");
	assert.match(view, /queued\.length > 0 &&/, "shown only while there are queued wakes, so a resume that delivers them clears it");
	assert.match(view, /paused\{queued\.length > 0 \? ` · \$\{queued\.length\} queued` : ""\}/, "the Planner fact says paused and how many are queued");
	for (const label of ["milestone done", "milestone failed", "operator note"]) {
		assert.ok(view.includes(`"${label}"`), `a queued wake is labelled "${label}"`);
	}
});

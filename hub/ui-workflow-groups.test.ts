/**
 * Workflow groups (hub/ui/src/lib/workflowGroups.ts): the grouping rule (a
 * stored Target first, then a program read from the names, then single), the
 * order and labels inside a group, open and finished work, what the Grouped
 * "All workflows" page shows under the filters, and what the rail shows. Pure
 * functions, imported directly; every name here is invented.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { MilestoneStatus, TargetDetail, TargetSummary, Workflow, WorkflowSchedule } from "./ui/src/api/types.ts";
import type { WorkflowFilterState } from "./ui/src/lib/workflowFilterView.ts";

const groupsLib = await import("./ui/src/lib/workflowGroups.ts");
const {
	archivedLabel,
	buildGroups,
	classifyWorkflows,
	completedCount,
	finishedHint,
	finishedMilestonesLabel,
	groupedPage,
	groupSizeLabel,
	groupWorkflows,
	hasTargetGroup,
	isDimmed,
	memberLabel,
	nextMilestoneLabel,
	parseWorkflowName,
	parseWorkflowsView,
	programKey,
	railView,
	readWorkflowsView,
	showMoreLabel,
	statusTally,
	targetDetailRequests,
	WORKFLOWS_VIEW_KEY,
	writeWorkflowsView,
} = groupsLib;
const { DEFAULT_FILTER_STATE } = await import("./ui/src/lib/workflowFilterView.ts");

type Group = ReturnType<typeof buildGroups>[number];

const uiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui");

const NOW = Date.parse("2026-10-10T12:00:00.000Z");
const hoursAgo = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();

let seq = 0;
function wf(name: string, overrides: Partial<Workflow> = {}): Workflow {
	seq++;
	const id = overrides.id ?? `w${seq}`;
	return {
		id,
		name,
		agentName: `agent-${id}`,
		status: "draft",
		origin: "local",
		archivedAt: null,
		schedule: null,
		nextRunAt: null,
		workdir: `/home/someone/projects/${id}`,
		target: null,
		milestone: null,
		milestoneOrder: null,
		plannerOf: null,
		createdAt: new Date(Date.UTC(2026, 8, 1) + seq * 1000).toISOString(),
		updatedAt: hoursAgo(1),
		...overrides,
	} as Workflow;
}

const COMPASS = { id: "t-compass", name: "Compass" };
function inMilestone(
	position: number,
	status: MilestoneStatus,
	order: number | null,
	target: { id: string; name: string } = COMPASS,
	title = `Stage ${position}`,
): Partial<Workflow> {
	return { target, milestone: { id: `${target.id}-m${position}`, position, title, status }, milestoneOrder: order };
}

function summary(id: string, overrides: Partial<TargetSummary> = {}): TargetSummary {
	return {
		id,
		name: id,
		status: "active",
		displayStatus: "active",
		plannerPaused: false,
		plannerWorkflowId: null,
		milestoneCount: 0,
		milestonesDone: 0,
		milestoneStatuses: [],
		currentMilestone: null,
		updatedAt: "2026-10-10T10:00:00.000Z",
		...overrides,
	};
}

function state(overrides: Partial<WorkflowFilterState> = {}): WorkflowFilterState {
	return { ...DEFAULT_FILTER_STATE, ...overrides };
}

const ARCHIVED_AT = "2026-10-01T00:00:00.000Z";
const byKey = (groups: readonly Group[], key: string): Group => {
	const g = groups.find((x) => x.key === key);
	assert.ok(g, `group ${key} exists`);
	return g;
};
const keysOf = (list: readonly { group: Group }[]): string[] => list.map((m) => m.group.key);
const titles = (g: Group): string[] => g.members.map((m) => m.title);

test("the module is free of React and CSS, like its neighbours in lib/", () => {
	const source = fs.readFileSync(path.join(uiRoot, "src/lib/workflowGroups.ts"), "utf8");
	const imports = [...source.matchAll(/^import[^;]*from\s+"([^"]+)"/gm)].map((m) => m[1] ?? "");
	assert.ok(imports.length > 0);
	for (const spec of imports) {
		assert.doesNotMatch(spec, /^react|\.css$|\.tsx$/, `no React, CSS or component import (${spec})`);
	}
	assert.doesNotMatch(source, /from\s+"react/);
});

test("a stored Target or planner wins over the name", () => {
	const api = wf("Rollout 1/2 · api (serves the field)", inMilestone(2, "running", 1));
	const ui = wf("Rollout 2/2 · ui (shows the field)", inMilestone(2, "running", 2));
	// Named like a program together with `loose`, but it plans the Target: the Target wins.
	const planner = wf("Harbor 1/2 · plan", { plannerOf: COMPASS, status: "waiting" });
	const loose = wf("Harbor 2/2 · other");
	const placements = classifyWorkflows([api, ui, planner, loose]);

	for (const w of [api, ui, planner]) {
		assert.equal(placements.get(w.id)?.groupKey, "target:t-compass");
		assert.equal(placements.get(w.id)?.kind, "target");
		assert.equal(placements.get(w.id)?.groupName, "Compass");
	}
	assert.equal(placements.get(planner.id)?.planner, true);
	// "Harbor 2/2" is left alone (the planner does not count for its program): single.
	assert.equal(placements.get(loose.id)?.kind, "single");

	const groups = buildGroups([api, ui, planner, loose]);
	const target = byKey(groups, "target:t-compass");
	assert.deepEqual(target.members.map((m) => m.workflow.id), [api.id, ui.id], "the planner is kept apart");
	assert.equal(target.planner?.workflow.id, planner.id);
	assert.deepEqual(target.members.map((m) => m.number), [1, 2], "numbered by their place in the milestone");
	assert.equal(groups.filter((g) => g.kind === "program").length, 0);
});

test("programs are found ignoring case and repeated spaces, ordered by number, and need two members, archived ones included", () => {
	const third = wf("Beacon 3/3 · docs", { status: "failed" });
	const second = wf("beacon  2/3 · client (reads it)", { status: "running" });
	const first = wf("BEACON   1/3: server (stores it)", { status: "draft" });
	const groups = buildGroups([third, second, first]);
	assert.equal(groups.length, 1);
	const program = byKey(groups, "program:beacon/3");
	assert.equal(program.kind, "program");
	assert.equal(program.name, "BEACON", "the label of member 1, its spaces collapsed");
	assert.deepEqual(program.members.map((m) => m.number), [1, 2, 3]);
	assert.deepEqual(titles(program), ["server", "client", "docs"]);
	assert.equal(program.size, 3);

	// Same number twice (a clone): by number, then by creation.
	const k1 = wf("Kite 1/3 · a");
	const k2old = wf("Kite 2/3 · b");
	const k2new = wf("Kite 2/3 · b again");
	assert.deepEqual(
		byKey(buildGroups([k2new, k1, k2old]), "program:kite/3").members.map((m) => m.workflow.id),
		[k1.id, k2old.id, k2new.id],
	);

	// The second member is archived: the program still exists, on both sides.
	const e1 = wf("Ember 1/2 · x", { status: "completed" });
	const e2 = wf("Ember 2/2 · y", { status: "completed", archivedAt: ARCHIVED_AT });
	const active = buildGroups([e1, e2], { archive: "active" });
	assert.equal(byKey(active, "program:ember/2").members.length, 1);
	assert.equal(byKey(buildGroups([e1, e2], { archive: "archived" }), "program:ember/2").members[0]?.workflow.id, e2.id);

	// Another n is another program: a lone "Ember 1/3" is single.
	const other = wf("Ember 1/3 · z");
	assert.equal(classifyWorkflows([e1, e2, other]).get(other.id)?.kind, "single");
	// A program member alone on its side is still a program member, not a single.
	assert.equal(classifyWorkflows([e1, e2]).get(e1.id)?.kind, "program");
});

test("\"1/1\", \"24/7\", a lone \"2/5\" and a name without a fraction are single", () => {
	const one = wf("Workflow tidy 1/1 · repo (cleanup)");
	const allDay = wf("Fix 24/7 support");
	const allDayAgain = wf("Fix 24/7 support");
	const lone = wf("Lone 2/5 · thing");
	const plain = wf("Plain name");
	const placements = classifyWorkflows([one, allDay, allDayAgain, lone, plain]);
	for (const w of [one, allDay, allDayAgain, lone, plain]) assert.equal(placements.get(w.id)?.kind, "single", w.name);

	assert.deepEqual(parseWorkflowName("Fix 24/7 support"), { label: "Fix", index: 24, size: 7, rest: "support" });
	assert.equal(programKey(parseWorkflowName("Fix 24/7 support")), null, "i over n is not a program");
	assert.equal(programKey(parseWorkflowName("Workflow tidy 1/1 · repo")), null, "n = 1 is not a program");
	assert.equal(programKey(parseWorkflowName("Plain name")), null);
	assert.equal(programKey(parseWorkflowName("Lone 2/5 · thing")), "program:lone/5", "a program key, but alone it stays single");
	assert.equal(programKey(parseWorkflowName("2/3 · no label")), null, "a fraction with no label is not a program");

	const groups = buildGroups([one, allDay, allDayAgain, lone, plain]);
	assert.equal(groups.length, 5);
	for (const g of groups) {
		assert.equal(g.kind, "single");
		assert.equal(g.members.length, 1);
		assert.equal(g.name, g.members[0]?.workflow.name);
		assert.equal(g.members[0]?.number, null);
		assert.equal(g.members[0]?.title, g.members[0]?.workflow.name, "a single card shows its whole name");
	}
});

test("every workflow is in exactly one group, on one side of the archive", () => {
	const all = [
		wf("Rollout 1/2 · api", inMilestone(1, "done", 1)),
		wf("Rollout 2/2 · ui", inMilestone(2, "running", 1)),
		wf("Compass planner", { plannerOf: COMPASS }),
		wf("Beacon 1/3 · server"),
		wf("Beacon 2/3 · client", { status: "completed", archivedAt: ARCHIVED_AT }),
		wf("Beacon 3/3 · docs"),
		wf("Lone 2/5 · thing"),
		wf("Plain name", { status: "failed", archivedAt: ARCHIVED_AT }),
		wf("Workflow tidy 1/1"),
	];
	assert.equal(classifyWorkflows(all).size, all.length);
	const seen: string[] = [];
	for (const archive of ["active", "archived"] as const) {
		for (const g of buildGroups(all, { archive })) seen.push(...groupWorkflows(g).map((m) => m.workflow.id));
	}
	assert.deepEqual(seen.slice().sort(), all.map((w) => w.id).sort(), "each id once across both sides");
});

test("titles, details and the fallback to the whole name", () => {
	assert.deepEqual(memberLabel("x", "server (stores the field)"), { title: "server", detail: "stores the field" });
	assert.deepEqual(memberLabel("x", "ui (adds (nested) bits)"), { title: "ui", detail: "adds (nested) bits" });
	assert.deepEqual(memberLabel("x", "docs"), { title: "docs", detail: null });
	assert.deepEqual(memberLabel("Whole name 1/2", ""), { title: "Whole name 1/2", detail: null }, "nothing follows i/n");
	assert.deepEqual(memberLabel("Whole name 1/2 ·", "·"), { title: "Whole name 1/2 ·", detail: null }, "only punctuation follows");
	assert.deepEqual(memberLabel("No fraction here", null), { title: "No fraction here", detail: null });

	const withDetail = wf("Beacon 1/3 · server (stores it)");
	const bare = wf("Beacon 2/3");
	const noParens = wf("Beacon 3/3 — docs");
	const program = byKey(buildGroups([withDetail, bare, noParens]), "program:beacon/3");
	assert.deepEqual(
		program.members.map((m) => [m.number, m.title, m.detail]),
		[
			[1, "server", "stores it"],
			[2, "Beacon 2/3", null],
			[3, "docs", null],
		],
	);
	// The full name stays on the workflow, for the card's tooltip.
	assert.equal(program.members[0]?.workflow.name, "Beacon 1/3 · server (stores it)");

	const unnamed = wf("Write the API docs", inMilestone(1, "running", 1));
	const planner = wf("Compass planner", { plannerOf: COMPASS });
	const target = byKey(buildGroups([unnamed, planner]), "target:t-compass");
	assert.equal(target.members[0]?.title, "Write the API docs", "a Target member without a fraction keeps its name");
	assert.equal(target.planner?.title, "Planner");
	assert.equal(target.planner?.number, null, "the planner has no number");
});

test("open and finished groups: failed and draft are open; a Target is open until achieved or abandoned", () => {
	const open = (list: Workflow[], options = {}): boolean[] => buildGroups(list, options).map((g) => g.open);

	assert.deepEqual(open([wf("P 1/2 · a", { status: "completed" }), wf("P 2/2 · b", { status: "failed" })]), [true]);
	assert.deepEqual(open([wf("Q 1/2 · a", { status: "completed" }), wf("Q 2/2 · b", { status: "draft" })]), [true]);
	assert.deepEqual(open([wf("R 1/2 · a", { status: "completed" }), wf("R 2/2 · b", { status: "completed" })]), [false]);
	assert.deepEqual(open([wf("Failed one", { status: "failed" })]), [true]);
	assert.deepEqual(open([wf("Draft one", { status: "draft" })]), [true]);
	assert.deepEqual(open([wf("Done one", { status: "completed" })]), [false]);

	const done = [
		wf("Rollout 1/1 · api", { ...inMilestone(1, "done", 1), status: "completed" }),
		wf("Compass planner", { plannerOf: COMPASS, status: "completed" }),
	];
	const withStatus = (status: TargetSummary["status"]) =>
		byKey(buildGroups(done, { targets: [summary("t-compass", { status, milestoneStatuses: ["done"] })] }), "target:t-compass");
	assert.equal(withStatus("active").open, true, "an active Target stays open with nothing running");
	assert.equal(withStatus("active").openWork, false, "…but has no open work (it starts folded)");
	assert.equal(withStatus("draft").open, true);
	assert.equal(withStatus("achieved").open, false);
	assert.equal(withStatus("abandoned").open, false);
	assert.equal(byKey(buildGroups(done), "target:t-compass").open, false, "no Target data: built from the workflows alone");
	assert.equal(byKey(buildGroups(done), "target:t-compass").target?.status, null);

	const achievedButRunning = [wf("Rollout 1/1 · api", { ...inMilestone(1, "running", 1), status: "running" })];
	const g = byKey(
		buildGroups(achievedButRunning, { targets: [summary("t-compass", { status: "achieved" })] }),
		"target:t-compass",
	);
	assert.equal(g.open, true, "an open workflow keeps even an achieved Target open");

	const plannerOnlyOpen = [
		wf("Rollout 1/1 · api", { ...inMilestone(1, "done", 1), status: "completed" }),
		wf("Compass planner", { plannerOf: COMPASS, status: "running" }),
	];
	assert.equal(byKey(buildGroups(plannerOnlyOpen), "target:t-compass").openWork, true, "the planner's work counts");

	// With "Show: Archived" everything is finished, a failed one too.
	const archivedFailed = wf("Archived failure", { status: "failed", archivedAt: ARCHIVED_AT });
	assert.deepEqual(open([archivedFailed], { archive: "archived" }), [false]);

	// Most urgent status and latest update, over members and planner.
	const mixed = buildGroups([
		wf("S 1/2 · a", { status: "completed", updatedAt: hoursAgo(1) }),
		wf("S 2/2 · b", { status: "waiting", updatedAt: hoursAgo(5) }),
	])[0];
	assert.equal(mixed?.status, "waiting");
	assert.equal(mixed?.updatedAt, hoursAgo(1));
});

test("archived and missing counts, and the header's size line", () => {
	const q1 = wf("Quill 1/4 · a", { status: "running" });
	const q2 = wf("Quill 2/4 · b", { status: "completed", archivedAt: ARCHIVED_AT });
	const q4 = wf("Quill 4/4 · d", { status: "draft" });
	const active = byKey(buildGroups([q1, q2, q4]), "program:quill/4");
	assert.equal(active.members.length, 2);
	assert.equal(active.archivedCount, 1);
	assert.equal(active.missingCount, 1, "number 3 is nowhere, archived ones included");
	assert.equal(groupSizeLabel(active), "2 of 4 workflows");
	assert.equal(archivedLabel(active), "1 archived");

	const archived = byKey(buildGroups([q1, q2, q4], { archive: "archived" }), "program:quill/4");
	assert.equal(archived.members.length, 1);
	assert.equal(archived.archivedCount, 1);
	assert.equal(groupSizeLabel(archived), "1 of 4 workflows");

	const whole = buildGroups([wf("Vane 1/3 · a"), wf("Vane 2/3 · b"), wf("Vane 3/3 · c")])[0];
	assert.ok(whole);
	assert.equal(whole.missingCount, 0);
	assert.equal(groupSizeLabel(whole), "3 workflows");
	assert.equal(archivedLabel(whole), null);

	const target = byKey(
		buildGroups(
			[
				wf("Rollout 1/1 · api", { ...inMilestone(1, "done", 1), status: "completed", archivedAt: ARCHIVED_AT }),
				wf("Rollout 1/1 · ui", { ...inMilestone(2, "running", 1), status: "running" }),
			],
			{ targets: [summary("t-compass", { milestoneStatuses: ["done", "running", "planned"] })] },
		),
		"target:t-compass",
	);
	assert.equal(target.archivedCount, 1);
	assert.equal(target.missingCount, 0);
	assert.equal(groupSizeLabel(target), "1 of 3 milestones");
});

test("Target panels: milestones in order, the track, the Next line and the finished milestones", () => {
	const m1 = wf("Rollout 1/1 · schema (lays it)", { ...inMilestone(1, "done", 1), status: "completed", updatedAt: hoursAgo(80) });
	const m3b = wf("Rollout 2/3 · ui", { ...inMilestone(3, "running", 2), status: "running" });
	const m3a = wf("Rollout 1/3 · api", { ...inMilestone(3, "running", 1), status: "completed" });
	const m3c = wf("Rollout 3/3 · docs", { ...inMilestone(3, "running", 3), status: "draft" });
	const m2 = wf("Prep 1/1 · repo", { ...inMilestone(2, "done", 1), status: "completed", updatedAt: hoursAgo(50) });
	const planner = wf("Compass planner", { plannerOf: COMPASS, status: "waiting" });
	const list = [m3c, m1, m3b, planner, m2, m3a];

	// From the workflows alone: the milestones they cover, no Next line.
	const bare = byKey(buildGroups(list), "target:t-compass");
	assert.deepEqual(bare.members.map((m) => m.workflow.id), [m1.id, m2.id, m3a.id, m3b.id, m3c.id]);
	assert.deepEqual(bare.target?.track, ["done", "done", "running"]);
	assert.equal(bare.target?.next, null);
	assert.equal(nextMilestoneLabel(bare.target ?? { next: null, morePlanned: 0 }), null);
	assert.equal(bare.target?.hasPlanned, false);

	// With GET /api/targets: every milestone, skipped ones left out; the workflows' fresher statuses win.
	const statuses: MilestoneStatus[] = ["done", "skipped", "running", "planned", "planned", "planned"];
	const stale: MilestoneStatus[] = ["done", "skipped", "ready", "planned", "planned", "planned"];
	const s = summary("t-compass", { milestoneStatuses: stale, plannerPaused: true });
	// Milestone 2 is the skipped one in the summary, but the workflow says done: it wins.
	const withSummary = byKey(buildGroups(list, { targets: [s] }), "target:t-compass");
	assert.deepEqual(withSummary.target?.track, ["done", "done", "running", "planned", "planned", "planned"]);
	assert.equal(withSummary.target?.plannerPaused, true);
	assert.equal(withSummary.target?.hasPlanned, true);
	assert.equal(withSummary.target?.updatedAt, s.updatedAt);
	const s2 = summary("t-compass", { milestoneStatuses: statuses });
	const skipped = byKey(buildGroups([m3a, m3b, m3c, m1], { targets: [s2] }), "target:t-compass");
	assert.deepEqual(skipped.target?.track, ["done", "running", "planned", "planned", "planned"], "skipped left out");
	assert.equal(groupSizeLabel(skipped), "1 of 5 milestones");

	const current = withSummary.target?.milestones ?? [];
	assert.deepEqual(current.map((ms) => ms.position), [3]);
	assert.deepEqual(current[0]?.members.map((m) => [m.number, m.title]), [
		[1, "api"],
		[2, "ui"],
		[3, "docs"],
	]);
	const finished = withSummary.target?.finishedMilestones ?? [];
	assert.deepEqual(finished.map((ms) => ms.position), [2, 1], "finished milestones latest first");
	assert.equal(finishedMilestonesLabel(withSummary.target ?? { finishedMilestones: [] }, false), "Show 2 finished milestones · 2 workflows");
	assert.equal(finishedMilestonesLabel(withSummary.target ?? { finishedMilestones: [] }, true), "Hide 2 finished milestones · 2 workflows");

	// With the detail: the first planned milestone without workflows, and how many more.
	const detail = {
		id: "t-compass",
		updatedAt: s.updatedAt,
		milestones: [4, 5, 6].map((position) => ({ id: `t-compass-m${position}`, position, title: `Stage ${position}`, status: "planned", workflows: [] })),
	} as unknown as TargetDetail;
	const full = byKey(buildGroups(list, { targets: [s], details: new Map([["t-compass", detail]]) }), "target:t-compass");
	assert.deepEqual(full.target?.next, { position: 4, title: "Stage 4" });
	assert.equal(full.target?.morePlanned, 2);
	assert.equal(nextMilestoneLabel(full.target ?? { next: null, morePlanned: 0 }), "Next: M4 Stage 4 · 2 more planned");

	// A detail read before the Target changed is not used: once the summary moves on, no Next line until the new one.
	const changed = { ...s, updatedAt: "2026-10-10T11:00:00.000Z" };
	const staleDetail = byKey(buildGroups(list, { targets: [changed], details: new Map([["t-compass", detail]]) }), "target:t-compass");
	assert.equal(staleDetail.target?.next, null, "an old detail is dropped");
	const noPlannedLeft = { ...changed, milestoneStatuses: ["done", "done", "running"] as MilestoneStatus[] };
	const gone = byKey(buildGroups(list, { targets: [noPlannedLeft], details: new Map([["t-compass", detail]]) }), "target:t-compass");
	assert.equal(gone.target?.next, null, "the last planned milestone removed: no obsolete Next line");
	assert.equal(gone.target?.hasPlanned, false, "and no detail is asked for");

	// A workflow without milestoneOrder is numbered by its place.
	const unordered = byKey(
		buildGroups([wf("x", { ...inMilestone(1, "running", null) }), wf("y", { ...inMilestone(1, "running", null) })]),
		"target:t-compass",
	);
	assert.deepEqual(unordered.members.map((m) => m.number), [1, 2]);

	// When to ask for the Target data.
	assert.equal(hasTargetGroup(buildGroups(list)), true);
	assert.equal(hasTargetGroup(buildGroups([wf("Plain")])), false);
	const groups = buildGroups(list, { targets: [s] });
	assert.deepEqual(targetDetailRequests(groups, new Set(["target:t-compass"])), [{ id: "t-compass", updatedAt: s.updatedAt }]);
	assert.deepEqual(targetDetailRequests(groups, new Set()), [], "only an expanded Target");
	assert.deepEqual(targetDetailRequests(buildGroups(list), new Set(["target:t-compass"])), [], "only with planned milestones");
});

// --- the page under the filters ----------------------------------------------

function pageFixture() {
	const api = wf("Rollout 1/2 · api", { ...inMilestone(1, "running", 1), status: "completed", updatedAt: hoursAgo(3) });
	const ui = wf("Rollout 2/2 · ui", { ...inMilestone(1, "running", 2), status: "running", agentName: "agent-zeta" });
	const old = wf("Groundwork 1/1 · schema", { ...inMilestone(0, "done", 1, COMPASS, "Groundwork"), status: "completed", updatedAt: hoursAgo(90) });
	const server = wf("Beacon 1/3 · server (stores it)", { status: "draft", updatedAt: hoursAgo(4) });
	const client = wf("Beacon 2/3 · client (reads it)", { status: "running", updatedAt: hoursAgo(2) });
	const docs = wf("Beacon 3/3 · docs", { status: "failed", updatedAt: hoursAgo(6) });
	const plain = wf("Plain name", { status: "completed", origin: "remote", updatedAt: hoursAgo(10) });
	const sweep = wf("Nightly sweep", { status: "draft", schedule: { seriesId: "s1", state: "armed" } as WorkflowSchedule });
	const failedSingle = wf("Broken single", { status: "failed", updatedAt: hoursAgo(8) });
	const dune1 = wf("Dune 1/2 · a", { status: "completed", updatedAt: hoursAgo(72) });
	const dune2 = wf("Dune 2/2 · b", { status: "completed", updatedAt: hoursAgo(70) });
	const all = [api, ui, old, server, client, docs, plain, sweep, failedSingle, dune1, dune2];
	return { all, api, ui, old, server, client, docs, plain, sweep, failedSingle, dune1, dune2, groups: buildGroups(all) };
}

test("the Grouped page: Open panels, Open single workflows, then Finished latest first", () => {
	const f = pageFixture();
	const page = groupedPage(f.groups, state());
	assert.equal(page.filtered, false);
	assert.deepEqual(keysOf(page.open), ["target:t-compass", "program:beacon/3"], "most urgent first (both running), then latest update");
	assert.deepEqual(keysOf(page.openSingles), [`single:${f.sweep.id}`, `single:${f.failedSingle.id}`], "draft before failed");
	assert.deepEqual(keysOf(page.finished), [`single:${f.plain.id}`, "program:dune/2"], "latest first");
	for (const m of [...page.open, ...page.openSingles, ...page.finished]) {
		assert.equal(m.matched, null);
		assert.equal(m.forceExpanded, false);
		for (const member of groupWorkflows(m.group)) assert.equal(isDimmed(m, member.workflow.id), false);
	}
	assert.deepEqual(page.kindCounts, { all: 6, target: 1, program: 2, single: 3 });
});

test("a search matches by workflow name, agent name or group name, and keeps the group whole", () => {
	const f = pageFixture();

	const byName = groupedPage(f.groups, state({ query: "CLIENT" }));
	assert.deepEqual(keysOf(byName.open), ["program:beacon/3"]);
	const beacon = byName.open[0];
	assert.ok(beacon);
	assert.equal(beacon.group.members.length, 3, "all its members stay");
	assert.equal(isDimmed(beacon, f.client.id), false);
	assert.equal(isDimmed(beacon, f.server.id), true, "the others are told apart (dimmed)");
	assert.equal(isDimmed(beacon, f.docs.id), true);
	assert.equal(beacon.forceExpanded, true, "a group with a match is expanded while the filter is on");
	assert.deepEqual(keysOf(byName.openSingles), []);
	assert.deepEqual(keysOf(byName.finished), []);

	const byAgent = groupedPage(f.groups, state({ query: "zeta" }));
	assert.deepEqual(keysOf(byAgent.open), ["target:t-compass"]);
	assert.equal(isDimmed(byAgent.open[0] ?? { matched: null }, f.ui.id), false);
	assert.equal(isDimmed(byAgent.open[0] ?? { matched: null }, f.api.id), true);

	// "compass" is in no workflow name: the Target's name matches, so all its members do.
	const byGroup = groupedPage(f.groups, state({ query: "compass" }));
	assert.deepEqual(keysOf(byGroup.open), ["target:t-compass"]);
	const compass = byGroup.open[0];
	assert.ok(compass);
	for (const m of groupWorkflows(compass.group)) assert.equal(isDimmed(compass, m.workflow.id), false);
	assert.equal(compass.finishedHasMatch, true, "a finished milestone with a match unfolds");

	const byModule = groupedPage(f.groups, state({ query: "schema" }));
	assert.deepEqual(keysOf(byModule.open), ["target:t-compass"]);
	assert.equal(byModule.open[0]?.finishedHasMatch, true);
	assert.equal(isDimmed(byModule.open[0] ?? { matched: null }, f.ui.id), true);

	const none = groupedPage(f.groups, state({ query: "nothing like this" }));
	assert.deepEqual([...keysOf(none.open), ...keysOf(none.openSingles), ...keysOf(none.finished)], []);
	assert.equal(none.kindCounts.all, 0);

	// Clearing it gives back every panel, nothing dimmed.
	const cleared = groupedPage(f.groups, state());
	assert.deepEqual(keysOf(cleared.open), ["target:t-compass", "program:beacon/3"]);
	assert.equal(cleared.open[0]?.matched, null);
});

test("status, origin, schedule and Target filters match members; single workflows show only when they match", () => {
	const f = pageFixture();

	const failed = groupedPage(f.groups, state({ status: "failed" }));
	assert.deepEqual(keysOf(failed.open), ["program:beacon/3"], "the Target has no failed workflow: it goes away");
	assert.equal(isDimmed(failed.open[0] ?? { matched: null }, f.docs.id), false);
	assert.equal(isDimmed(failed.open[0] ?? { matched: null }, f.client.id), true);
	assert.deepEqual(keysOf(failed.openSingles), [`single:${f.failedSingle.id}`]);
	assert.deepEqual(keysOf(failed.finished), []);

	const remote = groupedPage(f.groups, state({ origin: "remote" }));
	assert.deepEqual(keysOf(remote.open), []);
	assert.deepEqual(keysOf(remote.finished), [`single:${f.plain.id}`]);

	const scheduled = groupedPage(f.groups, state({ schedule: "scheduled" }));
	assert.deepEqual(keysOf(scheduled.openSingles), [`single:${f.sweep.id}`]);
	assert.deepEqual(keysOf(scheduled.open), []);

	const inTarget = groupedPage(f.groups, state({ target: "t-compass" }));
	assert.deepEqual(keysOf(inTarget.open), ["target:t-compass"]);
	for (const m of groupWorkflows(inTarget.open[0]?.group ?? { members: [], planner: null })) {
		assert.equal(isDimmed(inTarget.open[0] ?? { matched: null }, m.workflow.id), false);
	}
	const noTarget = groupedPage(f.groups, state({ target: "none" }));
	assert.deepEqual(keysOf(noTarget.open), ["program:beacon/3"]);
	assert.equal(noTarget.kindCounts.target, 0);
});

test("the groups per kind, alone and with a status, and the kind filter", () => {
	const f = pageFixture();
	assert.deepEqual(groupedPage(f.groups, state()).kindCounts, { all: 6, target: 1, program: 2, single: 3 });
	const running = groupedPage(f.groups, state({ status: "running" }));
	assert.deepEqual(running.kindCounts, { all: 2, target: 1, program: 1, single: 0 });

	const programs = groupedPage(f.groups, state(), "program");
	assert.deepEqual(keysOf(programs.open), ["program:beacon/3"]);
	assert.deepEqual(keysOf(programs.openSingles), []);
	assert.deepEqual(keysOf(programs.finished), ["program:dune/2"]);
	assert.deepEqual(programs.kindCounts, { all: 6, target: 1, program: 2, single: 3 }, "counts leave the kind filter out");

	const runningPrograms = groupedPage(f.groups, state({ status: "running" }), "program");
	assert.deepEqual(keysOf(runningPrograms.open), ["program:beacon/3"]);
	assert.deepEqual(runningPrograms.kindCounts, { all: 2, target: 1, program: 1, single: 0 });

	const singles = groupedPage(f.groups, state(), "single");
	assert.deepEqual(keysOf(singles.open), []);
	assert.equal(singles.openSingles.length + singles.finished.length, 3);
	const targets = groupedPage(f.groups, state(), "target");
	assert.deepEqual(keysOf(targets.open), ["target:t-compass"]);
});

test("Show: Archived puts everything under Finished", () => {
	const all = [
		wf("Archived failure", { status: "failed", archivedAt: ARCHIVED_AT, updatedAt: hoursAgo(2) }),
		wf("Ember 1/2 · x", { status: "completed", archivedAt: ARCHIVED_AT, updatedAt: hoursAgo(5) }),
		wf("Ember 2/2 · y", { status: "running" }),
	];
	const page = groupedPage(buildGroups(all, { archive: "archived" }), state({ archive: "archived" }));
	assert.equal(page.filtered, false, "the archive side is not a match filter");
	assert.deepEqual(keysOf(page.open), []);
	assert.deepEqual(keysOf(page.openSingles), []);
	assert.deepEqual(keysOf(page.finished), [`single:${all[0]?.id}`, "program:ember/2"]);
	assert.equal(page.finished[1]?.group.members.length, 1);
	assert.equal(archivedLabel(page.finished[1]?.group ?? { archivedCount: 0 }), "1 archived");
});

// --- the rail ------------------------------------------------------------------

const rail = (all: Workflow[], s: Partial<WorkflowFilterState> = {}, selectedId: string | null = null) => {
	const st = state(s);
	return railView(buildGroups(all, { archive: st.archive }), st, { now: NOW, selectedId });
};
const sectionIds = (view: ReturnType<typeof rail>): string[][] => view.sections.map((s) => s.members.map((m) => m.workflow.id));

test("rail: finished work stays 24 hours, on both sides of the limit", () => {
	const recent = wf("Recent single", { status: "completed", updatedAt: hoursAgo(23) });
	const old = wf("Old single", { status: "completed", updatedAt: hoursAgo(25) });
	const failedLongAgo = wf("Failed long ago", { status: "failed", updatedAt: hoursAgo(500) });
	const view = rail([recent, old, failedLongAgo]);
	assert.equal(view.filtered, false);
	assert.deepEqual(sectionIds(view), [[failedLongAgo.id, recent.id]], "open work whatever its age; finished only within 24 h");
	assert.equal(view.sections[0]?.label, "Single");
	assert.equal(view.leftOut, 1);

	// A program: the update of its last workflow decides, and it comes with all its members.
	const p1 = wf("Dune 1/2 · a", { status: "completed", updatedAt: hoursAgo(72) });
	const p2 = wf("Dune 2/2 · b", { status: "completed", updatedAt: hoursAgo(23) });
	assert.deepEqual(sectionIds(rail([p1, p2])), [[p1.id, p2.id]]);
	const q1 = wf("Vane 1/2 · a", { status: "completed", updatedAt: hoursAgo(72) });
	const q2 = wf("Vane 2/2 · b", { status: "completed", updatedAt: hoursAgo(25) });
	const gone = rail([q1, q2]);
	assert.deepEqual(gone.sections, []);
	assert.equal(gone.leftOut, 2);

	// A program with open work: all its members, the finished ones too.
	const r1 = wf("Kite 1/2 · a", { status: "completed", updatedAt: hoursAgo(200) });
	const r2 = wf("Kite 2/2 · b", { status: "draft", updatedAt: hoursAgo(200) });
	const kite = rail([r1, r2]);
	assert.deepEqual(sectionIds(kite), [[r1.id, r2.id]]);
	assert.equal(kite.sections[0]?.label, "Program · Kite");
	assert.deepEqual(kite.sections[0]?.members.map((m) => m.number), [1, 2]);
});

test("rail: an open Target shows its milestone with open work, not a done milestone that finished earlier", () => {
	const doneOld = wf("Groundwork 1/1 · schema", { ...inMilestone(1, "done", 1), status: "completed", updatedAt: hoursAgo(30) });
	const api = wf("Rollout 1/2 · api", { ...inMilestone(2, "running", 1), status: "completed", updatedAt: hoursAgo(40) });
	const ui = wf("Rollout 2/2 · ui", { ...inMilestone(2, "running", 2), status: "running" });
	const planner = wf("Compass planner", { plannerOf: COMPASS, status: "waiting" });
	const view = rail([doneOld, api, ui, planner]);
	assert.equal(view.sections.length, 1);
	const s = view.sections[0];
	assert.equal(s?.label, "Target · Compass · M2");
	assert.deepEqual(s?.milestone, { position: 2, title: "Stage 2" });
	assert.deepEqual(s?.members.map((m) => m.workflow.id), [api.id, ui.id, planner.id], "the planner sits last in the current section");
	assert.equal(s?.status, "waiting");
	assert.equal(view.leftOut, 1);

	// The done milestone that finished within 24 hours is there.
	const doneRecent = { ...doneOld, updatedAt: hoursAgo(2) };
	assert.deepEqual(
		rail([doneRecent, api, ui, planner]).sections.map((x) => x.label).sort(),
		["Target · Compass · M1", "Target · Compass · M2"],
	);

	// The planner open with no milestone going: a section with only the Target's name.
	const alone = rail([doneOld, planner]);
	assert.deepEqual(alone.sections.map((x) => x.label), ["Target · Compass"]);
	assert.deepEqual(sectionIds(alone), [[planner.id]]);
	// A finished planner that finished earlier is left out like the rest.
	assert.deepEqual(rail([doneOld, { ...planner, status: "completed", updatedAt: hoursAgo(48) }]).sections, []);
});

test("rail: the selected workflow is always there with its milestone or program, even when it finished long ago", () => {
	const doneOld = wf("Groundwork 1/2 · schema", { ...inMilestone(1, "done", 1), status: "completed", updatedAt: hoursAgo(72) });
	const doneOld2 = wf("Groundwork 2/2 · seed", { ...inMilestone(1, "done", 2), status: "completed", updatedAt: hoursAgo(71) });
	const ui = wf("Rollout 1/1 · ui", { ...inMilestone(2, "running", 1), status: "running" });
	const view = rail([doneOld, doneOld2, ui], {}, doneOld.id);
	const m1 = view.sections.find((s) => s.label === "Target · Compass · M1");
	assert.deepEqual(m1?.members.map((m) => m.workflow.id), [doneOld.id, doneOld2.id], "with its whole milestone");
	assert.equal(view.leftOut, 0);

	const p1 = wf("Dune 1/2 · a", { status: "completed", updatedAt: hoursAgo(72) });
	const p2 = wf("Dune 2/2 · b", { status: "completed", updatedAt: hoursAgo(70) });
	assert.deepEqual(sectionIds(rail([p1, p2], {}, p2.id)), [[p1.id, p2.id]], "with its whole program");

	const oldSingle = wf("Old single", { status: "completed", updatedAt: hoursAgo(72) });
	assert.deepEqual(sectionIds(rail([oldSingle], {}, oldSingle.id)), [[oldSingle.id]]);
	assert.deepEqual(rail([oldSingle], {}, null).sections, []);
});

test("rail: a search or a filter looks through everything and shows the matching workflows only, still by group", () => {
	const old = wf("Groundwork 1/1 · schema", { ...inMilestone(1, "done", 1), status: "completed", updatedAt: hoursAgo(72) });
	const ui = wf("Rollout 1/1 · ui", { ...inMilestone(2, "running", 1), status: "running" });
	const p1 = wf("Dune 1/2 · schema", { status: "completed", updatedAt: hoursAgo(72) });
	const p2 = wf("Dune 2/2 · ui", { status: "completed", updatedAt: hoursAgo(70) });
	const single = wf("Old schema single", { status: "completed", updatedAt: hoursAgo(300) });
	const archived = wf("Archived one", { status: "completed", archivedAt: ARCHIVED_AT, updatedAt: hoursAgo(400) });
	const all = [old, ui, p1, p2, single, archived];

	const search = rail(all, { query: "schema" });
	assert.equal(search.filtered, true);
	assert.equal(search.leftOut, 0);
	assert.deepEqual(search.sections.map((s) => s.label).sort(), ["Program · Dune", "Single", "Target · Compass · M1"]);
	assert.deepEqual(search.sections.find((s) => s.kind === "program")?.members.map((m) => m.workflow.id), [p1.id], "matching members only");

	const byGroupName = rail(all, { query: "dune" });
	assert.deepEqual(sectionIds(byGroupName), [[p1.id, p2.id]]);

	const completed = rail(all, { status: "completed" });
	assert.equal(completed.sections.reduce((n, s) => n + s.members.length, 0), 4, "every completed one on the active side");

	const archivedSide = rail(all, { archive: "archived" });
	assert.equal(archivedSide.filtered, true);
	assert.deepEqual(sectionIds(archivedSide), [[archived.id]]);
	assert.equal(archivedSide.leftOut, 0);
});

test("rail: sections by most urgent status, then latest update; the number left out", () => {
	const waitingSingle = wf("Needs review", { status: "waiting", updatedAt: hoursAgo(9) });
	const draftSingle = wf("Draft single", { status: "draft", updatedAt: hoursAgo(1) });
	const prog1 = wf("Beacon 1/2 · server", { status: "running", updatedAt: hoursAgo(5) });
	const prog2 = wf("Beacon 2/2 · client", { status: "completed", updatedAt: hoursAgo(300) });
	const tgt = wf("Rollout 1/1 · ui", { ...inMilestone(1, "running", 1), status: "running", updatedAt: hoursAgo(2) });
	const paused = wf("Halt 1/2 · a", { status: "paused", updatedAt: hoursAgo(1) });
	const paused2 = wf("Halt 2/2 · b", { status: "completed", updatedAt: hoursAgo(1) });
	const oldDone = wf("Old done", { status: "completed", updatedAt: hoursAgo(100) });
	const oldDone2 = wf("Older done", { status: "completed", updatedAt: hoursAgo(200) });
	const view = rail([waitingSingle, draftSingle, prog1, prog2, tgt, paused, paused2, oldDone, oldDone2]);
	assert.deepEqual(view.sections.map((s) => s.label), [
		"Single", // waiting
		"Target · Compass · M1", // running, 2 h
		"Program · Beacon", // running, 5 h
		"Program · Halt", // paused
	]);
	assert.deepEqual(view.sections[0]?.members.map((m) => m.workflow.id), [waitingSingle.id, draftSingle.id], "singles by urgency");
	assert.equal(view.leftOut, 2);
});

test("rail: the empty list has no sections and nothing left out", () => {
	assert.deepEqual(rail([]), { sections: [], leftOut: 0, filtered: false });
});

// --- small labels and the stored view choice ---------------------------------

test("labels: status tally, finished hint, completed count and Show more", () => {
	const program = buildGroups([
		wf("Beacon 1/3 · server", { status: "completed" }),
		wf("Beacon 2/3 · client", { status: "failed" }),
		wf("Beacon 3/3 · server", { status: "waiting" }),
	])[0];
	assert.ok(program);
	assert.deepEqual(statusTally(program.members), [
		{ status: "waiting", count: 1 },
		{ status: "failed", count: 1 },
		{ status: "completed", count: 1 },
	]);
	assert.equal(finishedHint(program), "server → client", "the modules in order, once each");
	assert.equal(completedCount(program), 1);

	const single = buildGroups([wf("Plain", { workdir: "/home/someone/code/thing" })])[0];
	assert.ok(single);
	assert.equal(finishedHint(single), "~/code/thing");

	const target = byKey(
		buildGroups([wf("A 1/1 · x", { ...inMilestone(1, "done", 1), status: "completed" })], {
			targets: [summary("t-compass", { status: "achieved", milestoneStatuses: ["done", "done", "skipped"] })],
		}),
		"target:t-compass",
	);
	assert.equal(finishedHint(target), "2 milestones");

	assert.equal(showMoreLabel(25, 10), "Show 15 more of 15");
	assert.equal(showMoreLabel(45, 10), "Show 20 more of 35");
	assert.equal(showMoreLabel(10, 10), null);
});

test("the Grouped / Flat choice: Grouped unless Flat was stored, and a throwing storage is harmless", () => {
	assert.equal(WORKFLOWS_VIEW_KEY, "targetWorkflowsView");
	assert.equal(parseWorkflowsView("flat"), "flat");
	assert.equal(parseWorkflowsView("grouped"), "grouped");
	assert.equal(parseWorkflowsView(null), "grouped");
	assert.equal(parseWorkflowsView("tiles"), "grouped");

	const store = new Map<string, string>();
	const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
	assert.equal(readWorkflowsView(storage), "grouped");
	writeWorkflowsView(storage, "flat");
	assert.equal(store.get("targetWorkflowsView"), "flat");
	assert.equal(readWorkflowsView(storage), "flat");

	const throwing = {
		getItem: (): string | null => {
			throw new Error("blocked");
		},
		setItem: (): void => {
			throw new Error("blocked");
		},
	};
	assert.equal(readWorkflowsView(throwing), "grouped");
	assert.doesNotThrow(() => writeWorkflowsView(throwing, "flat"));
	assert.equal(readWorkflowsView(null), "grouped");
});

// --- after the code review (R1) ---------------------------------------------------

test("a date after the name is not a fraction: 1/12/2026 is single", () => {
	const a = wf("Backup 1/12/2026");
	const b = wf("Backup 2/12/2026");
	assert.equal(parseWorkflowName("Backup 1/12/2026"), null);
	const placements = classifyWorkflows([a, b]);
	assert.equal(placements.get(a.id)?.kind, "single");
	assert.equal(placements.get(b.id)?.kind, "single");
	assert.equal(programKey(parseWorkflowName("Backup 1/2 · plan")), "program:backup/2", "a real fraction still reads");
});

test("the size line says when a number is missing even with as many workflows as n (a clone)", () => {
	const program = buildGroups([wf("Kite 1/3 · a"), wf("Kite 2/3 · b"), wf("Kite 2/3 · b again")])[0];
	assert.ok(program);
	assert.equal(program.missingCount, 1);
	assert.equal(groupSizeLabel(program), "3 workflows · 1 missing");
	const whole = buildGroups([wf("Wren 1/2 · a"), wf("Wren 2/2 · b")])[0];
	assert.ok(whole);
	assert.equal(groupSizeLabel(whole), "2 workflows");
});

test("finished milestones go latest first by their last update, not by position", () => {
	const m1 = wf("Revisit 1/1 · a", { ...inMilestone(1, "done", 1), status: "completed", updatedAt: hoursAgo(1) });
	const m2 = wf("Second 1/1 · b", { ...inMilestone(2, "done", 1), status: "completed", updatedAt: hoursAgo(10) });
	const m3 = wf("Third 1/1 · c", { ...inMilestone(3, "running", 1), status: "running" });
	const target = byKey(buildGroups([m1, m2, m3]), "target:t-compass");
	assert.deepEqual(target.target?.finishedMilestones.map((ms) => ms.position), [1, 2], "M1 was touched last");
});

test("the rail keeps the selected workflow even when it is archived, with its group", () => {
	const old = wf("Dove 1/2 · a", { status: "completed", archivedAt: ARCHIVED_AT, updatedAt: hoursAgo(300) });
	const sibling = wf("Dove 2/2 · b", { status: "completed", updatedAt: hoursAgo(300) });
	const open = wf("Something open", { status: "running" });
	const st = state();
	const groups = buildGroups([old, sibling, open], { archive: "active", keep: old.id });
	const view = railView(groups, st, { now: NOW, selectedId: old.id });
	assert.deepEqual(sectionIds(view).find((ids) => ids.includes(old.id)), [old.id, sibling.id], "with its program, archived member included");
	const without = railView(buildGroups([old, sibling, open], { archive: "active" }), st, { now: NOW, selectedId: old.id });
	assert.ok(!sectionIds(without).flat().includes(old.id), "without keep it is not on the active side");
});

test("the filter counts follow the group-name search of the grouped views", async () => {
	const { countFilterOptions } = await import("./ui/src/lib/workflowFilterView.ts");
	const { groupNameMatcher } = groupsLib;
	const all = [
		wf("Rollout 1/2 · api", { ...inMilestone(1, "running", 1), status: "failed" }),
		wf("Rollout 2/2 · ui", { ...inMilestone(1, "running", 2), status: "running" }),
		wf("Unrelated", { status: "failed" }),
	];
	const st = state({ query: "compass" }); // the Target's name, in no workflow's name
	assert.equal(countFilterOptions(all, st).status.all, 0, "the flat search finds nothing");
	const grouped = countFilterOptions(all, st, groupNameMatcher(all));
	assert.equal(grouped.status.all, 2, "the grouped search finds the Target's workflows");
	assert.equal(grouped.status.failed, 1);
	assert.equal(grouped.status.running, 1);
	assert.equal(grouped.target.byId["t-compass"], 2);
});

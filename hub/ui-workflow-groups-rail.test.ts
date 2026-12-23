/**
 * The rail at the top of the Workflows view, grouped (B4): what it shows with
 * nothing filtered (open work, the last 24 hours, the selected workflow), what
 * it shows under a search or a filter (every match, still by group), its
 * labelled sections and the "N more in All workflows" tile, and, at source
 * level, the wiring it must keep: the keyboard anchors, the scroll back to the
 * left for a new workflow, the heading count, and no Target requests. Every
 * name here is invented.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { MilestoneStatus, Workflow } from "./ui/src/api/types.ts";
import type { WorkflowFilterState } from "./ui/src/lib/workflowFilterView.ts";

const { buildGroups, railMoreLabel, railView } = await import("./ui/src/lib/workflowGroups.ts");
const { DEFAULT_FILTER_STATE } = await import("./ui/src/lib/workflowFilterView.ts");

const uiSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui", "src");
const read = (rel: string): string => fs.readFileSync(path.join(uiSrc, rel), "utf8");
function fnSource(src: string, name: string): string {
	const start = src.indexOf(`function ${name}(`);
	assert.ok(start >= 0, `${name} is declared`);
	const rest = src.slice(start + 1);
	const next = rest.search(/\n(?:export )?(?:function|const|type|interface) /);
	return next === -1 ? rest : rest.slice(0, next);
}

const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const hoursAgo = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();
let seq = 0;
function wf(name: string, overrides: Partial<Workflow> = {}): Workflow {
	seq++;
	return {
		id: `w${seq}`,
		name,
		agentName: `agent-${seq}`,
		status: "draft",
		origin: "local",
		archivedAt: null,
		schedule: null,
		target: null,
		milestone: null,
		milestoneOrder: null,
		plannerOf: null,
		createdAt: new Date(Date.UTC(2026, 9, 1) + seq * 1000).toISOString(),
		updatedAt: hoursAgo(1),
		...overrides,
	} as Workflow;
}
const HARBOR = { id: "t-harbor", name: "Harbor" };
const inMilestone = (position: number, status: MilestoneStatus, order: number): Partial<Workflow> => ({
	target: HARBOR,
	milestone: { id: `hm${position}`, position, title: `Leg ${position}`, status },
	milestoneOrder: order,
});
const state = (overrides: Partial<WorkflowFilterState> = {}): WorkflowFilterState => ({ ...DEFAULT_FILTER_STATE, ...overrides });
const rail = (list: Workflow[], s: Partial<WorkflowFilterState> = {}, selectedId: string | null = null) => {
	const st = state(s);
	return railView(buildGroups(list, { archive: st.archive }), st, { now: NOW, selectedId });
};

// A Workflows view in a typical day: one Target, three programs, some singles.
function day() {
	const legDone = wf("Harbor leg 1/1 · survey", { ...inMilestone(1, "done", 1), status: "completed", updatedAt: hoursAgo(72) });
	const legA = wf("Harbor leg 1/2 · dock (moors it)", { ...inMilestone(2, "running", 1), status: "completed", updatedAt: hoursAgo(40) });
	const legB = wf("Harbor leg 2/2 · crane", { ...inMilestone(2, "running", 2), status: "running", updatedAt: hoursAgo(2) });
	const planner = wf("Harbor planner", { plannerOf: HARBOR, status: "waiting", updatedAt: hoursAgo(5) });
	const open1 = wf("Kestrel 1/2 · server", { status: "draft", updatedAt: hoursAgo(30) });
	const open2 = wf("Kestrel 2/2 · client", { status: "running", updatedAt: hoursAgo(1) });
	const old1 = wf("Marsh 1/2 · a", { status: "completed", updatedAt: hoursAgo(73) });
	const old2 = wf("Marsh 2/2 · b", { status: "completed", updatedAt: hoursAgo(72) });
	const today1 = wf("Pike 1/2 · a", { status: "completed", updatedAt: hoursAgo(5) });
	const today2 = wf("Pike 2/2 · b", { status: "completed", updatedAt: hoursAgo(3) });
	const waiting = wf("Needs a look", { status: "waiting", updatedAt: hoursAgo(8) });
	const failed = wf("Broke last month", { status: "failed", updatedAt: hoursAgo(700) });
	const recent = wf("Done 23 hours ago", { status: "completed", updatedAt: hoursAgo(23) });
	const stale = wf("Done 25 hours ago", { status: "completed", updatedAt: hoursAgo(25) });
	const all = [legDone, legA, legB, planner, open1, open2, old1, old2, today1, today2, waiting, failed, recent, stale];
	return { all, legDone, legA, legB, planner, open1, open2, old1, old2, today1, today2, waiting, failed, recent, stale };
}
const ids = (view: ReturnType<typeof rail>): string[][] => view.sections.map((s) => s.members.map((m) => m.workflow.id));

test("with nothing filtered: open work, the last 24 hours and the selected one, in labelled sections by urgency", () => {
	const d = day();
	const view = rail(d.all);
	assert.equal(view.filtered, false);
	assert.deepEqual(view.sections.map((s) => s.label), [
		"Target · Harbor · M2", // waiting (the planner), 2 h
		"Single", // waiting, 8 h
		"Program · Kestrel", // running
		"Program · Pike", // finished 3 h ago
	]);
	assert.deepEqual(ids(view), [
		[d.legA.id, d.legB.id, d.planner.id],
		[d.waiting.id, d.failed.id, d.recent.id],
		[d.open1.id, d.open2.id],
		[d.today1.id, d.today2.id],
	]);
	assert.deepEqual(view.sections.map((s) => s.kind), ["target", "single", "program", "program"]);
	assert.equal(view.leftOut, 4, "the done milestone, the program of 3 days ago and the single of 25 hours");
	assert.equal(railMoreLabel(view.leftOut), "4 more in All workflows");

	const withOld = rail(d.all, {}, d.old2.id);
	assert.deepEqual(withOld.sections.find((s) => s.label === "Program · Marsh")?.members.map((m) => m.workflow.id), [d.old1.id, d.old2.id]);
	assert.equal(withOld.leftOut, 2);
});

test("with a search or a filter: every match, together by group, nothing left out", () => {
	const d = day();
	const search = rail(d.all, { query: "survey" });
	assert.deepEqual(search.sections.map((s) => s.label), ["Target · Harbor · M1"], "a done milestone of three days ago");
	assert.equal(search.leftOut, 0);

	const completed = rail(d.all, { status: "completed" });
	const shown = completed.sections.flatMap((s) => s.members.map((m) => m.workflow.id)).sort();
	const expected = d.all.filter((w) => w.status === "completed").map((w) => w.id).sort();
	assert.deepEqual(shown, expected, "every completed workflow, old ones too");
	assert.equal(completed.sections.filter((s) => s.label === "Program · Marsh").length, 1, "still by group");
	assert.equal(completed.leftOut, 0);

	assert.deepEqual(rail(d.all, { query: "nothing like it" }).sections, []);
});

test("everything older than a day: no section, and the tile is what is left", () => {
	const view = rail([wf("Old a", { status: "completed", updatedAt: hoursAgo(80) }), wf("Old b", { status: "completed", updatedAt: hoursAgo(90) })]);
	assert.deepEqual(view.sections, []);
	assert.equal(view.leftOut, 2);
});

// --- the view -------------------------------------------------------------------

test("the rail draws railView's sections inside its scroll container, and the tile opens All workflows", () => {
	const list = read("views/WorkflowList.tsx");
	const railFn = fnSource(list, "WorkflowList");
	assert.match(railFn, /const keep = archive === "active" \? selectedId : null;/, "the selected workflow is kept, archived or not, on the default side");
	assert.match(railFn, /const groups = useMemo\(\(\) => buildGroups\(workflows, \{ archive, keep \}\), \[workflows, archive, keep\]\);/);
	assert.match(railFn, /railView\(groups, state, \{ now: Date\.now\(\), selectedId \}\)/);
	assert.match(railFn, /<div className=\{styles\.rail\} data-workflow-list data-workflow-rail ref=\{railRef\}>/);
	assert.match(railFn, /<RailSections rail=\{rail\} renderCard=\{renderCard\} onShowAll=\{onShowAll\} \/>/);
	assert.match(railFn, /action=\{<RailMoreTile count=\{rail\.leftOut\} onShowAll=\{onShowAll\} \/>\}/, "nothing recent: the tile is the action");
	assert.match(railFn, /title="No workflows yet"/, "an empty list keeps today's empty state");
	assert.match(railFn, /empty && <EmptyState title=\{empty\.title\} description=\{empty\.description\} \/>/, "no match keeps today's");
	// The heading still counts every workflow on its side of the archive.
	assert.match(railFn, /\{scoped\.length > 0 && <span className=\{styles\.count\}>\{scoped\.length\}<\/span>\}/);
	// A new workflow still puts the rail back at its left edge.
	assert.match(railFn, /useEffect\(\(\) => \{\s*if \(railResetKey === undefined\) return;[\s\S]*?rail\.scrollLeft = 0;\s*\}, \[railResetKey\]\);/);
	// The rail never asks for the Target data.
	assert.doesNotMatch(railFn, /useGroupedWorkflows|useGroupTarget|listTargets|getTarget|targets:/);

	const groups = read("views/WorkflowGroups.tsx");
	const sections = fnSource(groups, "RailSections");
	assert.match(sections, /aria-label=\{section\.label\}/);
	assert.match(sections, /<KindIcon kind=\{section\.kind\} \/>/, "the kind by icon and word");
	assert.match(sections, /renderCard\(member, section\.kind, false\)/);
	assert.match(sections, /\{rail\.leftOut > 0 && <RailMoreTile count=\{rail\.leftOut\} onShowAll=\{onShowAll\} \/>\}/);
	const tile = fnSource(groups, "RailMoreTile");
	assert.match(tile, /onClick=\{\(\) => onShowAll\?\.\(\)\}/);
	assert.match(tile, /\{railMoreLabel\(count\)\}/);
	assert.doesNotMatch(tile, /data-workflow-card/, "the focus shortcut lands on a workflow, never on the tile");
});

test("the focus shortcut still lands on the rail's first card, and the cards keep their sizes", () => {
	const shortcuts = read("hooks/useKeyboardShortcuts.ts");
	assert.match(shortcuts, /const list = document\.querySelector\(WORKFLOW_LIST_SELECTOR\);[\s\S]*?list\.querySelector<HTMLElement>\(WORKFLOW_CARD_SELECTOR\)/);
	assert.match(shortcuts, /card\.closest<HTMLElement>\(WORKFLOW_RAIL_SELECTOR\)/, "the sideways nudge finds the rail from a card in a section");
	assert.match(read("views/WorkflowList.tsx"), /function WorkflowCard[\s\S]*?data-workflow-card/);
	const css = read("views/WorkflowList.module.css");
	assert.match(css, /\.rail \.card \{\s*flex: 0 0 18rem;/, "a fixed-width tile inside its section");
	const groupsCss = read("views/WorkflowGroups.module.css");
	assert.match(groupsCss, /\.railLabel \{[^}]*width: 0;\s*min-width: 100%;/, "a long name never widens its section");
	assert.match(groupsCss, /@media \(max-width: 768px\) \{[\s\S]*?\.railCards \{\s*flex-direction: column;/, "stacked on a phone");
});

test("the docs describe the grouped views, the program naming rule, the 24-hour rail and the Flat view", () => {
	const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
	const doc = (rel: string): string => fs.readFileSync(path.join(repo, rel), "utf8");
	const readme = doc("README.md");
	assert.match(readme, /### The Workflows view: the rail and All workflows/);
	assert.match(readme, /`<label> i\/n · module \(detail\)`/);
	assert.match(readme, /renaming a\s+workflow can take it out of its program/);
	assert.match(readme, /last 24 hours/);
	assert.match(readme, /\*\*N more in All workflows\*\*/);
	assert.match(readme, /\*\*Grouped \/ Flat\*\* switch/);
	assert.match(readme, /`targetWorkflowsView`/);
	assert.match(readme, /\*\*Flat\.\*\* The page as it was/);

	const targets = doc("docs/targets.md");
	assert.match(targets, /\*\*Grouped views\*\*/);
	assert.match(targets, /In the grouped views\s+a filter keeps the Target's group whole/);

	const filters = doc("docs/workflow-filters-redesign.md");
	assert.match(filters, /### Filters in the grouped views/);
	assert.match(filters, /renaming a\s+workflow can take it out of its program/);
	assert.match(filters, /\| What it lists, nothing filtered \| Open work, what finished in the last 24 hours/);

	const web = doc("web-docs/index.html");
	assert.match(web, /<strong>Grouped<\/strong> by Target and program/);
	assert.match(web, /<strong>Flat<\/strong>, twelve cards at a time/);
	assert.match(web, /renaming one\s+can take it out of its program/);

	const unreleased = doc("CHANGELOG.md").split("## [Unreleased]")[1]!.split(/\n## \[/)[0]!;
	assert.match(unreleased, /\*\*Workflows grouped by Target and program \(web UI only\)\.\*\*/);
	assert.match(unreleased, /renaming a workflow can take it out of its\s+program/);
	assert.match(unreleased, /last\s+24 hours/);
	assert.match(unreleased, /Flat is the previous page/);
});

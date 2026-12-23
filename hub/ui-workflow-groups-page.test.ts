/**
 * The "All workflows" page's Grouped view (views/WorkflowGroups.tsx, the page in
 * views/WorkflowList.tsx): the remembered Grouped / Flat choice, when the page
 * asks for the Target data, which panels are unfolded (a poll never folds one,
 * a filter keeps its own choices), and, at source level, the wiring the views
 * must keep: Flat as it was, the keyboard anchors, and nothing added to the 2 s
 * poll. Every name here is invented.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { MilestoneStatus, Workflow } from "./ui/src/api/types.ts";
import type { WorkflowFilterState } from "./ui/src/lib/workflowFilterView.ts";

const {
	areFinishedMilestonesShown,
	buildGroups,
	EMPTY_EXPANSION,
	groupedPage,
	isGroupExpanded,
	nextTargetsFetchIn,
	pendingDetailRequests,
	readWorkflowsView,
	shouldAskForTargets,
	TARGETS_REFRESH_MS,
	toggleFinishedMilestones,
	toggleGroupExpansion,
	withExpansionDefaults,
	withFilterChoicesCleared,
	WORKFLOWS_VIEW_KEY,
	writeWorkflowsView,
} = await import("./ui/src/lib/workflowGroups.ts");
const { DEFAULT_FILTER_STATE } = await import("./ui/src/lib/workflowFilterView.ts");

const uiSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui", "src");
const read = (rel: string): string => fs.readFileSync(path.join(uiSrc, rel), "utf8");
/** The source of one top-level function, up to the next top-level declaration. */
function fnSource(src: string, name: string): string {
	const start = src.indexOf(`function ${name}(`);
	assert.ok(start >= 0, `${name} is declared`);
	const rest = src.slice(start + 1);
	const next = rest.search(/\n(?:export )?(?:function|const|type|interface) /);
	return next === -1 ? rest : rest.slice(0, next);
}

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
		createdAt: new Date(Date.UTC(2026, 8, 1) + seq * 1000).toISOString(),
		updatedAt: "2026-10-10T10:00:00.000Z",
		...overrides,
	} as Workflow;
}
const LANTERN = { id: "t-lantern", name: "Lantern" };
const inMilestone = (position: number, status: MilestoneStatus, order: number): Partial<Workflow> => ({
	target: LANTERN,
	milestone: { id: `m${position}`, position, title: `Stage ${position}`, status },
	milestoneOrder: order,
});
const state = (overrides: Partial<WorkflowFilterState> = {}): WorkflowFilterState => ({ ...DEFAULT_FILTER_STATE, ...overrides });

// --- the remembered view --------------------------------------------------------

function memoryStorage(initial: Record<string, string> = {}) {
	const store = new Map(Object.entries(initial));
	return { store, getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
}

test("the page opens Grouped with nothing stored, an unknown value or a storage that throws", () => {
	assert.equal(WORKFLOWS_VIEW_KEY, "targetWorkflowsView");
	assert.equal(readWorkflowsView(memoryStorage()), "grouped", "missing");
	assert.equal(readWorkflowsView(memoryStorage({ targetWorkflowsView: "tiles" })), "grouped", "unknown");
	assert.equal(readWorkflowsView(memoryStorage({ targetWorkflowsView: "" })), "grouped", "empty");
	assert.equal(readWorkflowsView(memoryStorage({ targetWorkflowsView: "FLAT" })), "grouped", "only the exact value");
	assert.equal(readWorkflowsView(memoryStorage({ targetWorkflowsView: "flat" })), "flat");
	assert.equal(readWorkflowsView(memoryStorage({ targetWorkflowsView: "grouped" })), "grouped");

	const throwingGetItem = {
		getItem: (): string | null => {
			throw new Error("SecurityError");
		},
	};
	assert.equal(readWorkflowsView(throwingGetItem), "grouped", "getItem throws");
	// Reading `window.localStorage` itself throws when storage is blocked: the page passes a getter.
	const throwingGetter = (): Storage => {
		throw new Error("SecurityError");
	};
	assert.equal(readWorkflowsView(throwingGetter), "grouped", "the storage getter throws");
	assert.equal(readWorkflowsView(() => null), "grouped");
	assert.equal(readWorkflowsView(null), "grouped");
});

test("the choice is remembered under targetWorkflowsView, and a storage that throws is harmless", () => {
	const storage = memoryStorage();
	writeWorkflowsView(() => storage, "flat");
	assert.equal(storage.store.get("targetWorkflowsView"), "flat");
	assert.equal(readWorkflowsView(() => storage), "flat");
	writeWorkflowsView(storage, "grouped");
	assert.equal(readWorkflowsView(storage), "grouped");

	assert.doesNotThrow(() =>
		writeWorkflowsView(
			{
				setItem: () => {
					throw new Error("QuotaExceededError");
				},
			},
			"flat",
		),
	);
	assert.doesNotThrow(() =>
		writeWorkflowsView(() => {
			throw new Error("SecurityError");
		}, "flat"),
	);
});

test("the page reads and writes the choice through a getter, and offers the switch", () => {
	const page = fnSource(read("views/WorkflowList.tsx"), "AllWorkflowsPage");
	assert.match(page, /readWorkflowsView\(\(\) => window\.localStorage\)/);
	assert.match(page, /writeWorkflowsView\(\(\) => window\.localStorage, next\)/);
	assert.match(page, /<ViewSwitch value=\{view\} onChange=\{setView\} \/>/);
	const groups = read("views/WorkflowGroups.tsx");
	assert.match(groups, /role="group" aria-label="View"/);
	assert.match(groups, /aria-pressed=\{value === "grouped"\}/);
	assert.match(groups, /aria-pressed=\{value === "flat"\}/);
});

// --- when to ask for the Target data ---------------------------------------------

test("GET /api/targets only while Grouped, visible and with a Target group, and at most every 10 s", () => {
	assert.equal(TARGETS_REFRESH_MS, 10_000);
	assert.equal(shouldAskForTargets({ view: "grouped", visible: true, hasTargetGroup: true }), true);
	assert.equal(shouldAskForTargets({ view: "flat", visible: true, hasTargetGroup: true }), false, "never in Flat");
	assert.equal(shouldAskForTargets({ view: "grouped", visible: false, hasTargetGroup: true }), false, "not in a background tab");
	assert.equal(shouldAskForTargets({ view: "grouped", visible: true, hasTargetGroup: false }), false, "no Target group, nothing to ask");

	const t0 = Date.parse("2026-10-10T10:00:00.000Z");
	assert.equal(nextTargetsFetchIn(null, t0), 0, "never asked: now");
	assert.equal(nextTargetsFetchIn(t0, t0), 10_000);
	assert.equal(nextTargetsFetchIn(t0, t0 + 3_000), 7_000);
	assert.equal(nextTargetsFetchIn(t0, t0 + 9_999), 1);
	assert.equal(nextTargetsFetchIn(t0, t0 + 10_000), 0);
	assert.equal(nextTargetsFetchIn(t0, t0 + 60_000), 0);
});

test("GET /api/targets/:id again only when that Target's updatedAt changes", () => {
	const asked = new Map([["t1", "2026-10-10T10:00:00.000Z"]]);
	assert.deepEqual(pendingDetailRequests([{ id: "t1", updatedAt: "2026-10-10T10:00:00.000Z" }], asked), [], "same updatedAt: not again");
	assert.deepEqual(pendingDetailRequests([{ id: "t1", updatedAt: "2026-10-10T10:05:00.000Z" }], asked), [
		{ id: "t1", updatedAt: "2026-10-10T10:05:00.000Z" },
	]);
	assert.deepEqual(pendingDetailRequests([{ id: "t2", updatedAt: "x" }], asked), [{ id: "t2", updatedAt: "x" }], "a new Target");
});

test("the Target data has its own timer: nothing is added to the 2 s poll, the rail asks for nothing", () => {
	const hooks = read("hooks/useTargets.ts");
	const summaries = fnSource(hooks, "useGroupTargetSummaries");
	assert.match(summaries, /shouldAskForTargets\(\{ view: input\.view, visible, hasTargetGroup: input\.hasTargetGroup \}\)/);
	assert.match(summaries, /nextTargetsFetchIn\(lastAskedAt\.current, Date\.now\(\)\)/);
	assert.match(summaries, /setTimeout\(\(\) => void tick\(\), TARGETS_REFRESH_MS\)/);
	assert.match(summaries, /await listTargets\(\{ archived: "include" \}\)/, "archived Targets too: one can still have workflows on the page");
	assert.match(summaries, /catch \{[\s\S]*?\}/, "a failure is silent: the panels come from the workflows");
	const details = fnSource(hooks, "useGroupTargetDetails");
	assert.match(details, /pendingDetailRequests\(requests, asked\.current\)/);
	assert.match(details, /getTarget\(r\.id\)/);

	// Only the page's grouped state starts them, and only the page owns that state.
	const model = read("hooks/useGroupedWorkflows.ts");
	// Only for what the page displays: the Open panels and the Finished lines shown so far.
	assert.match(model, /const displayed = useMemo\(\(\) => \[\.\.\.page\.open, \.\.\.page\.finished\.slice\(0, finishedShown\)\], \[page, finishedShown\]\);/);
	assert.match(model, /useGroupTargetSummaries\(\{ view, hasTargetGroup: hasTargetGroup\(displayed\.map\(\(m\) => m\.group\)\) \}, setTargets\)/);
	assert.match(model, /new Set\(displayed\.filter\(\(m\) => isGroupExpanded\(m, expansion\)\)\.map\(\(m\) => m\.group\.key\)\)/, "details only for a displayed, unfolded Target");
	assert.match(model, /useGroupTargetDetails\(detailRequests,/);
	assert.match(model, /targetDetailRequests\(groups, expandedKeys\)/);
	const list = read("views/WorkflowList.tsx");
	assert.equal((list.match(/useGroupedWorkflows\(/g) ?? []).length, 1);
	assert.match(fnSource(list, "AllWorkflowsPage"), /useGroupedWorkflows\(workflows, filters\.state, view\)/);
	assert.doesNotMatch(fnSource(list, "WorkflowList"), /useGroupedWorkflows|listTargets|getTarget/);

	// The 2 s poll in the shell is unchanged: workflows, the open one's detail, permissions.
	const app = read("App.tsx");
	const poll = app.slice(app.indexOf("usePolling(async () => {"), app.indexOf("}, POLL_INTERVAL_MS);"));
	assert.ok(poll.length > 0);
	assert.doesNotMatch(poll, /[Tt]arget/);
	assert.doesNotMatch(app, /listTargets|getTarget|useGroupTargetSummaries/);
});

// --- which panels are unfolded ---------------------------------------------------

test("a panel with open work starts unfolded, and a poll that finishes its work never folds it", () => {
	const running = [wf("Rollout 1/2 · api", { status: "running" }), wf("Rollout 2/2 · ui")];
	const done = [wf("Dune 1/2 · a", { status: "completed" }), wf("Dune 2/2 · b", { status: "completed" })];
	const groups = buildGroups([...running, ...done]);
	const s0 = withExpansionDefaults(EMPTY_EXPANSION, groups);
	const page = groupedPage(groups, state());
	const rollout = page.open[0];
	const dune = page.finished[0];
	assert.ok(rollout && dune);
	assert.equal(isGroupExpanded(rollout, s0), true, "open work: unfolded");
	assert.equal(isGroupExpanded(dune, s0), false, "a finished line starts folded");

	// The next poll: every workflow of the program has completed.
	const later = buildGroups([{ ...running[0]!, status: "completed" }, { ...running[1]!, status: "completed" }, ...done]);
	const s1 = withExpansionDefaults(s0, later);
	assert.equal(s1, s0, "nothing new to remember");
	const laterRollout = groupedPage(later, state()).finished.find((m) => m.group.key === rollout.group.key);
	assert.ok(laterRollout);
	assert.equal(isGroupExpanded(laterRollout, s1), true, "still unfolded where it now sits");

	// The operator folds and unfolds; that choice stays through later polls.
	const folded = toggleGroupExpansion(s1, rollout);
	assert.equal(isGroupExpanded(rollout, folded), false);
	assert.equal(isGroupExpanded(rollout, withExpansionDefaults(folded, groups)), false, "a poll does not unfold it again");
	assert.equal(isGroupExpanded(dune, toggleGroupExpansion(folded, dune)), true, "a finished line unfolds in place");
});

test("under a filter a matching group is unfolded; choices made then are dropped with the filter", () => {
	const groups = buildGroups([
		wf("Rollout 1/2 · api", { status: "running" }),
		wf("Rollout 2/2 · ui", { status: "failed" }),
		wf("Dune 1/2 · a", { status: "completed" }),
		wf("Dune 2/2 · b", { status: "completed" }),
	]);
	let s = withExpansionDefaults(EMPTY_EXPANSION, groups);
	const plain = groupedPage(groups, state());
	const rollout = plain.open[0]!;
	s = toggleGroupExpansion(s, rollout); // folded with no filter on
	assert.equal(isGroupExpanded(rollout, s), false);

	const filtered = groupedPage(groups, state({ query: "dune" }));
	const dune = filtered.finished[0]!;
	assert.equal(isGroupExpanded(dune, s), true, "a match unfolds it while the filter is on");
	s = toggleGroupExpansion(s, dune);
	assert.equal(isGroupExpanded(dune, s), false, "the operator can still fold it");
	assert.equal(s.chosen.has(dune.group.key), false, "that choice belongs to the filter");

	s = withFilterChoicesCleared(s);
	const back = groupedPage(groups, state());
	assert.equal(isGroupExpanded(back.open[0]!, s), false, "clearing the filter gives back the panels as they were");
	assert.equal(isGroupExpanded(back.finished[0]!, s), false);
	assert.equal(withFilterChoicesCleared(s), s, "nothing to clear: same state");
});

test("a Target's finished milestones fold, and unfold under a filter that matches one of them", () => {
	const groups = buildGroups([
		wf("Groundwork 1/1 · schema", { ...inMilestone(1, "done", 1), status: "completed" }),
		wf("Rollout 1/1 · ui", { ...inMilestone(2, "running", 1), status: "running" }),
	]);
	const s = withExpansionDefaults(EMPTY_EXPANSION, groups);
	const match = groupedPage(groups, state()).open[0]!;
	assert.equal(areFinishedMilestonesShown(match, s), false, "folded at first");
	assert.equal(areFinishedMilestonesShown(match, toggleFinishedMilestones(s, match)), true);
	// All of them done: nothing else to show, so they are unfolded from the start.
	const allDone = buildGroups([wf("Groundwork 1/1 · schema", { ...inMilestone(1, "done", 1), status: "completed" })]);
	const finishedTarget = groupedPage(allDone, state()).finished[0]!;
	assert.equal(areFinishedMilestonesShown(finishedTarget, EMPTY_EXPANSION), true);
	assert.equal(areFinishedMilestonesShown(finishedTarget, toggleFinishedMilestones(EMPTY_EXPANSION, finishedTarget)), false, "and they still fold");
	const searched = groupedPage(groups, state({ query: "schema" })).open[0]!;
	assert.equal(areFinishedMilestonesShown(searched, s), true, "the match is inside: unfolded");
	assert.equal(areFinishedMilestonesShown(searched, toggleFinishedMilestones(s, searched)), false);
});

// --- the views keep their anchors and Flat stays as it was ---------------------

test("Flat renders the page as before: same cards, order, filters and 12 per page", () => {
	const list = read("views/WorkflowList.tsx");
	assert.match(list, /const PAGE_SIZE = 12;/);
	const page = fnSource(list, "AllWorkflowsPage");
	assert.match(page, /const pageItems = visible\.slice\(start, start \+ PAGE_SIZE\);/);
	assert.match(
		page,
		/<div className=\{styles\.pageGrid\} data-workflow-list>\s*\{pageItems\.map\(\(workflow\) => \(\s*<WorkflowCard\s*key=\{workflow\.id\}\s*workflow=\{workflow\}\s*selected=\{workflow\.id === selectedId\}\s*onSelect=\{onSelect\}\s*milestoneSize=\{workflow\.milestone \? \(filters\.sizes\.get\(workflow\.milestone\.id\) \?\? null\) : null\}\s*\/>/,
		"the flat grid draws today's card, with its Target line",
	);
	assert.match(page, /\{!isGrouped && total > 0 && \(\s*<div className=\{styles\.pagination\}>/, "pagination in Flat only");
	// The order is filterAndSort's, through the shared filter hook.
	assert.match(list, /filterBySchedule\(filterAndSort\(workflows, query, filter, originFilter, archive, "all", targetFilter\), scheduleFilter\)/);
	assert.match(page, /\{workflows\.length > 0 && isGrouped && \(\s*<KindFilterBar/, "the kind filter is hidden in Flat");
});

test("Grouped: sections, kind filter, whole groups with dimmed members, the planner as a card", () => {
	const groups = read("views/WorkflowGroups.tsx");
	assert.match(groups, /<div ref=\{rootRef\} className=\{styles\.grouped\} data-workflow-list data-workflow-groups>/, "the focus shortcut finds the cards here");
	for (const title of ['>Open<', '>Open single workflows<', 'Finished <span']) assert.ok(groups.includes(title), title);
	assert.match(groups, /\{ value: "all", label: "Everything" \}/);
	assert.match(groups, /\{ value: "single", label: "Single workflows" \}/);
	assert.match(groups, /aria-expanded=\{expanded\}/);
	assert.match(groups, /renderCard\(group\.planner, "target", isDimmed\(match, group\.planner\.workflow\.id\)\)/);
	assert.match(groups, /renderCard\(member, kind, isDimmed\(match, member\.workflow\.id\)\)/);
	assert.match(groups, /showMoreLabel\(page\.finished\.length, finishedShown\)/);

	const list = read("views/WorkflowList.tsx");
	const card = fnSource(list, "WorkflowCard");
	assert.match(card, /data-workflow-card/);
	assert.match(card, /data-dimmed=\{dimmed \? "true" : undefined\}/);
	assert.match(card, /title=\{`\$\{workflow\.name\} · \$\{workflow\.id\}`\}/, "the full name is the tooltip");
	assert.match(card, /\{!member && <TargetChip workflow=\{workflow\} milestoneSize=\{milestoneSize\} \/>\}/, "no Target line inside a group");
	assert.match(read("views/WorkflowList.module.css"), /\.cardDim \{\s*opacity: 0\.45;/);
});

test("the keyboard anchors stay on the right elements in both views", () => {
	const list = read("views/WorkflowList.tsx");
	assert.match(list, /<div className=\{styles\.rail\} data-workflow-list data-workflow-rail ref=\{railRef\}>/);
	assert.match(list, /data-workflow-search/);
	assert.equal((list.match(/\sdata-workflow-list[\s>]/g) ?? []).length, 2, "the rail and the flat grid");
	assert.match(read("views/WorkflowGroups.tsx"), /data-workflow-list data-workflow-groups/);
	const shortcuts = read("hooks/useKeyboardShortcuts.ts");
	for (const anchor of ["[data-workflow-list]", "[data-workflow-card]", "[data-workflow-search]", "[data-workflow-rail]"]) {
		assert.ok(shortcuts.includes(anchor), anchor);
	}
});

// --- after the code review (R1) ---------------------------------------------------

test("a detail answer only counts when it answers the latest request for its Target", () => {
	const details = fnSource(read("hooks/useTargets.ts"), "useGroupTargetDetails");
	assert.match(details, /if \(mounted\.current && asked\.current\.get\(r\.id\) === r\.updatedAt\) onLoadRef\.current\(detail\);/);
});

test("the counts of the rail and of the Grouped page follow their group-aware search", () => {
	const list = read("views/WorkflowList.tsx");
	assert.match(fnSource(list, "useWorkflowFilters"), /countFilterOptions\(workflows, state, groupMatcher\)/);
	assert.match(fnSource(list, "useWorkflowFilters"), /groupSearch \? groupNameMatcher\(workflows\) : undefined/);
	assert.match(fnSource(list, "WorkflowList"), /useWorkflowFilters\(workflows, \{ groupSearch: true \}\)/);
	assert.match(fnSource(list, "AllWorkflowsPage"), /useWorkflowFilters\(workflows, \{ groupSearch: isGrouped \}\)/, "Flat keeps today's counts");
});

test("a poll that moves a group between sections keeps the keyboard focus on it", () => {
	const groups = read("views/WorkflowGroups.tsx");
	assert.match(fnSource(groups, "GroupedWorkflows"), /useKeepFocus\(rootRef\);/);
	const keep = fnSource(groups, "useKeepFocus");
	assert.match(keep, /root\.addEventListener\("focusin", onFocusIn\)/);
	assert.match(keep, /if \(ev\.relatedTarget\) last\.current = null;/, "moving the focus on forgets it");
	assert.match(keep, /document\.addEventListener\("pointerdown", onPointerDown, true\)/, "a click forgets it");
	assert.match(keep, /if \(active && active !== document\.body\) return;/, "only a lost focus is put back");
	assert.match(keep, /findFocusKey\(root, key\)\?\.focus\(\{ preventScroll: true \}\)/);
	assert.match(fnSource(groups, "focusKeyOf"), /data-workflow-id/);
	assert.match(read("views/WorkflowList.tsx"), /data-workflow-card\s+data-workflow-id=\{workflow\.id\}/, "every card names its workflow");
	assert.match(groups, /data-workflow-card\s+data-workflow-id=\{workflow\?\.id\}/, "so does a single finished line");
});

test("a finished line keeps its age on a phone", () => {
	const css = read("views/WorkflowGroups.module.css");
	const phone = css.slice(css.indexOf("@media (max-width: 768px)"));
	assert.match(phone, /\.rowAge \{\s*grid-column: 2;\s*grid-row: 3;/);
	assert.doesNotMatch(phone, /\.rowAge \{\s*display: none;/);
});

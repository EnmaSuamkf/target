/**
 * The Target seen from the workflow (D5): the TargetFact block of the workflow
 * header (its draft rules in views/targetLinkDraft.ts, tested directly, and its
 * four faces at source level), the workflow card's Target line, the card's
 * "i/k" counts, and the New workflow / Clone dialog sending `milestoneId`.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const draft = await import("./ui/src/views/targetLinkDraft.ts");
const { milestoneSizes, targetsOfWorkflows, workflowTargetId } = await import("./ui/src/lib/targets.ts");

const uiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui");
const read = (rel: string): string => fs.readFileSync(path.join(uiRoot, "src", rel), "utf8");

const linked = { targetId: "t1", milestoneId: "m1", order: 2 };
const none = { targetId: "", milestoneId: "", order: null };

test("linkValueOf reads the workflow's link; an unlinked (or older-hub) workflow is the empty link", () => {
	assert.deepEqual(
		draft.linkValueOf({ target: { id: "t1", name: "T" }, milestone: { id: "m1", position: 1, title: "M", status: "ready" }, milestoneOrder: 2 }),
		linked,
	);
	assert.deepEqual(draft.linkValueOf({ target: null, milestone: null, milestoneOrder: null }), none);
	assert.deepEqual(draft.linkValueOf({}), none);
});

test("the poll never wipes an unsaved edit, but an untouched editor follows the server", () => {
	let state = draft.startEditing(draft.initialTargetLinkDraft("w1", linked));
	assert.equal(state.editing, true);
	assert.deepEqual(state.draft, linked);

	// The operator picks another milestone: unsaved.
	state = draft.withMilestone(state, "m2");
	assert.equal(draft.isTargetLinkDirty(state), true);
	assert.deepEqual(state.draft, { targetId: "t1", milestoneId: "m2", order: null }, "a new milestone resets the place");

	// A poll that brings the same link changes nothing (same object).
	assert.equal(draft.reconcileTargetLinkDraft(state, "w1", { ...linked }), state);
	// A poll that brings another link keeps the draft.
	const moved = { targetId: "t1", milestoneId: "m3", order: 1 };
	const afterPoll = draft.reconcileTargetLinkDraft(state, "w1", moved);
	assert.deepEqual(afterPoll.draft, state.draft, "the unsaved choice survives the poll");
	assert.deepEqual(afterPoll.seen, moved);

	// An editor with no edit follows the server.
	const clean = draft.startEditing(draft.initialTargetLinkDraft("w1", linked));
	assert.deepEqual(draft.reconcileTargetLinkDraft(clean, "w1", moved).draft, moved);

	// Another workflow starts afresh, closed.
	const other = draft.reconcileTargetLinkDraft(state, "w2", none);
	assert.equal(other.editing, false);
	assert.deepEqual(other.draft, none);
});

test("picking a Target resets milestone and place; Cancel and Save close the editor", () => {
	let state = draft.startEditing(draft.initialTargetLinkDraft("w1", none));
	state = draft.withTarget(state, "t2");
	assert.deepEqual(state.draft, { targetId: "t2", milestoneId: "", order: null });
	state = draft.withOrder(draft.withMilestone(state, "m9"), 3);
	assert.deepEqual(state.draft, { targetId: "t2", milestoneId: "m9", order: 3 });

	const cancelled = draft.cancelEditing(state);
	assert.equal(cancelled.editing, false);
	assert.deepEqual(cancelled.draft, none, "Cancel drops the choice");

	const saved = draft.markTargetLinkSaved(state, { targetId: "t2", milestoneId: "m9", order: 3 });
	assert.equal(saved.editing, false);
	assert.equal(draft.isTargetLinkDirty(saved), false);
	assert.equal(draft.sameLink(saved.draft, { targetId: "t2", milestoneId: "m9", order: 3 }), true);
});

test("card helpers: milestone sizes, the Target of a workflow, the Targets of a list", () => {
	const m = (id: string) => ({ id, position: 1, title: "M", status: "ready" as const });
	const workflows = [
		{ milestone: m("m1"), target: { id: "t1", name: "Zeta" }, plannerOf: null },
		{ milestone: m("m1"), target: { id: "t1", name: "Zeta" }, plannerOf: null },
		{ milestone: m("m2"), target: { id: "t2", name: "Alpha" }, plannerOf: null },
		{ milestone: null, target: null, plannerOf: { id: "t3", name: "Mid" } },
		{ milestone: null, target: null, plannerOf: null },
	];
	assert.deepEqual([...milestoneSizes(workflows)], [
		["m1", 2],
		["m2", 1],
	]);
	assert.equal(workflowTargetId(workflows[3] ?? {}), "t3", "a planner belongs to the Target it plans");
	assert.equal(workflowTargetId(workflows[4] ?? {}), null);
	assert.deepEqual(
		targetsOfWorkflows(workflows).map((t) => t.name),
		["Alpha", "Mid", "Zeta"],
	);
});

test("TargetFact has the four faces: linked, editing, not linked, planner", () => {
	const fact = read("components/TargetFact.tsx");
	for (const face of ['data-target-fact="linked"', 'data-target-fact="editing"', 'data-target-fact="none"', 'data-target-fact="planner"']) {
		assert.ok(fact.includes(face), face);
	}
	// Linked: Target › M<n> · title links, the milestone status, the counts, sibling chips that open each sibling.
	assert.match(fact, /onClick=\{\(\) => onOpenTarget\(target\.id\)\}/);
	assert.match(fact, /onClick=\{\(\) => onOpenTarget\(target\.id, milestone\.id\)\}/);
	assert.match(fact, /M\{milestone\.position\} · \{milestone\.title\}/);
	assert.match(fact, /<TargetStatusPill status=\{milestone\.status\} \/>/);
	assert.match(fact, /Milestone \{milestone\.position\}/);
	assert.match(fact, / · workflow \$\{position\}/);
	assert.match(fact, /onClick=\{\(\) => onOpenWorkflow\?\.\(w\.id\)\}/);
	assert.match(fact, /\(this one\)/);
	// Editing: Target, Milestone, Position in milestone, Save and Cancel; the RciPanel draft rule.
	for (const label of ["<span className={styles.fieldLabel}>Target</span>", "Milestone</span>", "Position in milestone</span>", "— none —"]) {
		assert.ok(fact.includes(label), label);
	}
	assert.match(fact, /reconcileTargetLinkDraft\(state, workflow\.id, server\)/);
	assert.match(fact, /if \(current !== state\) setState\(current\)/);
	assert.match(fact, /await onSave\(resolved\.milestoneId, resolved\.order \?\? undefined\)/);
	assert.match(fact, /await onSave\(null\)/);
	// Not linked and planner.
	assert.ok(fact.includes("Not in a target."));
	assert.ok(fact.includes("Add to a target"));
	assert.match(fact, /<span>Planner of<\/span>/);
	assert.match(fact, /onClick=\{\(\) => onOpenTarget\(plannerOf\.id\)\}/);
	// Gated, never hidden.
	assert.match(fact, /LINK_PERMISSIONS = \["client\.targets\.manage", "client\.workflows\.manage"\]/);
	assert.match(fact, /disabled=\{busy \|\| !canLink\}/);
});

test("WorkflowDetail shows TargetFact under the facts, and App wires saving and opening the Target", () => {
	const detail = read("views/WorkflowDetail.tsx");
	assert.match(detail, /<\/dl>\s*<TargetFact\s+workflow=\{workflow\}/);
	assert.match(detail, /onSave=\{onSaveTargetLink\}/);
	const app = read("App.tsx");
	assert.match(app, /onSaveTargetLink=\{handleSaveTargetLink\}/);
	assert.match(app, /onOpenTarget=\{openTargetFromWorkflow\}/);
	assert.match(app, /api\.setWorkflowMilestone\(workflowId, milestoneId, order\)/);
	assert.match(app, /setView\("targets"\)/);
	const view = read("views/TargetsView.tsx");
	assert.match(view, /void openTarget\(focus\.targetId, focus\.milestoneId\)/, "the Targets tab opens the asked Target and milestone");
});

test("the workflow card shows the two-line Target chip with i/k, the planner's violet line, and nothing when unlinked", () => {
	const list = read("views/WorkflowList.tsx");
	assert.match(list, /<TargetChip workflow=\{workflow\} milestoneSize=\{milestoneSize\} \/>/);
	assert.match(list, /data-target-chip="linked"/);
	assert.match(list, /data-target-chip="planner"/);
	assert.match(list, /Planner of this target/);
	assert.match(list, /`M\$\{workflow\.milestone\.position\} · \$\{workflow\.milestone\.title\}`/);
	assert.match(list, /`\$\{position\}\/\$\{milestoneSize\}`/);
	assert.match(list, /if \(!workflow\.target \|\| !workflow\.milestone\) return null;/, "an unlinked card is unchanged");
	const css = read("views/WorkflowList.module.css");
	assert.match(css, /\.targetChipPlanner \{[^}]*--recovery-/, "the planner's line is violet");
});

test("New workflow sends milestoneId when a Target is picked; Clone only when 'Add to the same milestone' is ticked", () => {
	const modal = read("views/CreateWorkflowModal.tsx");
	assert.match(modal, /<Field label="Target"/);
	assert.match(modal, /label="Milestone"/);
	assert.match(modal, /if \(targetId !== "" && chosenMilestoneId !== ""\) input\.milestoneId = chosenMilestoneId;/);
	assert.match(modal, /Add to the same milestone/);
	assert.match(modal, /const \[sameMilestone, setSameMilestone\] = useState\(false\)/);
	assert.match(modal, /setSameMilestone\(false\);/, "unchecked again on every open");
	assert.match(modal, /\.\.\.\(sameMilestone && source\.milestone \? \{ milestoneId: source\.milestone\.id \} : \{\}\)/);
	const types = read("api/types.ts");
	assert.equal((types.match(/\tmilestoneId\?: string;/g) ?? []).length >= 2, true, "both inputs carry milestoneId");
});

test("QA fixes: an unlinked card keeps its rows together; Target and Milestone fields line up", () => {
	assert.match(read("views/WorkflowList.module.css"), /\.card \{[^}]*align-content: start;/, "a card in a taller row does not spread its rows");
	assert.match(read("views/CreateWorkflowModal.module.css"), /\.targetRow \{[^}]*align-items: start;/, "the Milestone field is not stretched to the Target field's height");
});

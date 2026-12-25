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
	queuedWakesNote,
	startButtonView,
	stepsLabel,
	targetProgress,
} = await import("./ui/src/lib/targets.ts");
import type { TargetStart, TargetStartBlockReason } from "./ui/src/api/types.ts";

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
	assert.match(types, /target\?: \{ id: string; name: string; paused\?: boolean \} \| null;/, "Workflow carries its target, and whether it is paused");
	assert.match(types, /plannerOf\?: \{ id: string; name: string; paused\?: boolean \} \| null;/, "Workflow carries plannerOf, and whether it is paused");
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

test("the Queued wakes note says the Target is paused under a Target pause, and keeps the planner's text otherwise", () => {
	const pause = { state: "paused" as const, at: "2026-12-24T10:00:00.000Z", running: [], held: [] };
	const targetPaused = "The Target is paused: these go out, in order, when it is resumed.";
	assert.equal(queuedWakesNote({ plannerPaused: false, pause }), targetPaused);
	assert.equal(queuedWakesNote({ plannerPaused: true, pause: { ...pause, state: "pausing" } }), targetPaused, "the Target pause says it, whatever the planner has");
	assert.equal(queuedWakesNote({ plannerPaused: true, pause: null }), "The planner is paused: these go out, in order, when you resume it.");
	assert.equal(queuedWakesNote({ plannerPaused: false, pause: null }), "On their way to the planner.");
	// An older hub sends no `pause` field at all.
	assert.equal(queuedWakesNote({ plannerPaused: false }), "On their way to the planner.");
	assert.equal(queuedWakesNote({ plannerPaused: true }), "The planner is paused: these go out, in order, when you resume it.");
	for (const text of [targetPaused, "The planner is paused: these go out, in order, when you resume it.", "On their way to the planner."]) {
		assert.doesNotMatch(text, /Pause Target|Resume Target|pause target|resume target/, "the copy names no button");
	}
});

test("the detail types the Target pause, and the view uses the note for the Queued wakes block", () => {
	const types = read("api/types.ts");
	const view = read("views/TargetsView.tsx");
	assert.match(types, /pause\?: TargetPause \| null;/, "the detail carries the pause, absent on an older hub");
	assert.match(types, /export interface TargetPause \{/);
	assert.match(view, /queuedWakesNote\(target\)/, "the Queued wakes block says what the wakes wait for");
	assert.doesNotMatch(view, /The planner is paused: these go out/, "the copy lives in lib/targets.ts, with its test");
});

// --- Start Target (hub/target-start.ts; lib/targets.ts startButtonView) ----------

const ALL = { manage: true, execute: true };
const NONE = { manage: false, execute: false };
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
type Input = Parameters<typeof startButtonView>[0];
/** A view input for `start`, with everything else the way a plain, idle, permitted press sees it. */
const input = (start: Input["start"], overrides: Partial<Input> = {}): Input => ({
	start,
	granted: ALL,
	hasPlanner: true,
	requesting: false,
	busy: false,
	...overrides,
});
const blocked = (reason: TargetStartBlockReason, message = `The ${reason} message.`): TargetStart => ({
	state: "blocked",
	reason,
	message,
	at: null,
});

test("no start field, or a null one, shows no Start button and no message", () => {
	for (const start of [undefined, null] as const) {
		const view = startButtonView(input(start));
		assert.equal(view.visible, false, `start ${String(start)}`);
		assert.equal(view.message, null);
		assert.equal(view.alert, null);
	}
});

test("a paused Target shows no Start button and no message: it is blocked with target_paused, and the pause says why", () => {
	const view = startButtonView(input(blocked("target_paused", "The Target is paused: nothing new starts until it is resumed.")));
	assert.equal(view.visible, false, "no Start Target button while the Target is paused");
	assert.equal(view.message, null, "the Queued wakes say that it is paused");
	assert.equal(view.alert, null);
});

test("ready: Start Target is the primary button, enabled, with no message and no alert", () => {
	const view = startButtonView(input({ state: "ready", reason: null, message: "Start Target launches the planner.", at: null }));
	assert.deepEqual(
		{ visible: view.visible, label: view.label, primary: view.primary, busy: view.busy, disabled: view.disabled, title: view.title, message: view.message, alert: view.alert },
		{ visible: true, label: "Start Target", primary: true, busy: false, disabled: false, title: null, message: null, alert: null },
	);
});

test("ready while its own Start request runs: Starting…, spinner, and no second press", () => {
	const view = startButtonView(input({ state: "ready", reason: null, message: "m", at: null }, { requesting: true }));
	assert.equal(view.label, "Starting…");
	assert.equal(view.busy, true);
	assert.equal(view.disabled, true, "the button cannot send another request");
});

test("another write of the view disables Start without saying Starting…", () => {
	const view = startButtonView(input({ state: "ready", reason: null, message: "m", at: null }, { busy: true }));
	assert.equal(view.label, "Start Target", "the label says only what the Start itself is doing");
	assert.equal(view.busy, false, "no spinner for someone else's write");
	assert.equal(view.disabled, true);
});

test("blocked: disabled, its message on the page, and a planner link only where the way out is the planner", () => {
	const onPlanner: TargetStartBlockReason[] = [
		"planner_archived",
		"planner_scheduled",
		"planner_workflow_paused",
		"planner_failed",
		"no_pending_work",
		"nothing_selected",
	];
	for (const reason of onPlanner) {
		const view = startButtonView(input(blocked(reason)));
		assert.equal(view.visible, true, reason);
		assert.equal(view.disabled, true, reason);
		assert.equal(view.primary, false, reason);
		assert.equal(view.message, `The ${reason} message.`, `${reason}: the message is on the page`);
		assert.equal(view.plannerLink, true, `${reason}: the way out is the planner`);
		assert.equal(view.title, null, `${reason}: the message is visible, not only in a tooltip`);
	}
	for (const reason of ["target_archived", "planner_paused"] as const) {
		const view = startButtonView(input(blocked(reason)));
		assert.equal(view.disabled, true, reason);
		assert.equal(view.message, `The ${reason} message.`, `${reason}: its message is shown`);
		assert.equal(view.plannerLink, false, `${reason}: the way out (Unarchive, Resume planner) is on this page`);
	}
	assert.equal(startButtonView(input(blocked("planner_failed"), { hasPlanner: false })).plannerLink, false, "no planner to link to");
});

test("an archived draft Target is blocked with target_archived: the disabled button and its message", () => {
	const view = startButtonView(input(blocked("target_archived", "This Target is archived. Unarchive it to start it.")));
	assert.equal(view.visible, true);
	assert.equal(view.disabled, true);
	assert.equal(view.message, "This Target is archived. Unarchive it to start it.");
});

test("blocked with no_planner: disabled, no message, so the /target hint is not said twice", () => {
	const view = startButtonView(input(blocked("no_planner", "This Target has no planner. Create the planner with /target."), { hasPlanner: false }));
	assert.equal(view.visible, true);
	assert.equal(view.disabled, true);
	assert.equal(view.message, null, "the page already shows the /target hint");
	assert.equal(view.title, "Needs a planner first.");
	assert.equal(view.plannerLink, false);
});

test("starting: Starting…, busy and disabled, whoever started it", () => {
	const view = startButtonView(input({ state: "starting", reason: null, message: "Starting.", at: ago(1000) }));
	assert.equal(view.label, "Starting…");
	assert.equal(view.busy, true);
	assert.equal(view.disabled, true);
	assert.equal(view.primary, false);
	assert.equal(view.alert, null);
});

test("failed: an alert with the hub's message and when it happened, and the button enabled to start again", () => {
	const at = ago(120_000);
	const message = "The last launch did not start (hook unreachable). Start again to launch it.";
	const view = startButtonView(input({ state: "failed", reason: null, message, at }));
	assert.equal(view.disabled, false, "Start can be pressed again");
	assert.equal(view.primary, true);
	assert.equal(view.label, "Start Target");
	assert.deepEqual(view.alert, { tone: "error", text: message, at, when: "2m ago" });
	assert.equal(view.message, null, "the alert carries the message; no second copy");
});

test("unconfirmed: a warning alert with its message and time, and the button enabled", () => {
	const at = ago(30_000);
	const view = startButtonView(input({ state: "unconfirmed", reason: null, message: "The last launch may have reached the broker.", at }));
	assert.equal(view.disabled, false);
	assert.equal(view.alert?.tone, "warn");
	assert.equal(view.alert?.text, "The last launch may have reached the broker.");
	assert.equal(view.alert?.when, "just now");
});

test("without a permission the button is disabled, and its tooltip names the missing one", () => {
	const start: TargetStart = { state: "ready", reason: null, message: "m", at: null };
	assert.equal(startButtonView(input(start, { granted: { manage: false, execute: true } })).title, "Requires client.targets.manage");
	assert.equal(startButtonView(input(start, { granted: { manage: true, execute: false } })).title, "Requires client.workflows.execute");
	const both = startButtonView(input(start, { granted: NONE }));
	assert.equal(both.title, "Requires client.targets.manage and client.workflows.execute");
	for (const granted of [{ manage: false, execute: true }, { manage: true, execute: false }, NONE]) {
		assert.equal(startButtonView(input(start, { granted })).disabled, true);
	}
	assert.equal(startButtonView(input(start)).title, null, "permitted: no tooltip");
});

test("a missing permission keeps the failure alert on the page", () => {
	const view = startButtonView(
		input({ state: "failed", reason: null, message: "The last launch did not start.", at: ago(5000) }, { granted: NONE }),
	);
	assert.equal(view.disabled, true);
	assert.equal(view.alert?.text, "The last launch did not start.", "the state is still shown");
});

const readSource = (rel: string): string => fs.readFileSync(path.join(uiRoot, "src", rel), "utf8");
const allUiSource = (dir = path.join(uiRoot, "src")): string =>
	fs
		.readdirSync(dir, { withFileTypes: true })
		.map((entry) => {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) return allUiSource(full);
			return /\.(tsx?|css)$/.test(entry.name) ? fs.readFileSync(full, "utf8") : "";
		})
		.join("\n");

test("the detail shows Start Target first in the actions, before Pause planner and Resume planner", () => {
	const view = readSource("views/TargetsView.tsx");
	const actions = view.indexOf("className={styles.actions}");
	const start = view.indexOf("data-start-target");
	assert.ok(actions > 0 && start > actions, "the button is in the actions row");
	assert.ok(start < view.indexOf("Pause planner"), "Start Target comes before Pause planner");
	assert.ok(start < view.indexOf("Resume planner"), "and before Resume planner");
	assert.ok(start < view.indexOf("Add milestone"), "and before the other actions");
	assert.ok(view.includes("Pause planner") && view.includes("Resume planner"), "Pause planner and Resume planner are unchanged");
	assert.ok(view.includes("Create the planner with /target"), "the /target hint is still shown");
});

test("the blocker's message is on the page, with a planner link, and the alert names its time", () => {
	const view = readSource("views/TargetsView.tsx");
	assert.match(view, /data-start-message/, "the message is a visible paragraph, not a tooltip");
	assert.match(view, /Open the planner/);
	assert.match(view, /onOpenWorkflow\(target\.planner\.workflowId\)/, "the link opens the planner's workflow");
	assert.match(view, /role="alert" data-start-alert=\{start\.alert\.tone\}/, "the failed or unconfirmed launch is an alert");
	assert.match(view, /<time dateTime=\{start\.alert\.at\}>/, "with the time it happened");
});

test("a refused or unconfirmed start reads the Target at once, and a double press sends one request", () => {
	const view = readSource("views/TargetsView.tsx");
	assert.match(view, /const startInFlight = useRef\(false\);/);
	assert.match(view, /if \(startInFlight\.current\) return;/, "a second press while one runs is dropped before React re-renders");
	assert.match(view, /const result = await startTarget\(target\.id\);/);
	assert.match(view, /err\.status === 409 \|\| err\.status === 502[\s\S]{0,120}await refreshDetail\(target\.id\)/, "409 and 502 re-read the Target now");
	assert.match(view, /disabled=\{start\.disabled\}/);
	assert.match(view, /aria-busy=\{start\.busy \|\| undefined\}/);
});

test("the permissions are the two Start needs, each checked on its own", () => {
	const view = readSource("views/TargetsView.tsx");
	assert.match(view, /const EXECUTE = "client\.workflows\.execute";/);
	assert.match(view, /const canExecute = can\(EXECUTE\);/, "can() answers any id, so each permission is asked for alone");
	assert.match(view, /granted: \{ manage: canManage, execute: canExecute \}/);
	const lib = readSource("lib/targets.ts");
	assert.match(lib, /START_PERMISSIONS = \["client\.targets\.manage", "client\.workflows\.execute"\]/);
	assert.match(lib, /Requires \$\{ids\[0\]\}/, "the tooltip wording is the one usePermissions' requires() uses");
	assert.match(readSource("hooks/usePermissions.ts"), /`Requires \$\{ids\[0\]\}`/);
});

test("the UI client calls POST /api/targets/:id/start with the admin path, and types the start field", () => {
	const client = readSource("api/client.ts");
	assert.match(client, /export function startTarget\(targetId: string\): Promise<StartTargetResult>/);
	assert.match(client, /\$\{targetPath\(targetId\)\}\/start`, \{ method: "POST", admin: true \}/);
	const types = readSource("api/types.ts");
	assert.match(types, /export type TargetStart =/);
	assert.match(types, /start\?: TargetStart \| null;/, "absent on an older hub, so the button is simply not there");
	for (const state of ["ready", "blocked", "starting", "failed", "unconfirmed"]) {
		assert.ok(types.includes(`state: "${state}"`), `the ${state} state is typed`);
	}
});

test("Pause Target and Resume Target are chosen by pauseAction (lib/targetPause.ts), never written in the view", () => {
	// The milestone-2 rule (no button) is replaced: the labels exist, and the hub's pauseAction decides which one shows.
	assert.match(read("lib/targetPause.ts"), /"Pause Target"/);
	assert.match(read("lib/targetPause.ts"), /"Resume Target"/);
	// Comments may name the controls; no string or text of the view does: its labels come from the lib.
	assert.doesNotMatch(read("views/TargetsView.tsx"), /["'`>](Pause|Resume) Target/);
});

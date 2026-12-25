/**
 * The pause controls of a Target's detail (hub/ui/src/views/TargetsView.tsx, hub/ui/src/lib/targetPause.ts): Pause
 * Target and Resume Target next to Start Target, the block that says the state in words, the pill, and the line a
 * paused Target's workflows show (hub/ui/src/components/TargetFact.tsx). The decisions are checked on their own; the
 * wiring is checked in the sources, as the other view tests do.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const {
	PAUSE_PERMISSIONS,
	RESUME_NOTE,
	answerIsShown,
	heldKindLabel,
	pauseBlockView,
	pauseButtonView,
	pausePressRequest,
	pillStatus,
	runningKindLabel,
	workflowPausedLine,
} = await import("./ui/src/lib/targetPause.ts");
const { startButtonView } = await import("./ui/src/lib/targets.ts");
import type { TargetPause, TargetPauseAction } from "./ui/src/api/types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...parts: string[]): string => fs.readFileSync(path.join(here, ...parts), "utf8");

const ALL = { manage: true, execute: true };
const NONE_REQUESTING = { requesting: null, busy: false } as const;

test("the Pause Target button offers the pause when the hub says so, and Resume Target as the primary when it says resume", () => {
	const pause = pauseButtonView({ pauseAction: "pause", granted: ALL, ...NONE_REQUESTING });
	assert.equal(pause.visible, true);
	assert.equal(pause.action, "pause");
	assert.equal(pause.label, "Pause Target");
	assert.equal(pause.primary, false, "Pause Target is not the primary action");
	assert.equal(pause.disabled, false);
	assert.equal(pause.title, null);

	const resume = pauseButtonView({ pauseAction: "resume", granted: ALL, ...NONE_REQUESTING });
	assert.equal(resume.visible, true);
	assert.equal(resume.action, "resume");
	assert.equal(resume.label, "Resume Target");
	assert.equal(resume.primary, true, "Resume Target is the primary button");
});

test("neither button is shown for a null pauseAction, or for a hub that does not send the field: no error, no button", () => {
	for (const pauseAction of [null, undefined] as const) {
		const view = pauseButtonView({ pauseAction, granted: ALL, ...NONE_REQUESTING });
		assert.equal(view.visible, false, `pauseAction ${String(pauseAction)}: no button`);
		assert.equal(view.action, null);
		assert.equal(view.title, null);
	}
});

test("the two controls are never shown together: each pauseAction shows exactly one, or none", () => {
	const expected: [TargetPauseAction | null | undefined, string | null][] = [
		["pause", "Pause Target"],
		["resume", "Resume Target"],
		[null, null],
		[undefined, null],
	];
	for (const [pauseAction, label] of expected) {
		const view = pauseButtonView({ pauseAction, granted: ALL, ...NONE_REQUESTING });
		assert.equal(view.visible, label !== null, `pauseAction ${String(pauseAction)}: shown or not`);
		if (label !== null) assert.equal(view.label, label, `pauseAction ${String(pauseAction)}: its label`);
	}
});

test("a request shows Pausing… or Resuming… until its answer", () => {
	const pausing = pauseButtonView({ pauseAction: "pause", granted: ALL, requesting: "pause", busy: true });
	assert.equal(pausing.label, "Pausing…");
	assert.equal(pausing.busy, true);
	assert.equal(pausing.disabled, false, "the focus stays on it: it is aria-disabled, not disabled");
	const resuming = pauseButtonView({ pauseAction: "resume", granted: ALL, requesting: "resume", busy: true });
	assert.equal(resuming.label, "Resuming…");
	assert.equal(resuming.busy, true);
});

test("the busy label names the request being made, also once the detail that answers it shows the other action", () => {
	// The answer to Pause Target already says `resume` (the Target is paused): the label still says Pausing… while the request runs
	// until the list is read again, and not Resuming….
	const pausing = pauseButtonView({ pauseAction: "resume", granted: ALL, requesting: "pause", busy: true });
	assert.equal(pausing.label, "Pausing…");
	assert.equal(pausing.action, "resume", "the control offers the action the Target now needs");
	assert.equal(pausing.primary, true);
	// And Resume Target, answered by a detail that says `pause`, keeps saying Resuming….
	const resuming = pauseButtonView({ pauseAction: "pause", granted: ALL, requesting: "resume", busy: true });
	assert.equal(resuming.label, "Resuming…");
	assert.equal(resuming.action, "pause");
});

test("another write of the page makes the button wait, without saying Pausing…", () => {
	const view = pauseButtonView({ pauseAction: "pause", granted: ALL, requesting: null, busy: true });
	assert.equal(view.label, "Pause Target");
	assert.equal(view.busy, false);
	assert.equal(view.waiting, true);
});

test("without client.targets.manage or client.workflows.execute the button is disabled, and its tooltip names what is missing", () => {
	assert.deepEqual([...PAUSE_PERMISSIONS], ["client.targets.manage", "client.workflows.execute"], "the same two permissions Start Target needs");
	const noManage = pauseButtonView({ pauseAction: "pause", granted: { manage: false, execute: true }, ...NONE_REQUESTING });
	assert.equal(noManage.disabled, true);
	assert.equal(noManage.title, "Requires client.targets.manage");
	const noExecute = pauseButtonView({ pauseAction: "resume", granted: { manage: true, execute: false }, ...NONE_REQUESTING });
	assert.equal(noExecute.disabled, true);
	assert.equal(noExecute.title, "Requires client.workflows.execute");
	const neither = pauseButtonView({ pauseAction: "pause", granted: { manage: false, execute: false }, ...NONE_REQUESTING });
	assert.equal(neither.title, "Requires client.targets.manage and client.workflows.execute");
	assert.equal(neither.visible, true, "a missing permission disables the button; it is not hidden");
});

test("Start Target keeps its rule beside the pause controls: a paused Target offers no Start button", () => {
	const blocked = startButtonView({
		start: { state: "blocked", reason: "target_paused", message: "paused", at: null },
		granted: ALL,
		hasPlanner: true,
		requesting: false,
		busy: false,
	});
	assert.equal(blocked.visible, false);
	const ready = startButtonView({
		start: { state: "ready", reason: null, message: "ready", at: null },
		granted: ALL,
		hasPlanner: true,
		requesting: false,
		busy: false,
	});
	assert.equal(ready.label, "Start Target");
});

const pausing: TargetPause = {
	state: "pausing",
	at: "2026-12-24T10:00:00.000Z",
	running: [{ workflowId: "wf-run", workflowName: "Long workflow name for the small screen", stepId: "s1", stepNumber: 3, kind: "judge" }],
	held: [],
};

test("the block says pausing with what is still finishing: nothing new starts, and each line names its workflow and step", () => {
	const block = pauseBlockView(pausing);
	assert.ok(block);
	assert.equal(block.heading, "Pausing");
	assert.equal(block.tone, "warn");
	assert.match(block.sentences[0] ?? "", /Nothing new starts\. What is still finishing:/);
	assert.deepEqual(block.lines, [{ workflowId: "wf-run", workflowName: "Long workflow name for the small screen", what: "step 3 · judge" }]);
	assert.equal(block.note, RESUME_NOTE, "it says that Resume does not approve reviews or lift other pauses");
});

test("the block says pausing with nothing still finishing when nothing is in flight", () => {
	const block = pauseBlockView({ ...pausing, running: [] });
	assert.ok(block);
	assert.match(block.sentences[0] ?? "", /nothing is still finishing/);
	assert.deepEqual(block.lines, []);
});

test("the block says paused, since when, and what goes on at the resume: the held work in order, the next step as such", () => {
	const at = new Date(Date.now() - 5 * 60_000).toISOString();
	const block = pauseBlockView({
		state: "paused",
		at,
		running: [],
		held: [
			{ workflowId: "wf-a", workflowName: "Planner", stepId: null, stepNumber: null, kind: "exec", at },
			{ workflowId: "wf-b", workflowName: "Build", stepId: "s2", stepNumber: 2, kind: "judge", at },
			{ workflowId: "wf-c", workflowName: "Retry", stepId: "s3", stepNumber: 4, kind: "timeout_retry", at },
		],
	});
	assert.ok(block);
	assert.equal(block.heading, "Paused");
	assert.match(block.sentences[0] ?? "", /^Paused 5m ago\./, "since when");
	assert.match(block.sentences[0] ?? "", /When it is resumed, the held work goes on, in order:/);
	assert.deepEqual(
		block.lines.map((line) => line.what),
		["next step", "step 2 · judge", "step 4 · retry after a timeout"],
	);
	assert.equal(block.lines[0]?.workflowName, "Planner");
	assert.equal(block.note, RESUME_NOTE);
});

test("a paused Target with nothing held says so", () => {
	const block = pauseBlockView({ state: "paused", at: new Date().toISOString(), running: [], held: [] });
	assert.ok(block);
	assert.ok(block.sentences.includes("Nothing is held."));
});

test("the block says resuming, with what is left and the message when it waits, and no note about Resume", () => {
	const held: TargetPause["held"] = [{ workflowId: "wf-a", workflowName: "Planner", stepId: null, stepNumber: null, kind: "exec", at: "2026-12-24T10:00:00.000Z" }];
	const waiting = pauseBlockView({ state: "resuming", at: "2026-12-24T10:00:00.000Z", running: [], held, message: "the broker does not answer" });
	assert.ok(waiting);
	assert.equal(waiting.heading, "Resuming");
	assert.equal(waiting.tone, "info");
	assert.ok(waiting.sentences.includes("the broker does not answer"), "the message says why it waits");
	assert.deepEqual(waiting.lines.map((line) => line.what), ["next step"]);
	assert.equal(waiting.note, null);
	const running = pauseBlockView({ state: "resuming", at: "2026-12-24T10:00:00.000Z", running: [], held, message: null });
	assert.ok(running);
	assert.equal(running.sentences.length, 1, "no message sentence without a message");
});

test("the block is absent for a Target that is not paused, and an older hub's entries without a step number still read", () => {
	assert.equal(pauseBlockView(null), null);
	assert.equal(pauseBlockView(undefined), null);
	const old = pauseBlockView({
		state: "paused",
		at: "2026-12-24T10:00:00.000Z",
		running: [],
		held: [{ workflowId: "wf", workflowName: "Old", stepId: "s", kind: "judge", at: "2026-12-24T10:00:00.000Z" }],
	});
	assert.ok(old);
	assert.deepEqual(old.lines.map((line) => line.what), ["judge"]);
});

test("each kind of operation is named in words", () => {
	assert.equal(runningKindLabel("step"), "run");
	assert.equal(runningKindLabel("judge"), "judge");
	assert.equal(runningKindLabel("pipeline"), "pipeline");
	assert.equal(runningKindLabel("branch"), "agent");
	assert.equal(runningKindLabel("recovery"), "recovery");
	assert.equal(heldKindLabel("exec", 3), "step 3 · run");
	assert.equal(heldKindLabel("exec", null), "next step");
	assert.equal(heldKindLabel("retry", 2), "step 2 · retry");
	assert.equal(heldKindLabel("branch", 5), "step 5 · agent");
	assert.equal(heldKindLabel("recovery", null), "recovery");
	assert.equal(heldKindLabel("pipeline", 1), "step 1 · pipeline retry");
});

test("the pill says Pausing or Paused while the pause says so, else the status", () => {
	assert.equal(pillStatus("active", pausing), "pausing");
	assert.equal(pillStatus("active", { ...pausing, state: "paused" }), "paused");
	assert.equal(pillStatus("active", { ...pausing, state: "resuming", held: [] }), "active", "a resuming Target shows its status");
	assert.equal(pillStatus("achieved", null), "achieved");
	assert.equal(pillStatus("paused", undefined), "paused", "a planner-only pause keeps its display status");
});

test("a workflow of a paused Target has one line that says nothing new starts there until the Target is resumed", () => {
	const line = workflowPausedLine(true);
	assert.ok(line);
	assert.match(line, /nothing new starts here until the Target is resumed/);
	assert.equal(workflowPausedLine(false), null);
	assert.equal(workflowPausedLine(undefined), null, "an older hub sends no flag: no line");
});

test("a press sends one request: a second press, before the page re-renders, sends nothing", () => {
	const inFlight = new Set<string>();
	const control = pauseButtonView({ pauseAction: "pause", granted: ALL, ...NONE_REQUESTING });
	assert.equal(pausePressRequest(control, inFlight, "t1"), "pause", "the first press sends the pause");
	inFlight.add("t1"); // the view marks the request before its first await
	assert.equal(pausePressRequest(control, inFlight, "t1"), null, "a second press while the request is in flight sends nothing");
	assert.equal(pausePressRequest(control, inFlight, "t2"), "pause", "another Target's request does not block this Target");
	inFlight.delete("t1"); // the answer, or the error, ends the request
	assert.equal(pausePressRequest(control, inFlight, "t1"), "pause", "after the answer a press sends again");
});

test("the press sends the resume when the control offers Resume Target, and nothing when no control is shown", () => {
	const resume = pauseButtonView({ pauseAction: "resume", granted: ALL, ...NONE_REQUESTING });
	assert.equal(pausePressRequest(resume, new Set(), "t1"), "resume");
	for (const pauseAction of [null, undefined]) {
		const none = pauseButtonView({ pauseAction, granted: ALL, ...NONE_REQUESTING });
		assert.equal(pausePressRequest(none, new Set(), "t1"), null, `pauseAction ${pauseAction} shows no control, so no press sends`);
	}
});

test("a press sends nothing while its request is shown, while another write of the page runs, or without a permission", () => {
	const shown = pauseButtonView({ pauseAction: "pause", granted: ALL, requesting: "pause", busy: true });
	assert.equal(pausePressRequest(shown, new Set(), "t1"), null, "a request that is shown takes no second press");
	const waiting = pauseButtonView({ pauseAction: "pause", granted: ALL, requesting: null, busy: true });
	assert.equal(pausePressRequest(waiting, new Set(), "t1"), null, "a button that waits for another write is aria-disabled: no press");
	const noManage = pauseButtonView({ pauseAction: "pause", granted: { manage: false, execute: true }, ...NONE_REQUESTING });
	assert.equal(pausePressRequest(noManage, new Set(), "t1"), null, "disabled without the permission: no press");
	const noExecute = pauseButtonView({ pauseAction: "resume", granted: { manage: true, execute: false }, ...NONE_REQUESTING });
	assert.equal(pausePressRequest(noExecute, new Set(), "t1"), null, "disabled without the permission: no press");
});

test("an answer or an error for another Target is not shown: only the Target the page still shows takes it", () => {
	assert.equal(answerIsShown("t1", "t1"), true, "the page still shows the Target that was pressed");
	assert.equal(answerIsShown("t2", "t1"), false, "the operator moved to another Target: the answer is not shown there");
	assert.equal(answerIsShown(null, "t1"), false, "no Target is shown: nothing is shown");
});

test("the wiring: the view uses these decisions, and sends one request per press to the routes", () => {
	const view = read("ui", "src", "views", "TargetsView.tsx");
	assert.match(view, /pauseButtonView\(\{/, "the control is decided by pauseButtonView");
	assert.match(view, /pauseBlockView\(target\.pause\)/, "the block is decided by pauseBlockView");
	assert.match(view, /pillStatus\(target\.displayStatus, target\.pause\)/, "the pill is decided by pillStatus");
	assert.match(view, /onClick=\{\(\) => onPauseControl\(pauseControl\)\}/, "the press hands the control to the handler, which decides");
	assert.match(view, /const action = pausePressRequest\(control, pauseInFlight\.current, target\.id\);/, "whether a press sends is decided by pausePressRequest");
	assert.match(view, /pauseInFlight\.current\.add\(target\.id\)/, "the request is marked in flight before its first await");
	assert.match(view, /if \(answerIsShown\(selectedRef\.current, target\.id\)\) setDetail\(result\.target\);/, "an answer for another Target is not shown");
	assert.match(view, /if \(answerIsShown\(selectedRef\.current, target\.id\)\) \{/, "an error for another Target is not shown");
	assert.match(view, /await refreshDetail\(target\.id\);/, "after an error the detail is read again");
	assert.match(view, /aria-disabled=\{pauseControl\.busy \|\| pauseControl\.waiting \|\| undefined\}/, "a request keeps the focus: aria-disabled, not disabled");
	assert.match(view, /aria-label=\{`Pause: \$\{pauseBlock\.heading\}`\}/, "the block has a name for screen readers");
	assert.match(view, /Pause planner/, "Pause planner keeps its label");
	assert.match(view, /Resume planner/, "Resume planner keeps its label");
	const client = read("ui", "src", "api", "client.ts");
	assert.match(client, /\/pause`, \{ method: "POST", admin: true \}/, "POST …/pause");
	assert.match(client, /\/resume`, \{ method: "POST", admin: true \}/, "POST …/resume");
});

test("the workflow page's line sits in the linked face and the planner face, with a link to the Target", () => {
	const fact = read("ui", "src", "components", "TargetFact.tsx");
	const occurrences = fact.match(/workflowPausedLine\(/g) ?? [];
	assert.equal(occurrences.length, 3, "the import and one use in each face");
	assert.match(fact, /data-target-paused/);
	assert.match(fact, /onOpenTarget\(target\.id\)/, "the linked face links to its Target");
	assert.match(fact, /onOpenTarget\(plannerOf\.id\)/, "the planner face links to its Target");
});

test("the decisions carry no `any`", () => {
	const lib = read("ui", "src", "lib", "targetPause.ts");
	assert.doesNotMatch(lib, /\bany\b/, "targetPause.ts has no any");
	const types = read("ui", "src", "api", "types.ts");
	const pauseTypes = types.slice(types.indexOf("One piece of work launched before a Target pause"), types.indexOf("/** POST/PATCH /api/targets body"));
	assert.doesNotMatch(pauseTypes, /\bany\b/, "the pause types have no any");
	assert.equal(RESUME_NOTE.length > 0, true);
});

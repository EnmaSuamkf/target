/**
 * Pure helpers behind the pause controls of a Target's detail (views/TargetsView.tsx): the Pause Target or Resume
 * Target button, the block that says the state in words, the pill, and the line a paused Target's workflows show
 * (hub/target-pause.ts, docs/targets.md "Pausing a Target" and "Resuming a Target"). Free of React, so the view and
 * the tests (hub/ui-target-pause.test.ts) decide the same thing.
 */
import type { TargetDisplayStatus, TargetPause, TargetPauseAction, TargetPauseHeld, TargetPauseRunning } from "../api/types.ts";
import { relativeTime } from "./format.ts";
import { requiresTitle, START_PERMISSIONS } from "./targets.ts";

/** The permissions the pause and the resume routes need: both (requireAllPermissions), as Start Target does. */
export const PAUSE_PERMISSIONS = START_PERMISSIONS;

const PAUSE_LABEL = "Pause Target";
const RESUME_LABEL = "Resume Target";
const PAUSING_LABEL = "Pausing…";
const RESUMING_LABEL = "Resuming…";

/** The sentence a workflow of a paused Target shows: nothing new starts there until the Target is resumed. */
const WORKFLOW_PAUSED_SENTENCE = "Paused: nothing new starts here until the Target is resumed.";

/** What Resume does not do, said while the Target is pausing or paused. */
export const RESUME_NOTE = "Resume does not approve reviews or lift other pauses.";

export interface PauseButtonInput {
	/** The detail's `pauseAction`: undefined on a hub that predates the control, null when it does not apply. */
	pauseAction: TargetPauseAction | null | undefined;
	/** Whether the operator holds each of PAUSE_PERMISSIONS. */
	granted: { manage: boolean; execute: boolean };
	/** The request this Target's control is making now (its label says Pausing… or Resuming… until the answer). */
	requesting: TargetPauseAction | null;
	/** Another write of the view is running: the press waits for it. */
	busy: boolean;
}

export interface PauseButtonView {
	/** False: no button (the hub sent no `pauseAction`, or it is null). Never both controls at once. */
	visible: boolean;
	/** The request a press sends: `pause` or `resume`; null when there is no button. */
	action: TargetPauseAction | null;
	label: string;
	/** The filled button: Resume Target is the one action a paused Target needs. */
	primary: boolean;
	/** A request is running: the label says Pausing… or Resuming…, and a press sends nothing. */
	busy: boolean;
	/** Another write runs: the button waits (it stays focusable, so the keyboard keeps its place). */
	waiting: boolean;
	/** Without a permission the button cannot be pressed. */
	disabled: boolean;
	/** The tooltip: the missing permission, named; null when all are held. */
	title: string | null;
}

/**
 * What the Pause Target / Resume Target button shows for a Target's `pauseAction`. `pause` offers Pause Target,
 * `resume` offers Resume Target as the primary button; null, or no field, offers neither. A press sends one request;
 * a missing permission disables the button and names it.
 */
export function pauseButtonView(input: PauseButtonInput): PauseButtonView {
	const action = input.pauseAction === "pause" || input.pauseAction === "resume" ? input.pauseAction : null;
	if (action === null) {
		return { visible: false, action: null, label: PAUSE_LABEL, primary: false, busy: false, waiting: false, disabled: true, title: null };
	}
	const missing: string[] = [];
	if (!input.granted.manage) missing.push(PAUSE_PERMISSIONS[0]);
	if (!input.granted.execute) missing.push(PAUSE_PERMISSIONS[1]);
	const busy = input.requesting !== null;
	// While a request runs, the label names that request: the detail that answers it already carries the other action.
	const label = busy ? (input.requesting === "pause" ? PAUSING_LABEL : RESUMING_LABEL) : action === "pause" ? PAUSE_LABEL : RESUME_LABEL;
	return {
		visible: true,
		action,
		label,
		primary: action === "resume",
		busy,
		waiting: input.busy && !busy,
		disabled: missing.length > 0,
		title: missing.length > 0 ? requiresTitle(missing, "and") : null,
	};
}

/**
 * The request a press of the Pause Target / Resume Target control sends, or null when the press sends nothing: there is
 * no control, a permission is missing, a request is shown (busy), another write of the page runs (waiting), or this
 * Target's own request is still in flight. `inFlight` holds the Targets whose request has no answer yet: a second press
 * comes before the page re-renders, so the set decides, not the render.
 */
export function pausePressRequest(control: PauseButtonView, inFlight: ReadonlySet<string>, targetId: string): TargetPauseAction | null {
	if (!control.visible || control.action === null) return null;
	if (control.disabled || control.busy || control.waiting) return null;
	if (inFlight.has(targetId)) return null;
	return control.action;
}

/**
 * Whether the answer to a request (or its error) for `targetId` is shown: only while the page still shows that Target.
 * An answer that arrives after the operator moved to another Target changes nothing on the page.
 */
export function answerIsShown(selectedId: string | null, targetId: string): boolean {
	return selectedId === targetId;
}

/** What a line of the state block says the operation is: its step's place, and its kind in words. */
function describeOperation(stepNumber: number | null | undefined, kind: string): string {
	return stepNumber === null || stepNumber === undefined ? kind : `step ${stepNumber} · ${kind}`;
}

/** The words of a running operation's kind. */
export function runningKindLabel(kind: TargetPauseRunning["kind"]): string {
	switch (kind) {
		case "step":
			return "run";
		case "judge":
			return "judge";
		case "pipeline":
			return "pipeline";
		case "branch":
			return "agent";
		case "recovery":
			return "recovery";
	}
}

/** The words of a held operation's kind; the engine's turn (no step) is the next step. */
export function heldKindLabel(kind: TargetPauseHeld["kind"], stepNumber: number | null | undefined): string {
	if (kind === "exec" && (stepNumber === null || stepNumber === undefined)) return "next step";
	switch (kind) {
		case "exec":
			return describeOperation(stepNumber, "run");
		case "judge":
			return describeOperation(stepNumber, "judge");
		case "retry":
			return describeOperation(stepNumber, "retry");
		case "timeout_retry":
			return describeOperation(stepNumber, "retry after a timeout");
		case "branch":
			return describeOperation(stepNumber, "agent");
		case "recovery":
			return describeOperation(stepNumber, "recovery");
		case "pipeline":
			return describeOperation(stepNumber, "pipeline retry");
	}
}

export interface PauseBlockLine {
	workflowId: string;
	workflowName: string;
	/** "step 3 · judge", or "next step". */
	what: string;
}

export interface PauseBlockView {
	tone: "info" | "warn";
	heading: string;
	/** The state in words, one sentence per entry. */
	sentences: string[];
	/** Each workflow with what is in flight, held or left, in order. */
	lines: PauseBlockLine[];
	/** What Resume does not do; null when the block does not say it. */
	note: string | null;
}

/**
 * The block under the actions that says the Target's pause in words. `pausing`: nothing new starts, and what is
 * still finishing; `paused`: since when, and what goes on when it is resumed; `resuming`: what is left to launch,
 * and the message when it waits. Null when the Target is not paused (or the hub sends no `pause`).
 */
export function pauseBlockView(pause: TargetPause | null | undefined): PauseBlockView | null {
	if (!pause) return null;
	const running = pause.running ?? [];
	const held = pause.held ?? [];
	const lines = (entries: { workflowId: string; workflowName: string }[], what: (i: number) => string): PauseBlockLine[] =>
		entries.map((entry, i) => ({ workflowId: entry.workflowId, workflowName: entry.workflowName, what: what(i) }));
	if (pause.state === "pausing") {
		return {
			tone: "warn",
			heading: "Pausing",
			sentences: [running.length > 0 ? "Nothing new starts. What is still finishing:" : "Nothing new starts, and nothing is still finishing."],
			lines: lines(running, (i) => describeOperation(running[i]?.stepNumber, runningKindLabel(running[i]?.kind ?? "step"))),
			note: RESUME_NOTE,
		};
	}
	if (pause.state === "paused") {
		return {
			tone: "warn",
			heading: "Paused",
			sentences: [
				`Paused ${relativeTime(pause.at)}. When it is resumed, the held work goes on, in order:`,
				...(held.length === 0 ? ["Nothing is held."] : []),
			],
			lines: lines(held, (i) => heldKindLabel(held[i]?.kind ?? "exec", held[i]?.stepNumber)),
			note: RESUME_NOTE,
		};
	}
	const message = typeof pause.message === "string" && pause.message !== "" ? pause.message : null;
	return {
		tone: "info",
		heading: "Resuming",
		sentences: [held.length > 0 ? "What is left to launch, in order:" : "Nothing is left to launch.", ...(message ? [message] : [])],
		lines: lines(held, (i) => heldKindLabel(held[i]?.kind ?? "exec", held[i]?.stepNumber)),
		note: null,
	};
}

/**
 * The pill of a Target: `Pausing` or `Paused` while its pause says so, else the display status (a resuming Target
 * shows its status, as its pause has ended).
 */
export function pillStatus(displayStatus: TargetDisplayStatus, pause: TargetPause | null | undefined): TargetDisplayStatus | "pausing" {
	if (pause?.state === "pausing") return "pausing";
	if (pause?.state === "paused") return "paused";
	return displayStatus;
}

/**
 * The one line a workflow of a paused Target shows (its linked workflow, or the planner of the Target): nothing new
 * starts there until the Target is resumed. Null when the Target is not paused, or the hub sends no flag.
 */
export function workflowPausedLine(paused: boolean | undefined): string | null {
	return paused ? WORKFLOW_PAUSED_SENTENCE : null;
}

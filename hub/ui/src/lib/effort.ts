/**
 * The Effort picker: how much an agent reasons, chosen beside every model picker
 * (contract rows E3 and E4).
 *
 * The levels are never written here. They come from `efforts` in
 * GET /api/runners, one ordered list per agent, which the hub always sends
 * (with or without `?models=1`). That answer also says whether there is
 * anything to show at all:
 *
 *  - an agent with levels gets a picker: "CLI default" (or, for a standalone
 *    step, what it inherits) and then the agent's levels;
 *  - an agent with an empty list (Cursor, free-code) takes its effort inside the
 *    model id, so there is no picker but one line that says so, with an example
 *    and where to add such an id;
 *  - an older hub sends no `efforts` and no effort fields: no picker, no error,
 *    and no effort field in anything the UI sends. It would not know the field.
 *
 * Pure functions over plain data, so the hub's node:test suite can load them
 * without a DOM (hub/ui-agent-effort.test.ts).
 */
import type { RunnerAvailability, Workflow } from "../api/types.ts";
import { runnerLabel } from "./standalone.ts";

/** The first option of a workflow's (or a recovery's) Effort picker: no flag, the agent's CLI decides. */
export const CLI_DEFAULT_EFFORT = "CLI default";

/** The Cursor model id the explanation shows: Cursor takes the effort inside the id. */
export const CURSOR_EFFORT_EXAMPLE = "claude-opus-4-8[effort=high]";

/**
 * The example for an agent whose effort form changes from model to model
 * (free-code): the shape the bridge's own `awb add` suggests, with the id left
 * to fill in.
 */
export const GENERIC_EFFORT_MODEL_EXAMPLE = "<model-id>[effort=high]";

type RunnerEfforts = Pick<RunnerAvailability, "id" | "efforts">;

/** Whether the hub sent `efforts` at all. An older hub does not, and then nothing about effort is shown or sent. */
export function hubHasEfforts(runners: readonly RunnerEfforts[] | null | undefined): boolean {
	return !!runners && runners.some((runner) => Array.isArray(runner.efforts));
}

/**
 * The levels the hub returned for `runner`, in its order. Null when it returned
 * none (an older hub, or the answer has not landed yet) or the agent is unknown.
 * An empty list is an answer: that agent takes no level (Cursor, free-code).
 */
export function effortLevels(runners: readonly RunnerEfforts[] | null | undefined, runner: string | null | undefined): string[] | null {
	if (!runners || !runner) return null;
	const entry = runners.find((candidate) => candidate.id === runner);
	return entry && Array.isArray(entry.efforts) ? entry.efforts : null;
}

/** What sits beside a model picker for one agent. */
export type EffortControl =
	/** Nothing at all: the hub sends no levels (older hub), or has not answered yet. */
	| { kind: "none" }
	/** No picker: one line saying that this agent's effort goes in the model id. */
	| { kind: "explain"; text: string }
	/** A picker with these levels, after its first option. */
	| { kind: "picker"; levels: string[] };

/** The control for an agent whose levels are `levels` (see `effortLevels`). */
export function effortControl(levels: string[] | null, runner: string | null | undefined): EffortControl {
	if (levels === null) return { kind: "none" };
	if (levels.length === 0) return { kind: "explain", text: effortInModelIdText(runner) };
	return { kind: "picker", levels };
}

/** Why there is no picker for an agent without levels, with an example and where to add such an id. */
export function effortInModelIdText(runner: string | null | undefined): string {
	const where = "Add such an id as a custom model in Settings > Agent models, then pick it as the model.";
	if (runner === "cursor") {
		return `${runnerLabel(runner)} takes the effort inside the model id, for example ${CURSOR_EFFORT_EXAMPLE}. ${where}`;
	}
	return `${runnerLabel(runner)} takes the effort inside the model id, in the form each model expects, for example ${GENERIC_EFFORT_MODEL_EXAMPLE}. ${where}`;
}

/** A picker's value for a stored effort: "" is the first option (CLI default, or inherited). */
export function effortValue(stored: string | null | undefined): string {
	return stored ?? "";
}

/**
 * The level after the agent changed: kept when the new agent has it, otherwise
 * cleared (""). A level belongs to an agent (Copilot has `minimal`, Claude does
 * not, Cursor has none at all).
 */
export function effortForAgent(effort: string, levels: string[] | null): string {
	return effort !== "" && levels !== null && levels.includes(effort) ? effort : "";
}

/** The options of a picker: its levels, plus a stored level the agent no longer lists, so the picker never shows a value it does not hold. */
export function effortOptions(levels: string[], stored: string): string[] {
	return stored !== "" && !levels.includes(stored) ? [stored, ...levels] : levels;
}

// --- the workflow page -------------------------------------------------------

/** Whether the hub returned the workflow's effort. An older hub does not: no picker. */
export function workflowHasEffort(workflow: Pick<Workflow, "effort">): boolean {
	return workflow.effort !== undefined;
}

/** Whether the hub returned Failure recovery's effort. An older hub does not: no picker. */
export function workflowHasRecoveryEffort(workflow: Pick<Workflow, "recoveryEffort">): boolean {
	return workflow.recoveryEffort !== undefined;
}

// --- the create and clone dialog ----------------------------------------------

/** The `effort` of a create body: only a level the picker offered. Nothing for an older hub or the CLI default. */
export function createEffortField(effort: string, control: EffortControl): { effort?: string } {
	return control.kind === "picker" && effort !== "" && control.levels.includes(effort) ? { effort } : {};
}

/** The level a clone's Effort picker starts on: the source's, while the clone runs the source's agent. */
export function seedEffort(source: Pick<Workflow, "harness" | "effort"> | null | undefined, runner: string): string {
	return source && source.harness === runner ? effortValue(source.effort) : "";
}

/**
 * The `effort` of a clone body. To that route an absent key inherits the
 * source's level (while the agent is the same) and "" is the CLI default. So:
 * nothing for an older hub (the source has no `effort`) or when there is no
 * picker; nothing while the choice is still the source's own on its own agent;
 * otherwise what was chosen, "" included, so a level that was CLEARED stays
 * cleared.
 */
export function cloneEffortField(
	effort: string,
	control: EffortControl,
	source: Pick<Workflow, "harness" | "effort">,
	runner: string,
): { effort?: string } {
	if (source.effort === undefined || control.kind !== "picker") return {};
	if (source.harness === runner && effort === effortValue(source.effort)) return {};
	return { effort: control.levels.includes(effort) ? effort : "" };
}

// --- the Target page ---------------------------------------------------------

/** The planner's agent fact on the Target page: its agent, its model and its effort, the ones it has. */
export function plannerAgentLine(workflow: Pick<Workflow, "harness" | "model" | "effort"> | null): string {
	if (!workflow) return "—";
	const effort = workflow.effort ? `${workflow.effort} effort` : null;
	return [workflow.harness, workflow.model, effort].filter((part): part is string => Boolean(part)).join(" · ") || "—";
}

/**
 * Reasoning effort: how much an agent reasons, chosen per workflow (its hook),
 * per Failure recovery and per standalone step (contract rows E3 and E4).
 *
 * This module is the hub's one table of levels and the one place that decides
 * whether a level is valid for an agent, with the message the API shows when it
 * is not. The bridge (agent-webhook-bridge, `EFFORT_LEVELS` in broker/config.ts)
 * and target-server hold the same table: the bridge turns a level into each
 * CLI's own flag and drops any value outside it, so a level this table refuses
 * could never reach a command line anyway.
 *
 * Null (or empty) is never a level: it means "no effort flag", i.e. the CLI's
 * own default, for a workflow and for its Failure recovery, and "inherited" for
 * a standalone step (standalone.ts decides what that inherits).
 *
 * Cursor and free-code have no levels. Their CLIs take the effort inside the
 * model id (Cursor: `claude-opus-4-8[effort=high]`), and the parameter's name
 * changes from model to model, so the operator adds such an id as a custom
 * model instead.
 */

/** The agents the hub knows the levels of; the same ids as `PUBLISHABLE_RUNNERS` (awb.ts). */
export type EffortRunner = "claude" | "free-code" | "cursor" | "copilot" | "codex";

/**
 * Each agent's levels, in the order its CLI lists them (lowest first). Row E4 of
 * the contract: never reorder or rename one without the bridge and target-server.
 */
export const EFFORT_LEVELS: Readonly<Record<EffortRunner, readonly string[]>> = Object.freeze({
	claude: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
	codex: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
	copilot: Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
	cursor: Object.freeze([]),
	"free-code": Object.freeze([]),
});

/** The example of a Cursor model id that carries its effort, shown wherever the hub explains it. */
export const CURSOR_EFFORT_MODEL_EXAMPLE = "claude-opus-4-8[effort=high]";

/**
 * The levels of `runner`, ordered. An agent the hub does not know (or a hook
 * that is not on this machine, whose runner is null) has none.
 */
export function runnerEfforts(runner: string | null | undefined): readonly string[] {
	return runner && Object.hasOwn(EFFORT_LEVELS, runner) ? EFFORT_LEVELS[runner as EffortRunner] : [];
}

/** `GET /api/runners`' `efforts` for every agent: a copy, so a caller cannot change the table. */
export function effortsByRunner(): Record<EffortRunner, string[]> {
	return Object.fromEntries(Object.entries(EFFORT_LEVELS).map(([runner, levels]) => [runner, [...levels]])) as Record<
		EffortRunner,
		string[]
	>;
}

/**
 * A stored or received effort, normalised: a trimmed string, or null for
 * absent, null and empty (the CLI default / inherited). Anything that is not a
 * string reads as null too; the routes refuse such a value before they get
 * here (see `effortTypeProblem`).
 */
export function normalizeEffort(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed === "" ? null : trimmed;
}

/** Why `raw` cannot be an effort at all (not a string, not null), or null when it can. */
export function effortTypeProblem(raw: unknown, field = "effort"): string | null {
	if (raw === undefined || raw === null || typeof raw === "string") return null;
	return `invalid ${field} (expected a level string, or null/empty for ${field === "standaloneEffort" ? "the inherited one" : "the CLI default"})`;
}

/**
 * Why an agent without levels refuses every effort: the effort goes in the
 * model id, with an example and where to add such an id.
 */
function modelIdHint(runner: string): string {
	const example =
		runner === "cursor"
			? `for example ${CURSOR_EFFORT_MODEL_EXAMPLE}`
			: "in the form the model expects, for example <model-id>[effort=high] (check the exact form with your free-code install)";
	return `${runner} has no effort levels: its effort goes in the model id, ${example}. Add such an id as a custom model in Settings > Agent models and pick it as the model.`;
}

/**
 * Why `effort` is not a level `runner` can run with, or null when it is (or when
 * there is no effort to check: null and empty are always valid). `field` names
 * the setting in the message (`effort`, `recoveryEffort`, `standaloneEffort`).
 *
 * The message names the allowed levels; for an agent without levels (Cursor,
 * free-code) it says that the effort goes in the model id.
 */
export function effortProblem(runner: string | null | undefined, effort: unknown, field = "effort"): string | null {
	const typeProblem = effortTypeProblem(effort, field);
	if (typeProblem) return typeProblem;
	const level = normalizeEffort(effort);
	if (level === null) return null;
	const levels = runnerEfforts(runner);
	if (levels.length === 0) {
		if (runner === "cursor" || runner === "free-code") return `invalid ${field}: ${modelIdHint(runner)}`;
		return `invalid ${field}: the agent ${runner ? `'${runner}'` : "of this workflow"} has no effort levels`;
	}
	if (!levels.includes(level)) {
		return `invalid ${field} ${JSON.stringify(level)} for ${runner} (allowed: ${levels.join(", ")})`;
	}
	return null;
}

/** Whether `effort` is one of `runner`'s levels (null and empty are not levels). */
export function isEffortOf(runner: string | null | undefined, effort: unknown): boolean {
	const level = normalizeEffort(effort);
	return level !== null && runnerEfforts(runner).includes(level);
}

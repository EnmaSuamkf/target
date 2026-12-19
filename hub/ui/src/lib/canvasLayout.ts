/**
 * The geometry behind the workflow canvas — where every card, judge circle and
 * arrow goes, and what state each of them is in.
 *
 * The step list answers "what is in this workflow" one row at a time; it does
 * not answer "what runs after what, and what has to pass before it does". A
 * workflow IS a graph — steps in sequence, a judge hanging off the ones with
 * acceptance criteria, a retry loop back into the step the judge rejected — and
 * a stack of cards can only imply that with its ordering. The canvas draws it.
 *
 * The canvas is a READ of the workflow, never an edit of it: nothing here
 * produces a mutation, and every node carries the id of the step it stands for
 * so a click can send the operator to that step's row, which is where editing
 * lives. That split is deliberate — one place to change a workflow, one place
 * to see its shape.
 *
 * Layout is a vertical spine with side branches:
 *
 *                  ┌──────────────┐
 *                  │  ctx         │        the conversation context, when there is one
 *                  └──────┬───────┘
 *     ┌────────┐   ┌──────▼───────┐        ╭───────╮
 *     │subagent│──▶│  1  step     │───────▶│ judge │   ─┐  a step with acceptance criteria
 *     └────────┘   └──────┬───────┘        ╰───────╯    │  is judged before the run moves on
 *                         │  ◀─────────────────────────┘   (dashed = the retry it can force)
 *                  ┌──────▼───────┐
 *                  │  2  step     │        no box on the left: this one runs inline
 *                  └──────┬───────┘
 *                  ┌──────▼───────┐ ✓     ┌──────────┐
 *                  │  3  command  │──────▶│ agent ✓  │   a command step's branch agents:
 *                  │   pipeline   │ ✗     ├──────────┤   one runs when the pipeline passes,
 *                  │              │──────▶│ agent ✗  │   the other when it fails, before
 *                  └──────────────┘ ◀ ─ ─ └──────────┘   the retry (dashed) re-runs it
 *                  ┌ ─ ─ ─ ▼ ─ ─ ─ ┐
 *                   ┌──────────────┐      a standalone step: framed, because it runs
 *                  ││  4  step     ││     outside the conversation the others share, and
 *                   └──────────────┘      with no box on the left, because it has none
 *                  └ ─ ─ ─ ─ ─ ─ ─ ┘
 *
 * The two side branches are the two questions the list answers in words and the
 * canvas answers in shape: WHO does the work (the box on the left — a subagent,
 * or nobody, meaning the session does it itself) and WHAT has to pass before the
 * run moves on (the circle on the right).
 *
 * Vertical, not horizontal, for two reasons: it is the order the steps already
 * read in, and it is the axis a phone has room on — a horizontal chain of six
 * cards is a scroll bar, a vertical one is a page.
 *
 * Edges are routed here rather than in the component so the whole picture is one
 * pure function over plain data: the SVG only has to draw the points it is
 * handed, and the hub's node:test suite can assert the shape without a DOM (see
 * hub/canvas-view.test.ts).
 */

/** All the canvas needs of a step. Structurally satisfied by `Step` from api/types.ts. */
export interface CanvasStep {
	id: string;
	/** "context" for the hub-owned context step; "command" and "standalone" for those kinds; "task" for the rest. */
	kind?: string;
	orderIndex: number;
	description: string;
	status: string;
	/** Which job a `running` step is on — "judge" is what turns the circle on. */
	phase?: string;
	acceptanceCriteria?: string | null;
	manualReview?: boolean;
	useSubagent?: boolean;
	maxRetries?: number;
	retryCount?: number;
	selected?: boolean;
	/** When the next attempt of a retry wait is due (ISO-8601 UTC). Only a `pending` step with this set is `retrying`. */
	retryAt?: string | null;
	/** The step's error — tells a failure agent that failed from one that ran and handed back. */
	error?: string | null;
	/** A command step's branch-agent tasks (docs/pipelines.md, "Branch agents"). */
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
	/**
	 * The failed step a Failure recovery is working on right now (the workflow is
	 * `recovering`). Not a stored status: the step is still `failed`; this only
	 * draws its card as `recovering` while the recovery runs.
	 */
	recovering?: boolean;
	/**
	 * The step whose launch waits for quota (the workflow's `quotaWait.stepId`).
	 * Not a stored status: the step stays `pending` (or `failed` under a deferred
	 * recovery); this draws its card as `quota_wait` — "Waiting for quota" —
	 * never running or failed, while it waits.
	 */
	quotaWait?: boolean;
}

/**
 * - `branch_success` / `branch_failure`: a command step's branch agent, the box
 *   on the right of its card that runs when the pipeline passes or fails.
 */
export type CanvasNodeKind = "context" | "step" | "judge" | "subagent" | "branch_success" | "branch_failure";

/**
 * What a node is doing, in one vocabulary shared by cards and circles so the
 * stylesheet has a single set of state classes.
 *
 * `judging` is the distinction the step list already makes in words ("judging"
 * instead of "running") and the canvas makes in shape: the work is done and the
 * circle is deciding whether it counts.
 */
export type CanvasNodeState =
	| "pending"
	| "queued"
	| "running"
	| "judging"
	| "waiting"
	| "retrying"
	| "recovering"
	| "quota_wait"
	| "done"
	| "failed";

/** How far along the flow an arrow is: already travelled, being travelled, or not yet. */
export type CanvasEdgeState = "done" | "active" | "pending";

/**
 * What an arrow MEANS, which is also how it's drawn:
 * - `flow` — the spine: this step runs after that one (solid).
 * - `judge` — into the circle: this step's result is checked (solid, short).
 * - `retry` — out of the circle and back into the step (dashed): a reject
 *   re-runs it, and it only exists when the step has a retry budget to spend.
 * - `subagent` — out of the box on the left and into the step: this step's work
 *   is handed to a subagent rather than done in the shared conversation.
 */
export type CanvasEdgeKind = "flow" | "judge" | "retry" | "subagent" | "success" | "failure";

export interface CanvasPoint {
	x: number;
	y: number;
}

export interface CanvasNode {
	/** Unique within the graph: the step id for a card, `<stepId>:judge` for a circle. */
	id: string;
	/** The step this node stands for — what a click on it navigates to. */
	stepId: string;
	kind: CanvasNodeKind;
	state: CanvasNodeState;
	/** The number on the card ("1", "2", …) or "ctx". Empty for a judge circle. */
	label: string;
	/** The step's description, shown in the card and as the circle's tooltip. */
	description: string;
	x: number;
	y: number;
	width: number;
	height: number;
	/** Ticked for the next run. Always false for the context step and judge circles. */
	selected: boolean;
	/** The step stops here for a human sign-off. */
	manualReview: boolean;
	/** The step runs inline in the conversation instead of being delegated. */
	inline: boolean;
	/** The step is delegated to a subagent — the box drawn on its left. */
	subagent: boolean;
	/** Retry budget of the judged step, or null when it has none to spend. */
	retries: { count: number; max: number } | null;
	/** A card for a command step (it runs a pipeline, not an agent). */
	command?: boolean;
	/** A card for a standalone step (it runs outside the workflow's conversation). */
	standalone?: boolean;
}

export interface CanvasEdge {
	id: string;
	from: string;
	to: string;
	kind: CanvasEdgeKind;
	state: CanvasEdgeState;
	/** Already-routed polyline, in the same coordinate space as the nodes. */
	points: CanvasPoint[];
}

export interface CanvasGraph {
	nodes: CanvasNode[];
	edges: CanvasEdge[];
	/** Size of the whole drawing, padding included — the stage's width/height. */
	width: number;
	height: number;
}

/** Breathing room around the drawing, so an arrowhead never sits on the edge. */
export const CANVAS_PADDING = 28;
export const CARD_WIDTH = 264;
/**
 * Tall enough for the worst case the card actually renders: three clamped lines
 * of description AND the flags row under them (selected / manual review /
 * inline). Cards are one fixed size rather than measured, because a graph whose
 * boxes move as their text reflows is a graph that jumps under the operator on
 * every poll.
 */
export const CARD_HEIGHT = 132;
/** The context card carries no metadata row, so it is shorter than a task card. */
export const CONTEXT_CARD_HEIGHT = 76;
export const JUDGE_SIZE = 72;
/** Horizontal gap between a card and its judge circle. */
export const COLUMN_GAP = 64;
/**
 * The box hanging off the left of a delegated step — "this work is handed to a
 * subagent", which the list can only say in a badge. Deliberately a rectangle
 * and not a circle: the circle already means "judge", and the two branches say
 * different things (who runs it vs. what it has to pass).
 */
export const SUBAGENT_WIDTH = 104;
export const SUBAGENT_HEIGHT = 56;
/** Horizontal gap between the subagent box and the card it feeds. */
export const SUBAGENT_GAP = 48;
/** Vertical gap between one card and the next — where the spine arrow lives. */
export const ROW_GAP = 62;
/** How far below a card the retry loop runs before turning back up into it. */
const RETRY_DROP = 26;
/**
 * A command step's branch agents, stacked in the judge's column (a command step
 * never has a judge): the success agent in the top half of the card's height,
 * the failure agent in the bottom half.
 */
export const BRANCH_WIDTH = 176;
export const BRANCH_HEIGHT = 52;
/** Gap between the two branch boxes. */
export const BRANCH_GAP = 12;

/** A step in flight, in either of its two senses. */
const IN_FLIGHT = new Set(["running", "queued"]);

const CARD_STATES = new Set<string>(["pending", "queued", "running", "waiting", "retrying", "done", "failed"]);

/** The card's own state: the step's status, except that judging is its own word. */
function cardState(step: CanvasStep): CanvasNodeState {
	// A launch deferred for quota: whatever the stored status says, nothing runs
	// and nothing failed while it waits.
	if (step.quotaWait) return "quota_wait";
	if (step.recovering && step.status === "failed") return "recovering";
	if (step.status === "running" && step.phase === "judge") return "judging";
	// A step in its retry wait is still `pending` in the database. The wait is what
	// makes it `retrying` on the canvas: a step in any other status keeps its own state.
	if (step.status === "pending" && step.retryAt) return "retrying";
	// A status this UI doesn't know (an older or newer hub) draws as pending
	// rather than as an unstyled card with no state class at all.
	return CARD_STATES.has(step.status) ? (step.status as CanvasNodeState) : "pending";
}

/**
 * The circle's state. `waiting` counts as passed on purpose: a step held at its
 * manual-review gate has already cleared its judge — the thing still to decide
 * is the human's, not the judge's.
 */
function judgeState(step: CanvasStep): CanvasNodeState {
	if (step.status === "running") return step.phase === "judge" ? "judging" : "pending";
	if (step.status === "done" || step.status === "waiting") return "done";
	if (step.status === "failed") return "failed";
	return "pending";
}

/**
 * Whether a node's state means "there is a job on this right now". A `retrying`
 * card counts: its job will run when the wait ends, so it lights the dot and the
 * arrow into it. It does not count as `running` — nothing is in flight yet. A
 * `quota_wait` card counts the same way: the run is at that step, and its launch
 * starts when the quota allows (the card itself draws no dot, see WorkflowCanvas).
 */
function isLive(state: CanvasNodeState): boolean {
	return (
		state === "running" ||
		state === "queued" ||
		state === "judging" ||
		state === "waiting" ||
		state === "retrying" ||
		state === "recovering" ||
		state === "quota_wait"
	);
}

/** The success agent's state: lit only while it is the step's live phase, then the step's outcome. */
function successBranchState(step: CanvasStep): CanvasNodeState {
	if (step.phase !== "on_success") return "pending";
	if (step.status === "running" || step.status === "queued") return "running";
	if (step.status === "done" || step.status === "waiting") return "done";
	if (step.status === "failed") return "failed";
	return "pending";
}

/**
 * The failure agent's state. It has run if the step is in (or settled in) its
 * phase, or if the pipeline has already been retried: each retry follows it.
 * It is `failed` only when the agent itself failed; a pipeline that is still red
 * after the agent's turn is the card's failure, not the agent's.
 */
function failureBranchState(step: CanvasStep): CanvasNodeState {
	if (step.phase === "on_failure") {
		if (step.status === "running" || step.status === "queued") return "running";
		if (step.status === "failed") return /^on-failure agent failed|^timeout/.test(step.error ?? "") || step.error === "aborted" ? "failed" : "done";
		return "done";
	}
	return (step.retryCount ?? 0) > 0 ? "done" : "pending";
}

function hasJudge(step: CanvasStep): boolean {
	return (step.acceptanceCriteria ?? "").trim() !== "";
}

/**
 * Whether this step's work is handed to a subagent. Undefined counts as yes:
 * delegating is what a step does unless someone turned it off, and a step
 * stored before the toggle existed was delegated too. Never for a standalone
 * step, which has no subagent whatever its row says.
 */
function usesSubagent(step: CanvasStep): boolean {
	return step.kind !== "context" && step.kind !== "standalone" && step.useSubagent !== false;
}

/**
 * Builds the whole picture from a workflow's steps, in the order they are given
 * (which is already display order — the caller does not have to sort).
 *
 * The context step is pinned at the top and kept out of the numbering, exactly
 * as the step list pins it above the `<ol>`: it runs before step 1, but it is
 * not step 0.
 */
export function layoutWorkflow(steps: readonly CanvasStep[], selectedIds?: ReadonlySet<string>): CanvasGraph {
	const contextStep = steps.find((s) => s.kind === "context") ?? null;
	const taskSteps = steps.filter((s) => s.kind !== "context");

	const nodes: CanvasNode[] = [];
	// Held back and appended once the spine is built, so the head of `nodes` stays
	// the run in order — cards first, in the order they run. They are a branch off
	// the drawing, not a stop on it.
	const subagentNodes: CanvasNode[] = [];
	const edges: CanvasEdge[] = [];
	// A lane on the left for the subagent boxes, reserved only when some step
	// actually delegates: a workflow of purely inline steps would otherwise be
	// pushed off-centre by an empty column.
	const lane = taskSteps.some(usesSubagent) ? SUBAGENT_WIDTH + SUBAGENT_GAP : 0;
	const x = CANVAS_PADDING + lane;
	let y = CANVAS_PADDING;

	if (contextStep) {
		nodes.push({
			id: contextStep.id,
			stepId: contextStep.id,
			kind: "context",
			state: cardState(contextStep),
			label: "ctx",
			description: contextStep.description,
			x,
			y,
			width: CARD_WIDTH,
			height: CONTEXT_CARD_HEIGHT,
			// The context step is never part of the run selection — it is always
			// dispatched — so a tick on it would be a promise the engine doesn't keep.
			selected: false,
			manualReview: false,
			inline: false,
			subagent: false,
			retries: null,
		});
		y += CONTEXT_CARD_HEIGHT + ROW_GAP;
	}

	for (const step of taskSteps) {
		const state = cardState(step);
		const max = step.maxRetries ?? 0;
		nodes.push({
			id: step.id,
			stepId: step.id,
			kind: "step",
			state,
			label: String(step.orderIndex + 1),
			description: step.description,
			x,
			y,
			width: CARD_WIDTH,
			height: CARD_HEIGHT,
			selected: selectedIds !== undefined ? selectedIds.has(step.id) : step.selected === true,
			manualReview: step.manualReview === true,
			// A command step runs no agent at all, and a standalone one is not in this
			// conversation, so for either of them "inline" would say the wrong thing.
			inline: step.useSubagent === false && step.kind !== "command" && step.kind !== "standalone",
			subagent: usesSubagent(step),
			retries: max > 0 ? { count: step.retryCount ?? 0, max } : null,
			command: step.kind === "command",
			standalone: step.kind === "standalone",
		});

		// A command step's branch agents, on the right. Each gets its own arrow out
		// of the card; the failure agent also loops back (dashed) into the card when
		// there is a retry budget, because that is what happens after its turn.
		if (step.kind === "command") {
			const boxX = x + CARD_WIDTH + COLUMN_GAP;
			const stackTop = y + (CARD_HEIGHT - (BRANCH_HEIGHT * 2 + BRANCH_GAP)) / 2;
			const branches = [
				{ kind: "branch_success" as const, task: step.onSuccessTask, top: stackTop, nodeState: successBranchState(step), edge: "success" as const },
				{
					kind: "branch_failure" as const,
					task: step.onFailureTask,
					top: stackTop + BRANCH_HEIGHT + BRANCH_GAP,
					nodeState: failureBranchState(step),
					edge: "failure" as const,
				},
			];
			for (const branch of branches) {
				const task = (branch.task ?? "").trim();
				if (!task) continue;
				const id = `${step.id}:${branch.kind === "branch_success" ? "on-success" : "on-failure"}`;
				const midY = branch.top + BRANCH_HEIGHT / 2;
				nodes.push({
					id,
					stepId: step.id,
					kind: branch.kind,
					state: branch.nodeState,
					label: branch.kind === "branch_success" ? "on success" : "on failure",
					description: task,
					x: boxX,
					y: branch.top,
					width: BRANCH_WIDTH,
					height: BRANCH_HEIGHT,
					selected: false,
					manualReview: false,
					inline: false,
					subagent: false,
					retries: branch.kind === "branch_failure" && max > 0 ? { count: step.retryCount ?? 0, max } : null,
				});
				edges.push({
					id: `${id}:in`,
					from: step.id,
					to: id,
					kind: branch.edge,
					state: branch.nodeState === "running" ? "active" : branch.nodeState === "pending" ? "pending" : "done",
					points: [
						{ x: x + CARD_WIDTH, y: midY },
						{ x: boxX, y: midY },
					],
				});
				if (branch.kind === "branch_failure" && max > 0) {
					const dropY = y + CARD_HEIGHT + RETRY_DROP;
					const reentryX = x + CARD_WIDTH * 0.78;
					const retried = (step.retryCount ?? 0) > 0;
					edges.push({
						id: `${id}:retry`,
						from: id,
						to: step.id,
						kind: "retry",
						state: retried && IN_FLIGHT.has(step.status) && step.phase === "exec" ? "active" : retried ? "done" : "pending",
						points: [
							{ x: boxX + BRANCH_WIDTH / 2, y: branch.top + BRANCH_HEIGHT },
							{ x: boxX + BRANCH_WIDTH / 2, y: dropY },
							{ x: reentryX, y: dropY },
							{ x: reentryX, y: y + CARD_HEIGHT },
						],
					});
				}
			}
		}

		// The box on the left, and the arrow out of it into the step. Drawn only
		// for a delegated step: an inline step is done by the session itself, and
		// a box there would invent a worker that never exists. The pair shares the
		// step's own state, so while the step is in flight the box lights up too —
		// which is the difference between "this step WILL use a subagent" and
		// "there is a subagent on this step right now".
		if (usesSubagent(step)) {
			const boxY = y + (CARD_HEIGHT - SUBAGENT_HEIGHT) / 2;
			const midY = y + CARD_HEIGHT / 2;
			subagentNodes.push({
				id: `${step.id}:subagent`,
				stepId: step.id,
				kind: "subagent",
				state,
				label: "subagent",
				description: step.description,
				x: CANVAS_PADDING,
				y: boxY,
				width: SUBAGENT_WIDTH,
				height: SUBAGENT_HEIGHT,
				selected: false,
				manualReview: false,
				inline: false,
				subagent: true,
				retries: null,
			});
			edges.push({
				id: `${step.id}:from-subagent`,
				from: `${step.id}:subagent`,
				to: step.id,
				kind: "subagent",
				state: IN_FLIGHT.has(step.status) || state === "retrying" ? "active" : state === "done" ? "done" : "pending",
				points: [
					{ x: CANVAS_PADDING + SUBAGENT_WIDTH, y: midY },
					{ x, y: midY },
				],
			});
		}

		if (hasJudge(step)) {
			const jState = judgeState(step);
			const judgeX = x + CARD_WIDTH + COLUMN_GAP;
			const judgeY = y + (CARD_HEIGHT - JUDGE_SIZE) / 2;
			nodes.push({
				id: `${step.id}:judge`,
				stepId: step.id,
				kind: "judge",
				state: jState,
				label: "",
				description: (step.acceptanceCriteria ?? "").trim(),
				x: judgeX,
				y: judgeY,
				width: JUDGE_SIZE,
				height: JUDGE_SIZE,
				selected: false,
				manualReview: false,
				inline: false,
				subagent: false,
				retries: max > 0 ? { count: step.retryCount ?? 0, max } : null,
			});

			const midY = y + CARD_HEIGHT / 2;
			edges.push({
				id: `${step.id}:to-judge`,
				from: step.id,
				to: `${step.id}:judge`,
				kind: "judge",
				state: jState === "judging" ? "active" : jState === "done" || jState === "failed" ? "done" : "pending",
				points: [
					{ x: x + CARD_WIDTH, y: midY },
					{ x: judgeX, y: midY },
				],
			});

			// The loop back into the step, drawn only when there is a retry budget
			// to spend: with `maxRetries` at 0 a reject fails the step outright, and
			// an arrow promising a re-run that can't happen would be a lie.
			if (max > 0) {
				const dropY = y + CARD_HEIGHT + RETRY_DROP;
				const reentryX = x + CARD_WIDTH * 0.78;
				const retried = (step.retryCount ?? 0) > 0;
				edges.push({
					id: `${step.id}:retry`,
					from: `${step.id}:judge`,
					to: step.id,
					kind: "retry",
					state: retried && (IN_FLIGHT.has(step.status) || state === "retrying") ? "active" : retried ? "done" : "pending",
					points: [
						{ x: judgeX + JUDGE_SIZE / 2, y: judgeY + JUDGE_SIZE },
						{ x: judgeX + JUDGE_SIZE / 2, y: dropY },
						{ x: reentryX, y: dropY },
						{ x: reentryX, y: y + CARD_HEIGHT },
					],
				});
			}
		}

		y += CARD_HEIGHT + ROW_GAP;
	}

	// The spine, added once every card's box is known so each arrow can be routed
	// from the bottom of one to the top of the next. Cards only — the branches
	// hanging off a card (its judge, its subagent) are not stops on the run.
	const spine = nodes.filter((n) => n.kind === "context" || n.kind === "step");
	for (let i = 0; i < spine.length - 1; i++) {
		const from = spine[i];
		const to = spine[i + 1];
		if (!from || !to) continue;
		const cx = from.x + from.width / 2;
		edges.push({
			id: `${from.id}->${to.id}`,
			from: from.id,
			to: to.id,
			kind: "flow",
			// "Done" is about the arrow, not the step it points at: what the line
			// says is "the run got this far", and it did as soon as its source
			// finished. The target lights it up only while it is actually in flight.
			state: isLive(to.state) ? "active" : from.state === "done" ? "done" : "pending",
			points: [
				{ x: cx, y: from.y + from.height },
				{ x: cx, y: to.y },
			],
		});
	}

	nodes.push(...subagentNodes);

	const width = nodes.reduce((max, n) => Math.max(max, n.x + n.width), 0) + CANVAS_PADDING;
	const height = nodes.reduce((max, n) => Math.max(max, n.y + n.height), 0) + CANVAS_PADDING;

	return { nodes, edges, width, height };
}

/**
 * Which node the viewport should keep in sight — what the operator opened the
 * canvas to watch.
 *
 * A running step wins over a queued one, and both over a step holding for
 * review, because that is the order of "something is happening here". With
 * nothing in flight it falls back to the first step that hasn't run, so a draft
 * workflow opens at its beginning rather than wherever the scroll last was.
 * Null only when there is nothing to look at.
 */
export function focusNodeId(nodes: readonly CanvasNode[]): string | null {
	// Cards only: what the operator came to watch is the step, never one of the
	// boxes hanging off it.
	const cards = nodes.filter((n) => n.kind === "context" || n.kind === "step");
	const byState = (...states: CanvasNodeState[]): CanvasNode | undefined =>
		cards.find((n) => states.includes(n.state));
	const node =
		byState("running", "judging") ??
		byState("recovering") ??
		byState("quota_wait") ??
		byState("queued") ??
		byState("waiting") ??
		byState("pending") ??
		null;
	return node?.id ?? null;
}

/** An edge's polyline as an SVG `d`, which is all the component does with the points. */
export function edgePath(edge: CanvasEdge): string {
	return edge.points
		.map((p, i) => `${i === 0 ? "M" : "L"}${Math.round(p.x)} ${Math.round(p.y)}`)
		.join(" ");
}

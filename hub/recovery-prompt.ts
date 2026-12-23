/**
 * The prompt a Failure recovery agent receives (see "Failure recovery" in
 * workflow.ts and the recovery API in recovery.ts). Pure text, no I/O, so it is
 * tested on its own.
 *
 * The recovery agent does not use the Target MCP: the MCP is configured with
 * the operator's hub URL and admin token, which would reach the wrong hub (a
 * throwaway QA hub, say) and would have power over every workflow. It talks to
 * THIS hub over plain HTTP, with a token valid only for this workflow and only
 * while this recovery runs — so the prompt has to carry the base URL, the token
 * and requests it can copy and paste.
 */
import type { RecoveryFailureKind, Step } from "./db.ts";
import { PUBLISHABLE_RUNNERS, PUBLISHABLE_SANDBOXES } from "./awb.ts";
import { STANDALONE_PERMISSION_MODES } from "./standalone.ts";
import { EFFORT_LEVELS } from "./effort.ts";

/** The levels of every agent, for the rules on standaloneEffort: "claude: low, …; cursor: none (in the model id)". */
const EFFORT_LEVELS_TEXT = Object.entries(EFFORT_LEVELS)
	.map(([runner, levels]) => `${runner}: ${levels.length > 0 ? levels.join(", ") : "none, its effort goes in the model id"}`)
	.join("; ");

export interface RecoveryPromptInput {
	workflowId: string;
	workflowName: string;
	/** The step that failed for good, as it stands now. */
	step: Step;
	/** Why the failed step, a standalone one, is out of this recovery's reach (see `standaloneEscalation`); null when it is not. */
	escalates: string | null;
	failureKind: RecoveryFailureKind;
	/** Human wording of `failureKind`. */
	failureLabel: string;
	/** Why it failed: the error the hub recorded (judge reason, pipeline error, timeout). */
	reason: string;
	/** This hub's base URL as the agent can reach it (no trailing slash). */
	baseUrl: string;
	/** The recovery token (raw). */
	token: string;
}

const MAX_FIELD_CHARS = 2_000;

function clip(text: string | null | undefined): string {
	const value = (text ?? "").trim();
	if (value === "") return "(none)";
	return value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS)}…` : value;
}

/** The recovery API's routes, relative to the hub base URL. Shared with the tests. */
export function recoveryApiBase(baseUrl: string, workflowId: string): string {
	return `${baseUrl}/api/recovery/${workflowId}`;
}

/** The operator's workflow memory, read-only, as this workflow's recovery reads it (request 0). Shared with the tests. */
export function recoveryMemoryUrl(baseUrl: string, workflowId: string): string {
	return `${baseUrl}/api/workflows/${workflowId}/recovery/memory`;
}

/** The rule that ties the plan's changes to the operator's memory. Shared with the tests. */
export const RECOVERY_MEMORY_RULE =
	"Follow its hard rules and lessons when you change the plan (for example: never replace a pipeline step by `run-command`).";

export function buildRecoveryPrompt(input: RecoveryPromptInput): string {
	const { step } = input;
	const api = recoveryApiBase(input.baseUrl, input.workflowId);
	const auth = `-H 'Authorization: Bearer ${input.token}'`;
	const json = `-H 'Content-Type: application/json'`;
	const isCommand = step.kind === "command";
	const isStandalone = step.kind === "standalone";
	const inherited = (value: string | null) => value ?? "inherited";
	const lines: string[] = [];
	lines.push(
		`You are the Failure recovery agent of the Target workflow "${input.workflowName}" (workflow id ${input.workflowId}).`,
		"",
		`Step ${step.orderIndex + 1} (step id ${step.id}) failed for good: ${input.failureLabel} (failure kind: ${input.failureKind}).`,
		"",
		"Why it failed:",
		clip(input.reason),
		"",
		"The failed step as it stands:",
		`- kind: ${isCommand ? "command (runs a pipeline)" : isStandalone ? "standalone (an agent task outside this workflow's conversation)" : "agent task"}`,
		`- description: ${clip(step.description)}`,
		...(isCommand
			? [
					`- pipelineInputs: ${JSON.stringify(step.pipelineInputs ?? {})}`,
					`- onSuccessTask: ${clip(step.onSuccessTask)}`,
					`- onFailureTask: ${clip(step.onFailureTask)}`,
				]
			: [`- acceptanceCriteria: ${clip(step.acceptanceCriteria)}`]),
		...(isStandalone
			? [
					`- standaloneRunner: ${inherited(step.standaloneRunner)}, standaloneModel: ${inherited(step.standaloneModel)}, standalonePermissionMode: ${inherited(step.standalonePermissionMode)}, standaloneSandbox: ${inherited(step.standaloneSandbox)}, standaloneEffort: ${inherited(step.standaloneEffort)}`,
				]
			: []),
		...(input.escalates
			? [
					`- OUT OF YOUR REACH: ${input.escalates}. The hub refuses every edit of this step, also of its text. You may still change the steps around it.`,
				]
			: []),
		`- maxRetries: ${step.maxRetries}, retryIntervalSeconds: ${step.retryIntervalSeconds}`,
		`- recoveries: ${step.recoveryCount} of ${step.maxRecoveries} used (this one included)`,
		"",
		"## Your job",
		"Change the workflow's PLAN so this step can succeed when it runs again, then relaunch the workflow. The step's own agent does the work when the step runs again — you only fix the plan.",
		"",
		"## Rules",
		`- Read the operator's workflow memory first (request 0): the standing rules for Target workflows (hard rules, agent settings, which template or pipeline fills each role, lessons). ${RECOVERY_MEMORY_RULE}`,
		"- NEVER create, edit or delete code or files in the working directory, and never run commands that change them. You change the plan only, through the recovery API below.",
		"- Do not use the Target MCP or any other way to reach a Target hub: use only the requests below, with this token. The token works only for this workflow and only while this recovery runs; it expires when you relaunch, give up, or your turn ends.",
		"- You may edit the failed step and any pending step (description, acceptanceCriteria, maxRetries, retryIntervalSeconds, useSubagent, manualReview, recoverOnFailure, maxRecoveries; for command steps also pipelineInputs, onSuccessTask, onFailureTask; for standalone steps also standaloneRunner, standaloneModel, standalonePermissionMode, standaloneSandbox, standaloneEffort), add steps, delete or move pending steps, and add notes. You cannot change done steps, other workflows, the conversation context, or a step's kind or pipeline.",
		"- A step you add always runs without a subagent: the hub stores it with useSubagent false and refuses true. Do not turn it on afterwards with an edit.",
		`- A step of kind "standalone" is an agent task that runs OUTSIDE this workflow's conversation, in a session of its own: it is given this workflow's conversation context and its own description, not what the other steps said, and its final answer is handed to the next agent step. It may have its own agent, model, permission mode, sandbox and reasoning effort; null means the workflow's. standaloneRunner: ${PUBLISHABLE_RUNNERS.join(", ")}. standaloneModel: a model id enabled for that agent. standalonePermissionMode: ${STANDALONE_PERMISSION_MODES.join(", ")}. standaloneSandbox: ${PUBLISHABLE_SANDBOXES.join(", ")}. standaloneEffort: a level of that agent (${EFFORT_LEVELS_TEXT}); like standaloneModel, a null one takes the workflow's only when the step runs the workflow's agent.`,
		"- You can never create or edit a standalone step that asks for MORE than this workflow has: standaloneSandbox \"host\" in a workflow that runs in docker, or a standalonePermissionMode that is not the workflow's own, readOnly or plan (unless the workflow runs with bypassPermissions). When a step already asks for more, the hub refuses even an edit of its text. Request 1 shows such a step with \"editable\": false and the reason in \"escalates\". Only the operator can allow it: if the plan cannot be fixed without it, give up and say so.",
		"- Every change needs a short `reason`; the hub records each change as a step note (before → after).",
		"- Make the smallest change that makes the step achievable. If the description and the acceptance criteria contradict each other, make them consistent with the workflow's goal (read the conversation context and the other steps first). If retries were the problem, you may raise maxRetries.",
		"- End your turn in exactly one of two ways:",
		"  1. Relaunch (request 8): it reopens the failed step if you have not (pending, retries reset) and continues the workflow in its own conversation. After it answers, end your turn immediately.",
		"  2. Give up (request 9) when the plan cannot be fixed (for example the failure is outside the plan's control: credentials, a broken machine, a missing service). Then end your turn saying why. Ending your turn without relaunching also gives up.",
		"",
		"## Recovery API",
		`Hub: ${input.baseUrl}`,
		`Token: ${input.token}`,
		"Every request below is complete: copy it, replace the <placeholders> and the example values. Bodies are JSON; for text containing single quotes use the heredoc form of request 2.",
		"",
		"0. Read the operator's workflow memory (read-only): the operator's standing rules for Target workflows. Read it before you change anything.",
		`curl -s ${auth} ${recoveryMemoryUrl(input.baseUrl, input.workflowId)}`,
		"",
		"1. Read the workflow: every step with its status, result, error and notes, the failed step's judge reason and a transcript excerpt, and the conversation context.",
		`curl -s ${auth} ${api}`,
		"",
		"2. Edit the failed step or a pending step (send only the fields you change, plus reason):",
		`curl -s -X PATCH ${auth} ${json} ${api}/steps/${step.id} -d '{"reason":"<why>","description":"<new description>","acceptanceCriteria":"<new criteria>"}'`,
		"   Heredoc form (any text):",
		`curl -s -X PATCH ${auth} ${json} ${api}/steps/${step.id} --data @- <<'JSON'`,
		`{"reason": "<why>", "description": "<new description>", "maxRetries": 2}`,
		"JSON",
		...(isCommand
			? [
					"   Command step fields:",
					`curl -s -X PATCH ${auth} ${json} ${api}/steps/${step.id} -d '{"reason":"<why>","pipelineInputs":{"<input>":"<value>"},"onFailureTask":"<task for the on-failure agent>"}'`,
				]
			: []),
		"",
		"3. Add an agent step (afterStepId: insert right after that step; omit it to append at the end):",
		`curl -s -X POST ${auth} ${json} ${api}/steps -d '{"reason":"<why>","description":"<what to do>","acceptanceCriteria":"<how to check it>","useSubagent":false,"maxRetries":1,"afterStepId":"<step id>"}'`,
		"   A standalone step (leave out every setting it should take from the workflow):",
		`curl -s -X POST ${auth} ${json} ${api}/steps -d '{"reason":"<why>","kind":"standalone","description":"<what to do, self-contained>","acceptanceCriteria":"<how to check it>","standalonePermissionMode":"readOnly","afterStepId":"<step id>"}'`,
		"",
		"4. Delete a pending step:",
		`curl -s -X DELETE ${auth} ${json} ${api}/steps/<pending step id> -d '{"reason":"<why>"}'`,
		"",
		"5. Move a pending step one place up or down (only past another pending step):",
		`curl -s -X POST ${auth} ${json} ${api}/steps/<pending step id>/move -d '{"direction":"up","reason":"<why>"}'`,
		"",
		"6. Add a note to a step:",
		`curl -s -X POST ${auth} ${json} ${api}/steps/${step.id}/notes -d '{"content":"<note>"}'`,
		"",
		"7. Reopen the failed step (pending, retries reset; the relaunch does this for you if you skip it):",
		`curl -s -X POST ${auth} ${json} ${api}/steps/${step.id}/reopen -d '{"reason":"<why>"}'`,
		"",
		"8. Relaunch the workflow (the last request of a successful recovery):",
		`curl -s -X POST ${auth} ${json} ${api}/relaunch -d '{"summary":"<what you changed and why it should now succeed>"}'`,
		"",
		"9. Give up:",
		`curl -s -X POST ${auth} ${json} ${api}/give-up -d '{"reason":"<why the plan cannot be fixed>"}'`,
		"",
		"Each answer is JSON: `{\"ok\":true,...}` on success, `{\"error\":\"...\"}` with a 4xx status when a request is refused — read the error, fix the request and try again.",
	);
	return lines.join("\n");
}

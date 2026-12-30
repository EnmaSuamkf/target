/**
 * One life of a hub, for the restart case of agent-change.test.ts. Each run is a hub process that starts, does
 * one thing and exits. Exiting is the restart: the memory is lost, while the database and the awb hooks file stay.
 * The test runs it in turn against the same TARGET_HOME and AWB_HOME, and reads the line `RESULT <json>` it prints.
 *
 *   node agent-change-restart.ts start <json>   a workflow with one step, started; then an agent change is asked
 *   node agent-change-restart.ts boot <json>    the restart repairs of boot.ts, as the daemon runs them
 *   node agent-change-restart.ts finish <json>  the result of the step arrives
 */
import "../test-setup.ts";
import { hookRuntime } from "../awb.ts";
import { runRestartRepairs } from "../boot.ts";
import { getStep, getWorkflow } from "../db.ts";
import { loadConfig } from "../config.ts";
import { addStep, createWorkflow, onStepResult, requestWorkflowAgent, startWorkflow } from "../workflow.ts";

const [phase, rawInput] = process.argv.slice(2);
const input = JSON.parse(rawInput ?? "{}") as Record<string, string | null>;
const cfg = loadConfig();
const messages: string[] = [];
const log = (message: string) => {
	messages.push(message);
};

function stateOf(workflowId: string): Record<string, unknown> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new Error(`unknown workflow ${workflowId}`);
	const runtime = hookRuntime(workflow.hookUrl);
	return {
		status: workflow.status,
		agentChange: workflow.agentChange,
		runner: runtime.harness,
		model: runtime.model,
		effort: runtime.effort,
		handoffFrom: workflow.handoffFrom,
		lastSessionId: workflow.lastSessionId,
	};
}

function out(value: Record<string, unknown>): void {
	process.stdout.write(`RESULT ${JSON.stringify({ ...value, log: messages })}\n`, () => process.exit(0));
}

if (phase === "start") {
	const workflow = createWorkflow(`QA- restart ${Date.now()}`, { workdir: input.workdir!, runner: "claude", effort: "high" });
	const step = addStep(workflow.id, "QA- a step the stop finds in flight");
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const answer = requestWorkflowAgent(
		workflow.id,
		{ runner: "codex", model: input.model ?? null, effort: input.effort ?? null, recoveryModel: null, recoveryEffort: null },
		log,
		cfg,
	);
	out({ workflowId: workflow.id, stepId: step.id, applied: answer.applied, state: stateOf(workflow.id) });
} else if (phase === "boot") {
	const repairs = runRestartRepairs(log);
	out({ repairs, state: stateOf(input.workflowId!), stepStatus: getStep(input.stepId!)?.status ?? null });
} else if (phase === "finish") {
	await onStepResult(input.stepId!, { ok: true, result: "done after the restart", sessionId: "sess-restart" }, cfg, log);
	out({ state: stateOf(input.workflowId!), stepStatus: getStep(input.stepId!)?.status ?? null });
} else {
	process.stderr.write(`unknown phase: ${phase}\n`);
	process.exit(2);
}

/**
 * One life of a hub, for the restart case of handoff-restart.test.ts. Each run is a hub process: it starts, does one
 * part of the story, prints `RESULT <json>` and exits. Exiting is the restart: the memory is lost, while the database
 * and the awb hooks file stay. The parent test keeps the broker (a real HTTP server) and the homes between the lives.
 *
 *   build    a workflow with its context and two finished steps on claude; its agent is then changed to codex
 *   crash    a step's launch starts, and the process exits while the broker has not answered it
 *   resume   a new process: the boot repairs (boot.ts), then the step's launch
 *
 * Usage: node handoff-restart-life.ts <phase> '<json input>'
 */
import "../test-setup.ts";
import { getContextStep, getStep, getWorkflow } from "../db.ts";
import { hookRuntime } from "../awb.ts";
import { runRestartRepairs } from "../boot.ts";
import { loadConfig } from "../config.ts";
import { addStep, createWorkflow, onStepResult, requestWorkflowAgent, startWorkflow } from "../workflow.ts";

const [phase, rawInput] = process.argv.slice(2);
const input = JSON.parse(rawInput ?? "{}") as Record<string, string>;
const cfg = loadConfig();
const messages: string[] = [];
const log = (message: string) => {
	messages.push(message);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function stateOf(workflowId: string): Record<string, unknown> {
	const workflow = getWorkflow(workflowId);
	if (!workflow) throw new Error(`unknown workflow ${workflowId}`);
	const runtime = hookRuntime(workflow.hookUrl);
	return {
		status: workflow.status,
		runner: runtime.harness,
		agentChange: workflow.agentChange,
		handoffFrom: workflow.handoffFrom,
		handoffRun: workflow.handoffRun,
		lastSessionId: workflow.lastSessionId,
	};
}

function out(value: Record<string, unknown>): void {
	process.stdout.write(`RESULT ${JSON.stringify({ ...value, log: messages })}\n`, () => process.exit(0));
}

if (phase === "build") {
	const wf = createWorkflow(`QA- handoff restart ${Date.now()}`, {
		workdir: input.workdir!,
		runner: "claude",
		conversationContext: "BACKGROUND-OF-THE-RESTART",
	});
	const s1 = addStep(wf.id, "QA- step one");
	const s2 = addStep(wf.id, "QA- step two");
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, s1.id, s2.id]);
	await settle();
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-claude" }, cfg, log);
	await settle();
	await onStepResult(s1.id, { ok: true, result: "result of step one", sessionId: "sess-claude" }, cfg, log);
	await settle();
	await onStepResult(s2.id, { ok: true, result: "result of step two", sessionId: "sess-claude" }, cfg, log);
	await settle();
	const answer = requestWorkflowAgent(
		wf.id,
		{ runner: "codex", model: null, effort: null, recoveryModel: null, recoveryEffort: null },
		log,
		cfg,
	);
	out({ workflowId: wf.id, stepOne: s1.id, applied: answer.applied, state: stateOf(wf.id) });
} else if (phase === "crash") {
	const id = input.workflowId!;
	const s3 = addStep(id, "QA- step three, its launch with the broker when the hub stops");
	// Not awaited: the broker holds the request, and this process exits before it answers. The engine's own launch
	// keeps the step pending until the broker answers, which is what a restart finds.
	void startWorkflow(id, cfg, log, [s3.id]).catch(() => {});
	setTimeout(() => {
		out({ stepId: s3.id, stepStatus: getStep(s3.id)?.status ?? null, state: stateOf(id) });
	}, 400);
} else if (phase === "resume") {
	const id = input.workflowId!;
	const stepId = input.stepId!;
	const repairs = runRestartRepairs(log);
	const stepBefore = getStep(stepId)?.status ?? null;
	const before = stateOf(id);
	await startWorkflow(id, cfg, log, [stepId]);
	out({ repairs, stepBefore, before, stepStatus: getStep(stepId)?.status ?? null, state: stateOf(id) });
} else {
	process.stderr.write(`unknown phase: ${phase}\n`);
	process.exit(2);
}

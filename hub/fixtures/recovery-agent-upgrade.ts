/**
 * One life of a hub, for the upgrade case of recovery-agent-upgrade.test.ts: a process that opens the database it is
 * given (one made before the Failure recovery's agent and the step's record existed) and prints what the workflow and
 * its step read as. It prints the line `RESULT <json>` and exits.
 *
 *   node recovery-agent-upgrade.ts read <json {workflowId, stepId}>
 */
import "../test-setup.ts";
import { getStep, getWorkflow } from "../db.ts";

const [phase, rawInput] = process.argv.slice(2);
const input = JSON.parse(rawInput ?? "{}") as { workflowId: string; stepId: string };
if (phase !== "read") throw new Error(`unknown phase ${phase}`);

const workflow = getWorkflow(input.workflowId);
const step = getStep(input.stepId);
if (!workflow || !step) throw new Error("the workflow or its step did not survive the upgrade");
const result = {
	recoveryRunner: "recoveryRunner" in workflow ? workflow.recoveryRunner : "missing",
	recoveryModel: workflow.recoveryModel,
	ranWith: "ranWith" in step ? step.ranWith : "missing",
	status: workflow.status,
};
console.log(`RESULT ${JSON.stringify(result)}`);

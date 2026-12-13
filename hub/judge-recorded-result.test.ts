/**
 * The judge of a session that cannot read the hub's results folder gets the
 * result the hub recorded (runner.ts, `recordedResultPreamble`).
 *
 * Step results are kept under TARGET_HOME/steps/<agent>, outside the workdir,
 * and the judge is told to check the real artifacts rather than the thread. A
 * session without bypassPermissions (or in a container) cannot read that folder,
 * so a strict judge rejected a correct answer it could see but not find "saved"
 * (found by the Target memory QA, case C7: an acceptEdits haiku judge). The hub
 * now hands such a judge its own record; a bypassPermissions judge on the host
 * gets exactly the prompt it got before.
 *
 * Same throwaway HOME/TARGET_HOME/AWB_HOME + real-awb-hook convention as
 * context-step.test.ts: `hookRuntime` reads the hook's permission mode.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-judge-recorded-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");

const { createAwbHook } = await import("./awb.ts");
const { getStep, insertWorkflow } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { composeStepInput, judgeInput } = await import("./runner.ts");
const { addStep, onStepResult, startWorkflow } = await import("./workflow.ts");

const cfg = loadConfig();
const silent = () => {};
let seq = 0;

/** Every input the fake broker received, newest last. */
const inputs: string[] = [];
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
		inputs.push(String(body.input ?? ""));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerAddress = broker.address();
if (!brokerAddress || typeof brokerAddress === "string") throw new Error("fake broker did not bind");
const brokerPort = brokerAddress.port;
test.after(() => {
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

function pointAwbAtBroker(): void {
	const file = path.join(String(process.env.AWB_HOME), "hooks.json");
	const config = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
	config.port = brokerPort;
	fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

/** A one-step judged workflow on a real awb hook with this permission mode, dispatching to the fake broker. */
function judgedWorkflow(permissionMode: "acceptEdits" | "bypassPermissions" | null) {
	inputs.length = 0;
	const id = `judge-rec-wf-${++seq}`;
	const agentName = `judge-rec-agent-${seq}`;
	const hook = createAwbHook(agentName, path.join(tmpHome, "work", agentName), "{{payload}}", {
		runner: "claude",
		...(permissionMode ? { permissionMode } : {}),
	});
	pointAwbAtBroker();
	const workflow = insertWorkflow({
		id,
		name: `judge recorded ${id}`,
		agentName,
		hookUrl: hook.hookUrl.replace(/:\d+\//, `:${brokerPort}/`),
		secret: hook.secret,
		mdPath: path.join(tmpHome, `${id}.md`),
		conversationContext: null,
	});
	const step = addStep(id, "Copy the sentence that mentions read_memory.", {
		acceptanceCriteria: "The answer contains read_memory.",
		useSubagent: false,
		maxRetries: 0,
	});
	return { workflow, step };
}

const ANSWER = "The operator keeps standing rules … read it with the Target MCP tool `read_memory` …";

async function runToJudge(workflowId: string, stepId: string): Promise<string> {
	await startWorkflow(workflowId, cfg, silent, [stepId]);
	await onStepResult(stepId, { ok: true, result: ANSWER, sessionId: "sess-1" }, cfg, silent);
	assert.equal(getStep(stepId)?.phase, "judge");
	assert.equal(inputs.length, 2, "exec then judge");
	return inputs[1];
}

test("an acceptEdits judge (it cannot read TARGET_HOME/steps) gets the result the hub recorded, then the usual verdict prompt", async () => {
	const { workflow, step } = judgedWorkflow("acceptEdits");
	const judge = await runToJudge(workflow.id, step.id);
	assert.match(judge, /^Your permissions do not let you read the hub's results folder/);
	assert.ok(judge.includes(`----- BEGIN STEP RESULT -----\n${ANSWER}\n----- END STEP RESULT -----`), judge);
	assert.ok(judge.endsWith(judgeInput("The answer contains read_memory.", false)), "the verdict prompt itself is unchanged");
	assert.doesNotMatch(judge, /another session/, "it resumes the run it grades, so it is not told it ran elsewhere");
});

test("a Read-only judge (no permission mode on the hook) gets it too", async () => {
	const { workflow, step } = judgedWorkflow(null);
	const judge = await runToJudge(workflow.id, step.id);
	assert.ok(judge.includes("----- BEGIN STEP RESULT -----"));
});

test("a bypassPermissions judge on the host gets exactly the prompt it got before", async () => {
	const { workflow, step } = judgedWorkflow("bypassPermissions");
	const judge = await runToJudge(workflow.id, step.id);
	assert.equal(judge, judgeInput("The answer contains read_memory.", false));
});

test("composeStepInput: the preamble only in judge mode with judgeCannotReadResults; an empty result says so; never on an exec prompt", async () => {
	const { workflow, step } = judgedWorkflow("acceptEdits");
	const stored = { ...getStep(step.id)!, result: null };
	const plain = composeStepInput(stored, workflow, { mode: "judge" });
	assert.equal(plain, judgeInput("The answer contains read_memory.", false));
	const withRecord = composeStepInput(stored, workflow, { mode: "judge", judgeCannotReadResults: true });
	assert.ok(withRecord.includes("----- BEGIN STEP RESULT -----\n(it reported no result)\n----- END STEP RESULT -----"));
	const exec = composeStepInput(stored, workflow, { mode: "exec", judgeCannotReadResults: true });
	assert.doesNotMatch(exec, /BEGIN STEP RESULT/);
	const long = { ...stored, result: "x".repeat(20 * 1024) };
	assert.match(composeStepInput(long, workflow, { mode: "judge", judgeCannotReadResults: true }), /cut to its first 16 KiB/);
});

/**
 * A database from before the Failure recovery's agent and the step's record (contracts B5 and B6) opens with the new
 * values as null: the workflow's recovery agent is the workflow's own, and no step has a record of its last run.
 *
 * The upgrade is a real process restart: this test makes a workflow with a finished step in one process, takes the two
 * columns away (what a database from before this change has), closes it, and reads the rows in a new process
 * (fixtures/recovery-agent-upgrade.ts), which runs the migration when it opens the database.
 */
import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-recovery-agent-upgrade-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });
// No broker is called: the workflow only has its row and a finished step.
fs.writeFileSync(path.join(awbHome, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: 1, hooks: {} }));

const { closeDatabase, open, setStepRanWith } = await import("./db.ts");
const { addStep, createWorkflow } = await import("./workflow.ts");

const fixture = path.join(import.meta.dirname, "fixtures", "recovery-agent-upgrade.ts");
const execFileAsync = promisify(execFile);

test("a database from before this change opens with the recovery agent and the step's record as null, in a new process", async () => {
	const wf = createWorkflow("QA- upgrade", { workdir: path.join(tmpHome, "wd"), runner: "claude", effort: "high" });
	const step = addStep(wf.id, "QA- a step that finished before the upgrade");
	setStepRanWith(step.id, { runner: "claude", model: null, effort: "high" });

	// The database as this hub's earlier version left it: the two columns of this change are not there.
	open().exec("ALTER TABLE workflows DROP COLUMN recovery_runner; ALTER TABLE steps DROP COLUMN ran_with;");
	closeDatabase();

	const { stdout } = await execFileAsync(process.execPath, [fixture, "read", JSON.stringify({ workflowId: wf.id, stepId: step.id })], {
		env: process.env,
	});
	const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
	assert.ok(line, `the new process printed its result: ${stdout}`);
	const result = JSON.parse(line.slice("RESULT ".length)) as Record<string, unknown>;
	assert.equal(result.recoveryRunner, null, "the recovery agent is the workflow's own");
	assert.equal(result.recoveryModel, null, "its model is the CLI default, as before");
	assert.equal(result.ranWith, null, "the step has no record of its last run");
	assert.equal(result.status, "draft", "the workflow opens as it was");
});

test.after(() => {
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

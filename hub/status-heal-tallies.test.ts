/**
 * Tests for the counts the read-path status heal works from (`listStepTallies`,
 * db.ts) and for its cost. `healSettledStatuses` (workflow.ts) runs on every
 * workflow GET, which the UI polls every 2s. It used to load every step of every
 * workflow, descriptions and results included, to look at their statuses: with
 * 589 workflows and 7,907 steps that was over half a second per request.
 *
 * What the heal decides is pinned in workflow.test.ts, status-override.test.ts
 * and workflow-completed.test.ts, which are unchanged. Here: the counts match
 * `stepProgress`, and the number of queries does not grow with the workflows.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-heal-tallies-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude");

const { getWorkflow, insertStep, insertWorkflow, listStepTallies, open, setWorkflowStatus, stepProgress } = await import("./db.ts");
const { loadConfig } = await import("./config.ts");
const { expireStale } = await import("./workflow.ts");

const cfg = loadConfig();
const silent = () => {};
let seq = 0;

interface SeedStep {
	status: "pending" | "queued" | "running" | "waiting" | "done" | "failed";
	kind?: "context";
	retryCount?: number;
}

function seed(status: "draft" | "running" | "completed" | "failed", steps: SeedStep[]): string {
	seq += 1;
	const id = `wf-tally-${seq}`;
	insertWorkflow({
		id,
		name: id,
		agentName: `tally-agent-${seq}`,
		hookUrl: "http://127.0.0.1:1/hook",
		secret: "s",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	for (const step of steps) {
		const inserted = insertStep(id, `a step of ${id}`);
		open()
			.prepare("UPDATE steps SET status = ?, retry_count = ?, kind = COALESCE(?, kind) WHERE id = ?")
			.run(step.status, step.retryCount ?? 0, step.kind ?? null, inserted.id);
	}
	setWorkflowStatus(id, status);
	return id;
}

const tallyOf = (id: string) => listStepTallies().find((t) => t.workflowId === id)!;

test("the counts cover every step status, with the context step only in inFlight and pending", () => {
	const id = seed("running", [
		{ status: "pending", kind: "context" },
		{ status: "pending" },
		{ status: "pending", retryCount: 1 },
		{ status: "queued" },
		{ status: "running" },
		{ status: "waiting" },
		{ status: "done" },
		{ status: "done" },
		{ status: "failed" },
	]);
	assert.deepEqual(tallyOf(id), {
		workflowId: id,
		status: "running",
		inFlight: 3,
		pending: 3,
		pendingRetry: 1,
		total: 8,
		done: 2,
		failed: 1,
	});
	const { total, done, failed } = stepProgress(id);
	assert.deepEqual({ total, done, failed }, { total: 8, done: 2, failed: 1 }, "the same counts as stepProgress");
});

test("a workflow without steps, or with only its context step, counts as zero work", () => {
	const empty = seed("draft", []);
	assert.deepEqual(tallyOf(empty), {
		workflowId: empty,
		status: "draft",
		inFlight: 0,
		pending: 0,
		pendingRetry: 0,
		total: 0,
		done: 0,
		failed: 0,
	});
	const contextOnly = tallyOf(seed("draft", [{ status: "done", kind: "context" }]));
	assert.equal(contextOnly.total, 0);
	assert.equal(contextOnly.done, 0);
});

test("one sweep heals the workflows that are off and leaves the others", () => {
	const stuck = seed("running", [{ status: "done", kind: "context" }, { status: "done" }]);
	const redBar = seed("completed", [{ status: "done" }, { status: "failed" }]);
	const emptied = seed("running", []);
	const right = seed("completed", [{ status: "done" }]);
	const working = seed("running", [{ status: "done" }, { status: "running" }]);
	const retrying = seed("running", [{ status: "done" }, { status: "pending", retryCount: 1 }]);
	expireStale(cfg, silent);
	assert.equal(getWorkflow(stuck)?.status, "completed");
	assert.equal(getWorkflow(redBar)?.status, "failed");
	assert.equal(getWorkflow(emptied)?.status, "draft");
	assert.equal(getWorkflow(right)?.status, "completed");
	assert.equal(getWorkflow(working)?.status, "running");
	assert.equal(getWorkflow(retrying)?.status, "running");
});

test("a sweep with nothing to heal runs the same number of queries for 5 workflows as for 60", () => {
	const db = open();
	const sweepQueries = (): number => {
		expireStale(cfg, silent); // settle whatever earlier tests left
		const real = db.prepare;
		let count = 0;
		db.prepare = function (this: typeof db, sql: string) {
			count += 1;
			return real.call(this, sql);
		} as typeof db.prepare;
		try {
			expireStale(cfg, silent);
		} finally {
			db.prepare = real;
		}
		return count;
	};
	for (let i = 0; i < 5; i += 1) seed("completed", [{ status: "done" }, { status: "done" }]);
	const few = sweepQueries();
	for (let i = 0; i < 55; i += 1) seed("completed", [{ status: "done" }, { status: "done" }]);
	assert.equal(sweepQueries(), few);
	assert.ok(few > 0, "the count sees the sweep's queries");
});

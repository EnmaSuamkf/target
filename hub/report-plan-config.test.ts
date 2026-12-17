/**
 * `reportPlan` (workflow.ts) decides with the effective report config
 * (remote-config.ts `loadEffectiveReportConfig`), like every other emit.
 *
 * The bug: it read the legacy config (`loadReportConfig`), so a hub linked
 * only by device link — no legacy TARGET_REPORT_URL — never queued a
 * `workflow.plan`, and the dashboard drew its workflows without steps. An
 * unlinked hub must behave exactly as before: plans go out with a legacy URL
 * and nothing is queued without one.
 *
 * `reportPlan` is internal; it is reached here the two ways the hub reaches
 * it: the startup announce (`announceWorkflows`) and any change that rewrites
 * the progress file (`renameWorkflow` → `writeStatusMd`).
 *
 * Runs against a throwaway TARGET_HOME/AWB_HOME; nothing is sent anywhere —
 * the events stay in the durable queue, which is what these tests read.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-report-plan-config-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
delete process.env.TARGET_REPORT_URL;
delete process.env.TARGET_REPORT_TOKEN;

const { getReportedDigests, insertStep, insertWorkflow, open, pendingReportEvents } = await import("./db.ts");
const { announceWorkflows, renameWorkflow, resetPlanDigestCacheForTests } = await import("./workflow.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { loadEffectiveReportConfig } = await import("./remote-config.ts");
const { loadReportConfig } = await import("./config.ts");

test.after(() => {
	deleteDeviceLink();
});

let seq = 0;

/** A workflow with one pending step, wired straight into the DB (no awb hook). */
function makeWorkflow(): string {
	const id = `wf-plan-${++seq}`;
	insertWorkflow({
		id,
		name: `Plan workflow ${seq}`,
		agentName: `agent-plan-${seq}`,
		hookUrl: "http://127.0.0.1:1/hook",
		secret: "s3cret",
		mdPath: path.join(tmpHome, `${id}.md`),
	});
	insertStep(id, "the only step");
	return id;
}

function plansOf(workflowId: string): any[] {
	return pendingReportEvents(10_000)
		.filter((e) => e.kind === "workflow.plan" && e.workflowId === workflowId)
		.map((e) => JSON.parse(e.payload));
}

function clearQueue(): void {
	open().prepare("DELETE FROM report_events").run();
}

function setLegacyUrl(on: boolean): void {
	if (on) {
		process.env.TARGET_REPORT_URL = "https://legacy.example.com/ingest";
		process.env.TARGET_REPORT_TOKEN = "legacy-token";
	} else {
		delete process.env.TARGET_REPORT_URL;
		delete process.env.TARGET_REPORT_TOKEN;
	}
}

/** Links the hub with an active `ingest:write` credential (no legacy URL involved). */
function link(): void {
	deleteDeviceLink();
	beginDeviceLink({ origin: "https://server.example", deviceName: "report-plan" });
	activateDeviceCredential({ deviceId: "dev_report_plan", deviceSecret: "secret", scopes: ["ingest:write"], credentialVersion: 1 });
}

test("unlinked hub with a legacy URL: workflow.plan goes out, as before", () => {
	deleteDeviceLink();
	setLegacyUrl(true);
	clearQueue();
	const workflowId = makeWorkflow();

	announceWorkflows();

	const plans = plansOf(workflowId);
	assert.equal(plans.length, 1);
	assert.equal(plans[0].name, "Plan workflow 1");
	assert.ok(getReportedDigests(workflowId).plan, "the plan digest is persisted");

	clearQueue();
	renameWorkflow(workflowId, "Plan workflow 1, renamed");
	assert.equal(plansOf(workflowId).at(-1)?.name, "Plan workflow 1, renamed", "a change re-sends the plan");
});

test("unlinked hub without a legacy URL: nothing is queued, as before", () => {
	deleteDeviceLink();
	setLegacyUrl(false);
	clearQueue();
	const workflowId = makeWorkflow();

	announceWorkflows();
	renameWorkflow(workflowId, "Still not reported");

	assert.equal(pendingReportEvents(10_000).length, 0);
	assert.equal(getReportedDigests(workflowId).plan, null, "no digest, so a later enable still sends it");
});

test("device-linked hub without a legacy URL: workflow.plan goes out through the link", () => {
	setLegacyUrl(false);
	link();
	try {
		// The premise: the legacy config is off, the effective one is on.
		assert.equal(loadReportConfig().enabled, false);
		const effective = loadEffectiveReportConfig();
		assert.equal(effective.enabled, true);
		assert.equal(effective.url, "https://server.example/ingest");

		clearQueue();
		resetPlanDigestCacheForTests();
		const workflowId = makeWorkflow();

		announceWorkflows();
		const plans = plansOf(workflowId);
		assert.equal(plans.length, 1, "the startup announce sends the plan");
		assert.equal(plans[0].steps.length, 1);
		assert.ok(getReportedDigests(workflowId).plan);

		clearQueue();
		renameWorkflow(workflowId, "Linked and renamed");
		assert.equal(plansOf(workflowId).at(-1)?.name, "Linked and renamed", "a change re-sends the plan");

		// And it is deduplicated as before: nothing more without a change.
		clearQueue();
		announceWorkflows();
		assert.equal(plansOf(workflowId).length, 0);
	} finally {
		deleteDeviceLink();
	}
});

test("a link that is not active blocks the legacy URL for plans too, like every other emit", () => {
	setLegacyUrl(true);
	deleteDeviceLink();
	beginDeviceLink({ origin: "https://server.example", deviceName: "report-plan-pending" });
	try {
		assert.equal(loadEffectiveReportConfig().enabled, false);
		clearQueue();
		const workflowId = makeWorkflow();
		announceWorkflows();
		renameWorkflow(workflowId, "Pending link");
		assert.equal(plansOf(workflowId).length, 0);
	} finally {
		deleteDeviceLink();
		setLegacyUrl(false);
	}
});

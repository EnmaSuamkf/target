/**
 * The hub UI and the `quota_wait` workflow status (usage protection, milestone
 * 2 D5): the minimal mapping — a neutral "Quota wait" badge, an ACTIVE status
 * (not finished, not failed) wherever the UI switches on status, and filters
 * that keep working. The wait panel and its controls (milestone 3) are covered
 * by hub/ui-quota-wait-panel.test.ts.
 *
 * Pure helpers are imported directly; components are checked at source level,
 * like the other ui-*.test.ts files.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { Workflow } from "./ui/src/api/types.ts";

const { STATUS_ORDER, filterAndSort, isArchivable, presentStatuses } = await import("./ui/src/lib/workflowFilter.ts");
const { countFilterOptions, DEFAULT_FILTER_STATE } = await import("./ui/src/lib/workflowFilterView.ts");
const { startActionFor } = await import("./ui/src/api/types.ts");
const { workflowRunActive } = await import("./ui/src/lib/stepSelection.ts");
const { scheduleAvailability } = await import("./ui/src/lib/scheduleForm.ts");
const { statusLabel } = await import("./ui/src/lib/statusLabel.ts");

const uiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui");
const read = (rel: string): string => fs.readFileSync(path.join(uiRoot, rel), "utf8");

function wf(id: string, status: Workflow["status"]): Workflow {
	return {
		id,
		name: `wf ${id}`,
		agentName: `agent-${id}`,
		status,
		origin: "local",
		archivedAt: null,
		schedule: null,
		nextRunAt: null,
		adoptedSessionId: null,
		updatedAt: "2026-12-19T00:00:00.000Z",
		createdAt: "2026-12-19T00:00:00.000Z",
		target: null,
		milestone: null,
		plannerOf: null,
	} as unknown as Workflow;
}

test("the badge: a neutral grey 'Quota wait' pill without a dot", () => {
	assert.equal(statusLabel("quota_wait"), "Quota wait");
	assert.equal(statusLabel("running"), "running", "every other status keeps its own text");
	const badge = read("src/components/Badge.tsx");
	assert.match(badge, /\{label \?\? statusLabel\(status\)\}/);
	const showDot = /const showDot =([\s\S]*?);/.exec(badge)?.[1] ?? "";
	assert.ok(!showDot.includes("quota_wait"), "no dot: nothing runs while it waits");
	const css = read("src/styles/global.css");
	const rule = /\.badge--quota_wait \{([^}]*)\}/.exec(css)?.[1] ?? "";
	assert.match(rule, /var\(--gray-/, "neutral grey");
	assert.doesNotMatch(rule, /danger|success|warn|attention|info|recovery/, "not a coloured state");
});

test("an active status: sorted with the running ones, no Start, a run in flight, not archivable, not schedulable", () => {
	assert.equal(typeof STATUS_ORDER.quota_wait, "number");
	assert.ok(STATUS_ORDER.quota_wait > STATUS_ORDER.running);
	assert.ok(STATUS_ORDER.quota_wait < STATUS_ORDER.paused);
	assert.ok(STATUS_ORDER.quota_wait < STATUS_ORDER.failed, "never with the failed ones");
	assert.ok(STATUS_ORDER.quota_wait < STATUS_ORDER.completed, "never with the finished ones");
	assert.equal(startActionFor("quota_wait"), null, "the deferred launch resumes by itself");
	assert.equal(workflowRunActive("quota_wait", []), true, "the selection is not shrunk under it");
	assert.equal(isArchivable(wf("a", "quota_wait")), false, "no finished-work control is offered");
	const availability = scheduleAvailability(wf("a", "quota_wait"));
	assert.equal(availability.mode, "disabled");
	assert.match(availability.reason ?? "", /waiting for quota/);
});

test("the filters keep working: a 'Quota wait' tab offered only while something waits", () => {
	const all = [wf("a", "running"), wf("b", "quota_wait"), wf("c", "failed"), wf("d", "completed")];
	assert.deepEqual(
		filterAndSort(all, "", "quota_wait", "all").map((w) => w.id),
		["b"],
	);
	assert.deepEqual(
		filterAndSort(all, "", "running", "all").map((w) => w.id),
		["a"],
		"running is not quota_wait",
	);
	assert.deepEqual(
		filterAndSort(all, "", "all", "all").map((w) => w.id),
		["a", "b", "c", "d"],
		"listed after running, before failed and completed",
	);
	assert.deepEqual(presentStatuses(all), ["running", "quota_wait", "failed", "completed"]);
	const counts = countFilterOptions(all, DEFAULT_FILTER_STATE);
	assert.equal(counts.status.quota_wait, 1);
	assert.equal(counts.status.running, 1);
	assert.equal(counts.status.all, 4);
	const filters = read("src/views/WorkflowFilters.tsx");
	assert.match(filters, /quota_wait: "Quota wait"/);
	assert.match(filters, /OCCASIONAL_STATUSES[^;]*"quota_wait"/);
});

test("milestone 3 builds on this mapping: the wait panel reads quotaWait and rechecks through the G4 route", () => {
	assert.match(read("src/api/client.ts"), /\/quota-wait\/recheck/);
	assert.match(read("src/views/WorkflowDetail.tsx"), /<QuotaWaitPanel/);
	assert.match(read("src/App.tsx"), /onRecheckQuotaWait=\{handleRecheckQuotaWait\}/);
});

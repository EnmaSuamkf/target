/**
 * HTTP tests for the Targets routes (server.ts): /api/targets and its
 * milestone, release, log and planner routes, PATCH /api/workflows/:id/milestone,
 * `milestoneId` on POST /api/workflows and on the clone route, and the Targets
 * fields of publicWorkflow. Every route is checked for its happy path, its error
 * codes, 401 without auth, and 403 on a linked hub whose owner lacks
 * `client.targets.manage`.
 *
 * Same throwaway-TARGET_HOME convention as pipelines-routes.test.ts: one server
 * on port 0, one account, tests run in order and share state.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-targets-routes-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
// Every hook created here points at a closed port: an operator note wakes the
// Target's planner (target-wake.ts), and that dispatch must never reach a real
// broker (awb's default port is the live one's).
fs.writeFileSync(path.join(tmpHome, "hooks.json"), JSON.stringify({ port: 1, hooks: {} }));

const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");

const cfg = loadConfig();
const server = createServer(cfg, () => {});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind a port");
const baseUrl = `http://127.0.0.1:${address.port}`;

test.after(() => {
	deleteDeviceLink();
	server.close();
});

const PASSWORD = "correct horse battery";
let sessionCookie = "";

type Auth = "bearer" | "session" | "none";

async function call(
	method: string,
	route: string,
	body?: unknown,
	auth: Auth = "bearer",
): Promise<{ status: number; json: any; text: string }> {
	const headers: Record<string, string> = {};
	if (body !== undefined) headers["content-type"] = "application/json";
	if (auth === "bearer") headers.authorization = `Bearer ${cfg.adminToken}`;
	if (auth === "session") headers.cookie = sessionCookie;
	const res = await fetch(`${baseUrl}${route}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { status: res.status, json, text };
}

/** Links the hub with an owner holding exactly `permissions` (enforced mode). */
function linkWith(permissions: string[]): void {
	deleteDeviceLink();
	beginDeviceLink({ origin: "https://server.example", deviceName: "targets-routes" });
	activateDeviceCredential({ deviceId: "dev_targets", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
	recordOwnerSnapshot({ id: "owner_targets", permissions, granted: { groups: [] } }, "dev_targets", "https://server.example");
}

const workdir = path.join(tmpHome, "work");
fs.mkdirSync(workdir, { recursive: true });

/** A never-started workflow, created through the API. */
async function newWorkflow(name: string, extra: Record<string, unknown> = {}): Promise<any> {
	const res = await call("POST", "/api/workflows", { name, runner: "claude", workdir, ...extra });
	assert.equal(res.status, 200, res.text);
	return res.json.workflow;
}

async function detail(targetId: string): Promise<any> {
	const res = await call("GET", `/api/targets/${targetId}`);
	assert.equal(res.status, 200, res.text);
	return res.json.target;
}

async function workflow(id: string): Promise<any> {
	const res = await call("GET", `/api/workflows/${id}`);
	assert.equal(res.status, 200, res.text);
	return res.json.workflow;
}

function titles(target: any): [string, number][] {
	return target.milestones.map((m: any) => [m.title, m.position]);
}

/** Ids shared by the tests below, in the order they create them. */
const ids: Record<string, string> = {};

test("first-run setup signs the browser in", async () => {
	const res = await fetch(`${baseUrl}/api/auth/setup`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password: PASSWORD }),
	});
	assert.equal(res.status, 200);
	const setCookie = res.headers.getSetCookie().find((c) => c.startsWith("target_session="));
	assert.ok(setCookie, "setup sets the session cookie");
	sessionCookie = setCookie.split(";")[0];
});

test("every Targets route is 401 login_required without auth", async () => {
	const routes: [string, string, unknown?][] = [
		["GET", "/api/targets"],
		["POST", "/api/targets", { name: "x" }],
		["GET", "/api/targets/t1"],
		["PATCH", "/api/targets/t1", { goal: "x" }],
		["DELETE", "/api/targets/t1"],
		["POST", "/api/targets/t1/milestones", { title: "x" }],
		["PATCH", "/api/targets/t1/milestones/m1", { title: "x" }],
		["DELETE", "/api/targets/t1/milestones/m1"],
		["PUT", "/api/targets/t1/milestones/order", { milestoneIds: [] }],
		["POST", "/api/targets/t1/releases", { milestoneId: "m1", version: "v1" }],
		["POST", "/api/targets/t1/log", { kind: "operator", message: "x" }],
		["PUT", "/api/targets/t1/planner", { workflowId: null }],
		["POST", "/api/targets/t1/planner/pause"],
		["POST", "/api/targets/t1/planner/resume"],
		["POST", "/api/targets/t1/start"],
		["POST", "/api/targets/t1/pause"],
		["PATCH", "/api/workflows/w1/milestone", { milestoneId: null }],
	];
	for (const [method, route, body] of routes) {
		const res = await call(method, route, body, "none");
		assert.equal(res.status, 401, `${method} ${route}`);
		assert.equal(res.json.error, "login_required", `${method} ${route}`);
	}
	assert.deepEqual((await call("GET", "/api/targets")).json.targets, [], "nothing was created");
});

test("Targets CRUD: create, list, detail, update and validation", async () => {
	const created = await call("POST", "/api/targets", { name: "T1" });
	assert.equal(created.status, 201, created.text);
	const target = created.json.target;
	ids.t1 = target.id;
	assert.deepEqual(Object.keys(target).sort(), [
		"archivedAt",
		"createdAt",
		"displayStatus",
		"doneCriteria",
		"goal",
		"id",
		"instructions",
		"log",
		"milestones",
		"name",
		"pause",
		"pauseAction",
		"planner",
		"plannerPaused",
		"queuedWakes",
		"releaseTagPattern",
		"releases",
		"start",
		"status",
		"updatedAt",
		"workdirs",
	]);
	assert.deepEqual(target.queuedWakes, [], "nothing is waiting for a planner");
	assert.equal(target.status, "draft");
	assert.equal(target.displayStatus, "draft");
	assert.equal(target.planner, null);
	assert.deepEqual(target.milestones, []);

	// A session caller may create too.
	const bySession = await call("POST", "/api/targets", { name: "T-session", goal: "from the UI" }, "session");
	assert.equal(bySession.status, 201, bySession.text);
	ids.tSession = bySession.json.target.id;

	const list = await call("GET", "/api/targets");
	assert.equal(list.status, 200);
	const item = list.json.targets.find((t: any) => t.id === ids.t1);
	assert.deepEqual(item, {
		id: ids.t1,
		name: "T1",
		status: "draft",
		displayStatus: "draft",
		plannerPaused: false,
		plannerWorkflowId: null,
		milestoneCount: 0,
		milestonesDone: 0,
		milestoneStatuses: [],
		currentMilestone: null,
		updatedAt: item.updatedAt,
		archivedAt: null,
	});
	assert.deepEqual(
		(await call("GET", "/api/targets?q=from%20the")).json.targets.map((t: any) => t.id),
		[ids.tSession],
		"?q matches the goal",
	);

	const patched = await call("PATCH", `/api/targets/${ids.t1}`, {
		goal: "Ship Targets",
		doneCriteria: "QA green",
		instructions: "No docker",
		releaseTagPattern: "t-v0.N.0",
		workdirs: ["/tmp/a"],
		status: "active",
	});
	assert.equal(patched.status, 200, patched.text);
	assert.equal(patched.json.target.goal, "Ship Targets");
	assert.equal(patched.json.target.doneCriteria, "QA green");
	assert.equal(patched.json.target.instructions, "No docker");
	assert.equal(patched.json.target.releaseTagPattern, "t-v0.N.0");
	assert.deepEqual(patched.json.target.workdirs, ["/tmp/a"]);
	assert.equal(patched.json.target.status, "active");
	assert.ok(Object.hasOwn(patched.json.target, "start"), "PATCH answers the detail with its start field");

	const badStatus = await call("PATCH", `/api/targets/${ids.t1}`, { status: "paused" });
	assert.equal(badStatus.status, 400);
	assert.equal(badStatus.json.error, "invalid_target");
	assert.equal(badStatus.json.errors[0].field, "status");
	const noName = await call("POST", "/api/targets", { goal: "nameless" });
	assert.equal(noName.status, 400);
	assert.equal(noName.json.error, "invalid_target");
	assert.ok(Array.isArray(noName.json.errors));
	assert.equal((await call("POST", "/api/targets", { name: "x", status: "nope" })).json.error, "invalid_target");
	assert.equal((await call("GET", "/api/targets?archived=sometimes")).status, 400);

	const unknownTargetCalls: [string, unknown?][] = [["GET"], ["PATCH", { goal: "x" }], ["DELETE"]];
	for (const [method, body] of unknownTargetCalls) {
		const res = await call(method, "/api/targets/no-such-target", body);
		assert.equal(res.status, 404, method);
		assert.equal(res.json.error, "unknown_target", method);
	}

	// Archive hides it from the default list.
	await call("PATCH", `/api/targets/${ids.tSession}`, { archived: true });
	assert.ok(!(await call("GET", "/api/targets")).json.targets.some((t: any) => t.id === ids.tSession));
	assert.ok((await call("GET", "/api/targets?archived=only")).json.targets.some((t: any) => t.id === ids.tSession));
});

test("milestones: add, insert at a position, reorder, edit, skip and delete", async () => {
	const t = ids.t1;
	for (const title of ["M1", "M2", "M3"]) {
		const res = await call("POST", `/api/targets/${t}/milestones`, { title });
		assert.equal(res.status, 201, res.text);
		ids[title] = res.json.milestone.id;
		assert.equal(res.json.milestone.status, "planned");
		assert.equal(res.json.milestone.createdBy, "operator");
	}
	const m0 = await call("POST", `/api/targets/${t}/milestones`, { title: "M0", position: 1, createdBy: "planner" });
	assert.equal(m0.status, 201);
	ids.M0 = m0.json.milestone.id;
	assert.equal(m0.json.milestone.position, 1);
	assert.equal(m0.json.milestone.createdBy, "planner");
	assert.deepEqual(titles(m0.json.target), [["M0", 1], ["M1", 2], ["M2", 3], ["M3", 4]]);
	assert.equal((await call("POST", `/api/targets/${t}/milestones`, { title: "" })).json.error, "invalid_target");
	assert.equal((await call("POST", `/api/targets/${t}/milestones`, { title: "x", position: 0 })).status, 400);
	assert.equal((await call("POST", "/api/targets/no-such-target/milestones", { title: "x" })).json.error, "unknown_target");

	const reordered = await call("PUT", `/api/targets/${t}/milestones/order`, {
		milestoneIds: [ids.M1, ids.M2, ids.M3, ids.M0],
	});
	assert.equal(reordered.status, 200, reordered.text);
	assert.deepEqual(titles(reordered.json.target), [["M1", 1], ["M2", 2], ["M3", 3], ["M0", 4]]);
	const missing = await call("PUT", `/api/targets/${t}/milestones/order`, { milestoneIds: [ids.M1, ids.M2, ids.M3] });
	assert.equal(missing.status, 400);
	assert.equal(missing.json.error, "invalid_target");
	assert.deepEqual(titles(await detail(t)), [["M1", 1], ["M2", 2], ["M3", 3], ["M0", 4]], "a refused reorder changes nothing");

	const edited = await call("PATCH", `/api/targets/${t}/milestones/${ids.M3}`, { title: "M3 edited", description: "more" });
	assert.equal(edited.status, 200, edited.text);
	assert.equal(edited.json.milestone.title, "M3 edited");
	assert.equal(edited.json.milestone.description, "more");
	const skipped = await call("PATCH", `/api/targets/${t}/milestones/${ids.M3}`, { skipped: true });
	assert.equal(skipped.json.milestone.status, "skipped");
	const unskipped = await call("PATCH", `/api/targets/${t}/milestones/${ids.M3}`, { skipped: false });
	assert.equal(unskipped.json.milestone.status, "planned");
	assert.equal((await call("PATCH", `/api/targets/${t}/milestones/${ids.M3}`, { skipped: "yes" })).status, 400);
	const unknownMilestone = await call("PATCH", `/api/targets/${t}/milestones/no-such-milestone`, { title: "x" });
	assert.equal(unknownMilestone.status, 404);
	assert.equal(unknownMilestone.json.error, "unknown_milestone");

	const deleted = await call("DELETE", `/api/targets/${t}/milestones/${ids.M0}`);
	assert.equal(deleted.status, 200, deleted.text);
	assert.equal(deleted.json.ok, true);
	assert.deepEqual(titles(deleted.json.target), [["M1", 1], ["M2", 2], ["M3 edited", 3]]);
	assert.equal((await call("DELETE", `/api/targets/${t}/milestones/${ids.M0}`)).json.error, "unknown_milestone");
});

test("links: PATCH /api/workflows/:id/milestone, publicWorkflow fields and POST /api/workflows with milestoneId", async () => {
	const t = ids.t1;
	const w1 = await newWorkflow("W1");
	const w2 = await newWorkflow("W2");
	const w3 = await newWorkflow("W3");
	Object.assign(ids, { w1: w1.id, w2: w2.id, w3: w3.id });
	assert.equal(w1.target, null);
	assert.equal(w1.milestone, null);
	assert.equal(w1.milestoneOrder, null);
	assert.equal(w1.plannerOf, null);

	const l1 = await call("PATCH", `/api/workflows/${w1.id}/milestone`, { milestoneId: ids.M1, order: 1 });
	assert.equal(l1.status, 200, l1.text);
	assert.deepEqual(l1.json.workflow.target, { id: t, name: "T1", paused: false });
	assert.deepEqual(l1.json.workflow.milestone, { id: ids.M1, position: 1, title: "M1", status: "ready" });
	assert.equal(l1.json.workflow.milestoneOrder, 1);
	await call("PATCH", `/api/workflows/${w2.id}/milestone`, { milestoneId: ids.M1, order: 2 });
	await call("PATCH", `/api/workflows/${w3.id}/milestone`, { milestoneId: ids.M2 });

	const w2read = await workflow(w2.id);
	assert.deepEqual(w2read.target, { id: t, name: "T1", paused: false });
	assert.deepEqual(w2read.milestone, { id: ids.M1, position: 1, title: "M1", status: "ready" });
	assert.equal(w2read.milestoneOrder, 2);
	const m1 = (await detail(t)).milestones.find((m: any) => m.id === ids.M1);
	assert.deepEqual(
		m1.workflows.map((w: any) => [w.name, w.order, w.status]),
		[["W1", 1, "draft"], ["W2", 2, "draft"]],
	);
	assert.deepEqual(Object.keys(m1.workflows[0]).sort(), ["id", "name", "order", "progress", "status"]);
	const listed = (await call("GET", "/api/workflows")).json.workflows.find((w: any) => w.id === w2.id);
	assert.deepEqual(
		{ target: listed.target, milestone: listed.milestone, milestoneOrder: listed.milestoneOrder, plannerOf: listed.plannerOf },
		{ target: w2read.target, milestone: w2read.milestone, milestoneOrder: 2, plannerOf: null },
		"the list shows the same Target fields",
	);

	// Relink W2 to M2, unlink W3.
	const relinked = await call("PATCH", `/api/workflows/${w2.id}/milestone`, { milestoneId: ids.M2 });
	assert.equal(relinked.json.workflow.milestone.id, ids.M2);
	const unlinked = await call("PATCH", `/api/workflows/${w3.id}/milestone`, { milestoneId: null });
	assert.equal(unlinked.status, 200);
	assert.equal(unlinked.json.workflow.target, null);
	assert.equal(unlinked.json.workflow.milestone, null);
	assert.equal(unlinked.json.workflow.milestoneOrder, null);

	const unknownMilestone = await call("PATCH", `/api/workflows/${w3.id}/milestone`, { milestoneId: "no-such-milestone" });
	assert.equal(unknownMilestone.status, 404);
	assert.equal(unknownMilestone.json.error, "unknown_milestone");
	const unknownWorkflow = await call("PATCH", "/api/workflows/no-such-workflow/milestone", { milestoneId: ids.M1 });
	assert.equal(unknownWorkflow.status, 404);
	assert.equal(unknownWorkflow.json.error, "unknown_workflow");
	const noField = await call("PATCH", `/api/workflows/${w3.id}/milestone`, {});
	assert.equal(noField.status, 400);
	assert.equal(noField.json.error, "invalid_target");
	assert.equal((await call("PATCH", `/api/workflows/${w3.id}/milestone`, { milestoneId: ids.M1, order: 0 })).status, 400);

	// Created already linked.
	const w4 = await newWorkflow("W4", { milestoneId: ids.M1 });
	ids.w4 = w4.id;
	assert.deepEqual(w4.target, { id: t, name: "T1", paused: false });
	assert.equal(w4.milestone.id, ids.M1);
	assert.equal(w4.milestoneOrder, 2);
	const unknownCreate = await call("POST", "/api/workflows", { name: "nowhere", runner: "claude", workdir, milestoneId: "no-such-milestone" });
	assert.equal(unknownCreate.status, 404);
	assert.equal(unknownCreate.json.error, "unknown_milestone");
	assert.ok(!(await call("GET", "/api/workflows")).json.workflows.some((w: any) => w.name === "nowhere"));
	assert.equal(
		(await call("POST", "/api/workflows", { name: "bad", runner: "claude", workdir, milestoneId: 42 })).json.error,
		"invalid_target",
	);
});

test("planner: PUT planner, workflow_is_planner, plannerOf and workflow_in_milestone", async () => {
	const t = ids.t1;
	const planner = await newWorkflow("PLANNER");
	ids.planner = planner.id;
	const set = await call("PUT", `/api/targets/${t}/planner`, { workflowId: planner.id });
	assert.equal(set.status, 200, set.text);
	assert.deepEqual(set.json.target.planner, { workflowId: planner.id, name: "PLANNER", status: "draft" });
	assert.ok(Object.hasOwn(set.json.target, "start"), "PUT planner answers the detail with its start field");
	assert.equal((await call("GET", "/api/targets")).json.targets.find((x: any) => x.id === t).plannerWorkflowId, planner.id);

	const refused = await call("PATCH", `/api/workflows/${planner.id}/milestone`, { milestoneId: ids.M1 });
	assert.equal(refused.status, 409);
	assert.equal(refused.json.error, "workflow_is_planner");
	const read = await workflow(planner.id);
	assert.deepEqual(read.plannerOf, { id: t, name: "T1", paused: false });
	assert.equal(read.milestone, null);

	const linkedAsPlanner = await call("PUT", `/api/targets/${t}/planner`, { workflowId: ids.w1 });
	assert.equal(linkedAsPlanner.status, 409);
	assert.equal(linkedAsPlanner.json.error, "workflow_in_milestone");
	const unknown = await call("PUT", `/api/targets/${t}/planner`, { workflowId: "no-such-workflow" });
	assert.equal(unknown.status, 404);
	assert.equal(unknown.json.error, "unknown_workflow");
	const missing = await call("PUT", `/api/targets/${t}/planner`, {});
	assert.equal(missing.status, 400);
	assert.equal(missing.json.error, "invalid_target");
	assert.equal((await call("PUT", "/api/targets/no-such-target/planner", { workflowId: null })).json.error, "unknown_target");
});

test("derived milestone status follows its workflows through the API", async () => {
	const t = ids.t1;
	const statusOf = async (mid: string) => (await detail(t)).milestones.find((m: any) => m.id === mid).status;
	const listStatuses = async () => (await call("GET", "/api/targets")).json.targets.find((x: any) => x.id === t).milestoneStatuses;
	// M1: W1 + W4 (draft), M2: W2 (draft), M3: none.
	assert.deepEqual(await listStatuses(), ["ready", "ready", "planned"]);
	await call("POST", `/api/workflows/${ids.w1}/status`, { status: "completed" });
	assert.equal(await statusOf(ids.M1), "running");
	await call("POST", `/api/workflows/${ids.w4}/status`, { status: "completed" });
	assert.equal(await statusOf(ids.M1), "done");
	await call("POST", `/api/workflows/${ids.w4}/status`, { status: "failed" });
	assert.equal(await statusOf(ids.M1), "failed");
	assert.deepEqual(await listStatuses(), ["failed", "ready", "planned"]);
	await call("POST", `/api/workflows/${ids.w4}/status`, { status: "completed" });
	const list = (await call("GET", "/api/targets")).json.targets.find((x: any) => x.id === t);
	assert.equal(list.milestonesDone, 1);
	assert.deepEqual(list.currentMilestone, { id: ids.M2, position: 2, title: "M2", status: "ready" });
});

test("clone: no link without milestoneId, linked with it, unknown milestone 404", async () => {
	const plain = await call("POST", `/api/workflows/${ids.w1}/clone`, {});
	assert.equal(plain.status, 200, plain.text);
	assert.equal(plain.json.workflow.milestone, null, "a clone does not inherit the link");
	assert.equal(plain.json.workflow.target, null);
	ids.clonePlain = plain.json.workflow.id;

	const linked = await call("POST", `/api/workflows/${ids.w1}/clone`, { milestoneId: ids.M3 });
	assert.equal(linked.status, 200, linked.text);
	assert.equal(linked.json.workflow.milestone.id, ids.M3);
	assert.equal(linked.json.workflow.milestoneOrder, 1);
	ids.cloneLinked = linked.json.workflow.id;

	const unknown = await call("POST", `/api/workflows/${ids.w1}/clone`, { milestoneId: "no-such-milestone" });
	assert.equal(unknown.status, 404);
	assert.equal(unknown.json.error, "unknown_milestone");

	// DELETE a milestone that still has a workflow: 409 with the workflow ids.
	const notEmpty = await call("DELETE", `/api/targets/${ids.t1}/milestones/${ids.M3}`);
	assert.equal(notEmpty.status, 409);
	assert.equal(notEmpty.json.error, "milestone_not_empty");
	assert.deepEqual(notEmpty.json.workflowIds, [ids.cloneLinked]);

	// Deleting the linked clone takes it out of the milestone.
	assert.equal((await call("DELETE", `/api/workflows/${ids.cloneLinked}`)).status, 200);
	const m3 = (await detail(ids.t1)).milestones.find((m: any) => m.id === ids.M3);
	assert.deepEqual(m3.workflows, []);
	assert.equal(m3.status, "planned");
});

test("releases, log and planner pause/resume", async () => {
	const t = ids.t1;
	const release = await call("POST", `/api/targets/${t}/releases`, {
		milestoneId: ids.M1,
		version: "v0.1.0",
		tag: "t-v0.1.0",
		notes: "first",
		links: [{ label: "PR", url: "https://example.com/pr/1" }],
	});
	assert.equal(release.status, 201, release.text);
	assert.ok(Object.hasOwn(release.json.target, "start"), "every route that answers a Target's detail carries its start field");
	assert.equal(release.json.release.version, "v0.1.0");
	assert.equal(release.json.release.milestoneId, ids.M1);
	assert.deepEqual(release.json.release.links, [{ label: "PR", url: "https://example.com/pr/1" }]);
	assert.equal(release.json.target.releases[0].id, release.json.release.id);
	const m1 = release.json.target.milestones.find((m: any) => m.id === ids.M1);
	assert.deepEqual(m1.release, { id: release.json.release.id, version: "v0.1.0", tag: "t-v0.1.0", createdAt: release.json.release.createdAt });
	assert.equal((await call("POST", `/api/targets/${t}/releases`, { milestoneId: ids.M1 })).json.error, "invalid_target");
	assert.equal((await call("POST", `/api/targets/${t}/releases`, { milestoneId: "no-such-milestone", version: "v1" })).json.error, "unknown_milestone");

	const first = await call("POST", `/api/targets/${t}/log`, { kind: "operator", message: "operator note" });
	assert.equal(first.status, 201, first.text);
	assert.deepEqual(Object.keys(first.json.entry).sort(), ["createdAt", "id", "kind", "message", "milestoneId"]);
	// The Target is active with a planner, so the note woke it (target-wake.ts).
	assert.ok(
		first.json.target.log.some((e: any) => e.kind === "wake" && e.message === "operator note → planner (step 1)"),
		"an operator note wakes the planner",
	);
	const second = await call("POST", `/api/targets/${t}/log`, { kind: "decision", message: "decided", milestoneId: ids.M2 });
	assert.equal(second.status, 201);
	assert.deepEqual(
		second.json.target.log
			.filter((e: any) => e.kind !== "wake")
			.slice(0, 2)
			.map((e: any) => [e.kind, e.message, e.milestoneId]),
		[["decision", "decided", ids.M2], ["operator", "operator note", null]],
		"newest first",
	);
	const badKind = await call("POST", `/api/targets/${t}/log`, { kind: "gossip", message: "x" });
	assert.equal(badKind.status, 400);
	assert.equal(badKind.json.error, "invalid_target");

	const paused = await call("POST", `/api/targets/${t}/planner/pause`);
	assert.equal(paused.status, 200, paused.text);
	assert.equal(paused.json.target.plannerPaused, true);
	assert.equal(paused.json.target.displayStatus, "paused");
	assert.equal(paused.json.target.status, "active");
	assert.equal((await call("GET", "/api/targets")).json.targets.find((x: any) => x.id === t).displayStatus, "paused");
	const resumed = await call("POST", `/api/targets/${t}/planner/resume`);
	assert.equal(resumed.json.target.plannerPaused, false);
	assert.equal(resumed.json.target.displayStatus, "active");
	assert.equal((await call("POST", "/api/targets/no-such-target/planner/pause")).json.error, "unknown_target");
	assert.equal((await call("POST", "/api/targets/no-such-target/log", { kind: "operator", message: "x" })).status, 404);
});

test("403 on a linked hub whose owner lacks client.targets.manage; reads stay open", async () => {
	const t = ids.t1;
	linkWith(["client.read", "client.workflows.create"]);
	try {
		const writes: [string, string, unknown?][] = [
			["POST", "/api/targets", { name: "x" }],
			["PATCH", `/api/targets/${t}`, { goal: "x" }],
			["DELETE", `/api/targets/${t}`],
			["POST", `/api/targets/${t}/milestones`, { title: "x" }],
			["PATCH", `/api/targets/${t}/milestones/${ids.M1}`, { title: "x" }],
			["DELETE", `/api/targets/${t}/milestones/${ids.M3}`],
			["PUT", `/api/targets/${t}/milestones/order`, { milestoneIds: [ids.M1, ids.M2, ids.M3] }],
			["POST", `/api/targets/${t}/releases`, { milestoneId: ids.M1, version: "v9" }],
			["POST", `/api/targets/${t}/log`, { kind: "operator", message: "x" }],
			["PUT", `/api/targets/${t}/planner`, { workflowId: null }],
			["POST", `/api/targets/${t}/planner/pause`],
			["POST", `/api/targets/${t}/planner/resume`],
			["PATCH", `/api/workflows/${ids.w3}/milestone`, { milestoneId: ids.M3 }],
		];
		for (const [method, route, body] of writes) {
			const res = await call(method, route, body);
			assert.equal(res.status, 403, `${method} ${route}: ${res.text}`);
			assert.equal(res.json.error, "forbidden");
			assert.equal(res.json.permission, "client.targets.manage", `${method} ${route}`);
		}
		for (const route of ["/api/targets", `/api/targets/${t}`]) {
			assert.equal((await call("GET", route)).status, 200, route);
		}
		const after = await detail(t);
		assert.equal(after.milestones.length, 3, "nothing changed");
		assert.equal((await workflow(ids.w3)).milestone, null);

		// The link route also takes client.workflows.manage.
		linkWith(["client.read", "client.workflows.manage"]);
		const viaWorkflows = await call("PATCH", `/api/workflows/${ids.w3}/milestone`, { milestoneId: ids.M3 });
		assert.equal(viaWorkflows.status, 200, viaWorkflows.text);
		assert.equal(viaWorkflows.json.workflow.milestone.id, ids.M3);
		assert.equal((await call("POST", "/api/targets", { name: "x" })).status, 403);

		// And client.targets.manage alone opens every Targets write.
		linkWith(["client.read", "client.targets.manage"]);
		const viaTargets = await call("PATCH", `/api/workflows/${ids.w3}/milestone`, { milestoneId: null });
		assert.equal(viaTargets.status, 200, viaTargets.text);
		const created = await call("POST", "/api/targets", { name: "T-linked" });
		assert.equal(created.status, 201, created.text);
		assert.equal((await call("DELETE", `/api/targets/${created.json.target.id}`)).status, 200);
	} finally {
		deleteDeviceLink();
	}
});

test("DELETE /api/targets/:id unlinks its workflows and archives its planner", async () => {
	const t = ids.t1;
	const linkedBefore = [ids.w1, ids.w2, ids.w4];
	for (const id of linkedBefore) assert.notEqual((await workflow(id)).milestone, null);

	const deleted = await call("DELETE", `/api/targets/${t}`);
	assert.equal(deleted.status, 200, deleted.text);
	assert.equal(deleted.json.ok, true);
	assert.deepEqual(new Set(deleted.json.unlinkedWorkflowIds), new Set(linkedBefore));
	assert.equal(deleted.json.archivedPlannerId, ids.planner);

	for (const id of linkedBefore) {
		const read = await workflow(id);
		assert.equal(read.target, null);
		assert.equal(read.milestone, null);
		assert.equal(read.milestoneOrder, null);
	}
	const planner = await workflow(ids.planner);
	assert.ok(planner.archivedAt, "the planner workflow is archived");
	assert.equal(planner.plannerOf, null);
	assert.equal((await call("GET", `/api/targets/${t}`)).status, 404);
	assert.ok(!(await call("GET", "/api/targets?archived=include")).json.targets.some((x: any) => x.id === t));
});

// --- POST /api/targets/:id/start and the detail's `start` (target-start.ts) ---

const { insertStep, insertWorkflow, listSteps } = await import("./db.ts");
const { setConversationContext } = await import("./workflow.ts");
// The release asks the broker before it launches or drops a held operation. This file's workflows have no broker behind
// their hooks, and what it checks is the route and the settle, so the question is answered here.
const { _brokerHealthImpl } = await import("./workflow.ts");
_brokerHealthImpl.ask = async () => true;

/** A fake broker: answers every dispatch 200 and records the job it was given. */
const startDispatches: string[] = [];
const startBroker = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	req.on("end", () => {
		try {
			const parsed = JSON.parse(body) as { jobId?: unknown };
			if (typeof parsed.jobId === "string") startDispatches.push(parsed.jobId);
		} catch {
			// A probe, not a dispatch.
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => startBroker.listen(0, "127.0.0.1", resolve));
const startBrokerAddress = startBroker.address();
if (!startBrokerAddress || typeof startBrokerAddress === "string") throw new Error("fake broker did not bind a port");
const startHookUrl = `http://127.0.0.1:${startBrokerAddress.port}/hook/agent`;
test.after(() => startBroker.close());

/** A planner workflow with a context and one ticked step, dispatched to `hookUrl`. */
function startPlanner(name: string, hookUrl: string): string {
	const id = `wf-route-start-${name}`;
	insertWorkflow({ id, name, agentName: `agent-${id}`, hookUrl, secret: "s3cret", mdPath: path.join(tmpHome, `${id}.md`) });
	setConversationContext(id, "The charter.");
	insertStep(id, "launch the first milestone");
	return id;
}

test("POST /api/targets/:id/start needs both permissions, and its 403 names the one missing", async () => {
	try {
		linkWith(["client.read", "client.workflows.execute"]);
		let res = await call("POST", "/api/targets/any/start");
		assert.equal(res.status, 403, res.text);
		assert.equal(res.json.permission, "client.targets.manage");

		linkWith(["client.read", "client.targets.manage"]);
		res = await call("POST", "/api/targets/any/start");
		assert.equal(res.status, 403, res.text);
		assert.equal(res.json.permission, "client.workflows.execute");

		linkWith(["client.read", "client.targets.manage", "client.workflows.execute"]);
		res = await call("POST", "/api/targets/any/start");
		assert.equal(res.status, 404, res.text);
		assert.equal(res.json.error, "unknown_target");
	} finally {
		deleteDeviceLink();
	}
});

test("POST start without a planner is 409 target_start_blocked, and the detail's start names the same reason", async () => {
	const created = await call("POST", "/api/targets", { name: "T start without planner" });
	assert.equal(created.status, 201, created.text);
	const id = created.json.target.id as string;

	const res = await call("POST", `/api/targets/${id}/start`);
	assert.equal(res.status, 409, res.text);
	assert.equal(res.json.error, "target_start_blocked");
	assert.equal(res.json.reason, "no_planner");
	assert.match(res.json.message, /Create the planner with \/target/);

	const read = await detail(id);
	assert.equal(read.status, "draft", "nothing changed");
	assert.deepEqual(read.start, { state: "blocked", reason: "no_planner", message: res.json.message, at: null });
});

test("POST start launches the planner once and activates the Target; a repeat launches nothing", async () => {
	const planner = startPlanner("route-ok", startHookUrl);
	const created = await call("POST", "/api/targets", { name: "T start route" });
	const id = created.json.target.id as string;
	assert.equal((await call("PUT", `/api/targets/${id}/planner`, { workflowId: planner })).status, 200);
	const context = listSteps(planner).find((s) => s.kind === "context");
	assert.ok(context, "the planner has its context step");

	const first = await call("POST", `/api/targets/${id}/start`);
	assert.equal(first.status, 200, first.text);
	assert.equal(first.json.started, true);
	assert.equal(first.json.activated, true);
	assert.equal(first.json.target.status, "active");
	assert.equal(first.json.target.start, null, "active, and the planner began: nothing to start");
	assert.deepEqual(
		startDispatches.filter((j) => j === context.id),
		[context.id],
		"the broker received the context once",
	);
	assert.ok(
		first.json.target.log.some((e: any) => e.kind === "wake" && e.message === `Target started → planner (step ${context.orderIndex + 1})`),
	);

	const again = await call("POST", `/api/targets/${id}/start`);
	assert.equal(again.status, 200, again.text);
	assert.equal(again.json.started, false);
	assert.equal(again.json.activated, false);
	assert.equal(startDispatches.filter((j) => j === context.id).length, 1, "a repeat launches nothing");
});

test("POST start refused by the broker is 502 planner_launch_failed and the Target stays draft", async () => {
	// A port that was open and is closed now: the broker is stopped, the connection is refused.
	const deadPort = await new Promise<number>((resolve) => {
		const closed = http.createServer();
		closed.listen(0, "127.0.0.1", () => {
			const { port } = closed.address() as { port: number };
			closed.close(() => resolve(port));
		});
	});
	const planner = startPlanner("route-refused", `http://127.0.0.1:${deadPort}/hook/agent`);
	const created = await call("POST", "/api/targets", { name: "T start refused" });
	const id = created.json.target.id as string;
	assert.equal((await call("PUT", `/api/targets/${id}/planner`, { workflowId: planner })).status, 200);

	const res = await call("POST", `/api/targets/${id}/start`);
	assert.equal(res.status, 502, res.text);
	assert.equal(res.json.error, "planner_launch_failed");
	assert.equal((await detail(id)).status, "draft");
});

test("POST start on an achieved Target is 409 target_achieved, and its detail's start is null", async () => {
	const created = await call("POST", "/api/targets", { name: "T start achieved", status: "achieved" });
	assert.equal(created.status, 201, created.text);
	const id = created.json.target.id as string;
	const res = await call("POST", `/api/targets/${id}/start`);
	assert.equal(res.status, 409, res.text);
	assert.equal(res.json.error, "target_start_blocked");
	assert.equal(res.json.reason, "target_achieved");
	assert.equal((await detail(id)).start, null);
});

test("POST start whose broker never answers is 502 planner_launch_unconfirmed, and the state is unconfirmed", async () => {
	// A broker that takes the dispatch and never answers it; the time limit is lowered for this test only.
	const { dispatchTiming } = await import("./runner.ts");
	const limit = dispatchTiming.timeoutMs;
	dispatchTiming.timeoutMs = 200;
	const held: http.ServerResponse[] = [];
	const silent = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => held.push(res));
	});
	await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
	try {
		const port = (silent.address() as { port: number }).port;
		const planner = startPlanner("route-silent", `http://127.0.0.1:${port}/hook/agent`);
		const created = await call("POST", "/api/targets", { name: "T start silent" });
		const id = created.json.target.id as string;
		assert.equal((await call("PUT", `/api/targets/${id}/planner`, { workflowId: planner })).status, 200);

		const res = await call("POST", `/api/targets/${id}/start`);
		assert.equal(res.status, 502, res.text);
		assert.equal(res.json.error, "planner_launch_unconfirmed");
		const read = await detail(id);
		assert.equal(read.status, "draft");
		assert.equal(read.start?.state, "unconfirmed");
		assert.equal(read.start?.reason, null);
	} finally {
		dispatchTiming.timeoutMs = limit;
		for (const res of held) res.destroy();
		silent.close();
	}
});

// --- POST /api/targets/:id/pause and the Target pause (target-pause.ts) ---

test("POST pause needs both permissions, and its 403 names the one missing", async () => {
	try {
		linkWith(["client.read", "client.workflows.execute"]);
		let res = await call("POST", "/api/targets/any/pause");
		assert.equal(res.status, 403, res.text);
		assert.equal(res.json.permission, "client.targets.manage");

		linkWith(["client.read", "client.targets.manage"]);
		res = await call("POST", "/api/targets/any/pause");
		assert.equal(res.status, 403, res.text);
		assert.equal(res.json.permission, "client.workflows.execute");

		linkWith(["client.read", "client.targets.manage", "client.workflows.execute"]);
		res = await call("POST", "/api/targets/any/pause");
		assert.equal(res.status, 404, res.text);
		assert.equal(res.json.error, "unknown_target");
	} finally {
		deleteDeviceLink();
	}
});

test("POST pause refuses a draft, achieved, abandoned or archived Target with its reason, and changes nothing", async () => {
	const make = async (name: string, status: string): Promise<string> => {
		const res = await call("POST", "/api/targets", { name, status });
		assert.equal(res.status, 201, res.text);
		return res.json.target.id as string;
	};
	const draft = await make("T pause draft", "draft");
	const achieved = await make("T pause achieved", "achieved");
	const abandoned = await make("T pause abandoned", "abandoned");
	const archived = await make("T pause archived", "active");
	assert.equal((await call("PATCH", `/api/targets/${archived}`, { archived: true })).status, 200);
	const cases: [string, string][] = [
		[draft, "target_draft"],
		[achieved, "target_achieved"],
		[abandoned, "target_abandoned"],
		[archived, "target_archived"],
	];
	for (const [id, reason] of cases) {
		const before = await detail(id);
		const res = await call("POST", `/api/targets/${id}/pause`);
		assert.equal(res.status, 409, res.text);
		assert.equal(res.json.error, "target_pause_blocked");
		assert.equal(res.json.reason, reason);
		assert.equal(typeof res.json.message, "string");
		assert.deepEqual(await detail(id), before, `${reason}: nothing changed`);
	}
	const unknown = await call("POST", "/api/targets/no-such-target/pause");
	assert.equal(unknown.status, 404);
	assert.equal(unknown.json.error, "unknown_target");
});

test("POST pause pauses once under concurrent requests; the detail's pause and the list's displayStatus show it", async () => {
	const created = await call("POST", "/api/targets", { name: "T pause once", status: "active" });
	const other = await call("POST", "/api/targets", { name: "T pause untouched", status: "active" });
	const id = created.json.target.id as string;
	const otherId = other.json.target.id as string;
	assert.equal((await detail(id)).pause, null, "not paused: no pause");

	const answers = await Promise.all(Array.from({ length: 10 }, () => call("POST", `/api/targets/${id}/pause`)));
	for (const answer of answers) assert.equal(answer.status, 200, answer.text);
	assert.equal(answers.filter((a) => a.json.paused === true).length, 1, "one request paused it");
	const later = await call("POST", `/api/targets/${id}/pause`);
	assert.equal(later.status, 200, later.text);
	assert.equal(later.json.paused, false);
	const at = later.json.target.pause.at;
	assert.equal(typeof at, "string");
	for (const answer of answers) assert.equal(answer.json.target.pause.at, at, "every answer carries the same time");
	assert.deepEqual(later.json.target.pause, { state: "paused", at, running: [], held: [], message: null });

	const read = await detail(id);
	assert.deepEqual(read.pause, { state: "paused", at, running: [], held: [], message: null });
	assert.equal(read.status, "active", "the Target stays active");
	assert.equal(read.displayStatus, "paused");
	assert.equal(read.plannerPaused, false, "plannerPaused stays the planner-only pause");
	const list = (await call("GET", "/api/targets")).json.targets as any[];
	assert.equal(list.find((x) => x.id === id).displayStatus, "paused", "the list shows it too");
	assert.equal(list.find((x) => x.id === otherId).displayStatus, "active");
	assert.equal((await detail(otherId)).pause, null, "another Target is not paused");

	// The planner-only pause can change under the Target pause, and the Target pause is kept.
	assert.equal((await call("POST", `/api/targets/${id}/planner/pause`)).json.target.plannerPaused, true);
	assert.equal((await call("POST", `/api/targets/${id}/planner/resume`)).json.target.plannerPaused, false);
	const stillPaused = await detail(id);
	assert.deepEqual(stillPaused.pause, { state: "paused", at, running: [], held: [], message: null });
	assert.equal(stillPaused.displayStatus, "paused");
});

test("while paused, a Target's status, archive, deletion, planner and unlinking are refused with 409 target_paused; the rest works", async () => {
	const created = await call("POST", "/api/targets", { name: "T paused changes", status: "active" });
	const t = created.json.target.id as string;
	const planner = await newWorkflow("paused planner");
	const next = await newWorkflow("paused next planner");
	assert.equal((await call("PUT", `/api/targets/${t}/planner`, { workflowId: planner.id })).status, 200);
	const m1 = (await call("POST", `/api/targets/${t}/milestones`, { title: "M1" })).json.milestone;
	const m2 = (await call("POST", `/api/targets/${t}/milestones`, { title: "M2" })).json.milestone;
	const linked = await newWorkflow("paused linked");
	assert.equal((await call("PATCH", `/api/workflows/${linked.id}/milestone`, { milestoneId: m1.id })).status, 200);
	const free = await newWorkflow("paused free");
	const otherTarget = (await call("POST", "/api/targets", { name: "T paused other", status: "active" })).json.target.id as string;
	const elsewhere = (await call("POST", `/api/targets/${otherTarget}/milestones`, { title: "Elsewhere" })).json.milestone;

	const paused = await call("POST", `/api/targets/${t}/pause`);
	assert.equal(paused.json.paused, true, paused.text);
	const before = await detail(t);

	const refused = async (res: { status: number; json: any; text: string }) => {
		assert.equal(res.status, 409, res.text);
		assert.equal(res.json.error, "target_paused");
		assert.equal(typeof res.json.message, "string");
	};
	await refused(await call("PATCH", `/api/targets/${t}`, { status: "draft" }));
	await refused(await call("PATCH", `/api/targets/${t}`, { status: "achieved" }));
	await refused(await call("PATCH", `/api/targets/${t}`, { status: "abandoned" }));
	await refused(await call("PATCH", `/api/targets/${t}`, { archived: true }));
	await refused(await call("DELETE", `/api/targets/${t}`));
	await refused(await call("PUT", `/api/targets/${t}/planner`, { workflowId: next.id }));
	await refused(await call("PUT", `/api/targets/${t}/planner`, { workflowId: null }));
	await refused(await call("PATCH", `/api/workflows/${linked.id}/milestone`, { milestoneId: null }));
	await refused(await call("PATCH", `/api/workflows/${linked.id}/milestone`, { milestoneId: elsewhere.id }));
	const after = await detail(t);
	assert.deepEqual(after.milestones, before.milestones, "the plan did not change");
	assert.equal(after.status, "active");
	assert.equal(after.archivedAt, null);
	assert.equal(after.planner.workflowId, planner.id);
	assert.equal(after.pause?.state, "paused");

	// What the pause does not hold: edits, milestones, linking a workflow in, moving within this Target, the same planner, notes.
	assert.equal((await call("PATCH", `/api/targets/${t}`, { status: "active", goal: "still editable" })).status, 200);
	assert.equal((await call("PUT", `/api/targets/${t}/planner`, { workflowId: planner.id })).status, 200, "naming the same planner changes nothing");
	assert.equal((await call("POST", `/api/targets/${t}/milestones`, { title: "M3" })).status, 201);
	assert.equal((await call("PATCH", `/api/workflows/${free.id}/milestone`, { milestoneId: m2.id })).status, 200, "a workflow in no Target is linked");
	assert.equal((await call("PATCH", `/api/workflows/${linked.id}/milestone`, { milestoneId: m2.id })).status, 200, "moved between milestones of this Target");
	const note = await call("POST", `/api/targets/${t}/log`, { kind: "operator", message: "a note while paused" });
	assert.equal(note.status, 201, note.text);
	assert.ok(note.json.target.queuedWakes.some((w: any) => w.summary === "a note while paused"), "the note's wake is queued");
	assert.ok(
		note.json.target.log.some((e: any) => e.kind === "wake" && e.message === "wake queued (Target paused): operator_note"),
		"and the log says so",
	);
	assert.equal(note.json.target.pause.state, "paused");
});

test("POST start on a paused Target is 409 target_start_blocked with target_paused, and launches nothing", async () => {
	const planner = startPlanner("route-paused-start", startHookUrl);
	const created = await call("POST", "/api/targets", { name: "T paused start route", status: "active" });
	const id = created.json.target.id as string;
	assert.equal((await call("PUT", `/api/targets/${id}/planner`, { workflowId: planner })).status, 200);
	assert.equal((await call("POST", `/api/targets/${id}/pause`)).json.paused, true);

	const before = startDispatches.length;
	const res = await call("POST", `/api/targets/${id}/start`);
	assert.equal(res.status, 409, res.text);
	assert.equal(res.json.error, "target_start_blocked");
	assert.equal(res.json.reason, "target_paused");
	assert.equal(startDispatches.length, before, "the broker received nothing");
	const read = await detail(id);
	assert.equal(read.start?.state, "blocked");
	assert.equal(read.start?.reason, "target_paused");
	assert.equal(read.status, "active");
});

// --- POST /api/targets/:id/resume and the detail's pause and pauseAction (target-resume.ts) ---

const { dropHeldOperation, holdOperation, listHeldOperations } = await import("./targets-store.ts");

test("POST resume needs both permissions, and its 403 names the one missing; an unknown Target is 404", async () => {
	try {
		linkWith(["client.read", "client.workflows.execute"]);
		let res = await call("POST", "/api/targets/any/resume");
		assert.equal(res.status, 403, res.text);
		assert.equal(res.json.permission, "client.targets.manage");

		linkWith(["client.read", "client.targets.manage"]);
		res = await call("POST", "/api/targets/any/resume");
		assert.equal(res.status, 403, res.text);
		assert.equal(res.json.permission, "client.workflows.execute");

		linkWith(["client.read", "client.targets.manage", "client.workflows.execute"]);
		res = await call("POST", "/api/targets/any/resume");
		assert.equal(res.status, 404, res.text);
		assert.equal(res.json.error, "unknown_target");
	} finally {
		deleteDeviceLink();
	}
});

test("POST resume ends the pause once under concurrent requests; a Target that is not paused answers false and changes nothing", async () => {
	const make = async (name: string, status: string): Promise<string> => {
		const res = await call("POST", "/api/targets", { name, status });
		assert.equal(res.status, 201, res.text);
		return res.json.target.id as string;
	};
	const id = await make("T resume once", "active");
	const draft = await make("T resume draft", "draft");
	const achieved = await make("T resume achieved", "achieved");
	const active = await make("T resume active", "active");
	assert.equal((await call("POST", `/api/targets/${id}/pause`)).json.paused, true);

	const answers = await Promise.all(Array.from({ length: 10 }, () => call("POST", `/api/targets/${id}/resume`)));
	for (const answer of answers) assert.equal(answer.status, 200, answer.text);
	assert.equal(answers.filter((a) => a.json.resumed === true).length, 1, "one request ended the pause");
	const later = await call("POST", `/api/targets/${id}/resume`);
	assert.equal(later.status, 200, later.text);
	assert.equal(later.json.resumed, false);
	assert.equal(later.json.target.id, id);

	const read = await detail(id);
	assert.equal(read.pause, null, "nothing was held: no pause is left");
	assert.equal(read.pauseAction, "pause", "Pause Target applies again");
	assert.equal(read.displayStatus, "active");
	assert.equal(read.status, "active");
	assert.equal(read.plannerPaused, false);
	const resumedEntries = read.log.filter((e: any) => e.kind === "wake" && e.message === "Target resumed: the held work goes on");
	assert.equal(resumedEntries.length, 1, "one log entry");

	for (const [target, action] of [
		[draft, null],
		[achieved, null],
		[active, "pause"],
	] as const) {
		const before = await detail(target);
		assert.equal(before.pauseAction, action, `${before.status}: its pauseAction`);
		const res = await call("POST", `/api/targets/${target}/resume`);
		assert.equal(res.status, 200, res.text);
		assert.equal(res.json.resumed, false);
		assert.deepEqual(await detail(target), before, `${before.status}: nothing changed`);
	}
});

test("resume answers with what it holds, and the release then takes it: a held turn of a draft planner is dropped, and the Target settles", async () => {
	const planner = await newWorkflow("resume route planner");
	const linked = await newWorkflow("resume route linked");
	const created = await call("POST", "/api/targets", { name: "T resume route", status: "active" });
	const t = created.json.target.id as string;
	assert.equal((await call("PUT", `/api/targets/${t}/planner`, { workflowId: planner.id })).status, 200);
	const m1 = (await call("POST", `/api/targets/${t}/milestones`, { title: "M1" })).json.milestone;
	assert.equal((await call("PATCH", `/api/workflows/${linked.id}/milestone`, { milestoneId: m1.id })).status, 200);

	assert.equal((await call("POST", `/api/targets/${t}/pause`)).json.paused, true);
	// The pause shows on the workflows of the Target: the planner plans it, the linked workflow is in it.
	assert.equal((await workflow(planner.id)).plannerOf.paused, true, "the planner's page knows its Target is paused");
	assert.equal((await workflow(linked.id)).target.paused, true, "the linked workflow's page knows it too");

	// A held turn of the planner, as a launch of the paused Target would hold it.
	holdOperation({ targetId: t, workflowId: planner.id, stepId: null, kind: "exec", replay: null });
	assert.equal(listHeldOperations(t).length, 1);

	const resumed = await call("POST", `/api/targets/${t}/resume`);
	assert.equal(resumed.status, 200, resumed.text);
	assert.equal(resumed.json.resumed, true);
	const shown = resumed.json.target;
	assert.equal(shown.pause.state, "resuming", "the answer says what is held");
	assert.deepEqual(
		shown.pause.held.map((h: any) => [h.kind, h.stepNumber, h.workflowId]),
		[["exec", null, planner.id]],
	);
	assert.equal(shown.displayStatus, "active", "from the resume on it is not shown as paused");
	assert.equal(shown.pauseAction, "pause");
	assert.equal((await workflow(planner.id)).plannerOf.paused, false, "and neither are its workflows");

	// The release starts after the answer. The planner is a draft, which the engine does not run: its turn is dropped,
	// and with nothing held left the Target is no longer paused.
	let read = await detail(t);
	for (let i = 0; i < 100 && read.pause !== null; i++) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		read = await detail(t);
	}
	assert.equal(read.pause, null, "nothing is held any more");
	assert.equal(listHeldOperations(t).length, 0, "the held turn left the list");
	assert.equal((await workflow(planner.id)).status, "draft", "the planner did not run");
	assert.equal((await call("PATCH", `/api/targets/${t}`, { status: "abandoned" })).status, 200, "its status can change once it has settled");
});

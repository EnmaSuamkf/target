#!/usr/bin/env node
/**
 * Targets 1/4 — QA script cases C1–C8 (workflow "Targets 1/4 · target"). The
 * browser cases C9–C14 are run by the QA agent.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline,
 * which exports:
 *   QA_BASE_URL    throwaway hub (default http://127.0.0.1:8993)
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken)
 *   QA_HOME        /tmp/target-qa-<port> (target/, awb/, work/)
 *   QA_TARGET_DIR  the Target repository
 *
 * Safety: refuses to run (exit 2) when the hub is the live one (port 8893), when
 * the config is under the real ~/.target, or when QA_HOME is inside the real
 * HOME. Everything it creates is named `QA-…`; QA workflows are never started
 * and work in $QA_HOME/work; the MCP child gets HOME=$QA_HOME/home. Tokens never
 * reach the output or the results file.
 *
 * Output: `PASS Cn <title>` or `FAIL Cn <title>: <reason>` per case, then
 * `QA SUMMARY planned=8 passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (requests with method, path, status and short excerpts) go to
 * QA/targets-1/api-results.json next to this file.
 *
 * Cleanup (in `finally`, and once before the cases so a rerun starts clean):
 * every Target and every workflow named `QA-…` on the QA hub is deleted.
 *
 * Plain Node >= 24, built-ins only.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");

// --------------------------------------------------------------------------------
// Guard: the throwaway stack, or nothing.

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

const BASE_URL = (process.env.QA_BASE_URL || "http://127.0.0.1:8993").replace(/\/+$/, "");
let HUB_PORT = "";
{
	let url;
	try {
		url = new URL(BASE_URL);
	} catch {
		refuse(`QA_BASE_URL is not a URL (${JSON.stringify(BASE_URL)})`);
	}
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) {
		refuse(`QA_BASE_URL must be http://127.0.0.1:<port> (got ${BASE_URL})`);
	}
	if (url.port === "" || url.port === "8893") refuse("QA_BASE_URL must not be the live hub (port 8893)");
	HUB_PORT = url.port;
}
const REAL_HOME = path.resolve(os.homedir());
const REAL_TARGET = path.join(REAL_HOME, ".target");
const QA_HOME = path.resolve(process.env.QA_HOME || `/tmp/target-qa-${HUB_PORT}`);
const HUB_CONFIG = path.resolve(process.env.QA_HUB_CONFIG || path.join(QA_HOME, "target", "config.json"));
const TARGET_DIR = path.resolve(process.env.QA_TARGET_DIR || path.join(SCRIPT_DIR, "..", ".."));
{
	const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
	if (inside(HUB_CONFIG, REAL_TARGET)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
	if (!fs.existsSync(path.join(TARGET_DIR, "hub", "targets-store.ts"))) {
		refuse(`QA_TARGET_DIR (${TARGET_DIR}) is not the Target repository with hub/targets-store.ts`);
	}
}

const ADMIN_TOKEN = (() => {
	try {
		const token = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8")).adminToken;
		if (typeof token !== "string" || token === "") refuse(`no adminToken in ${HUB_CONFIG}`);
		return token;
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
})();

const WORK_DIR = path.join(QA_HOME, "work");
const QA_USER_HOME = path.join(QA_HOME, "home");
const MCP_TOOLS = [
	"list_targets",
	"get_target",
	"create_target",
	"update_target",
	"set_target_status",
	"add_milestone",
	"update_milestone",
	"move_milestone",
	"set_workflow_milestone",
	"record_target_release",
	"add_target_note",
	"set_target_planner",
	"pause_target_planner",
	"resume_target_planner",
];

// --------------------------------------------------------------------------------
// Secrets never leave this process: every text that is printed or written goes
// through `redact`.

function redact(text) {
	return String(text)
		.split(ADMIN_TOKEN)
		.join("[REDACTED]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]");
}

// --------------------------------------------------------------------------------
// Small helpers.

const iso = () => new Date().toISOString();

class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

function excerpt(value, max = 300) {
	if (value === undefined || value === null) return value;
	const text = redact(typeof value === "string" ? value : JSON.stringify(value));
	return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

function newContext(id) {
	return { id, requests: [], excerpts: [], details: {} };
}

function note(ctx, label, value) {
	ctx.excerpts.push({ label, value: excerpt(value) });
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One HTTP call to the QA hub, logged on the case context (method, path, status,
 * a short excerpt; never the token). `auth: false` sends no Authorization header.
 */
async function api(ctx, method, urlPath, body, { auth = true, log = true } = {}) {
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (auth) headers.authorization = `Bearer ${ADMIN_TOKEN}`;
	let status = 0;
	let json = null;
	let text = "";
	try {
		const res = await fetch(`${BASE_URL}${urlPath}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(60_000),
		});
		status = res.status;
		text = await res.text();
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = null;
		}
	} catch (err) {
		text = `transport error: ${String(err)}`;
	}
	if (log && ctx) {
		ctx.requests.push({ method, path: urlPath, auth: auth ? "admin" : "none", status, excerpt: excerpt(json ?? text, 200) });
	}
	return { status, json, text };
}

function expectStatus(res, expected, what) {
	const list = Array.isArray(expected) ? expected : [expected];
	check(list.includes(res.status), `${what}: expected HTTP ${list.join("/")}, got ${res.status} ${excerpt(res.json ?? res.text, 300)}`);
	return res.json;
}

function expectError(res, status, code, what) {
	expectStatus(res, status, what);
	check(res.json?.error === code, `${what}: expected error ${code}, got ${excerpt(res.json ?? res.text, 200)}`);
	return res.json;
}

// --- Targets, milestones and workflows ------------------------------------------

async function createTarget(ctx, body) {
	const json = expectStatus(await api(ctx, "POST", "/api/targets", body), 201, `POST /api/targets ${body.name}`);
	check(json?.target?.id, "POST /api/targets answered no target");
	return json.target;
}

async function getTarget(ctx, id) {
	return expectStatus(await api(ctx, "GET", `/api/targets/${id}`), 200, `GET /api/targets/${id}`).target;
}

async function listItem(ctx, id) {
	const json = expectStatus(await api(ctx, "GET", "/api/targets?archived=include"), 200, "GET /api/targets");
	return (json.targets ?? []).find((t) => t.id === id) ?? null;
}

async function addMilestone(ctx, targetId, body) {
	const json = expectStatus(await api(ctx, "POST", `/api/targets/${targetId}/milestones`, body), 201, `add milestone ${body.title}`);
	check(json?.milestone?.id, `add milestone ${body.title}: no milestone in the answer`);
	return json;
}

const titles = (target) => target.milestones.map((m) => [m.title, m.position]);
const milestoneOf = (target, id) => target.milestones.find((m) => m.id === id) ?? null;

/** A QA workflow (claude runner, never started) in $QA_HOME/work/<dir>. */
async function createWorkflow(ctx, name, dir, extra = {}) {
	const workdir = path.join(WORK_DIR, dir);
	fs.mkdirSync(workdir, { recursive: true });
	const json = expectStatus(
		await api(ctx, "POST", "/api/workflows", { name, runner: "claude", workdir, ...extra }),
		200,
		`POST /api/workflows ${name}`,
	);
	check(json?.workflow?.id, `POST /api/workflows ${name}: no workflow in the answer`);
	return json.workflow;
}

async function getWorkflow(ctx, id) {
	return expectStatus(await api(ctx, "GET", `/api/workflows/${id}`), 200, `GET /api/workflows/${id}`).workflow;
}

async function link(ctx, workflowId, milestoneId, order) {
	return api(ctx, "PATCH", `/api/workflows/${workflowId}/milestone`, order === undefined ? { milestoneId } : { milestoneId, order });
}

async function setStatus(ctx, workflowId, status) {
	expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/status`, { status }), 200, `status ${status} on ${workflowId}`);
}

// Ids shared by the cases, in the order they create them.
const ids = {};

// --------------------------------------------------------------------------------
// MCP client (C8): `node mcp/target-mcp.mjs` as a stdio client process.

function startMcp() {
	fs.mkdirSync(QA_USER_HOME, { recursive: true });
	const child = spawn(process.execPath, [path.join(TARGET_DIR, "mcp", "target-mcp.mjs")], {
		cwd: TARGET_DIR,
		env: { PATH: process.env.PATH ?? "", HOME: QA_USER_HOME, TARGET_HUB_URL: BASE_URL, TARGET_ADMIN_TOKEN: ADMIN_TOKEN },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const waiters = new Map();
	let buffer = "";
	let stderr = "";
	let nextId = 1;
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let nl;
		while ((nl = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			waiters.get(msg.id)?.(msg);
			waiters.delete(msg.id);
		}
	});
	const request = (method, params) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				waiters.delete(id);
				reject(new Error(`MCP ${method} timed out; stderr: ${redact(stderr.slice(-300))}`));
			}, 60_000);
			waiters.set(id, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
		});
	const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
	const stop = () => {
		child.stdin.end();
		child.kill();
	};
	return { request, notify, stop };
}

/** Calls one MCP tool and returns its parsed JSON text; a tool error fails the case. */
async function callTool(ctx, mcp, name, args) {
	const reply = await mcp.request("tools/call", { name, arguments: args });
	const text = reply?.result?.content?.[0]?.text ?? "";
	ctx.requests.push({ method: "MCP", path: `tools/call ${name}`, status: reply?.result?.isError ? "error" : "ok", excerpt: excerpt(text, 200) });
	check(!reply?.error, `${name}: JSON-RPC error ${excerpt(reply?.error)}`);
	check(reply?.result?.isError !== true, `${name}: tool error ${excerpt(text, 300)}`);
	try {
		return JSON.parse(text);
	} catch {
		throw new CaseFailure(`${name}: the result is not JSON: ${excerpt(text, 200)}`);
	}
}

// --------------------------------------------------------------------------------
// The cases.

async function caseC1(ctx) {
	const created = await api(ctx, "POST", "/api/targets", { name: "QA-T1" });
	const target = expectStatus(created, 201, "POST /api/targets QA-T1").target;
	ids.t1 = target.id;
	const detailKeys = [
		"id",
		"name",
		"status",
		"displayStatus",
		"plannerPaused",
		"goal",
		"doneCriteria",
		"instructions",
		"workdirs",
		"releaseTagPattern",
		"planner",
		"milestones",
		"releases",
		"log",
		"createdAt",
		"updatedAt",
	];
	const missing = detailKeys.filter((k) => !(k in target));
	check(missing.length === 0, `the created target lacks ${missing.join(", ")}`);
	check(target.status === "draft" && target.displayStatus === "draft", `a new target is ${target.status}/${target.displayStatus}, not draft`);
	check(target.planner === null && same(target.milestones, []), "a new target has a planner or milestones");
	note(ctx, "created", target);

	const item = await listItem(ctx, ids.t1);
	check(item, "QA-T1 is not in GET /api/targets");
	check(item.milestoneCount === 0 && item.currentMilestone === null, `list item: milestoneCount ${item.milestoneCount}, currentMilestone ${excerpt(item.currentMilestone)}`);
	note(ctx, "list item", item);

	const fields = {
		goal: "QA goal: ship Targets phase 1",
		doneCriteria: "QA done: C1–C14 pass",
		instructions: "QA instructions: no docker",
		releaseTagPattern: "qa-v0.N.0",
		status: "active",
	};
	const patched = expectStatus(await api(ctx, "PATCH", `/api/targets/${ids.t1}`, fields), 200, "PATCH QA-T1").target;
	for (const [key, value] of Object.entries(fields)) check(patched[key] === value, `PATCH did not set ${key}: ${excerpt(patched[key])}`);
	check(patched.displayStatus === "active", `displayStatus after PATCH is ${patched.displayStatus}`);

	const badStatus = expectError(await api(ctx, "PATCH", `/api/targets/${ids.t1}`, { status: "paused" }), 400, "invalid_target", "invalid status");
	check(Array.isArray(badStatus.errors) && badStatus.errors.some((e) => e.field === "status"), "invalid status: no errors[] naming status");
	const noName = expectError(await api(ctx, "POST", "/api/targets", { goal: "QA nameless" }), 400, "invalid_target", "missing name");
	check(Array.isArray(noName.errors) && noName.errors.length > 0, "missing name: no errors[]");
	expectError(await api(ctx, "GET", "/api/targets/no-such-target"), 404, "unknown_target", "GET unknown id");
	expectError(await api(ctx, "PATCH", "/api/targets/no-such-target", { goal: "x" }), 404, "unknown_target", "PATCH unknown id");
	expectError(await api(ctx, "DELETE", "/api/targets/no-such-target"), 404, "unknown_target", "DELETE unknown id");
}

async function caseC2(ctx) {
	check(ids.t1, "C1 did not create QA-T1");
	const t = ids.t1;
	for (const title of ["QA-M1", "QA-M2", "QA-M3"]) {
		const res = await addMilestone(ctx, t, { title });
		ids[title] = res.milestone.id;
	}
	check(same(titles(await getTarget(ctx, t)), [["QA-M1", 1], ["QA-M2", 2], ["QA-M3", 3]]), "QA-M1..3 are not at 1..3");

	const m0 = await addMilestone(ctx, t, { title: "QA-M0", position: 1 });
	ids["QA-M0"] = m0.milestone.id;
	check(
		same(titles(m0.target), [["QA-M0", 1], ["QA-M1", 2], ["QA-M2", 3], ["QA-M3", 4]]),
		`adding QA-M0 at 1 did not shift to 1..4: ${excerpt(titles(m0.target))}`,
	);

	const permutation = [ids["QA-M1"], ids["QA-M2"], ids["QA-M3"], ids["QA-M0"]];
	const reordered = expectStatus(await api(ctx, "PUT", `/api/targets/${t}/milestones/order`, { milestoneIds: permutation }), 200, "PUT order");
	check(
		same(titles(reordered.target), [["QA-M1", 1], ["QA-M2", 2], ["QA-M3", 3], ["QA-M0", 4]]),
		`the permutation did not reorder: ${excerpt(titles(reordered.target))}`,
	);
	expectError(
		await api(ctx, "PUT", `/api/targets/${t}/milestones/order`, { milestoneIds: permutation.slice(0, 3) }),
		400,
		"invalid_target",
		"PUT order with a missing id",
	);
	check(same(titles(await getTarget(ctx, t)), titles(reordered.target)), "a refused reorder changed the order");

	const edited = expectStatus(
		await api(ctx, "PATCH", `/api/targets/${t}/milestones/${ids["QA-M0"]}`, { title: "QA-M0 edited", description: "QA description" }),
		200,
		"PATCH title/description",
	);
	check(edited.milestone.title === "QA-M0 edited" && edited.milestone.description === "QA description", `PATCH did not edit: ${excerpt(edited.milestone)}`);
	const skipped = expectStatus(await api(ctx, "PATCH", `/api/targets/${t}/milestones/${ids["QA-M0"]}`, { skipped: true }), 200, "skip");
	check(skipped.milestone.status === "skipped", `skip → ${skipped.milestone.status}`);
	const unskipped = expectStatus(await api(ctx, "PATCH", `/api/targets/${t}/milestones/${ids["QA-M0"]}`, { skipped: false }), 200, "unskip");
	check(unskipped.milestone.status === "planned", `unskip → ${unskipped.milestone.status}`);

	const deleted = expectStatus(await api(ctx, "DELETE", `/api/targets/${t}/milestones/${ids["QA-M0"]}`), 200, "DELETE empty milestone");
	check(same(titles(deleted.target), [["QA-M1", 1], ["QA-M2", 2], ["QA-M3", 3]]), `the gap did not close: ${excerpt(titles(deleted.target))}`);

	const w0 = await createWorkflow(ctx, "QA-W0", "c2");
	ids.w0 = w0.id;
	expectStatus(await link(ctx, w0.id, ids["QA-M3"]), 200, "link QA-W0 to QA-M3");
	const notEmpty = expectError(
		await api(ctx, "DELETE", `/api/targets/${t}/milestones/${ids["QA-M3"]}`),
		409,
		"milestone_not_empty",
		"DELETE a milestone with a workflow",
	);
	check(same(notEmpty.workflowIds, [w0.id]), `milestone_not_empty names ${excerpt(notEmpty.workflowIds)}`);
	expectStatus(await link(ctx, w0.id, null), 200, "unlink QA-W0");
	ctx.details.milestones = titles(await getTarget(ctx, t));
}

async function caseC3(ctx) {
	check(ids["QA-M1"] && ids["QA-M2"], "C2 did not create QA-M1/QA-M2");
	const t = ids.t1;
	for (const name of ["QA-W1", "QA-W2", "QA-W3"]) ids[name] = (await createWorkflow(ctx, name, "c3")).id;

	expectStatus(await link(ctx, ids["QA-W1"], ids["QA-M1"], 1), 200, "link QA-W1 to QA-M1 order 1");
	expectStatus(await link(ctx, ids["QA-W2"], ids["QA-M1"], 2), 200, "link QA-W2 to QA-M1 order 2");
	expectStatus(await link(ctx, ids["QA-W3"], ids["QA-M2"]), 200, "link QA-W3 to QA-M2");

	const w1 = await getWorkflow(ctx, ids["QA-W1"]);
	check(same(w1.target, { id: t, name: "QA-T1" }), `QA-W1 target is ${excerpt(w1.target)}`);
	check(
		w1.milestone?.id === ids["QA-M1"] && w1.milestone.position === 1 && w1.milestone.title === "QA-M1" && typeof w1.milestone.status === "string",
		`QA-W1 milestone is ${excerpt(w1.milestone)}`,
	);
	check(w1.milestoneOrder === 1 && w1.plannerOf === null, `QA-W1 milestoneOrder ${w1.milestoneOrder}, plannerOf ${excerpt(w1.plannerOf)}`);
	note(ctx, "QA-W1 target fields", { target: w1.target, milestone: w1.milestone, milestoneOrder: w1.milestoneOrder, plannerOf: w1.plannerOf });

	let detail = await getTarget(ctx, t);
	const m1 = milestoneOf(detail, ids["QA-M1"]);
	check(same(m1?.workflows.map((w) => [w.name, w.order]), [["QA-W1", 1], ["QA-W2", 2]]), `QA-M1 workflows: ${excerpt(m1?.workflows)}`);

	expectStatus(await link(ctx, ids["QA-W2"], ids["QA-M2"]), 200, "relink QA-W2 to QA-M2");
	detail = await getTarget(ctx, t);
	check(same(milestoneOf(detail, ids["QA-M1"])?.workflows.map((w) => w.name), ["QA-W1"]), "QA-W2 is still in QA-M1");
	check(same(milestoneOf(detail, ids["QA-M2"])?.workflows.map((w) => w.name), ["QA-W3", "QA-W2"]), "QA-W2 is not in QA-M2 after QA-W3");

	const unlinked = expectStatus(await link(ctx, ids["QA-W3"], null), 200, "unlink QA-W3").workflow;
	check(unlinked.target === null && unlinked.milestone === null && unlinked.milestoneOrder === null, `unlinked QA-W3: ${excerpt(unlinked)}`);
	expectError(await link(ctx, ids["QA-W3"], "no-such-milestone"), 404, "unknown_milestone", "link to an unknown milestone");

	const w4 = await createWorkflow(ctx, "QA-W4", "c3", { milestoneId: ids["QA-M1"] });
	ids["QA-W4"] = w4.id;
	check(w4.milestone?.id === ids["QA-M1"] && w4.target?.id === t, `QA-W4 was not created linked: ${excerpt({ target: w4.target, milestone: w4.milestone })}`);
	check(w4.milestoneOrder === 2, `QA-W4 order ${w4.milestoneOrder}, expected 2 (after QA-W1)`);

	const planner = await createWorkflow(ctx, "QA-PLANNER", "c3");
	ids.planner = planner.id;
	const set = expectStatus(await api(ctx, "PUT", `/api/targets/${t}/planner`, { workflowId: planner.id }), 200, "PUT planner");
	check(set.target.planner?.workflowId === planner.id, `planner is ${excerpt(set.target.planner)}`);
	expectError(await link(ctx, planner.id, ids["QA-M1"]), 409, "workflow_is_planner", "link the planner");
	const plannerRead = await getWorkflow(ctx, planner.id);
	check(same(plannerRead.plannerOf, { id: t, name: "QA-T1" }), `plannerOf is ${excerpt(plannerRead.plannerOf)}`);
	check(plannerRead.milestone === null, "the planner got a milestone");
}

async function caseC4(ctx) {
	const target = await createTarget(ctx, { name: "QA-T4", status: "active" });
	ids.t4 = target.id;
	ids["QA-C4-A"] = (await addMilestone(ctx, target.id, { title: "QA-C4-A" })).milestone.id;
	ids["QA-C4-B"] = (await addMilestone(ctx, target.id, { title: "QA-C4-B" })).milestone.id;
	ids["QA-C4-W1"] = (await createWorkflow(ctx, "QA-C4-W1", "c4", { milestoneId: ids["QA-C4-B"] })).id;
	ids["QA-C4-W2"] = (await createWorkflow(ctx, "QA-C4-W2", "c4", { milestoneId: ids["QA-C4-B"] })).id;

	const observed = [];
	const expectB = async (label, expected, listExpected) => {
		const detail = await getTarget(ctx, target.id);
		const statusA = milestoneOf(detail, ids["QA-C4-A"])?.status;
		const statusB = milestoneOf(detail, ids["QA-C4-B"])?.status;
		const item = await listItem(ctx, target.id);
		observed.push({ label, A: statusA, B: statusB, list: item?.milestoneStatuses });
		check(statusA === "planned", `${label}: the milestone with no workflows is ${statusA}, not planned`);
		check(statusB === expected, `${label}: detail says ${statusB}, expected ${expected}`);
		check(same(item?.milestoneStatuses, listExpected), `${label}: list milestoneStatuses ${excerpt(item?.milestoneStatuses)}, expected ${excerpt(listExpected)}`);
	};

	await expectB("all draft", "ready", ["planned", "ready"]);
	await setStatus(ctx, ids["QA-C4-W1"], "completed");
	await expectB("one completed + one draft", "running", ["planned", "running"]);
	// `waiting` is not reachable by a status override: skipped, as the case says.
	await setStatus(ctx, ids["QA-C4-W2"], "completed");
	await expectB("all completed", "done", ["planned", "done"]);
	await setStatus(ctx, ids["QA-C4-W2"], "failed");
	await expectB("one failed + others completed", "failed", ["planned", "failed"]);
	expectStatus(await api(ctx, "PATCH", `/api/targets/${target.id}/milestones/${ids["QA-C4-B"]}`, { skipped: true }), 200, "skip QA-C4-B");
	await expectB("skipped flag", "skipped", ["planned", "skipped"]);
	expectStatus(await api(ctx, "PATCH", `/api/targets/${target.id}/milestones/${ids["QA-C4-B"]}`, { skipped: false }), 200, "unskip QA-C4-B");
	ctx.details.observed = observed;
}

async function caseC5(ctx) {
	check(ids.t4 && ids["QA-C4-W1"], "C4 did not create QA-T4 and its workflows");
	const t4 = ids.t4;
	const plain = expectStatus(
		await api(ctx, "POST", `/api/workflows/${ids["QA-C4-W1"]}/clone`, { name: "QA-C5-CLONE1" }),
		200,
		"clone without milestoneId",
	).workflow;
	ids["QA-C5-CLONE1"] = plain.id;
	check(plain.milestone === null && plain.target === null, `the plain clone is linked: ${excerpt({ target: plain.target, milestone: plain.milestone })}`);

	const linked = expectStatus(
		await api(ctx, "POST", `/api/workflows/${ids["QA-C4-W1"]}/clone`, { name: "QA-C5-CLONE2", milestoneId: ids["QA-C4-A"] }),
		200,
		"clone with milestoneId",
	).workflow;
	ids["QA-C5-CLONE2"] = linked.id;
	check(linked.milestone?.id === ids["QA-C4-A"], `the clone with milestoneId is in ${excerpt(linked.milestone)}`);
	check(milestoneOf(await getTarget(ctx, t4), ids["QA-C4-A"])?.status === "ready", "QA-C4-A did not become ready with the clone");

	expectStatus(await api(ctx, "DELETE", `/api/workflows/${linked.id}`), 200, "DELETE the linked clone");
	const afterDelete = milestoneOf(await getTarget(ctx, t4), ids["QA-C4-A"]);
	check(afterDelete?.workflows.length === 0, `the deleted clone is still in QA-C4-A: ${excerpt(afterDelete?.workflows)}`);
	check(afterDelete?.status === "planned", `QA-C4-A status after the delete is ${afterDelete?.status}, not planned`);

	const planner = await createWorkflow(ctx, "QA-C5-PLANNER", "c5");
	ids["QA-C5-PLANNER"] = planner.id;
	expectStatus(await api(ctx, "PUT", `/api/targets/${t4}/planner`, { workflowId: planner.id }), 200, "PUT planner on QA-T4");

	const deleted = expectStatus(await api(ctx, "DELETE", `/api/targets/${t4}`), 200, "DELETE QA-T4");
	check(deleted.archivedPlannerId === planner.id, `archivedPlannerId is ${excerpt(deleted.archivedPlannerId)}`);
	check(
		[ids["QA-C4-W1"], ids["QA-C4-W2"]].every((id) => (deleted.unlinkedWorkflowIds ?? []).includes(id)),
		`unlinkedWorkflowIds ${excerpt(deleted.unlinkedWorkflowIds)}`,
	);
	for (const id of [ids["QA-C4-W1"], ids["QA-C4-W2"]]) {
		const w = await getWorkflow(ctx, id);
		check(w.target === null && w.milestone === null, `${w.name} still has a target after the delete`);
	}
	const plannerRead = await getWorkflow(ctx, planner.id);
	check(Boolean(plannerRead.archivedAt), "the planner workflow is not archived");
	check(plannerRead.plannerOf === null, "the deleted target's planner still says plannerOf");
	expectError(await api(ctx, "GET", `/api/targets/${t4}`), 404, "unknown_target", "GET the deleted target");
	ids.t4 = null;
}

async function caseC6(ctx) {
	check(ids.t1 && ids["QA-M1"] && ids.planner, "C1–C3 did not prepare QA-T1, QA-M1 and its planner");
	const t = ids.t1;
	const links = [{ label: "QA PR", url: "https://example.com/qa/pr/1" }];
	const release = expectStatus(
		await api(ctx, "POST", `/api/targets/${t}/releases`, { milestoneId: ids["QA-M1"], version: "v0.1.0", tag: "QA-tag", notes: "QA notes", links }),
		201,
		"POST release",
	);
	check(release.release.version === "v0.1.0" && release.release.tag === "QA-tag", `release ${excerpt(release.release)}`);
	check(same(release.release.links, links), `release links ${excerpt(release.release.links)}`);
	check(release.target.releases.some((r) => r.id === release.release.id), "the release is not in releases");
	const m1 = milestoneOf(release.target, ids["QA-M1"]);
	check(m1?.release?.id === release.release.id && m1.release.version === "v0.1.0", `QA-M1 release ${excerpt(m1?.release)}`);

	// Since Targets phase 2 (QA/targets-2, case C4) an operator note on an active
	// Target with a planner wakes the planner: the hub appends a step to it and
	// starts it. This script never starts its QA workflows, so the planner is taken
	// off for the two log writes and put back right after; no wake may appear.
	expectStatus(await api(ctx, "PUT", `/api/targets/${t}/planner`, { workflowId: null }), 200, "take the planner off for the log writes");
	expectStatus(await api(ctx, "POST", `/api/targets/${t}/log`, { kind: "operator", message: "QA operator note" }), 201, "log operator");
	const second = expectStatus(
		await api(ctx, "POST", `/api/targets/${t}/log`, { kind: "decision", message: "QA decision", milestoneId: ids["QA-M1"] }),
		201,
		"log decision",
	);
	const top = second.target.log.slice(0, 2).map((e) => [e.kind, e.message]);
	check(same(top, [["decision", "QA decision"], ["operator", "QA operator note"]]), `log is not newest first: ${excerpt(top)}`);
	expectError(await api(ctx, "POST", `/api/targets/${t}/log`, { kind: "gossip", message: "QA x" }), 400, "invalid_target", "invalid kind");
	const back = expectStatus(await api(ctx, "PUT", `/api/targets/${t}/planner`, { workflowId: ids.planner }), 200, "put the planner back").target;
	check(back.planner?.workflowId === ids.planner, `the planner was not put back: ${excerpt(back.planner)}`);
	check(!back.log.some((e) => e.kind === "wake"), `a note woke a planner while none was set: ${excerpt(back.log.slice(0, 3))}`);
	check((back.queuedWakes ?? []).length === 0, `wakes were queued: ${excerpt(back.queuedWakes)}`);
	const plannerAfter = await getWorkflow(ctx, ids.planner);
	check(plannerAfter.status === "draft", `the QA planner was started: it is ${plannerAfter.status}`);

	const paused = expectStatus(await api(ctx, "POST", `/api/targets/${t}/planner/pause`), 200, "pause").target;
	check(paused.plannerPaused === true && paused.displayStatus === "paused" && paused.status === "active", `after pause: ${excerpt({ plannerPaused: paused.plannerPaused, displayStatus: paused.displayStatus, status: paused.status })}`);
	check((await listItem(ctx, t))?.displayStatus === "paused", "the list does not show paused");
	const resumed = expectStatus(await api(ctx, "POST", `/api/targets/${t}/planner/resume`), 200, "resume").target;
	check(resumed.plannerPaused === false && resumed.displayStatus === "active", `after resume: ${excerpt({ plannerPaused: resumed.plannerPaused, displayStatus: resumed.displayStatus })}`);
}

async function caseC7(ctx) {
	const t = ids.t1 ?? "qa-no-target";
	const m = ids["QA-M1"] ?? "qa-no-milestone";
	const w = ids["QA-W1"] ?? "qa-no-workflow";
	const routes = [
		["GET", "/api/targets"],
		["POST", "/api/targets", { name: "QA-unauth" }],
		["GET", `/api/targets/${t}`],
		["PATCH", `/api/targets/${t}`, { goal: "QA unauth" }],
		["DELETE", `/api/targets/${t}`],
		["POST", `/api/targets/${t}/milestones`, { title: "QA-unauth" }],
		["PATCH", `/api/targets/${t}/milestones/${m}`, { title: "QA-unauth" }],
		["DELETE", `/api/targets/${t}/milestones/${m}`],
		["PUT", `/api/targets/${t}/milestones/order`, { milestoneIds: [] }],
		["POST", `/api/targets/${t}/releases`, { milestoneId: m, version: "v9" }],
		["POST", `/api/targets/${t}/log`, { kind: "operator", message: "QA unauth" }],
		["PUT", `/api/targets/${t}/planner`, { workflowId: null }],
		["POST", `/api/targets/${t}/planner/pause`],
		["POST", `/api/targets/${t}/planner/resume`],
		["PATCH", `/api/workflows/${w}/milestone`, { milestoneId: null }],
	];
	const statuses = [];
	for (const [method, route, body] of routes) {
		const res = await api(ctx, method, route, body, { auth: false });
		statuses.push(`${method} ${route} → ${res.status}`);
		check(res.status === 401, `${method} ${route} without auth answered ${res.status}`);
	}
	ctx.details.routes = statuses;
	if (ids.t1) check((await getTarget(ctx, ids.t1)).name === "QA-T1", "an unauthenticated call changed QA-T1");
}

async function caseC8(ctx) {
	const mcp = startMcp();
	try {
		const init = await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qa-targets", version: "1" } });
		check(init?.result?.serverInfo?.name === "target-mcp", `initialize answered ${excerpt(init)}`);
		mcp.notify("notifications/initialized");
		const list = await mcp.request("tools/list");
		const names = (list?.result?.tools ?? []).map((tool) => tool.name);
		const missing = MCP_TOOLS.filter((name) => !names.includes(name));
		check(missing.length === 0, `tools/list lacks ${missing.join(", ")}`);
		check(!names.includes("delete_target"), "tools/list includes delete_target");
		ctx.details.targetTools = names.filter((n) => MCP_TOOLS.includes(n));

		const created = await callTool(ctx, mcp, "create_target", { name: "QA-T8", goal: "QA goal via MCP" });
		const t8 = created.target.id;
		ids.t8 = t8;
		const a = await callTool(ctx, mcp, "add_milestone", { targetId: t8, title: "QA-M8a" });
		const b = await callTool(ctx, mcp, "add_milestone", { targetId: t8, title: "QA-M8b", description: "QA via MCP" });
		const m8a = a.milestone.id;
		const m8b = b.milestone.id;
		const workdir = path.join(WORK_DIR, "c8");
		fs.mkdirSync(workdir, { recursive: true });
		const wf = await callTool(ctx, mcp, "create_workflow", { name: "QA-W8", runner: "claude", workdir, milestoneId: m8a });
		check(wf.workflow?.milestone?.id === m8a, `create_workflow with milestoneId: ${excerpt(wf.workflow?.milestone)}`);
		const moved = await callTool(ctx, mcp, "set_workflow_milestone", { workflowId: wf.workflow.id, milestoneId: m8b, order: 1 });
		check(moved.workflow?.milestone?.id === m8b && moved.workflow.milestoneOrder === 1, `set_workflow_milestone: ${excerpt(moved.workflow?.milestone)}`);
		await callTool(ctx, mcp, "record_target_release", {
			targetId: t8,
			milestoneId: m8b,
			version: "v0.8.0",
			tag: "QA-tag-8",
			links: [{ label: "QA", url: "https://example.com/qa/8" }],
		});
		await callTool(ctx, mcp, "add_target_note", { targetId: t8, message: "QA note via MCP" });

		const got = (await callTool(ctx, mcp, "get_target", { targetId: t8 })).target;
		check(same(got.milestones.map((m) => [m.title, m.position]), [["QA-M8a", 1], ["QA-M8b", 2]]), `milestones ${excerpt(got.milestones)}`);
		const gotB = milestoneOf(got, m8b);
		check(same(gotB?.workflows.map((w) => w.name), ["QA-W8"]), `QA-M8b workflows ${excerpt(gotB?.workflows)}`);
		check(gotB?.release?.version === "v0.8.0", `QA-M8b release ${excerpt(gotB?.release)}`);
		check(got.releases.some((r) => r.tag === "QA-tag-8"), "the release is not in releases");
		check(got.log.some((e) => e.kind === "decision" && e.message === "QA note via MCP"), "the note (kind decision) is not in the log");
		note(ctx, "get_target", { milestones: got.milestones.map((m) => [m.title, m.position, m.status]), log: got.log.slice(0, 3) });

		await callTool(ctx, mcp, "move_milestone", { targetId: t8, milestoneId: m8b, direction: "up" });
		const up = (await callTool(ctx, mcp, "get_target", { targetId: t8 })).target;
		check(same(up.milestones.map((m) => m.title), ["QA-M8b", "QA-M8a"]), `after move up: ${excerpt(up.milestones.map((m) => m.title))}`);
		await callTool(ctx, mcp, "move_milestone", { targetId: t8, milestoneId: m8b, direction: "down" });
		const down = (await callTool(ctx, mcp, "get_target", { targetId: t8 })).target;
		check(same(down.milestones.map((m) => [m.title, m.position]), [["QA-M8a", 1], ["QA-M8b", 2]]), `after move down: ${excerpt(down.milestones)}`);
	} finally {
		mcp.stop();
	}
}

const CASES = [
	["C1", "Targets CRUD", caseC1],
	["C2", "Milestones", caseC2],
	["C3", "Links", caseC3],
	["C4", "Derived status", caseC4],
	["C5", "Clone and delete", caseC5],
	["C6", "Releases, log, planner", caseC6],
	["C7", "Auth", caseC7],
	["C8", "MCP", caseC8],
];

// --------------------------------------------------------------------------------
// Runner, results and cleanup.

const results = {};

async function runCase(id, title, fn) {
	const ctx = newContext(id);
	const t0 = Date.now();
	process.stderr.write(`… ${id} ${title}\n`);
	let pass = false;
	let reason = null;
	try {
		await fn(ctx);
		pass = true;
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	results[id] = {
		id,
		title,
		result: pass ? "pass" : "fail",
		reason: reason ? redact(reason) : null,
		durationMs: Date.now() - t0,
		requests: ctx.requests,
		excerpts: ctx.excerpts,
		details: ctx.details,
	};
	process.stderr.write(redact(`${pass ? "✔" : "✖"} ${id} (${Math.round((Date.now() - t0) / 1000)}s)${reason ? `: ${reason}` : ""}\n`));
}

function writeResults(extra = {}) {
	const ordered = CASES.map(([id, title]) => results[id] ?? { id, title, result: "fail", reason: "did not run", requests: [], excerpts: [], details: {} });
	const summary = {
		generatedAt: iso(),
		hub: BASE_URL,
		qaHome: QA_HOME,
		targetDir: TARGET_DIR,
		planned: ordered.length,
		passed: ordered.filter((r) => r.result === "pass").length,
		failed: ordered.filter((r) => r.result !== "pass").length,
		cases: ordered,
		...extra,
	};
	fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(summary, null, 2))}\n`);
	return ordered;
}

/** Deletes every QA- Target (which unlinks its workflows) and then every QA- workflow on the QA hub. */
async function removeQaData(ctx) {
	const report = { targetsDeleted: [], workflowsDeleted: [], errors: [] };
	const targets = await api(ctx, "GET", "/api/targets?archived=include");
	for (const target of targets.json?.targets ?? []) {
		if (!String(target.name).startsWith("QA-")) continue;
		const res = await api(ctx, "DELETE", `/api/targets/${target.id}`);
		if (res.status === 200) report.targetsDeleted.push(target.name);
		else report.errors.push(`DELETE target ${target.name} → ${res.status}`);
	}
	const workflows = await api(ctx, "GET", "/api/workflows?archived=include");
	for (const workflow of workflows.json?.workflows ?? []) {
		if (!String(workflow.name).startsWith("QA-")) continue;
		const res = await api(ctx, "DELETE", `/api/workflows/${workflow.id}`);
		if (res.status === 200) report.workflowsDeleted.push(workflow.name);
		else report.errors.push(`DELETE workflow ${workflow.name} → ${res.status}`);
	}
	return report;
}

async function cleanup() {
	const ctx = newContext("cleanup");
	try {
		const report = await removeQaData(ctx);
		const targetsLeft = ((await api(ctx, "GET", "/api/targets?archived=include")).json?.targets ?? [])
			.filter((t) => String(t.name).startsWith("QA-"))
			.map((t) => t.name);
		const workflowsLeft = ((await api(ctx, "GET", "/api/workflows?archived=include")).json?.workflows ?? [])
			.filter((w) => String(w.name).startsWith("QA-"))
			.map((w) => w.name);
		return { ...report, targetsLeft, workflowsLeft, requests: ctx.requests };
	} catch (err) {
		return { error: redact(String(err)), requests: ctx.requests };
	}
}

async function main() {
	const t0 = Date.now();
	fs.mkdirSync(WORK_DIR, { recursive: true });
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) })
		.then((r) => r.status)
		.catch(() => 0);
	if (health !== 200) process.stderr.write(`the QA hub at ${BASE_URL} does not answer /health (${health})\n`);
	let preclean = null;
	let cleanupReport = null;
	try {
		// A rerun starts clean: an interrupted earlier run may have left QA data.
		preclean = await removeQaData(newContext("preclean"));
		for (const [id, title, fn] of CASES) await runCase(id, title, fn);
	} finally {
		cleanupReport = await cleanup();
	}
	const ordered = writeResults({
		durationMs: Date.now() - t0,
		preclean: { targetsDeleted: preclean?.targetsDeleted ?? [], workflowsDeleted: preclean?.workflowsDeleted ?? [] },
		cleanup: cleanupReport,
	});
	for (const r of ordered) process.stdout.write(redact(r.result === "pass" ? `PASS ${r.id} ${r.title}\n` : `FAIL ${r.id} ${r.title}: ${r.reason}\n`));
	const passed = ordered.filter((r) => r.result === "pass").length;
	const failed = ordered.length - passed;
	process.stdout.write(`QA SUMMARY planned=${ordered.length} passed=${passed} failed=${failed}\n`);
	process.stdout.write(`details: ${RESULTS_FILE}\n`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
	try {
		writeResults({ fatal: redact(String(err?.stack ?? err)) });
	} catch {}
	process.stderr.write(redact(`fatal: ${String(err?.stack ?? err)}\n`));
	process.stdout.write(`QA SUMMARY planned=${CASES.length} passed=0 failed=${CASES.length}\n`);
	process.exit(1);
});

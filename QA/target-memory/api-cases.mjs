#!/usr/bin/env node
/**
 * Target memory — QA script cases C1–C8 and C13 (workflow "Target memory 1/1 ·
 * target"). The browser cases C9–C12 are run by the QA agent.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline,
 * which exports:
 *   QA_BASE_URL    throwaway hub (default http://127.0.0.1:8993)
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken)
 *   QA_AWB_URL     throwaway broker (only used to locate its event log)
 *   QA_HOME        /tmp/target-qa-<port> (target/, awb/, work/)
 *   QA_TARGET_DIR  the Target repository
 *
 * Safety: refuses to run (exit 2) when the hub is the live one (port 8893), when
 * the config is under the real ~/.target, or when QA_HOME is inside the real
 * HOME. Writes nothing under the real HOME: QA workflows run in $QA_HOME/work,
 * the MCP child and the skills dry run get HOME=$QA_HOME/home. It only READS the
 * Claude transcripts of the QA workdirs (~/.claude/projects/-tmp-target-qa-…).
 * Tokens never reach the output or the results file.
 *
 * Output: `PASS Cn <title>` or `FAIL Cn <title>: <reason>` per case, then
 * `QA SUMMARY planned=9 passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (requests with method, path, status and short excerpts) go to
 * QA/target-memory/api-results.json next to this file.
 *
 * Cleanup (in `finally`, so a rerun starts clean): QA- lines and subsections are
 * removed by putting the memory back to the repository seed, and the QA-
 * workflows of this script are aborted and deleted on the QA hub.
 *
 * Plain Node >= 24, built-ins only.
 */
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const AWB_URL = (process.env.QA_AWB_URL || "").replace(/\/+$/, "");
{
	const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
	if (inside(HUB_CONFIG, REAL_TARGET)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (AWB_URL) {
		try {
			if (new URL(AWB_URL).port === "8890") refuse("QA_AWB_URL must not be the live broker (port 8890)");
		} catch {
			refuse(`QA_AWB_URL is not a URL (${JSON.stringify(AWB_URL)})`);
		}
	}
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
	if (!fs.existsSync(path.join(TARGET_DIR, "hub", "memory.ts"))) refuse(`QA_TARGET_DIR (${TARGET_DIR}) is not the Target repository with hub/memory.ts`);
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

const MEMORY_DIR = path.join(path.dirname(HUB_CONFIG), "memory");
const WORK_DIR = path.join(QA_HOME, "work");
const QA_USER_HOME = path.join(QA_HOME, "home");
const AWB_DB = path.join(QA_HOME, "awb", "events.db");
const CLAUDE_PROJECTS = path.join(REAL_HOME, ".claude", "projects");

const SEED = fs.readFileSync(path.join(TARGET_DIR, "memory", "workflows.md"), "utf8");
const SEED_VERSION = sha16(SEED);
const FIXED_HEADINGS = [
	"Hard rules",
	"Agent settings",
	"Roles → templates and pipelines",
	"When a pipeline or template is missing",
	"Lessons",
	"Projects",
];
const TODAY = new Date().toISOString().slice(0, 10);
const C7_TIMEOUT_MS = 6 * 60_000;
const C8_TIMEOUT_MS = 8 * 60_000;
const POLL_MS = 1_000;

// --------------------------------------------------------------------------------
// Secrets never leave this process: every text that is printed or written goes
// through `redact`.

const secrets = new Set([ADMIN_TOKEN]);

function redact(text) {
	let out = String(text);
	for (const secret of secrets) if (secret) out = out.split(secret).join("[REDACTED]");
	return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]").replace(/Token: [0-9a-f]{32,}/g, "Token: [REDACTED]");
}

// --------------------------------------------------------------------------------
// Small helpers.

function sha16(text) {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

/**
 * One HTTP call to the QA hub, logged on the case context (method, path, status,
 * a short excerpt; never the token).
 * `token`: undefined = the admin token, null = no Authorization header, string = that bearer.
 */
async function api(ctx, method, urlPath, body, { token, log = true } = {}) {
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	const bearer = token === undefined ? ADMIN_TOKEN : token;
	if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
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
		ctx.requests.push({
			method,
			path: urlPath,
			auth: bearer === null ? "none" : bearer === ADMIN_TOKEN ? "admin" : "other token",
			status,
			excerpt: excerpt(json ?? text, 200),
		});
	}
	return { status, json, text };
}

function expectStatus(res, expected, what) {
	const list = Array.isArray(expected) ? expected : [expected];
	check(list.includes(res.status), `${what}: expected HTTP ${list.join("/")}, got ${res.status} ${excerpt(res.json ?? res.text, 300)}`);
	return res.json;
}

async function readMemory(ctx, query = "") {
	return expectStatus(await api(ctx, "GET", `/api/memory/workflows${query}`), 200, `GET /api/memory/workflows${query}`);
}

async function history(ctx) {
	const json = expectStatus(await api(ctx, "GET", "/api/memory/workflows/history"), 200, "GET history");
	check(Array.isArray(json), "the history is not an array");
	return json;
}

/** A PATCH with source build-workflow and operatorApproved true unless `extra` says otherwise. */
async function patchMemory(ctx, baseVersion, ops, extra = {}) {
	return api(ctx, "PATCH", "/api/memory/workflows", {
		baseVersion,
		reason: `QA ${ctx.id}`,
		source: "build-workflow",
		operatorApproved: true,
		ops,
		...extra,
	});
}

async function putMemory(ctx, baseVersion, content, reason) {
	return api(ctx, "PUT", "/api/memory/workflows", { baseVersion, content, reason });
}

/** The seed with one QA filler bullet at the end of Lessons, exactly `bytes` long. */
function seedOfSize(bytes) {
	const filler = bytes - Buffer.byteLength(SEED) - 4 - "QA-filler ".length;
	return SEED.replace("## Projects", `- QA-filler ${"z".repeat(Math.max(1, filler))}\n\n## Projects`);
}

/** Puts the memory back to the repository seed (cleanup), whatever it holds now. */
async function restoreSeed(ctx, reason = "QA cleanup: back to the seed") {
	const current = await api(ctx, "GET", "/api/memory/workflows");
	if (current.status !== 200 || !current.json) return { ok: false, status: current.status };
	if (current.json.content === SEED) return { ok: true, unchanged: true };
	const res = await putMemory(ctx, current.json.version, SEED, reason);
	return { ok: res.status === 200 && res.json?.version === SEED_VERSION, status: res.status };
}

function level2Headings(json) {
	return (json.sections ?? []).filter((s) => s.level === 2).map((s) => s.heading);
}

async function waitFor(predicate, timeoutMs, intervalMs = POLL_MS) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) return null;
		await sleep(intervalMs);
	}
}

// --------------------------------------------------------------------------------
// QA workflows (C7, C8).

const createdWorkflows = new Map();

function workdirFor(caseId) {
	const dir = path.join(WORK_DIR, caseId.toLowerCase());
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

async function createWorkflow(ctx, body) {
	const json = expectStatus(await api(ctx, "POST", "/api/workflows", body), [200, 201], `create ${body.name}`);
	check(json?.workflow?.id, `create ${body.name}: no workflow in the answer`);
	createdWorkflows.set(json.workflow.id, body.name);
	return json.workflow;
}

async function addStep(ctx, workflowId, body) {
	const json = expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/steps`, body), [200, 201], "add step");
	check(json?.step?.id, "add step: no step in the answer");
	return json.step;
}

async function getWorkflow(ctx, workflowId, log = true) {
	const res = await api(ctx, "GET", `/api/workflows/${workflowId}`, undefined, { log });
	return res.status === 200 ? res.json : null;
}

async function startAll(ctx, workflowId) {
	const detail = await getWorkflow(ctx, workflowId);
	check(detail, `read ${workflowId} before start`);
	const stepIds = (detail.steps ?? []).map((s) => s.id);
	expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/start`, { stepIds }), 200, "start");
	return stepIds;
}

/** Stops whatever still runs in a QA workflow, then deletes it. Best effort (cleanup). */
async function removeQaWorkflow(ctx, workflowId) {
	const detail = await getWorkflow(ctx, workflowId, false);
	if (!detail) return;
	if (detail.workflow?.status === "recovering" || detail.workflow?.recovery) {
		await api(ctx, "POST", `/api/workflows/${workflowId}/recovery/abort`, {});
	}
	const again = await getWorkflow(ctx, workflowId, false);
	for (const step of again?.steps ?? []) {
		if (step.status === "running" || step.status === "queued") {
			await api(ctx, "POST", `/api/workflows/${workflowId}/steps/${step.id}/abort`, {});
		}
	}
	await api(ctx, "DELETE", `/api/workflows/${workflowId}`);
	createdWorkflows.delete(workflowId);
}

function transcriptDir(workdir) {
	return path.join(CLAUDE_PROJECTS, workdir.replace(/[^a-zA-Z0-9-]/g, "-"));
}

/** The Claude transcripts (*.jsonl) of a workdir, read only. */
function transcripts(workdir) {
	const dir = transcriptDir(workdir);
	let names = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
	} catch {
		return [];
	}
	return names.map((name) => {
		const file = path.join(dir, name);
		let text = "";
		try {
			text = fs.readFileSync(file, "utf8");
		} catch {}
		return { file, text };
	});
}

/** Prompts the throwaway broker received for `hook` (its events.db), read only. */
function brokerInputs(hook) {
	if (!fs.existsSync(AWB_DB)) return [];
	let db;
	try {
		db = new DatabaseSync(AWB_DB, { readOnly: true });
		return db
			.prepare("SELECT body FROM events WHERE hook = ? ORDER BY id")
			.all(hook)
			.map((row) => {
				try {
					return String(JSON.parse(String(row.body)).input ?? "");
				} catch {
					return "";
				}
			});
	} catch {
		return [];
	} finally {
		db?.close();
	}
}

// --------------------------------------------------------------------------------
// MCP client (C6): `node mcp/target-mcp.mjs` as a stdio client process.

function startMcp() {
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
			}, 30_000);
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
	return { request, notify, stop, stderr: () => stderr };
}

// --------------------------------------------------------------------------------
// The cases.

async function caseC1(ctx) {
	const file = path.join(MEMORY_DIR, "workflows.md");
	check(fs.existsSync(file), `${file} does not exist after the stack started`);
	const content = fs.readFileSync(file, "utf8");
	note(ctx, "file head", content.slice(0, 200));
	check(content === SEED, `${file} is not the repository seed (version ${sha16(content)}, seed ${SEED_VERSION}): the stack is not fresh or the seed was changed`);
	const headings = content.split("\n").filter((l) => /^## /.test(l)).map((l) => l.slice(3).trim());
	ctx.details.headings = headings;
	check(JSON.stringify(headings) === JSON.stringify(FIXED_HEADINGS), `the level-2 headings are ${JSON.stringify(headings)}`);
	const hard = content.slice(content.indexOf("## Hard rules"), content.indexOf("## Agent settings"));
	check(/`run-command`/.test(hard), "the Hard rules section has no `run-command` rule");
	check(/^- .*run-command.*operator's approval/m.test(hard), "the run-command rule is not a bullet asking for the operator's approval");
	if (process.platform !== "win32") {
		const mode = fs.statSync(MEMORY_DIR).mode & 0o777;
		ctx.details.folderMode = mode.toString(8);
		check(mode === 0o700, `memory/ has mode ${mode.toString(8)}, expected 700`);
	}

	const list = expectStatus(await api(ctx, "GET", "/api/memory"), 200, "GET /api/memory");
	const entry = (list.files ?? []).find((f) => f.name === "workflows");
	ctx.details.listed = entry;
	check(entry, "GET /api/memory does not list workflows");
	check(entry.bytes === Buffer.byteLength(SEED), `bytes ${entry.bytes}, expected ${Buffer.byteLength(SEED)}`);
	check(typeof entry.updatedAt === "string" && !Number.isNaN(Date.parse(entry.updatedAt)), `updatedAt ${entry.updatedAt}`);
	check(/^[0-9a-f]{16}$/.test(entry.version), `version ${entry.version} is not 16 hex characters`);
	check(entry.version === SEED_VERSION, `version ${entry.version}, expected the seed's ${SEED_VERSION}`);
}

async function caseC2(ctx) {
	const whole = await readMemory(ctx);
	check(whole.name === "workflows", `name ${whole.name}`);
	check(whole.content === SEED, "content is not the seed");
	check(whole.version === SEED_VERSION, `version ${whole.version}`);
	check(whole.bytes === Buffer.byteLength(SEED), `bytes ${whole.bytes}`);
	check(JSON.stringify(level2Headings(whole)) === JSON.stringify(FIXED_HEADINGS), `sections ${JSON.stringify(level2Headings(whole))}`);
	check(whole.sections.length === 6, `${whole.sections.length} sections, expected the six level-2 ones`);

	const one = await readMemory(ctx, "?section=Agent%20settings");
	note(ctx, "?section=Agent settings", one.content);
	check(one.sections.length === 1 && one.sections[0].heading === "Agent settings", `section answer ${JSON.stringify(one.sections.map((s) => s.heading))}`);
	check(/^## Agent settings/.test(one.content) && !one.content.includes("## Hard rules"), "the section answer holds more than that section");

	const missing = await api(ctx, "GET", "/api/memory/qa-missing");
	check(missing.status === 404, `qa-missing: HTTP ${missing.status}, expected 404`);

	const config = fs.readFileSync(HUB_CONFIG, "utf8");
	for (const name of ["..%2Fconfig", "Workflows", "a".repeat(41), "..%2F..%2Ftarget%2Fconfig.json"]) {
		const res = await api(ctx, "GET", `/api/memory/${name}`);
		check(res.status === 400, `${name.slice(0, 20)}: HTTP ${res.status}, expected 400`);
		check(res.json?.error === "invalid_name", `${name.slice(0, 20)}: error ${res.json?.error}`);
		check(!res.text.includes(ADMIN_TOKEN) && !res.text.includes("adminToken") && !res.text.includes(config.slice(0, 20)), `${name}: the answer shows something outside memory/`);
	}

	for (const [method, route, body] of [
		["GET", "/api/memory", undefined],
		["GET", "/api/memory/workflows", undefined],
		["GET", "/api/memory/workflows/history", undefined],
		["PATCH", "/api/memory/workflows", { baseVersion: SEED_VERSION, reason: "QA", source: "ui", ops: [{ action: "append", section: "Lessons", text: "- QA-unauthenticated" }] }],
	]) {
		const res = await api(ctx, method, route, body, { token: null });
		check(res.status === 401, `${method} ${route} without Authorization: HTTP ${res.status}, expected 401`);
	}
	check((await readMemory(ctx)).version === SEED_VERSION, "a refused request changed the memory");
}

async function caseC3(ctx) {
	const start = await readMemory(ctx);
	ctx.details.startVersion = start.version;
	const one = `- QA-rule one (${TODAY}; why: QA C3)`;
	const two = `- QA-rule two (${TODAY}; why: QA C3)`;
	const project = `- QA-project rule (${TODAY}; why: QA C3)`;
	const versions = [start.version];
	const step = async (label, ops, verify) => {
		const res = await patchMemory(ctx, versions.at(-1), ops);
		const json = expectStatus(res, 200, label);
		check(/^[0-9a-f]{16}$/.test(json.version) && json.version !== versions.at(-1), `${label}: no new version (${json.version})`);
		check(json.historyId, `${label}: no history entry`);
		versions.push(json.version);
		const read = await readMemory(ctx);
		check(read.version === json.version, `${label}: GET answers version ${read.version}, the write ${json.version}`);
		verify(read);
		note(ctx, label, `version ${json.version}`);
	};
	await step("append to Agent settings", [{ action: "append", section: "Agent settings", text: one }], (read) => {
		const section = read.sections.find((s) => s.heading === "Agent settings");
		check(section?.text.includes(one), "the appended line is not in Agent settings");
	});
	await step("replace it", [{ action: "replace", section: "Agent settings", find: one, text: two }], (read) => {
		check(!read.content.includes("QA-rule one") && read.content.includes(two), "the replace did not show");
	});
	await step("remove it", [{ action: "remove", section: "Agent settings", find: two }], (read) => {
		check(!read.content.includes("QA-rule"), "the removed line is still there");
	});
	await step("append to Projects / QA-project", [{ action: "append", section: "Projects / QA-project", text: project }], (read) => {
		check(/\n### QA-project\n\n/.test(read.content), "no ### QA-project subsection");
		check(read.sections.some((s) => s.heading === "Projects / QA-project" && s.level === 3), "the subsection is not in sections");
	});
	await step("remove the project line", [{ action: "remove", section: "Projects / QA-project", find: project }], (read) => {
		check(!read.content.includes("QA-project"), "the QA-project subsection is still there");
	});
	ctx.details.versions = versions;
	const end = await readMemory(ctx);
	check(!/QA-/.test(end.content), "QA- text is left in the memory");
	check(end.version === SEED_VERSION, `the final version ${end.version} is not the seed's ${SEED_VERSION}`);
}

async function caseC4(ctx) {
	let current = await readMemory(ctx);
	const before = current.version;

	const stale = await patchMemory(ctx, "0000000000000000", [{ action: "append", section: "Lessons", text: "- QA-stale" }]);
	check(stale.status === 409, `stale baseVersion: HTTP ${stale.status}, expected 409`);
	check(stale.json?.version === before, `the 409 carries version ${stale.json?.version}, expected ${before}`);

	const absent = await patchMemory(ctx, before, [{ action: "remove", section: "Lessons", find: "- QA-absent line" }]);
	check(absent.status === 400 && absent.json?.op === 0 && /^op 0 /.test(absent.json?.message ?? ""), `find absent: ${absent.status} ${excerpt(absent.json, 200)}`);

	const mixed = await patchMemory(ctx, before, [
		{ action: "append", section: "Lessons", text: "- QA-good line" },
		{ action: "remove", section: "Lessons", find: "- QA-missing line" },
	]);
	check(mixed.status === 400 && mixed.json?.op === 1, `good + bad op: ${mixed.status} ${excerpt(mixed.json, 200)}`);
	current = await readMemory(ctx);
	check(current.version === before && !current.content.includes("QA-good"), "the good op was applied although the request was refused");

	const heading = await patchMemory(ctx, before, [{ action: "remove", section: "Lessons", find: "## Lessons" }]);
	check(heading.status === 400, `PATCH removing ## Lessons: HTTP ${heading.status}, expected 400`);
	const withoutLessons = await putMemory(ctx, before, SEED.replace("## Lessons\n", ""), "QA C4 without Lessons");
	check(withoutLessons.status === 400 && withoutLessons.json?.error === "fixed_heading_missing", `PUT without ## Lessons: ${withoutLessons.status} ${withoutLessons.json?.error}`);
	note(ctx, "PUT without ## Lessons", withoutLessons.json?.message);

	const unapproved = await patchMemory(ctx, before, [{ action: "append", section: "Lessons", text: "- QA-unapproved" }], {
		source: "create-workflow",
		operatorApproved: undefined,
	});
	check(unapproved.status === 400 && unapproved.json?.error === "operator_approval_required", `create-workflow without operatorApproved: ${unapproved.status} ${unapproved.json?.error}`);

	const tooBig = await putMemory(ctx, before, seedOfSize(25 * 1024), "QA C4 too big");
	check(tooBig.status === 413, `PUT over 24 KiB: HTTP ${tooBig.status}, expected 413`);
	note(ctx, "413", tooBig.json?.message);
	current = await readMemory(ctx);
	check(current.version === before, "a refused request changed the memory");

	// find present twice: two identical lines, then a replace that names that line.
	const dup = await patchMemory(ctx, before, [
		{ action: "append", section: "Lessons", text: "- QA-dup line" },
		{ action: "append", section: "Lessons", text: "- QA-dup line" },
	]);
	const dupJson = expectStatus(dup, 200, "append the same QA line twice");
	const twice = await patchMemory(ctx, dupJson.version, [{ action: "replace", section: "Lessons", find: "- QA-dup line", text: "- QA-other line" }]);
	check(twice.status === 400 && twice.json?.op === 0 && /2 times/.test(twice.json?.message ?? ""), `find present twice: ${twice.status} ${excerpt(twice.json, 200)}`);
	check((await readMemory(ctx)).version === dupJson.version, "the refused replace changed the memory");

	const big = await putMemory(ctx, dupJson.version, seedOfSize(21 * 1024), "QA C4 between 20 and 24 KiB");
	const bigJson = expectStatus(big, 200, "PUT between 20 and 24 KiB");
	check(bigJson.bytes > 20 * 1024 && bigJson.bytes <= 24 * 1024, `bytes ${bigJson.bytes}`);
	check(typeof bigJson.warning === "string" && /20 KiB/.test(bigJson.warning), "the PUT answer has no warning");
	const bigRead = await readMemory(ctx);
	check(typeof bigRead.warning === "string" && bigRead.warning.length > 0, "GET has no warning above 20 KiB");
	note(ctx, "warning", bigRead.warning);

	const back = await putMemory(ctx, bigRead.version, SEED, "QA C4 back to the seed");
	expectStatus(back, 200, "PUT the seed back");
	const end = await readMemory(ctx);
	check(end.version === SEED_VERSION && end.content === SEED, `the memory did not end on the seed (version ${end.version})`);
}

async function caseC5(ctx) {
	const initial = await readMemory(ctx);
	const before = await history(ctx);
	const line = `- QA-history line (${TODAY}; why: QA C5)`;
	let version = initial.version;
	let firstChecked = false;
	const write = async (n) => {
		const ops = n % 2 === 1 ? [{ action: "append", section: "Lessons", text: line }] : [{ action: "remove", section: "Lessons", find: line }];
		const res = await api(
			ctx,
			"PATCH",
			"/api/memory/workflows",
			{ baseVersion: version, reason: `QA C5 write ${n}`, source: "ui", ops },
			{ log: n <= 2 || n >= 104 },
		);
		const json = expectStatus(res, 200, `write ${n}`);
		const previous = version;
		version = json.version;
		return { json, previous };
	};

	// The first write: one more entry, newest first, with at / source / reason / version.
	const { json: first, previous } = await write(1);
	const afterFirst = await history(ctx);
	check(afterFirst.length === Math.min(100, before.length + 1), `history ${before.length} → ${afterFirst.length} after one write`);
	const newest = afterFirst[0];
	note(ctx, "newest entry", newest);
	check(newest.id === first.historyId, "the newest entry is not the write's");
	check(newest.source === "ui" && newest.reason === "QA C5 write 1", `entry source/reason ${newest.source} / ${newest.reason}`);
	check(newest.version === previous, `entry version ${newest.version}, expected the replaced text's ${previous}`);
	check(!Number.isNaN(Date.parse(newest.at)), `entry at ${newest.at}`);
	for (let i = 1; i < afterFirst.length; i++) {
		check(afterFirst[i - 1].at >= afterFirst[i].at, "the history is not newest first");
	}
	const entry = expectStatus(await api(ctx, "GET", `/api/memory/workflows/history/${encodeURIComponent(newest.id)}`), 200, "GET the entry");
	check(entry.content === initial.content, "the entry does not hold the text it replaced");
	check(sha16(entry.content) === entry.version, "the entry's version is not its content's");
	firstChecked = true;

	for (let n = 2; n <= 105; n++) await write(n);
	const after105 = await history(ctx);
	ctx.details.historyAfter105 = after105.length;
	check(after105.length === 100, `after 105 writes the history holds ${after105.length} entries, expected 100`);
	check(after105[0].reason === "QA C5 write 105", `the newest entry is ${after105[0].reason}`);

	// Restore the newest entry (the text before write 105, without the QA line).
	const target = after105[0];
	const current = await readMemory(ctx);
	check(current.content.includes("QA-history line"), "write 105 (an append) is not in the memory");
	const stale = await api(ctx, "POST", `/api/memory/workflows/history/${encodeURIComponent(target.id)}/restore`, {
		baseVersion: "0000000000000000",
		reason: "QA C5 stale restore",
	});
	check(stale.status === 409 && stale.json?.version === current.version, `restore with a stale baseVersion: ${stale.status} ${excerpt(stale.json, 200)}`);
	const restored = await api(ctx, "POST", `/api/memory/workflows/history/${encodeURIComponent(target.id)}/restore`, {
		baseVersion: current.version,
		reason: "QA C5 restore",
	});
	const restoredJson = expectStatus(restored, 200, "restore");
	const targetEntry = expectStatus(await api(ctx, "GET", `/api/memory/workflows/history/${encodeURIComponent(target.id)}`), 200, "GET the restored entry");
	const afterRestore = await readMemory(ctx);
	check(afterRestore.content === targetEntry.content, "the restore did not bring the entry's text back");
	const withRestore = await history(ctx);
	check(withRestore[0].source === "restore" && withRestore[0].reason === "QA C5 restore", `the restore's entry: ${withRestore[0].source} / ${withRestore[0].reason}`);
	check(withRestore[0].id === restoredJson.historyId, "the restore's entry is not the newest");
	check(withRestore.length === 100, `history ${withRestore.length} after the restore, expected 100`);
	check(afterRestore.content === SEED && afterRestore.version === SEED_VERSION, `the memory did not end on the seed (version ${afterRestore.version})`);
	ctx.details.firstWriteChecked = firstChecked;
}

async function caseC6(ctx) {
	const mcp = startMcp();
	const calls = [];
	ctx.details.calls = calls;
	const call = async (name, args, { expectError = false } = {}) => {
		const reply = await mcp.request("tools/call", { name, arguments: args });
		const result = reply.result ?? {};
		const text = result.content?.[0]?.text ?? "";
		let parsed = null;
		try {
			parsed = JSON.parse(text);
		} catch {}
		calls.push({ name, isError: result.isError === true, result: excerpt(parsed ?? text, 300) });
		if (expectError) check(result.isError === true, `${name} should have failed: ${excerpt(text, 200)}`);
		else check(!result.isError && !reply.error, `${name} failed: ${excerpt(text || reply.error, 300)}`);
		return parsed;
	};
	const line = `- QA-mcp line (${TODAY}; why: QA C6)`;
	try {
		const init = await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qa-target-memory", version: "1" } });
		check(init.result?.serverInfo, "initialize failed");
		mcp.notify("notifications/initialized");
		const list = await mcp.request("tools/list");
		const names = (list.result?.tools ?? []).map((t) => t.name);
		check(names.includes("read_memory") && names.includes("update_memory"), `tools/list lacks the memory tools (${names.filter((n) => /memory/.test(n)).join(", ") || "none"})`);

		const read = await call("read_memory", {});
		check(typeof read?.content === "string" && read.content.includes("## Hard rules"), "read_memory returned no content");
		check(/^[0-9a-f]{16}$/.test(read?.version ?? ""), "read_memory returned no version");
		check(Array.isArray(read?.sections) && read.sections.filter((s) => s.level === 2).length === 6, "read_memory returned no sections");

		const ops = [{ action: "append", section: "Lessons", text: line }];
		const refused = await call("update_memory", { baseVersion: read.version, reason: "QA C6 without approval", source: "create-workflow", ops }, { expectError: true });
		check(refused?.error === "operator_approval_required" && refused?.status === 400, `update_memory without operatorApproved: ${excerpt(refused, 200)}`);
		check((await readMemory(ctx)).version === read.version, "the refused update_memory wrote");

		const saved = await call("update_memory", { baseVersion: read.version, reason: "QA C6 approved", source: "create-workflow", operatorApproved: true, ops });
		check(saved?.ok === true && saved.version !== read.version, `update_memory did not write: ${excerpt(saved, 200)}`);
		const entries = await history(ctx);
		check(entries[0].source === "create-workflow" && entries[0].reason === "QA C6 approved", `the history shows ${entries[0].source} / ${entries[0].reason}`);
		const lessons = await call("read_memory", { section: "Lessons" });
		check(lessons?.content.includes(line), "read_memory does not show the QA-mcp line");

		const removed = await call("update_memory", {
			baseVersion: saved.version,
			reason: "QA C6 cleanup",
			source: "create-workflow",
			operatorApproved: true,
			ops: [{ action: "remove", section: "Lessons", find: line }],
		});
		check(removed?.version === SEED_VERSION, `removing the QA-mcp line did not give back the seed (${removed?.version})`);

		// The size warning through read_memory (C4's "and read_memory in C6").
		const big = expectStatus(await putMemory(ctx, removed.version, seedOfSize(21 * 1024), "QA C6 warning"), 200, "PUT 21 KiB");
		const warned = await call("read_memory", {});
		check(typeof warned?.warning === "string" && /20 KiB/.test(warned.warning), "read_memory carries no warning above 20 KiB");
		expectStatus(await putMemory(ctx, big.version, SEED, "QA C6 back to the seed"), 200, "PUT the seed back");
		check((await readMemory(ctx)).version === SEED_VERSION, "the memory did not end on the seed");
	} finally {
		mcp.stop();
		ctx.details.mcpStderr = excerpt(mcp.stderr(), 300);
	}
}

const POINTER_TASK = "Copy, word for word, the sentence of your instructions that mentions read_memory. Do nothing else.";
const POINTER_CRITERIA = "The answer contains read_memory and /api/memory/workflows.";
const C7_CONTEXT = "QA-context: this workflow only checks prompts. Answer briefly.";

async function caseC7(ctx) {
	const workdir = workdirFor("C7");
	const workflow = await createWorkflow(ctx, {
		name: "QA-c7",
		workdir,
		runner: "claude",
		model: "haiku",
		sandbox: "host",
		permissionMode: "acceptEdits",
	});
	ctx.details.workflowId = workflow.id;
	try {
		expectStatus(await api(ctx, "PATCH", `/api/workflows/${workflow.id}/context`, { conversationContext: C7_CONTEXT }), 200, "set the context");
		const agent = await addStep(ctx, workflow.id, { description: POINTER_TASK, acceptanceCriteria: POINTER_CRITERIA, maxRetries: 0, useSubagent: false });
		const standalone = await addStep(ctx, workflow.id, {
			kind: "standalone",
			description: POINTER_TASK,
			acceptanceCriteria: POINTER_CRITERIA,
			maxRetries: 0,
			useSubagent: false,
		});
		ctx.details.stepIds = { agent: agent.id, standalone: standalone.id };
		await startAll(ctx, workflow.id);

		const done = await waitFor(async () => {
			const detail = await getWorkflow(ctx, workflow.id, false);
			const steps = (detail?.steps ?? []).filter((s) => s.kind !== "context");
			if (steps.length === 2 && steps.every((s) => s.status === "done")) return detail;
			if (detail?.workflow?.status === "failed") return detail;
			return null;
		}, C7_TIMEOUT_MS);
		const final = done ?? (await getWorkflow(ctx, workflow.id));
		const steps = (final?.steps ?? []).filter((s) => s.kind !== "context");
		ctx.details.steps = steps.map((s) => ({ kind: s.kind, status: s.status, result: excerpt(s.result, 400), error: excerpt(s.error, 200) }));
		check(done, `the steps were not done within 6 minutes (${steps.map((s) => `${s.kind} ${s.status}`).join(", ")})`);
		for (const step of steps) {
			check(step.status === "done", `the ${step.kind} step is ${step.status}: ${excerpt(step.error, 200)}`);
			const result = String(step.result ?? "");
			check(result.includes("read_memory") && result.includes("/api/memory/workflows"), `the ${step.kind} step's result lacks read_memory or /api/memory/workflows: ${excerpt(result, 200)}`);
		}
		const stored = String(final.workflow.conversationContext ?? "");
		ctx.details.storedContext = stored;
		check(stored === C7_CONTEXT, "the stored conversationContext changed");
		check(!stored.includes("read_memory"), "the stored conversationContext contains read_memory");
	} finally {
		await removeQaWorkflow(ctx, workflow.id);
	}
}

async function caseC8(ctx) {
	// The route without a token and with the admin token (not a recovery token).
	const anyId = crypto.randomUUID();
	const none = await api(ctx, "GET", `/api/workflows/${anyId}/recovery/memory`, undefined, { token: null });
	check(none.status === 401, `no token: HTTP ${none.status}, expected 401`);
	const admin = await api(ctx, "GET", `/api/workflows/${anyId}/recovery/memory`);
	check(admin.status === 401 || admin.status === 403, `the admin token: HTTP ${admin.status}, expected 401 or 403`);

	const workdir = workdirFor("C8");
	const workflow = await createWorkflow(ctx, {
		name: "QA-c8",
		workdir,
		runner: "claude",
		model: "haiku",
		recoveryModel: "haiku",
		sandbox: "host",
		// Operator decision (2026-12-13), throwaway hub only: with acceptEdits the
		// recovery agent cannot run the curl requests of the recovery API.
		permissionMode: "bypassPermissions",
		acceptBypassRisk: true,
	});
	ctx.details.workflowId = workflow.id;
	const recoveryHook = `${workflow.agentName}-recovery`;
	try {
		const step = await addStep(ctx, workflow.id, {
			description: "Answer with the single word no.",
			acceptanceCriteria: "The answer is exactly QA-IMPOSSIBLE-7f3.",
			maxRetries: 0,
			recoverOnFailure: true,
			maxRecoveries: 1,
			useSubagent: false,
		});
		ctx.details.stepId = step.id;
		const adminOnWorkflow = await api(ctx, "GET", `/api/workflows/${workflow.id}/recovery/memory`);
		check(adminOnWorkflow.status === 401 || adminOnWorkflow.status === 403, `the admin token on QA-c8: HTTP ${adminOnWorkflow.status}`);
		await startAll(ctx, workflow.id);

		const evidence = { routeStatus: null, routeHasHardRules: false, tokenSource: null, recoveryStatuses: [] };
		ctx.details.evidence = evidence;
		const findRecoveryTranscript = () =>
			transcripts(workdir).find((t) => t.text.includes("You are the Failure recovery agent") && t.text.includes(workflow.id)) ?? null;
		const tokenNow = () => {
			const transcript = findRecoveryTranscript();
			const fromTranscript = transcript ? /Token: ([0-9a-f]{64})/.exec(transcript.text)?.[1] : null;
			if (fromTranscript) return { token: fromTranscript, source: "transcript" };
			for (const input of brokerInputs(recoveryHook).reverse()) {
				const match = /Token: ([0-9a-f]{64})/.exec(input)?.[1];
				if (match) return { token: match, source: "broker prompt" };
			}
			return null;
		};

		// Wait (8 minutes at most) until the recovery has run. While it runs, call
		// the route with its token, taken from its prompt.
		const started = Date.now();
		let recovery = null;
		while (Date.now() - started < C8_TIMEOUT_MS) {
			const res = await api(ctx, "GET", `/api/workflows/${workflow.id}/recoveries`, undefined, { log: false });
			recovery = res.json?.recoveries?.[0] ?? null;
			if (recovery && !evidence.recoveryStatuses.includes(recovery.status)) evidence.recoveryStatuses.push(recovery.status);
			if (recovery?.status === "running" && !evidence.routeHasHardRules) {
				const found = tokenNow();
				if (found) {
					secrets.add(found.token);
					const route = await api(ctx, "GET", `/api/workflows/${workflow.id}/recovery/memory`, undefined, { token: found.token });
					evidence.routeStatus = route.status;
					evidence.tokenSource = found.source;
					evidence.routeHasHardRules = route.status === 200 && String(route.json?.content ?? "").includes("## Hard rules");
				}
			}
			const transcript = findRecoveryTranscript();
			const ranRequest0 = transcript && /tool_result[\s\S]*## Hard rules/.test(transcript.text);
			if (recovery && recovery.status !== "running") break;
			if (recovery?.status === "running" && evidence.routeHasHardRules && ranRequest0) break;
			await sleep(POLL_MS);
		}
		ctx.details.recovery = recovery ? { status: recovery.status, failureKind: recovery.failureKind, outcomeReason: excerpt(recovery.outcomeReason, 200) } : null;
		check(recovery, "no recovery started within 8 minutes");

		const transcript = await waitFor(() => findRecoveryTranscript(), 30_000);
		check(transcript, `no recovery transcript under ${transcriptDir(workdir)}`);
		ctx.details.transcript = transcript.file;
		const hasRequest0 = transcript.text.includes("Read the operator's workflow memory") && transcript.text.includes("/recovery/memory");
		check(hasRequest0, "the recovery prompt in the transcript has no request 0 (Read the operator's workflow memory, /recovery/memory)");
		const agentCallReturned = transcript.text
			.split("\n")
			.some((line) => line.includes("tool_result") && line.includes("## Hard rules"));
		evidence.agentCallReturnedHardRules = agentCallReturned;
		note(ctx, "evidence", evidence);
		check(
			agentCallReturned || evidence.routeHasHardRules,
			`the route did not answer ## Hard rules to the recovery's token (agent's call: ${agentCallReturned}; the script's call: HTTP ${evidence.routeStatus ?? "not made"})`,
		);
	} finally {
		const detail = await getWorkflow(ctx, workflow.id, false);
		if (detail?.workflow?.status === "recovering" || detail?.workflow?.recovery) {
			const aborted = await api(ctx, "POST", `/api/workflows/${workflow.id}/recovery/abort`, {});
			ctx.details.abortedRecovery = aborted.status;
		}
		await removeQaWorkflow(ctx, workflow.id);
	}
}

async function caseC13(ctx) {
	// C13 makes no HTTP request: its "requests" are the files it reads and the command it runs.
	const read = (rel) => {
		const text = fs.readFileSync(path.join(TARGET_DIR, rel), "utf8");
		ctx.requests.push({ method: "READ", path: rel, auth: "none", status: "ok", excerpt: excerpt(text.match(/^TARGET_SKILL_VERSION.*$|^export const TARGET_SKILL_VERSION.*$/m)?.[0] ?? `${text.length} chars`, 120) });
		return text;
	};
	for (const skill of ["build-workflow", "create-workflow", "target-workflows"]) {
		const text = read(`skills/${skill}/SKILL.md`);
		check(/^TARGET_SKILL_VERSION: "14"$/m.test(text), `skills/${skill} is not TARGET_SKILL_VERSION "14"`);
	}
	check(/export const TARGET_SKILL_VERSION = "14";/.test(read("hub/agent-sync.ts")), 'hub/agent-sync.ts is not TARGET_SKILL_VERSION "14"');
	check(/read_memory/.test(read("skills/target-workflows/SKILL.md")), "target-workflows does not mention read_memory");

	for (const skill of ["build-workflow", "create-workflow"]) {
		const lines = read(`skills/${skill}/SKILL.md`).split("\n");
		const at = lines.findIndex((l) => /^## Hard rules/.test(l));
		const firstSection = lines.findIndex((l) => /^## (0|1)\./.test(l));
		ctx.details[skill] = { hardRulesLine: at + 1, firstNumberedSection: firstSection + 1 };
		check(at >= 0 && at < 40, `${skill}: no "## Hard rules" near the top (line ${at + 1})`);
		check(firstSection === -1 || at < firstSection, `${skill}: the hard rules come after the numbered sections`);
		const end = lines.findIndex((l, i) => i > at && /^## /.test(l));
		const block = lines.slice(at, end === -1 ? undefined : end).join("\n");
		for (const [what, pattern] of [
			["read the memory first (read_memory)", /read_memory/],
			["run-command forbidden without the operator's approval", /`run-command` is forbidden[\s\S]*approv/],
			["propose create_pipeline instead", /create_pipeline/],
			["the mapping is a question", /mapping is a question/],
			["the contradiction check", /Already written/],
			["the operator's yes and update_memory with operatorApproved", /operator's yes[\s\S]*update_memory[\s\S]*operatorApproved/],
		]) {
			check(pattern.test(block), `${skill}: the hard rules lack ${what}`);
		}
	}

	fs.mkdirSync(QA_USER_HOME, { recursive: true });
	const out = spawnSync(process.execPath, [path.join(TARGET_DIR, "hub", "cli.ts"), "sync-skills", "--dry-run"], {
		cwd: TARGET_DIR,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: QA_USER_HOME,
			TARGET_HOME: path.join(QA_USER_HOME, ".target"),
			AWB_HOME: path.join(QA_USER_HOME, ".awb"),
		},
		encoding: "utf8",
		timeout: 120_000,
	});
	const text = `${out.stdout ?? ""}\n${out.stderr ?? ""}`;
	const paths = [...text.matchAll(/→ (\/[^\s(]+)/g)].map((m) => m[1]);
	ctx.requests.push({
		method: "EXEC",
		path: "HOME=$QA_HOME/home node hub/cli.ts sync-skills --dry-run",
		auth: "none",
		status: `exit ${out.status}`,
		excerpt: excerpt(`${paths.length} paths, first: ${paths[0] ?? "none"}`, 200),
	});
	ctx.details.syncDryRun = { status: out.status, lines: text.split("\n").filter(Boolean).slice(0, 30).map((l) => excerpt(l, 200)) };
	check(out.status === 0, `sync-skills --dry-run exited ${out.status}: ${excerpt(out.stderr, 300)}`);
	check(paths.length > 0, "sync-skills --dry-run named no path");
	const outside = paths.filter((p) => !(p === QA_USER_HOME || p.startsWith(`${QA_USER_HOME}/`)));
	check(outside.length === 0, `sync-skills --dry-run named paths outside ${QA_USER_HOME}: ${outside.slice(0, 3).join(", ")}`);
}

// --------------------------------------------------------------------------------
// Runner.

const CASES = [
	["C1", "Seed on a fresh hub", caseC1],
	["C2", "Read: whole file, one section, names, auth", caseC2],
	["C3", "Section operations (append, replace, remove, new project subsection)", caseC3],
	["C4", "Refusals write nothing (409, 400, 413, warning above 20 KiB)", caseC4],
	["C5", "History and restore (100 entries kept)", caseC5],
	["C6", "MCP tools read_memory and update_memory", caseC6],
	["C7", "Step agents get the pointer line (real agents)", caseC7],
	["C8", "Failure recovery reads the memory (real agents)", caseC8],
	["C13", "Skills version 14 and sync-skills dry run", caseC13],
];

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
		seedVersion: SEED_VERSION,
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

/** Deletes the QA-c7 / QA-c8 workflows on the QA hub (left by an interrupted earlier run, or by this one). */
async function removeQaWorkflowsByName(ctx) {
	const listed = await api(ctx, "GET", "/api/workflows?archived=include");
	for (const wf of listed.json?.workflows ?? []) {
		if (wf.name === "QA-c7" || wf.name === "QA-c8") await removeQaWorkflow(ctx, wf.id);
	}
}

async function cleanup() {
	const ctx = newContext("cleanup");
	const report = {};
	try {
		for (const id of [...createdWorkflows.keys()]) await removeQaWorkflow(ctx, id);
		await removeQaWorkflowsByName(ctx);
		report.workflowsLeft = ((await api(ctx, "GET", "/api/workflows?archived=include")).json?.workflows ?? [])
			.filter((wf) => wf.name === "QA-c7" || wf.name === "QA-c8")
			.map((wf) => wf.name);
	} catch (err) {
		report.workflowsError = String(err);
	}
	try {
		report.memory = await restoreSeed(ctx);
		const end = await api(ctx, "GET", "/api/memory/workflows");
		report.memoryEndsOnSeed = end.json?.version === SEED_VERSION;
		report.qaTextLeft = /QA-/.test(String(end.json?.content ?? ""));
	} catch (err) {
		report.memoryError = String(err);
	}
	report.requests = ctx.requests;
	return report;
}

async function main() {
	const t0 = Date.now();
	fs.mkdirSync(WORK_DIR, { recursive: true });
	fs.mkdirSync(QA_USER_HOME, { recursive: true });
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) })
		.then((r) => r.status)
		.catch(() => 0);
	if (health !== 200) process.stderr.write(`the QA hub at ${BASE_URL} does not answer /health (${health})\n`);
	let cleanupReport = null;
	try {
		// A rerun starts clean: an interrupted earlier run may have left its QA workflows.
		await removeQaWorkflowsByName(newContext("preclean"));
		for (const [id, title, fn] of CASES) await runCase(id, title, fn);
	} finally {
		cleanupReport = await cleanup();
	}
	const ordered = writeResults({ durationMs: Date.now() - t0, cleanup: cleanupReport });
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

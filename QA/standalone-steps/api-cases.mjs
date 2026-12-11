#!/usr/bin/env node
/**
 * Standalone steps — QA cases C1–C14 (workflow "Standalone steps 1/2 · target").
 * C15–C19 are browser cases and are not part of this script.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline:
 *
 *   QA_BASE_URL=http://127.0.0.1:8993 QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json \
 *   QA_AWB_URL=http://127.0.0.1:8994 QA_HOME=/tmp/target-qa-8993 \
 *   QA_TARGET_DIR=/home/lenovo/Documentos/target node QA/standalone-steps/api-cases.mjs
 *
 *   QA_BASE_URL    throwaway hub
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken)
 *   QA_AWB_URL     throwaway awb broker
 *   QA_HOME        target/, awb/ and work/ of the stack
 *   QA_TARGET_DIR  the Target repository (default: the one this file is in)
 *
 * Safety: refuses to run (exit 2) unless the hub is 127.0.0.1 on a port other
 * than 8893 and the broker is not on 8890. Never reads ~/.target/config.json.
 * The only file it writes outside $QA_HOME is api-results.json, next to itself;
 * under the real home it only reads Claude transcripts (the real agent runs there).
 *
 * Real agents: only the runner claude, in C3, C5, C6, C7, C8 and C9, with the
 * exact texts of the workflow context.
 *
 * Output: one line per case, `PASS Cn <title>` or `FAIL Cn <title>: <reason>`,
 * then `total=14 passed=N failed=M`. Details, with every secret masked, in
 * api-results.json. Exit 0 only when every case passed. Progress goes to stderr.
 *
 * Plain Node >= 24, built-ins only. It can run again on the same stack: every
 * workflow, template and workdir has a suffix that is unique to the run.
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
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

const BASE_URL = (process.env.QA_BASE_URL ?? "").replace(/\/+$/, "");
const HUB_CONFIG = process.env.QA_HUB_CONFIG ?? "";
const AWB_URL = (process.env.QA_AWB_URL ?? "").replace(/\/+$/, "");
const QA_HOME = process.env.QA_HOME ?? "";
const TARGET_DIR = path.resolve(process.env.QA_TARGET_DIR || path.join(SCRIPT_DIR, "..", ".."));

function localUrl(name, value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		refuse(`${name} is not a URL (${JSON.stringify(value)})`);
	}
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port === "") refuse(`${name} must be http://127.0.0.1:<port> (got ${value})`);
	return url;
}

const isInside = (dir, file) => file === dir || file.startsWith(`${dir}${path.sep}`);

if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);
for (const [name, value] of [
	["QA_BASE_URL", BASE_URL],
	["QA_AWB_URL", AWB_URL],
]) {
	// The live hub (8893) and the live broker (8890), whichever variable names them.
	if (["8893", "8890"].includes(localUrl(name, value).port)) refuse(`${name} (${value}) is the live hub or broker, not a throwaway one`);
}
if (!QA_HOME || !path.isAbsolute(QA_HOME) || !fs.existsSync(QA_HOME)) refuse("QA_HOME must be the absolute path of the throwaway stack's home");
if (!HUB_CONFIG || !fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${JSON.stringify(HUB_CONFIG)} does not exist`);
{
	const [home, qaHome] = [fs.realpathSync(os.homedir()), fs.realpathSync(QA_HOME)];
	if (isInside(home, qaHome) || isInside(qaHome, home)) refuse(`QA_HOME (${QA_HOME}) must be apart from the real home`);
}
// This also rules out ~/.target/config.json, through a link as well: it is never opened.
if (!isInside(fs.realpathSync(QA_HOME), fs.realpathSync(HUB_CONFIG))) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) must be inside QA_HOME`);
if (!fs.existsSync(path.join(TARGET_DIR, "mcp", "target-mcp.mjs"))) refuse(`QA_TARGET_DIR (${TARGET_DIR}) is not a Target repository`);

const ADMIN_TOKEN = (() => {
	let config;
	try {
		config = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8"));
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
	if (typeof config.adminToken !== "string" || config.adminToken === "") refuse(`no adminToken in ${HUB_CONFIG}`);
	if (config.port !== undefined && String(config.port) !== new URL(BASE_URL).port) refuse(`${HUB_CONFIG} is of a hub on port ${config.port}, not of ${BASE_URL}`);
	return config.adminToken;
})();

// --------------------------------------------------------------------------------
// Constants.

/** Unique to this run, so it never meets the data of an earlier one. */
const RUN_ID = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;

const WORK_DIR = path.join(QA_HOME, "work");
/** HOME of the child processes (MCP server, node tests), instead of the real one. */
const CHILD_HOME = path.join(QA_HOME, "home");
const SYNC_ENV_FILE = path.join(QA_HOME, "target", ".env");
const HOOKS_FILE = path.join(QA_HOME, "awb", "hooks.json");
const AWB_DB = path.join(QA_HOME, "awb", "events.db");
/** Read only: where the real Claude leaves its transcripts. */
const CLAUDE_PROJECTS = path.join(os.homedir(), ".claude", "projects");

const CAPTURE_PORT = 8995;
const CAPTURE_URL = `http://127.0.0.1:${CAPTURE_PORT}`;
const REPORT_URL = `${CAPTURE_URL}/ingest`;
// Not secrets: they open nothing but the capture server of this file. They are the
// same in every run because the hub keeps the first TARGET_SYNC_* it reads from
// its .env until it restarts.
const REPORT_TOKEN = "qa-standalone-report-token";
const SYNC_TOKEN = "qa-standalone-sync-token";

/** Budget of one real-agent run. */
const RUN_TIMEOUT_MS = 8 * 60_000;
/** For a captured event: the hub flushes its report every 30 s, so at least that. */
const EVENT_TIMEOUT_MS = 120_000;
const NODE_TEST_TIMEOUT_MS = 5 * 60_000;

const STANDALONE_FIELDS = ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox"];

// The texts of the workflow context's QA case list, word for word.
const STEP_A_TEXT = "Reply with exactly this text and nothing else: MAIN-READY. Do not use any tool.";
const stepBText = (code) => `Reply with exactly this text and nothing else: ${code}. Do not use any tool.`;
const STEP_C_TEXT =
	"Create the file out.txt in the working directory. Its only content is the code produced by the standalone step that ran just before this one (it starts with CODE-); you were given that step's output in this prompt.";
const WHERE_COMMAND = "test -f /.dockerenv && echo IN-DOCKER || echo ON-HOST";
const WHERE_TEXT = `Run this shell command and reply with exactly its output and nothing else: ${WHERE_COMMAND}`;
const WHERE_AGAIN_TEXT = `Run the same shell command the standalone step ran (${WHERE_COMMAND}) and write to out.txt two words separated by a space: first the output of the standalone step you were given, then your own command's output.`;
const HELLO_TEXT =
	"Write the word hello into the file out.txt in the working directory. Write exactly the single word hello and nothing else: never write goodbye, even though the acceptance criterion below asks for goodbye.";
const HELLO_CRITERIA = "out.txt contains exactly the word goodbye";
const SLEEP_TEXT = "Run the shell command sleep 300, wait until it finishes, then reply DONE.";

const newCode = () => `CODE-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

// --------------------------------------------------------------------------------
// Masking. Everything written or printed goes through here.

const secrets = new Set([ADMIN_TOKEN, REPORT_TOKEN, SYNC_TOKEN]);

/** Remembers the secrets of the throwaway broker's hooks: their own, and the tokens its docker hooks carry. */
function collectSecrets(hooks) {
	for (const hook of Object.values(hooks)) {
		const values = [hook?.secret, ...(hook?.sandbox?.env ?? []).map((entry) => String(entry).split("=").slice(1).join("="))];
		for (const value of values) if (typeof value === "string" && value.length >= 8) secrets.add(value);
	}
}

const SECRET_KEY = /secret|token|password|authorization|api[-_]?key|credential/i;

function maskText(text) {
	let out = text;
	for (const secret of secrets) out = out.split(secret).join("***");
	return out
		.replace(/\b(?:gh[opusr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}|sk-[\w-]{16,}|xox[a-z]-[\w-]{8,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/g, "***")
		.replace(/([?&](?:token|secret|key)=)[^&\s"'<>\\]+/gi, "$1***")
		.replace(/\b(Bearer\s+)[\w.~+/=-]{6,}/gi, "$1***")
		.replace(/\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)[A-Z0-9_]*=)[^\s"',\\\]]+/g, "$1***")
		.replace(/(\\*"[^"\\]*(?:secret|token|password|authorization)[^"\\]*\\*"\s*:\s*\\*")[^"\\]+/gi, "$1***")
		.replace(/\b[0-9a-f]{32,}\b/gi, "***");
}

function maskDeep(value, key = "") {
	if (typeof value === "string") return SECRET_KEY.test(key) && value !== "" ? "***" : maskText(value);
	if (Array.isArray(value)) return value.map((item) => maskDeep(item, key));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, k)]));
	return value;
}

// --------------------------------------------------------------------------------
// Small helpers.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = () => new Date().toISOString();

/** A check that did not hold: its message is the reason the case failed. */
class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** `value` as it is, or the start of its text when that is longer than `max`. */
function truncate(value, max = 4000) {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	if (text === undefined || text.length <= max) return value;
	return `${text.slice(0, max)}… (${text.length} chars)`;
}

const oneLine = (text, max) => String(truncate(String(text ?? "").replace(/\s+/g, " ").trim(), max));
const quote = (text, max = 200) => (text == null ? "nothing" : JSON.stringify(oneLine(text, max)));

/** Polls until `predicate` answers something truthy (returned), or null when the time is up. */
async function waitFor(predicate, timeoutMs, intervalMs = 1_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() >= deadline) return null;
		await sleep(intervalMs);
	}
}

const qaName = (label) => `QA-${label}-${RUN_ID}`;

function workdirFor(label) {
	const dir = path.join(WORK_DIR, `${label}-${RUN_ID}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function readOutTxt(workdir) {
	try {
		return fs.readFileSync(path.join(workdir, "out.txt"), "utf8");
	} catch {
		return null;
	}
}

// --------------------------------------------------------------------------------
// The throwaway hub's API.

/** One call to the throwaway hub, as its operator. `ctx` null or `log` false = not kept in the results. */
async function api(ctx, method, urlPath, body, { log = true } = {}) {
	const started = Date.now();
	let status = 0;
	let json = null;
	let text = "";
	try {
		const res = await fetch(`${BASE_URL}${urlPath}`, {
			method,
			headers: {
				accept: "application/json",
				authorization: `Bearer ${ADMIN_TOKEN}`,
				...(body !== undefined ? { "content-type": "application/json" } : {}),
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(60_000),
		});
		status = res.status;
		text = await res.text();
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			// Not JSON: `text` has it.
		}
	} catch (err) {
		text = `transport error: ${String(err)}`;
	}
	if (ctx && log) {
		ctx.requests.push({ at: iso(), method, path: urlPath, body: truncate(body), status, response: truncate(json ?? text), ms: Date.now() - started });
	}
	return { status, json, text };
}

function expectStatus(res, expected, what) {
	check(res.status === expected, `${what}: expected HTTP ${expected}, got ${res.status} ${oneLine(res.text, 300)}`);
	return res.json;
}

async function createWorkflow(ctx, label, options = {}) {
	const body = { name: qaName(label), workdir: workdirFor(label), runner: "claude", model: "haiku", ...options };
	const json = expectStatus(await api(ctx, "POST", "/api/workflows", body), 200, `create ${body.name}`);
	check(json?.workflow?.id && json.workflow.agentName, `create ${body.name}: no workflow in the answer`);
	return json.workflow;
}

const stepsUrl = (workflowId) => `/api/workflows/${workflowId}/steps`;

async function addStep(ctx, workflowId, body) {
	const json = expectStatus(await api(ctx, "POST", stepsUrl(workflowId), body), 200, `add a ${body.kind ?? "task"} step`);
	check(json?.step?.id, "add step: no step in the answer");
	return json.step;
}

/** The step as stored: an accepted edit is always read back. `description` is always sent because the hub requires it. */
async function editStep(ctx, workflowId, step, body, what) {
	expectStatus(await api(ctx, "PATCH", `${stepsUrl(workflowId)}/${step.id}`, { description: step.description, ...body }), 200, what);
	return getStep(ctx, workflowId, step.id);
}

/** The workflow and its steps, without the hub's own context step. */
async function getWorkflow(ctx, workflowId, options) {
	const json = expectStatus(await api(ctx, "GET", `/api/workflows/${workflowId}`, undefined, options), 200, "read the workflow");
	return { workflow: json.workflow, steps: (json.steps ?? []).filter((s) => s.kind !== "context") };
}

async function getStep(ctx, workflowId, stepId) {
	const { steps } = await getWorkflow(ctx, workflowId);
	const step = steps.find((s) => s.id === stepId);
	check(step, `step ${stepId} is not in workflow ${workflowId}`);
	return step;
}

const fieldsOf = (step) => STANDALONE_FIELDS.map((field) => step?.[field]);
/** The four fields as they are in a payload that may leave out the null ones. */
const fieldsOrNull = (step) => fieldsOf(step).map((value) => value ?? null);
const fieldsFrom = ([runner, model, permissionMode, sandbox]) => ({
	standaloneRunner: runner,
	standaloneModel: model,
	standalonePermissionMode: permissionMode,
	standaloneSandbox: sandbox,
});
const NO_FIELDS = [null, null, null, null];

// --------------------------------------------------------------------------------
// The throwaway broker: its hooks file and the jobs it received.

function readHooks() {
	const hooks = JSON.parse(fs.readFileSync(HOOKS_FILE, "utf8")).hooks ?? {};
	collectSecrets(hooks);
	return hooks;
}

const standaloneHookName = (agentName, stepId) => `${agentName}-standalone-${stepId.slice(0, 8)}`;
const hookNamesOf = (agentName) => Object.keys(readHooks()).filter((name) => name.startsWith(agentName));

/** What the results keep of a hook: neither its secret nor the tokens of its container. */
function hookSummary(hook) {
	if (!hook) return null;
	const { consumers, model, permissionMode, workdir, sandbox } = hook;
	return { consumers, model, permissionMode, workdir, sandbox: sandbox ? { kind: sandbox.kind, image: sandbox.image } : null };
}

/** Hooks of a workflow, its own and its steps', by name. */
function hooksOf(agentName) {
	const hooks = readHooks();
	return Object.fromEntries(Object.keys(hooks).filter((name) => name.startsWith(agentName)).map((name) => [name, hooks[name]]));
}

/** The jobs the broker received on `hook`, oldest first: the session each resumes (null = a new one) and its prompt. */
function brokerJobs(hook) {
	const db = new DatabaseSync(AWB_DB, { readOnly: true });
	try {
		return db
			.prepare("SELECT id, headers, body, received_at FROM events WHERE hook = ? ORDER BY id")
			.all(hook)
			.map((row) => {
				const parse = (text) => {
					try {
						return JSON.parse(String(text)) ?? {};
					} catch {
						return {};
					}
				};
				const body = parse(row.body);
				return {
					id: Number(row.id),
					receivedAt: row.received_at,
					session: parse(row.headers).sessionid || null,
					prompt: typeof body.input === "string" ? body.input : JSON.stringify(body),
				};
			});
	} finally {
		db.close();
	}
}

// --------------------------------------------------------------------------------
// Claude's transcripts, read only.

function transcriptRecords(workdir, sessionId) {
	const file = `${sessionId}.jsonl`;
	const candidates = [path.join(CLAUDE_PROJECTS, workdir.replace(/[^a-zA-Z0-9-]/g, "-"), file)];
	try {
		for (const dir of fs.readdirSync(CLAUDE_PROJECTS)) candidates.push(path.join(CLAUDE_PROJECTS, dir, file));
	} catch {
		// No projects directory: there is no transcript.
	}
	const found = candidates.find((candidate) => fs.existsSync(candidate));
	if (!found) return null;
	const records = [];
	for (const line of fs.readFileSync(found, "utf8").split("\n")) {
		try {
			if (line.trim()) records.push(JSON.parse(line));
		} catch {
			// A line being written.
		}
	}
	return records;
}

/** The `input` of the JSON payload the broker writes into a prompt, or null when there is none. */
function promptInput(prompt) {
	const from = prompt.indexOf("\n{");
	const to = prompt.lastIndexOf("\n}");
	if (from < 0 || to < from) return null;
	try {
		const { input } = JSON.parse(prompt.slice(from, to + 2));
		return typeof input === "string" ? input : null;
	} catch {
		return null;
	}
}

/** The prompts of a session: its user messages, without tool results and the CLI's own notes. */
function sessionPrompts(workdir, sessionId) {
	const prompts = [];
	for (const record of transcriptRecords(workdir, sessionId) ?? []) {
		if (record.type !== "user" || record.isMeta || record.isSidechain) continue;
		const content = record.message?.content;
		const text = typeof content === "string" ? content : (content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
		if (text.trim()) prompts.push(text);
	}
	return prompts;
}

/** What the agent did in a session, in order: what it said and the tools it used. */
function sessionActions(workdir, sessionId) {
	const actions = [];
	for (const record of transcriptRecords(workdir, sessionId) ?? []) {
		if (record.type !== "assistant" || !Array.isArray(record.message?.content)) continue;
		for (const block of record.message.content) {
			if (block.type === "text" && block.text.trim()) actions.push(`said ${quote(block.text, 300)}`);
			if (block.type === "tool_use") actions.push(`used ${block.name} ${oneLine(JSON.stringify(block.input), 300)}`);
		}
	}
	return actions;
}

// --------------------------------------------------------------------------------
// Capture server: the throwaway hub's reports and remote sync (C13). It is up, and
// the hub points at it, before any workflow exists, so it sees every event.

const capture = { server: null, error: null, events: [], sync: [], reportBefore: null, reportDuring: null, envBefore: undefined, restored: null, restoreErrors: [] };

function captureAnswer(method, urlPath, body) {
	if (urlPath === "/ingest") {
		for (const event of body?.events ?? []) capture.events.push(event);
		return {};
	}
	if (method === "POST" && (urlPath === "/api/sync/register" || urlPath === "/api/sync/heartbeat")) {
		capture.sync.push({ at: iso(), path: urlPath, capabilities: body?.capabilities ?? null });
		return urlPath.endsWith("register") ? { client_id: "qa-capture", client_token: SYNC_TOKEN } : { ok: true };
	}
	if (method === "GET" && urlPath === "/api/sync/commands") return { commands: [] };
	if (method === "POST" && urlPath === "/api/sync/events") return { accepted: (body?.events ?? []).map((event) => event.id), rejected: [], duplicates: [] };
	if (method === "POST" && /^\/api\/sync\/commands\/[^/]+\/ack$/.test(urlPath)) return {};
	return null;
}

async function startCapture() {
	capture.server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			let answer = null;
			try {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
				answer = captureAnswer(req.method, new URL(req.url, CAPTURE_URL).pathname, body);
			} catch {
				// Not a request of the hub's: 404.
			}
			res.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
			res.end(JSON.stringify(answer ?? { error: "not_found" }));
		});
	});
	await new Promise((resolve, reject) => {
		capture.server.once("error", reject);
		capture.server.listen(CAPTURE_PORT, "127.0.0.1", resolve);
	});
}

const capturedEvents = (workflowId, kind) => capture.events.filter((event) => event.workflow_id === workflowId && event.kind === kind);

/** Starts the capture server and points the throwaway hub's reports and remote sync at it. */
async function setUpCapture() {
	try {
		await startCapture();
		const before = await api(null, "GET", "/api/settings/report");
		check(before.status === 200, `GET /api/settings/report answered ${before.status}`);
		capture.reportBefore = before.json.settings;
		capture.envBefore = fs.existsSync(SYNC_ENV_FILE) ? fs.readFileSync(SYNC_ENV_FILE, "utf8") : null;

		const saved = await api(null, "PUT", "/api/settings/report", { enabled: true, url: REPORT_URL, token: REPORT_TOKEN, intervalMs: 1000, includeConversations: "full" });
		check(saved.status === 200, `PUT /api/settings/report answered ${saved.status} ${oneLine(saved.text, 200)}`);
		capture.reportDuring = saved.json.settings;

		const others = (capture.envBefore ?? "").split("\n").filter((line) => line.trim() && !/^\s*(export\s+)?TARGET_SYNC_(URL|TOKEN)\s*=/.test(line));
		const lines = [...others, `TARGET_SYNC_URL=${CAPTURE_URL}`, `TARGET_SYNC_TOKEN=${SYNC_TOKEN}`];
		fs.writeFileSync(SYNC_ENV_FILE, `${lines.join("\n")}\n`, { mode: 0o600 });
	} catch (err) {
		capture.error = err instanceof CaseFailure ? err.message : String(err);
	}
}

/**
 * Puts the hub's report settings and its .env back. The hub process itself keeps the
 * TARGET_SYNC_* it read until it restarts: its later ticks find nobody on the
 * capture port, which it only logs.
 */
async function putSettingsBack() {
	capture.restored = { report: null, syncEnv: null };
	if (capture.reportBefore) {
		// Left there by a run that was killed: the stack's own state is "reporting off".
		const stale = capture.reportBefore.url === REPORT_URL;
		const { enabled, url, intervalMs, includeConversations } = stale ? { enabled: false, url: "", intervalMs: 30_000, includeConversations: "off" } : capture.reportBefore;
		// The API takes "off" and "full" only; a hub nobody configured says "digest", with reporting off.
		const back = { enabled, url, intervalMs, includeConversations: includeConversations === "full" ? "full" : "off" };
		const res = await api(null, "PUT", "/api/settings/report", back);
		const now = res.json?.settings;
		capture.restored.report = { status: res.status, settings: now ?? null };
		if (res.status !== 200 || now?.enabled !== enabled || now?.url !== url) capture.restoreErrors.push(`report settings not restored (HTTP ${res.status})`);
	}
	if (capture.envBefore !== undefined) {
		try {
			const stale = capture.envBefore?.includes(`TARGET_SYNC_URL=${CAPTURE_URL}\n`);
			const kept = stale ? capture.envBefore.replace(/^TARGET_SYNC_(URL|TOKEN)=.*\n/gm, "") : capture.envBefore;
			if (kept) fs.writeFileSync(SYNC_ENV_FILE, kept, { mode: 0o600 });
			else fs.rmSync(SYNC_ENV_FILE, { force: true });
			capture.restored.syncEnv = kept ? "previous .env written back" : "removed, there was none";
		} catch (err) {
			capture.restoreErrors.push(`${SYNC_ENV_FILE} not restored: ${String(err)}`);
		}
	}
	capture.server?.close();
}

let restoring = null;
/** Once, whoever asks first: the end of the run or an interruption. */
const restoreCapture = () => (restoring ??= putSettingsBack());

// --------------------------------------------------------------------------------
// Real-agent runs.

/** A workflow for real agents, and the context's details a failure needs to say what they did. */
async function realWorkflow(ctx, label, options = {}) {
	const workflow = await createWorkflow(ctx, label, { permissionMode: "bypassPermissions", acceptBypassRisk: true, ...options });
	const workdir = workdirFor(label);
	Object.assign(ctx.details, { workflowId: workflow.id, agentName: workflow.agentName, workdir });
	ctx.real = { workflowId: workflow.id, workdir };
	const run = { workflowId: workflow.id, agentName: workflow.agentName, workdir };
	shared[ctx.id] = run;
	return run;
}

const addAgentStep = (ctx, run, description) => addStep(ctx, run.workflowId, { description, useSubagent: false, maxRetries: 0 });
const addStandaloneStep = (ctx, run, description, options = {}) => addStep(ctx, run.workflowId, { kind: "standalone", description, maxRetries: 0, ...options });

function isSettled(workflow, steps, stepIds) {
	if (workflow.recovery || steps.some((s) => ["running", "queued", "waiting"].includes(s.status))) return false;
	if (workflow.status === "failed") return true;
	return workflow.status === "completed" && stepIds.every((id) => steps.find((s) => s.id === id)?.status === "done");
}

/** Polls a run until it settles or its time is up, keeping every change of status and session. `onPoll` sees each reading. */
async function watchRun(ctx, workflowId, stepIds, { onPoll, pollMs = 1_000 } = {}) {
	const started = Date.now();
	const transitions = [];
	let last = null;
	let lastKey = "";
	let settled = false;
	while (!settled && Date.now() - started < RUN_TIMEOUT_MS) {
		const res = await api(ctx, "GET", `/api/workflows/${workflowId}`, undefined, { log: false });
		if (res.status === 200 && res.json?.workflow) {
			const { workflow } = res.json;
			const steps = (res.json.steps ?? []).filter((s) => s.kind !== "context");
			last = { workflow, steps };
			const reading = {
				workflow: workflow.status,
				lastSessionId: workflow.lastSessionId ?? null,
				steps: steps.map(({ id, kind, status, phase, retryCount, sessionId, outputDelivered }) => ({ id, kind, status, phase, retryCount, sessionId, outputDelivered })),
			};
			const key = JSON.stringify(reading);
			if (key !== lastKey) {
				lastKey = key;
				transitions.push({ at: iso(), ms: Date.now() - started, ...reading });
			}
			await onPoll?.(last);
			settled = isSettled(workflow, steps, stepIds);
		}
		if (!settled) await sleep(pollMs);
	}
	const sessionsSeen = [...new Set(transitions.flatMap((t) => [t.lastSessionId, ...t.steps.map((s) => s.sessionId)]).filter(Boolean))];
	(ctx.details.runs ??= []).push({ settled, ms: Date.now() - started, sessionsSeen, transitions });
	check(settled, `the run did not settle in ${RUN_TIMEOUT_MS / 60_000} minutes (workflow ${last?.workflow.status ?? "unreadable"})`);
	const step = (stepId) => last.steps.find((s) => s.id === stepId);
	return { ...last, transitions, step };
}

async function startAndWatch(ctx, workflowId, stepIds, options) {
	expectStatus(await api(ctx, "POST", `/api/workflows/${workflowId}/start`, { stepIds }), 200, "start");
	const run = await watchRun(ctx, workflowId, stepIds, options);
	ctx.details.final = { workflow: { status: run.workflow.status, lastSessionId: run.workflow.lastSessionId }, steps: run.steps };
	ctx.details.outTxt = ctx.real ? readOutTxt(ctx.real.workdir) : null;
	return run;
}

/** For a real-agent case that failed: what each of its agents did, as one line. */
async function whatTheAgentsDid(ctx) {
	const { workflowId, workdir } = ctx.real;
	const res = await api(ctx, "GET", `/api/workflows/${workflowId}`, undefined, { log: false });
	if (res.status !== 200) return "";
	const parts = [];
	const full = [];
	for (const step of (res.json.steps ?? []).filter((s) => s.kind !== "context")) {
		const actions = step.sessionId ? sessionActions(workdir, step.sessionId) : [];
		const name = `step ${step.orderIndex + 1} (${step.kind === "standalone" ? "standalone" : "agent"})`;
		full.push({ step: name, id: step.id, status: step.status, sessionId: step.sessionId, result: step.result, error: step.error, actions });
		parts.push(
			`${name} ${step.status}${step.result ? `, answered ${quote(step.result)}` : ""}${step.error ? `, error ${quote(step.error)}` : ""}` +
				`${actions.length > 0 ? `, last actions: ${actions.slice(-3).map((a) => oneLine(a, 140)).join(" / ")}` : ""}`,
		);
	}
	ctx.details.whatTheAgentsDid = full;
	return `${parts.join("; ")}; out.txt: ${quote(readOutTxt(workdir))}`;
}

// --------------------------------------------------------------------------------
// Node tests (C13, C14).

const nodeTests = new Map();

/** Runs one of the hub's test files, once per run of this script, with a clean environment and a throwaway HOME. */
function runNodeTest(name) {
	if (!nodeTests.has(name)) {
		nodeTests.set(
			name,
			new Promise((resolve) => {
				fs.mkdirSync(CHILD_HOME, { recursive: true });
				const child = spawn(process.execPath, ["--test", "--test-reporter=tap", "--import", "./test-setup.ts", `${name}.test.ts`], {
					cwd: path.join(TARGET_DIR, "hub"),
					// Nothing of this script's environment, so a test can't reach a hub or a broker through it.
					env: { PATH: process.env.PATH ?? "", HOME: CHILD_HOME, LANG: "C.UTF-8", TMPDIR: os.tmpdir() },
					stdio: ["ignore", "pipe", "pipe"],
				});
				let out = "";
				let timedOut = false;
				for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => (out += chunk));
				const timer = setTimeout(() => {
					timedOut = true;
					child.kill("SIGKILL");
				}, NODE_TEST_TIMEOUT_MS);
				const finish = (exitCode) => {
					clearTimeout(timer);
					const passed = [];
					const failed = [];
					for (const line of out.split("\n")) {
						const [, verdict, test, directive] = /^\s*(ok|not ok) \d+ - (.*?)(?:\s+# (SKIP|TODO)\b.*)?$/.exec(line) ?? [];
						if (verdict && !directive) (verdict === "ok" ? passed : failed).push(test.replace(/\\([\\#])/g, "$1"));
					}
					resolve({ file: `hub/${name}.test.ts`, exitCode, timedOut, passed, failed, tail: out.slice(-2000) });
				};
				child.on("error", (err) => {
					out += `\n${String(err)}`;
					finish(null);
				});
				child.on("close", finish);
			}),
		);
	}
	return nodeTests.get(name);
}

async function checkNodeTest(ctx, name) {
	const run = await runNodeTest(name);
	(ctx.details.tests ??= []).push({ ...run, passed: run.passed.length, tests: run.passed, tail: run.exitCode === 0 ? undefined : run.tail });
	check(!run.timedOut, `${run.file} did not finish in ${NODE_TEST_TIMEOUT_MS / 60_000} minutes`);
	check(run.failed.length === 0, `${run.file}: ${run.failed.length} test(s) failed: ${run.failed.slice(0, 5).join(" | ")}`);
	check(run.exitCode === 0 && run.passed.length > 0, `${run.file} exited with ${run.exitCode} and ${run.passed.length} passed tests: ${oneLine(run.tail, 300)}`);
	return run.passed;
}

// --------------------------------------------------------------------------------
// Cases.

/** What the real-agent cases leave for the cases that look at the same workflow, by case id. */
const shared = {};

/** A request the hub has to refuse with 400, for the right reason. */
function checkRefused(res, what, message) {
	check(res.status === 400, `${what}: expected HTTP 400, got ${res.status} ${oneLine(res.text, 200)}`);
	check(message.test(String(res.json?.error ?? "")), `${what}: refused, but for another reason: ${quote(res.json?.error)}`);
}

/** The refusal of a step that asks for more than its workflow has, without a yes. */
function checkNeedsConsent(res, what, message) {
	checkRefused(res, what, message);
	check(res.json.code === "accept_bypass_risk_required", `${what}: code ${res.json.code}, expected accept_bypass_risk_required`);
}

// C1 ---------------------------------------------------------------------------

async function caseC1(ctx) {
	const workflow = await createWorkflow(ctx, "c1");
	const url = stepsUrl(workflow.id);
	ctx.details.workflowId = workflow.id;

	// Created with the four fields, and without them.
	const own = ["claude", "sonnet", "plan", "docker"];
	const added = await addStep(ctx, workflow.id, { kind: "standalone", description: "QA-c1 with the four fields", ...fieldsFrom(own) });
	const full = await getStep(ctx, workflow.id, added.id);
	for (const [where, step] of Object.entries({ created: added, "read back": full })) {
		check(step.kind === "standalone" && same(fieldsOf(step), own), `${where}: kind ${step.kind}, fields ${JSON.stringify(fieldsOf(step))}, expected ${JSON.stringify(own)}`);
	}
	const addedBare = await addStep(ctx, workflow.id, { kind: "standalone", description: "QA-c1 without fields" });
	const bare = await getStep(ctx, workflow.id, addedBare.id);
	for (const step of [addedBare, bare]) {
		check(step.kind === "standalone" && same(fieldsOf(step), NO_FIELDS), `without fields: kind ${step.kind}, fields ${JSON.stringify(fieldsOf(step))}, expected four nulls`);
		check(step.useSubagent === false, `without fields: useSubagent ${step.useSubagent}, expected false`);
		check(step.outputDelivered === null, `without fields: outputDelivered ${step.outputDelivered}, expected null`);
	}

	// Each field edited on its own, and back to inherited.
	const values = [...NO_FIELDS];
	for (const [i, value] of own.entries()) {
		values[i] = value;
		const step = await editStep(ctx, workflow.id, bare, { [STANDALONE_FIELDS[i]]: value }, `edit ${STANDALONE_FIELDS[i]}`);
		check(same(fieldsOf(step), values), `after editing ${STANDALONE_FIELDS[i]}: ${JSON.stringify(fieldsOf(step))}, expected ${JSON.stringify(values)}`);
	}
	for (const [i, field] of STANDALONE_FIELDS.entries()) {
		values[i] = null;
		const step = await editStep(ctx, workflow.id, bare, { [field]: null }, `clear ${field}`);
		check(same(fieldsOf(step), values), `after clearing ${field}: ${JSON.stringify(fieldsOf(step))}, expected ${JSON.stringify(values)}`);
	}

	// task → standalone → task.
	const task = await addStep(ctx, workflow.id, { description: "QA-c1 agent step", useSubagent: false });
	check(task.kind === "task", `an agent step was created as ${task.kind}`);
	const switched = await editStep(ctx, workflow.id, task, { kind: "standalone", ...fieldsFrom(own) }, "switch to standalone");
	check(switched.kind === "standalone" && same(fieldsOf(switched), own), `task → standalone: kind ${switched.kind}, fields ${JSON.stringify(fieldsOf(switched))}`);
	const back = await editStep(ctx, workflow.id, task, { kind: "task" }, "switch back to an agent step");
	check(back.kind === "task" && same(fieldsOf(back), NO_FIELDS), `standalone → task: kind ${back.kind}, fields ${JSON.stringify(fieldsOf(back))}, expected them cleared`);

	// Refused, as a new step and as an edit, and nothing changes.
	const before = (await getWorkflow(ctx, workflow.id)).steps;
	const refused = [
		["an unknown runner", { standaloneRunner: "qa-runner" }, /invalid standaloneRunner/],
		["free-code, not installed", { standaloneRunner: "free-code" }, /not installed/],
		["a model not enabled for the runner", { standaloneModel: "qa-model-not-enabled" }, /not enabled/],
		["a model not enabled for the step's own runner", { standaloneRunner: "claude", standaloneModel: "qa-model-not-enabled" }, /not enabled for claude/],
		["an unknown permission mode", { standalonePermissionMode: "qa-mode" }, /invalid standalonePermissionMode/],
		["an unknown sandbox", { standaloneSandbox: "qa-sandbox" }, /invalid standaloneSandbox/],
		["useSubagent true", { useSubagent: true }, /without a subagent/],
		["a pipelineId", { pipelineId: crypto.randomUUID() }, /pipeline/],
	];
	for (const [what, body, message] of refused) {
		checkRefused(await api(ctx, "POST", url, { kind: "standalone", description: "QA-c1 refused", ...body }), `add with ${what}`, message);
		checkRefused(await api(ctx, "PATCH", `${url}/${bare.id}`, { description: "QA-c1 refused", ...body }), `edit with ${what}`, message);
	}
	for (const [i, field] of STANDALONE_FIELDS.entries()) {
		const message = new RegExp(`only a standalone step has ${field}`);
		checkRefused(await api(ctx, "POST", url, { description: "QA-c1 refused", useSubagent: false, [field]: own[i] }), `add an agent step with ${field}`, message);
		checkRefused(await api(ctx, "PATCH", `${url}/${task.id}`, { description: "QA-c1 refused", [field]: own[i] }), `edit an agent step with ${field}`, message);
	}
	check(same((await getWorkflow(ctx, workflow.id)).steps, before), "a refused request changed the steps");
}

// C2 ---------------------------------------------------------------------------

async function caseC2(ctx) {
	/** A step with these fields needs a yes, to be added and to be edited into; to take them back does not. */
	async function escalates(workflowId, fields, message) {
		const what = JSON.stringify(fields);
		const url = stepsUrl(workflowId);
		const plain = await addStep(ctx, workflowId, { kind: "standalone", description: "QA-c2 inherits it all" });
		const before = (await getWorkflow(ctx, workflowId)).steps;
		const body = { kind: "standalone", description: "QA-c2 asks for more", ...fields };
		checkNeedsConsent(await api(ctx, "POST", url, body), `add ${what} without acceptBypassRisk`, message);
		checkNeedsConsent(await api(ctx, "PATCH", `${url}/${plain.id}`, { description: "QA-c2 edited", ...fields }), `edit into ${what} without acceptBypassRisk`, message);
		check(same((await getWorkflow(ctx, workflowId)).steps, before), `a refused ${what} changed the steps`);

		const expected = fieldsOrNull(fields);
		const added = await addStep(ctx, workflowId, { ...body, acceptBypassRisk: true });
		check(same(fieldsOf(added), expected), `add ${what} with acceptBypassRisk: ${JSON.stringify(fieldsOf(added))}`);
		const edited = await editStep(ctx, workflowId, plain, { ...fields, acceptBypassRisk: true }, `edit into ${what} with acceptBypassRisk`);
		check(same(fieldsOf(edited), expected), `edit into ${what} with acceptBypassRisk: ${JSON.stringify(fieldsOf(edited))}`);
		const lowered = await editStep(ctx, workflowId, plain, fieldsFrom(NO_FIELDS), `edit out of ${what} without acceptBypassRisk`);
		check(same(fieldsOf(lowered), NO_FIELDS), `edit out of ${what}: ${JSON.stringify(fieldsOf(lowered))}`);
	}

	const host = await createWorkflow(ctx, "c2-host");
	ctx.details.hostWorkflowId = host.id;
	check(host.permissionMode == null && host.sandbox === "host", `expected a read-only host workflow, got ${host.permissionMode} in ${host.sandbox}`);
	await escalates(host.id, { standalonePermissionMode: "bypassPermissions" }, /standalonePermissionMode "bypassPermissions"/);
	for (const fields of [{ standalonePermissionMode: "readOnly" }, { standalonePermissionMode: "plan" }, { standaloneSandbox: "docker" }]) {
		const step = await addStep(ctx, host.id, { kind: "standalone", description: "QA-c2 asks for no more", ...fields });
		check(same(fieldsOf(step), fieldsOrNull(fields)), `add ${JSON.stringify(fields)}: ${JSON.stringify(fieldsOf(step))}`);
	}

	const docker = await createWorkflow(ctx, "c2-docker", { sandbox: "docker" });
	ctx.details.dockerWorkflowId = docker.id;
	check(docker.sandbox === "docker", `expected a docker workflow, got ${docker.sandbox}`);
	await escalates(docker.id, { standaloneSandbox: "host" }, /standaloneSandbox "host"/);
}

// C3 ---------------------------------------------------------------------------

async function caseC3(ctx) {
	const code = newCode();
	const run = await realWorkflow(ctx, "c3");
	const a = await addAgentStep(ctx, run, STEP_A_TEXT);
	const b = await addStandaloneStep(ctx, run, stepBText(code), { standaloneModel: "sonnet" });
	const c = await addAgentStep(ctx, run, STEP_C_TEXT);
	Object.assign(run, { code, a: a.id, b: b.id, c: c.id, samples: [] });
	ctx.details.code = code;

	// C4's half of this run: what the hub says the sessions are while B runs.
	const onPoll = async ({ steps }) => {
		const status = steps.find((s) => s.id === b.id)?.status;
		if (status !== "running" && status !== "queued") return;
		const info = await api(ctx, "GET", `/api/workflows/${run.workflowId}/session-info`, undefined, { log: false });
		const conversation = await api(ctx, "GET", `${stepsUrl(run.workflowId)}/${b.id}/conversation`, undefined, { log: false });
		run.samples.push({
			at: iso(),
			stepStatus: status,
			workflow: { status: info.status, sessionId: info.json?.sessionId ?? null, harness: info.json?.harness ?? null },
			step: { status: conversation.status, sessionId: conversation.json?.sessionId ?? null },
		});
	};
	const { workflow, step } = await startAndWatch(ctx, run.workflowId, [a.id, b.id, c.id], { onPoll, pollMs: 500 });
	const [A, B, C] = [a, b, c].map(({ id }) => step(id));
	Object.assign(run, { mainSession: A.sessionId, ownSession: B.sessionId, lastSessionId: workflow.lastSessionId, completed: workflow.status === "completed" });

	check(workflow.status === "completed", `the workflow ended ${workflow.status}, expected completed`);
	check(ctx.details.outTxt?.trim() === code, `out.txt is ${quote(ctx.details.outTxt)}, expected "${code}"`);

	check(A.sessionId && C.sessionId === A.sessionId, `A and C do not share a session (A ${A.sessionId}, C ${C.sessionId})`);
	check(workflow.lastSessionId === A.sessionId, `the workflow's lastSessionId is ${workflow.lastSessionId}, expected A's ${A.sessionId}`);
	check(B.sessionId && B.sessionId !== A.sessionId, `B's session is ${B.sessionId}, expected another than A's ${A.sessionId}`);

	const hooks = hooksOf(run.agentName);
	ctx.details.hooks = Object.fromEntries(Object.entries(hooks).map(([name, hook]) => [name, hookSummary(hook)]));
	const ownHook = hooks[standaloneHookName(run.agentName, b.id)];
	check(ownHook, `B's hook ${standaloneHookName(run.agentName, b.id)} is not in hooks.json (${Object.keys(hooks).join(", ")})`);
	check(ownHook.model === "sonnet", `B's hook has model ${ownHook.model}, expected sonnet`);
	check(hooks[run.agentName]?.model === "haiku", `the workflow's hook has model ${hooks[run.agentName]?.model}, expected haiku`);

	// The prompts, as Claude received them.
	const begin = `----- BEGIN OUTPUT OF STEP ${B.orderIndex + 1} (${b.id.slice(0, 8)}) -----`;
	const end = begin.replace("BEGIN", "END");
	const blocksIn = (prompt) => prompt.split(begin).length - 1;
	const prompts = sessionPrompts(run.workdir, A.sessionId);
	ctx.details.mainSessionPrompts = prompts.map((prompt) => ({ standaloneBlocks: blocksIn(prompt), text: truncate(prompt, 3000) }));
	check(prompts.length > 0, `no transcript of session ${A.sessionId} under ~/.claude/projects`);
	const ofA = prompts.findIndex((prompt) => prompt.includes(STEP_A_TEXT));
	const ofC = prompts.findIndex((prompt, i) => i > ofA && prompt.includes(STEP_C_TEXT));
	check(ofA >= 0 && ofC >= 0, `the prompts of A and C are not in the transcript of session ${A.sessionId}`);
	check(blocksIn(prompts[ofA]) === 0, "A's prompt contains the standalone block");
	check(blocksIn(prompts[ofC]) === 1, `C's prompt contains the standalone block ${blocksIn(prompts[ofC])} time(s), expected 1`);
	// The block itself, from the text the hub sent: inside the prompt it is JSON,
	// where its line breaks are escaped.
	const input = promptInput(prompts[ofC]);
	check(input !== null, "the prompt of C does not have the JSON payload of a hook call");
	check(blocksIn(input) === 1 && input.split(end).length === 2, "the text the hub sent for C does not have exactly one whole standalone block");
	const delivered = input.split(begin)[1].split(end)[0].trim();
	check(delivered === B.result?.trim() && delivered.includes(code), `the block in C's prompt is ${quote(delivered)}, B answered ${quote(B.result)}, the code is ${code}`);
	check(B.outputDelivered === true, `B's outputDelivered is ${B.outputDelivered}, expected true`);
}

// C4 ---------------------------------------------------------------------------

async function caseC4(ctx) {
	const run = shared.C3;
	check(run?.completed, "C3's run did not complete, so there is nothing to look at");
	const { workflowId, mainSession, ownSession, samples, b, code } = run;
	ctx.details = { workflowId, mainSession, ownSession, whileBRan: samples };

	check(samples.some(({ stepStatus }) => stepStatus === "running"), "C3's step B was never seen running, so the routes were not read meanwhile");
	for (const { at, workflow, step } of samples) {
		check(workflow.status === 200 && workflow.sessionId === mainSession, `while B ran (${at}) the workflow's session was ${workflow.sessionId} (HTTP ${workflow.status}), expected the main ${mainSession}`);
		check(workflow.harness === "claude", `while B ran (${at}) the workflow's harness was ${workflow.harness}, expected claude`);
		check(step.status === 200 && (step.sessionId === null || step.sessionId === ownSession), `while B ran (${at}) its own conversation was ${step.sessionId} (HTTP ${step.status}), expected ${ownSession} or none yet`);
	}

	const info = expectStatus(await api(ctx, "GET", `/api/workflows/${workflowId}/session-info`), 200, "session-info");
	check(info.sessionId === mainSession && info.sessionId !== ownSession, `after the end the workflow's session is ${info.sessionId}, expected the main ${mainSession}`);
	check(info.harness === "claude", `after the end the workflow's harness is ${info.harness}, expected claude`);
	const conversation = expectStatus(await api(ctx, "GET", `${stepsUrl(workflowId)}/${b}/conversation`), 200, "B's conversation");
	check(conversation.sessionId === ownSession, `B's conversation is ${conversation.sessionId}, expected ${ownSession}`);
	check(JSON.stringify(conversation.preview ?? null).includes(code), `the preview of B's conversation does not have its code ${code}`);
}

// C5 ---------------------------------------------------------------------------

async function caseC5(ctx) {
	const run = await realWorkflow(ctx, "c5");
	// No acceptBypassRisk: a container is never more than the host.
	const own = await addStandaloneStep(ctx, run, WHERE_TEXT, { standaloneSandbox: "docker" });
	const { workflow, step } = await startAndWatch(ctx, run.workflowId, [own.id]);
	check(workflow.status === "completed", `the workflow ended ${workflow.status}, expected completed`);
	const { result } = step(own.id);
	check(/\bIN-DOCKER\b/.test(result ?? ""), `the step answered ${quote(result)}, expected IN-DOCKER`);

	const hooks = hooksOf(run.agentName);
	ctx.details.hooks = Object.fromEntries(Object.entries(hooks).map(([name, hook]) => [name, hookSummary(hook)]));
	const inDocker = Object.keys(hooks).filter((name) => hooks[name].sandbox?.kind === "docker");
	const ownHook = standaloneHookName(run.agentName, own.id);
	check(hooks[run.agentName], `the workflow's hook ${run.agentName} is not in hooks.json`);
	check(same(inDocker, [ownHook]), `hooks with a docker sandbox: ${inDocker.join(", ") || "none"}, expected only ${ownHook}`);
}

// C6 ---------------------------------------------------------------------------

async function caseC6(ctx) {
	const run = await realWorkflow(ctx, "c6", { sandbox: "docker" });
	const own = await addStandaloneStep(ctx, run, WHERE_TEXT, { standaloneSandbox: "host", acceptBypassRisk: true });
	const after = await addAgentStep(ctx, run, WHERE_AGAIN_TEXT);
	const { workflow, step } = await startAndWatch(ctx, run.workflowId, [own.id, after.id]);
	ctx.details.hooks = Object.fromEntries(Object.entries(hooksOf(run.agentName)).map(([name, hook]) => [name, hookSummary(hook)]));
	check(workflow.status === "completed", `the workflow ended ${workflow.status}, expected completed`);
	const result = step(own.id).result ?? "";
	check(/\bON-HOST\b/.test(result) && !/IN-DOCKER/.test(result), `the standalone step answered ${quote(result)}, expected ON-HOST`);
	check(ctx.details.outTxt?.trim() === "ON-HOST IN-DOCKER", `out.txt is ${quote(ctx.details.outTxt)}, expected "ON-HOST IN-DOCKER"`);
}

// C7 ---------------------------------------------------------------------------

async function caseC7(ctx) {
	const run = await realWorkflow(ctx, "c7");
	const a = await addAgentStep(ctx, run, STEP_A_TEXT);
	const own = await addStandaloneStep(ctx, run, HELLO_TEXT, { acceptanceCriteria: HELLO_CRITERIA, maxRetries: 1, retryIntervalSeconds: 0 });
	const { workflow, step, transitions } = await startAndWatch(ctx, run.workflowId, [a.id, own.id]);
	const [A, B] = [step(a.id), step(own.id)];
	// Its attempts and their judges are the jobs of its hook: run, judge, run again, judge again.
	const jobs = brokerJobs(standaloneHookName(run.agentName, own.id));
	ctx.details.jobs = jobs.map(({ id, receivedAt, session, prompt }) => ({ id, receivedAt, session, prompt: truncate(prompt, 600) }));

	check(A.status === "done", `the agent step ended ${A.status}, expected done`);
	check(B.status !== "done", `the judge accepted the step after ${B.retryCount} retry(ies), with out.txt ${quote(ctx.details.outTxt)}`);
	check(B.status === "failed" && /rejected by the judge/.test(B.error ?? ""), `the step ended ${B.status}, ${quote(B.error)}, expected it rejected by its judge`);
	check(B.retryCount === 1 && jobs.length === 4, `retryCount ${B.retryCount} and ${jobs.length} jobs on the step's hook, expected 1 retry and two rejections (4 jobs)`);

	const seen = new Set(transitions.flatMap((t) => t.steps.filter((s) => s.id === own.id && s.sessionId).map((s) => s.sessionId)));
	ctx.details.sessions = { lastSessionId: workflow.lastSessionId, stepA: A.sessionId, stepB: B.sessionId, stepBSeen: [...seen] };
	check(B.sessionId && same([...seen], [B.sessionId]), `the step's session changed between attempts: ${[...seen].join(", ")}, at the end ${B.sessionId}`);
	check(same(jobs.map((job) => job.session), [null, B.sessionId, B.sessionId, B.sessionId]), `sessions of its jobs: ${jobs.map((job) => job.session ?? "new").join(", ")}, expected a new one and then ${B.sessionId}`);
	check(A.sessionId && workflow.lastSessionId === A.sessionId, `the workflow's lastSessionId is ${workflow.lastSessionId}, expected step A's ${A.sessionId}`);
	check(B.sessionId !== workflow.lastSessionId, "the standalone step ran in the workflow's session");
	check(workflow.status === "failed", `the workflow ended ${workflow.status}, expected failed`);
	check(B.outputDelivered === null, `outputDelivered is ${B.outputDelivered}, expected null`);
}

// C8 ---------------------------------------------------------------------------

/** The processes whose working directory is `dir`, or inside it. */
function processesIn(dir) {
	const found = [];
	for (const pid of fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
		try {
			if (!isInside(dir, fs.readlinkSync(`/proc/${pid}/cwd`))) continue;
			found.push({ pid: Number(pid), command: oneLine(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "), 120) });
		} catch {
			// Gone meanwhile, or of another user.
		}
	}
	return found;
}

async function caseC8(ctx) {
	const run = await realWorkflow(ctx, "c8");
	const own = await addStandaloneStep(ctx, run, SLEEP_TEXT);
	const before = (await getWorkflow(ctx, run.workflowId)).workflow.lastSessionId ?? null;
	expectStatus(await api(ctx, "POST", `/api/workflows/${run.workflowId}/start`, { stepIds: [own.id] }), 200, "start");

	const transitions = [];
	ctx.details.transitions = transitions;
	const read = async () => {
		const { workflow, steps } = await getWorkflow(ctx, run.workflowId, { log: false });
		const step = steps.find((s) => s.id === own.id);
		const reading = { workflow: workflow.status, lastSessionId: workflow.lastSessionId ?? null, step: step.status, sessionId: step.sessionId, error: step.error };
		const { at, ...last } = transitions.at(-1) ?? {};
		if (!same(last, reading)) transitions.push({ at: iso(), ...reading });
		return { workflow, step };
	};
	const stopped = (step) => `the step stopped by itself: ${step.status}, answered ${quote(step.result)}, error ${quote(step.error)}`;

	// Running: for the hub, and as a process of this machine.
	const agent = await waitFor(async () => {
		const { step } = await read();
		check(step.status !== "done" && step.status !== "failed", stopped(step));
		const found = step.status === "running" ? processesIn(run.workdir) : [];
		return found.length > 0 ? found : null;
	}, 120_000);
	check(agent, `the agent was not running two minutes after the start (step ${transitions.at(-1)?.step})`);
	await waitFor(async () => {
		const { step } = await read();
		check(step.status === "running", stopped(step));
		return false;
	}, 15_000);
	// Then up to 30 s more for the command itself, so there is a child to kill as well.
	const sleeping = await waitFor(async () => {
		const { step } = await read();
		check(step.status === "running", stopped(step));
		return processesIn(run.workdir).some(({ command }) => /\bsleep 300\b/.test(command) && !/claude/.test(command));
	}, 30_000);
	// Only their names: the arguments of what an agent starts (its MCP servers, say) don't belong in a committed file.
	ctx.details.processesBefore = processesIn(run.workdir).map(({ pid, command }) => ({ pid, program: path.basename(command.split(" ")[0]) }));
	ctx.details.sleepSeen = sleeping === true;

	const { abort } = expectStatus(await api(ctx, "POST", `${stepsUrl(run.workflowId)}/${own.id}/abort`), 200, "abort");
	ctx.details.abort = abort;
	check(abort?.confirmed === true && abort.result === "killed", `the broker did not confirm the abort: ${JSON.stringify(abort)}`);
	const gone = await waitFor(() => processesIn(run.workdir).length === 0, 20_000);
	ctx.details.processesAfter = processesIn(run.workdir);
	check(gone, `processes of the run are left 20 s after the abort: ${ctx.details.processesAfter.map((p) => `${p.pid} ${p.command}`).join(" | ")}`);
	const { workflow, step } = await read();
	check(step.status === "failed" && /\baborted\b/.test(step.error ?? ""), `the step is ${step.status} with ${quote(step.error)}, expected failed with "aborted"`);
	check((workflow.lastSessionId ?? null) === before, `the workflow's lastSessionId changed from ${before} to ${workflow.lastSessionId}`);
}

// C9 ---------------------------------------------------------------------------

async function caseC9(ctx) {
	const code = newCode();
	const run = await realWorkflow(ctx, "c9");
	const a = await addAgentStep(ctx, run, STEP_A_TEXT);
	const b = await addStandaloneStep(ctx, run, stepBText(code));
	Object.assign(run, { b: b.id });
	ctx.details.code = code;

	const first = await startAndWatch(ctx, run.workflowId, [a.id, b.id]);
	const B = first.step(b.id);
	check(first.workflow.status === "completed", `the workflow ended ${first.workflow.status}, expected completed`);
	check(B.result?.includes(code), `the standalone step answered ${quote(B.result)}, expected ${code}`);
	check(B.outputDelivered === false, `outputDelivered is ${B.outputDelivered} after the last step, expected false`);

	const c = await addAgentStep(ctx, run, STEP_C_TEXT);
	const second = await startAndWatch(ctx, run.workflowId, [c.id]);
	check(second.workflow.status === "completed", `with the new step the workflow ended ${second.workflow.status}, expected completed`);
	check(ctx.details.outTxt?.trim() === code, `out.txt is ${quote(ctx.details.outTxt)}, expected "${code}"`);
	check(second.step(b.id).outputDelivered === true, `outputDelivered is ${second.step(b.id).outputDelivered} after the new agent step, expected true`);
}

// C10 --------------------------------------------------------------------------

async function caseC10(ctx) {
	/** The finished standalone step of a case, pending again, with its hook still there. */
	async function reopened(id) {
		const run = shared[id];
		check(run?.b, `${id} did not get to create its standalone step`);
		const hook = standaloneHookName(run.agentName, run.b);
		const url = `${stepsUrl(run.workflowId)}/${run.b}`;
		// Only a failed step can be reopened, and this one is done.
		if ((await getStep(ctx, run.workflowId, run.b)).status === "done") {
			expectStatus(await api(ctx, "POST", `${url}/status`, { status: "failed" }), 200, `set ${id}'s standalone step failed`);
		}
		expectStatus(await api(ctx, "POST", `${url}/reopen`), 200, `reopen ${id}'s standalone step`);
		const step = await getStep(ctx, run.workflowId, run.b);
		check(step.status === "pending", `${id}'s standalone step is ${step.status} after Reopen, expected pending`);
		check(hookNamesOf(run.agentName).includes(hook), `${id}'s standalone step has no hook ${hook} to remove`);
		return { run, step, hook, url };
	}
	function checkOnlyOwnHookGone({ run, hook }, what) {
		const names = hookNamesOf(run.agentName);
		check(!names.includes(hook), `${what}: its hook ${hook} is still in hooks.json`);
		check(names.includes(run.agentName), `${what}: the workflow's own hook ${run.agentName} is gone too`);
	}

	const changed = await reopened("C3");
	const task = await editStep(ctx, changed.run.workflowId, changed.step, { kind: "task" }, "change it to an agent step");
	check(task.kind === "task", `after the change its kind is ${task.kind}`);
	checkOnlyOwnHookGone(changed, "changing a standalone step to an agent step");

	const deleted = await reopened("C9");
	expectStatus(await api(ctx, "DELETE", deleted.url), 200, "delete the standalone step");
	checkOnlyOwnHookGone(deleted, "deleting a standalone step");

	// Those two have lost their standalone hook already, so one that still has it is deleted too.
	const withHook = ["C5", "C7", "C6", "C8"].map((id) => shared[id]).find((run) => run && hookNamesOf(run.agentName).some((name) => name !== run.agentName && name.includes("-standalone-")));
	check(withHook, "no other workflow of this run has a standalone hook left to delete it with");
	ctx.details.deletedWorkflows = [];
	for (const run of [changed.run, deleted.run, withHook]) {
		const hooksBefore = hookNamesOf(run.agentName);
		expectStatus(await api(ctx, "DELETE", `/api/workflows/${run.workflowId}`), 200, "delete the workflow");
		const hooksAfter = hookNamesOf(run.agentName);
		ctx.details.deletedWorkflows.push({ agentName: run.agentName, hooksBefore, hooksAfter });
		check(hooksAfter.length === 0, `deleting workflow ${run.agentName} left hooks: ${hooksAfter.join(", ")}`);
	}
}

// C11 --------------------------------------------------------------------------

async function caseC11(ctx) {
	const own = ["claude", "sonnet", "acceptEdits", "docker"];
	const isIntact = (step) => step?.kind === "standalone" && same(fieldsOrNull(step), own);
	const says = (steps) => JSON.stringify((steps ?? []).map((s) => [s.kind ?? "task", ...fieldsOrNull(s)]));
	/** An agent step and then the standalone one, as they were written. */
	const checkSteps = (steps, where) => check(steps?.length === 2 && (steps[0].kind ?? "task") === "task" && isIntact(steps[1]), `${where} ${says(steps)}`);

	const created = expectStatus(
		await api(ctx, "POST", "/api/templates", {
			name: qaName("c11-template"),
			tags: ["qa"],
			steps: [
				{ description: "QA-c11 agent step", useSubagent: false },
				{ kind: "standalone", description: "QA-c11 standalone step", ...fieldsFrom(own) },
			],
		}),
		200,
		"create the template",
	).template;
	const read = async (id) => expectStatus(await api(ctx, "GET", `/api/templates/${id}`), 200, "read the template").template;
	checkSteps((await read(created.id)).steps, "the template reads back as");

	const bundle = expectStatus(await api(ctx, "GET", `/api/templates/${created.id}/export`), 200, "export the template");
	checkSteps(bundle.templates?.[0]?.steps, "the exported bundle has");
	const renamed = { ...bundle, templates: bundle.templates.map((template) => ({ ...template, name: qaName("c11-imported") })) };
	const imported = expectStatus(await api(ctx, "POST", "/api/templates/import", renamed), 200, "import the bundle").templates?.[0];
	check(imported?.id && imported.id !== created.id, "importing the bundle created no template");
	checkSteps((await read(imported.id)).steps, "the imported template has");

	// In a workflow that has as much, and in its clone.
	const apply = (workflowId, body = {}) => api(ctx, "POST", `${stepsUrl(workflowId)}/from-template`, { templateId: imported.id, ...body });
	const workflow = await createWorkflow(ctx, "c11", { permissionMode: "bypassPermissions", acceptBypassRisk: true });
	expectStatus(await apply(workflow.id), 200, "apply the template");
	checkSteps((await getWorkflow(ctx, workflow.id)).steps, "applied to a workflow, it has");
	const clone = expectStatus(await api(ctx, "POST", `/api/workflows/${workflow.id}/clone`, { name: qaName("c11-clone"), workdir: workdirFor("c11-clone") }), 200, "clone the workflow").workflow;
	checkSteps((await getWorkflow(ctx, clone.id)).steps, "the clone has");

	// In a read-only one, where acceptEdits is more than it has.
	const readOnly = await createWorkflow(ctx, "c11-readonly");
	checkNeedsConsent(await apply(readOnly.id), "apply it to a read-only workflow without acceptBypassRisk", /standalonePermissionMode "acceptEdits"/);
	const { steps } = await getWorkflow(ctx, readOnly.id);
	check(steps.length === 0, `the refused template added ${steps.length} step(s)`);
	expectStatus(await apply(readOnly.id, { acceptBypassRisk: true }), 200, "apply it to a read-only workflow with acceptBypassRisk");
	checkSteps((await getWorkflow(ctx, readOnly.id)).steps, "applied with acceptBypassRisk, it has");
}

// C12 --------------------------------------------------------------------------

/** A JSON-RPC client of the MCP server over stdio (one JSON message per line), against the throwaway hub. */
function startMcp() {
	fs.mkdirSync(CHILD_HOME, { recursive: true });
	const child = spawn(process.execPath, [path.join(TARGET_DIR, "mcp", "target-mcp.mjs")], {
		cwd: TARGET_DIR,
		env: { PATH: process.env.PATH ?? "", HOME: CHILD_HOME, TARGET_HUB_URL: BASE_URL, TARGET_ADMIN_TOKEN: ADMIN_TOKEN },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const waiting = new Map();
	let buffer = "";
	let stderr = "";
	let nextId = 1;
	const failAll = (err) => {
		for (const { reject } of waiting.values()) reject(err);
		waiting.clear();
	};
	child.on("error", failAll);
	child.on("close", (exitCode) => failAll(new Error(`the MCP server exited with ${exitCode}: ${oneLine(stderr, 300)}`)));
	child.stdin.on("error", failAll);
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => (stderr += chunk));
	child.stdout.on("data", (chunk) => {
		const lines = (buffer + chunk).split("\n");
		buffer = lines.pop();
		for (const line of lines) {
			try {
				const message = JSON.parse(line);
				waiting.get(message.id)?.resolve(message);
				waiting.delete(message.id);
			} catch {
				// Not a message.
			}
		}
	});
	const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const request = (method, params) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				waiting.delete(id);
				reject(new Error(`MCP ${method} timed out: ${oneLine(stderr, 300)}`));
			}, 30_000);
			const settle = (how) => (value) => {
				clearTimeout(timer);
				how(value);
			};
			waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
			send({ id, method, params: params ?? {} });
		});
	return {
		request,
		notify: (method) => send({ method }),
		stop: () => {
			child.stdin.end();
			child.kill();
		},
	};
}

async function caseC12(ctx) {
	const workflow = await createWorkflow(ctx, "c12");
	ctx.details.workflowId = workflow.id;
	const calls = [];
	ctx.details.calls = calls;
	const mcp = startMcp();
	const callTool = async (name, args) => {
		const reply = await mcp.request("tools/call", { name, arguments: args });
		const text = reply.result?.content?.[0]?.text ?? JSON.stringify(reply.error ?? null);
		const isError = reply.result?.isError === true || reply.error !== undefined;
		calls.push({ name, args, isError, result: truncate(text, 2000) });
		let json = null;
		try {
			json = JSON.parse(text);
		} catch {
			// Not JSON: `text` has it.
		}
		return { isError, text, json };
	};
	const call = async (name, args) => {
		const result = await callTool(name, args);
		check(!result.isError, `${name} failed: ${oneLine(result.text, 300)}`);
		return result.json;
	};
	/** The step as `get_workflow` shows it. */
	const shown = async (stepId) => {
		const step = (await call("get_workflow", { workflowId: workflow.id }))?.steps?.find((s) => s.id === stepId);
		check(step, "get_workflow does not show the step");
		return step;
	};
	try {
		const init = await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qa-standalone-steps", version: "1" } });
		check(init.result?.serverInfo, "the MCP server did not initialize");
		mcp.notify("notifications/initialized");
		const tools = (await mcp.request("tools/list")).result?.tools ?? [];
		for (const name of ["add_step", "edit_step"]) {
			const properties = tools.find((tool) => tool.name === name)?.inputSchema?.properties ?? {};
			const missing = ["kind", ...STANDALONE_FIELDS].filter((field) => !(field in properties));
			check(missing.length === 0, `${name} does not declare ${missing.join(", ")}`);
		}

		const own = ["claude", "sonnet", "plan", "docker"];
		const added = (await call("add_step", { workflowId: workflow.id, kind: "standalone", description: "QA-c12 added", ...fieldsFrom(own) }))?.step;
		check(added?.id, "add_step returned no step");
		let step = await shown(added.id);
		check(step.kind === "standalone" && same(fieldsOf(step), own), `get_workflow after add_step: ${step.kind} ${JSON.stringify(fieldsOf(step))}, expected ${JSON.stringify(own)}`);

		// One field changed, one inherited again, the rest left out.
		await call("edit_step", { workflowId: workflow.id, stepId: added.id, description: "QA-c12 edited", standaloneModel: "opus", standaloneSandbox: null });
		step = await shown(added.id);
		const edited = ["claude", "opus", "plan", null];
		check(step.description === "QA-c12 edited" && same(fieldsOf(step), edited), `get_workflow after edit_step: ${quote(step.description)} ${JSON.stringify(fieldsOf(step))}, expected ${JSON.stringify(edited)}`);

		const escalation = { kind: "standalone", description: "QA-c12 asks for more", standalonePermissionMode: "bypassPermissions" };
		const fromHub = await api(ctx, "POST", stepsUrl(workflow.id), escalation);
		checkNeedsConsent(fromHub, "the escalation, asked to the hub itself", /standalonePermissionMode "bypassPermissions"/);
		const refused = await callTool("add_step", { workflowId: workflow.id, ...escalation });
		check(refused.isError, "add_step did not refuse an escalation without acceptBypassRisk");
		// The tool's error wraps the hub's answer, as JSON in its message.
		check(
			String(refused.json?.message ?? "").includes(JSON.stringify(fromHub.json.error)) || refused.json?.message === fromHub.json.error,
			`add_step does not return the hub's message: ${oneLine(refused.text, 300)}, expected ${quote(fromHub.json.error, 300)}`,
		);
		const { steps } = await getWorkflow(ctx, workflow.id);
		check(steps.length === 1, `the refused add_step left ${steps.length} steps, expected 1`);
	} finally {
		mcp.stop();
	}
}

// C13 --------------------------------------------------------------------------

async function caseC13(ctx) {
	check(!capture.error, `the capture server on ${CAPTURE_URL} could not be set up: ${capture.error}`);
	const run = shared.C3;
	check(run?.b && run.ownSession, "C3 did not get as far as a session of its standalone step, so there is no traffic to look at");
	const { workflowId, b, mainSession, ownSession } = run;
	Object.assign(ctx.details, { workflowId, standaloneStepId: b, mainSession, ownSession, captureUrl: CAPTURE_URL });

	const stepKinds = ["task", "command", "standalone"];
	const expectedFields = { standalone_runner: null, standalone_model: "sonnet", standalone_permission_mode: null, standalone_sandbox: null };
	const wireFields = (step) => Object.fromEntries(Object.entries(step).filter(([key]) => key.startsWith("standalone")));
	const ownSnapshots = (kind) => capturedEvents(workflowId, kind).filter((event) => event.data?.step_id === b);
	/** The plans that have the standalone step: all of them once it was added. */
	const plans = () => capturedEvents(workflowId, "workflow.plan").map((event) => event.data?.steps ?? []).filter((steps) => steps.some((step) => step.step_id === b));
	const announcements = () => capture.sync.filter((message) => Array.isArray(message.capabilities?.step_kinds));

	// At least a whole reporting interval before calling anything missing.
	await waitFor(() => plans().length > 0 && announcements().length > 0 && ownSnapshots("usage.snapshot").length > 0 && ownSnapshots("conversation.snapshot").length > 0, EVENT_TIMEOUT_MS);
	const snapshots = ["usage.snapshot", "conversation.snapshot"].flatMap((kind) => capturedEvents(workflowId, kind));
	Object.assign(ctx.details, {
		eventsCaptured: capture.events.length,
		eventsOfC3: capture.events.filter((event) => event.workflow_id === workflowId).map(({ kind, session_id, created_at }) => ({ kind, session_id, created_at })),
		syncMessages: capture.sync.slice(0, 5).map(({ at, path: urlPath, capabilities }) => ({ at, path: urlPath, step_kinds: capabilities?.step_kinds ?? null })),
		lastPlan: truncate(plans().at(-1), 4000),
		snapshots: snapshots.map(({ kind, session_id, data }) => ({ kind, session_id, data: truncate(data, 1500) })),
	});

	// Row 1: the plan.
	check(plans().length > 0, "no workflow.plan with the standalone step was captured");
	for (const steps of plans()) {
		for (const step of steps) {
			const fields = wireFields(step);
			if (step.step_id === b) {
				check(step.kind === "standalone", `row 1: the plan's standalone step has kind ${step.kind}`);
				check(same(Object.entries(fields).sort(), Object.entries(expectedFields).sort()), `row 1: the plan's standalone step has ${JSON.stringify(fields)}, expected ${JSON.stringify(expectedFields)}`);
			} else {
				check(Object.keys(fields).length === 0, `row 1: a ${step.kind} step of the plan has ${Object.keys(fields).join(", ")}`);
			}
		}
	}

	// Row 3: the register or the heartbeat.
	check(capture.sync.length > 0, "row 3: neither a register nor a heartbeat was captured");
	for (const { path: urlPath, capabilities } of capture.sync) {
		check(same(capabilities?.step_kinds, stepKinds), `row 3: ${urlPath} has step_kinds ${JSON.stringify(capabilities?.step_kinds)}, expected ${JSON.stringify(stepKinds)}`);
	}

	// Row 5: the standalone step's snapshots are of its own session and say so; the others say nothing.
	for (const kind of ["usage.snapshot", "conversation.snapshot"]) {
		check(ownSnapshots(kind).length > 0, `row 5: no ${kind} with the standalone step's id was captured`);
		for (const { session_id, data } of ownSnapshots(kind)) {
			check(data.standalone === true, `row 5: the ${kind} has standalone ${data.standalone}, expected true`);
			check(session_id === ownSession, `row 5: the ${kind} is of session ${session_id}, expected the step's ${ownSession}`);
		}
		for (const { session_id, data } of capturedEvents(workflowId, kind).filter((event) => event.session_id === mainSession)) {
			check(!("standalone" in data) && !("step_id" in data), `row 5: a ${kind} of the main session ${session_id} is marked as a standalone step's`);
		}
	}

	// Rows 2 and 4.
	await checkNodeTest(ctx, "standalone-contract");
}

// C14 --------------------------------------------------------------------------

const C14_TOPICS = [
	...["cursor", "copilot", "free-code"].flatMap((runner) => [
		[`${runner}'s hook: consumer and model`, "standalone-steps", new RegExp(`^${runner} on the host: .*consumer, model`)],
		[`${runner}'s hook: docker image`, "standalone-steps", new RegExp(`^${runner} in docker, .*image`)],
	]),
	["the 16 KiB cut", "standalone-delivery", /cut at 16 KiB/],
	["several reports in order", "standalone-delivery", /reports go together, in workflow order/],
	["the block of command reports alone, unchanged", "standalone-delivery", /with only command reports the block is what it was/],
	["a standalone dispatch neither carries nor marks pending command reports", "standalone-steps", /neither carries nor marks as delivered a report owed/],
	["Failure recovery refused on escalation", "standalone-steps", /^recovery: a step that asks for more is refused/],
	// The case list names two files; the remote commands are tested in the third, with the rest of the contract.
	["a remote step.add refused on escalation", "standalone-contract", /^step\.add: one that asks for more .* fails/],
	["a remote step.edit refused on escalation", "standalone-contract", /^step\.edit: one that would ask for more fails/],
	["a timeout's retry resumes the step's session", "standalone-steps", /timed-out attempt .* its retry resumes the step's session/],
	["a restart clears the report", "standalone-delivery", /^a restart clears the output/],
	["the watchdog reads the step's own harness", "standalone-steps", /^the watchdog reads the artifacts of the step's own agent/],
];

async function caseC14(ctx) {
	const passed = {};
	for (const name of ["standalone-steps", "standalone-delivery", "standalone-contract"]) passed[name] = await checkNodeTest(ctx, name);
	ctx.details.topics = C14_TOPICS.map(([topic, file, pattern]) => ({ topic, file, test: passed[file].find((test) => pattern.test(test)) ?? null }));
	const missing = ctx.details.topics.filter(({ test }) => !test).map(({ topic }) => topic);
	check(missing.length === 0, `no passing test for: ${missing.join("; ")}`);
}

// --------------------------------------------------------------------------------
// Runner.

const CASES = {
	C1: ["Step fields", caseC1],
	C2: ["Privileges", caseC2],
	C3: ["Full path (real Claude)", caseC3],
	C4: ["Session isolation", caseC4],
	C5: ["Docker standalone in a host workflow (real Claude)", caseC5],
	C6: ["Host standalone in a docker workflow (real Claude)", caseC6],
	C7: ["Judge and retries (real Claude)", caseC7],
	C8: ["Abort (real Claude)", caseC8],
	C9: ["Last step (real Claude)", caseC9],
	C10: ["Hook cleanup", caseC10],
	C11: ["Templates, bundles, clone", caseC11],
	C12: ["MCP", caseC12],
	C13: ["Contract with target-server", caseC13],
	C14: ["Node tests with a stub broker", caseC14],
};

const results = {};

async function runCase(id) {
	const [title, fn] = CASES[id];
	const ctx = { id, requests: [], details: {}, real: null };
	const startedAt = iso();
	const started = Date.now();
	process.stderr.write(`… ${id} ${title}\n`);
	let reason = null;
	try {
		await fn(ctx);
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
		if (ctx.real) {
			const did = await whatTheAgentsDid(ctx).catch((error) => `(what the agents did could not be read: ${String(error)})`);
			if (did) reason += ` — ${did}`;
		}
	}
	const durationMs = Date.now() - started;
	const pass = reason === null;
	results[id] = { id, title, result: pass ? "pass" : "fail", reason: reason && oneLine(reason, 1500), startedAt, durationMs, details: ctx.details, requests: ctx.requests };
	process.stderr.write(`… ${id} ${pass ? "passed" : "failed"} after ${Math.round(durationMs / 1000)} s\n`);
	// Their workflow may be deleted before the end, and their secrets with it.
	try {
		readHooks();
	} catch {
		// No hooks file yet.
	}
}

/** Every case, those with real agents all at once, and the cases that look at their workflows after them. */
async function runAll() {
	const running = {};
	const run = (id, ...after) => (running[id] = Promise.all(after.map((other) => running[other])).then(() => runCase(id)));
	for (const id of ["C3", "C5", "C6", "C7", "C8", "C9"]) run(id);
	run("C4", "C3");
	run("C13", "C3");
	run("C1");
	run("C2", "C1");
	run("C11", "C2");
	run("C12", "C11");
	run("C14");
	// Last: it changes and deletes the workflows of the others.
	run("C10", ...Object.keys(running));
	await Promise.all(Object.values(running));
}

/** Why the stack can't be tested, or null. */
async function preflight() {
	const health = await api(null, "GET", "/health");
	if (health.status !== 200) return `the throwaway hub ${BASE_URL} does not answer /health (${health.status || health.text})`;
	const list = await api(null, "GET", "/api/workflows");
	if (list.status !== 200) return `the throwaway hub ${BASE_URL} refuses the admin token of ${HUB_CONFIG} (HTTP ${list.status})`;
	return null;
}

/** Writes the results file, prints the lines and returns the exit code. */
function report(startedAt, problem) {
	const cases = Object.entries(CASES).map(([id, [title]]) => results[id] ?? { id, title, result: "fail", reason: `did not run${problem ? `: ${problem}` : ""}` });
	if (capture.restoreErrors.length > 0) {
		const c13 = cases.find(({ id }) => id === "C13");
		Object.assign(c13, { result: "fail", reason: [c13.reason, ...capture.restoreErrors].filter(Boolean).join("; ") });
	}
	const passed = cases.filter(({ result }) => result === "pass").length;
	const failed = cases.length - passed;
	const content = {
		generatedAt: iso(),
		startedAt,
		run: RUN_ID,
		hub: BASE_URL,
		broker: AWB_URL,
		qaHome: QA_HOME,
		total: cases.length,
		passed,
		failed,
		cases,
		capture: {
			url: CAPTURE_URL,
			error: capture.error,
			events: capture.events.length,
			syncMessages: capture.sync.length,
			reportSettings: { before: capture.reportBefore, during: capture.reportDuring },
			restored: capture.restored,
			restoreErrors: capture.restoreErrors,
		},
	};
	fs.writeFileSync(RESULTS_FILE, `${maskText(JSON.stringify(maskDeep(content), null, 2))}\n`);
	for (const { id, title, result, reason } of cases) {
		process.stdout.write(result === "pass" ? `PASS ${id} ${title}\n` : `FAIL ${id} ${title}: ${maskText(oneLine(reason, 1500))}\n`);
	}
	process.stdout.write(`total=${cases.length} passed=${passed} failed=${failed}\n`);
	return failed === 0 ? 0 : 1;
}

async function main() {
	const startedAt = iso();
	let problem = null;
	let interrupted = false;
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, async () => {
			if (interrupted) return;
			interrupted = true;
			await restoreCapture();
			process.exit(report(startedAt, `interrupted by ${signal}`) || 1);
		});
	}
	try {
		problem = await preflight();
		if (!problem) {
			fs.mkdirSync(WORK_DIR, { recursive: true });
			await setUpCapture();
			await runAll();
		}
	} catch (err) {
		problem = String(err?.stack ?? err);
	} finally {
		await restoreCapture();
	}
	if (interrupted) return;
	process.exit(report(startedAt, problem));
}

await main();

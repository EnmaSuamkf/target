#!/usr/bin/env node
/**
 * Usage protection M6 — bridge 2/2 (the hub part): QA cases C1–C9 of workflow
 * "Usage protection M6 bridge 2/2 · target". The browser case C10 (the Quota
 * wait panel at 390 px and 1440 px) is done separately on the QA stack (8993).
 *
 *   C1 Queued: a run dispatched below the threshold waits for the workdir
 *      lock; the usage goes to 91 %; when the lock is free the agent does not
 *      execute, the workflow is quota_wait (origin "queued") and no retry or
 *      recovery is used. At 90 % it runs.
 *   C2 Resume after C1: once the usage falls, the operation runs exactly once,
 *      with the original prompt and session.
 *   C3 Cut by a limit: the fake CLI does a visible side effect and then fails
 *      with a usage limit; the workflow is quota_wait, not failed; after the
 *      renewal the same session continues with the warning prompt and the side
 *      effect exists exactly once.
 *   C4 Cut without session_id (a new conversation gets the task and the
 *      warning), and a judge cut by the limit (it runs again, the step's work is
 *      not re-run); finished work kept.
 *   C5 Not a limit: an ordinary failure and a transient 429 fail as before; a
 *      judge rejection still retries.
 *   C6 Repeated cuts: after 3 resumes cut by a limit the step fails with a
 *      clear reason.
 *   C7 Settings: with protection off for the harness neither the pre-start
 *      check nor a cut run creates a wait; a standalone step uses its own
 *      runner's settings.
 *   C8 Restart, pause and races: a hub restart during each kind of wait
 *      resumes once; a manual pause is kept; duplicate or late callbacks launch
 *      or fail nothing.
 *   C9 Older bridge: without the capabilities the hub works as before.
 *
 * WHAT IT RUNS. Its own hub (`node hub/daemon.ts` of this working tree) and its
 * own agent-webhook-bridge broker (`node broker/daemon.ts` of
 * vendor/agent-webhook-bridge, which must be on the bridge's feature branch —
 * the script checks its `GET /health` capabilities and refuses otherwise), as
 * child processes, on free ports that are never 8890, 8893, 8993 or 8994, with
 * a temporary TARGET_HOME and AWB_HOME under one `mkdtemp` folder in the system
 * temp dir (never inside HOME). For C9 it replaces its broker with the bridge
 * as it was before the feature (`git archive` of the merge base of the bridge's
 * `main` and its feature branch, extracted into that temporary folder: a
 * read-only use of the vendored repository). It stops ONLY its own processes,
 * by the PIDs it started (and the fake CLIs its broker started, by the PIDs
 * they recorded), and deletes the temporary folder at the end. The operator's
 * live hub (8893), broker (8890), ~/.target and ~/.agent-webhook-bridge are
 * never read, called or touched.
 *
 * NO REAL ACCOUNT, PROVIDER OR CLI. Quota readings come from the QA-only
 * `quota-simulation.json` of the temporary TARGET_HOME (docs/quota.md), written
 * before the hub starts, naming all three runners. The agents are fake
 * `claude`, `codex` and `copilot` executables put first in PATH (the hub's and
 * the broker's), speaking what the bridge's adapters expect (read on its
 * feature branch): claude `-p <prompt> --output-format json [--resume <id>]`
 * with a JSON result envelope; codex `exec --json … [resume <uuid>] -- <prompt>`
 * with a JSONL stream; a usage limit as the bridge detects it (claude:
 * `is_error`, `error: "rate_limit"`, `api_error_status: 429`, "You've hit your
 * session limit · resets …"; codex: `turn.failed` with `codex_error_info:
 * "usage_limit_exceeded"`). A fake does only what the `[[QA-FAKE …]]` (step
 * text) or `[[QA-JUDGE …]]` (acceptance criterion) directive of its prompt
 * says, and refuses to run without the QA state folder. A fake that sees the
 * usage-limit warning in its prompt behaves like an agent that checks what it
 * already did: it never repeats the side effect. It logs flags and a hash of
 * each prompt, never the prompt (a recovery prompt carries a token).
 *
 * Records: every workflow is named `QA-UPB-…`; everything lives in the
 * temporary folder, deleted at the end. The admin token is read from the
 * temporary hub's config.json and never printed or stored; tokens in callback
 * URLs are redacted from hub-results.json.
 *
 * Output: `PASS <id> <title>` or `FAIL <id> <title>: <reason>` per case, then
 * `QA SUMMARY planned=9 passed=<n> failed=<n>`; details in hub-results.json next
 * to this file; exit 0 only when every case passed (2: refused to run).
 *
 *   node QA/usage-protection-bridge/hub-cases.mjs
 *
 * Plain Node >= 24, built-ins only. About 4–8 minutes.
 */
import { spawn, execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, "..", "..");
const HUB_DIR = path.join(REPO, "hub");
const BRIDGE_DIR = path.join(REPO, "vendor", "agent-webhook-bridge");
const BRIDGE_FEATURE = "feat/target-usage-protection-bridge";
const RESULTS_FILE = path.join(SCRIPT_DIR, "hub-results.json");
/** The live hub and broker, and the QA stack: never used here. */
const FORBIDDEN_PORTS = new Set([8890, 8893, 8993, 8994]);
const PLANNED = 9;
const RUN_BUDGET_MS = 20 * 60_000;
const NODE = process.execPath;

const CASES = [
	["C1", "Queued: deferred when its turn came at 91% (not executed, quota_wait origin queued, no retry or recovery); at 90% it runs"],
	["C2", "Resume after C1: the operation runs exactly once, with the original prompt and session"],
	["C3", "Cut by a limit: quota_wait not failed; the same session continues with the warning prompt; the side effect exists once"],
	["C4", "Cut without session_id: a new conversation with the task and the warning; a judge cut by the limit runs again; finished work kept"],
	["C5", "Not a limit: an ordinary failure and a transient 429 fail as before; a judge rejection still retries"],
	["C6", "Repeated cuts: after 3 resumes cut by a limit the step fails with a clear reason"],
	["C7", "Settings: protection off for the harness: no wait at the pre-start check nor on a cut; a standalone step uses its own runner's settings"],
	["C8", "Restart, pause and races: a restart during each kind of wait resumes once; a manual pause is kept; duplicate or late callbacks change nothing"],
	["C9", "Older bridge: without the capabilities the hub works as before"],
];

// --------------------------------------------------------------------------------
// Guards and the temporary folder

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

const REAL_HOME = fs.realpathSync(os.homedir());
const TMP_PARENT = fs.realpathSync(os.tmpdir());
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
if (inside(TMP_PARENT, REAL_HOME)) refuse(`the system temp dir (${TMP_PARENT}) is inside HOME: set TMPDIR to a folder outside it`);
if (!fs.existsSync(path.join(HUB_DIR, "daemon.ts"))) refuse(`no hub at ${HUB_DIR}`);
if (!fs.existsSync(path.join(BRIDGE_DIR, "broker", "daemon.ts"))) refuse(`no bridge at ${BRIDGE_DIR}`);
let bridgeBranch = "?";
try {
	bridgeBranch = execFileSync("git", ["-C", BRIDGE_DIR, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
} catch {
	refuse("cannot read the vendored bridge's branch");
}

const ROOT = fs.mkdtempSync(path.join(TMP_PARENT, "QA-usage-protection-bridge-"));
const TARGET_HOME = path.join(ROOT, "target");
const AWB_HOME = path.join(ROOT, "awb");
const BIN = path.join(ROOT, "bin");
const STATE = path.join(ROOT, "fake-state");
const WORK = path.join(ROOT, "work");
const LOGS = path.join(ROOT, "logs");
const SCRATCH = path.join(ROOT, "scratch");
const OLD_BRIDGE = path.join(ROOT, "old-bridge");
for (const dir of [TARGET_HOME, AWB_HOME, BIN, STATE, WORK, LOGS, SCRATCH, path.join(ROOT, "claude-config"), path.join(ROOT, "codex-home")]) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
const SIM_FILE = path.join(TARGET_HOME, "quota-simulation.json");
const INVOCATIONS = path.join(STATE, "invocations.jsonl");

async function freePort() {
	for (let i = 0; i < 50; i++) {
		const port = await new Promise((resolve, reject) => {
			const server = net.createServer();
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const { port: p } = server.address();
				server.close(() => resolve(p));
			});
		});
		if (!FORBIDDEN_PORTS.has(port)) return port;
	}
	throw new Error("no free port");
}
const HUB_PORT = await freePort();
let BROKER_PORT = await freePort();
while (BROKER_PORT === HUB_PORT) BROKER_PORT = await freePort();
const HUB = `http://127.0.0.1:${HUB_PORT}`;
const BROKER = `http://127.0.0.1:${BROKER_PORT}`;

fs.writeFileSync(path.join(TARGET_HOME, "config.json"), `${JSON.stringify({ host: "127.0.0.1", port: HUB_PORT }, null, 2)}\n`, { mode: 0o600 });
fs.writeFileSync(
	path.join(AWB_HOME, "hooks.json"),
	`${JSON.stringify({ host: "127.0.0.1", port: BROKER_PORT, maxBodyBytes: 1048576, publicBaseUrl: null, hooks: {} }, null, 2)}\n`,
);

// --------------------------------------------------------------------------------
// The fake CLIs

const FAKE_IMPL = path.join(BIN, "qa-fake-cli.mjs");
fs.writeFileSync(
	FAKE_IMPL,
	String.raw`// QA fake agent CLI (QA/usage-protection-bridge/hub-cases.mjs). Never a real CLI.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const as = globalThis.QA_FAKE_AS;
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
	process.stdout.write(as + " 99.0.0-qa (QA fake)\n");
	process.exit(0);
}
const state = process.env.QA_FAKE_STATE;
if (!state || !fs.existsSync(state)) {
	process.stderr.write("QA fake " + as + ": no QA_FAKE_STATE, refusing to run\n");
	process.exit(3);
}

let prompt = "";
let resume = null;
if (as === "claude") {
	const p = args.indexOf("-p");
	prompt = p >= 0 ? (args[p + 1] ?? "") : "";
	const r = args.indexOf("--resume");
	resume = r >= 0 ? args[r + 1] : null;
} else if (as === "codex") {
	const dash = args.indexOf("--");
	prompt = dash >= 0 ? (args[dash + 1] ?? "") : "";
	const r = args.indexOf("resume");
	resume = r >= 0 && r < dash ? args[r + 1] : null;
} else {
	process.stderr.write("QA fake " + as + ": not used by these cases\n");
	process.exit(1);
}

const judge = prompt.includes("true|false");
const warned = prompt.includes("cut off by the provider's usage limit");
const directiveOf = (tag) => {
	const m = new RegExp("\\[\\[" + tag + " ([^\\]]*)\\]\\]").exec(prompt);
	if (!m) return null;
	const out = {};
	for (const pair of m[1].trim().split(/\s+/)) {
		const [k, v] = pair.split("=");
		out[k] = v ?? "1";
	}
	return out;
};
const sessionsFile = path.join(state, "sessions.json");
const readJson = (file, fallback) => {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
};
const sessions = readJson(sessionsFile, {});
let d = judge ? directiveOf("QA-JUDGE") : directiveOf("QA-FAKE");
// The continue prompt carries no task: the session says whose run it continues.
if (!d && resume && sessions[resume]) d = { ...sessions[resume].directive };
if (!d || !d.id) {
	process.stderr.write("QA fake " + as + ": no QA directive in the prompt, refusing to run\n");
	process.exit(4);
}
const id = d.id;
const kind = judge ? "judge" : warned ? "continue" : "task";
const counterFile = path.join(state, "count-" + id + "-" + (judge ? "judge" : "work") + ".txt");
const n = Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : "0") + 1;
fs.writeFileSync(counterFile, String(n));
fs.writeFileSync(path.join(state, "pid-" + id + "-" + process.pid), String(process.pid));

const session = resume ?? crypto.randomUUID();
const cuts = judge ? d.judgecut : d.cut;
const cut = cuts === "all" || (cuts !== undefined && n <= Number(cuts));
const record = {
	at: new Date().toISOString(),
	as,
	id,
	kind,
	n,
	resume,
	sessionOut: cut && d.nosession ? null : session,
	hasTask: Boolean(directiveOf("QA-FAKE")),
	warned,
	hasPreflightUrl: prompt.includes("preflightUrl"),
	promptSha: crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 16),
	outcome: null,
};

// Hold the workdir (the broker's flock is held for the run's lifetime) until the script releases it.
if (d.hold && kind === "task") {
	fs.writeFileSync(path.join(state, "held-" + id), "1");
	const until = Date.now() + 180_000;
	while (!fs.existsSync(path.join(state, "release-" + id)) && Date.now() < until) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	}
}

// The visible side effect: done by the task; a warned run checks first and never repeats it.
if (d.side && !judge) {
	const file = path.join(process.cwd(), "qa-side-effect.txt");
	const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
	if (!warned || !lines.includes(id)) fs.appendFileSync(file, id + "\n");
}

sessions[session] = { directive: d };
fs.writeFileSync(sessionsFile, JSON.stringify(sessions));

const finish = (outcome, code, stdout, stderr = "") => {
	record.outcome = outcome;
	fs.appendFileSync(path.join(state, "invocations.jsonl"), JSON.stringify(record) + "\n");
	if (stdout) process.stdout.write(stdout);
	if (stderr) process.stderr.write(stderr);
	process.exit(code);
};

const resultText = judge
	? JSON.stringify(d.reject && n <= Number(d.reject) ? { ok: false, reason: "QA fake judge rejects" } : { ok: true, reason: "QA fake judge accepts" })
	: "QA-OK " + id;

if (as === "claude") {
	if (cut) {
		const env = { type: "result", subtype: "error_during_execution", is_error: true, error: "rate_limit", api_error_status: 429, result: "You've hit your session limit · resets 5:40pm (UTC)" };
		if (!d.nosession) env.session_id = session;
		finish("usage_limit", 1, JSON.stringify(env));
	}
	if (d.fail === "ordinary") finish("ordinary", 1, JSON.stringify({ type: "result", is_error: true, error: "QA-ordinary", result: "QA ordinary failure", session_id: session }), "QA ordinary failure\n");
	if (d.fail === "429") {
		finish("transient_429", 1, JSON.stringify({ type: "result", is_error: true, error: "rate_limit", api_error_status: 429, result: "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited", session_id: session }));
	}
	finish("ok", 0, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: resultText, session_id: session }));
}
// codex: a JSONL stream.
const lines = [JSON.stringify({ type: "thread.started", thread_id: session }), JSON.stringify({ type: "turn.started" })];
if (cut) {
	lines.push(JSON.stringify({ type: "turn.failed", error: { message: "You’ve hit your usage limit. Try again later.", codex_error_info: "usage_limit_exceeded" } }));
	finish("usage_limit", 1, lines.join("\n") + "\n");
}
lines.push(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: resultText } }));
lines.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
finish("ok", 0, lines.join("\n") + "\n");
`,
);
for (const name of ["claude", "codex", "copilot"]) {
	const file = path.join(BIN, name);
	fs.writeFileSync(file, `#!${NODE}\nglobalThis.QA_FAKE_AS = ${JSON.stringify(name)};\nawait import(${JSON.stringify(pathToFileURL(FAKE_IMPL).href)});\n`, { mode: 0o755 });
}

// --------------------------------------------------------------------------------
// The simulation file (written before the hub starts: no real account is ever read)

const HOUR = 3_600_000;
function writeSimulation(usage) {
	const now = Date.now();
	const iso = (ms) => `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}+00:00`;
	const sec = (ms) => Math.floor(ms / 1000);
	const sim = {
		ttlSeconds: 1,
		staleLimitSeconds: 5,
		timeoutMs: 2000,
		claude: {
			accountId: "QA-UPB-claude",
			plan: "max",
			answer: {
				five_hour: { utilization: usage.claude, utilization_precise: usage.claude, resets_at: iso(now + 2 * HOUR) },
				seven_day: { utilization: 10, utilization_precise: 10, resets_at: iso(now + 72 * HOUR) },
				seven_day_opus: null,
				seven_day_sonnet: null,
			},
		},
		codex: {
			accountId: "QA-UPB-codex",
			plan: "plus",
			answer: {
				ordinaryUsageAllowed: true,
				rateLimits: {
					limitId: "codex",
					limitName: null,
					normalModelSlug: null,
					primary: { usedPercent: usage.codex, windowDurationMins: 300, resetsAt: sec(now + 2 * HOUR) },
					secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: sec(now + 72 * HOUR) },
					credits: null,
					individualLimit: null,
					spendControlReached: false,
					planType: "plus",
					rateLimitReachedType: null,
				},
				rateLimitsByLimitId: null,
				rateLimitResetCredits: null,
				accountId: null,
				rateLimitUpsell: null,
			},
		},
		copilot: { accountId: "QA-UPB-copilot", failure: "unsupported_auth" },
	};
	const tmp = `${SIM_FILE}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(sim, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, SIM_FILE);
}
writeSimulation({ claude: 10, codex: 10 });

// --------------------------------------------------------------------------------
// Child processes: only ours, stopped by their own PIDs

const children = { hub: null, broker: null };
function childEnv() {
	const env = { ...process.env };
	// Nothing of the operator's: no notifier tokens, no real homes.
	for (const key of Object.keys(env)) if (/SLACK|^GH_TOKEN$|^GITHUB_TOKEN$|^ANTHROPIC_|^OPENAI_/i.test(key)) delete env[key];
	return {
		...env,
		TARGET_HOME,
		AWB_HOME,
		CLAUDE_CONFIG_DIR: path.join(ROOT, "claude-config"),
		CODEX_HOME: path.join(ROOT, "codex-home"),
		QA_FAKE_STATE: STATE,
		PATH: `${BIN}${path.delimiter}${env.PATH ?? ""}`,
	};
}

function startChild(name, cwd, script) {
	const out = fs.openSync(path.join(LOGS, `${name}.log`), "a");
	const child = spawn(NODE, [script], { cwd, env: childEnv(), stdio: ["ignore", out, out] });
	fs.closeSync(out);
	children[name] = child;
	return child;
}

async function stopChild(name) {
	const child = children[name];
	children[name] = null;
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once("exit", resolve));
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
	await exited;
	clearTimeout(timer);
}

async function waitHttp(url, what, timeoutMs = 30_000) {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
			if (res.ok) return await res.json().catch(() => ({}));
		} catch {
			// not up yet
		}
		await sleep(250);
	}
	throw new Error(`${what} did not come up (${url})`);
}

async function startBroker(dir = BRIDGE_DIR) {
	startChild("broker", dir, "broker/daemon.ts");
	return waitHttp(`${BROKER}/health`, "the QA broker");
}

let ADMIN_TOKEN = "";
async function startHub() {
	startChild("hub", HUB_DIR, "daemon.ts");
	await waitHttp(`${HUB}/health`, "the QA hub", 60_000);
	ADMIN_TOKEN = JSON.parse(fs.readFileSync(path.join(TARGET_HOME, "config.json"), "utf8")).adminToken ?? "";
	if (!ADMIN_TOKEN) throw new Error("the QA hub wrote no admin token");
}

async function restartHub() {
	await stopChild("hub");
	await startHub();
}

/** Fake CLI processes our broker started that are still alive: ours, stopped by their recorded PIDs. */
function stopFakes() {
	for (const name of fs.readdirSync(STATE)) {
		if (name.startsWith("held-")) fs.writeFileSync(path.join(STATE, `release-${name.slice(5)}`), "1");
	}
	for (const name of fs.readdirSync(STATE)) {
		if (!name.startsWith("pid-")) continue;
		const pid = Number(fs.readFileSync(path.join(STATE, name), "utf8"));
		try {
			const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (cmdline.includes(BIN)) process.kill(pid, "SIGKILL");
		} catch {
			// gone
		}
	}
}

// --------------------------------------------------------------------------------
// Helpers

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

function redact(text) {
	let out = String(text);
	if (ADMIN_TOKEN) out = out.split(ADMIN_TOKEN).join("<admin-token>");
	return out.replace(/token=[A-Za-z0-9._~-]+/g, "token=<redacted>").replace(/Bearer\s+\S+/gi, "Bearer <redacted>");
}

let ctx = null;
async function api(method, urlPath, body) {
	const headers = { accept: "application/json", authorization: `Bearer ${ADMIN_TOKEN}` };
	const hasBody = body !== undefined;
	if (hasBody) headers["content-type"] = "application/json";
	let status = 0;
	let json = null;
	try {
		const res = await fetch(`${HUB}${urlPath}`, { method, headers, ...(hasBody ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
		status = res.status;
		const text = await res.text();
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = { raw: text.slice(0, 200) };
		}
	} catch (err) {
		json = { transport: String(err) };
	}
	ctx?.requests.push({ method, path: urlPath, status });
	return { status, json };
}

/** A callback as the broker would send it (its URL carries the run's token): status and answer only. */
async function postCallback(url, body) {
	try {
		const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
		const json = await res.json().catch(() => null);
		ctx?.requests.push({ method: "POST", path: redact(new URL(url).pathname), status: res.status, callback: true });
		return { status: res.status, json };
	} catch (err) {
		return { status: 0, json: { transport: String(err) } };
	}
}

async function waitFor(what, probe, timeoutMs = 60_000) {
	const until = Math.min(ctx.deadline, Date.now() + timeoutMs);
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() >= until) throw new CaseFailure(`timed out waiting: ${what}`);
		await sleep(300);
	}
}

/** Sets the simulated usage and reads every runner fresh, so the hub's cache holds it. */
async function setUsage(claude, codex = 10) {
	writeSimulation({ claude, codex });
	const res = await api("GET", "/api/quota?refresh=1");
	check(res.status === 200, `GET /api/quota: HTTP ${res.status}`);
	for (const r of res.json?.readings ?? []) check(r.source === "simulated", `the ${r.runner} reading is not simulated: stopping before anything reads a real account`);
	const claudeReading = res.json.readings.find((r) => r.runner === "claude");
	check(claudeReading?.status === "ok", `the simulated claude reading is ${claudeReading?.status} (${claudeReading?.reason})`);
}

let seq = 0;
async function createWorkflow(label, { runner = "claude", workdir } = {}) {
	const dir = workdir ?? path.join(WORK, `wd-${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const res = await api("POST", "/api/workflows", { name: `QA-UPB-${ctx.id}-${label}-${++seq}`, workdir: dir, runner, permissionMode: "auto" });
	check(res.status === 200 && res.json?.workflow?.id, `create workflow ${label}: HTTP ${res.status} ${redact(JSON.stringify(res.json)).slice(0, 200)}`);
	return { ...res.json.workflow, workdir: dir };
}

async function addStep(workflowId, description, options = {}) {
	const res = await api("POST", `/api/workflows/${workflowId}/steps`, { description, useSubagent: false, maxRetries: 0, recoverOnFailure: false, ...options });
	check(res.status === 200 && res.json?.step?.id, `add step: HTTP ${res.status} ${redact(JSON.stringify(res.json)).slice(0, 200)}`);
	return res.json.step;
}

async function start(workflowId, stepIds) {
	const res = await api("POST", `/api/workflows/${workflowId}/start`, { stepIds });
	check(res.status === 200, `start: HTTP ${res.status} ${redact(JSON.stringify(res.json)).slice(0, 200)}`);
}

async function runNow(workflowId, stepId) {
	const res = await api("POST", `/api/workflows/${workflowId}/steps/${stepId}/run`, {});
	check(res.status === 200, `▶ run: HTTP ${res.status} ${redact(JSON.stringify(res.json)).slice(0, 200)}`);
}

async function detail(workflowId) {
	const res = await api("GET", `/api/workflows/${workflowId}`);
	check(res.status === 200, `GET workflow: HTTP ${res.status}`);
	return { workflow: res.json.workflow, steps: res.json.steps ?? [] };
}

async function stepOf(workflowId, stepId) {
	return (await detail(workflowId)).steps.find((s) => s.id === stepId);
}

async function recheck(workflowId) {
	return api("POST", `/api/workflows/${workflowId}/quota-wait/recheck`, {});
}

async function recoveriesOf(workflowId) {
	const res = await api("GET", `/api/workflows/${workflowId}/recoveries`);
	return res.json?.recoveries ?? [];
}

/** Waits for the workflow's quota wait with `origin` (undefined: an ordinary one) and returns it. */
async function waitForWait(workflowId, origin, what) {
	return waitFor(what, async () => {
		const { workflow } = await detail(workflowId);
		const w = workflow.quotaWait;
		if (!w) return null;
		return (origin === undefined ? !("origin" in w) : w.origin === origin) ? w : null;
	});
}

async function waitForStatus(workflowId, statuses, what, timeoutMs) {
	return waitFor(what, async () => {
		const { workflow } = await detail(workflowId);
		return statuses.includes(workflow.status) ? workflow : null;
	}, timeoutMs);
}

/** The fake CLI's invocations of a directive id (flags and hashes only), oldest first. */
function invocations(id) {
	if (!fs.existsSync(INVOCATIONS)) return [];
	return fs
		.readFileSync(INVOCATIONS, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l))
		.filter((r) => r.id === id);
}

function sideEffectLines(workdir) {
	const file = path.join(workdir, "qa-side-effect.txt");
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

/** The broker's events (received runs) of a step, from a COPY of its database (never the live file). */
function brokerEvents(stepId) {
	const db = path.join(AWB_HOME, "events.db");
	if (!fs.existsSync(db)) return [];
	const copyDir = fs.mkdtempSync(path.join(SCRATCH, "awb-"));
	try {
		for (const suffix of ["", "-wal", "-shm", "-journal"]) {
			if (fs.existsSync(db + suffix)) fs.copyFileSync(db + suffix, path.join(copyDir, `events.db${suffix}`));
		}
		const handle = new DatabaseSync(path.join(copyDir, "events.db"), { readOnly: true });
		try {
			const rows = handle.prepare("SELECT headers, body FROM events ORDER BY id").all();
			return rows
				.map((r) => ({ headers: JSON.parse(r.headers || "{}"), body: JSON.parse(r.body || "{}") }))
				.filter((e) => e.body?.jobId === stepId);
		} finally {
			handle.close();
		}
	} finally {
		fs.rmSync(copyDir, { recursive: true, force: true });
	}
}

const held = (id) => fs.existsSync(path.join(STATE, `held-${id}`));
const release = (id) => fs.writeFileSync(path.join(STATE, `release-${id}`), "1");

/**
 * A workflow holding a workdir: its step's fake holds the broker's flock until
 * released. Returns it once the fake reports it is holding.
 */
async function holdWorkdir(label, id, workdir) {
	const holder = await createWorkflow(`${label}-holder`, { workdir });
	const step = await addStep(holder.id, `[[QA-FAKE id=${id} hold=1]] Hold the folder, then reply QA-OK`);
	await start(holder.id, [step.id]);
	await waitFor(`${id} holds the workdir`, async () => held(id), 30_000);
	return holder;
}

/** A queued run: dispatched while another run holds the same workdir, and still queued at the broker. */
async function expectQueued(workflowId, stepId, id) {
	await waitFor(`the run of ${id} is queued at the broker`, async () => {
		const step = await stepOf(workflowId, stepId);
		return step?.status === "queued" && brokerEvents(stepId).length >= 1;
	}, 20_000);
	check(invocations(id).length === 0, `${id} executed while it should be waiting for the workdir`);
}

// --------------------------------------------------------------------------------
// The cases

async function c1() {
	await setUsage(50);
	// The run that will be queued: step 2 of a workflow whose step 1 established a session (C2 checks it).
	const W = path.join(WORK, "c1-shared");
	const queued = await createWorkflow("queued", { workdir: W });
	const first = await addStep(queued.id, "[[QA-FAKE id=C1B0]] Reply QA-OK");
	const second = await addStep(queued.id, "[[QA-FAKE id=C1B side=1]] Write the line, then reply QA-OK");
	await start(queued.id, [first.id]);
	await waitFor("step 1 of the queued workflow is done", async () => (await stepOf(queued.id, first.id))?.status === "done");
	const holder = await holdWorkdir("C1", "C1A", W);
	await runNow(queued.id, second.id);
	await expectQueued(queued.id, second.id, "C1B");
	await setUsage(91);
	release("C1A");
	await waitForStatus(holder.id, ["completed"], "the holder completes");
	const wait = await waitForWait(queued.id, "queued", "the queued run deferred when its turn came (origin queued)");
	await sleep(1500);
	const step = await stepOf(queued.id, second.id);
	check(invocations("C1B").length === 0, "the agent executed although the quota was at 91%");
	check(sideEffectLines(W).length === 0, "the side effect exists although the agent never ran");
	check(wait.stepId === second.id && wait.operation.kind === "exec" && wait.operation.manual === true, `the wait holds another operation: ${JSON.stringify(wait.operation)}`);
	check(wait.blockingWindows.some((w) => w.usedPercent === 91), "the wait does not show the 91% window");
	check(step.status !== "failed" && step.status !== "running" && step.status !== "queued", `the step is ${step.status}`);
	check(step.retryCount === 0 && step.recoveryCount === 0, `a retry or recovery was used: retryCount ${step.retryCount}, recoveryCount ${step.recoveryCount}`);
	check((await recoveriesOf(queued.id)).length === 0, "a Failure recovery was started");
	check((await detail(queued.id)).workflow.status === "quota_wait", "the workflow is not quota_wait");
	ctx.details.deferredAt91 = { workflowStatus: "quota_wait", origin: wait.origin, reason: wait.reason, nextCheckAt: wait.nextCheckAt };
	shared.c1 = { workflowId: queued.id, stepId: second.id, firstStepId: first.id, workdir: W };

	// At 90% it runs.
	await setUsage(50);
	const W2 = path.join(WORK, "c1-at-90");
	await holdWorkdir("C1-90", "C1H90", W2);
	const runs = await createWorkflow("at-90", { workdir: W2 });
	const s = await addStep(runs.id, "[[QA-FAKE id=C1C]] Reply QA-OK");
	await start(runs.id, [s.id]);
	await expectQueued(runs.id, s.id, "C1C");
	await setUsage(90);
	release("C1H90");
	await waitForStatus(runs.id, ["completed"], "the run at 90% completes");
	check(invocations("C1C").length === 1, `the run at 90% executed ${invocations("C1C").length} time(s)`);
	check(!(await detail(runs.id)).workflow.quotaWait, "a quota wait at 90%");
	ctx.details.at90 = "ran and completed, no wait";
}

const shared = {};

async function c2() {
	const c1Ref = shared.c1;
	check(c1Ref, "C1 did not leave its deferred run");
	await setUsage(40);
	const res = await recheck(c1Ref.workflowId);
	check(res.status === 200 && res.json?.resumed === true, `the recheck did not resume it: ${JSON.stringify(res.json)}`);
	await waitFor("the resumed run settles", async () => (await stepOf(c1Ref.workflowId, c1Ref.stepId))?.status === "done", 60_000);
	// More rechecks launch nothing more.
	await recheck(c1Ref.workflowId);
	await sleep(1500);
	const runs = invocations("C1B");
	check(runs.length === 1, `the operation ran ${runs.length} time(s), not exactly once`);
	const session = invocations("C1B0")[0]?.sessionOut;
	check(session && runs[0].resume === session, "the resumed run is not on the workflow's session");
	const events = brokerEvents(c1Ref.stepId);
	check(events.length === 2, `the broker received ${events.length} run(s) of the step (expected the deferred one and its resume)`);
	check(events[0].body.input === events[1].body.input, "the resumed run's prompt differs from the original one");
	check(events[0].headers.sessionid === events[1].headers.sessionid && events[1].headers.sessionid === session, "the resumed run's session differs from the original one");
	check(sideEffectLines(c1Ref.workdir).filter((l) => l === "C1B").length === 1, "the side effect does not exist exactly once");
	ctx.details = { runs: runs.length, samePrompt: true, sameSession: true };
}

async function c3() {
	await setUsage(40);
	const wf = await createWorkflow("cut");
	const step = await addStep(wf.id, "[[QA-FAKE id=C3 side=1 cut=1]] Write the line, then reply QA-OK", { maxRetries: 2, recoverOnFailure: true });
	await start(wf.id, [step.id]);
	const wait = await waitForWait(wf.id, "usage_limit", "the cut run waits (origin usage_limit)");
	const before = await stepOf(wf.id, step.id);
	check(before.status !== "failed", "the step failed");
	check(before.retryCount === 0 && (await recoveriesOf(wf.id)).length === 0, "a retry or recovery was used");
	check(sideEffectLines(wf.workdir).length === 1, "the side effect is not there once before the resume");
	check(/usage limit/.test(wait.reason), `the reason does not say usage limit: ${wait.reason}`);
	const res = await recheck(wf.id);
	check(res.json?.resumed === true, `the renewal did not resume it: ${JSON.stringify(res.json)}`);
	await waitForStatus(wf.id, ["completed"], "the continued run completes");
	const runs = invocations("C3");
	check(runs.length === 2, `the fake ran ${runs.length} time(s), expected the cut run and one continuation`);
	check(runs[1].resume === runs[0].sessionOut, "the continuation is not on the cut run's session");
	check(runs[1].warned && !runs[1].hasTask, "the continuation did not get the warning prompt alone (it carried the original step prompt)");
	check(sideEffectLines(wf.workdir).length === 1, `the side effect exists ${sideEffectLines(wf.workdir).length} time(s)`);
	ctx.details = { waitReason: wait.reason, continuedSession: true, sideEffects: 1 };
}

async function c4() {
	await setUsage(40);
	// Without a session: a new conversation with the task and the warning.
	const wf = await createWorkflow("no-session");
	const step = await addStep(wf.id, "[[QA-FAKE id=C4N side=1 cut=1 nosession=1]] Write the line, then reply QA-OK");
	await start(wf.id, [step.id]);
	await waitForWait(wf.id, "usage_limit", "the cut run without a session waits");
	check((await recheck(wf.id)).json?.resumed === true, "the renewal did not resume it");
	await waitForStatus(wf.id, ["completed"], "the new conversation completes");
	const runs = invocations("C4N");
	check(runs.length === 2, `the fake ran ${runs.length} time(s)`);
	check(runs[1].resume === null, "the continuation resumed a session although none was reported");
	check(runs[1].hasTask && runs[1].warned, "the new conversation did not get the task with the warning");
	check(sideEffectLines(wf.workdir).length === 1, "finished work was repeated");

	// A judge cut by the limit: it runs again; the step's work is not re-run.
	const judged = await createWorkflow("judge");
	const s = await addStep(judged.id, "[[QA-FAKE id=C4X side=1]] Write the line, then reply QA-OK", {
		acceptanceCriteria: "The reply says QA-OK [[QA-JUDGE id=C4J judgecut=1]]",
	});
	await start(judged.id, [s.id]);
	const wait = await waitForWait(judged.id, "usage_limit", "the cut judge waits");
	check(wait.operation.kind === "judge", `the wait holds ${wait.operation.kind}, not the judge`);
	check((await recheck(judged.id)).json?.resumed === true, "the renewal did not resume the judge");
	await waitForStatus(judged.id, ["completed"], "the judged step completes");
	check(invocations("C4X").length === 1, `the step's work ran ${invocations("C4X").length} time(s)`);
	check(invocations("C4J").length === 2, `the judge ran ${invocations("C4J").length} time(s), expected twice`);
	check(sideEffectLines(judged.workdir).length === 1, "finished work was repeated");
	ctx.details = { noSession: "new conversation with task + warning", judge: "ran again, work once" };
}

async function c5() {
	await setUsage(40);
	for (const [id, fail] of [
		["C5O", "ordinary"],
		["C5T", "429"],
	]) {
		const wf = await createWorkflow(`fail-${fail}`);
		const step = await addStep(wf.id, `[[QA-FAKE id=${id} fail=${fail}]] Reply QA-OK`, { maxRetries: 1, recoverOnFailure: true });
		await start(wf.id, [step.id]);
		await waitForStatus(wf.id, ["failed"], `the ${fail} failure fails the workflow as before`);
		const { workflow } = await detail(wf.id);
		check(!workflow.quotaWait, `a quota wait after an ${fail} failure`);
		check((await stepOf(wf.id, step.id)).status === "failed", "the step is not failed");
		check(invocations(id).length === 1, `${id} ran ${invocations(id).length} time(s)`);
	}
	// Today's retry behaviour: a judge rejection with retries left retries.
	const wf = await createWorkflow("judge-retry");
	const step = await addStep(wf.id, "[[QA-FAKE id=C5R]] Reply QA-OK", { acceptanceCriteria: "The reply says QA-OK [[QA-JUDGE id=C5RJ reject=1]]", maxRetries: 1 });
	await start(wf.id, [step.id]);
	await waitForStatus(wf.id, ["completed"], "the rejected step is retried and passes");
	check((await stepOf(wf.id, step.id)).retryCount === 1, "the judge rejection did not use one retry");
	check(invocations("C5R").length === 2 && invocations("C5RJ").length === 2, "the retry did not run as before");
	ctx.details = { ordinary: "failed, no wait", transient429: "failed, no wait", judgeRetry: "retried once" };
}

async function c6() {
	await setUsage(40);
	const wf = await createWorkflow("repeated");
	const step = await addStep(wf.id, "[[QA-FAKE id=C6 cut=all]] Reply QA-OK");
	await start(wf.id, [step.id]);
	for (let n = 1; n <= 3; n++) {
		await waitForWait(wf.id, "usage_limit", `cut ${n} waits`);
		check((await recheck(wf.id)).json?.resumed === true, `resume ${n} did not happen`);
		await waitFor(`run ${n + 1} happens`, async () => invocations("C6").length >= n + 1, 30_000);
	}
	await waitForStatus(wf.id, ["failed"], "the fourth cut fails the step");
	const step2 = await stepOf(wf.id, step.id);
	check(step2.status === "failed", "the step is not failed");
	check(/after 3 resumes/.test(step2.error ?? "") && /cannot loop/.test(step2.error ?? ""), `the reason is not clear: ${step2.error}`);
	check(!(await detail(wf.id)).workflow.quotaWait, "a wait is left");
	await recheck(wf.id);
	await sleep(1000);
	check(invocations("C6").length === 4, `the fake ran ${invocations("C6").length} time(s), expected 4`);
	ctx.details = { error: step2.error };
}

async function c7() {
	await setUsage(40);
	const off = await api("PUT", "/api/settings/quota", { harnesses: { claude: { enabled: false } } });
	check(off.status === 200, `turning claude protection off: HTTP ${off.status}`);
	try {
		// The pre-start check at 99% with claude off: the queued run starts.
		const W = path.join(WORK, "c7-shared");
		await holdWorkdir("C7", "C7H", W);
		const queued = await createWorkflow("off-queued", { workdir: W });
		const s = await addStep(queued.id, "[[QA-FAKE id=C7Q]] Reply QA-OK");
		await start(queued.id, [s.id]);
		await expectQueued(queued.id, s.id, "C7Q");
		await setUsage(99, 10);
		release("C7H");
		await waitForStatus(queued.id, ["completed"], "the queued run with claude protection off runs");
		check(invocations("C7Q").length === 1, "the queued run did not run once");
		// A cut run with claude off: it fails as before.
		const cut = await createWorkflow("off-cut");
		const c = await addStep(cut.id, "[[QA-FAKE id=C7C cut=1]] Reply QA-OK");
		await start(cut.id, [c.id]);
		await waitForStatus(cut.id, ["failed"], "the cut run with claude protection off fails as before");
		check(!(await detail(cut.id)).workflow.quotaWait, "a wait although protection is off");
		// A standalone codex step uses codex's settings (on): its cut waits and continues.
		await setUsage(40, 10);
		const sa = await createWorkflow("standalone");
		const st = await addStep(sa.id, "[[QA-FAKE id=C7S side=1 cut=1]] Write the line, then reply QA-OK", { kind: "standalone", standaloneRunner: "codex" });
		await start(sa.id, [st.id]);
		const wait = await waitForWait(sa.id, "usage_limit", "the standalone codex step's cut waits (codex protection on)");
		check(wait.runner === "codex", `the wait is on ${wait.runner}`);
		check((await recheck(sa.id)).json?.resumed === true, "the standalone step did not resume");
		await waitForStatus(sa.id, ["completed"], "the standalone step completes");
		const runs = invocations("C7S");
		check(runs.length === 2 && runs.every((r) => r.as === "codex"), "the standalone step did not run twice on codex");
		check(runs[1].resume === runs[0].sessionOut && runs[1].warned, "the standalone continuation is not on its own session with the warning");
		check(sideEffectLines(sa.workdir).length === 1, "finished work was repeated");
		ctx.details = { queuedWithOff: "ran", cutWithOff: "failed as before", standalone: "codex wait and continuation" };
	} finally {
		await api("PUT", "/api/settings/quota", { harnesses: { claude: { enabled: null } } });
	}
}

async function c8() {
	await setUsage(40);
	// (a) A restart during a queued wait; a duplicate notStarted while waiting; the old run's callbacks after the resume.
	const W = path.join(WORK, "c8-shared");
	await holdWorkdir("C8", "C8H", W);
	const q = await createWorkflow("restart-queued", { workdir: W });
	const qs = await addStep(q.id, "[[QA-FAKE id=C8Q]] Reply QA-OK");
	await start(q.id, [qs.id]);
	await expectQueued(q.id, qs.id, "C8Q");
	await setUsage(95);
	release("C8H");
	await waitForWait(q.id, "queued", "the queued run is deferred");
	const deferredRun = brokerEvents(qs.id)[0]?.body;
	check(deferredRun?.callbackUrl && deferredRun.preflightUrl, "the deferred run carried no preflightUrl");
	const dup = await postCallback(deferredRun.callbackUrl, { ok: false, notStarted: true, reason: "quota_wait", exitCode: null, mode: "new" });
	check(dup.status === 200, `a duplicate notStarted answered ${dup.status}`);
	await restartHub();
	await waitForWait(q.id, "queued", "the queued wait survives the restart");
	await setUsage(40);
	check((await recheck(q.id)).json?.resumed === true, "the queued wait did not resume after the restart");
	await waitForStatus(q.id, ["completed"], "the resumed queued run completes");
	await recheck(q.id);
	check(invocations("C8Q").length === 1, `the queued operation ran ${invocations("C8Q").length} time(s)`);
	const late = await postCallback(deferredRun.callbackUrl, { ok: false, notStarted: true, reason: "quota_wait" });
	check(late.status === 401, `a late callback of the cancelled run answered ${late.status}`);
	const latePreflight = await postCallback(deferredRun.preflightUrl, { preflight: true, jobId: qs.id });
	check(latePreflight.status === 401, `a late pre-start check of the cancelled run answered ${latePreflight.status}`);

	// (b) A restart during a cut wait, with a duplicate cut callback while it waits.
	const cut = await createWorkflow("restart-cut");
	const cs = await addStep(cut.id, "[[QA-FAKE id=C8C side=1 cut=1]] Write the line, then reply QA-OK");
	await start(cut.id, [cs.id]);
	await waitForWait(cut.id, "usage_limit", "the cut run waits");
	const cutRun = brokerEvents(cs.id)[0]?.body;
	const again = await postCallback(cutRun.callbackUrl, {
		ok: false,
		exitCode: 1,
		error: "rate_limit",
		result: "You've hit your session limit",
		failure: { kind: "usage_limit", resetsAt: null },
	});
	check(again.status === 200, `a duplicate cut callback answered ${again.status}`);
	await restartHub();
	await waitForWait(cut.id, "usage_limit", "the cut wait survives the restart");
	check((await stepOf(cut.id, cs.id)).status !== "failed", "the duplicate cut callback failed the step");
	check((await recheck(cut.id)).json?.resumed === true, "the cut wait did not resume after the restart");
	await waitForStatus(cut.id, ["completed"], "the continued run completes");
	check(invocations("C8C").length === 2, `the cut operation ran ${invocations("C8C").length} time(s), expected the cut run and one continuation`);
	check(sideEffectLines(cut.workdir).length === 1, "finished work was repeated");
	const afterResume = await postCallback(cutRun.callbackUrl, { ok: false, error: "late", failure: { kind: "usage_limit", resetsAt: null } });
	check(afterResume.status === 401, `the cut run's late callback answered ${afterResume.status}`);

	// (c) A manual pause is kept: a recheck while paused launches nothing; Resume launches once.
	const paused = await createWorkflow("pause");
	const ps = await addStep(paused.id, "[[QA-FAKE id=C8P cut=1]] Reply QA-OK");
	await start(paused.id, [ps.id]);
	await waitForWait(paused.id, "usage_limit", "the cut run waits");
	check((await api("POST", `/api/workflows/${paused.id}/pause`, {})).status === 200, "pause failed");
	const r = await recheck(paused.id);
	check(r.json?.resumed === false, "a recheck resumed a paused wait");
	await sleep(1500);
	check(invocations("C8P").length === 1, "something launched while paused");
	const { workflow } = await detail(paused.id);
	check(workflow.status === "paused" && workflow.quotaWait?.pausedByOperator === true, "the pause was not kept");
	check((await api("POST", `/api/workflows/${paused.id}/resume`, { stepIds: [ps.id] })).status === 200, "resume failed");
	await waitForStatus(paused.id, ["completed"], "Resume launches it");
	check(invocations("C8P").length === 2, `the paused operation ran ${invocations("C8P").length} time(s) in all`);
	ctx.details = { restartQueued: "resumed once", restartCut: "continued once", pause: "kept, then once", lateCallbacks: "401 / no-op" };
}

async function c9() {
	// The bridge as it was before the feature, on the same port and AWB_HOME.
	const ref = execFileSync("git", ["-C", BRIDGE_DIR, "merge-base", "main", BRIDGE_FEATURE], { encoding: "utf8" }).trim();
	fs.mkdirSync(OLD_BRIDGE, { recursive: true });
	const tar = path.join(SCRATCH, "old-bridge.tar");
	execFileSync("git", ["-C", BRIDGE_DIR, "archive", "--format=tar", "-o", tar, ref]);
	execFileSync("tar", ["-xf", tar, "-C", OLD_BRIDGE]);
	await stopChild("broker");
	const health = await startBroker(OLD_BRIDGE);
	check(!("capabilities" in (health ?? {})), `the bridge at ${ref.slice(0, 7)} reports capabilities: it is not an older bridge`);
	await restartHub(); // a fresh capability cache
	ctx.details.oldBridgeRef = ref.slice(0, 12);
	await setUsage(40);
	// A run completes as before; the event carries no preflightUrl (it would have reached the prompt).
	const ok = await createWorkflow("old-ok");
	const os1 = await addStep(ok.id, "[[QA-FAKE id=C9A]] Reply QA-OK");
	await start(ok.id, [os1.id]);
	await waitForStatus(ok.id, ["completed"], "the run on the older bridge completes");
	const runs = invocations("C9A");
	check(runs.length === 1 && runs[0].hasPreflightUrl === false, "the older bridge's prompt carried a preflightUrl");
	check(brokerEvents(os1.id).every((e) => !("preflightUrl" in e.body)), "the event to the older bridge carried a preflightUrl");
	// A usage-limit cut there is an ordinary failure (the older bridge reports no failure kind).
	const cut = await createWorkflow("old-cut");
	const cs = await addStep(cut.id, "[[QA-FAKE id=C9C cut=1]] Reply QA-OK");
	await start(cut.id, [cs.id]);
	await waitForStatus(cut.id, ["failed"], "the cut run on the older bridge fails as before");
	check(!(await detail(cut.id)).workflow.quotaWait, "a wait on the older bridge");
	// The gate before the dispatch still works as before: an ordinary wait, no origin.
	await setUsage(91);
	const gated = await createWorkflow("old-gate");
	const gs = await addStep(gated.id, "[[QA-FAKE id=C9G]] Reply QA-OK");
	await start(gated.id, [gs.id]);
	const wait = await waitForWait(gated.id, undefined, "the dispatch gate defers at 91% (an ordinary wait)");
	check(brokerEvents(gs.id).length === 0 && invocations("C9G").length === 0, "the gated run reached the broker");
	ctx.details.dispatchGate = { origin: "origin" in wait ? wait.origin : "(none)" };
}

// --------------------------------------------------------------------------------
// The run

const results = [];
const runStarted = Date.now();

function logTail(name, lines = 40) {
	try {
		return redact(fs.readFileSync(path.join(LOGS, `${name}.log`), "utf8"))
			.split("\n")
			.slice(-lines)
			.join("\n");
	} catch {
		return "";
	}
}

async function runCase(id, title, budgetSeconds, fn) {
	const t0 = Date.now();
	ctx = { id, deadline: Math.min(t0 + budgetSeconds * 1000, runStarted + RUN_BUDGET_MS), requests: [], details: {} };
	process.stderr.write(`… ${id} ${title}\n`);
	let reason = null;
	try {
		await fn();
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	const result = {
		id,
		title,
		result: reason === null ? "pass" : "fail",
		reason: reason === null ? null : redact(reason),
		durationMs: Date.now() - t0,
		details: JSON.parse(redact(JSON.stringify(ctx.details))),
		requests: ctx.requests.map((r) => ({ ...r, path: redact(r.path) })),
		// The temporary folder (and its logs) is deleted at the end: a failed case keeps their last lines, redacted.
		...(reason === null ? {} : { logTail: { hub: logTail("hub"), broker: logTail("broker") } }),
	};
	results.push(result);
	process.stdout.write(`${reason === null ? "PASS" : "FAIL"} ${id} ${title}${reason === null ? "" : `: ${redact(reason)}`}\n`);
}

let exitCode = 1;
const onSignal = () => {
	stopFakes();
	for (const name of ["hub", "broker"]) children[name]?.kill("SIGKILL");
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.exit(130);
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

const budgets = { C1: 180, C2: 90, C3: 90, C4: 120, C5: 120, C6: 120, C7: 180, C8: 240, C9: 150 };
const functions = { C1: c1, C2: c2, C3: c3, C4: c4, C5: c5, C6: c6, C7: c7, C8: c8, C9: c9 };
let setupError = null;
let capabilities = null;
try {
	const health = await startBroker();
	capabilities = Array.isArray(health?.capabilities) ? health.capabilities : null;
	if (!capabilities?.includes("preflight") || !capabilities.includes("failure_kind")) {
		setupError = `the vendored bridge (branch ${bridgeBranch}) reports no preflight/failure_kind capabilities: put it on ${BRIDGE_FEATURE} first`;
	} else {
		await startHub();
	}
} catch (err) {
	setupError = String(err?.message ?? err);
}

if (setupError) {
	process.stderr.write(`refusing to run: ${setupError}\n`);
	stopFakes();
	await stopChild("hub");
	await stopChild("broker");
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.exit(2);
}

try {
	for (const [id, title] of CASES) await runCase(id, title, budgets[id], functions[id]);
} finally {
	stopFakes();
	await stopChild("hub");
	await stopChild("broker");
	const passed = results.filter((r) => r.result === "pass").length;
	const failed = PLANNED - passed;
	fs.writeFileSync(
		RESULTS_FILE,
		`${redact(
			JSON.stringify(
				{
					generatedAt: new Date().toISOString(),
					bridge: { branch: bridgeBranch, capabilities },
					ports: { hub: HUB_PORT, broker: BROKER_PORT },
					fakes: "claude/codex/copilot QA fakes first in PATH; no real account, provider or CLI",
					quota: "quota-simulation.json of the temporary TARGET_HOME (all three runners simulated)",
					planned: PLANNED,
					passed,
					failed,
					cases: CASES.map(([id, title]) => results.find((r) => r.id === id) ?? { id, title, result: "fail", reason: "did not run" }),
				},
				null,
				2,
			),
		)}\n`,
	);
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.stdout.write(`QA SUMMARY planned=${PLANNED} passed=${passed} failed=${failed}\n`);
	exitCode = failed === 0 ? 0 : 1;
}
process.exit(exitCode);

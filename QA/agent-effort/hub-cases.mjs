#!/usr/bin/env node
/**
 * Agent effort 2/3 (the hub): QA cases C1–C10 of workflow "Agent effort 2/3 ·
 * target". The browser cases C11–C13 and the real run C14 are done separately
 * on the QA stack (8993).
 *
 *   C1  Create with effort: the hook carries it, the fake Claude gets
 *       `--effort low`, the API returns it; without effort there is no flag.
 *   C2  Change and clear: the next run uses the new level, then none; refused
 *       while a step runs, with the same answer as the model route.
 *   C3  Recovery: with workflow effort "high" and no recovery effort the
 *       recovery run has no flag; with recovery effort "max" it gets
 *       `--effort max` and the workflow keeps "high".
 *   C4  Standalone: its own level; inherited with the same agent; not inherited
 *       with another agent; Codex gets its own form of the flag.
 *   C5  Validation: an unknown level, "minimal" for Claude, any level for Cursor
 *       and free-code, and standaloneEffort on an agent or command step are 400
 *       with a useful message and change nothing.
 *   C6  Copies: a clone on the same agent keeps the three efforts and on another
 *       agent drops them; a scheduled instance keeps them; a template saved,
 *       exported, imported and used keeps standaloneEffort.
 *   C7  Sync, with a fake target-server: workflow events, plans and remote
 *       commands carry recovery_effort and standalone_effort both ways; a
 *       payload without them changes nothing; an explicit null clears.
 *   C8  MCP: the new fields and tools reach the hub; list_runners shows efforts.
 *   C9  Older bridge (the bridge as it was before the feature: its /health does
 *       not list "effort"): the step runs and finishes, and has exactly one
 *       note after a retry.
 *   C10 Upgrade: a database and a hooks.json from before this change load,
 *       their workflows run with the arguments of today, every effort reads null.
 *
 * WHAT IT RUNS. Only its own processes, as children, each on a free port that
 * is never 8890, 8893, 8993 or 8994, with temporary homes under one `mkdtemp`
 * folder in the system temp dir (never inside HOME):
 *
 *   pair A  a hub (`node hub/daemon.ts` of this working tree) and a broker
 *           (`node broker/daemon.ts` of vendor/agent-webhook-bridge) for C1–C8.
 *           C1–C4 need that bridge on its feature branch (its GET /health lists
 *           "effort"); without it they fail and say so. For C7 this hub reports
 *           and syncs to a capture server of this script (a fake target-server).
 *   pair B  a second hub and broker of the same code for C10, so the upgrade can
 *           stop and restart its hub without touching the other cases.
 *   pair C  a third hub and a broker of the bridge as it was before the feature
 *           (`git archive` of the merge base of the bridge's `main` and
 *           `feat/agent-effort`, extracted into the temporary folder: a
 *           read-only use of the vendored repository) for C9.
 *
 * It stops ONLY those processes, by the PIDs it started (and the fake CLIs its
 * brokers started, by the PIDs they recorded), and deletes the temporary folder
 * at the end. The operator's live hub (8893), broker (8890), ~/.target,
 * ~/.agent-webhook-bridge, ~/.claude, ~/.codex and ~/.cursor are never read,
 * called or touched.
 *
 * NO REAL ACCOUNT, PROVIDER OR CLI. Quota readings come from the QA-only
 * `quota-simulation.json` of each temporary TARGET_HOME (docs/quota.md), at
 * 10 %. The agents are fake `claude`, `codex`, `copilot`, `agent` (Cursor) and
 * `free-code` executables first in PATH. They answer `--version`, and claude
 * and codex speak what the bridge's adapters expect (read on its feature
 * branch): claude `[--resume <id>] -p <prompt> --output-format json …
 * [--effort <level>]` with a JSON result envelope; codex `exec --json … [-c
 * model_reasoning_effort="<level>"] [resume <uuid>] -- <prompt>` with a JSONL
 * stream. A fake does only what the `[[QA-FAKE …]]` (step text) or
 * `[[QA-JUDGE …]]` (acceptance criterion) directive of its prompt says, and
 * refuses to run without the QA state folder. It records its arguments with
 * the prompt replaced by `<prompt>` (a recovery prompt carries a token), and
 * never the prompt itself.
 *
 * Records: every workflow and template is named `QA-AE-…`; everything lives in
 * the temporary folder, deleted at the end. The admin tokens are read from the
 * temporary hubs' config.json and never printed or stored (the MCP server of C8
 * gets its hub's token in its environment only); tokens are redacted from
 * hub-results.json.
 *
 * Output: `PASS <id> <title>` or `FAIL <id> <title>: <reason>` per case, then
 * `QA SUMMARY planned=<n> passed=<n> failed=<n>` (planned=10 for a full run);
 * details in hub-results.json next to this file; exit 0 only when every case
 * passed (2: refused to run).
 *
 *   node QA/agent-effort/hub-cases.mjs                     # C1–C10
 *   node QA/agent-effort/hub-cases.mjs --cases C5,C8,C9,C10
 *
 * Plain Node >= 24, built-ins only. About one to two minutes: the cases run at
 * the same time (C6 waits for its schedule to fire, at the next minute).
 */
import { spawn, execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, "..", "..");
const HUB_DIR = path.join(REPO, "hub");
const MCP_SERVER = path.join(REPO, "mcp", "target-mcp.mjs");
const BRIDGE_DIR = path.join(REPO, "vendor", "agent-webhook-bridge");
const BRIDGE_FEATURE = "feat/agent-effort";
const RESULTS_FILE = path.join(SCRIPT_DIR, "hub-results.json");
/** The live hub and broker, and the QA stack: never used here. */
const FORBIDDEN_PORTS = new Set([8890, 8893, 8993, 8994]);
const RUN_BUDGET_MS = 6 * 60_000;
const NODE = process.execPath;

/** Row E4 of the contract, as the API must return it. */
const E4 = {
	claude: ["low", "medium", "high", "xhigh", "max"],
	"free-code": [],
	cursor: [],
	copilot: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
	codex: ["low", "medium", "high", "xhigh", "max"],
};
const NOT_APPLIED = (level) =>
	`Effort "${level}" was not applied: the running agent-webhook-bridge does not support it. Update it and restart the hub and the broker.`;

const CASES = [
	["C1", "Create with effort: the hook carries it, the fake Claude gets --effort low, the API returns it; without effort there is no flag", "A"],
	["C2", "Change and clear: the next run uses the new level, then none; refused while a step runs, with the model route's answer", "A"],
	["C3", "Recovery: no recovery effort means no flag even with workflow effort high; recovery effort max gives --effort max, the workflow keeps high", "A"],
	["C4", "Standalone: its own level; inherited with the same agent; not inherited with another agent; Codex gets its own flag", "A"],
	["C5", "Validation: unknown level, minimal for Claude, any level for Cursor and free-code, standaloneEffort on an agent or command step: 400, nothing changed", "A"],
	["C6", "Copies: clone on the same agent keeps the three efforts, on another agent drops them; a scheduled instance keeps them; a template keeps standaloneEffort", "A"],
	["C7", "Sync: events, plans and remote commands carry recovery_effort and standalone_effort both ways; absent = unchanged, null = cleared", "A"],
	["C8", "MCP: the new fields and tools reach the hub, and list_runners shows efforts", "A"],
	["C9", "Older bridge: the step runs and finishes, and has exactly one note after a retry", "C"],
	["C10", "Upgrade: a database and a hooks.json from before this change load, run with today's arguments, every effort null", "B"],
];
/** Cases whose runs need the bridge to pass the effort on (its /health lists "effort"). */
const NEEDS_EFFORT_BRIDGE = new Set(["C1", "C2", "C3", "C4"]);

// --------------------------------------------------------------------------------
// Guards, the case selection and the temporary folder

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

function selectedCases() {
	const flag = process.argv.indexOf("--cases");
	const raw = flag >= 0 ? process.argv[flag + 1] : process.env.QA_CASES;
	if (!raw) return CASES.map(([id]) => id);
	const ids = raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
	const known = new Set(CASES.map(([id]) => id));
	for (const id of ids) if (!known.has(id)) refuse(`unknown case ${id} (known: ${[...known].join(", ")})`);
	return CASES.map(([id]) => id).filter((id) => ids.includes(id));
}
const SELECTED = selectedCases();
const PLANNED = SELECTED.length;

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

const ROOT = fs.mkdtempSync(path.join(TMP_PARENT, "QA-agent-effort-"));
const BIN = path.join(ROOT, "bin");
const STATE = path.join(ROOT, "fake-state");
const WORK = path.join(ROOT, "work");
const LOGS = path.join(ROOT, "logs");
const SCRATCH = path.join(ROOT, "scratch");
const OLD_BRIDGE = path.join(ROOT, "old-bridge");
for (const dir of [BIN, STATE, WORK, LOGS, SCRATCH, path.join(ROOT, "claude-config"), path.join(ROOT, "codex-home"), path.join(ROOT, "home")]) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
const INVOCATIONS = path.join(STATE, "invocations.jsonl");

const usedPorts = new Set();
async function freePort() {
	for (let i = 0; i < 100; i++) {
		const port = await new Promise((resolve, reject) => {
			const server = net.createServer();
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const { port: p } = server.address();
				server.close(() => resolve(p));
			});
		});
		if (!FORBIDDEN_PORTS.has(port) && !usedPorts.has(port)) {
			usedPorts.add(port);
			return port;
		}
	}
	throw new Error("no free port");
}

// --------------------------------------------------------------------------------
// The fake CLIs

const FAKE_IMPL = path.join(BIN, "qa-fake-cli.mjs");
fs.writeFileSync(
	FAKE_IMPL,
	String.raw`// QA fake agent CLI (QA/agent-effort/hub-cases.mjs). Never a real CLI.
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
let promptIndex = -1;
let resume = null;
if (as === "claude") {
	const p = args.indexOf("-p");
	promptIndex = p >= 0 ? p + 1 : -1;
	prompt = p >= 0 ? (args[p + 1] ?? "") : "";
	const r = args.indexOf("--resume");
	resume = r >= 0 ? args[r + 1] : null;
} else if (as === "codex") {
	const dash = args.indexOf("--");
	promptIndex = dash >= 0 ? dash + 1 : -1;
	prompt = dash >= 0 ? (args[dash + 1] ?? "") : "";
	const r = args.indexOf("resume");
	resume = r >= 0 && r < dash ? args[r + 1] : null;
} else {
	process.stderr.write("QA fake " + as + ": not run by these cases\n");
	process.exit(1);
}

// The prompt reaches the CLI inside the hook's JSON payload, so its quotes are escaped: match without them.
const judge = prompt.includes("true|false");
const recovery = prompt.includes("You are the Failure recovery agent");
// The LAST directive of its kind: a step's own text comes after what is prepended to it (a
// standalone step's output, with that step's directive in it).
const directiveOf = (tag) => {
	const all = [...prompt.matchAll(new RegExp("\\[\\[" + tag + " ([^\\]]*)\\]\\]", "g"))];
	const m = all.at(-1);
	if (!m) return null;
	const out = {};
	for (const pair of m[1].trim().split(/\s+/)) {
		const [k, v] = pair.split("=");
		out[k] = v ?? "1";
	}
	return out;
};
const task = directiveOf("QA-FAKE");
const d = (judge && !recovery ? directiveOf("QA-JUDGE") : null) ?? task;
if (!d || !d.id) {
	process.stderr.write("QA fake " + as + ": no QA directive in the prompt, refusing to run\n");
	process.exit(4);
}
const id = d.id;
const kind = recovery ? "recovery" : judge ? "judge" : "task";
const counterFile = path.join(state, "count-" + id + "-" + kind + ".txt");
const n = Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : "0") + 1;
fs.writeFileSync(counterFile, String(n));
fs.writeFileSync(path.join(state, "pid-" + id + "-" + process.pid), String(process.pid));

// Hold the run (the step stays running) until the script releases it.
if (d.hold && kind === "task") {
	fs.writeFileSync(path.join(state, "held-" + id), "1");
	const until = Date.now() + 120000;
	while (!fs.existsSync(path.join(state, "release-" + id)) && Date.now() < until) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	}
}

const session = resume ?? crypto.randomUUID();
const record = {
	at: new Date().toISOString(),
	as,
	id,
	kind,
	n,
	resume,
	// Every argument as the bridge passed it, except the prompt (a recovery prompt carries a token).
	args: args.map((a, i) => (i === promptIndex ? "<prompt>" : a)),
	promptSha: crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 16),
};
fs.appendFileSync(path.join(state, "invocations.jsonl"), JSON.stringify(record) + "\n");

const rejects = d.reject === "all" || (d.reject !== undefined && n <= Number(d.reject));
const resultText = recovery
	? "QA recovery fake: nothing to change in the plan."
	: judge
		? JSON.stringify(rejects ? { ok: false, reason: "QA fake judge rejects" } : { ok: true, reason: "QA fake judge accepts" })
		: "QA-OK " + id;
if (as === "claude") {
	process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: resultText, session_id: session }));
	process.exit(0);
}
const lines = [
	JSON.stringify({ type: "thread.started", thread_id: session }),
	JSON.stringify({ type: "turn.started" }),
	JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: resultText } }),
	JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
];
process.stdout.write(lines.join("\n") + "\n");
process.exit(0);
`,
);
for (const name of ["claude", "codex", "copilot", "agent", "free-code"]) {
	const file = path.join(BIN, name);
	fs.writeFileSync(file, `#!${NODE}\nglobalThis.QA_FAKE_AS = ${JSON.stringify(name)};\nawait import(${JSON.stringify(pathToFileURL(FAKE_IMPL).href)});\n`, { mode: 0o755 });
}

/** The fake CLI's invocations of a directive id (and kind), oldest first. */
function invocations(id, kind) {
	if (!fs.existsSync(INVOCATIONS)) return [];
	return fs
		.readFileSync(INVOCATIONS, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l))
		.filter((r) => r.id === id && (kind === undefined || r.kind === kind));
}

/** The value after `flag` in a recorded argument list, or null. */
function flagValue(args, flag) {
	const i = args.indexOf(flag);
	return i >= 0 ? (args[i + 1] ?? null) : null;
}

/** Codex's effort: the `-c model_reasoning_effort="<level>"` override, or null. */
function codexEffort(args) {
	for (let i = 0; i < args.length - 1; i++) {
		const m = args[i] === "-c" ? /^model_reasoning_effort="(.*)"$/.exec(args[i + 1]) : null;
		if (m) return m[1];
	}
	return null;
}

// --------------------------------------------------------------------------------
// The simulation file (written before a hub starts: no real account is ever read)

const HOUR = 3_600_000;
function writeSimulation(targetHome) {
	const now = Date.now();
	const iso = (ms) => `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}+00:00`;
	const sec = (ms) => Math.floor(ms / 1000);
	const sim = {
		ttlSeconds: 1,
		staleLimitSeconds: 5,
		timeoutMs: 2000,
		claude: {
			accountId: "QA-AE-claude",
			plan: "max",
			answer: {
				five_hour: { utilization: 10, utilization_precise: 10, resets_at: iso(now + 2 * HOUR) },
				seven_day: { utilization: 10, utilization_precise: 10, resets_at: iso(now + 72 * HOUR) },
				seven_day_opus: null,
				seven_day_sonnet: null,
			},
		},
		codex: {
			accountId: "QA-AE-codex",
			plan: "plus",
			answer: {
				ordinaryUsageAllowed: true,
				rateLimits: {
					limitId: "codex",
					limitName: null,
					normalModelSlug: null,
					primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: sec(now + 2 * HOUR) },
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
		copilot: { accountId: "QA-AE-copilot", failure: "unsupported_auth" },
	};
	fs.writeFileSync(path.join(targetHome, "quota-simulation.json"), `${JSON.stringify(sim, null, 2)}\n`, { mode: 0o600 });
}

// --------------------------------------------------------------------------------
// The capture server: a fake target-server for C7 (report ingest and remote sync)

const SYNC_TOKEN = "qa-ae-sync-client-token";
const capture = { server: null, port: 0, url: "", events: [], syncEvents: [], acks: new Map(), inbox: [], sequence: 0 };

function captureAnswer(method, urlPath, body) {
	if (method === "POST" && urlPath === "/ingest") {
		let events = body?.events ?? [];
		if (body?.events_encoded) {
			try {
				events = JSON.parse(gunzipSync(Buffer.from(body.events_encoded, "base64")).toString("utf8"));
			} catch {
				events = [];
			}
		}
		for (const event of events) capture.events.push(event);
		return {};
	}
	if (method === "POST" && urlPath === "/api/sync/register") return { client_id: "qa-ae-capture", client_token: SYNC_TOKEN };
	if (method === "POST" && urlPath === "/api/sync/heartbeat") return { ok: true };
	if (method === "GET" && urlPath === "/api/sync/commands") return { commands: capture.inbox.splice(0) };
	if (method === "POST" && urlPath === "/api/sync/events") {
		for (const event of body?.events ?? []) capture.syncEvents.push(event);
		return { accepted: (body?.events ?? []).map((e) => e.id), rejected: [], duplicates: [] };
	}
	const ack = /^\/api\/sync\/commands\/([^/]+)\/ack$/.exec(urlPath);
	if (method === "POST" && ack) {
		capture.acks.set(decodeURIComponent(ack[1]), body ?? {});
		return {};
	}
	return null;
}

async function startCapture() {
	capture.port = await freePort();
	capture.url = `http://127.0.0.1:${capture.port}`;
	capture.server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			let answer = null;
			try {
				const text = Buffer.concat(chunks).toString("utf8");
				answer = captureAnswer(req.method, new URL(req.url, capture.url).pathname, text ? JSON.parse(text) : null);
			} catch {
				// not a request of the hub's: 404
			}
			res.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
			res.end(JSON.stringify(answer ?? { error: "not_found" }));
		});
	});
	await new Promise((resolve, reject) => {
		capture.server.once("error", reject);
		capture.server.listen(capture.port, "127.0.0.1", resolve);
	});
}

/** Queues one remote command for the hub's next sync tick and returns its id. */
function enqueueCommand(type, remoteId, payload) {
	const id = `qa-ae-cmd-${++capture.sequence}`;
	capture.inbox.push({ id, type, remote_id: remoteId, sequence: capture.sequence, payload, status: "delivered" });
	return id;
}

// --------------------------------------------------------------------------------
// Pairs: a hub and a broker, only ours, stopped by their own PIDs

function makePair(name) {
	const root = path.join(ROOT, `pair-${name}`);
	const pair = {
		name,
		root,
		targetHome: path.join(root, "target"),
		awbHome: path.join(root, "awb"),
		hubPort: 0,
		brokerPort: 0,
		hub: "",
		broker: "",
		token: "",
		bridgeDir: BRIDGE_DIR,
		extraEnv: {},
		children: { hub: null, broker: null },
		health: null,
	};
	for (const dir of [pair.targetHome, pair.awbHome]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return pair;
}

function childEnv(pair) {
	const env = { ...process.env };
	// Nothing of the operator's: no notifier tokens, no real homes, no sync or report targets.
	for (const key of Object.keys(env)) {
		if (/SLACK|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^ANTHROPIC_|^OPENAI_|^TARGET_|^AWB_/i.test(key)) delete env[key];
	}
	return {
		...env,
		HOME: path.join(ROOT, "home"),
		TARGET_HOME: pair.targetHome,
		AWB_HOME: pair.awbHome,
		CLAUDE_CONFIG_DIR: path.join(ROOT, "claude-config"),
		CODEX_HOME: path.join(ROOT, "codex-home"),
		QA_FAKE_STATE: STATE,
		PATH: `${BIN}${path.delimiter}${env.PATH ?? ""}`,
		...pair.extraEnv,
	};
}

function startChild(pair, which, cwd, script) {
	const out = fs.openSync(path.join(LOGS, `${pair.name}-${which}.log`), "a");
	const child = spawn(NODE, [script], { cwd, env: childEnv(pair), stdio: ["ignore", out, out] });
	fs.closeSync(out);
	pair.children[which] = child;
	return child;
}

async function stopChild(pair, which) {
	const child = pair.children[which];
	pair.children[which] = null;
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once("exit", resolve));
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
	await exited;
	clearTimeout(timer);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitHttp(url, what, timeoutMs = 45_000) {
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

async function setUpPair(pair) {
	pair.hubPort = await freePort();
	pair.brokerPort = await freePort();
	pair.hub = `http://127.0.0.1:${pair.hubPort}`;
	pair.broker = `http://127.0.0.1:${pair.brokerPort}`;
	fs.writeFileSync(path.join(pair.targetHome, "config.json"), `${JSON.stringify({ host: "127.0.0.1", port: pair.hubPort }, null, 2)}\n`, { mode: 0o600 });
	fs.writeFileSync(
		path.join(pair.awbHome, "hooks.json"),
		`${JSON.stringify({ host: "127.0.0.1", port: pair.brokerPort, maxBodyBytes: 1048576, publicBaseUrl: null, hooks: {} }, null, 2)}\n`,
	);
	writeSimulation(pair.targetHome);
}

async function startBroker(pair) {
	startChild(pair, "broker", pair.bridgeDir, "broker/daemon.ts");
	pair.health = await waitHttp(`${pair.broker}/health`, `the QA broker ${pair.name}`);
	return pair.health;
}

async function startHub(pair) {
	startChild(pair, "hub", HUB_DIR, "daemon.ts");
	await waitHttp(`${pair.hub}/health`, `the QA hub ${pair.name}`, 60_000);
	pair.token = JSON.parse(fs.readFileSync(path.join(pair.targetHome, "config.json"), "utf8")).adminToken ?? "";
	if (!pair.token) throw new Error(`the QA hub ${pair.name} wrote no admin token`);
	ALL_TOKENS.add(pair.token);
}

const ALL_TOKENS = new Set([SYNC_TOKEN]);

/** Fake CLI processes our brokers started that are still alive: ours, stopped by their recorded PIDs. */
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
// Helpers (each takes the case it works for: the cases run at the same time)

class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

function redact(text) {
	let out = String(text);
	for (const token of ALL_TOKENS) if (token) out = out.split(token).join("<token>");
	return out.replace(/token=[A-Za-z0-9._~-]+/g, "token=<redacted>").replace(/Bearer\s+\S+/gi, "Bearer <redacted>");
}
const short = (value, max = 220) => redact(JSON.stringify(value)).slice(0, max);

async function api(c, pair, method, urlPath, body) {
	const headers = { accept: "application/json", authorization: `Bearer ${pair.token}` };
	const hasBody = body !== undefined;
	if (hasBody) headers["content-type"] = "application/json";
	let status = 0;
	let json = null;
	try {
		const res = await fetch(`${pair.hub}${urlPath}`, { method, headers, ...(hasBody ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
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
	c.requests.push({ pair: pair.name, method, path: urlPath, status });
	return { status, json };
}

async function waitFor(c, what, probe, timeoutMs = 60_000) {
	const until = Math.min(c.deadline, Date.now() + timeoutMs);
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() >= until) throw new CaseFailure(`timed out waiting: ${what}`);
		await sleep(300);
	}
}

function hooks(pair) {
	return JSON.parse(fs.readFileSync(path.join(pair.awbHome, "hooks.json"), "utf8")).hooks ?? {};
}

let seq = 0;
async function createWorkflow(c, pair, label, body = {}) {
	const dir = path.join(WORK, `${c.id}-${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const res = await api(c, pair, "POST", "/api/workflows", { name: `QA-AE-${c.id}-${label}-${seq}`, workdir: dir, runner: "claude", permissionMode: "auto", ...body });
	check(res.status === 200 && res.json?.workflow?.id, `create workflow ${label}: HTTP ${res.status} ${short(res.json)}`);
	return res.json.workflow;
}

async function addStep(c, pair, workflowId, description, options = {}) {
	const res = await api(c, pair, "POST", `/api/workflows/${workflowId}/steps`, { description, useSubagent: false, maxRetries: 0, recoverOnFailure: false, ...options });
	check(res.status === 200 && res.json?.step?.id, `add step: HTTP ${res.status} ${short(res.json)}`);
	return res.json.step;
}

async function detail(c, pair, workflowId) {
	const res = await api(c, pair, "GET", `/api/workflows/${workflowId}`);
	check(res.status === 200, `GET workflow: HTTP ${res.status}`);
	return { workflow: res.json.workflow, steps: res.json.steps ?? [] };
}

async function start(c, pair, workflowId, stepIds) {
	const res = await api(c, pair, "POST", `/api/workflows/${workflowId}/start`, { stepIds });
	check(res.status === 200, `start: HTTP ${res.status} ${short(res.json)}`);
}

async function waitSteps(c, pair, workflowId, stepIds, statuses, what) {
	return waitFor(c, what, async () => {
		const { steps } = await detail(c, pair, workflowId);
		const mine = steps.filter((s) => stepIds.includes(s.id));
		return mine.length === stepIds.length && mine.every((s) => statuses.includes(s.status)) ? mine : null;
	});
}

/** Runs the steps once and waits for them to be done; returns their task invocations. */
async function runSteps(c, pair, workflowId, steps, what) {
	await start(c, pair, workflowId, steps.map((s) => s.id));
	await waitSteps(c, pair, workflowId, steps.map((s) => s.id), ["done"], what);
}

function onlyTask(c, id) {
	const runs = invocations(id, "task");
	check(runs.length === 1, `${id}: ${runs.length} task run(s), expected 1`);
	return runs[0];
}

// --------------------------------------------------------------------------------
// The cases

const A = makePair("A");
const B = makePair("B");
const C = makePair("C");

async function needsEffortBridge() {
	const caps = Array.isArray(A.health?.capabilities) ? A.health.capabilities : [];
	check(caps.includes("effort"), `the vendored bridge (branch ${bridgeBranch}) does not list "effort" in its capabilities (${caps.join(", ") || "none"}): put it on ${BRIDGE_FEATURE} first`);
}

async function c1(c) {
	await needsEffortBridge();
	const withEffort = await createWorkflow(c, A, "low", { effort: "low" });
	const plain = await createWorkflow(c, A, "none");
	check(withEffort.effort === "low", `the API returned effort ${short(withEffort.effort)}`);
	check(plain.effort === null, `a workflow without effort returned ${short(plain.effort)}`);
	check(hooks(A)[withEffort.agentName]?.effort === "low", "the hook does not carry effort low");
	check(!("effort" in (hooks(A)[plain.agentName] ?? { effort: 1 })), "the hook of the workflow without effort has an effort key");
	const s1 = await addStep(c, A, withEffort.id, "[[QA-FAKE id=C1A]] Reply QA-OK");
	const s2 = await addStep(c, A, plain.id, "[[QA-FAKE id=C1B]] Reply QA-OK");
	await Promise.all([
		runSteps(c, A, withEffort.id, [s1], "the step with effort runs"),
		runSteps(c, A, plain.id, [s2], "the step without effort runs"),
	]);
	const a = onlyTask(c, "C1A");
	const b = onlyTask(c, "C1B");
	check(flagValue(a.args, "--effort") === "low", `the fake Claude got ${short(a.args)}`);
	check(!b.args.includes("--effort"), `the run without effort got --effort: ${short(b.args)}`);
	check((await detail(c, A, withEffort.id)).workflow.effort === "low", "GET returned another effort");
	c.details = { withEffortArgs: a.args, withoutEffortArgs: b.args };
}

async function c2(c) {
	await needsEffortBridge();
	const wf = await createWorkflow(c, A, "change", { effort: "low" });
	const s1 = await addStep(c, A, wf.id, "[[QA-FAKE id=C2A]] Reply QA-OK");
	await runSteps(c, A, wf.id, [s1], "the first step runs at low");
	check(flagValue(onlyTask(c, "C2A").args, "--effort") === "low", "the first run did not get --effort low");

	const high = await api(c, A, "PATCH", `/api/workflows/${wf.id}/effort`, { effort: "high" });
	check(high.status === 200 && high.json?.workflow?.effort === "high", `PATCH effort high: HTTP ${high.status} ${short(high.json)}`);
	check(hooks(A)[wf.agentName]?.effort === "high", "the hook was not changed to high");
	const s2 = await addStep(c, A, wf.id, "[[QA-FAKE id=C2B]] Reply QA-OK");
	await runSteps(c, A, wf.id, [s2], "the next step runs at high");
	check(flagValue(onlyTask(c, "C2B").args, "--effort") === "high", "the next run did not get --effort high");

	const cleared = await api(c, A, "PATCH", `/api/workflows/${wf.id}/effort`, { effort: null });
	check(cleared.status === 200 && cleared.json?.workflow?.effort === null, `PATCH effort null: HTTP ${cleared.status} ${short(cleared.json)}`);
	check(!("effort" in hooks(A)[wf.agentName]), "clearing left an effort on the hook");
	const s3 = await addStep(c, A, wf.id, "[[QA-FAKE id=C2C]] Reply QA-OK");
	await runSteps(c, A, wf.id, [s3], "the step after the clear runs");
	check(!onlyTask(c, "C2C").args.includes("--effort"), "the run after the clear got --effort");

	// Refused while a step runs, with the model route's answer.
	const s4 = await addStep(c, A, wf.id, "[[QA-FAKE id=C2D hold=1]] Reply QA-OK");
	await start(c, A, wf.id, [s4.id]);
	await waitFor(c, "the held step is running", async () => fs.existsSync(path.join(STATE, "held-C2D")));
	const model = await api(c, A, "PATCH", `/api/workflows/${wf.id}/model`, { model: "sonnet" });
	const effort = await api(c, A, "PATCH", `/api/workflows/${wf.id}/effort`, { effort: "max" });
	fs.writeFileSync(path.join(STATE, "release-C2D"), "1");
	check(effort.status === model.status && effort.status === 400, `while running: model ${model.status}, effort ${effort.status}`);
	check(model.json?.error === "a step is running — change the model once it finishes", `model answer ${short(model.json)}`);
	check(effort.json?.error === "a step is running — change the effort once it finishes", `effort answer ${short(effort.json)}`);
	check(!("effort" in hooks(A)[wf.agentName]), "the refused change reached the hook");
	await waitSteps(c, A, wf.id, [s4.id], ["done"], "the held step finishes");
	c.details = { runningAnswer: { model: model.json, effort: effort.json } };
}

async function c3(c) {
	await needsEffortBridge();
	const scenario = async (label, id, body) => {
		const wf = await createWorkflow(c, A, label, { effort: "high", ...body });
		const step = await addStep(c, A, wf.id, `[[QA-FAKE id=${id}]] Write hello`, {
			acceptanceCriteria: `[[QA-JUDGE id=${id} reject=all]] It says goodbye`,
			maxRetries: 0,
			recoverOnFailure: true,
		});
		await start(c, A, wf.id, [step.id]);
		await waitFor(c, `${label}: the recovery run`, async () => invocations(id, "recovery").length >= 1, 90_000);
		return wf;
	};
	const [plain, own] = await Promise.all([scenario("no-recovery-effort", "C3A", {}), scenario("recovery-max", "C3B", { recoveryEffort: "max" })]);
	const exec = onlyTask(c, "C3A");
	check(flagValue(exec.args, "--effort") === "high", "the step's own run did not get --effort high");
	const plainRecovery = invocations("C3A", "recovery")[0];
	check(!plainRecovery.args.includes("--effort"), `the recovery without its own effort got ${short(plainRecovery.args)}`);
	check(!("effort" in (hooks(A)[`${plain.agentName}-recovery`] ?? {})), "the recovery hook copied the workflow's effort");
	check(hooks(A)[plain.agentName]?.effort === "high", "the workflow's hook lost its effort");

	const ownRecovery = invocations("C3B", "recovery")[0];
	check(flagValue(ownRecovery.args, "--effort") === "max", `the recovery with effort max got ${short(ownRecovery.args)}`);
	check(hooks(A)[`${own.agentName}-recovery`]?.effort === "max", "the recovery hook does not carry max");
	check(hooks(A)[own.agentName]?.effort === "high", "the workflow's hook does not keep high");
	const after = (await detail(c, A, own.id)).workflow;
	check(after.effort === "high" && after.recoveryEffort === "max", `GET: effort ${after.effort}, recoveryEffort ${after.recoveryEffort}`);
	c.details = { recoveryArgs: { withoutRecoveryEffort: plainRecovery.args, withRecoveryEffortMax: ownRecovery.args } };
}

async function c4(c) {
	await needsEffortBridge();
	const wf = await createWorkflow(c, A, "standalone", { effort: "high" });
	const standalone = (id, extra) => addStep(c, A, wf.id, `[[QA-FAKE id=${id}]] Reply QA-OK`, { kind: "standalone", ...extra });
	const own = await standalone("C4A", { standaloneEffort: "low" });
	const inherits = await standalone("C4B", {});
	const other = await standalone("C4C", { standaloneRunner: "codex" });
	const codexOwn = await standalone("C4D", { standaloneRunner: "codex", standaloneEffort: "xhigh" });
	await runSteps(c, A, wf.id, [own, inherits, other, codexOwn], "the four standalone steps run");
	const a = onlyTask(c, "C4A");
	const b = onlyTask(c, "C4B");
	const cx = onlyTask(c, "C4C");
	const d = onlyTask(c, "C4D");
	check(a.as === "claude" && flagValue(a.args, "--effort") === "low", `own level: ${short(a.args)}`);
	check(b.as === "claude" && flagValue(b.args, "--effort") === "high", `inherited with the same agent: ${short(b.args)}`);
	check(cx.as === "codex" && codexEffort(cx.args) === null && !cx.args.includes("--effort"), `another agent inherits nothing: ${short(cx.args)}`);
	check(d.as === "codex" && codexEffort(d.args) === "xhigh", `codex's own flag: ${short(d.args)}`);
	const h = hooks(A);
	const hookOf = (step) => h[`${wf.agentName}-standalone-${step.id.slice(0, 8)}`] ?? {};
	check(hookOf(own).effort === "low" && hookOf(inherits).effort === "high" && !("effort" in hookOf(other)) && hookOf(codexOwn).effort === "xhigh", "the standalone hooks do not carry the effective efforts");
	const steps = (await detail(c, A, wf.id)).steps;
	const runsWith = (step) => steps.find((s) => s.id === step.id)?.standaloneEffective?.effort ?? null;
	check(runsWith(own) === "low" && runsWith(inherits) === "high" && runsWith(other) === null && runsWith(codexOwn) === "xhigh", "standaloneEffective.effort does not say what each step runs with");
	c.details = { args: { own: a.args, inherited: b.args, codexInheritsNothing: cx.args, codexOwn: d.args } };
}

async function c5(c) {
	const nameTaken = async (name) => ((await api(c, A, "GET", "/api/workflows?archived=include")).json?.workflows ?? []).some((w) => w.name === name);
	const refusedCreate = async (label, body, pattern) => {
		const name = `QA-AE-C5-refused-${label}`;
		const res = await api(c, A, "POST", "/api/workflows", { name, workdir: path.join(WORK, `C5-${label}`), permissionMode: "auto", ...body });
		check(res.status === 400, `${label}: HTTP ${res.status} ${short(res.json)}`);
		check(pattern.test(String(res.json?.error)), `${label}: the message was ${short(res.json?.error)}`);
		check(!(await nameTaken(name)), `${label}: a workflow was created`);
		return res.json.error;
	};
	const messages = {};
	messages.unknownLevel = await refusedCreate("unknown", { runner: "claude", effort: "turbo" }, /invalid effort "turbo" for claude \(allowed: low, medium, high, xhigh, max\)/);
	messages.minimalForClaude = await refusedCreate("minimal", { runner: "claude", effort: "minimal" }, /\(allowed: low, medium, high, xhigh, max\)/);
	messages.cursor = await refusedCreate("cursor", { runner: "cursor", effort: "high" }, /cursor has no effort levels: its effort goes in the model id, for example claude-opus-4-8\[effort=high\].*custom model/);
	messages.freeCode = await refusedCreate("free-code", { runner: "free-code", recoveryEffort: "low" }, /free-code has no effort levels: its effort goes in the model id/);
	check(!Object.keys(hooks(A)).some((name) => name.startsWith("qa-ae-c5-refused")), "a refused create wrote a hook");

	// The PATCH routes on existing workflows.
	const claude = await createWorkflow(c, A, "claude", { effort: "medium" });
	const cursor = await createWorkflow(c, A, "cursor", { runner: "cursor" });
	const patch = async (wf, route, body, pattern, label) => {
		const res = await api(c, A, "PATCH", `/api/workflows/${wf.id}/${route}`, body);
		check(res.status === 400 && pattern.test(String(res.json?.error)), `${label}: HTTP ${res.status} ${short(res.json)}`);
		messages[label] = res.json.error;
	};
	await patch(claude, "effort", { effort: "minimal" }, /allowed: low, medium, high, xhigh, max/, "patchMinimal");
	await patch(claude, "recovery-effort", { recoveryEffort: "turbo" }, /invalid recoveryEffort "turbo"/, "patchRecoveryUnknown");
	await patch(cursor, "effort", { effort: "high" }, /its effort goes in the model id/, "patchCursor");
	const kept = (await detail(c, A, claude.id)).workflow;
	check(kept.effort === "medium" && kept.recoveryEffort === null, `a refused PATCH changed the workflow: ${kept.effort} / ${kept.recoveryEffort}`);
	check(hooks(A)[claude.agentName]?.effort === "medium" && !("effort" in hooks(A)[cursor.agentName]), "a refused PATCH reached hooks.json");

	// The step routes.
	const stepsBefore = (await detail(c, A, claude.id)).steps.length;
	const refusedStep = async (label, body, pattern) => {
		const res = await api(c, A, "POST", `/api/workflows/${claude.id}/steps`, { description: `QA-AE C5 ${label}`, useSubagent: false, ...body });
		check(res.status === 400 && pattern.test(String(res.json?.error)), `${label}: HTTP ${res.status} ${short(res.json)}`);
		messages[label] = res.json.error;
	};
	await refusedStep("stepMinimal", { kind: "standalone", standaloneEffort: "minimal" }, /invalid standaloneEffort "minimal" for claude \(allowed:/);
	await refusedStep("stepCursor", { kind: "standalone", standaloneRunner: "cursor", standaloneEffort: "high" }, /its effort goes in the model id/);
	await refusedStep("stepFreeCode", { kind: "standalone", standaloneRunner: "free-code", standaloneEffort: "low" }, /free-code has no effort levels/);
	await refusedStep("agentStep", { kind: "task", standaloneEffort: "high" }, /only a standalone step has standaloneEffort/);
	const pipeline = await api(c, A, "POST", "/api/pipelines", { source: "name: QA-AE-C5-echo\nsteps:\n  - run: echo ok\n" });
	check(pipeline.status === 200 && pipeline.json?.pipeline?.id, `create pipeline: HTTP ${pipeline.status} ${short(pipeline.json)}`);
	await refusedStep("commandStep", { kind: "command", pipelineId: pipeline.json.pipeline.id, standaloneEffort: "high" }, /standaloneEffort/);
	check((await detail(c, A, claude.id)).steps.length === stepsBefore, "a refused step was added");
	// An edit is refused the same way, and leaves the step as it was.
	const standalone = await addStep(c, A, claude.id, "[[QA-FAKE id=C5E]] Reply QA-OK", { kind: "standalone", standaloneEffort: "high" });
	const edit = await api(c, A, "PATCH", `/api/workflows/${claude.id}/steps/${standalone.id}`, { description: standalone.description, standaloneEffort: "none" });
	check(edit.status === 400 && /allowed: low, medium, high, xhigh, max/.test(String(edit.json?.error)), `edit: HTTP ${edit.status} ${short(edit.json)}`);
	check((await detail(c, A, claude.id)).steps.find((s) => s.id === standalone.id)?.standaloneEffort === "high", "a refused edit changed the step");
	c.details = { messages };
}

async function c6(c) {
	// A scheduled instance: armed first, because it fires at the next whole minute.
	const scheduled = await createWorkflow(c, A, "scheduled", { effort: "high", recoveryEffort: "max" });
	await addStep(c, A, scheduled.id, "[[QA-FAKE id=C6S1]] Reply QA-OK");
	await addStep(c, A, scheduled.id, "[[QA-FAKE id=C6S2]] Reply QA-OK", { kind: "standalone", standaloneEffort: "low" });
	const now = new Date();
	const fireAt = new Date(Math.ceil((now.getTime() + 1000) / 60_000) * 60_000 + (60 - now.getUTCSeconds() < 15 ? 60_000 : 0));
	const time = `${String(fireAt.getUTCHours()).padStart(2, "0")}:${String(fireAt.getUTCMinutes()).padStart(2, "0")}`;
	const schedule = await api(c, A, "PUT", `/api/workflows/${scheduled.id}/schedule`, { spec: { kind: "daily", time }, timezone: "UTC", includePrevious: false });
	check(schedule.status === 200, `PUT schedule: HTTP ${schedule.status} ${short(schedule.json)}`);

	// Clones.
	const source = await createWorkflow(c, A, "source", { effort: "high", recoveryEffort: "max" });
	await addStep(c, A, source.id, "[[QA-FAKE id=C6A]] Reply QA-OK", { kind: "standalone", standaloneEffort: "low" });
	await addStep(c, A, source.id, "[[QA-FAKE id=C6B]] Reply QA-OK", { kind: "standalone", standaloneRunner: "codex", standaloneEffort: "xhigh" });
	const efforts = async (id) => {
		const { workflow, steps } = await detail(c, A, id);
		return { effort: workflow.effort, recoveryEffort: workflow.recoveryEffort, steps: steps.filter((s) => s.kind === "standalone").map((s) => s.standaloneEffort) };
	};
	const same = await api(c, A, "POST", `/api/workflows/${source.id}/clone`, { name: "QA-AE-C6-clone-same" });
	check(same.status === 200, `clone on the same agent: HTTP ${same.status} ${short(same.json)}`);
	const sameEfforts = await efforts(same.json.workflow.id);
	check(JSON.stringify(sameEfforts) === JSON.stringify({ effort: "high", recoveryEffort: "max", steps: ["low", "xhigh"] }), `same agent: ${short(sameEfforts)}`);
	check(hooks(A)[same.json.workflow.agentName]?.effort === "high" && hooks(A)[`${same.json.workflow.agentName}-recovery`]?.effort === "max", "the clone's hooks do not carry its efforts");
	const other = await api(c, A, "POST", `/api/workflows/${source.id}/clone`, { name: "QA-AE-C6-clone-copilot", runner: "copilot" });
	check(other.status === 200, `clone on copilot: HTTP ${other.status} ${short(other.json)}`);
	const otherEfforts = await efforts(other.json.workflow.id);
	check(JSON.stringify(otherEfforts) === JSON.stringify({ effort: null, recoveryEffort: null, steps: [null, "xhigh"] }), `another agent: ${short(otherEfforts)}`);
	check(!("effort" in (hooks(A)[other.json.workflow.agentName] ?? {})), "the copilot clone's hook kept claude's level");

	// A template saved, exported, imported and used.
	const templateSteps = [
		{ description: "[[QA-FAKE id=C6T1]] Reply QA-OK", kind: "standalone", standaloneRunner: "copilot", standaloneEffort: "minimal", useSubagent: false, acceptanceCriteria: null, manualReview: false, maxRetries: 0, retryIntervalSeconds: 0 },
		{ description: "[[QA-FAKE id=C6T2]] Reply QA-OK", kind: "standalone", standaloneEffort: "high", useSubagent: false, acceptanceCriteria: null, manualReview: false, maxRetries: 0, retryIntervalSeconds: 0 },
	];
	const saved = await api(c, A, "POST", "/api/templates", { name: "QA-AE-C6-template", tags: [], steps: templateSteps });
	check(saved.status === 200, `save template: HTTP ${saved.status} ${short(saved.json)}`);
	const levelsOf = (steps) => steps.map((s) => s.standaloneEffort ?? null);
	check(JSON.stringify(levelsOf(saved.json.template.steps)) === '["minimal","high"]', `saved: ${short(levelsOf(saved.json.template.steps))}`);
	const bundle = await api(c, A, "GET", `/api/templates/${saved.json.template.id}/export`);
	check(bundle.status === 200 && JSON.stringify(levelsOf(bundle.json.templates[0].steps)) === '["minimal","high"]', `exported: ${short(bundle.json)}`);
	const imported = await api(c, A, "POST", "/api/templates/import", bundle.json);
	check(imported.status === 200, `import: HTTP ${imported.status} ${short(imported.json)}`);
	const copyId = imported.json.templates[0].id;
	const read = await api(c, A, "GET", `/api/templates/${copyId}`);
	check(JSON.stringify(levelsOf(read.json.template.steps)) === '["minimal","high"]', `imported: ${short(levelsOf(read.json.template.steps))}`);
	const used = await createWorkflow(c, A, "from-template", { templateId: copyId });
	const usedEfforts = await efforts(used.id);
	check(JSON.stringify(usedEfforts.steps) === '["minimal","high"]', `used: ${short(usedEfforts.steps)}`);
	// An older bundle, without the field, still imports.
	const older = JSON.parse(JSON.stringify(bundle.json).replace(/,"standaloneEffort":(null|"[a-z]+")/g, ""));
	const olderImport = await api(c, A, "POST", "/api/templates/import", older);
	check(olderImport.status === 200, `older bundle: HTTP ${olderImport.status} ${short(olderImport.json)}`);
	check(JSON.stringify(levelsOf(olderImport.json.templates[0].steps)) === "[null,null]", "an older bundle's steps do not inherit");

	// The scheduled instance, once the armed one has fired.
	const instance = await waitFor(
		c,
		`the schedule fires at ${time} UTC and arms the next instance`,
		async () => {
			const res = await api(c, A, "GET", `/api/workflows/${scheduled.id}/schedule`);
			return (res.json?.instances ?? []).find((w) => w.id !== scheduled.id && w.scheduleState === "armed") ?? null;
		},
		140_000,
	);
	const instanceEfforts = await efforts(instance.id);
	check(JSON.stringify(instanceEfforts) === JSON.stringify({ effort: "high", recoveryEffort: "max", steps: ["low"] }), `scheduled instance: ${short(instanceEfforts)}`);
	c.details = { cloneSameAgent: sameEfforts, cloneCopilot: otherEfforts, template: usedEfforts.steps, scheduledInstance: instanceEfforts, firedAt: `${time} UTC` };
}

async function c7(c) {
	check(capture.server, "the capture server is not running");
	// Hub → server: the report stream.
	const wf = await createWorkflow(c, A, "sync", { recoveryEffort: "high" });
	const events = (kind) => capture.events.filter((e) => e.workflow_id === wf.id && e.kind === kind);
	await waitFor(c, "workflow.created reaches the report server", async () => events("workflow.created").length > 0, 30_000);
	check(events("workflow.created")[0].data?.recovery_effort === "high", `workflow.created: ${short(events("workflow.created")[0].data)}`);
	const low = await api(c, A, "PATCH", `/api/workflows/${wf.id}/recovery-effort`, { recoveryEffort: "low" });
	check(low.status === 200, `PATCH recovery-effort: HTTP ${low.status}`);
	await waitFor(c, "workflow.updated with recovery_effort low", async () => events("workflow.updated").some((e) => e.data?.recovery_effort === "low"), 30_000);
	const own = await addStep(c, A, wf.id, "[[QA-FAKE id=C7P]] Reply QA-OK", { kind: "standalone", standaloneEffort: "low" });
	await waitFor(
		c,
		"a plan with recovery_effort low and the step's standalone_effort low",
		async () => events("workflow.plan").some((e) => e.data?.recovery_effort === "low" && e.data?.steps?.some((s) => s.step_id === own.id && s.standalone_effort === "low")),
		30_000,
	);
	const cleared = await api(c, A, "PATCH", `/api/workflows/${wf.id}/recovery-effort`, { recoveryEffort: null });
	check(cleared.status === 200, `PATCH recovery-effort null: HTTP ${cleared.status}`);
	await waitFor(c, "workflow.updated with an explicit null", async () => events("workflow.updated").some((e) => e.data && "recovery_effort" in e.data && e.data.recovery_effort === null), 30_000);
	const editNull = await api(c, A, "PATCH", `/api/workflows/${wf.id}/steps/${own.id}`, { description: own.description, standaloneEffort: null });
	check(editNull.status === 200, `edit step: HTTP ${editNull.status}`);
	await waitFor(
		c,
		"a plan where the step's standalone_effort is an explicit null",
		async () => events("workflow.plan").some((e) => e.data?.steps?.some((s) => s.step_id === own.id && "standalone_effort" in s && s.standalone_effort === null)),
		30_000,
	);

	// Server → hub: remote commands, then what the hub sends back.
	const remoteId = `rwf_qa_ae_${crypto.randomUUID().slice(0, 8)}`;
	const name = `QA-AE-C7-remote-${remoteId.slice(-8)}`;
	const ids = [
		enqueueCommand("workflow.create", remoteId, { name, agent: "claude", recovery_effort: "high" }),
		enqueueCommand("step.add", remoteId, { step_key: "k1", kind: "standalone", description: "[[QA-FAKE id=C7R]] Reply QA-OK", standalone_effort: "low" }),
		enqueueCommand("step.edit", remoteId, { step_key: "k1", description: "[[QA-FAKE id=C7R]] Reply QA-OK, reworded" }),
		enqueueCommand("workflow.create", remoteId, { name }),
	];
	await waitFor(c, "the hub acknowledges the four commands", async () => ids.every((id) => capture.acks.has(id)), 45_000);
	for (const id of ids) check(capture.acks.get(id)?.status === "applied", `${id}: ${short(capture.acks.get(id))}`);
	const remote = ((await api(c, A, "GET", "/api/workflows")).json?.workflows ?? []).find((w) => w.name === name);
	check(remote, "the remote workflow is not on the hub");
	let { workflow, steps } = await detail(c, A, remote.id);
	check(workflow.recoveryEffort === "high", `remote recovery_effort: ${workflow.recoveryEffort} (a re-sent create without it must leave it alone)`);
	check(steps.find((s) => s.kind === "standalone")?.standaloneEffort === "low", "standalone_effort low did not survive an edit without it");
	// The hub pushes its events on a sync tick of its own, maybe the one after the acks.
	const created = await waitFor(
		c,
		"the workflow.created event the hub sends back",
		async () => capture.syncEvents.find((e) => e.type === "workflow.created" && e.remote_id === remoteId) ?? null,
		30_000,
	);
	check(created.payload?.recovery_effort === "high", `the created event sent back: ${short(created.payload)}`);
	const clear = enqueueCommand("step.edit", remoteId, { step_key: "k1", standalone_effort: null });
	const bad = enqueueCommand("workflow.create", `${remoteId}_bad`, { name: `${name}-bad`, agent: "claude", recovery_effort: "minimal" });
	await waitFor(c, "the hub acknowledges the clear and the bad level", async () => capture.acks.has(clear) && capture.acks.has(bad), 45_000);
	check(capture.acks.get(clear)?.status === "applied", `clear: ${short(capture.acks.get(clear))}`);
	({ workflow, steps } = await detail(c, A, remote.id));
	check(steps.find((s) => s.kind === "standalone")?.standaloneEffort === null, "an explicit null did not clear standalone_effort");
	check(capture.acks.get(bad)?.status === "failed" && /allowed: low, medium, high, xhigh, max/.test(JSON.stringify(capture.acks.get(bad))), `bad level: ${short(capture.acks.get(bad))}`);
	c.details = {
		created: events("workflow.created")[0].data.recovery_effort,
		updatedValues: events("workflow.updated").map((e) => e.data?.recovery_effort),
		remoteCommands: ids.map((id) => capture.acks.get(id)?.status),
		sentBack: created.payload.recovery_effort,
	};
}

/** The Target MCP server of this working tree, talking to hub A. */
function startMcp() {
	const env = { ...childEnv(A), TARGET_HUB_URL: A.hub, TARGET_ADMIN_TOKEN: A.token };
	const child = spawn(NODE, [MCP_SERVER], { env, stdio: ["pipe", "pipe", "ignore"] });
	const waiters = new Map();
	let buffer = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let nl = buffer.indexOf("\n");
		while (nl !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (line) {
				try {
					const msg = JSON.parse(line);
					waiters.get(msg.id)?.(msg);
					waiters.delete(msg.id);
				} catch {
					// not JSON-RPC
				}
			}
			nl = buffer.indexOf("\n");
		}
	});
	let id = 0;
	const request = (method, params) =>
		new Promise((resolve, reject) => {
			const n = ++id;
			const timer = setTimeout(() => reject(new CaseFailure(`MCP ${method} did not answer`)), 30_000);
			waiters.set(n, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
		});
	const call = async (name, args) => {
		const msg = await request("tools/call", { name, arguments: args });
		const text = msg.result?.content?.[0]?.text ?? "";
		let json = null;
		try {
			json = JSON.parse(text);
		} catch {
			json = { raw: text.slice(0, 200) };
		}
		return { isError: msg.result?.isError === true, json };
	};
	return { request, call, stop: () => child.kill("SIGKILL") };
}

async function c8(c) {
	const mcp = startMcp();
	try {
		const tools = (await mcp.request("tools/list", {})).result?.tools ?? [];
		const tool = (name) => tools.find((t) => t.name === name);
		for (const name of ["set_workflow_effort", "set_recovery_effort"]) check(tool(name), `${name} is not listed`);
		check(tool("create_workflow")?.inputSchema?.properties?.effort && tool("create_workflow").inputSchema.properties.recoveryEffort, "create_workflow lacks effort/recoveryEffort");
		check(tool("clone_workflow")?.inputSchema?.properties?.effort, "clone_workflow lacks effort");
		check(tool("add_step")?.inputSchema?.properties?.standaloneEffort && tool("edit_step")?.inputSchema?.properties?.standaloneEffort, "add_step/edit_step lack standaloneEffort");

		const runners = await mcp.call("list_runners", {});
		const efforts = Object.fromEntries((runners.json?.runners ?? []).map((r) => [r.id, r.efforts]));
		check(JSON.stringify(efforts) === JSON.stringify(Object.fromEntries(Object.keys(efforts).map((k) => [k, E4[k]]))) && Object.keys(efforts).length === 5, `list_runners efforts: ${short(efforts)}`);

		const workdir = path.join(WORK, `C8-${++seq}`);
		fs.mkdirSync(workdir, { recursive: true });
		const created = await mcp.call("create_workflow", { name: `QA-AE-C8-mcp-${seq}`, workdir, runner: "claude", effort: "medium", recoveryEffort: "high" });
		check(!created.isError && created.json?.workflow?.id, `create_workflow: ${short(created.json)}`);
		const wf = created.json.workflow;
		const fromHub = async () => (await detail(c, A, wf.id)).workflow;
		let w = await fromHub();
		check(w.effort === "medium" && w.recoveryEffort === "high" && hooks(A)[wf.agentName]?.effort === "medium", `after create_workflow: ${w.effort} / ${w.recoveryEffort}`);
		check(!(await mcp.call("set_workflow_effort", { workflowId: wf.id, effort: "max" })).isError, "set_workflow_effort max failed");
		check((await fromHub()).effort === "max" && hooks(A)[wf.agentName]?.effort === "max", "set_workflow_effort did not reach the hub");
		check(!(await mcp.call("set_workflow_effort", { workflowId: wf.id, effort: null })).isError, "set_workflow_effort null failed");
		check((await fromHub()).effort === null, "set_workflow_effort null did not clear");
		check(!(await mcp.call("set_recovery_effort", { workflowId: wf.id, effort: "low" })).isError, "set_recovery_effort failed");
		check((await fromHub()).recoveryEffort === "low", "set_recovery_effort did not reach the hub");
		const refused = await mcp.call("set_workflow_effort", { workflowId: wf.id, effort: "minimal" });
		check(refused.isError && /allowed: low, medium, high, xhigh, max/.test(JSON.stringify(refused.json)), `a bad level through MCP: ${short(refused.json)}`);

		const added = await mcp.call("add_step", { workflowId: wf.id, description: "[[QA-FAKE id=C8S]] Reply QA-OK", kind: "standalone", standaloneEffort: "high", useSubagent: false });
		check(!added.isError && added.json?.step?.standaloneEffort === "high", `add_step: ${short(added.json)}`);
		const edited = await mcp.call("edit_step", { workflowId: wf.id, stepId: added.json.step.id, description: "[[QA-FAKE id=C8S]] Reply QA-OK", standaloneEffort: null });
		check(!edited.isError && edited.json?.step?.standaloneEffort === null, `edit_step: ${short(edited.json)}`);
		const cloned = await mcp.call("clone_workflow", { workflowId: wf.id, name: `QA-AE-C8-clone-${seq}`, runner: "claude", sandbox: "host", effort: "low" });
		check(!cloned.isError && cloned.json?.workflow?.effort === "low", `clone_workflow: ${short(cloned.json)}`);
		w = await fromHub();
		c.details = { listRunnersEfforts: efforts, workflow: { effort: w.effort, recoveryEffort: w.recoveryEffort }, cloneEffort: cloned.json.workflow.effort };
	} finally {
		mcp.stop();
	}
}

async function c9(c) {
	const caps = Array.isArray(C.health?.capabilities) ? C.health.capabilities : [];
	check(!caps.includes("effort"), `the older bridge lists effort: ${caps.join(", ")}`);
	const wf = await createWorkflow(c, C, "older-bridge", { effort: "high" });
	check(hooks(C)[wf.agentName]?.effort === "high", "the hub did not write the effort on the hook");
	const step = await addStep(c, C, wf.id, "[[QA-FAKE id=C9A]] Reply QA-OK", { acceptanceCriteria: "[[QA-JUDGE id=C9A reject=1]] It says QA-OK", maxRetries: 1, retryIntervalSeconds: 0 });
	await runSteps(c, C, wf.id, [step], "the step runs and finishes on the older bridge, after one retry");
	const { workflow, steps } = await detail(c, C, wf.id);
	const done = steps.find((s) => s.id === step.id);
	check(done.retryCount === 1, `retries used: ${done.retryCount}`);
	const notes = (done.notes ?? []).map((n) => n.content).filter((t) => t.startsWith("Effort "));
	check(notes.length === 1 && notes[0] === NOT_APPLIED("high"), `effort notes after a retry: ${short(notes)}`);
	const runs = invocations("C9A");
	check(runs.length >= 4, `${runs.length} runs, expected exec, judge, exec, judge`);
	check(runs.every((r) => !r.args.includes("--effort")), "the older bridge passed --effort");
	check(workflow.status === "completed", `workflow ${workflow.status}`);
	c.details = { olderBridge: C.oldBridgeRef, capabilities: caps, notes, runs: runs.map((r) => `${r.kind}#${r.n}`) };
}

async function c10(c) {
	// 1. A workflow from a hub of today, run once: the arguments of today.
	const wf = await createWorkflow(c, B, "upgrade", { model: "haiku", recoveryModel: "sonnet" });
	const task = await addStep(c, B, wf.id, "[[QA-FAKE id=C10A]] Reply QA-OK");
	const standalone = await addStep(c, B, wf.id, "[[QA-FAKE id=C10S]] Reply QA-OK", { kind: "standalone", standaloneModel: "opus" });
	await runSteps(c, B, wf.id, [task], "the first step runs before the upgrade");
	const baseline = onlyTask(c, "C10A");
	await stopChild(B, "hub");
	// 2. The database and hooks.json as they were before this change: no effort columns, no effort keys.
	const dbFile = path.join(B.targetHome, "target.db");
	const db = new DatabaseSync(dbFile);
	try {
		db.exec("ALTER TABLE workflows DROP COLUMN recovery_effort; ALTER TABLE steps DROP COLUMN standalone_effort;");
		const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
		check(!columns("workflows").includes("recovery_effort") && !columns("steps").includes("standalone_effort"), "the effort columns are still there");
		check(columns("workflows").includes("recovery_model") && columns("steps").includes("standalone_model"), "the database lost its model columns");
	} finally {
		db.close();
	}
	const hooksBefore = fs.readFileSync(path.join(B.awbHome, "hooks.json"), "utf8");
	check(!hooksBefore.includes('"effort"'), "hooks.json already has an effort key");
	// 3. The hub of this change on them.
	await startHub(B);
	const db2 = new DatabaseSync(dbFile, { readOnly: true });
	try {
		check(db2.prepare("PRAGMA table_info(workflows)").all().some((r) => r.name === "recovery_effort"), "the migration did not add recovery_effort");
		check(db2.prepare("PRAGMA table_info(steps)").all().some((r) => r.name === "standalone_effort"), "the migration did not add standalone_effort");
	} finally {
		db2.close();
	}
	let { workflow, steps } = await detail(c, B, wf.id);
	check(workflow.effort === null && workflow.recoveryEffort === null, `after the upgrade: effort ${workflow.effort}, recoveryEffort ${workflow.recoveryEffort}`);
	check(workflow.model === "haiku" && workflow.recoveryModel === "sonnet", "the models were lost");
	check(steps.every((s) => s.standaloneEffort === null), `standaloneEffort after the upgrade: ${short(steps.map((s) => s.standaloneEffort))}`);
	check(steps.find((s) => s.id === standalone.id)?.standaloneModel === "opus", "the standalone model was lost");
	const after = await addStep(c, B, wf.id, "[[QA-FAKE id=C10B]] Reply QA-OK");
	await runSteps(c, B, wf.id, [standalone, after], "the old standalone step and a new step run after the upgrade");
	const next = onlyTask(c, "C10B");
	const own = onlyTask(c, "C10S");
	const normalized = (args) => {
		const out = [...args];
		const r = out.indexOf("--resume");
		if (r >= 0) out.splice(r, 2);
		return out;
	};
	check(JSON.stringify(normalized(next.args)) === JSON.stringify(normalized(baseline.args)), `the arguments changed: ${short(baseline.args)} → ${short(next.args)}`);
	check(!next.args.includes("--effort") && !own.args.includes("--effort"), "a run after the upgrade got --effort");
	check(flagValue(own.args, "--model") === "opus", `the standalone step's model: ${short(own.args)}`);
	const hooksAfter = JSON.parse(fs.readFileSync(path.join(B.awbHome, "hooks.json"), "utf8")).hooks;
	check(JSON.stringify(hooksAfter[wf.agentName]) === JSON.stringify(JSON.parse(hooksBefore).hooks[wf.agentName]), "the workflow's hook changed after the upgrade");
	check(!JSON.stringify(hooksAfter).includes('"effort"'), "an effort key appeared in hooks.json");
	c.details = { argsBefore: baseline.args, argsAfter: next.args, standaloneArgs: own.args };
}

// --------------------------------------------------------------------------------
// The run

const results = [];
const runStarted = Date.now();

function logTail(name, lines = 30) {
	try {
		return redact(fs.readFileSync(path.join(LOGS, `${name}.log`), "utf8"))
			.split("\n")
			.slice(-lines)
			.join("\n");
	} catch {
		return "";
	}
}

async function runCase(id, title, pairName, fn) {
	const t0 = Date.now();
	const c = { id, deadline: Math.min(t0 + 170_000, runStarted + RUN_BUDGET_MS), requests: [], details: {} };
	process.stderr.write(`… ${id} ${title}\n`);
	let reason = null;
	try {
		await fn(c);
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	const result = {
		id,
		title,
		pair: pairName,
		result: reason === null ? "pass" : "fail",
		reason: reason === null ? null : redact(reason),
		durationMs: Date.now() - t0,
		details: JSON.parse(redact(JSON.stringify(c.details))),
		requests: c.requests.map((r) => ({ ...r, path: redact(r.path) })),
		...(reason === null ? {} : { logTail: { hub: logTail(`${pairName}-hub`), broker: logTail(`${pairName}-broker`) } }),
	};
	results.push(result);
	process.stdout.write(`${reason === null ? "PASS" : "FAIL"} ${id} ${title}${reason === null ? "" : `: ${redact(reason)}`}\n`);
}

async function stopEverything() {
	stopFakes();
	for (const pair of [A, B, C]) {
		await stopChild(pair, "hub");
		await stopChild(pair, "broker");
	}
	capture.server?.close();
}

process.on("SIGINT", () => {
	stopFakes();
	for (const pair of [A, B, C]) for (const which of ["hub", "broker"]) pair.children[which]?.kill("SIGKILL");
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.exit(130);
});

const functions = { C1: c1, C2: c2, C3: c3, C4: c4, C5: c5, C6: c6, C7: c7, C8: c8, C9: c9, C10: c10 };
const pairOf = Object.fromEntries(CASES.map(([id, , pair]) => [id, pair]));
const needed = new Set(SELECTED.map((id) => pairOf[id]));
const setupErrors = {};

async function setUp() {
	const jobs = [];
	if (needed.has("A")) {
		jobs.push(
			(async () => {
				await setUpPair(A);
				if (SELECTED.includes("C7")) {
					await startCapture();
					A.extraEnv = {
						TARGET_REPORT_URL: `${capture.url}/ingest`,
						TARGET_REPORT_TOKEN: "qa-ae-report-token",
						TARGET_REPORT_INTERVAL_MS: "1000",
						TARGET_REPORT_INCLUDE_CONVERSATIONS: "off",
						TARGET_SYNC_URL: capture.url,
						TARGET_SYNC_TOKEN: SYNC_TOKEN,
						TARGET_SYNC_INTERVAL_MS: "5000",
					};
					ALL_TOKENS.add("qa-ae-report-token");
				}
				await startBroker(A);
				await startHub(A);
			})().catch((err) => (setupErrors.A = String(err?.message ?? err))),
		);
	}
	if (needed.has("B")) {
		jobs.push(
			(async () => {
				await setUpPair(B);
				await startBroker(B);
				await startHub(B);
			})().catch((err) => (setupErrors.B = String(err?.message ?? err))),
		);
	}
	if (needed.has("C")) {
		jobs.push(
			(async () => {
				const ref = execFileSync("git", ["-C", BRIDGE_DIR, "merge-base", "main", BRIDGE_FEATURE], { encoding: "utf8" }).trim();
				fs.mkdirSync(OLD_BRIDGE, { recursive: true });
				const tar = path.join(SCRATCH, "old-bridge.tar");
				execFileSync("git", ["-C", BRIDGE_DIR, "archive", "--format=tar", "-o", tar, ref]);
				execFileSync("tar", ["-xf", tar, "-C", OLD_BRIDGE]);
				C.bridgeDir = OLD_BRIDGE;
				C.oldBridgeRef = ref.slice(0, 12);
				await setUpPair(C);
				await startBroker(C);
				await startHub(C);
			})().catch((err) => (setupErrors.C = String(err?.message ?? err))),
		);
	}
	await Promise.all(jobs);
}

let exitCode = 1;
try {
	await setUp();
	await Promise.all(
		CASES.filter(([id]) => SELECTED.includes(id)).map(([id, title, pair]) =>
			setupErrors[pair]
				? runCase(id, title, pair, async () => {
						throw new CaseFailure(`pair ${pair} could not start: ${setupErrors[pair]}`);
					})
				: runCase(id, title, pair, functions[id]),
		),
	);
} finally {
	await stopEverything();
	const passed = results.filter((r) => r.result === "pass").length;
	const failed = PLANNED - passed;
	const ordered = CASES.filter(([id]) => SELECTED.includes(id)).map(([id, title]) => results.find((r) => r.id === id) ?? { id, title, result: "fail", reason: "did not run" });
	fs.writeFileSync(
		RESULTS_FILE,
		`${redact(
			JSON.stringify(
				{
					generatedAt: new Date().toISOString(),
					selected: SELECTED,
					bridge: { branch: bridgeBranch, capabilities: A.health?.capabilities ?? null, olderBridge: C.oldBridgeRef ?? null },
					ports: { A: { hub: A.hubPort, broker: A.brokerPort }, B: { hub: B.hubPort, broker: B.brokerPort }, C: { hub: C.hubPort, broker: C.brokerPort }, capture: capture.port || null },
					fakes: "claude/codex/copilot/agent/free-code QA fakes first in PATH; no real account, provider or CLI",
					quota: "quota-simulation.json of each temporary TARGET_HOME (all three runners simulated)",
					durationMs: Date.now() - runStarted,
					planned: PLANNED,
					passed,
					failed,
					cases: ordered,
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

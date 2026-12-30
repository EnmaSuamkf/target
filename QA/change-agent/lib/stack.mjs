/**
 * The stack of the change-agent QA (QA/change-agent/cases.mjs): a hub from this folder and a broker from
 * vendor/agent-webhook-bridge, both children of the QA script, each pair on free ports and in its own temporary
 * homes; the fake agent CLIs first in PATH; a broker preload that refuses, holds or delays a dispatch as a mode file
 * says; a fake target-server that records the hub's report batches. Plain Node, built-ins only. It imports nothing
 * from the other QA folders, and it never reads the operator's homes.
 */
import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const QA_DIR = path.resolve(HERE, "..");
export const REPO = path.resolve(QA_DIR, "..", "..");
export const HUB_DIR = path.join(REPO, "hub");
export const BRIDGE_DIR = path.join(REPO, "vendor", "agent-webhook-bridge");
export const NODE = process.execPath;
/** The codex model id the cases give a workflow: enabled in each pair's allowlist (the hub knows no codex id on a fresh home). */
export const CODEX_MODEL = "gpt-5.3-codex";

/** The live hub and broker of the operator, and the QA stacks of other steps: never used here. */
export const FORBIDDEN_PORTS = new Set([8890, 8893, 8993, 8994]);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A free loopback port, never a forbidden one and never one this run already handed out. */
export async function freePort(used) {
	for (let i = 0; i < 300; i++) {
		const port = await new Promise((resolve, reject) => {
			const server = net.createServer();
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const { port: p } = server.address();
				server.close(() => resolve(p));
			});
		});
		if (!FORBIDDEN_PORTS.has(port) && !used.has(port)) {
			used.add(port);
			return port;
		}
	}
	throw new Error("no free port");
}

/** Waits until `probe` returns a truthy value (or the deadline passes); errors count as not yet. */
export async function waitFor(what, probe, timeoutMs = 60_000, step = 200) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		let value = null;
		try {
			value = await probe();
		} catch {
			value = null;
		}
		if (value) return value;
		if (Date.now() >= end) throw new Error(`timed out waiting: ${what}`);
		await sleep(step);
	}
}

/** Stops a child of this script by its PID: SIGTERM, then SIGKILL after 8 s. */
export async function stopChild(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once("exit", resolve));
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
	await exited;
	clearTimeout(timer);
}

/** Kills a child now, as a crash would (SIGKILL), by its PID. */
export async function crashChild(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once("exit", resolve));
	child.kill("SIGKILL");
	await exited;
}

// ---------------------------------------------------------------------------------------------
// The fake agent CLIs: claude and codex answer like the real CLIs' output formats the adapters parse; the others
// answer only --version (so the hub sees them installed) and refuse a run.

/**
 * The fake's program. It records each run (invocations.jsonl: the arguments with the prompt replaced, the prompt
 * itself in prompts/<n>.txt) and does only what the prompt's directives and the state folder say:
 *   [[QA-FAKE id=<name> hold]]        the run waits until release-<name> exists (held-<name> is written first)
 *   [[QA-FAKE id=<name> fail=N]]      the first N task runs of that id fail
 *   [[QA-FAKE id=<name> nosession]]   the answer gives back no session id
 *   [[QA-FAKE id=<name> big=N]]       the answer is N bytes long, ending with BIG-END
 *   [[QA-FAKE id=<name> secret]]      the answer carries a token-shaped secret
 *   [[QA-JUDGE id=<name> reject=N]]   the first N judgements of that id reject, with a reason
 *   [[QA-JUDGE id=<name> hold]]       the first judgement of that id waits until release-<name> exists
 *   STATE/hold-<name>                 (a file) the same hold, for a run whose prompt the case does not write
 * A run of the Failure recovery agent relaunches the workflow through its own API (the URL and the token its prompt gives).
 * Every process a fake starts records its PID; stopFakes stops only those, by PID, after its command line is checked.
 */
const FAKE_PROGRAM = String.raw`// QA fake agent CLI (QA/change-agent). Never a real CLI.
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
if (as !== "claude" && as !== "codex") {
	process.stderr.write("QA fake " + as + ": not run by these cases\n");
	process.exit(2);
}
const flagValue = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? (args[i + 1] ?? null) : null;
};
let prompt = "";
let resume = null;
let model = null;
let effort = null;
if (as === "claude") {
	const p = args.indexOf("-p");
	prompt = p >= 0 ? (args[p + 1] ?? "") : "";
	resume = flagValue("--resume");
	model = flagValue("--model");
	effort = flagValue("--effort");
} else {
	const dash = args.lastIndexOf("--");
	prompt = dash >= 0 ? (args[dash + 1] ?? "") : "";
	const r = args.indexOf("resume");
	resume = r >= 0 ? (args[r + 1] ?? null) : null;
	model = flagValue("--model");
	const c = args.find((a) => a.startsWith("model_reasoning_effort="));
	effort = c ? c.replace(/^model_reasoning_effort="?/, "").replace(/"$/, "") : null;
}
const recovery = prompt.includes("You are the Failure recovery agent");
const judge = !recovery && prompt.includes("true|false");
const kind = judge ? "judge" : recovery ? "recovery" : "task";
const parse = (text) => {
	const out = {};
	for (const pair of text.trim().split(/\s+/)) {
		if (!pair) continue;
		const eq = pair.indexOf("=");
		if (eq < 0) out[pair] = "1";
		else out[pair.slice(0, eq)] = pair.slice(eq + 1);
	}
	return out;
};
// The directives of a task are read from its own text, after the last separator: a handoff's index names the earlier
// steps, and their directives must not steer this run. A judge and a recovery read the whole prompt.
const own = kind === "task" && prompt.includes("---") ? prompt.slice(prompt.lastIndexOf("---") + 3) : prompt;
const directive = (tag, text = prompt) => {
	const all = [...text.matchAll(new RegExp("\\[\\[" + tag + " ([^\\]]*)\\]\\]", "g"))];
	return all.length ? parse(all[all.length - 1][1]) : {};
};
const d = kind === "judge" ? directive("QA-JUDGE") : directive("QA-FAKE", own);
const label = path.basename(process.cwd());
const id = d.id ?? label;
const counterFile = path.join(state, "count-" + kind + "-" + id + ".txt");
const n = Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : "0") + 1;
fs.writeFileSync(counterFile, String(n));
const session = resume ?? crypto.randomUUID();
const seqFile = path.join(state, "seq.txt");
const seq = Number(fs.existsSync(seqFile) ? fs.readFileSync(seqFile, "utf8") : "0") + 1;
fs.writeFileSync(seqFile, String(seq));
fs.mkdirSync(path.join(state, "prompts"), { recursive: true });
fs.writeFileSync(path.join(state, "prompts", String(seq).padStart(6, "0") + ".txt"), prompt);
fs.writeFileSync(path.join(state, "pid-" + seq + "-" + process.pid), String(process.pid));
fs.appendFileSync(path.join(state, "invocations.jsonl"), JSON.stringify({
	seq, at: new Date().toISOString(), as, label, cwd: process.cwd(), id, kind, n, resume, session, model, effort,
	args: args.map((a) => (a === prompt ? "<prompt>" : a)),
	prompt: "prompts/" + String(seq).padStart(6, "0") + ".txt",
}) + "\n");

// The agent's own transcript of the session, in the format the hub reads: claude's under HOME/.claude/projects/<slug>/,
// codex's under CODEX_HOME/sessions/. The numbers differ per agent, so a reader that takes the wrong agent's file shows it.
// [[QA-FAKE compact]] writes a compaction into the session.
const nowIso = new Date().toISOString();
if (as === "claude") {
	const slug = process.cwd().replace(/[^a-zA-Z0-9-]/g, "-");
	const dir = path.join(process.env.HOME, ".claude", "projects", slug);
	fs.mkdirSync(dir, { recursive: true });
	const lines = [];
	if (d.compact !== undefined) lines.push({ type: "system", subtype: "compact_boundary", timestamp: nowIso, compactMetadata: { trigger: "auto", preTokens: 900, postTokens: 300 } });
	lines.push({ type: "assistant", timestamp: nowIso, message: { id: "msg_" + crypto.randomUUID(), role: "assistant", model: "qa-claude-model", usage: { input_tokens: 1111, cache_creation_input_tokens: 7, cache_read_input_tokens: 5, output_tokens: 22 } } });
	fs.appendFileSync(path.join(dir, session + ".jsonl"), lines.map((l) => JSON.stringify(l) + "\n").join(""));
} else if (as === "codex") {
	const dir = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "29");
	fs.mkdirSync(dir, { recursive: true });
	const totalsFile = path.join(state, "codex-totals-" + session + ".json");
	const prev = fs.existsSync(totalsFile) ? JSON.parse(fs.readFileSync(totalsFile, "utf8")) : { input: 0, cached: 0, output: 0, reasoning: 0 };
	const next = { input: prev.input + 3333, cached: prev.cached + 4, output: prev.output + 44, reasoning: prev.reasoning + 2 };
	fs.writeFileSync(totalsFile, JSON.stringify(next));
	const lines = [{ type: "turn_context", timestamp: nowIso, payload: { model: "gpt-5.3-codex" } }];
	if (d.compact !== undefined) lines.push({ type: "compacted", timestamp: nowIso });
	lines.push({ type: "event_msg", timestamp: nowIso, payload: { type: "token_count", info: { total_token_usage: { input_tokens: next.input, cached_input_tokens: next.cached, output_tokens: next.output, reasoning_output_tokens: next.reasoning }, last_token_usage: { total_tokens: 3377 }, model_context_window: 200000 } } });
	lines.push({ type: "event_msg", timestamp: nowIso, payload: { type: "task_complete" } });
	fs.appendFileSync(path.join(dir, "rollout-2026-12-29T00-00-00-" + session + ".jsonl"), lines.map((l) => JSON.stringify(l) + "\n").join(""));
}

// A hold: the run waits until release-<id> exists. A hold of a directive holds the runs up to its count (hold=N);
// a hold file (hold-<id>) holds the next run only: it is taken away when that run starts, and so is the release
// file when the run is let go, so the next run of the same id is not held by an old file.
// A judge is held only by its own directive ([[QA-JUDGE ... hold]]), never by a hold file.
const holdFile = path.join(state, "hold-" + id);
const releaseFile = path.join(state, "release-" + id);
const directiveHold = d.hold !== undefined && n <= Number(d.hold);
const fileHold = kind !== "judge" && fs.existsSync(holdFile);
if (fileHold) fs.unlinkSync(holdFile);
if (directiveHold || fileHold) {
	fs.writeFileSync(path.join(state, "held-" + id + "-" + kind + "-" + n), "1");
	const until = Date.now() + 150000;
	while (!fs.existsSync(releaseFile) && Date.now() < until) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	}
	try {
		fs.unlinkSync(releaseFile);
	} catch {
		// released already
	}
}
const out = (result, sessionId, isError) => {
	if (as === "codex") {
		const lines = [];
		if (sessionId !== null) lines.push({ type: "thread.started", thread_id: sessionId });
		if (!isError) {
			lines.push({ type: "item.completed", item: { type: "agent_message", text: result } });
			lines.push({ type: "turn.completed" });
		}
		process.stdout.write(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	} else {
		const env = { type: "result", subtype: isError ? "error_during_execution" : "success", is_error: isError, result };
		if (sessionId !== null) env.session_id = sessionId;
		process.stdout.write(JSON.stringify(env));
	}
};

if (judge) {
	const jn = n;
	const rejects = Number(d.reject ?? "0");
	const ok = jn > rejects;
	out(JSON.stringify({ ok, reason: ok ? "QA fake judge accepts" : "QA fake judge rejects run " + jn }), session, false);
	process.exit(0);
}
if (recovery) {
	// The URL ends with the workflow's id (a UUID) and the token is the hex one the prompt names after "Bearer".
	const url = (prompt.match(/(https?:\/\/[^\s'"\\]+\/api\/recovery\/[0-9a-f-]{36})/) || [])[1];
	const token = (prompt.match(/Bearer ([0-9a-f]{32,})/) || [])[1];
	let relaunched = false;
	let answer = "no url or token in the prompt";
	if (url && token) {
		try {
			const res = await fetch(url + "/relaunch", {
				method: "POST",
				headers: { authorization: "Bearer " + token, "content-type": "application/json" },
				body: JSON.stringify({ summary: "QA fake recovery: relaunch" }),
			});
			relaunched = res.ok;
			answer = res.status + " " + (await res.text()).slice(0, 300);
		} catch (err) {
			answer = "transport " + String(err && err.message);
		}
	}
	out("QA-RECOVERY " + (relaunched ? "relaunched" : "not relaunched") + " (" + answer + ")", session, false);
	process.exit(0);
}
if (d.fail !== undefined && n <= Number(d.fail)) {
	out("QA fake fails on purpose", session, true);
	process.stderr.write("QA fake: failing on purpose (run " + n + ")\n");
	process.exit(1);
}
let text = "QA-OK " + id;
if (d.big !== undefined) text = "B".repeat(Number(d.big)) + " BIG-END";
if (d.secret !== undefined) text += " ghp_QAFAKESECRET0000000000000000000000";
out(text, d.nosession !== undefined ? null : session, false);
process.exit(0);
`;

/**
 * Writes the fake CLIs into `binDir`: claude, codex and cursor run; copilot answers --version only. free-code is absent on
 * purpose. Two shims keep the QA off the operator's logins: `gh` answers "not logged in" (the hub reads a copilot token
 * through it, and the host's keyring would otherwise lend the operator's), and `docker` is the real one unless the
 * case writes docker-down in its state folder, then it fails (a host without a running docker).
 */
export function writeFakes(binDir) {
	fs.mkdirSync(binDir, { recursive: true });
	const impl = path.join(binDir, "qa-fake-cli.mjs");
	fs.writeFileSync(impl, FAKE_PROGRAM, { mode: 0o600 });
	// "agent" is the Cursor Agent CLI's binary (hub/awb.ts RUNNER_BINARIES): the hub probes it, so it is faked too, or the
	// operator's real one would answer the probe.
	for (const name of ["claude", "codex", "cursor", "copilot", "agent"]) {
		const file = path.join(binDir, name);
		fs.writeFileSync(file, `#!${NODE}\nglobalThis.QA_FAKE_AS = ${JSON.stringify(name)};\nawait import(${JSON.stringify(pathToFileURL(impl).href)});\n`, { mode: 0o755 });
	}
	// free-code is absent on purpose: a shim that is not installed (its --version fails), so the operator's own binary, if
	// any, is never found first.
	fs.writeFileSync(path.join(binDir, "free-code"), "#!/bin/sh\n# QA shim: free-code is not installed in the QA stack.\necho 'free-code: not installed (QA shim)' >&2\nexit 127\n", { mode: 0o755 });
	fs.writeFileSync(path.join(binDir, "gh"), "#!/bin/sh\n# QA shim: no GitHub login inside the QA stack (the operator's keyring is not used).\necho 'gh: not logged in (QA shim)' >&2\nexit 1\n", { mode: 0o755 });
	const realDocker = ["/usr/bin/docker", "/usr/local/bin/docker"].find((file) => fs.existsSync(file));
	if (realDocker) {
		fs.writeFileSync(
			path.join(binDir, "docker"),
			`#!/bin/sh\n# QA shim: a case writes docker-down in its state folder to make docker unavailable to the hub.\nif [ -n "$QA_FAKE_STATE" ] && [ -f "$QA_FAKE_STATE/docker-down" ]; then echo 'docker: daemon not running (QA shim)' >&2; exit 1; fi\nexec ${realDocker} "$@"\n`,
			{ mode: 0o755 },
		);
	}
}

/** The broker preload: answers a dispatch as the mode file says (normal | error | hold | delay). */
const BROKER_PRELOAD = String.raw`// QA broker preload (QA/change-agent). Answers dispatches as the mode file says.
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
const MODE_FILE = process.env.QA_BROKER_MODE_FILE;
const MARK_DIR = process.env.QA_BROKER_MARK_DIR;
const DELAY_MS = Number(process.env.QA_BROKER_DELAY_MS || 12000);
let marks = 0;
const mode = () => {
	try {
		return fs.readFileSync(MODE_FILE, "utf8").trim() || "normal";
	} catch {
		return "normal";
	}
};
const mark = (kind) => {
	marks += 1;
	fs.writeFileSync(path.join(MARK_DIR, kind + "-" + marks), String(Date.now()));
};
const originalEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res, ...rest) {
	if (event !== "request" || !MODE_FILE) return originalEmit.call(this, event, req, res, ...rest);
	const pathname = (req.url || "").split("?")[0];
	const dispatch = req.method === "POST" && /^\/hook\/[^/]+$/.test(pathname);
	if (!dispatch) return originalEmit.call(this, event, req, res, ...rest);
	const current = mode();
	if (current === "error") {
		req.resume();
		mark("refused");
		res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "QA broker refuses dispatches" }));
		return true;
	}
	if (current === "hold") {
		req.resume();
		mark("held");
		return true;
	}
	if (current === "delay") {
		mark("delayed");
		const end = res.end.bind(res);
		res.end = (...args) => {
			setTimeout(() => end(...args), DELAY_MS);
			return res;
		};
	}
	return originalEmit.call(this, event, req, res, ...rest);
};
`;

// ---------------------------------------------------------------------------------------------
// The report capture: a fake target-server that stores the hub's report events, in order

export class Capture {
	constructor(used) {
		this.used = used;
		this.events = [];
		this.server = null;
		this.port = 0;
		this.url = "";
	}

	async start() {
		this.port = await freePort(this.used);
		this.url = `http://127.0.0.1:${this.port}`;
		this.server = http.createServer((req, res) => {
			const chunks = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => {
				let answer = null;
				if (req.method === "POST" && req.url === "/ingest") {
					try {
						const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
						let events = body.events ?? [];
						if (body.events_encoded) events = JSON.parse(gunzipSync(Buffer.from(body.events_encoded, "base64")).toString("utf8"));
						for (const event of events) this.events.push(event);
					} catch {
						// not a report batch: answered anyway
					}
					answer = {};
				}
				res.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
				res.end(JSON.stringify(answer ?? { error: "not_found" }));
			});
		});
		await new Promise((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(this.port, "127.0.0.1", resolve);
		});
	}

	stop() {
		this.server?.close();
	}
}

// ---------------------------------------------------------------------------------------------
// The run: the folders, the fake bin, the processes it started (stopped by PID at the end)

export class Run {
	constructor({ root, logs }) {
		this.root = root;
		this.logs = logs;
		this.bin = path.join(root, "bin");
		this.used = new Set();
		this.pairs = [];
		this.captures = [];
		/** Tokens this run must never print (the admin tokens it read): cases redact them from every line they write. */
		this.secrets = new Set();
		writeFakes(this.bin);
		fs.mkdirSync(logs, { recursive: true });
	}

	/** A pair of a case, with its own homes and state folder. */
	pair(name, opts = {}) {
		const pair = new Pair(name, this, opts);
		this.pairs.push(pair);
		return pair;
	}

	async capture() {
		const capture = new Capture(this.used);
		await capture.start();
		this.captures.push(capture);
		return capture;
	}

	/** Stops everything this run started: hubs and brokers (by their child handles), then the fakes, by PID. */
	async stopAll() {
		for (const pair of this.pairs) await pair.stopAll();
		for (const capture of this.captures) capture.stop();
		for (const pair of this.pairs) stopFakesOf(pair.state, this.bin);
	}
}

/** Stops the fake processes a pair started, by the PIDs they recorded; a PID is killed only when its command line is one of ours. */
export function stopFakesOf(stateDir, binDir) {
	if (!fs.existsSync(stateDir)) return;
	for (const name of fs.readdirSync(stateDir)) {
		if (name.startsWith("release-") || name.startsWith("held-") || name.startsWith("hold-")) continue;
		if (!name.startsWith("pid-")) continue;
		const pid = Number(fs.readFileSync(path.join(stateDir, name), "utf8"));
		try {
			const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (cmdline.includes(binDir)) process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
}

/** The fake CLI invocations of a pair, oldest first. */
export function invocationsOf(stateDir) {
	const file = path.join(stateDir, "invocations.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

/** The text of a fake's recorded prompt, by its invocation. */
export function promptOf(stateDir, invocation) {
	return fs.readFileSync(path.join(stateDir, invocation.prompt), "utf8");
}

// ---------------------------------------------------------------------------------------------
// A pair: a hub and a broker of this run, in one temporary home

export class Pair {
	constructor(name, run, opts = {}) {
		this.name = name;
		this.run = run;
		this.root = path.join(run.root, `pair-${name}`);
		this.targetHome = path.join(this.root, "target");
		this.awbHome = path.join(this.root, "awb");
		this.state = path.join(this.root, "state");
		this.markDir = path.join(this.root, "marks");
		this.modeFile = path.join(this.root, "broker-mode");
		this.homeDir = path.join(this.root, "home");
		this.workRoot = path.join(this.root, "work");
		this.utilization = opts.utilization ?? 10;
		this.codexUsed = opts.codexUsed ?? 10;
		this.report = opts.report ?? null;
		/** An owner server (lib/owner.mjs): the pair is linked to it, so its permissions are enforced. */
		this.owner = opts.owner ?? null;
		this.reportInterval = opts.reportInterval ?? 300;
		this.delayMs = opts.delayMs ?? 12000;
		this.hubDir = opts.hubDir ?? HUB_DIR;
		this.brokerDir = opts.brokerDir ?? BRIDGE_DIR;
		this.hubPort = 0;
		this.brokerPort = 0;
		this.hub = "";
		this.broker = "";
		this.token = "";
		this.children = { hub: null, broker: null };
		this.logFiles = { hub: path.join(run.logs, `${name}-hub.log`), broker: path.join(run.logs, `${name}-broker.log`) };
		for (const dir of [this.targetHome, this.awbHome, this.state, this.markDir, this.homeDir, this.workRoot]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(path.join(this.state, "prompts"), { recursive: true });
		const preload = path.join(run.bin, "broker-preload.mjs");
		if (!fs.existsSync(preload)) fs.writeFileSync(preload, BROKER_PRELOAD, { mode: 0o600 });
	}

	/** Ports, configuration, hooks, the quota simulation and the broker's mode. Nothing starts here. */
	async setUp() {
		if (this.owner) this.writeLink();
		this.hubPort = await freePort(this.run.used);
		this.brokerPort = await freePort(this.run.used);
		this.hub = `http://127.0.0.1:${this.hubPort}`;
		this.broker = `http://127.0.0.1:${this.brokerPort}`;
		fs.writeFileSync(path.join(this.targetHome, "config.json"), `${JSON.stringify({ host: "127.0.0.1", port: this.hubPort }, null, 2)}\n`, { mode: 0o600 });
		fs.writeFileSync(
			path.join(this.awbHome, "hooks.json"),
			`${JSON.stringify({ host: "127.0.0.1", port: this.brokerPort, maxBodyBytes: 1048576, publicBaseUrl: null, hooks: {} }, null, 2)}\n`,
			{ mode: 0o600 },
		);
		this.writeSimulation();
		this.setMode("normal");
	}

	/** The quota simulation of this temporary home: claude's five-hour use and codex's primary window are set by the case. */
	writeSimulation() {
		const now = Date.now();
		const HOUR = 3_600_000;
		const iso = (ms) => `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}+00:00`;
		const sec = (ms) => Math.floor(ms / 1000);
		const sim = {
			ttlSeconds: 1,
			staleLimitSeconds: 5,
			timeoutMs: 2000,
			claude: {
				accountId: "QA-CA-claude",
				plan: "max",
				answer: {
					five_hour: { utilization: this.utilization, utilization_precise: this.utilization, resets_at: iso(now + 2 * HOUR) },
					seven_day: { utilization: 10, utilization_precise: 10, resets_at: iso(now + 72 * HOUR) },
					seven_day_opus: null,
					seven_day_sonnet: null,
				},
			},
			codex: {
				accountId: "QA-CA-codex",
				plan: "plus",
				answer: {
					ordinaryUsageAllowed: true,
					rateLimits: {
						limitId: "codex",
						limitName: null,
						normalModelSlug: null,
						primary: { usedPercent: this.codexUsed, windowDurationMins: 300, resetsAt: sec(now + 2 * HOUR) },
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
			copilot: { accountId: "QA-CA-copilot", failure: "unsupported_auth" },
		};
		fs.writeFileSync(path.join(this.targetHome, "quota-simulation.json"), `${JSON.stringify(sim, null, 2)}\n`, { mode: 0o600 });
	}

	/** Changes the quota reading of one agent while the pair runs (the hub reads the simulation file again within a second). */
	setUsage(agent, percent) {
		if (agent === "claude") this.utilization = percent;
		else if (agent === "codex") this.codexUsed = percent;
		this.writeSimulation();
	}

	/** The broker's behaviour from now on: normal | error | hold | delay. */
	setMode(mode) {
		fs.writeFileSync(this.modeFile, `${mode}\n`, { mode: 0o600 });
	}

	/** How many broker marks of one kind (refused, held, delayed) the broker has left so far. */
	marks(kind) {
		return fs.readdirSync(this.markDir).filter((name) => name.startsWith(`${kind}-`)).length;
	}

	/** The environment of a child: nothing of the operator's, every home in this pair's folder, the fakes first in PATH. */
	env(extra = {}) {
		const env = { ...process.env };
		for (const key of Object.keys(env)) {
			if (/SLACK|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^ANTHROPIC_|^OPENAI_|^TARGET_|^AWB_|^QA_|^CLAUDE_CONFIG_DIR$|^CODEX_HOME$|^COPILOT_HOME$/i.test(key)) delete env[key];
		}
		return {
			...env,
			HOME: this.homeDir,
			TARGET_HOME: this.targetHome,
			AWB_HOME: this.awbHome,
			CLAUDE_CONFIG_DIR: path.join(this.root, "claude-config"),
			CODEX_HOME: path.join(this.root, "codex-home"),
			QA_FAKE_STATE: this.state,
			PATH: `${this.run.bin}${path.delimiter}${env.PATH ?? ""}`,
			...extra,
		};
	}

	startBroker() {
		const preload = pathToFileURL(path.join(this.run.bin, "broker-preload.mjs")).href;
		const out = fs.openSync(this.logFiles.broker, "a");
		const child = spawn(NODE, ["--import", preload, "broker/daemon.ts"], {
			cwd: this.brokerDir,
			env: this.env({ QA_BROKER_MODE_FILE: this.modeFile, QA_BROKER_MARK_DIR: this.markDir, QA_BROKER_DELAY_MS: String(this.delayMs) }),
			stdio: ["ignore", out, out],
		});
		fs.closeSync(out);
		this.children.broker = child;
		return child;
	}

	/**
	 * A connected device link to the owner server: the hub's sync registers with it, and its answers carry the owner's
	 * permissions (a linked hub enforces them). The key is a fresh Ed25519 pair; the owner server does not verify it.
	 */
	writeLink() {
		const now = new Date().toISOString();
		const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
			publicKeyEncoding: { type: "spki", format: "pem" },
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
		});
		const link = {
			version: 1,
			state: "connected",
			origin: this.owner.url,
			deviceName: "QA simulated device",
			publicKey,
			privateKeyPem: privateKey,
			idempotencyKey: "qa-ca-idempotency",
			requestId: null,
			pollingCredential: null,
			expiresAt: null,
			pollAfterSeconds: null,
			deviceId: "qa-ca-device",
			deviceSecret: "qa-ca-device-secret",
			scopes: ["sync:write"],
			credentialVersion: 1,
			createdAt: now,
			updatedAt: now,
			connectedAt: now,
		};
		fs.writeFileSync(path.join(this.targetHome, "device-link.json"), `${JSON.stringify(link, null, 2)}\n`, { mode: 0o600 });
	}

	startHub() {
		const out = fs.openSync(this.logFiles.hub, "a");
		const reportEnv = this.report ? { TARGET_REPORT_URL: `${this.report.url}/ingest`, TARGET_REPORT_TOKEN: "qa-report-token", TARGET_REPORT_INTERVAL_MS: String(this.reportInterval) } : {};
		const syncEnv = this.owner ? { TARGET_SYNC_URL: this.owner.url, TARGET_SYNC_INTERVAL_MS: "5000" } : {};
		const env = this.env({ ...reportEnv, ...syncEnv });
		const child = spawn(NODE, ["daemon.ts"], { cwd: this.hubDir, env, stdio: ["ignore", out, out] });
		fs.closeSync(out);
		this.children.hub = child;
		return child;
	}

	/** The admin token the hub wrote into its config. It is read here and never printed. */
	readToken() {
		this.token = JSON.parse(fs.readFileSync(path.join(this.targetHome, "config.json"), "utf8")).adminToken ?? "";
		if (this.token) this.run.secrets?.add(this.token);
		return this.token;
	}

	async waitBroker() {
		await waitFor(`the broker of pair ${this.name}`, async () => (await fetch(`${this.broker}/health`, { signal: AbortSignal.timeout(2000) })).ok, 60_000);
	}

	async waitHub() {
		await waitFor(`the hub of pair ${this.name}`, async () => (await fetch(`${this.hub}/health`, { signal: AbortSignal.timeout(2000) })).ok, 90_000);
		this.readToken();
	}

	/** The broker and the hub, up, with the codex model the cases use enabled in the hub's allowlist (the operator's own route). */
	async up() {
		this.startBroker();
		await this.waitBroker();
		this.startHub();
		await this.waitHub();
		const allow = await this.api("PUT", "/api/settings/models", { runners: { codex: { custom: [CODEX_MODEL], enabled: [CODEX_MODEL] } } });
		if (allow.status !== 200) throw new Error(`enable the codex model: HTTP ${allow.status} ${JSON.stringify(allow.json).slice(0, 200)}`);
	}

	async killHub() {
		const child = this.children.hub;
		this.children.hub = null;
		await crashChild(child);
	}

	async stopHub() {
		const child = this.children.hub;
		this.children.hub = null;
		await stopChild(child);
	}

	async killBroker() {
		const child = this.children.broker;
		this.children.broker = null;
		await crashChild(child);
	}

	async stopBroker() {
		const child = this.children.broker;
		this.children.broker = null;
		await stopChild(child);
	}

	async restartHub() {
		await this.killHub();
		this.startHub();
		await this.waitHub();
	}

	async restartBroker() {
		this.startBroker();
		await this.waitBroker();
	}

	async stopAll() {
		await this.stopHub();
		await this.stopBroker();
	}

	/** An admin API call of this pair: { status, json }. A read is retried once on a dropped connection; a transport failure is status 0. */
	async api(method, urlPath, body) {
		if (method === "GET") {
			const first = await this.request(method, urlPath, body);
			return first.status === 0 ? this.request(method, urlPath, body) : first;
		}
		return this.request(method, urlPath, body);
	}

	async request(method, urlPath, body) {
		const headers = { accept: "application/json", authorization: `Bearer ${this.token}` };
		if (body !== undefined) headers["content-type"] = "application/json";
		try {
			const res = await fetch(`${this.hub}${urlPath}`, {
				method,
				headers,
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				signal: AbortSignal.timeout(30_000),
			});
			const text = await res.text();
			let json = null;
			try {
				json = text ? JSON.parse(text) : null;
			} catch {
				json = { raw: text.slice(0, 200) };
			}
			return { status: res.status, json };
		} catch (err) {
			return { status: 0, json: { transport: String(err?.message ?? err) } };
		}
	}
}

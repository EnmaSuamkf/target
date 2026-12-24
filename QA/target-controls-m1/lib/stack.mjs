/**
 * The stack of the Target controls QA (cases.mjs): the fake agent CLIs, the
 * broker preload that answers a dispatch as a mode file says, the report capture
 * server, and the pairs: a hub and a broker, both children of the QA script, each
 * on free ports and in its own temporary home. Plain Node, built-ins only.
 *
 * Nothing here reads the operator's homes or talks to a real provider: the agents
 * are the fake executables of this file, first in PATH, and quota readings come
 * from the simulation file each temporary TARGET_HOME gets.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

/** QA/target-controls-m1 (this folder's parent is QA/). */
export const QA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = path.resolve(QA_DIR, "..", "..");
export const HUB_DIR = path.join(REPO, "hub");
export const BRIDGE_DIR = path.join(REPO, "vendor", "agent-webhook-bridge");
/** The live hub and broker of the operator, and the QA stack of the next steps: never used here. */
export const FORBIDDEN_PORTS = new Set([8890, 8893, 8993, 8994]);
export const NODE = process.execPath;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A free loopback port: never a forbidden one, never one already handed out. */
export async function freePort(used) {
	for (let i = 0; i < 200; i++) {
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

/** Waits until `probe` returns a truthy value (or the deadline passes). */
export async function waitFor(what, probe, timeoutMs = 60_000, step = 250) {
	const until = Date.now() + timeoutMs;
	for (;;) {
		let value = null;
		try {
			value = await probe();
		} catch {
			value = null;
		}
		if (value) return value;
		if (Date.now() >= until) throw new Error(`timed out waiting: ${what}`);
		await sleep(step);
	}
}

/** Stops a child of this script by its own PID: SIGTERM, then SIGKILL after 8 s. */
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

// --------------------------------------------------------------------------------
// The fake agent CLIs

/**
 * The fake's program. A fake does only what the `[[QA-FAKE …]]` directive of its
 * prompt says: `id` names the run (default: the workdir's name), `hold` keeps the
 * run until the script writes release-<id>, `fail=N` fails the first N runs, and
 * `[[QA-JUDGE …]]`/`true|false` prompts are acceptance judgements (accepted).
 * Every run is recorded (before it holds) with its workdir and arguments, with the
 * prompt replaced by <prompt>.
 */
const FAKE_PROGRAM = String.raw`// QA fake agent CLI (QA/target-controls-m1). Never a real CLI.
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
if (as !== "claude") {
	process.stderr.write("QA fake " + as + ": not run by these cases\n");
	process.exit(1);
}
const p = args.indexOf("-p");
const prompt = p >= 0 ? (args[p + 1] ?? "") : "";
const promptIndex = p >= 0 ? p + 1 : -1;
const r = args.indexOf("--resume");
const resume = r >= 0 ? args[r + 1] : null;

const judge = prompt.includes("true|false") && !prompt.includes("You are the Failure recovery agent");
const directives = (tag) => [...prompt.matchAll(new RegExp("\\[\\[" + tag + " ([^\\]]*)\\]\\]", "g"))];
const parse = (text) => {
	const out = {};
	for (const pair of text.trim().split(/\s+/)) {
		const [k, v] = pair.split("=");
		out[k] = v ?? "1";
	}
	return out;
};
const last = directives("QA-FAKE").at(-1);
const d = last ? parse(last[1]) : {};
const label = path.basename(process.cwd());
const id = d.id ?? label;
const kind = judge ? "judge" : "task";
const counterFile = path.join(state, "count-" + id + "-" + kind + ".txt");
const n = Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : "0") + 1;
fs.writeFileSync(counterFile, String(n));
const session = resume ?? crypto.randomUUID();
fs.writeFileSync(path.join(state, "pid-" + id + "-" + process.pid), String(process.pid));
fs.appendFileSync(path.join(state, "invocations.jsonl"), JSON.stringify({
	at: new Date().toISOString(),
	label,
	cwd: process.cwd(),
	id,
	kind,
	n,
	resume,
	session,
	args: args.map((a, i) => (i === promptIndex ? "<prompt>" : a)),
}) + "\n");

if (d.hold && kind === "task") {
	fs.writeFileSync(path.join(state, "held-" + id), "1");
	const until = Date.now() + 150000;
	while (!fs.existsSync(path.join(state, "release-" + id)) && Date.now() < until) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	}
}
if (judge) {
	process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ ok: true, reason: "QA fake judge accepts" }), session_id: session }));
	process.exit(0);
}
if (d.fail !== undefined && n <= Number(d.fail)) {
	process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "QA fake fails on purpose", session_id: session }));
	process.stderr.write("QA fake: failing on purpose (run " + n + ")\n");
	process.exit(1);
}
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "QA-OK " + id, session_id: session }));
process.exit(0);
`;

/** Writes the fake CLIs into `binDir` (claude first: the others are never used by these cases). */
export function writeFakes(binDir, stateDir) {
	const impl = path.join(binDir, "qa-fake-cli.mjs");
	fs.writeFileSync(impl, FAKE_PROGRAM, { mode: 0o600 });
	for (const name of ["claude", "codex", "copilot", "agent", "free-code"]) {
		const file = path.join(binDir, name);
		fs.writeFileSync(file, `#!${NODE}\nglobalThis.QA_FAKE_AS = ${JSON.stringify(name)};\nawait import(${JSON.stringify(pathToFileURL(impl).href)});\n`, { mode: 0o755 });
	}
	void stateDir;
}

/** The fake CLI invocations of this run, oldest first (each one an object from invocations.jsonl). */
export function invocations(stateDir) {
	const file = path.join(stateDir, "invocations.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

/** Stops the fake CLI processes still alive that this run started, by the PIDs they recorded (never a pattern). */
export function stopFakes(stateDir, binDir) {
	for (const name of fs.readdirSync(stateDir)) {
		if (name.startsWith("release-")) continue;
		if (name.startsWith("held-")) fs.writeFileSync(path.join(stateDir, `release-${name.slice(5)}`), "1");
	}
	for (const name of fs.readdirSync(stateDir)) {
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

// --------------------------------------------------------------------------------
// The broker preload: a delay or a refusal between the hub's dispatch and the broker

/**
 * Loaded into the QA broker (`node --import <this> broker/daemon.ts`). It sees
 * every request the broker's server gets; a dispatch (POST /hook/<name>) is
 * answered as the mode file says, read on every dispatch:
 *   normal  the broker takes the run and answers at once (its own behaviour)
 *   error   the broker refuses the dispatch with 500: nothing is taken
 *   hold    the broker never answers and never takes the run (the hub gives up)
 *   delay   the broker takes the run, then answers after the delay (the hub
 *           gives up at its time limit while the run goes on)
 * Each held or delayed or refused dispatch leaves a mark file in the mark folder.
 */
const BROKER_PRELOAD = String.raw`// QA broker preload (QA/target-controls-m1). Answers dispatches as the mode file says.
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

// --------------------------------------------------------------------------------
// The report capture: a fake target-server for C10 (the hub's report events)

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

// --------------------------------------------------------------------------------
// The pairs: a hub and a broker of this script's own, in one temporary home

export class Pair {
	/**
	 * @param {string} name   the pair's letter (its logs and folder names)
	 * @param {object} ctx    { root, bin, state, logs, used, reportEnv? }
	 * @param {object} [opts] { utilization?: number (claude's five-hour use, simulated) }
	 */
	constructor(name, ctx, opts = {}) {
		this.name = name;
		this.ctx = ctx;
		this.root = path.join(ctx.root, `pair-${name}`);
		this.targetHome = path.join(this.root, "target");
		this.awbHome = path.join(this.root, "awb");
		this.markDir = path.join(this.root, "marks");
		this.modeFile = path.join(this.root, "broker-mode");
		this.utilization = opts.utilization ?? 10;
		this.reportEnv = opts.reportEnv ?? null;
		this.hubPort = 0;
		this.brokerPort = 0;
		this.hub = "";
		this.broker = "";
		this.token = "";
		this.children = { hub: null, broker: null };
		this.logs = { hub: path.join(ctx.logs, `${name}-hub.log`), broker: path.join(ctx.logs, `${name}-broker.log`) };
		for (const dir of [this.targetHome, this.awbHome, this.markDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	}

	/** Ports, config, hooks, the quota simulation and the broker's mode file. Nothing starts here. */
	async setUp() {
		this.hubPort = await freePort(this.ctx.used);
		this.brokerPort = await freePort(this.ctx.used);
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
		fs.writeFileSync(path.join(this.ctx.bin, "broker-preload.mjs"), BROKER_PRELOAD, { mode: 0o600 });
	}

	/** The quota simulation of this temporary home (docs/quota.md): claude's five-hour use is `utilization`. */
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
				accountId: "QA-TC-claude",
				plan: "max",
				answer: {
					five_hour: { utilization: this.utilization, utilization_precise: this.utilization, resets_at: iso(now + 2 * HOUR) },
					seven_day: { utilization: 10, utilization_precise: 10, resets_at: iso(now + 72 * HOUR) },
					seven_day_opus: null,
					seven_day_sonnet: null,
				},
			},
			codex: {
				accountId: "QA-TC-codex",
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
			copilot: { accountId: "QA-TC-copilot", failure: "unsupported_auth" },
		};
		fs.writeFileSync(path.join(this.targetHome, "quota-simulation.json"), `${JSON.stringify(sim, null, 2)}\n`, { mode: 0o600 });
	}

	/** The broker's behaviour from now on: normal | error | hold | delay (see BROKER_PRELOAD). */
	setMode(mode) {
		fs.writeFileSync(this.modeFile, `${mode}\n`, { mode: 0o600 });
	}

	/** Marks the broker left for dispatches of one kind (refused, held, delayed), counted so far. */
	marks(kind) {
		return fs.readdirSync(this.markDir).filter((name) => name.startsWith(`${kind}-`)).length;
	}

	env(extra = {}) {
		const env = { ...process.env };
		// Nothing of the operator's: no notifier tokens, no real homes, no report or sync target.
		for (const key of Object.keys(env)) {
			if (/SLACK|^GH_TOKEN$|^GITHUB_TOKEN$|^COPILOT_GITHUB_TOKEN$|^ANTHROPIC_|^OPENAI_|^TARGET_|^AWB_|^QA_BASE_URL$|^QA_HOME$|^QA_HUB_CONFIG$/i.test(key)) delete env[key];
		}
		return {
			...env,
			HOME: path.join(this.ctx.root, "home"),
			TARGET_HOME: this.targetHome,
			AWB_HOME: this.awbHome,
			CLAUDE_CONFIG_DIR: path.join(this.ctx.root, "claude-config"),
			CODEX_HOME: path.join(this.ctx.root, "codex-home"),
			QA_FAKE_STATE: this.ctx.state,
			PATH: `${this.ctx.bin}${path.delimiter}${env.PATH ?? ""}`,
			...(this.reportEnv ?? {}),
			...extra,
		};
	}

	startBroker() {
		const preload = pathToFileURL(path.join(this.ctx.bin, "broker-preload.mjs")).href;
		const out = fs.openSync(this.logs.broker, "a");
		const child = spawn(NODE, ["--import", preload, "broker/daemon.ts"], {
			cwd: BRIDGE_DIR,
			env: this.env({ QA_BROKER_MODE_FILE: this.modeFile, QA_BROKER_MARK_DIR: this.markDir, QA_BROKER_DELAY_MS: String(this.ctx.delayMs ?? 12000) }),
			stdio: ["ignore", out, out],
		});
		fs.closeSync(out);
		this.children.broker = child;
		return child;
	}

	startHub() {
		const out = fs.openSync(this.logs.hub, "a");
		const child = spawn(NODE, ["daemon.ts"], { cwd: HUB_DIR, env: this.env(), stdio: ["ignore", out, out] });
		fs.closeSync(out);
		this.children.hub = child;
		return child;
	}

	/** The admin token the hub wrote into its config (read here, never printed). */
	readToken() {
		this.token = JSON.parse(fs.readFileSync(path.join(this.targetHome, "config.json"), "utf8")).adminToken ?? "";
		if (this.token) this.ctx.tokens.add(this.token);
		return this.token;
	}

	async waitBroker() {
		await waitFor(`the broker of pair ${this.name}`, async () => (await fetch(`${this.broker}/health`, { signal: AbortSignal.timeout(2000) })).ok, 60_000);
	}

	async waitHub() {
		await waitFor(`the hub of pair ${this.name}`, async () => (await fetch(`${this.hub}/health`, { signal: AbortSignal.timeout(2000) })).ok, 90_000);
		this.readToken();
	}

	async up() {
		this.startBroker();
		await this.waitBroker();
		this.startHub();
		await this.waitHub();
	}

	/** Kills (crash) or stops the hub: the same home and port come back with startHub(). */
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

	/** An admin API call of this pair: { status, json }. A read is retried once on a dropped connection; transport failures answer status 0. */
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

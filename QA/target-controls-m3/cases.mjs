#!/usr/bin/env node
/**
 * QA of "Target controls M3 1/1": Resume Target, the held work released once, the buttons and the state
 * on the page, and the three controls together (docs/targets.md, "Pausing a Target" and "Resuming a
 * Target"; docs/quota.md, "A paused Target"). Cases C1 to C17 of the milestone's context:
 *
 *   C1   The operation: resume answers 200 with resumed true once; ten at once and one later: one true;
 *        draft, active, achieved, abandoned and archived Targets answer false and change nothing; unknown 404.
 *        The 403 of a missing permission is checked twice: the owner keeps client.targets.manage and loses
 *        client.workflows.execute (owner-server.mjs), and an unlinked-to-read-only hub lacks both (relink).
 *   C2   The next step: the engine's turn of a linked workflow and of the planner runs the next ticked step
 *        once, in the same session; an unticked step does not run; an added one does (agent and pipeline).
 *   C3   Judge and retries: a held judge judges the saved result once; a retry after a rejection carries the
 *        reason; a retry waiting its interval and a retry after a timeout run once; the counts are right.
 *   C4   Pipelines: a held on-success agent (with the pipeline's report) and the next pipeline run once; a
 *        held pipeline retry runs once more and no more; a held on-failure agent runs once.
 *   C5   Recovery: a held recovery starts once and counts once; a recovery in flight, whose relaunch was held,
 *        reopens its step, which runs once.
 *   C6   Decisions during the pause: a Start, an approval of a review, an operator's Resume of a paused
 *        workflow and a scheduled run that came due each run once after the resume.
 *   C7   Gates: a manual review, a workflow paused by hand before and during the pause, an unticked step and
 *        the planner-only pause with its queued note stay as they were; a quota wait from before stays and
 *        resumes when the usage falls; a launch over the limit at the resume becomes a quota wait.
 *   C8   Queue: two workflows share a folder; the queued run stopped by its pre-start check runs once after the
 *        resume, in the held order.
 *   C9   Wakes: a milestone done, a milestone failed and an operator note queued during the pause reach the
 *        planner after its held step, in order, once each; a repeated resume and a restart add none.
 *   C10  Five quick turns of pause and resume with a held turn and a held judge: each runs once; nothing left.
 *   C11  Restart: the hub is killed while paused (the held list is the same after the boot; the resume launches
 *        each once); killed right after the resume; killed while a request to the broker is under way (the
 *        run is followed, never sent twice).
 *   C12  The broker is down: the resume answers true, the state is resuming with its message, nothing fails,
 *        the changes refused by P8 answer 409 target_resuming, a pause works, and when the broker is back the
 *        work goes on by itself, once.
 *   C13  Isolation and report: another active Target and a workflow of no Target run through the pause; another
 *        paused Target stays paused; target.snapshot has the documented keys, planner_paused follows the pause,
 *        and no new event kind appears.
 *   C14  (browser, the real target-server) its Targets API shows the Target active, paused, active and achieved,
 *        and its Targets page shows the same at 390 px and 1440 px with no pause control.
 *   C15  The whole life of one plan: an uninterrupted run and a run with a Start, a pause with work in flight, a
 *        hub restart, a resume, a second pause and resume, up to achieved; runs, results, statuses, counts and
 *        wakes are the same.
 *   C16  (browser) The hub's page of each state at 390 px and 1440 px: draft, active (Pause), pausing and paused
 *        (Resume, with the block), resuming (broker down), resumed, achieved, abandoned, archived (none); presses
 *        send one request; the planner's pause works; the workflow's line; a detail without pauseAction.
 *   C17  (real run) the real `claude` CLI on its own stack: a Target with a planner and a linked workflow of two
 *        short steps, claude-haiku-5-5, acceptEdits; paused while the first runs, resumed; the second step
 *        answers the word, in the same conversation.
 *
 * WHAT IT RUNS. Only its own processes, each a child of this script, on free ports (never 8890, 8893, 8990,
 * 8993 or 8994). Each hub and broker pair lives in a temporary home under one `mkdtemp` folder of the system's
 * temporary folder (never inside HOME). Except C17, the agents are the fake `claude` executables of
 * target-controls-m2/lib/fakes.mjs, first in PATH; launches are counted from what they recorded, pipelines from
 * the lines they wrote. C14 starts ../target-server as a child with both databases in the temporary folder, and
 * its folder is listed before and after: nothing in it may change. The browser is free-browser's own window,
 * closed at the end. Screenshots of C14, C16 and C17 go to a `QA-target-controls-m3-shots-*` folder of the
 * system's temporary folder.
 *
 * The QA_* variables of a pipeline (QA_BASE_URL, QA_HOME, QA_HUB_CONFIG) are ignored: this script always runs
 * on its own stacks.
 *
 * Output: `PASS <id> <title>` / `FAIL <id> <title>: <reason>` per case (C14, C16 per size: `PASS C14 390x844 …`),
 * then `QA SUMMARY planned=17 passed=<n> failed=<n>`. QA/target-controls-m3/results.json holds every case, without
 * tokens. Exit 0 only when every case passed.
 *
 *   node QA/target-controls-m3/cases.mjs                 # C1–C17
 *   node QA/target-controls-m3/cases.mjs --cases C1,C5   # only those
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { makeBrowser, FREE_BROWSER } from "../target-controls-m1/lib/browser.mjs";
import { BRIDGE_DIR, Capture, FORBIDDEN_PORTS, HUB_DIR, Pair } from "../target-controls-m1/lib/stack.mjs";
import { invocationsOf, stopFakes, writeFakes } from "../target-controls-m2/lib/fakes.mjs";
import { signIn } from "../target-controls-m2/lib/api.mjs";
import { CaseFailure, init, redact, S, short } from "../target-controls-m2/lib/framework.mjs";
import * as casesA from "./lib/cases-a.mjs";
import * as casesB from "./lib/cases-b.mjs";
import * as pageCases from "./lib/page-cases.mjs";
import * as liveCase from "./lib/live-case.mjs";
import { ADMIN, folderListing, startTargetServer, TARGET_SERVER_DIR } from "./lib/target-server.mjs";
import { startOwnerServer, writeOwnerLinked } from "./lib/owner-server.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "results.json");
const CASE_TIMEOUT_MS = 9 * 60_000;

const CASES = [
	["C1", "The operation: resume answers 200 once; ten at once and one later; not-paused Targets and unknown answer false or 404; without the permission 403 naming it", "A", async (c, pair) => { await casesA.c1(c, pair); await casesA.c1Permission(c, PAIRS.P1); await casesA.c1ExecutePermission(c, PAIRS.P3); }],
	["C2", "Next step: the engine's turn runs the next ticked step once, in the same session (agent and pipeline, linked and planner)", "A", casesA.c2],
	["C3", "Judge and retries: a held judge judges the saved result; a retry carries its reason; interval and timeout retries run once", "B", casesB.c3],
	["C4", "Pipelines: a held on-success agent and the next pipeline run once; a held retry runs once more; a held on-failure agent runs once", "C", casesB.c4],
	["C5", "Recovery: a held recovery starts once and counts once; a relaunch held as the turn reopens its step; a queued recovery held with its row goes on once", "C", async (c, pair) => { await casesB.c5(c, pair); await casesB.c5Queued(c, pair); }],
	["C6", "Decisions during the pause: a Start, an approval, an operator's Resume and a due schedule each run once after the resume", "A", casesA.c6],
	["C7", "Gates: a review, paused workflows, an unticked step and the planner-only pause stay; a quota wait stays; an over-limit launch becomes a wait", "D", (c, pair) => casesB.c7(c, pair, PAIRS.E)],
	["C8", "Queue: two workflows share a folder; the queued run stopped by its pre-start check runs once, in the held order", "D", casesB.c8],
	["C9", "Wakes: milestone done, milestone failed and an operator note reach the planner after its held step, in order, once each", "A", casesA.c9],
	["C10", "Five quick turns of pause and resume with a held turn and a held judge: each runs once; nothing is left", "A", casesA.c10],
	["C11", "Restart: killed while paused, right after the resume, and during a broker request: each run once; the run in flight is followed; the wakes go out once, and a second boot adds none", "F", casesB.c11],
	["C12", "The broker is down: resumed true, resuming with its message, nothing fails; P8 refusals; a pause works; then the work goes on once", "K", casesB.c12],
	["C13", "Isolation and report: other Targets run through the pause; target.snapshot keys and planner_paused; no new event kind", "A", casesA.c13],
	["C14", "../target-server itself, run from its folder: its Targets API, its stored events, and its Targets page at 390 and 1440 with no pause control in active, paused, active again and achieved", "G", (c, pair) => pageCases.c14(c, pair, TS.ts)],
	["C15", "The whole life: an uninterrupted run and a paused run with a restart give the same runs, results, statuses, sessions, counts and wakes", "N", casesB.c15],
	["C16", "(browser) The page of each state at 390 and 1440: buttons, block, pill, presses, the planner's pause, the workflow line, a detail without pauseAction; the disabled control without the permission", "G", async (c, pair) => { await pageCases.c16(c, pair); await pageCases.c16Permission(c, PAIRS.P2); }],
	["C17", "(real run) the real claude CLI: a word remembered across a pause and a resume, in the same conversation", "G", (c) => liveCase.c17(c, PAIRS.L)],
];
const PAIR_OF = Object.fromEntries(CASES.map(([id, , pair]) => [id, pair]));
/** The pairs a case needs besides its own (C7 reads its quota gate on pair E). */
const EXTRA_PAIRS = { C1: ["P1", "P3"], C7: ["E"], C16: ["P2"], C17: ["L"] };
const PAIRS = {};
const TS = { ts: null };

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

function selectedCases() {
	const flag = process.argv.indexOf("--cases");
	const raw = flag >= 0 ? process.argv[flag + 1] : process.env.QA_CASES;
	if (!raw) return CASES.map(([id]) => id);
	const ids = raw
		.split(",")
		.map((s) => s.trim().toUpperCase())
		.filter(Boolean);
	const known = new Set(CASES.map(([id]) => id));
	for (const id of ids) if (!known.has(id)) refuse(`unknown case ${id} (known: ${[...known].join(", ")})`);
	return CASES.map(([id]) => id).filter((id) => ids.includes(id));
}
const SELECTED = selectedCases();
const PLANNED = CASES.length;
const RUN_PLANNED = SELECTED.length;

// The QA variables a pipeline sets point at its own stack. This script ignores them.
const IGNORED = ["QA_BASE_URL", "QA_HOME", "QA_HUB_CONFIG"].filter((key) => process.env[key]);
if (IGNORED.length > 0) process.stdout.write(`QA variables set in the environment and ignored (this script runs on its own stacks): ${IGNORED.join(", ")}\n`);

const REAL_HOME = fs.realpathSync(os.homedir());
const TMP_PARENT = fs.realpathSync(os.tmpdir());
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
if (inside(TMP_PARENT, REAL_HOME)) refuse(`the system temp dir (${TMP_PARENT}) is inside HOME: set TMPDIR to a folder outside it`);
if (!fs.existsSync(path.join(HUB_DIR, "daemon.ts"))) refuse(`no hub at ${HUB_DIR}`);
if (!fs.existsSync(path.join(BRIDGE_DIR, "broker", "daemon.ts"))) refuse(`no broker at ${BRIDGE_DIR}`);
if (!fs.existsSync(path.join(HUB_DIR, "ui", "dist", "index.html"))) refuse("hub/ui/dist is not built: run npm run build in hub/ui");
const NEEDS_BROWSER = SELECTED.some((id) => ["C14", "C16"].includes(id));
const NEEDS_TARGET_SERVER = SELECTED.includes("C14");
const NEEDS_CLAUDE = SELECTED.includes("C17");
if (NEEDS_BROWSER && !fs.existsSync(FREE_BROWSER)) refuse(`no free-browser at ${FREE_BROWSER}`);
if (NEEDS_TARGET_SERVER && !fs.existsSync(path.join(TARGET_SERVER_DIR, "server.mjs"))) refuse(`no target-server at ${TARGET_SERVER_DIR}`);
if (NEEDS_CLAUDE) {
	try {
		execFileSync("claude", ["--version"], { stdio: "ignore", timeout: 20_000 });
	} catch {
		refuse("the real claude CLI is not on PATH (C17 needs it)");
	}
}
let bridgeBranch = "?";
try {
	bridgeBranch = execFileSync("git", ["-C", BRIDGE_DIR, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
} catch {
	refuse("cannot read the vendored broker's branch");
}
const targetServerBefore = fs.existsSync(TARGET_SERVER_DIR) ? folderListing() : [];

const ROOT = fs.mkdtempSync(path.join(TMP_PARENT, "QA-target-controls-m3-"));
const BIN = path.join(ROOT, "bin");
const BIN_LIVE = path.join(ROOT, "bin-live");
const STATE = path.join(ROOT, "fake-state");
const WORK = path.join(ROOT, "work");
const LOGS = path.join(ROOT, "logs");
for (const dir of [BIN, BIN_LIVE, STATE, WORK, LOGS, path.join(ROOT, "home"), path.join(ROOT, "claude-config"), path.join(ROOT, "codex-home")]) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
writeFakes(BIN);

// The ports no QA stack may take: the operator's (8890, 8893) and the other QA stacks' (8990, 8993, 8994).
const NEVER_PORTS = new Set([8890, 8893, 8990, 8993, 8994]);
const ctx = { root: ROOT, bin: BIN, state: STATE, logs: LOGS, used: new Set([...FORBIDDEN_PORTS, ...NEVER_PORTS]), tokens: new Set(), delayMs: 12_000 };
const ctxLive = { ...ctx, bin: BIN_LIVE };
const REPORT_TOKEN = "qa-tc-m3-report-token";
ctx.tokens.add(REPORT_TOKEN);
const capture = new Capture(ctx.used);
PAIRS.A = new Pair("A", ctx);
PAIRS.B = new Pair("B", ctx);
PAIRS.C = new Pair("C", ctx);
PAIRS.D = new Pair("D", ctx);
PAIRS.E = new Pair("E", ctx, { utilization: 95 });
PAIRS.F = new Pair("F", ctx);
PAIRS.G = new Pair("G", ctx);
PAIRS.K = new Pair("K", ctx);
PAIRS.L = new Pair("L", ctxLive);
PAIRS.N = new Pair("N", ctx);
PAIRS.P1 = new Pair("P1", ctx);
PAIRS.P2 = new Pair("P2", ctx);
PAIRS.P3 = new Pair("P3", ctx);
const SHOTS = fs.mkdtempSync(path.join(TMP_PARENT, "QA-target-controls-m3-shots-"));
process.stdout.write(`screenshots: ${SHOTS}\n`);
const browser = makeBrowser();
init({ state: STATE, bin: BIN, work: WORK, tokens: ctx.tokens, ctx, capture });
S.browser = browser;
S.shots = SHOTS;

/** Stops only this run's processes (by PID) and removes the run's folder (the screenshots stay). */
async function stopEverything() {
	stopFakes(STATE, BIN);
	for (const pair of Object.values(PAIRS)) await pair.stopAll().catch(() => {});
	if (TS.ts) await TS.ts.stop().catch(() => {});
	for (const pair of Object.values(PAIRS)) if (pair.owner) await pair.owner.stop().catch(() => {});
	capture.stop();
	try {
		execFileSync(FREE_BROWSER, ["raw", "close"], { env: { ...process.env, FREE_BROWSER_SESSION: "qa-target-controls", AGENT_BROWSER_ARGS: "--no-sandbox" }, stdio: "ignore", timeout: 20_000 });
	} catch {
		// no window open
	}
	browser.close();
}

process.on("SIGINT", () => {
	stopFakes(STATE, BIN);
	for (const pair of Object.values(PAIRS)) for (const which of ["hub", "broker"]) pair.children[which]?.kill("SIGKILL");
	if (TS.ts) TS.ts.child.kill("SIGKILL");
	browser.close();
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.exit(130);
});

const results = [];
const setupErrors = {};

/** The last lines of one of the run's logs, redacted (kept for a failing case). */
function tailOf(name, lines = 25) {
	try {
		return redact(fs.readFileSync(path.join(LOGS, name), "utf8").split("\n").slice(-lines).join("\n"));
	} catch {
		return "";
	}
}

/** Every transport retry the harness made, for the results file (a retry is recorded, never hidden). */
const TRANSPORT = { retries: [] };

/**
 * A harness retry for a request that failed before it got an answer ("fetch failed"): reads, updates (PATCH, PUT) and the
 * create-only POSTs of workflows and Targets are retried once after a second. The actions (start, pause, resume, approve,
 * log, planner) are never retried: a repeat could change the state twice. Each retry is listed in the results.
 */
function withTransportRetry(pair) {
	const api = pair.api.bind(pair);
	const createOnly = (urlPath) => urlPath === "/api/workflows" || urlPath === "/api/targets";
	pair.api = async (method, urlPath, body) => {
		let res = await api(method, urlPath, body);
		const retryable = method === "GET" || method === "PATCH" || method === "PUT" || (method === "POST" && createOnly(urlPath));
		if (res.status === 0 && retryable) {
			TRANSPORT.retries.push({ pair: pair.name, method, path: urlPath, reason: String(res.json?.transport ?? "") });
			await new Promise((resolve) => setTimeout(resolve, 1000));
			res = await api(method, urlPath, body);
		}
		return res;
	};
}

async function setUpPair(pair) {
	try {
		if (pair.name === "A") {
			await capture.start();
			pair.reportEnv = {
				TARGET_REPORT_URL: `${capture.url}/ingest`,
				TARGET_REPORT_TOKEN: REPORT_TOKEN,
				TARGET_REPORT_INTERVAL_MS: "1000",
				TARGET_REPORT_INCLUDE_CONVERSATIONS: "off",
			};
		}
		if (pair.name === "G" && TS.ts) {
			pair.reportEnv = { TARGET_REPORT_URL: `${TS.ts.base}/ingest`, TARGET_REPORT_ENABLED: "true", TARGET_REPORT_INTERVAL_MS: "1000", TARGET_REPORT_INCLUDE_CONVERSATIONS: "off" };
		}
		if (pair.name === "L") {
			pair.reportEnv = { CLAUDE_CONFIG_DIR: liveCase.REAL_CLAUDE_CONFIG };
		}
		if (pair.name === "P3") {
			// The owner of the device: the hub syncs with this fake owner, and C1 takes one permission away from it.
			pair.owner = await startOwnerServer({ used: ctx.used });
			pair.reportEnv = { TARGET_SYNC_URL: pair.owner.url, TARGET_SYNC_INTERVAL_MS: "5000" };
		}
		await pair.setUp();
		if (pair.name === "P3") writeOwnerLinked(pair, pair.owner.url);
		await pair.up();
		withTransportRetry(pair);
		pair.password = `QA-TC-m3-pass-${Math.random().toString(36).slice(2)}`;
		ctx.tokens.add(pair.password);
		pair.cookie = await signIn(pair, pair.password);
	} catch (err) {
		setupErrors[pair.name] = String(err?.message ?? err);
	}
}

async function runCase(id, title, pairName, fn) {
	const t0 = Date.now();
	const c = {
		id,
		title,
		details: {},
		size: null,
		entries: [],
		record(size, pass, reason) {
			this.entries.push({ size, pass, reason: reason ? redact(reason) : null });
			const label = size ? `${id} ${size}` : id;
			process.stdout.write(pass ? `PASS ${label} ${title}\n` : `FAIL ${label} ${title}: ${redact(reason)}\n`);
		},
	};
	process.stderr.write(`… ${id} ${title}\n`);
	if (setupErrors[pairName]) {
		c.record(null, false, `pair ${pairName} could not start: ${setupErrors[pairName]}`);
	} else {
		let timer;
		try {
			await Promise.race([
				fn(c, PAIRS[pairName]),
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new CaseFailure(`the case did not finish in ${CASE_TIMEOUT_MS / 60_000} minutes`)), CASE_TIMEOUT_MS);
				}),
			]);
			if (c.entries.length === 0) c.record(null, true, null);
		} catch (err) {
			c.record(c.size, false, err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`);
			// What each hub was doing when the case failed (running, or the exit code and signal it ended with).
			c.details.hubsAtFailure = Object.fromEntries(
				Object.entries(PAIRS).map(([name, p]) => [name, p.children.hub ? (p.children.hub.exitCode ?? `running (pid ${p.children.hub.pid})`) : "not started"]),
			);
		} finally {
			clearTimeout(timer);
			c.size = null;
		}
	}
	const pass = c.entries.length > 0 && c.entries.every((e) => e.pass);
	const logTail = pass ? undefined : Object.fromEntries(fs.readdirSync(LOGS).filter((f) => f.endsWith(".log")).map((f) => [f, tailOf(f)]));
	results.push({ id, title, pair: pairName, pass, durationMs: Date.now() - t0, entries: c.entries, details: c.details, ...(logTail ? { logTail } : {}) });
}

let exitCode = 1;
const started = Date.now();
try {
	// The target-server first: the G pair reports its Targets to it, and C14 reads its API, its stored events and its Targets page.
	if (NEEDS_TARGET_SERVER) {
		try {
			// ../target-server itself, run from its folder; its databases, working directory and key are in the run's folder.
			TS.ts = await startTargetServer({ root: path.join(ROOT, "ts"), used: ctx.used, logsDir: LOGS, dir: TARGET_SERVER_DIR });
			TS.ts.email = ADMIN.email;
			TS.ts.logPath = path.join(LOGS, "target-server.log");
			TS.ts.password = ADMIN.password;
			ctx.tokens.add(ADMIN.password);
		} catch (err) {
			setupErrors.TS = String(err?.message ?? err);
		}
	}
	const needed = [...new Set(SELECTED.flatMap((id) => [PAIR_OF[id], ...(EXTRA_PAIRS[id] ?? [])]))];
	await Promise.all(needed.map((name) => setUpPair(PAIRS[name])));
	const chains = {};
	for (const name of needed) chains[name] = Promise.resolve();
	for (const [id, title, pairName, fn] of CASES) {
		if (!SELECTED.includes(id)) continue;
		chains[pairName] = chains[pairName].then(() => runCase(id, title, pairName, fn));
	}
	await Promise.all(Object.values(chains));
} finally {
	await stopEverything();
	const passed = results.filter((r) => r.pass).length;
	const failed = RUN_PLANNED - passed;
	const ordered = CASES.filter(([id]) => SELECTED.includes(id)).map(([id, title, pairName]) => results.find((r) => r.id === id) ?? { id, title, pair: pairName, pass: false, entries: [{ size: null, pass: false, reason: "did not run" }] });
	const targetServerAfter = fs.existsSync(TARGET_SERVER_DIR) ? folderListing() : [];
	const report = {
		generatedAt: new Date().toISOString(),
		selected: SELECTED,
		planned: PLANNED,
		passed,
		failed,
		durationMs: Date.now() - started,
		bridge: { branch: bridgeBranch },
		stacks: "one hub and one broker per pair, children of this script, on free ports; temporary homes; fake claude executables except C17 (the real claude); the target-server of C14 is ../target-server itself, run from its folder with TARGET_SKIP_UI_STALE_CHECK=1 and its databases, working directory and key in the temporary folder; C1's owner is a fake one on a free port",
		targetServerFolderUnchanged: JSON.stringify(targetServerBefore) === JSON.stringify(targetServerAfter),
		ignoredQaVariables: IGNORED,
		setupErrors,
		launches: invocationsOf(STATE).map((r) => ({ label: r.label, id: r.id, kind: r.kind })),
		transportRetries: TRANSPORT.retries,
		targetServerFolder: { entries: targetServerBefore.length, sha256Before: createHash("sha256").update(JSON.stringify(targetServerBefore)).digest("hex") },
		cases: ordered,
	};
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(report, null, 2))}\n`);
	fs.rmSync(ROOT, { recursive: true, force: true });
	// The screenshots stay in their folder; a folder nothing was written to (no browser case ran) is removed.
	if (fs.readdirSync(SHOTS).length === 0) fs.rmdirSync(SHOTS);
	process.stdout.write(`QA SUMMARY planned=${RUN_PLANNED} passed=${passed} failed=${failed}\n`);
	process.stdout.write(`target-server folder unchanged: ${report.targetServerFolderUnchanged}\n`);
	process.stdout.write(`duration: ${Math.round((Date.now() - started) / 1000)} s\n`);
	exitCode = failed === 0 ? 0 : 1;
}
process.exit(exitCode);

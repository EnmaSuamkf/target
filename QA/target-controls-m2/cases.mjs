#!/usr/bin/env node
/**
 * QA of "Target controls M2 1/1": the pause of a Target (docs/targets.md, "Pausing a Target"),
 * cases C1 to C14 of the milestone's context.
 *
 *   C1   Operation: a run in flight is listed, the state is pausing, one log entry, the process
 *        is alive; ten requests at once and one later: one paused:true, the same time; the
 *        refusals (draft, achieved, abandoned, archived, unknown) change nothing.
 *   C2   Next step: a running step finishes with its result and session; the next step does not
 *        run; the engine's turn is held (linked workflow and planner); a last step completes its
 *        workflow, its milestone is done and its wake is queued; a final failure fails it.
 *   C3   Judge and retries: a finished step's judge is held and does not run; a judge that
 *        rejects holds the retry; a retry waiting its interval is held and its timer does nothing;
 *        a retry after a timeout is held.
 *   C4   Pipelines: a running pipeline finishes; its on-success agent (with the pipeline's report)
 *        and the next pipeline are held; a retry and an on-failure agent are held; no extra run.
 *   C5   Recovery: a step that fails for good holds its recovery without a recovery run; a recovery
 *        in flight finishes and the relaunch does not run.
 *   C6   Chained starts and controls: a Start of a linked workflow stores its ticks and runs
 *        nothing; an approval; a Resume; ▶ answers 409 target_paused; a scheduled run that comes due.
 *   C7   Queue: two workflows share a folder; the run queued on the broker does not start when the
 *        first one ends; the state goes from pausing to paused.
 *   C8   Wakes: milestone done, milestone failed and an operator note queue in order; an edit and a
 *        planner resume deliver none; the planner's step in flight finishes and keeps its result.
 *   C9   Restart: the hub is killed with work held and in flight; after the boot the held list is
 *        the same, nothing runs and the workflows are not paused; the result comes after the boot;
 *        a second restart changes nothing.
 *   C10  Quota: a launch that waits for quota keeps its wait; the pause does not launch it when the
 *        usage falls, nor on Recheck now.
 *   C11  Isolation: another Target and a workflow of no Target run to the end; a workflow linked
 *        during the pause does not run; the changes of P7 are refused and change nothing.
 *   C12  Independent gates: a planner-only pause, a workflow paused by hand and a manual review
 *        stay as they were and are not held by the Target; the planner-only pause can change.
 *   C13  Report: target.snapshot has exactly the documented keys; planner_paused false before and
 *        true after the pause; no new event kind.
 *   C14  (browser) The page of a paused Target at 390 px and 1440 px: Paused, the queued note, no
 *        Start, Pause or Resume Target button; the planner's pause and resume work; a detail
 *        without `pause` works as before.
 *
 * WHAT IT RUNS. Only its own processes, each a child of this script, on free ports that are never
 * 8890, 8893, 8993 or 8994, in temporary homes under one `mkdtemp` folder of the system's temporary
 * folder (never inside HOME). The pairs (a hub and a broker each, from QA/target-controls-m1/lib):
 *
 *   A  C1, C2, C6, C8, C11, C12        B  C3 (judges, interval retries)      C  C4, C5 (pipelines, recovery)
 *   D  C7 (the queue)                  E  C10 (usage simulated over the threshold)
 *   F  C13, then C9 (the hub is killed and started again)                 G  C14 (browser)
 *   H  C3's timeout retry, a pair of its own with short time limits (started by C3)
 *   K  C9's timed-out retry, a pair of its own with short time limits (its hub is restarted too)
 *
 * Launches are counted from what the fake `claude` recorded (lib/fakes.mjs), pipelines from the
 * lines they wrote, reports from the captured events. The operator's hub (8893), broker (8890) and
 * homes are never read or called. The QA_* variables of a pipeline are ignored: this script always
 * runs on its own stack.
 *
 * Output: `PASS <id> <title>` / `FAIL <id> <title>: <reason>` per case (C14 per size: `PASS C14 390x844
 * …`), then `QA SUMMARY planned=14 passed=<n> failed=<n>`. QA/target-controls-m2/results.json holds
 * every case, without tokens. Exit 0 only when every case passed.
 *
 *   node QA/target-controls-m2/cases.mjs                 # C1–C14
 *   node QA/target-controls-m2/cases.mjs --cases C1,C5   # only those
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { makeBrowser, FREE_BROWSER } from "../target-controls-m1/lib/browser.mjs";
import { BRIDGE_DIR, Capture, FORBIDDEN_PORTS, HUB_DIR, Pair } from "../target-controls-m1/lib/stack.mjs";
import { invocationsOf, stopFakes, writeFakes } from "./lib/fakes.mjs";
import { signIn } from "./lib/api.mjs";
import { CaseFailure, init, redact, S, short } from "./lib/framework.mjs";
import * as core from "./lib/cases-core.mjs";
import * as browserCases from "./lib/cases-browser.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "results.json");

const CASES = [
	["C1", "Operation: a run in flight is listed and the state is pausing; one log entry; ten at once, one true; the refusals change nothing", "A", core.c1],
	["C2", "Next step: a running step finishes and keeps its result; the next step and the turn are held; a last step completes its milestone; a final failure fails", "A", core.c2],
	["C3", "Judge and retries: a held judge does not run; a rejected judge holds its retry with the reason; a waiting retry and a timed-out retry are held once", "B", core.c3],
	["C4", "Pipelines: a running pipeline finishes; its on-success agent and the next pipeline are held; a retry and an on-failure agent are held; no extra run", "C", core.c4],
	["C5", "Recovery: a step that fails for good holds its recovery without a run; a recovery in flight finishes and its relaunch does not run", "C", core.c5],
	["C6", "Chained starts and controls: a Start stores its ticks and runs nothing; an approval; a Resume; ▶ 409; a scheduled run that comes due", "A", core.c6],
	["C7", "Queue: a run queued on the broker in a shared folder does not start when the first run ends; pausing becomes paused", "D", core.c7],
	["C8", "Wakes: milestone done, milestone failed and an operator note queue in order; an edit and a planner resume deliver none; the planner's step keeps its result", "A", core.c8],
	["C9", "Restart: the held list is the same after a kill, nothing runs, the in-flight result is stored, and a second restart changes nothing", "F", core.c9],
	["C10", "Quota: a launch that waits for quota keeps its wait; nothing runs when the usage falls and on Recheck now", "E", core.c10],
	["C11", "Isolation: another Target and a workflow of no Target run to the end; a late link does not run; P7 changes are refused and change nothing", "A", core.c11],
	["C12", "Independent gates: a planner-only pause, a paused workflow and a manual review stay as they were and are not held by the Target", "A", core.c12],
	["C13", "Report: target.snapshot has exactly the documented keys; planner_paused false before and true after; no new event kind", "F", core.c13],
	["C14", "(browser) The page of a paused Target at 390 and 1440 px: Paused, the queued note, no Start, Pause or Resume button; the planner's pause works; a detail without pause works", "G", browserCases.c14],
];
const PAIR_OF = Object.fromEntries(CASES.map(([id, , pair]) => [id, pair]));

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

// The QA variables a pipeline sets point at its own stack. This script ignores them: it always runs
// on its own hub and broker, never on another one.
const IGNORED = ["QA_BASE_URL", "QA_HOME", "QA_HUB_CONFIG"].filter((key) => process.env[key]);
if (IGNORED.length > 0) process.stdout.write(`QA variables set in the environment and ignored (this script runs on its own stack): ${IGNORED.join(", ")}\n`);

const REAL_HOME = fs.realpathSync(os.homedir());
const TMP_PARENT = fs.realpathSync(os.tmpdir());
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
if (inside(TMP_PARENT, REAL_HOME)) refuse(`the system temp dir (${TMP_PARENT}) is inside HOME: set TMPDIR to a folder outside it`);
if (!fs.existsSync(path.join(HUB_DIR, "daemon.ts"))) refuse(`no hub at ${HUB_DIR}`);
if (!fs.existsSync(path.join(BRIDGE_DIR, "broker", "daemon.ts"))) refuse(`no broker at ${BRIDGE_DIR}`);
if (!fs.existsSync(path.join(HUB_DIR, "ui", "dist", "index.html"))) refuse("hub/ui/dist is not built: run npm run build in hub/ui");
if (!fs.existsSync(FREE_BROWSER) && SELECTED.some((id) => PAIR_OF[id] === "G")) refuse(`no free-browser at ${FREE_BROWSER}`);
let bridgeBranch = "?";
try {
	bridgeBranch = execFileSync("git", ["-C", BRIDGE_DIR, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
} catch {
	refuse("cannot read the vendored broker's branch");
}

const ROOT = fs.mkdtempSync(path.join(TMP_PARENT, "QA-target-controls-m2-"));
const BIN = path.join(ROOT, "bin");
const STATE = path.join(ROOT, "fake-state");
const WORK = path.join(ROOT, "work");
const LOGS = path.join(ROOT, "logs");
for (const dir of [BIN, STATE, WORK, LOGS, path.join(ROOT, "home"), path.join(ROOT, "claude-config"), path.join(ROOT, "codex-home")]) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
writeFakes(BIN);

const ctx = { root: ROOT, bin: BIN, state: STATE, logs: LOGS, used: new Set(FORBIDDEN_PORTS), tokens: new Set(), delayMs: 12_000 };
const capture = new Capture(ctx.used);
const PAIRS = {
	A: new Pair("A", ctx),
	B: new Pair("B", ctx),
	C: new Pair("C", ctx),
	D: new Pair("D", ctx),
	E: new Pair("E", ctx, { utilization: 95 }),
	F: new Pair("F", ctx),
	G: new Pair("G", ctx),
};
const REPORT_TOKEN = "qa-tc-m2-report-token";
ctx.tokens.add(REPORT_TOKEN);
const SHOTS = fs.mkdtempSync(path.join(TMP_PARENT, "QA-target-controls-m2-shots-"));
process.stdout.write(`screenshots: ${SHOTS}\n`);
const browser = makeBrowser();
init({ state: STATE, bin: BIN, work: WORK, tokens: ctx.tokens, ctx, capture });
S.browser = browser;
S.shots = SHOTS;

// A signal stops only this run's processes (by PID) and removes its folder.
process.on("SIGINT", () => {
	stopFakes(STATE, BIN);
	for (const pair of Object.values(PAIRS)) for (const which of ["hub", "broker"]) pair.children[which]?.kill("SIGKILL");
	browser.close();
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.exit(130);
});

const results = [];

/** The last lines of one of the run's logs, redacted. */
function tailOf(name, lines = 25) {
	try {
		return redact(fs.readFileSync(path.join(LOGS, name), "utf8").split("\n").slice(-lines).join("\n"));
	} catch {
		return "";
	}
}
const setupErrors = {};

async function setUpPair(pair) {
	try {
		if (pair.name === "F") {
			await capture.start();
			pair.reportEnv = {
				TARGET_REPORT_URL: `${capture.url}/ingest`,
				TARGET_REPORT_TOKEN: REPORT_TOKEN,
				TARGET_REPORT_INTERVAL_MS: "1000",
				TARGET_REPORT_INCLUDE_CONVERSATIONS: "off",
			};
			ctx.tokens.add(REPORT_TOKEN);
		}
		await pair.setUp();
		await pair.up();
		if (pair.name === "C" || pair.name === "F" || pair.name === "G") {
			pair.password = `QA-TC-m2-pass-${Math.random().toString(36).slice(2)}`;
			ctx.tokens.add(pair.password);
			const cookie = await signIn(pair, pair.password);
			if (pair.name === "C" || pair.name === "F") pair.cookie = cookie;
		}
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
	} else if (id !== "C14") {
		try {
			await fn(c, PAIRS[pairName]);
			c.record(null, true, null);
		} catch (err) {
			c.record(null, false, err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`);
		}
	} else {
		try {
			await fn(c, PAIRS[pairName]);
		} catch (err) {
			c.record(c.size, false, err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`);
		} finally {
			browser.close();
		}
	}
	const pass = c.entries.length > 0 && c.entries.every((e) => e.pass);
	// A failing case keeps the end of every pair's logs (the hub's and the broker's), without tokens.
	const logTail = pass ? undefined : Object.fromEntries(fs.readdirSync(LOGS).filter((f) => f.endsWith(".log")).map((f) => [f, tailOf(f)]));
	results.push({ id, title, pair: pairName, pass, durationMs: Date.now() - t0, entries: c.entries, details: c.details, ...(logTail ? { logTail } : {}) });
}

let exitCode = 1;
const started = Date.now();
try {
	// The pairs the selected cases need (C3 starts its own timeout pair, H, inside its case).
	const needed = [...new Set(SELECTED.map((id) => PAIR_OF[id]))];
	await Promise.all(needed.map((name) => setUpPair(PAIRS[name])));
	const chains = {};
	for (const name of needed) chains[name] = Promise.resolve();
	for (const [id, title, pairName, fn] of CASES) {
		if (!SELECTED.includes(id)) continue;
		chains[pairName] = chains[pairName].then(() => runCase(id, title, pairName, fn));
	}
	await Promise.all(Object.values(chains));
} finally {
	// Our own processes only, by their PIDs; the browser window; then the folder.
	stopFakes(STATE, BIN);
	for (const pair of Object.values(PAIRS)) await pair.stopAll();
	capture.stop();
	try {
		execFileSync(FREE_BROWSER, ["raw", "close"], { env: { ...process.env, FREE_BROWSER_SESSION: "qa-target-controls", AGENT_BROWSER_ARGS: "--no-sandbox" }, stdio: "ignore", timeout: 20_000 });
	} catch {
		// no window open
	}
	browser.close();
	const passed = results.filter((r) => r.pass).length;
	const failed = PLANNED - passed;
	const ordered = CASES.filter(([id]) => SELECTED.includes(id)).map(([id, title, pairName]) => results.find((r) => r.id === id) ?? { id, title, pair: pairName, pass: false, entries: [{ size: null, pass: false, reason: "did not run" }] });
	const report = {
		generatedAt: new Date().toISOString(),
		selected: SELECTED,
		planned: PLANNED,
		passed,
		failed,
		durationMs: Date.now() - started,
		bridge: { branch: bridgeBranch },
		stacks: "one hub and one broker per pair, children of this script, on free ports; temporary homes; fake claude executables; quota simulated",
		ignoredQaVariables: IGNORED,
		setupErrors,
		launches: invocationsOf(STATE).map((r) => ({ label: r.label, id: r.id, kind: r.kind })),
		cases: ordered,
	};
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(report, null, 2))}\n`);
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.stdout.write(`QA SUMMARY planned=${PLANNED} passed=${passed} failed=${failed}\n`);
	exitCode = failed === 0 ? 0 : 1;
}
process.exit(exitCode);

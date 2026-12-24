#!/usr/bin/env node
/**
 * QA of "Target controls M1 1/1": Start Target (hub/target-start.ts, the
 * Target's detail button, the stored launch states), cases C1 to C14.
 *
 *   C1   Start: a draft Target whose planner has the context and three steps, one
 *        unticked: started, the Target active, the context and the two ticked steps
 *        run once each, in order, in one conversation; the unticked one never runs.
 *   C2   Double: ten requests at once and two more later: one launch, one started:true.
 *   C3   Races: with the planner's own Start, with PATCH to active, with a wake
 *        pending: one launch of the initial work each time, the wake after it.
 *   C4   Prerequisites: every reason of the start state, one by one: 409 with the
 *        reason and a message, the same in the detail, nothing changed; after the
 *        fix Start works. Achieved, abandoned and unknown Targets too.
 *   C5   Refused: a stopped broker, and a broker that answers an error: 502, the
 *        Target draft, the planner as it was, state failed (also after a hub
 *        restart); the broker back: Start runs everything once. And the broker lost
 *        between the context and the first real step: only what never ran runs.
 *   C6   Unconfirmed: the broker answers after the time limit. (a) the run reports
 *        in: followed, one run, Target active. (b) Start again while the old run is
 *        queued: it is cancelled and one runs. (c) Start again with the broker gone:
 *        nothing launched, still unconfirmed.
 *   C7   Restart: the hub is killed during a launch, before and after the broker took
 *        it: after the boot the state is clear, nothing runs twice, Start finishes it.
 *   C8   Quota: over the threshold the Target is active, the planner in quota_wait and
 *        Start is not offered; when the usage falls the planner runs once.
 *   C9   Unchanged: PATCH to active starts nothing; Start then works; a running planner
 *        is only joined by activation; milestone done, operator note, planner pause
 *        and resume work as before; another Target and its workflows are untouched.
 *   C10  Report: a fake target-server captures the events: target.snapshot has exactly
 *        the keys of docs/targets.md, the status goes draft to active, planner_paused
 *        does not move.
 *   C11  (browser) Ready: the button is there; a double click sends one request; the
 *        page shows the Target active and its planner running, without a reload, and
 *        the button is gone. At 390 px and 1440 px.
 *   C12  (browser) Blocked: the disabled button and its visible message for each kind of
 *        blocker; the /target hint without a planner; no button for achieved,
 *        abandoned and started Targets. At 390 px and 1440 px.
 *   C13  (browser) Failed and unconfirmed: the alert, also after a reload; Start works
 *        from there and the alert goes away. At 390 px and 1440 px.
 *   C14  (browser) Permission and older hub: each missing permission disables the
 *        button and is named; a detail without `start` works as before. At 390 px and
 *        1440 px.
 *
 * WHAT IT RUNS. Only its own processes, each a child of this script, on free ports
 * that are never 8890, 8893, 8993 or 8994, with temporary homes under one `mkdtemp`
 * folder of the system's temporary folder (never inside HOME):
 *
 *   pair A  hub + broker: C1, C2, C3, C4, C9
 *   pair B  hub + broker: C5
 *   pair C  hub + broker: C6 (the broker answers its dispatches late, or not at all)
 *   pair D  hub + broker: C7 (the hub is killed and started again)
 *   pair E  hub + broker: C8 (claude's usage simulated over the threshold)
 *   pair F  hub + broker + a fake target-server: C10
 *   pair G  hub + broker serving hub/ui/dist: C11 to C14, one browser window
 *
 * The broker of each pair is `node --import <preload> broker/daemon.ts` in the
 * vendored bridge (a read-only use of it): the preload answers a dispatch as the
 * pair's mode file says (normal, error, hold, delay), so the hub's time limit and a
 * stopped or failing broker can be reproduced without a real provider. The agents
 * are fake `claude` executables first in PATH: they record each run (the workdir,
 * the arguments with the prompt replaced, the conversation) and do only what the
 * `[[QA-FAKE …]]` directive of their prompt says. Launches are counted from those
 * records, never from what the hub says. Quota readings are the simulation file of
 * each temporary home (docs/quota.md). No account, provider or real CLI is read.
 *
 * Data: every workflow, target and template is named `QA-TC-…`. Everything lives in
 * the temporary folder, deleted at the end.
 *
 * Stopping: the script stops ONLY the processes it started, by their PIDs (hubs and
 * brokers, the fake CLIs by the PIDs they recorded), also on a failure or a signal,
 * and closes its own browser window. The operator's hub (8893), broker (8890) and
 * homes are never read or called.
 *
 * Output: `PASS <id> <title>` / `FAIL <id> <title>: <reason>` per case (C11 to C14
 * per size: `PASS C11 390x844 …`), then `QA SUMMARY planned=14 passed=<n>
 * failed=<n>`. QA/target-controls-m1/results.json holds every check, without tokens.
 * Exit 0 only when every case passed; 2 when it refuses to run.
 *
 *   node QA/target-controls-m1/cases.mjs                 # C1–C14
 *   node QA/target-controls-m1/cases.mjs --cases C1,C5   # only those
 *
 * Plain Node >= 24, built-ins only. About 6 to 9 minutes (the cases run side by side;
 * C6 waits for its time limit three times, C7 restarts a hub, C11 to C14 drive the
 * browser at two sizes).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { FREE_BROWSER, makeBrowser, PRELUDE } from "./lib/browser.mjs";
import { BRIDGE_DIR, Capture, FORBIDDEN_PORTS, HUB_DIR, invocations, Pair, sleep, stopFakes, waitFor, writeFakes } from "./lib/stack.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "results.json");
const RUN_BUDGET_MS = 9 * 60_000 + 30_000;
const CASE_BUDGET_MS = 6 * 60_000;
const SIZES = [
	{ w: 390, h: 844 },
	{ w: 1440, h: 900 },
];

const CASES = [
	["C1", "Start: a draft Target with the context and three steps, one unticked: started, active, the ticked steps once each in order, one conversation", "A"],
	["C2", "Double: ten requests at once and two later: one launch, one started:true, the rest false", "A"],
	["C3", "Races: with the planner's own Start, with PATCH to active, with a wake pending: one launch each time, the wake after it", "A"],
	["C4", "Prerequisites: every reason of the start state: 409 with the reason and a message, the same in the detail, nothing changed; after the fix Start works", "A"],
	["C5", "Refused: a stopped broker and a broker answering an error: 502, draft, the planner as it was, failed after a restart; the broker back: everything once", "B"],
	["C6", "Unconfirmed: a late answer followed; a queued run cancelled by a new Start; an unreachable broker launches nothing", "C"],
	["C7", "Restart: the hub killed during a launch, before and after the broker took it: clear after the boot, nothing twice, finished by Start", "D"],
	["C8", "Quota: over the threshold the Target is active, the planner in quota_wait and Start not offered; when usage falls it runs once", "E"],
	["C9", "Unchanged: PATCH to active starts nothing; Start works after; milestone, note, pause and resume as before; another Target untouched", "A"],
	["C10", "Report: target.snapshot has exactly the documented keys, draft to active, planner_paused does not move", "F"],
	["C11", "(browser) Ready: the button, one request on a double click, active and the planner running without a reload, then gone", "G"],
	["C12", "(browser) Blocked: the disabled button and its message for each blocker, the /target hint once, no button when the start does not apply", "G"],
	["C13", "(browser) Failed and unconfirmed: the alert, also after a reload; Start works from there and the alert goes away", "G"],
	["C14", "(browser) Permission and older hub: each missing permission disables the button and is named; a detail without start works as before", "G"],
];
const PAIR_OF = Object.fromEntries(CASES.map(([id, , pair]) => [id, pair]));

// --------------------------------------------------------------------------------
// Guards, the case selection, the temporary folder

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

// The QA variables a pipeline may set point at its own stack: this script never uses them, and never the live ports.
for (const key of ["QA_BASE_URL", "QA_HOME", "QA_HUB_CONFIG"]) {
	const value = process.env[key];
	if (!value) continue;
	const port = /:(\d+)/.exec(value)?.[1];
	if (port && FORBIDDEN_PORTS.has(Number(port))) refuse(`${key} names the port ${port}: the live hub (8893), broker (8890) and the next steps' stacks are never used`);
}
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

const ROOT = fs.mkdtempSync(path.join(TMP_PARENT, "QA-target-controls-"));
const BIN = path.join(ROOT, "bin");
const STATE = path.join(ROOT, "fake-state");
const WORK = path.join(ROOT, "work");
const LOGS = path.join(ROOT, "logs");
for (const dir of [BIN, STATE, WORK, LOGS, path.join(ROOT, "home"), path.join(ROOT, "claude-config"), path.join(ROOT, "codex-home")]) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
writeFakes(BIN, STATE);

const runDeadline = Date.now() + RUN_BUDGET_MS;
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
const REPORT_TOKEN = "qa-tc-report-token";
// The screenshots of C11 to C14 (one per case and size), kept outside the run's folder for the QA report.
const SHOTS = process.env.QA_SHOTS_DIR ? path.resolve(process.env.QA_SHOTS_DIR) : fs.mkdtempSync(path.join(TMP_PARENT, "QA-target-controls-shots-"));
fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 });
process.stdout.write(`screenshots: ${SHOTS}\n`);
ctx.tokens.add(REPORT_TOKEN);

// A signal stops only this run's processes (by PID) and removes its folder.
process.on("SIGINT", () => {
	stopFakes(STATE, BIN);
	for (const pair of Object.values(PAIRS)) {
		for (const which of ["hub", "broker"]) pair.children[which]?.kill("SIGKILL");
	}
	browser.close();
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.exit(130);
});

/** Replaces every token and password of the run in a text, before it is printed or written. */
function redact(text) {
	let out = String(text);
	for (const token of ctx.tokens) if (token) out = out.split(token).join("<redacted>");
	return out.replace(/token=[A-Za-z0-9._~-]+/g, "token=<redacted>").replace(/Bearer\s+\S+/gi, "Bearer <redacted>");
}
const short = (value, max = 240) => redact(JSON.stringify(value)).slice(0, max);

// --------------------------------------------------------------------------------
// Case helpers

class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}
const eqJson = (actual, expected, message) => check(JSON.stringify(actual) === JSON.stringify(expected), `${message}: expected ${short(expected)}, got ${short(actual)}`);

let seq = 0;

/** A workflow of the pair, with its own workdir (named for the fake's records) unless one is given. */
async function workflow(c, pair, label, { workdir, body } = {}) {
	const dir = workdir ?? path.join(WORK, `${c.id.toLowerCase()}-${label}-${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const res = await pair.api("POST", "/api/workflows", { name: `QA-TC-${c.id}-${label}`, workdir: dir, runner: "claude", permissionMode: "auto", ...(body ?? {}) });
	check(res.status === 200 && res.json?.workflow?.id, `create workflow ${label}: HTTP ${res.status} ${short(res.json)}`);
	return { id: res.json.workflow.id, label: path.basename(dir), dir };
}

async function detailOf(pair, id) {
	const res = await pair.api("GET", `/api/workflows/${id}`);
	check(res.status === 200, `GET workflow ${id}: HTTP ${res.status}`);
	return { workflow: res.json.workflow, steps: res.json.steps ?? [] };
}

/**
 * A planner: a workflow with the conversation context (when given) and the steps.
 * A step is a text, or { text, selected: false } to leave it unticked.
 */
async function planner(c, pair, label, specs, { context = null, workdir } = {}) {
	const wf = await workflow(c, pair, label, { workdir });
	if (context !== null) {
		const res = await pair.api("PATCH", `/api/workflows/${wf.id}/context`, { conversationContext: context });
		check(res.status === 200, `set the context of ${label}: HTTP ${res.status}`);
	}
	const steps = [];
	for (const spec of specs) {
		const s = typeof spec === "string" ? { text: spec } : spec;
		const res = await pair.api("POST", `/api/workflows/${wf.id}/steps`, { description: s.text, useSubagent: false, maxRetries: 0, recoverOnFailure: false });
		check(res.status === 200 && res.json?.step?.id, `add a step to ${label}: HTTP ${res.status} ${short(res.json)}`);
		steps.push({ id: res.json.step.id, text: s.text, selected: s.selected !== false });
	}
	if (steps.some((s) => !s.selected)) {
		const ticked = steps.filter((s) => s.selected).map((s) => s.id);
		const res = await pair.api("PUT", `/api/workflows/${wf.id}/selection`, { stepIds: ticked });
		check(res.status === 200, `set the ticks of ${label}: HTTP ${res.status} ${short(res.json)}`);
	}
	return { ...wf, steps };
}

async function targetOf(c, pair, name, { status, planner: plannerId, goal } = {}) {
	const res = await pair.api("POST", "/api/targets", { name: `QA-TC-${c.id}-${name}`, ...(status ? { status } : {}), ...(goal ? { goal } : {}) });
	check(res.status === 201 && res.json?.target?.id, `create target ${name}: HTTP ${res.status} ${short(res.json)}`);
	const id = res.json.target.id;
	if (plannerId) {
		const link = await pair.api("PUT", `/api/targets/${id}/planner`, { workflowId: plannerId });
		check(link.status === 200, `link the planner of ${name}: HTTP ${link.status} ${short(link.json)}`);
	}
	return id;
}

async function targetDetail(pair, id) {
	const res = await pair.api("GET", `/api/targets/${id}`);
	check(res.status === 200, `GET target ${id}: HTTP ${res.status}`);
	return res.json.target;
}

async function startTarget(pair, id) {
	return pair.api("POST", `/api/targets/${id}/start`);
}

/** The task runs the fake recorded for a workdir (its label), oldest first. */
const runsOf = (label) => invocations(STATE).filter((r) => r.label === label && r.kind === "task");
const runsOfId = (id) => invocations(STATE).filter((r) => r.id === id && r.kind === "task");
const judgesOf = (label) => invocations(STATE).filter((r) => r.label === label && r.kind === "judge");

/** Waits until the steps are done; a failed step fails the case at once. */
async function waitDone(pair, wfId, stepIds, what, timeoutMs = 90_000) {
	const until = Date.now() + timeoutMs;
	for (;;) {
		const { steps } = await detailOf(pair, wfId);
		const mine = steps.filter((s) => stepIds.includes(s.id));
		const failed = mine.find((s) => s.status === "failed");
		if (failed) throw new CaseFailure(`${what}: step ${failed.description.slice(0, 60)} failed: ${redact(failed.error ?? "")}`);
		if (mine.length === stepIds.length && mine.every((s) => s.status === "done")) return mine;
		if (Date.now() >= until) throw new CaseFailure(`timed out waiting: ${what}`);
		await sleep(300);
	}
}

/** Sets the broker's behaviour and removes the dispatch marks of the previous one. */
const setMode = (pair, mode) => pair.setMode(mode);

// --------------------------------------------------------------------------------
// C1 to C4

async function c1(c, pair) {
	const p = await planner(c, pair, "c1", ["[[QA-FAKE id=c1-s1]] plan the first milestone", { text: "[[QA-FAKE id=c1-skip]] left unticked", selected: false }, "[[QA-FAKE id=c1-s3]] launch the second step"], { context: "[[QA-FAKE id=c1-ctx]] The charter of the QA target." });
	const t = await targetOf(c, pair, "C1 target", { planner: p.id });
	const res = await startTarget(pair, t);
	check(res.status === 200, `Start: HTTP ${res.status} ${short(res.json)}`);
	eqJson([res.json.started, res.json.activated], [true, true], "started and activated");
	check(res.json.target.status === "active", `the Target is ${res.json.target.status}`);
	const ticked = p.steps.filter((s) => s.selected);
	await waitDone(pair, p.id, ticked.map((s) => s.id), "the ticked steps finish");
	const runs = runsOf(p.label);
	eqJson(runs.map((r) => r.id), ["c1-ctx", "c1-s1", "c1-s3"], "the context and the two ticked steps, once each, in order");
	check(runs[0].resume === null, "the context starts the conversation");
	check(runs[1].resume === runs[0].session && runs[2].resume === runs[0].session, `one conversation: resumed ${short([runs[1].resume, runs[2].resume])} of ${runs[0].session}`);
	const skipped = (await detailOf(pair, p.id)).steps.find((s) => s.description.includes("left unticked"));
	eqJson([skipped.status, skipped.selected], ["pending", false], "the unticked step never runs and stays unticked");
	check(!runsOfId("c1-skip").length, "the fake recorded no run of the unticked step");
	const log = (await targetDetail(pair, t)).log.filter((e) => e.kind === "wake" && e.message.startsWith("Target started"));
	eqJson(log.length, 1, "one log entry for the Start");
	c.details.runs = runs.map((r) => ({ id: r.id, resume: r.resume !== null }));
}

async function c2(c, pair) {
	const p = await planner(c, pair, "c2", ["[[QA-FAKE id=c2-s1]] work"], { context: "[[QA-FAKE id=c2-ctx]] charter" });
	const t = await targetOf(c, pair, "C2 target", { planner: p.id });
	const burst = await Promise.all(Array.from({ length: 10 }, () => startTarget(pair, t)));
	for (const r of burst) check(r.status === 200, `a request of the burst: HTTP ${r.status} ${short(r.json)}`);
	eqJson(burst.filter((r) => r.json.started === true).length, 1, "one started:true among the ten");
	eqJson(burst.filter((r) => r.json.activated === true).length, 1, "one activation among the ten");
	eqJson(burst.filter((r) => r.json.started === false && r.json.activated === false).length, 9, "the other nine answer false");
	const later = [await startTarget(pair, t), await startTarget(pair, t)];
	for (const r of later) eqJson([r.status, r.json.started, r.json.activated], [200, false, false], "a later request launches nothing");
	await waitFor("the context run is recorded", () => runsOfId("c2-ctx").length >= 1, 60_000);
	eqJson(runsOfId("c2-ctx").length, 1, "the context was launched once, in all");
}

async function c3(c, pair) {
	// (i) the planner's own Start races the Target's.
	{
		const p = await planner(c, pair, "c3a", ["[[QA-FAKE id=c3a-s1]] work"], { context: "[[QA-FAKE id=c3a-ctx]] charter" });
		const t = await targetOf(c, pair, "C3a target", { planner: p.id });
		const ticked = p.steps.map((s) => s.id);
		const [target, page] = await Promise.all([startTarget(pair, t), pair.api("POST", `/api/workflows/${p.id}/start`, { stepIds: ticked })]);
		check(target.status === 200, `Start Target: HTTP ${target.status} ${short(target.json)}`);
		check(page.status === 200, `the planner's Start: HTTP ${page.status} ${short(page.json)}`);
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
		eqJson(runsOfId("c3a-ctx").length, 1, "the context launched once with both Starts");
	}
	// (ii) Start Target races PATCH to active.
	{
		const p = await planner(c, pair, "c3b", ["[[QA-FAKE id=c3b-s1]] work"], { context: "[[QA-FAKE id=c3b-ctx]] charter" });
		const t = await targetOf(c, pair, "C3b target", { planner: p.id });
		const [start, patch] = await Promise.all([startTarget(pair, t), pair.api("PATCH", `/api/targets/${t}`, { status: "active" })]);
		check(start.status === 200 && patch.status === 200, `answers: start ${start.status}, patch ${patch.status}`);
		check((await targetDetail(pair, t)).status === "active", "the Target is active");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
		eqJson(runsOfId("c3b-ctx").length, 1, "the context launched once with PATCH to active");
	}
	// (iii) a wake is pending: the Target is draft, its planner is paused and the note queued.
	{
		const p = await planner(c, pair, "c3c", ["[[QA-FAKE id=c3c-s1]] first work"], { context: "[[QA-FAKE id=c3c-ctx]] charter" });
		const t = await targetOf(c, pair, "C3c target", { status: "active", planner: p.id });
		check((await pair.api("POST", `/api/targets/${t}/planner/pause`)).status === 200, "pause the planner");
		const note = await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "Please check the plan first." });
		check(note.status === 201, `the note: HTTP ${note.status}`);
		eqJson((await targetDetail(pair, t)).queuedWakes.length, 1, "one wake queued while the planner is paused");
		check((await pair.api("PATCH", `/api/targets/${t}`, { status: "draft" })).status === 200, "the Target back to draft");
		check((await pair.api("POST", `/api/targets/${t}/planner/resume`)).status === 200, "resume the planner (the wake waits: the Target is draft)");
		eqJson((await targetDetail(pair, t)).queuedWakes.length, 1, "the wake still waits");
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json.started, res.json.activated], [200, true, true], "Start with the wake pending");
		const wakeStep = await waitFor("the wake step appears", async () => (await detailOf(pair, p.id)).steps.find((s) => s.description.startsWith("Wake: operator note")) ?? null, 30_000);
		await waitDone(pair, p.id, [...p.steps.map((s) => s.id), wakeStep.id], "the initial work and the wake finish");
		const order = runsOf(p.label).map((r) => r.id);
		check(order[0] === "c3c-ctx" && order[1] === "c3c-s1" && order.length === 3, `the initial work first, then the wake: ${short(order)}`);
		check(order.slice(2).length === 1, "the wake ran once");
	}
}

/** Every reason of the start state, built on the server, with the fix that lets Start run. */
async function blockedScenarios(c, pair) {
	const k = c.id.toLowerCase();
	const scenarios = [];
	// target_archived
	{
		const p = await planner(c, pair, `${k}-archived`, [`[[QA-FAKE id=${k}-archived-s1]] work`]);
		const t = await targetOf(c, pair, "C4 archived", { planner: p.id });
		check((await pair.api("PATCH", `/api/targets/${t}`, { archived: true })).status === 200, "archive the target");
		scenarios.push({ reason: "target_archived", target: t, planner: p.id, fix: () => pair.api("PATCH", `/api/targets/${t}`, { archived: false }) });
	}
	// no_planner
	{
		const p = await planner(c, pair, `${k}-noplanner`, [`[[QA-FAKE id=${k}-noplanner-s1]] work`]);
		const t = await targetOf(c, pair, "C4 no planner");
		scenarios.push({ reason: "no_planner", target: t, planner: null, fix: () => pair.api("PUT", `/api/targets/${t}/planner`, { workflowId: p.id }) });
	}
	// planner_archived: linked, run to completion, archived
	{
		const p = await planner(c, pair, `${k}-archivedplanner`, [`[[QA-FAKE id=${k}-ap-s1]] work`]);
		const t = await targetOf(c, pair, "C4 planner archived", { planner: p.id });
		const ticked = p.steps.map((s) => s.id);
		check((await pair.api("POST", `/api/workflows/${p.id}/start`, { stepIds: ticked })).status === 200, "run the planner once");
		await waitDone(pair, p.id, ticked, "the planner finishes");
		check((await pair.api("POST", `/api/workflows/${p.id}/archive`)).status === 200, "archive the planner");
		scenarios.push({
			reason: "planner_archived",
			target: t,
			planner: p.id,
			fix: async () => {
				await pair.api("POST", `/api/workflows/${p.id}/unarchive`);
				await pair.api("POST", `/api/workflows/${p.id}/steps`, { description: `[[QA-FAKE id=${k}-ap-s2]] more`, useSubagent: false, maxRetries: 0, recoverOnFailure: false });
				return { status: 200 };
			},
		});
	}
	// planner_scheduled: the planner is an armed one-off schedule
	{
		const p = await planner(c, pair, `${k}-scheduled`, [`[[QA-FAKE id=${k}-sc-s1]] work`]);
		const t = await targetOf(c, pair, "C4 scheduled", { planner: p.id });
		const at = new Date(Date.now() + 24 * 3_600_000).toISOString().slice(0, 16);
		const set = await pair.api("PUT", `/api/workflows/${p.id}/schedule`, { spec: { kind: "once", at }, timezone: "UTC", includePrevious: false });
		check(set.status === 200, `schedule the planner: HTTP ${set.status} ${short(set.json)}`);
		scenarios.push({ reason: "planner_scheduled", target: t, planner: p.id, fix: () => pair.api("DELETE", `/api/workflows/${p.id}/schedule`) });
	}
	// planner_paused
	{
		const p = await planner(c, pair, `${k}-paused`, [`[[QA-FAKE id=${k}-paused-s1]] work`]);
		const t = await targetOf(c, pair, "C4 planner paused", { planner: p.id });
		check((await pair.api("POST", `/api/targets/${t}/planner/pause`)).status === 200, "pause the planner");
		scenarios.push({ reason: "planner_paused", target: t, planner: p.id, fix: () => pair.api("POST", `/api/targets/${t}/planner/resume`) });
	}
	// planner_workflow_paused: the planner's run held, then paused on its page
	{
		const p = await planner(c, pair, `${k}-wpaused`, [`[[QA-FAKE id=${k}-wp-s1 hold]] work`]);
		const t = await targetOf(c, pair, "C4 workflow paused", { planner: p.id });
		scenarios.push({
			reason: "planner_workflow_paused",
			target: t,
			planner: p.id,
			// The held run starts and is paused right before its own check, not while the other scenarios are built.
			prepare: async () => {
				check((await pair.api("POST", `/api/workflows/${p.id}/start`, { stepIds: p.steps.map((s) => s.id) })).status === 200, "start the planner's run");
				await waitFor("the planner's run is held", () => fs.existsSync(path.join(STATE, `held-${k}-wp-s1`)), 60_000);
				const pausing = await pair.api("POST", `/api/workflows/${p.id}/pause`, {});
				check(pausing.status === 200, `pause the planner workflow: HTTP ${pausing.status} ${short(pausing.json)} (status ${(await detailOf(pair, p.id)).workflow.status})`);
			},
			fix: async () => {
				const res = await pair.api("POST", `/api/workflows/${p.id}/resume`, {});
				return res;
			},
			cleanup: () => fs.writeFileSync(path.join(STATE, `release-${k}-wp-s1`), "1"),
		});
	}
	// planner_failed: the planner's one step fails; reopened, it runs
	{
		const p = await planner(c, pair, `${k}-failed`, [`[[QA-FAKE id=${k}-pf-s1 fail=1]] work`]);
		const t = await targetOf(c, pair, "C4 planner failed", { planner: p.id });
		const stepId = p.steps[0].id;
		check((await pair.api("POST", `/api/workflows/${p.id}/start`, { stepIds: [stepId] })).status === 200, "run the planner's step");
		await waitFor("the planner failed", async () => (await detailOf(pair, p.id)).workflow.status === "failed", 60_000).catch(async (err) => {
			const { workflow, steps } = await detailOf(pair, p.id);
			throw new CaseFailure(`${err.message}: the planner is ${workflow.status}, its steps ${short(steps.map((x) => [x.status, x.error ?? null]))}`);
		});
		scenarios.push({ reason: "planner_failed", target: t, planner: p.id, fix: () => pair.api("POST", `/api/workflows/${p.id}/steps/${stepId}/reopen`) });
	}
	// no_pending_work: only the context
	{
		const p = await planner(c, pair, `${k}-nowork`, [], { context: `[[QA-FAKE id=${k}-nw-ctx]] charter` });
		const t = await targetOf(c, pair, "C4 no work", { planner: p.id });
		scenarios.push({
			reason: "no_pending_work",
			target: t,
			planner: p.id,
			fix: () => pair.api("POST", `/api/workflows/${p.id}/steps`, { description: `[[QA-FAKE id=${k}-nw-s1]] work`, useSubagent: false, maxRetries: 0, recoverOnFailure: false }),
		});
	}
	// nothing_selected: the one step unticked
	{
		const p = await planner(c, pair, `${k}-unticked`, [{ text: `[[QA-FAKE id=${k}-ut-s1]] work`, selected: false }]);
		const t = await targetOf(c, pair, "C4 unticked", { planner: p.id });
		scenarios.push({ reason: "nothing_selected", target: t, planner: p.id, fix: () => pair.api("PUT", `/api/workflows/${p.id}/selection`, { stepIds: [p.steps[0].id] }) });
	}
	return scenarios;
}

async function c4(c, pair) {
	const scenarios = await blockedScenarios(c, pair);
	for (const sc of scenarios) {
		if (sc.prepare) await sc.prepare();
		const before = await snapshot(pair, sc.target, sc.planner);
		const res = await startTarget(pair, sc.target);
		const plannerNow = sc.planner ? (await detailOf(pair, sc.planner)).workflow.status : "none";
		eqJson([res.status, res.json?.error, res.json?.reason], [409, "target_start_blocked", sc.reason], `${sc.reason}: the Start answer (planner ${plannerNow})`);
		check(typeof res.json.message === "string" && res.json.message.length > 10, `${sc.reason}: a useful message`);
		const detail = await targetDetail(pair, sc.target);
		eqJson([detail.start?.state, detail.start?.reason, detail.start?.message], ["blocked", sc.reason, res.json.message], `${sc.reason}: the detail says the same`);
		eqJson(await snapshot(pair, sc.target, sc.planner), before, `${sc.reason}: nothing changed and nothing ran`);
		if (sc.cleanup) sc.cleanup();
		const fixed = await sc.fix();
		if (fixed && fixed.status !== undefined) check(fixed.status === 200, `${sc.reason}: the fix: HTTP ${fixed.status} ${short(fixed.json)}`);
		const after = await startTarget(pair, sc.target);
		check(after.status === 200, `${sc.reason}: after the fix Start works: HTTP ${after.status} ${short(after.json)}`);
	}
	// achieved, abandoned, unknown
	for (const status of ["achieved", "abandoned"]) {
		const t = await targetOf(c, pair, `C4 ${status}`, { status });
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.reason], [409, `target_${status}`], `${status}: refused`);
		check((await targetDetail(pair, t)).start === null, `${status}: the detail's start is null`);
	}
	const unknown = await pair.api("POST", "/api/targets/00000000-0000-4000-8000-000000000000/start");
	eqJson([unknown.status, unknown.json?.error], [404, "unknown_target"], "an unknown Target");
	c.details.reasons = scenarios.map((s) => s.reason);
}

/** What a refused Start must leave as it was: the Target, the planner's steps and ticks, its runs. */
async function snapshot(pair, targetId, plannerId, { withLog = true } = {}) {
	const t = await targetDetail(pair, targetId);
	const out = { status: t.status, plannerPaused: t.plannerPaused, queued: (t.queuedWakes ?? []).length };
	if (withLog) out.log = t.log.length;
	if (plannerId) {
		const { workflow, steps } = await detailOf(pair, plannerId);
		out.planner = { status: workflow.status, session: workflow.lastSessionId, steps: steps.map((s) => [s.status, s.selected]), archived: Boolean(workflow.archivedAt) };
		out.runs = invocations(STATE).filter((r) => r.kind === "task" && r.label === path.basename(workflow.workdir ?? "")).length;
	}
	return out;
}

// --------------------------------------------------------------------------------
// C5: refused launches

async function c5(c, pair) {
	// (a) the broker stopped
	{
		const p = await planner(c, pair, "c5a", ["[[QA-FAKE id=c5a-s1]] work"], { context: "[[QA-FAKE id=c5a-ctx]] charter" });
		const t = await targetOf(c, pair, "C5a target", { planner: p.id });
		const before = await snapshot(pair, t, p.id, { withLog: false });
		await pair.killBroker();
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.error], [502, "planner_launch_failed"], "the stopped broker refuses the launch");
		eqJson(await snapshot(pair, t, p.id, { withLog: false }), before, "the planner as it was, the Target draft");
		check((await targetDetail(pair, t)).log.some((e) => e.kind === "fail" && e.message.startsWith("Start refused")), "a fail entry names the refusal");
		const state = (await targetDetail(pair, t)).start;
		eqJson(state?.state, "failed", "state failed");
		check(state.message.includes("did not start") && state.at, `the cause and the time: ${short(state)}`);
		const at = state.at;
		await pair.restartHub();
		const afterRestart = (await targetDetail(pair, t)).start;
		eqJson([afterRestart?.state, afterRestart?.at], ["failed", at], "still failed after a hub restart");
		await pair.restartBroker();
		const res2 = await startTarget(pair, t);
		eqJson([res2.status, res2.json?.started, res2.json?.activated], [200, true, true], "the broker back: Start runs");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
		eqJson(runsOfId("c5a-ctx").length, 1, "the context ran once");
		eqJson(runsOfId("c5a-s1").length, 1, "the step ran once");
		check((await targetDetail(pair, t)).start === null, "the failure is cleared");
	}
	// (b) a broker answering an error
	{
		const p = await planner(c, pair, "c5b", ["[[QA-FAKE id=c5b-s1]] work"], { context: "[[QA-FAKE id=c5b-ctx]] charter" });
		const t = await targetOf(c, pair, "C5b target", { planner: p.id });
		const before = await snapshot(pair, t, p.id, { withLog: false });
		setMode(pair, "error");
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.error], [502, "planner_launch_failed"], "the broker's error refuses the launch");
		eqJson(await snapshot(pair, t, p.id, { withLog: false }), before, "the planner as it was");
		check(pair.marks("refused") >= 1, "the broker answered the dispatch with an error");
		eqJson((await targetDetail(pair, t)).start?.state, "failed", "state failed");
		setMode(pair, "normal");
		const res2 = await startTarget(pair, t);
		eqJson([res2.status, res2.json?.started], [200, true], "the broker back: Start runs everything");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
		eqJson(runsOfId("c5b-ctx").length + runsOfId("c5b-s1").length, 2, "each step ran once");
		check((await targetDetail(pair, t)).start === null, "the failure is cleared");
	}
	// (c) the broker lost between the context and the first real step
	{
		const p = await planner(c, pair, "c5c", ["[[QA-FAKE id=c5c-s1]] first real step"], { context: "[[QA-FAKE id=c5c-ctx hold]] charter" });
		const t = await targetOf(c, pair, "C5c target", { planner: p.id });
		setMode(pair, "normal");
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.started, res.json?.activated], [200, true, true], "the context is taken");
		await waitFor("the context is held by its run", () => fs.existsSync(path.join(STATE, "held-c5c-ctx")), 60_000);
		setMode(pair, "error");
		fs.writeFileSync(path.join(STATE, "release-c5c-ctx"), "1");
		await waitFor("the first real step is refused", async () => (await targetDetail(pair, t)).start?.state === "failed", 90_000);
		const detail = await targetDetail(pair, t);
		check(detail.status === "active", "the Target stays active");
		const stepS1 = (await detailOf(pair, p.id)).steps.find((s) => s.description.includes("first real step"));
		eqJson(stepS1.status, "pending", "the step the broker refused goes back to pending");
		setMode(pair, "normal");
		const retry = await startTarget(pair, t);
		eqJson([retry.status, retry.json?.started], [200, true], "the next Start runs what never ran");
		await waitDone(pair, p.id, [stepS1.id], "the first real step finishes");
		eqJson(runsOfId("c5c-ctx").length, 1, "the context ran once");
		eqJson(runsOfId("c5c-s1").length, 1, "the first real step ran once");
	}
}

// --------------------------------------------------------------------------------
// C6: unconfirmed launches

async function c6(c, pair) {
	// (a) the run reports in after the time limit: followed, one run, the Target active.
	{
		const p = await planner(c, pair, "c6a", ["[[QA-FAKE id=c6a-s1]] work"], { context: "[[QA-FAKE id=c6a-ctx]] charter" });
		const t = await targetOf(c, pair, "C6a target", { planner: p.id });
		setMode(pair, "delay");
		const res = await startTarget(pair, t);
		check([200, 502].includes(res.status), `the late answer: HTTP ${res.status} ${short(res.json)}`);
		if (res.status === 502) {
			eqJson(res.json?.error, "planner_launch_unconfirmed", "the late answer is unconfirmed");
			eqJson((await targetDetail(pair, t)).start?.state, "unconfirmed", "state unconfirmed");
		}
		setMode(pair, "normal");
		await waitFor("the run reports in and the Target is active", async () => (await targetDetail(pair, t)).status === "active", 60_000);
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
		eqJson(runsOfId("c6a-ctx").length, 1, "one run of the context");
		check((await targetDetail(pair, t)).start === null, "nothing offered once it reported in");
	}
	// (b) a new Start cancels the queued run; one run goes on. A holder on the same workdir keeps the run queued.
	{
		const holder = await planner(c, pair, "c6-holder", ["[[QA-FAKE id=c6-holder hold]] keeps the workdir"]);
		const p = await planner(c, pair, "c6b", ["[[QA-FAKE id=c6b-s1]] work"], { context: "[[QA-FAKE id=c6b-ctx]] charter", workdir: holder.dir });
		await waitFor("the holder runs", () => fs.existsSync(path.join(STATE, "held-c6-holder")), 60_000).catch(() => null);
		check((await pair.api("POST", `/api/workflows/${holder.id}/start`, { stepIds: holder.steps.map((s) => s.id) })).status === 200, "start the holder");
		await waitFor("the holder holds the workdir", () => fs.existsSync(path.join(STATE, "held-c6-holder")), 60_000);
		const t = await targetOf(c, pair, "C6b target", { planner: p.id });
		setMode(pair, "delay");
		const first = await startTarget(pair, t);
		eqJson([first.status, first.json?.error], [502, "planner_launch_unconfirmed"], "the queued run is unconfirmed");
		setMode(pair, "normal");
		const second = await startTarget(pair, t);
		eqJson([second.status, second.json?.started], [200, true], "a new Start launches once more");
		fs.writeFileSync(path.join(STATE, "release-c6-holder"), "1");
		await waitFor("the planner's run finishes", async () => (await detailOf(pair, p.id)).workflow.status === "completed", 90_000).catch(() => null);
		eqJson(runsOfId("c6b-ctx").length, 1, "the queued run was cancelled: one run of the context");
		check((await targetDetail(pair, t)).status === "active", "the Target is active");
		c.details.cancel = (fs.readFileSync(path.join(LOGS, `${pair.name}-hub.log`), "utf8").match(/result=(cancelled_queued|killed|not_running)/g) ?? []);
		check(c.details.cancel.includes("result=cancelled_queued"), `the broker cancelled the queued run: ${short(c.details.cancel)}`);
	}
	// (c) the broker unreachable: nothing is launched, still unconfirmed.
	{
		const p = await planner(c, pair, "c6c", ["[[QA-FAKE id=c6c-s1]] work"], { context: "[[QA-FAKE id=c6c-ctx]] charter" });
		const t = await targetOf(c, pair, "C6c target", { planner: p.id });
		setMode(pair, "hold");
		const first = await startTarget(pair, t);
		eqJson([first.status, first.json?.error], [502, "planner_launch_unconfirmed"], "the silent broker: unconfirmed");
		const runsBefore = runsOfId("c6c-ctx").length;
		await pair.killBroker();
		const second = await startTarget(pair, t);
		eqJson([second.status, second.json?.error], [502, "planner_launch_unconfirmed"], "the broker unreachable: nothing launched");
		eqJson(runsOfId("c6c-ctx").length, runsBefore, "no run was launched by the second Start");
		eqJson((await targetDetail(pair, t)).start?.state, "unconfirmed", "still unconfirmed");
	}
}

// --------------------------------------------------------------------------------
// C7: the hub killed during a launch

async function c7(c, pair) {
	// (i) before the broker took it: the dispatch is held before it reaches the broker.
	{
		const p = await planner(c, pair, "c7a", ["[[QA-FAKE id=c7a-s1]] work"], { context: "[[QA-FAKE id=c7a-ctx]] charter" });
		const t = await targetOf(c, pair, "C7a target", { planner: p.id });
		setMode(pair, "hold");
		const pending = startTarget(pair, t);
		await waitFor("the dispatch is held by the broker", () => pair.marks("held") >= 1, 60_000);
		await pair.killHub();
		await pending.catch(() => null);
		const runsBeforeBoot = runsOfId("c7a-ctx").length;
		setMode(pair, "normal");
		await pair.startHub();
		await pair.waitHub();
		eqJson(runsOfId("c7a-ctx").length, runsBeforeBoot, "the boot launched nothing");
		const state = (await targetDetail(pair, t)).start;
		eqJson([state?.state, (await targetDetail(pair, t)).status], ["unconfirmed", "draft"], "after the boot: unconfirmed, draft");
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.started], [200, true], "the next Start finishes it");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
		eqJson(runsOfId("c7a-ctx").length, 1, "the context ran once, in all");
	}
	// (ii) after the broker took it: the run is queued behind a holder; the hub dies while the answer is out.
	{
		const holder = await planner(c, pair, "c7-holder", ["[[QA-FAKE id=c7-holder hold]] keeps the workdir"]);
		await pair.api("POST", `/api/workflows/${holder.id}/start`, { stepIds: holder.steps.map((s) => s.id) });
		await waitFor("the holder holds the workdir", () => fs.existsSync(path.join(STATE, "held-c7-holder")), 60_000);
		const p = await planner(c, pair, "c7b", ["[[QA-FAKE id=c7b-s1]] work"], { context: "[[QA-FAKE id=c7b-ctx]] charter", workdir: holder.dir });
		const t = await targetOf(c, pair, "C7b target", { planner: p.id });
		setMode(pair, "delay");
		const pending = startTarget(pair, t);
		await waitFor("the broker took the run", () => pair.marks("delayed") >= 1, 60_000);
		await pair.killHub();
		await pending.catch(() => null);
		setMode(pair, "normal");
		await pair.startHub();
		await pair.waitHub();
		eqJson(runsOfId("c7b-ctx").length, 0, "the queued run has not started");
		eqJson((await targetDetail(pair, t)).start?.state, "unconfirmed", "after the boot: unconfirmed");
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.started], [200, true], "the next Start cancels the queued run and launches once");
		fs.writeFileSync(path.join(STATE, "release-c7-holder"), "1");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes", 120_000);
		eqJson(runsOfId("c7b-ctx").length, 1, "one run of the context, in all");
	}
}

// --------------------------------------------------------------------------------
// C8: quota

async function c8(c, pair) {
	const p = await planner(c, pair, "c8", ["[[QA-FAKE id=c8-s1]] work"], { context: "[[QA-FAKE id=c8-ctx]] charter" });
	const t = await targetOf(c, pair, "C8 target", { planner: p.id });
	const res = await startTarget(pair, t);
	eqJson([res.status, res.json?.started, res.json?.activated], [200, true, true], "a launch the quota holds counts as launched");
	await waitFor("the planner waits for quota", async () => (await detailOf(pair, p.id)).workflow.status === "quota_wait", 60_000);
	check((await targetDetail(pair, t)).status === "active", "the Target is active");
	check((await targetDetail(pair, t)).start === null, "Start is not offered while the planner waits for quota");
	eqJson(runsOfId("c8-ctx").length, 0, "nothing ran while the quota holds it");
	// The usage falls: the wait is rechecked and the planner runs once.
	pair.utilization = 10;
	pair.writeSimulation();
	const recheck = await pair.api("POST", `/api/workflows/${p.id}/quota-wait/recheck`);
	check(recheck.status === 200, `recheck the quota wait: HTTP ${recheck.status} ${short(recheck.json)}`);
	await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner runs once the usage falls");
	eqJson(runsOfId("c8-ctx").length, 1, "the context ran once");
	eqJson(runsOfId("c8-s1").length, 1, "the step ran once");
}

// --------------------------------------------------------------------------------
// C9: the parts that did not change

async function c9(c, pair) {
	// (i) PATCH to active starts nothing; Start then works on the active Target.
	{
		const p = await planner(c, pair, "c9a", ["[[QA-FAKE id=c9a-s1]] work"], { context: "[[QA-FAKE id=c9a-ctx]] charter" });
		const t = await targetOf(c, pair, "C9a target", { planner: p.id });
		check((await pair.api("PATCH", `/api/targets/${t}`, { status: "active" })).status === 200, "PATCH to active");
		await sleep(400);
		eqJson(runsOfId("c9a-ctx").length, 0, "PATCH to active launched nothing");
		eqJson((await detailOf(pair, p.id)).workflow.status, "draft", "the planner is still draft");
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.started, res.json?.activated], [200, true, false], "Start on the active Target launches; no second activation");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
	}
	// (ii) a planner already running is only joined by activation.
	{
		const p = await planner(c, pair, "c9b", ["[[QA-FAKE id=c9b-s1 hold]] work"]);
		const t = await targetOf(c, pair, "C9b target", { planner: p.id });
		check((await pair.api("POST", `/api/workflows/${p.id}/start`, { stepIds: p.steps.map((s) => s.id) })).status === 200, "the planner's own Start");
		await waitFor("the planner's step is held", () => fs.existsSync(path.join(STATE, "held-c9b-s1")), 60_000);
		const res = await startTarget(pair, t);
		eqJson([res.status, res.json?.started, res.json?.activated], [200, false, true], "a running planner is only joined");
		eqJson(runsOfId("c9b-s1").length, 1, "nothing launched again");
		fs.writeFileSync(path.join(STATE, "release-c9b-s1"), "1");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
	}
	// (iii) milestone done wakes the planner, as before.
	const other = await planner(c, pair, "c9-other", ["[[QA-FAKE id=c9-other-s1]] another target's work"]);
	const otherT = await targetOf(c, pair, "C9 other target", { status: "active", planner: other.id });
	const otherBefore = await snapshot(pair, otherT, other.id);
	const plannerC = await planner(c, pair, "c9c", ["[[QA-FAKE id=c9c-s1]] planner work"], { context: "[[QA-FAKE id=c9c-ctx]] charter" });
	const t = await targetOf(c, pair, "C9c target", { status: "active", planner: plannerC.id });
	const m1 = await pair.api("POST", `/api/targets/${t}/milestones`, { title: "Build the thing" });
	check(m1.status === 201, `add a milestone: HTTP ${m1.status}`);
	const milestoneId = m1.json.milestone.id;
	const work = await planner(c, pair, "c9c-work", ["[[QA-FAKE id=c9c-w]] milestone work"]);
	check((await pair.api("PATCH", `/api/workflows/${work.id}/milestone`, { milestoneId })).status === 200, "link the workflow to the milestone");
	check((await pair.api("POST", `/api/workflows/${work.id}/start`, { stepIds: work.steps.map((s) => s.id) })).status === 200, "run the milestone's workflow");
	await waitFor("the milestone is done and the planner woken", async () => (await targetDetail(pair, t)).log.some((e) => e.message.includes("done → planner")), 90_000);
	await waitFor("the planner runs the wake", async () => (await detailOf(pair, plannerC.id)).steps.some((s) => s.description.startsWith("Wake: milestone")), 30_000);
	// (iv) an operator note wakes the planner.
	check((await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "Check the second milestone." })).status === 201, "the operator note");
	await waitFor("the note wakes the planner", async () => (await targetDetail(pair, t)).log.some((e) => e.message.startsWith("operator note → planner")), 60_000);
	// (v) pause queues a wake, resume delivers it.
	check((await pair.api("POST", `/api/targets/${t}/planner/pause`)).status === 200, "pause the planner");
	check((await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "Queued while paused." })).status === 201, "a note while paused");
	eqJson((await targetDetail(pair, t)).queuedWakes.length, 1, "one wake queued");
	check((await pair.api("POST", `/api/targets/${t}/planner/resume`)).status === 200, "resume the planner");
	eqJson((await targetDetail(pair, t)).queuedWakes.length, 0, "resume delivered the queued wake");
	await waitFor("the planner's wakes are finished", async () => {
		const { steps } = await detailOf(pair, plannerC.id);
		return !steps.some((s) => s.status === "failed" || s.status === "queued" || s.status === "running") && steps.some((s) => s.description.startsWith("Wake: operator note"));
	}, 120_000);
	// (vi) another Target and its workflows are untouched.
	const otherAfter = await snapshot(pair, otherT, other.id);
	eqJson(otherAfter, otherBefore, "another Target and its planner are untouched");
}

// --------------------------------------------------------------------------------
// C10: the report

const SNAPSHOT_KEYS = ["target_id", "name", "status", "planner_paused", "goal", "done_criteria", "planner_workflow_id", "release_tag_pattern", "milestones", "updated_at"].sort();
const MILESTONE_KEYS = ["milestone_id", "position", "title", "status", "created_by", "skipped", "workflow_ids", "release"].sort();

async function c10(c, pair) {
	const p = await planner(c, pair, "c10", ["[[QA-FAKE id=c10-s1]] work"], { context: "[[QA-FAKE id=c10-ctx]] charter" });
	const t = await targetOf(c, pair, "C10 target", { planner: p.id, goal: "Report the start" });
	const milestone = await pair.api("POST", `/api/targets/${t}/milestones`, { title: "Report milestone" });
	check(milestone.status === 201, `add a milestone: HTTP ${milestone.status}`);
	const snapshotOf = (status) => {
		const events = capture.events.filter((e) => e.kind === "target.snapshot" && e.data?.target_id === t);
		return events.filter((e) => status === undefined || e.data.status === status).at(-1) ?? null;
	};
	const draft = await waitFor("the draft snapshot is reported", () => snapshotOf("draft"), 60_000);
	eqJson(Object.keys(draft.data).sort(), SNAPSHOT_KEYS, "the snapshot's keys are the documented ones");
	for (const m of draft.data.milestones) eqJson(Object.keys(m).sort(), MILESTONE_KEYS, "a milestone's keys are the documented ones");
	eqJson(draft.data.planner_paused, false, "the draft snapshot: planner_paused false");
	const res = await startTarget(pair, t);
	eqJson([res.status, res.json?.started], [200, true], "Start");
	const active = await waitFor("the active snapshot is reported", () => snapshotOf("active"), 60_000);
	eqJson(active.data.planner_paused, false, "planner_paused does not move on Start");
	eqJson(Object.keys(active.data).sort(), SNAPSHOT_KEYS, "still the documented keys");
	check(capture.events.some((e) => e.kind === "target.snapshot" && e.data?.target_id === t && e.data.status === "draft"), "the draft state was reported before Start");
	await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
	c.details.snapshotKeys = SNAPSHOT_KEYS;
}

// --------------------------------------------------------------------------------
// C11 to C14: the browser

const browser = makeBrowser();

/** A screenshot of the window now, for the case and size being run. Returns its file name. */
function shot(c, name) {
	const file = `${c.id}-${c.size ?? "run"}-${name}.jpg`.replace(/[^A-Za-z0-9._-]+/g, "_");
	browser.screenshot(path.join(SHOTS, file));
	c.details.shots = [...(c.details.shots ?? []), file];
	return file;
}

/** Runs `fn` at each size; each size is one entry of the case. */
async function forEachSize(c, fn) {
	for (const size of SIZES) {
		const label = `${size.w}x${size.h}`;
		c.size = label;
		try {
			browser.viewport(size.w, size.h);
			await fn(size, label);
			c.record(label, true, null);
		} catch (err) {
			c.record(label, false, err instanceof CaseFailure || err instanceof Error ? err.message : String(err));
		}
	}
	c.size = null;
}

/** Opens the hub in the window and waits for the app (signed in). */
function openApp(pair, hash = "") {
	if (!pair.signedIn) {
		browser.go(`${pair.hub}/`);
		browserLogin(pair);
		pair.signedIn = true;
	}
	browser.go(`${pair.hub}/${hash}`);
	const ready = browser.page(`return Boolean(await until(() => tabButton("Targets") || document.body.innerText.includes("Sign in") || document.body.innerText.includes("Set up"), 15000));`, {}, PRELUDE);
	check(ready, "the app did not load");
}

async function browserLogin(pair) {
	const res = browser.page(`const r = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: ARGS.pw }) }); return r.status;`, { pw: pair.password }, PRELUDE);
	check(res === 200, `the browser could not sign in (${res})`);
}

function goTargets(pair, targetId, name) {
	openApp(pair);
	const opened = browser.page(`return await openTargets();`, {}, PRELUDE);
	check(opened, "the Targets tab did not open");
	if (targetId) {
		const picked = browser.page(`return await pickTarget(ARGS.id);`, { id: targetId, name }, PRELUDE);
		check(picked, `the Target ${targetId} is not in the list`);
	}
}

/** The detail's start state as the page shows it. */
function pageStart() {
	return browser.page(
		`const b = startBtn(); const m = startMsg(); const a = startAlert(); const link = $$("section[aria-label='Target'] button").find((x) => x.textContent.trim() === "Open the planner") || null;
		const r = b ? b.getBoundingClientRect() : null;
		return { button: Boolean(b), text: textOf(b), disabled: b ? b.disabled : null, primary: b ? b.classList.contains("btn--primary") : null, title: b ? b.getAttribute("title") : null,
			busy: b ? b.getAttribute("aria-busy") === "true" : null, rect: r ? { left: r.left, right: r.right, width: r.width } : null,
			message: m ? (() => { const copy = m.cloneNode(true); copy.querySelectorAll('button').forEach((b) => b.remove()); return textOf(copy); })() : null, messageVisible: m ? visible(m) : null, planterLink: Boolean(link), alert: a ? { tone: a.getAttribute("data-start-alert"), text: textOf(a), time: textOf(a.querySelector("time")), role: a.getAttribute("role") } : null,
			hint: (detailText().match(/Create the planner with \\/target/g) || []).length, sideways: document.documentElement.scrollWidth > window.innerWidth + 1, innerWidth: window.innerWidth };`,
		{},
		PRELUDE,
	);
}

/** A page check that the layout fits the window: no sideways scroll, the button inside it. */
function fits(state) {
	check(!state.sideways, "the page scrolls sideways");
	if (state.rect) check(state.rect.left >= 0 && state.rect.right <= state.innerWidth + 1, `the button sticks out of the window: ${short(state.rect)}`);
}

// C11 -----------------------------------------------------------------------------

async function c11(c, pair) {
	await forEachSize(c, async (size) => {
		const p = await planner(c, pair, `c11-${size.w}`, [`[[QA-FAKE id=c11-${size.w}-s1 hold]] the planner's first step`]);
		const t = await targetOf(c, pair, `C11 ${size.w}px`, { planner: p.id });
		goTargets(pair, t, `QA-TC-${c.id}-C11 ${size.w}px`);
		const before = await pageStart();
		check(before.button, "the Start Target button is not on the page");
		eqJson([before.text, before.primary, before.disabled], ["Start Target", true, false], "ready: the primary button, enabled");
		fits(before);
		// A double click sends one request.
		browser.page(`window.__qaStarts = []; if (!window.__qaFetchPatched) { const orig = window.fetch.bind(window); window.fetch = (u, i) => { if (typeof u === "string" && /\\/start$/.test(u) && i && i.method === "POST") window.__qaStarts.push(u); return orig(u, i); }; window.__qaFetchPatched = true; } const b = startBtn(); b.click(); b.click(); await sleep(50); return true;`, {}, PRELUDE);
		const started = await waitFor("the planner is running", async () => {
			const row = browser.page(`const r = plannerRow(); return r ? textOf(r) : null;`, {}, PRELUDE);
			return row && row.includes("running") ? row : null;
		}, 40_000).catch(() => null);
		check(started, "the page did not show the planner running");
		const starts = browser.page(`return window.__qaStarts.length;`, {}, PRELUDE);
		eqJson(starts, 1, "a double click sent one request");
		const after = browser.page(`const title = $("section[aria-label='Target'] h3"); return { title: textOf(title), button: Boolean(startBtn()) };`, {}, PRELUDE);
		check(/active/i.test(after.title ?? ""), `the Target shows active: ${short(after.title)}`);
		check(!after.button, "the button is gone once the planner runs");
		shot(c, "active-planner-running");
		eqJson(runsOfId(`c11-${size.w}-s1`).length, 1, "the planner's step launched once");
		fs.writeFileSync(path.join(STATE, `release-c11-${size.w}-s1`), "1");
		await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
	});
}

// C12 -----------------------------------------------------------------------------

const BLOCKED_LINKS = new Set(["planner_archived", "planner_scheduled", "planner_workflow_paused", "planner_failed", "no_pending_work", "nothing_selected"]);

async function c12(c, pair) {
	const scenarios = await blockedScenarios(c, pair);
	for (const sc of scenarios) if (sc.prepare) await sc.prepare();
	// The states that show no button: achieved, abandoned, and started (active, planner began).
	const noButton = [];
	for (const status of ["achieved", "abandoned"]) noButton.push({ name: status, id: await targetOf(c, pair, `C12 ${status}`, { status }) });
	{
		const p = await planner(c, pair, "c12-started", ["[[QA-FAKE id=c12-started-s1]] work"]);
		const t = await targetOf(c, pair, "C12 started", { status: "active", planner: p.id });
		check((await pair.api("POST", `/api/workflows/${p.id}/start`, { stepIds: p.steps.map((s) => s.id) })).status === 200, "the started planner");
		noButton.push({ name: "started", id: t });
	}
	await forEachSize(c, async (size, label) => {
		for (const sc of scenarios) {
			goTargets(pair, sc.target, `QA-TC-${c.id}-${sc.reason}`);
			const state = await pageStart();
			const detail = await targetDetail(pair, sc.target);
			check(state.button, `${sc.reason} (${label}): the button is there`);
			eqJson([state.disabled, state.primary], [true, false], `${sc.reason} (${label}): disabled, not primary`);
			check(detail.start?.reason === sc.reason, `${sc.reason}: the detail names the reason`);
			if (sc.reason === "no_planner") {
				check(state.message === null, `no_planner (${label}): no message besides the /target hint`);
				eqJson(state.hint, 1, `no_planner (${label}): the /target hint appears once`);
				check(state.title === "Needs a planner first.", `no_planner (${label}): the tooltip`);
			} else {
				eqJson(state.message, detail.start.message, `${sc.reason} (${label}): the message is on the page`);
				check(state.messageVisible, `${sc.reason} (${label}): the message is visible`);
				eqJson(state.planterLink, BLOCKED_LINKS.has(sc.reason), `${sc.reason} (${label}): the planner link only where the way out is there`);
			}
			fits(state);
			if (sc.reason === "planner_failed") shot(c, "blocked-planner_failed");
		}
		for (const nb of noButton) {
			goTargets(pair, nb.id, `QA-TC-${c.id}-${nb.name}`);
			const state = await pageStart();
			check(!state.button, `${nb.name} (${label}): no Start button`);
			check(!state.message, `${nb.name} (${label}): no start message`);
		}
	});
	for (const sc of scenarios) if (sc.cleanup) sc.cleanup();
}

// C13 -----------------------------------------------------------------------------

async function c13(c, pair) {
	await forEachSize(c, async (size, label) => {
		// failed: the broker answers an error
		{
			const p = await planner(c, pair, `c13f-${size.w}`, [`[[QA-FAKE id=c13f-${size.w}-s1]] work`]);
			const t = await targetOf(c, pair, `C13 failed ${size.w}px`, { planner: p.id });
			setMode(pair, "error");
			goTargets(pair, t, `QA-TC-${c.id}-C13 failed ${size.w}px`);
			browser.page(`startBtn().click(); return true;`, {}, PRELUDE);
			const alert = await waitFor("the failed alert", async () => {
				const s = pageStart();
				return s.alert && s.alert.tone === "error" ? s : null;
			}, 40_000).catch(() => null);
			check(alert, "no failed alert after a refused Start");
			check(/did not start/.test(alert.alert.text) && alert.alert.time, `the alert has the cause and the time: ${short(alert.alert)}`);
			check(alert.alert.role === "alert", "the alert is role=alert");
			check((await targetDetail(pair, t)).start?.state === "failed", "the hub says failed");
			shot(c, "failed-alert");
			goTargets(pair, t, `QA-TC-${c.id}-C13 failed ${size.w}px`);
			check((await waitFor("the alert after a reload", async () => pageStart().alert, 30_000).catch(() => null)), "the alert did not survive a reload");
			setMode(pair, "normal");
			browser.page(`startBtn().click(); return true;`, {}, PRELUDE);
			await waitFor("the alert goes away", async () => !pageStart().alert, 40_000);
			check((await targetDetail(pair, t)).status === "active", "Start works from there: the Target is active");
			await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes");
		}
		// unconfirmed: the broker answers after the time limit
		{
			const p = await planner(c, pair, `c13u-${size.w}`, [`[[QA-FAKE id=c13u-${size.w}-s1]] work`]);
			const t = await targetOf(c, pair, `C13 unconfirmed ${size.w}px`, { planner: p.id });
			setMode(pair, "hold");
			goTargets(pair, t, `QA-TC-${c.id}-C13 unconfirmed ${size.w}px`);
			browser.page(`startBtn().click(); return true;`, {}, PRELUDE);
			const alert = await waitFor("the unconfirmed alert", async () => {
				const s = pageStart();
				return s.alert && s.alert.tone === "warn" ? s : null;
			}, 45_000).catch(() => null);
			check(alert, "no unconfirmed alert after a late answer");
			check(alert.disabled === false, "the button can be pressed again");
			goTargets(pair, t, `QA-TC-${c.id}-C13 unconfirmed ${size.w}px`);
			check((await waitFor("the alert after a reload", async () => pageStart().alert, 30_000).catch(() => null)), "the unconfirmed alert did not survive a reload");
			setMode(pair, "normal");
			browser.page(`startBtn().click(); return true;`, {}, PRELUDE);
			await waitFor("the alert goes away", async () => !pageStart().alert, 60_000);
			check((await targetDetail(pair, t)).status === "active", "Start works from there: the Target is active");
			await waitDone(pair, p.id, p.steps.map((s) => s.id), "the planner finishes", 120_000);
			eqJson(runsOfId(`c13u-${size.w}-s1`).length, 1, "one run of the step once it reported in or was launched again");
		}
	});
}

// C14 -----------------------------------------------------------------------------

/** Replaces the page's answers: the permissions (a missing one) or the Target without `start`. */
function installWrappers({ withoutPermission = null, withoutStart = false }) {
	return browser.page(
		`if (!window.__qaOrig) window.__qaOrig = window.fetch.bind(window);
		const orig = window.__qaOrig;
		const missing = ARGS.missing;
		const strip = ARGS.stripStart;
		window.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.url;
			const method = (init && init.method) || "GET";
			if (missing && method === "GET" && /\\/api\\/permissions(\\?|$)/.test(url)) {
				const real = await orig(input, init);
				const body = await real.json();
				const all = ["client.read", "client.targets.manage", "client.workflows.execute", "client.workflows.manage"];
				return new Response(JSON.stringify({ ...body, mode: "enforced", permissions: all.filter((p) => p !== missing) }), { status: 200, headers: { "content-type": "application/json" } });
			}
			if (strip && method === "GET" && /\\/api\\/targets\\/[^/?]+$/.test(url)) {
				const real = await orig(input, init);
				const body = await real.json();
				if (body && body.target) delete body.target.start;
				return new Response(JSON.stringify(body), { status: real.status, headers: { "content-type": "application/json" } });
			}
			return orig(input, init);
		};
		return true;`,
		{ missing: withoutPermission, stripStart: withoutStart },
		PRELUDE,
	);
}

async function c14(c, pair) {
	const p = await planner(c, pair, "c14", ["[[QA-FAKE id=c14-s1]] work"]);
	const t = await targetOf(c, pair, "C14 target", { planner: p.id });
	await forEachSize(c, async (size, label) => {
		for (const permission of ["client.targets.manage", "client.workflows.execute"]) {
			goTargets(pair, t, `QA-TC-${c.id}-C14 ${permission}`);
			installWrappers({ withoutPermission: permission });
			const state = await waitFor(`the button names ${permission}`, async () => {
				const s = pageStart();
				return s.button && s.title && s.title.includes(permission) ? s : null;
			}, 15_000);
			check(state.disabled === true, `${permission} missing (${label}): the button is disabled`);
			if (permission === "client.workflows.execute") shot(c, "missing-workflows-execute");
			eqJson(state.title, `Requires ${permission}`, `${permission} missing (${label}): the tooltip names it`);
			check(browser.page(`return Boolean($$("section[aria-label='Target'] button").find((b) => b.textContent.trim() === "Pause planner" || b.textContent.trim() === "Resume planner"));`, {}, PRELUDE), `${permission} missing (${label}): Pause planner stays on the page`);
			browser.page(`window.fetch = window.__qaOrig; return true;`, {}, PRELUDE);
		}
		// A detail without `start` (an older hub): no button, no error, the page as before.
		goTargets(pair, t, `QA-TC-${c.id}-older hub`);
		installWrappers({ withoutStart: true });
		await waitFor("the page reads the Target without start", async () => browser.page(`return Boolean(document.querySelector("section[aria-label='Target'] h3"));`, {}, PRELUDE), 15_000);
		await sleep(2500);
		const older = pageStart();
		check(!older.button && !older.message && !older.alert, `without start (${label}): no button, no message, no alert`);
		check(browser.page(`return Boolean($$("section[aria-label='Target'] button").find((b) => b.textContent.trim() === "Pause planner" || b.textContent.trim() === "Resume planner"));`, {}, PRELUDE), `without start (${label}): the planner control is there`);
		check(!older.sideways, `without start (${label}): no sideways scroll`);
		browser.page(`window.fetch = window.__qaOrig; return true;`, {}, PRELUDE);
	});
}

// --------------------------------------------------------------------------------
// The run

const results = [];
const CASE_FUNCTIONS = { C1: c1, C2: c2, C3: c3, C4: c4, C5: c5, C6: c6, C7: c7, C8: c8, C9: c9, C10: c10, C11: c11, C12: c12, C13: c13, C14: c14 };
const setupErrors = {};

/** The last lines of one of the run's logs, redacted (a failing case keeps them in the results). */
function tailOf(name, lines = 25) {
	try {
		return redact(fs.readFileSync(path.join(LOGS, name), "utf8")).split("\n").slice(-lines).join("\n");
	} catch {
		return "";
	}
}

/** Runs one case: its entries (one per size for C11 to C14) are printed and kept. */
async function runCase(id, title, pairName, fn) {
	const t0 = Date.now();
	const c = {
		id,
		title,
		details: {},
		size: null,
		entries: [],
		deadline: Math.min(Date.now() + CASE_BUDGET_MS, runDeadline),
		record(size, pass, reason) {
			this.entries.push({ size, pass, reason: reason ? redact(reason) : null });
			const label = size ? `${id} ${size}` : id;
			process.stdout.write(pass ? `PASS ${label} ${title}\n` : `FAIL ${label} ${title}: ${redact(reason)}\n`);
		},
	};
	process.stderr.write(`… ${id} ${title}\n`);
	if (setupErrors[pairName]) {
		c.record(null, false, `pair ${pairName} could not start: ${setupErrors[pairName]}`);
	} else if (!["C11", "C12", "C13", "C14"].includes(id)) {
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
		}
	}
	const pass = c.entries.length > 0 && c.entries.every((e) => e.pass);
	const logTail = pass ? undefined : { hub: tailOf(`${pairName}-hub.log`), broker: tailOf(`${pairName}-broker.log`) };
	results.push({ id, title, pair: pairName, pass, durationMs: Date.now() - t0, entries: c.entries, details: c.details, ...(logTail ? { logTail } : {}) });
}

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
		}
		await pair.setUp();
		await pair.up();
		if (pair.name === "G") {
			pair.password = `QA-TC-pass-${Math.random().toString(36).slice(2)}`;
			ctx.tokens.add(pair.password);
			const res = await pair.api("POST", "/api/auth/setup", { password: pair.password });
			if (res.status !== 200) throw new Error(`the account of the browser: HTTP ${res.status}`);
		}
	} catch (err) {
		setupErrors[pair.name] = String(err?.message ?? err);
	}
}

let exitCode = 1;
const started = Date.now();
try {
	const needed = [...new Set(SELECTED.map((id) => PAIR_OF[id]))];
	await Promise.all(needed.map((name) => setUpPair(PAIRS[name])));
	const chains = {};
	for (const name of needed) chains[name] = Promise.resolve();
	for (const [id, title, pairName] of CASES) {
		if (!SELECTED.includes(id)) continue;
		chains[pairName] = chains[pairName].then(() => runCase(id, title, pairName, CASE_FUNCTIONS[id]));
	}
	await Promise.all(Object.values(chains));
} finally {
	// Our own processes only, by their PIDs; the browser window; then the folder.
	stopFakes(STATE, BIN);
	for (const pair of Object.values(PAIRS)) {
		await pair.stopAll();
	}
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
		deviations: [
			"C6 and the broker's late and silent answers come from a preload of the vendored broker (lib/stack.mjs BROKER_PRELOAD): the hub's local-hook check needs the hook on the broker's own port, so a separate proxy cannot sit between them.",
		],
		setupErrors,
		cases: ordered,
	};
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(report, null, 2))}\n`);
	fs.rmSync(ROOT, { recursive: true, force: true });
	process.stdout.write(`QA SUMMARY planned=${PLANNED} passed=${passed} failed=${failed}\n`);
	exitCode = failed === 0 ? 0 : 1;
}
process.exit(exitCode);

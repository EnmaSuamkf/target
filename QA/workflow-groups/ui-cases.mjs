#!/usr/bin/env node
/**
 * QA browser cases C1 to C15 of "Workflow groups 1/1 · target": the grouped
 * All workflows page and the grouped rail, each case at 390 px and at 1440 px,
 * driven with free-browser (its own headless Chrome) against a THROWAWAY hub.
 *
 *   QA_BASE_URL    the throwaway hub (the target-qa-stack pipeline sets it)
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken)
 *   QA_HOME        the QA stack's home, inside the system's temporary folder
 *   QA_PASSWORD    optional: the password of an account this script did not create
 *
 *   node QA/workflow-groups/ui-cases.mjs
 *
 * Without QA_BASE_URL it starts its OWN hub from this working tree
 * (`node hub/daemon.ts`, serving hub/ui/dist as built) as a child process, on a
 * free port that is never 8890, 8893, 8993 or 8994, with a temporary
 * TARGET_HOME and AWB_HOME under one `mkdtemp` folder of the system's
 * temporary folder; no broker is started, so nothing could run an agent. It
 * stops ONLY that process, by its PID, and deletes the folder at the end.
 * With QA_BASE_URL it refuses the ports 8890 and 8893 and any QA_HOME outside
 * the system's temporary folder.
 *
 * Data: runs seed.mjs (next to this file) when the `QA-` data is not there,
 * and again, to measure the ages from now and refresh the running and waiting
 * states, when it is (seed.mjs creates nothing twice). The account for the
 * browser: on a hub without one it is created (POST /api/auth/setup) with a
 * random password kept, mode 0600, in QA_HOME/qa-workflow-groups-account.json;
 * on the next run that password logs in. The password, the session and the
 * admin token are never printed or written to the results.
 *
 * Browser: `~/.claude/.free-browser/bin/free-browser`, session
 * `qa-workflow-groups`, AGENT_BROWSER_ARGS=--no-sandbox, ONE window, closed
 * with `raw close` at the end (also on a failure or a signal); the operator's
 * Chrome is never touched. Checks run inside the page (`raw eval`): what is
 * shown, in which order, what is dimmed, aria-expanded, the focus, the
 * requests the page made (a wrapper around `fetch`, which also answers
 * GET /api/targets with 403 or 500, or the workflow list with nothing, for
 * C14), and the widths (no sideways scroll, no overlap, no cut text without a
 * tooltip). Expected values come from an independent reading of the API
 * (the grouping rule of the context, re-implemented here), not from the UI's
 * own module.
 *
 * Output: `PASS|FAIL <case> <viewport> <title>[: reasons]` per case and
 * viewport, then `QA SUMMARY planned=15 passed=<n> failed=<n>` (a case passes
 * when it passes at both widths); QA/workflow-groups/ui-results.json; exit 0
 * only when every case passed (2: refused to run).
 *
 * Plain Node >= 24, built-ins only. About 2 to 3 minutes.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, "..", "..");
const HUB_DIR = path.join(REPO, "hub");
const SEED = path.join(SCRIPT_DIR, "seed.mjs");
const RESULTS_FILE = path.join(SCRIPT_DIR, "ui-results.json");
const LIVE_PORTS = new Set([8890, 8893]);
/** The live hub and broker, and the QA stack: never the port of a hub this script starts. */
const NOT_OURS = new Set([8890, 8893, 8993, 8994]);
const NODE = process.execPath;
const PLANNED = 15;
const VIEWPORTS = [
	[1440, 900],
	[390, 844],
];
const FREE_BROWSER = path.join(os.homedir(), ".claude", ".free-browser", "bin", "free-browser");
const SESSION = "qa-workflow-groups";
const RUN_BUDGET_MS = 5 * 60_000;

const CASES = [
	["C1", "First visit: Grouped, with Open, Open single workflows and Finished in that order; every visible workflow in exactly one group"],
	["C2", "The rule: the Target wins over the name; a program reads 1, 2, 3; 1/1, 24/7 and a lone 2/5 are single"],
	["C3", "Target panel: track and x of y milestones, the milestone in progress in order, Next, finished milestones fold, the planner opens"],
	["C4", "Finished: one line per group, unfolds in place; a single one opens; Show more shows the rest"],
	["C5", "Status filter: matching groups whole, the rest dimmed and still open; groups without a match go; clearing gives the panels back"],
	["C6", "Search by module and by group name; no match shows the empty state"],
	["C7", "Kind filter: right groups and numbers, alone and with a status"],
	["C8", "Filters: Archived as finished lines; archived count; Origin and Target in Grouped"],
	["C9", "Flat: same cards, order and 12 per page; the choice survives a reload and a round trip; an unknown value opens Grouped"],
	["C10", "Rail: nothing from 3 days ago, groups under their name by urgency, N more in All workflows, the search finds old ones"],
	["C11", "A workflow finished 3 days ago, opened from All workflows, is in the rail with its group, selected"],
	["C12", "Live: a status change shows up with panels, search, scroll and focus kept; GET /api/targets at most every 10 s, never in Flat or the rail"],
	["C13", "Keyboard: the focus shortcut lands on the first card; panels open with Enter, say aria-expanded and show the focus"],
	["C14", "GET /api/targets failing (403, 500): Target panels from the workflows, no error; an empty list shows No workflows yet"],
	["C15", "Long names, 8 cards, 16 milestones: nothing overflows, overlaps or is cut without a tooltip; no sideways scroll"],
];

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const realOrSelf = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
};
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
const TMP = realOrSelf(os.tmpdir());
const REAL_HOME = realOrSelf(os.homedir());
if (inside(TMP, REAL_HOME)) refuse(`the system's temporary folder (${TMP}) is inside HOME: set TMPDIR to a folder outside it`);
if (!fs.existsSync(FREE_BROWSER)) refuse(`no free-browser at ${FREE_BROWSER}`);
if (!fs.existsSync(SEED)) refuse(`no seed.mjs next to this script`);

// --------------------------------------------------------------------------------
// The hub: the QA stack's, or our own

let BASE_URL;
let HUB_CONFIG;
let QA_HOME;
let OWN_ROOT = null;
let ownHub = null;
const mode = process.env.QA_BASE_URL ? "qa-stack" : "own hub";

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
		if (!NOT_OURS.has(port)) return port;
	}
	throw new Error("no free port");
}

if (process.env.QA_BASE_URL) {
	BASE_URL = process.env.QA_BASE_URL.replace(/\/+$/, "");
	let url;
	try {
		url = new URL(BASE_URL);
	} catch {
		refuse(`QA_BASE_URL is not a URL (${JSON.stringify(BASE_URL)})`);
	}
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.port === "") {
		refuse(`QA_BASE_URL must be http://127.0.0.1:<port> (got ${BASE_URL})`);
	}
	if (LIVE_PORTS.has(Number(url.port))) refuse(`QA_BASE_URL uses port ${url.port}, a live port`);
	if (!process.env.QA_HUB_CONFIG || !process.env.QA_HOME) refuse("QA_HUB_CONFIG and QA_HOME must be set with QA_BASE_URL");
	QA_HOME = realOrSelf(process.env.QA_HOME);
	HUB_CONFIG = realOrSelf(process.env.QA_HUB_CONFIG);
	if (!inside(QA_HOME, TMP) || QA_HOME === TMP) refuse(`QA_HOME (${QA_HOME}) is not inside the system's temporary folder (${TMP})`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) is inside the real HOME`);
	if (!inside(HUB_CONFIG, QA_HOME)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is not inside QA_HOME`);
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
} else {
	if (!fs.existsSync(path.join(HUB_DIR, "daemon.ts"))) refuse(`no hub at ${HUB_DIR}`);
	if (!fs.existsSync(path.join(HUB_DIR, "ui", "dist", "index.html"))) refuse("hub/ui/dist is not built");
	OWN_ROOT = fs.mkdtempSync(path.join(TMP, "QA-workflow-groups-"));
	QA_HOME = OWN_ROOT;
	const targetHome = path.join(OWN_ROOT, "target");
	const awbHome = path.join(OWN_ROOT, "awb");
	for (const dir of [targetHome, awbHome, path.join(OWN_ROOT, "logs")]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const hubPort = await freePort();
	let brokerPort = await freePort();
	while (brokerPort === hubPort) brokerPort = await freePort();
	HUB_CONFIG = path.join(targetHome, "config.json");
	fs.writeFileSync(HUB_CONFIG, `${JSON.stringify({ host: "127.0.0.1", port: hubPort }, null, 2)}\n`, { mode: 0o600 });
	// A broker port nobody listens on: no broker runs, so no agent can be launched.
	fs.writeFileSync(
		path.join(awbHome, "hooks.json"),
		`${JSON.stringify({ host: "127.0.0.1", port: brokerPort, maxBodyBytes: 1048576, publicBaseUrl: null, hooks: {} }, null, 2)}\n`,
	);
	BASE_URL = `http://127.0.0.1:${hubPort}`;
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (/SLACK|^GH_TOKEN$|^GITHUB_TOKEN$|^ANTHROPIC_|^OPENAI_/i.test(key)) delete env[key];
	const out = fs.openSync(path.join(OWN_ROOT, "logs", "hub.log"), "a");
	ownHub = spawn(NODE, ["daemon.ts"], { cwd: HUB_DIR, env: { ...env, TARGET_HOME: targetHome, AWB_HOME: awbHome }, stdio: ["ignore", out, out] });
	fs.closeSync(out);
}

async function stopOwnHub() {
	const child = ownHub;
	ownHub = null;
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((resolve) => child.once("exit", resolve));
	child.kill("SIGTERM"); // its own PID, never a pattern
	const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
	await exited;
	clearTimeout(timer);
}

// --------------------------------------------------------------------------------
// The browser: one session, one window

function fb(args, timeoutMs = 45_000) {
	const run = () =>
		execFileSync(FREE_BROWSER, args, {
			env: { ...process.env, FREE_BROWSER_SESSION: SESSION, AGENT_BROWSER_ARGS: "--no-sandbox" },
			encoding: "utf8",
			timeout: timeoutMs,
			stdio: ["ignore", "pipe", "pipe"],
		});
	try {
		return run();
	} catch (err) {
		// Opening a page right after the session was closed can fail while the
		// old browser is still going away: one retry after a pause.
		if (args[0] !== "open") throw err;
		execFileSync("sleep", ["2"]);
		return run();
	}
}
let browserOpen = false;
function closeBrowser() {
	if (!browserOpen) return;
	browserOpen = false;
	try {
		fb(["raw", "close"], 20_000);
	} catch {
		// already gone
	}
}

/** Helpers every page evaluation starts with (the page reloads between cases). */
const PRELUDE = String.raw`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000, step = 100) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = fn(); if (v) return v; } catch {} await sleep(step); } try { return fn(); } catch { return null; } };
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const nameOf = (el) => (el.getAttribute("title") || "").replace(/ · [0-9a-f-]{36}$/, "");
const idOf = (el) => ((el.getAttribute("title") || "").match(/ · ([0-9a-f-]{36})$/) || [])[1] || null;
const pageEl = () => $('section[aria-label="All workflows"]');
const railEl = () => $("[data-workflow-rail]");
const openAll = async () => { if (pageEl()) return true; const b = await until(() => $('button[title="Browse every workflow in a grid."]')); if (!b) return false; b.click(); return Boolean(await until(() => pageEl())); };
const back = async () => { const b = $('button[title="Back to workflows"]'); if (b) b.click(); return Boolean(await until(() => railEl())); };
const setInput = (el, v) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
const search = async (v) => { setInput($("[data-workflow-search]"), v); await sleep(300); };
const groups = () => $$("[data-group-key]").map((g) => ({ key: g.dataset.groupKey, kind: g.dataset.group, section: (g.closest("[data-section]") || {}).dataset?.section || null, expanded: g.querySelector("[data-group-toggle]")?.getAttribute("aria-expanded") ?? null, head: (g.querySelector("[data-group-toggle]") || g.querySelector("button"))?.innerText.replace(/\s+/g, " ") ?? "" }));
const cards = (root = document) => $$("[data-workflow-card]", root).map((c) => ({ name: nameOf(c), id: idOf(c), dimmed: c.dataset.dimmed === "true", selected: c.getAttribute("aria-current") === "true", group: c.closest("[data-group-key]")?.dataset.groupKey ?? (c.closest("[data-section]")?.dataset.section === "singles" ? "single:" + idOf(c) : null), number: c.querySelector('[aria-label^="Number "]')?.textContent ?? null }));
const expandedMap = () => Object.fromEntries(groups().map((g) => [g.key, g.expanded]));
const statusTab = async (label) => { const b = $$("[data-status-tabs] button").find((x) => x.textContent.trim().startsWith(label)); if (b) b.click(); await sleep(300); return Boolean(b); };
const filterPick = async (section, label) => { const btn = $("[data-filters-button]"); if (!btn) return false; btn.click(); await until(() => $("[data-filters-popover]")); const opt = $$('[data-filter-section="' + section + '"] [role="radio"]').find((o) => o.textContent.trim().startsWith(label)); if (opt) opt.click(); await sleep(250); const done = $$("[data-filters-popover] button").find((b) => b.textContent.trim() === "Done"); if (done) done.click(); await sleep(300); return Boolean(opt); };
const unfold = async (group) => { const t = group?.querySelector("[data-group-toggle]"); if (t && t.getAttribute("aria-expanded") !== "true") { t.click(); await sleep(250); } }; // unfold state is kept across filters: only click a folded one
const showAllFinished = async () => { for (let i = 0; i < 10; i++) { const b = $("[data-show-more]"); if (!b) return; b.click(); await sleep(250); } };
const fetchLog = () => { if (!window.__qaFetch) { const orig = window.fetch.bind(window); const f = { log: [], answers: [], orig }; window.__qaFetch = f; window.fetch = async (input, init) => { const url = typeof input === "string" ? input : input.url; f.log.push({ url, at: Date.now() }); for (const a of f.answers) { if (new RegExp(a.pattern).test(url)) return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } }); } return orig(input, init); }; } return window.__qaFetch; };
const errorsShown = () => $$('[role="log"] > *').length + $$('[role="alert"]').length + $$(".msg--error").length;
`;

/** Runs `body` (the code of an async function) in the page and returns what it returns. */
function page(body, args = {}) {
	const code = `(async () => { const ARGS = ${JSON.stringify(args)}; ${PRELUDE}
const __out = await (async () => { ${body} })();
return JSON.stringify(__out === undefined ? null : __out); })()`;
	const out = fb(["raw", "eval", code]).trim().split("\n").filter(Boolean).pop() ?? "null";
	let value = JSON.parse(out);
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			// a plain string
		}
	}
	return value;
}

/** A fresh page on the workflows view, nothing selected, no filter (the session's cookie stays). */
function fresh(hash = "") {
	fb(["open", "about:blank"]); // a navigation that only changes the hash would not reload the app
	fb(["open", `${BASE_URL}/${hash}`]);
	const ok = page(`return Boolean(await until(() => $("[data-workflow-search]") || document.body.innerText.includes("No workflows yet"), 15000));`);
	if (!ok) throw new Error("the workflows view did not load");
}

// --------------------------------------------------------------------------------
// The API and an independent reading of the grouping rule

let ADMIN_TOKEN = "";
async function api(method, urlPath, body, { auth = true } = {}) {
	// One retry on a network error: a reused keep-alive connection the hub has
	// just closed fails the first request without the hub being down.
	for (let attempt = 1; ; attempt++) {
		try {
			const res = await fetch(`${BASE_URL}${urlPath}`, {
				method,
				headers: { ...(auth ? { authorization: `Bearer ${ADMIN_TOKEN}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(20_000),
			});
			const json = await res.json().catch(() => null);
			return { status: res.status, json };
		} catch (err) {
			if (attempt >= 2) throw err;
			await sleep(300);
		}
	}
}

const STATUS_ORDER = { waiting: 0, recovering: 1, running: 2, quota_wait: 3, paused: 4, draft: 5, failed: 6, completed: 7 };
const PROGRAM_RE = /^(.*?)[\s·:\-–—(\[]*(\d{1,2})\s*\/\s*(\d{1,2})\b(.*)$/;
const HOUR = 3_600_000;

/** The reference: every workflow's group, read from the API with the rule of the context (independent of the UI code). */
function reference(all, targets) {
	const programOf = (w) => {
		const m = PROGRAM_RE.exec(w.name);
		if (!m) return null;
		const label = m[1].replace(/\s+/g, " ").trim().toLowerCase();
		const i = Number(m[2]);
		const n = Number(m[3]);
		if (!label || n < 2 || i < 1 || i > n) return null;
		return `program:${label}/${n}`;
	};
	const count = new Map();
	for (const w of all) {
		if (w.target || w.plannerOf) continue;
		const k = programOf(w);
		if (k) count.set(k, (count.get(k) ?? 0) + 1);
	}
	const keyOf = new Map();
	for (const w of all) {
		const t = w.target?.id ?? w.plannerOf?.id;
		if (t) keyOf.set(w.id, `target:${t}`);
		else {
			const k = programOf(w);
			keyOf.set(w.id, k && (count.get(k) ?? 0) >= 2 ? k : `single:${w.id}`);
		}
	}
	const targetStatus = new Map(targets.map((t) => [t.id, t.status]));
	/** Groups on one side of the archive: members, open or finished, kind. */
	const side = (archived) => {
		const map = new Map();
		for (const w of all) {
			if (Boolean(w.archivedAt) !== archived) continue;
			const key = keyOf.get(w.id);
			const g = map.get(key) ?? { key, kind: key.split(":")[0], members: [] };
			g.members.push(w);
			map.set(key, g);
		}
		for (const g of map.values()) {
			const openWork = g.members.some((w) => w.status !== "completed");
			const tStatus = g.kind === "target" ? targetStatus.get(g.key.slice(7)) : null;
			g.open = !archived && (openWork || (tStatus !== null && tStatus !== undefined && tStatus !== "achieved" && tStatus !== "abandoned"));
			g.updatedAt = g.members.map((w) => w.updatedAt).sort().at(-1);
		}
		return [...map.values()];
	};
	return { keyOf, active: side(false), archivedSide: side(true) };
}

// --------------------------------------------------------------------------------
// Running the cases

let exitCode = 1;
let REF = null;
let ALL = [];
let TARGETS = [];
const byName = (name) => ALL.find((w) => w.name === name);

/** Collects the problems of one case at one viewport. */
function checker() {
	const problems = [];
	return {
		problems,
		check(condition, message) {
			if (!condition) problems.push(message);
		},
		equal(actual, expected, message) {
			const a = JSON.stringify(actual);
			const e = JSON.stringify(expected);
			if (a !== e) problems.push(`${message}: got ${a}, expected ${e}`);
		},
	};
}

async function refresh() {
	ALL = (await api("GET", "/api/workflows?archived=include")).json.workflows;
	TARGETS = (await api("GET", "/api/targets?archived=include")).json.targets;
	REF = reference(ALL, TARGETS);
}
const activeWorkflows = () => ALL.filter((w) => !w.archivedAt);
const targetId = (name) => TARGETS.find((t) => t.name === name)?.id;

// ---- the cases ------------------------------------------------------------------------------

async function c1(vp, c) {
	fresh();
	page(`localStorage.removeItem("targetWorkflowsView"); return true;`);
	fresh();
	const r = page(`
		if (!(await openAll())) return { error: "the All workflows page did not open" };
		await until(() => $("[data-workflow-groups]"));
		const all = cards(pageEl());
		const ids = all.map((x) => x.id).filter(Boolean);
		return {
			stored: localStorage.getItem("targetWorkflowsView"),
			grouped: $('[data-view-option="grouped"]')?.getAttribute("aria-pressed"),
			sections: $$("[data-section]").map((s) => s.dataset.section),
			keys: groups().map((g) => g.key),
			cards: all,
			duplicateIds: ids.filter((id, i) => ids.indexOf(id) !== i),
			everything: Number(($('[data-kind-option="all"]')?.textContent.match(/(\\d+)\\s*$/) || [])[1]),
		};`);
	if (r.error) return c.check(false, r.error);
	c.equal(r.grouped, "true", "the switch says Grouped");
	c.equal(r.stored, null, "nothing stored on a first visit");
	c.equal(r.sections, ["open", "singles", "finished"], "the sections, in order");
	c.equal(r.duplicateIds, [], "no workflow shows twice");
	c.equal(new Set(r.keys).size, r.keys.length, "every group shows once");
	for (const card of r.cards) {
		if (!card.id) continue;
		c.equal(card.group, REF.keyOf.get(card.id), `${card.name} sits in its own group`);
	}
	c.equal(r.everything, REF.active.length, "Everything counts every group on this side");
}

async function c2(vp, c) {
	fresh();
	const gridId = targetId("QA-Grid");
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]")); await showAllFinished();
		const alpha = $('[data-group-key="program:qa-alpha/3"]');
		return {
			keys: groups().map((g) => g.key),
			grid: cards().filter((x) => x.name.startsWith("QA-Grid")).map((x) => x.group),
			alpha: alpha ? cards(alpha).map((x) => [x.number, x.name]) : null,
			singleLines: $$('[data-section="finished"] [data-group-key^="single:"]').map((g) => g.querySelector("button")?.title),
			openSingles: cards($('[data-section="singles"]') || document.body).map((x) => x.name),
		};`);
	c.check(r.grid.length === 2 && r.grid.every((k) => k === `target:${gridId}`), `the QA-Grid workflows sit in their Target, not a program (${JSON.stringify(r.grid)})`);
	c.check(!r.keys.some((k) => k.startsWith("program:qa-grid")), "no QA-Grid program");
	c.equal(
		r.alpha,
		[
			["1", "QA-Alpha 1/3 · server (stores the field)"],
			["2", "QA-ALPHA  2/3 · client (reads the field)"],
			["3", "QA-Alpha 3/3 · docs"],
		],
		"QA-Alpha reads 1, 2, 3 (case and double spaces ignored)",
	);
	c.check(r.openSingles.includes("QA-Fix 24/7 support"), "24/7 is an open single workflow");
	for (const name of ["QA-Tidy 1/1 · repo (cleanup)", "QA-Lone 2/5 · thing"]) {
		c.check(r.singleLines.includes(name), `${name} is a single finished line`);
		c.check(REF.keyOf.get(byName(name)?.id)?.startsWith("single:"), `${name} is single by the rule`);
	}
}

async function c3(vp, c) {
	fresh();
	const lantern = targetId("QA-Lantern");
	const planner = byName("QA-Lantern planner");
	const r = page(`
		await openAll();
		const panel = await until(() => $('[data-group-key="target:' + ARGS.lantern + '"]'));
		if (!panel) return { error: "no QA-Lantern panel" };
		await until(() => panel.innerText.includes("of 6 milestones") && $("[data-next-milestone]", panel), 12000);
		const head = panel.querySelector("[data-group-toggle]").innerText.replace(/\\s+/g, " ");
		const m2 = panel.querySelector('[data-milestone="2"]');
		const link = panel.querySelector("[data-finished-milestones]");
		const before = { link: link?.textContent, m1: Boolean(panel.querySelector('[data-milestone="1"]')) };
		link?.click(); await sleep(250);
		const opened = { link: panel.querySelector("[data-finished-milestones]")?.textContent, m1: Boolean(panel.querySelector('[data-milestone="1"]')) };
		panel.querySelector("[data-finished-milestones]")?.click(); await sleep(250);
		const closed = Boolean(panel.querySelector('[data-milestone="1"]'));
		const plannerCard = panel.querySelector("[data-planner] [data-workflow-card]");
		const plannerInfo = plannerCard ? { name: nameOf(plannerCard), number: plannerCard.querySelector('[aria-label^="Number "]')?.textContent ?? null, text: plannerCard.innerText.split("\\n")[0] } : null;
		const result = {
			segments: panel.querySelectorAll('[data-group-toggle] [role="img"] i').length,
			head,
			milestones: $$("[data-milestone]", panel).map((m) => m.dataset.milestone),
			m2: m2 ? cards(m2).map((x) => [x.number, x.name]) : null,
			next: $("[data-next-milestone]", panel)?.textContent ?? null,
			before, opened, closed, plannerInfo,
		};
		plannerCard?.click();
		result.hash = await until(() => !pageEl() && location.hash, 5000);
		return result;`, { lantern });
	if (r.error) return c.check(false, r.error);
	c.equal(r.segments, 6, "one track segment per milestone");
	c.check(r.head.includes("1 of 6 milestones"), `"1 of 6 milestones" in the header (${r.head})`);
	c.check(/Planner: waiting, paused/i.test(r.head), `the planner's status and "paused" in the header (${r.head})`);
	c.equal(r.milestones, ["2"], "only the milestone in progress is open");
	c.equal(
		r.m2,
		[
			["1", "QA-Lantern M2 1/4 · api (serves the field)"],
			["2", "QA-Lantern M2 2/4 · ui (shows the field)"],
			["3", "QA-Lantern M2 3/4 · docs (explains the field)"],
			["4", "QA-Lantern M2 4/4 · release"],
		],
		"M2's workflows, numbered in order",
	);
	c.equal(r.next, "Next: M3 QA stage 3 · 3 more planned", "the Next line");
	c.equal(r.before, { link: "Show 1 finished milestone · 1 workflow", m1: false }, "finished milestones folded");
	c.equal(r.opened, { link: "Hide 1 finished milestone · 1 workflow", m1: true }, "finished milestones unfold");
	c.equal(r.closed, false, "and fold again");
	c.equal(r.plannerInfo, { name: "QA-Lantern planner", number: null, text: "Planner" }, "the planner as a card labelled Planner, no number");
	c.equal(r.hash, `#/w/${planner?.id}`, "the planner opens from its card");
}

async function c4(vp, c) {
	fresh();
	const finished = REF.active.filter((g) => !g.open);
	const n = finished.length;
	const single = byName("QA-Single done 25h");
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		const lines = () => $$('[data-section="finished"] [data-group-key]');
		const first = lines().length;
		const title = $('[data-section="finished"] h3')?.textContent;
		const more = $("[data-show-more]")?.textContent ?? null;
		const dune = $('[data-group-key="program:qa-dune/2"]');
		const duneBefore = dune?.querySelector("[data-group-toggle]")?.getAttribute("aria-expanded");
		dune?.querySelector("[data-group-toggle]")?.click(); await sleep(250);
		const duneAfter = { expanded: dune?.querySelector("[data-group-toggle]")?.getAttribute("aria-expanded"), cards: dune ? cards(dune).map((x) => x.name) : [], inPlace: Boolean(dune && dune.contains(dune.querySelector("[data-workflow-card]"))) };
		await showAllFinished();
		const all = lines().length;
		const line = $('[data-group-key="single:' + ARGS.single + '"] button');
		line?.click();
		const hash = await until(() => !pageEl() && location.hash, 5000);
		return { first, title, more, duneBefore, duneAfter, all, hash };`, { single: single?.id });
	c.equal(r.first, Math.min(10, n), "10 finished lines at first");
	c.check(String(r.title).includes(String(n)), `Finished says ${n} (${r.title})`);
	c.equal(r.more, n > 10 ? `Show ${Math.min(20, n - 10)} more of ${n - 10}` : null, "Show more");
	c.equal(r.duneBefore, "false", "a finished group starts folded");
	c.equal(r.duneAfter, { expanded: "true", cards: ["QA-Dune 1/2 · plan", "QA-Dune 2/2 · build"], inPlace: true }, "it unfolds in place, in order");
	c.equal(r.all, n, "Show more shows the rest");
	c.equal(r.hash, `#/w/${single?.id}`, "a single finished line opens its workflow");
}

async function c5(vp, c) {
	fresh();
	const lantern = targetId("QA-Lantern");
	const failedGroups = REF.active.filter((g) => g.members.some((w) => w.status === "failed")).map((g) => g.key).sort();
	const api_ = byName("QA-Lantern M2 1/4 · api (serves the field)");
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		const before = expandedMap();
		await statusTab("Failed");
		await showAllFinished();
		const shown = groups().map((g) => g.key).concat(cards($('[data-section="singles"]') || document.createElement("div")).map((x) => "single:" + x.id)).sort();
		const panel = $('[data-group-key="target:' + ARGS.lantern + '"]');
		const lantern = panel ? cards(panel).map((x) => [x.name, x.dimmed]) : null;
		const lanternExpanded = panel?.querySelector("[data-group-toggle]")?.getAttribute("aria-expanded");
		await statusTab("All");
		await sleep(200);
		const after = expandedMap();
		await statusTab("Failed");
		const dimmed = $$('[data-dimmed="true"]').find((el) => idOf(el) === ARGS.api);
		dimmed?.click();
		const hash = await until(() => !pageEl() && location.hash, 5000);
		return { before, after, shown, lantern, lanternExpanded, hash, clicked: Boolean(dimmed) };`, { lantern, api: api_?.id });
	c.equal(r.shown, failedGroups, "only the groups with a failed workflow");
	c.check(!r.shown.includes("program:qa-alpha/3") && !r.shown.includes("program:qa-longnames/8"), "groups without a match go away");
	const dim = Object.fromEntries((r.lantern ?? []).map(([name, d]) => [name, d]));
	c.equal(dim["QA-Lantern M2 3/4 · docs (explains the field)"], false, "the failed card is not dimmed");
	for (const name of ["QA-Lantern M2 1/4 · api (serves the field)", "QA-Lantern M2 2/4 · ui (shows the field)", "QA-Lantern M2 4/4 · release", "QA-Lantern planner"]) {
		c.equal(dim[name], true, `${name} stays, dimmed`);
	}
	c.equal(r.lanternExpanded, "true", "a group with a match is open");
	const sameAsBefore = Object.entries(r.before).every(([k, v]) => r.after[k] === v);
	c.check(sameAsBefore && Object.keys(r.before).length === Object.keys(r.after).length, `clearing gives the panels back as they were (${JSON.stringify(r.before)} → ${JSON.stringify(r.after)})`);
	c.check(r.clicked && r.hash === `#/w/${api_?.id}`, `a dimmed card still opens (${r.hash})`);
}

async function c6(vp, c) {
	fresh();
	const matches = activeWorkflows().filter((w) => w.name.toLowerCase().includes("client") || w.agentName.toLowerCase().includes("client"));
	const expectedGroups = [...new Set(matches.map((w) => REF.keyOf.get(w.id)))].sort();
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		await search("client"); await showAllFinished();
		const byModule = { keys: groups().map((g) => g.key).concat(cards($('[data-section="singles"]') || document.createElement("div")).map((x) => "single:" + x.id)).sort(), cards: cards(pageEl()).map((x) => [x.name, x.dimmed]) };
		await search("QA-Longnames"); await showAllFinished();
		const byGroup = { keys: groups().map((g) => g.key), cards: cards(pageEl()).map((x) => [x.name, x.dimmed]) };
		await search("harbor"); await showAllFinished();
		const tab = (label) => $$("[data-status-tabs] button").find((b) => b.textContent.trim().startsWith(label));
		const count = (b) => (b ? Number(b.lastElementChild?.textContent) : null);
		const byTargetName = { keys: groups().map((g) => g.key), cards: cards(pageEl()).map((x) => [x.name, x.dimmed]), all: count(tab("All")), draft: tab("Draft") ? { count: count(tab("Draft")), disabled: tab("Draft").disabled } : null };
		await search("zzz-qa-no-such-workflow");
		const none = { text: pageEl()?.innerText ?? "", keys: groups().length };
		return { byModule, byGroup, byTargetName, none };`);
	c.equal(r.byModule.keys, expectedGroups, "search by module: the groups with a match");
	const matchIds = new Set(matches.map((w) => w.name));
	for (const [name, dimmed] of r.byModule.cards) c.equal(dimmed, !matchIds.has(name), `${name} ${matchIds.has(name) ? "matches" : "is dimmed"}`);
	c.equal(r.byGroup.keys, ["program:qa-longnames/8"], "search by the program's name: that group");
	c.equal(r.byGroup.cards.length, 8, "with its 8 workflows");
	c.check(r.byGroup.cards.every(([, d]) => !d), "all of them match through the group's name");
	// "harbor" is only the Target's name: its workflow matches through the group, and the counts follow.
	c.equal(r.byTargetName.keys, [`target:${targetId("QA-Harbor")}`], "search by a Target's name only: that Target");
	c.equal(r.byTargetName.cards, [["QA-Dock 1/1 · crane", false]], "its workflow matches through the group's name");
	c.equal(r.byTargetName.all, 1, "the status counts follow the same search (All 1)");
	c.equal(r.byTargetName.draft, { count: 1, disabled: false }, "and its status stays selectable (Draft 1)");
	c.check(r.none.keys === 0 && r.none.text.includes("No matches"), "no match: the empty state");
}

async function c7(vp, c) {
	fresh();
	const count = (list, kind) => list.filter((g) => g.kind === kind).length;
	const running = REF.active.filter((g) => g.members.some((w) => w.status === "running"));
	const expected = { all: REF.active.length, target: count(REF.active, "target"), program: count(REF.active, "program"), single: count(REF.active, "single") };
	const expectedRunning = { all: running.length, target: count(running, "target"), program: count(running, "program"), single: count(running, "single") };
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		const counts = () => Object.fromEntries($$("[data-kind-option]").map((b) => [b.dataset.kindOption, Number((b.textContent.match(/(\\d+)\\s*$/) || [])[1])]));
		const shown = () => groups().map((g) => g.key).concat(cards($('[data-section="singles"]') || document.createElement("div")).map((x) => "single:" + x.id));
		const plain = counts();
		$('[data-kind-option="program"]').click(); await sleep(250); await showAllFinished();
		const programs = shown();
		await statusTab("Running"); await showAllFinished();
		const withStatus = { counts: counts(), shown: shown() };
		$('[data-kind-option="target"]').click(); await sleep(250); await showAllFinished();
		const targets = shown();
		return { plain, programs, withStatus, targets };`);
	c.equal(r.plain, expected, "the numbers per kind");
	c.equal(r.programs.length, expected.program, "Programs shows every program");
	c.check(r.programs.every((k) => k.startsWith("program:")), "and nothing else");
	c.equal(r.withStatus.counts, expectedRunning, "the numbers per kind under Running");
	c.equal(r.withStatus.shown.sort(), running.filter((g) => g.kind === "program").map((g) => g.key).sort(), "Programs + Running");
	c.equal(r.targets.sort(), running.filter((g) => g.kind === "target").map((g) => g.key).sort(), "Targets + Running");
}

async function c8(vp, c) {
	fresh();
	const lantern = targetId("QA-Lantern");
	const remote = activeWorkflows().filter((w) => w.origin === "remote");
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		const beaconHead = $('[data-group-key="program:qa-beacon/3"] [data-group-toggle]')?.innerText.replace(/\\s+/g, " ") ?? "";
		await filterPick("show", "Archived"); await showAllFinished();
		const archived = { title: $("h2", pageEl())?.textContent ?? "", sections: $$("[data-section]").map((s) => s.dataset.section), keys: groups().map((g) => ({ key: g.key, section: g.section })) };
		await filterPick("show", "Open");
		await filterPick("created", "Remote");
		const origin = { keys: groups().map((g) => g.key), cards: cards(pageEl()).map((x) => [x.name, x.dimmed]) };
		await filterPick("created", "Anywhere");
		await filterPick("target", "QA-Lantern");
		const target = { keys: groups().map((g) => g.key), dimmed: cards(pageEl()).filter((x) => x.dimmed).length };
		return { beaconHead, archived, origin, target };`, { lantern });
	c.check(r.beaconHead.includes("1 archived"), `QA-Beacon says it has 1 archived (${r.beaconHead})`);
	c.check(r.archived.title.startsWith("Archived workflows"), `the Archived side (${r.archived.title})`);
	c.equal(r.archived.sections, ["finished"], "archived work is all under Finished");
	c.equal(r.archived.keys.map((g) => g.key).sort(), REF.archivedSide.map((g) => g.key).sort(), "one line per archived group");
	c.equal(r.origin.keys, [...new Set(remote.map((w) => REF.keyOf.get(w.id)))], "Origin: Remote keeps the group of the remote workflow");
	for (const [name, dimmed] of r.origin.cards) c.equal(dimmed, byName(name)?.origin !== "remote", `${name} under Remote`);
	c.equal(r.target.keys, [`target:${lantern}`], "Target: QA-Lantern keeps only that Target");
	c.equal(r.target.dimmed, 0, "every workflow of the Target matches");
}

async function c9(vp, c) {
	fresh();
	const order = activeWorkflows()
		.slice()
		.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt));
	const first12 = order.slice(0, 12).map((w) => w.name);
	const chips = order.slice(0, 12).filter((w) => (w.target && w.milestone) || w.plannerOf).length;
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		$('[data-view-option="flat"]').click();
		await until(() => pageEl().querySelector("[data-workflow-list]:not([data-workflow-groups])"));
		const grid = pageEl().querySelector("[data-workflow-list]");
		return {
			stored: localStorage.getItem("targetWorkflowsView"),
			names: cards(grid).map((x) => x.name),
			chips: grid.querySelectorAll("[data-target-chip]").length,
			info: (pageEl().innerText.match(/Showing [^\\n]+/) || [])[0] ?? null,
			kindBar: Boolean($("[data-kind-filter]")),
		};`);
	c.equal(r.stored, "flat", "Flat is remembered");
	c.equal(r.names, first12, "the same 12 cards in the same order as before");
	c.equal(r.chips, chips, "the cards keep their Target line");
	c.equal(r.info, `Showing 1–${Math.min(12, order.length)} of ${order.length}`, "12 per page");
	c.equal(r.kindBar, false, "no kind filter in Flat");
	fresh();
	const reload = page(`await openAll(); await sleep(300); return $('[data-view-option="flat"]')?.getAttribute("aria-pressed");`);
	c.equal(reload, "true", "Flat after a reload");
	const trip = page(`
		const first = pageEl().querySelector("[data-workflow-card]"); first.click();
		await until(() => !pageEl());
		// On a phone the workflow opens alone; its Back ("Workflows") returns to the list.
		if (!railEl()) { $$("[data-workflow-detail] button").find((b) => b.textContent.trim() === "Workflows")?.click(); await until(() => railEl(), 5000); }
		await openAll(); await sleep(300);
		return $('[data-view-option="flat"]')?.getAttribute("aria-pressed");`);
	c.equal(trip, "true", "Flat after opening a workflow and coming back");
	page(`localStorage.setItem("targetWorkflowsView", "tiles"); return true;`);
	fresh();
	const unknown = page(`await openAll(); await sleep(300); return $('[data-view-option="grouped"]')?.getAttribute("aria-pressed");`);
	c.equal(unknown, "true", "an unknown stored value opens Grouped");
	page(`$('[data-view-option="grouped"]').click(); await sleep(150); return localStorage.getItem("targetWorkflowsView");`);
}

/** The rail's expectation with nothing filtered and nothing selected (B4), from the API. */
function railExpectation(now) {
	const active = activeWorkflows();
	const unitOf = (w) => {
		const key = REF.keyOf.get(w.id);
		if (w.plannerOf) return `planner:${w.id}`;
		if (w.target) return `${key}:${w.milestone?.id ?? "none"}`;
		return key;
	};
	const units = new Map();
	for (const w of active) {
		const u = unitOf(w);
		const list = units.get(u) ?? [];
		list.push(w);
		units.set(u, list);
	}
	const shown = new Set();
	for (const members of units.values()) {
		const open = members.some((w) => w.status !== "completed");
		const last = Math.max(...members.map((w) => Date.parse(w.updatedAt)));
		if (open || last >= now - 24 * HOUR) for (const w of members) shown.add(w.id);
	}
	return { shown, leftOut: active.length - shown.size };
}

async function c10(vp, c) {
	fresh();
	const now = Date.now();
	const exp = railExpectation(now);
	const r = page(`
		const rail = railEl();
		await until(() => rail.querySelector("[data-rail-section]"));
		const sections = $$("[data-rail-section]", rail).map((s) => ({ label: s.getAttribute("aria-label"), kind: s.dataset.railSection, ids: cards(s).map((x) => x.id) }));
		const more = $("[data-rail-more]", rail)?.textContent ?? null;
		const widths = { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
		$("[data-rail-more]", rail)?.click();
		const opened = Boolean(await until(() => pageEl(), 5000));
		await back();
		await search("QA-Dune");
		const found = $$("[data-rail-section]").map((s) => ({ label: s.getAttribute("aria-label"), names: cards(s).map((x) => x.name) }));
		await search("");
		return { sections, more, opened, found, widths };`);
	const railIds = r.sections.flatMap((s) => s.ids);
	const dune = ["QA-Dune 1/2 · plan", "QA-Dune 2/2 · build"].map((n) => byName(n)?.id);
	c.check(!dune.some((id) => railIds.includes(id)), "what finished 3 days ago is not in the rail");
	c.equal(railIds.slice().sort(), [...exp.shown].sort(), "open work and the last 24 hours, nothing else");
	for (const s of r.sections) {
		const keys = [...new Set(s.ids.map((id) => REF.keyOf.get(id)))];
		if (s.kind === "single") c.check(keys.every((k) => k.startsWith("single:")), `${s.label}: only single workflows`);
		else c.equal(keys.length, 1, `${s.label}: one group per section`);
		c.check(/^(Target|Program) · |^Single$/.test(s.label), `a labelled section (${s.label})`);
	}
	const rank = (s) => {
		const ws = s.ids.map((id) => ALL.find((w) => w.id === id));
		return { rank: Math.min(...ws.map((w) => STATUS_ORDER[w.status])), last: ws.map((w) => w.updatedAt).sort().at(-1) };
	};
	const ranks = r.sections.map(rank);
	const ordered = ranks.every((x, i) => i === 0 || ranks[i - 1].rank < x.rank || (ranks[i - 1].rank === x.rank && ranks[i - 1].last >= x.last));
	c.check(ordered, `sections by urgency, then latest update (${JSON.stringify(ranks.map((x) => x.rank))})`);
	c.equal(r.more, `${exp.leftOut} more in All workflows`, "the tile counts what was left out");
	c.check(r.opened, "the tile opens All workflows");
	c.check(r.found.some((s) => s.label === "Program · QA-Dune" && s.names.join("|") === "QA-Dune 1/2 · plan|QA-Dune 2/2 · build"), `the search finds the old program, by group (${JSON.stringify(r.found)})`);
	c.check(r.widths.sw <= r.widths.cw + 1, `no sideways scroll (${r.widths.sw} > ${r.widths.cw})`);
}

async function c11(vp, c) {
	fresh();
	const dune = byName("QA-Dune 1/2 · plan");
	const phone = vp[0] < 769;
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		const line = $('[data-group-key="program:qa-dune/2"]');
		await unfold(line);
		const card = line ? $$("[data-workflow-card]", line).find((el) => idOf(el) === ARGS.id) : null;
		card?.click();
		await until(() => !pageEl(), 5000);
		await sleep(500);
		const detail = $("[data-workflow-detail]")?.getAttribute("aria-label") ?? null;
		const rail = railEl();
		const sections = rail ? $$("[data-rail-section]", rail).map((s) => ({ label: s.getAttribute("aria-label"), cards: cards(s).map((x) => [x.name, x.selected]) })) : null;
		let afterBack = null;
		if (!rail) {
			const b = $$("[data-workflow-detail] button").find((x) => x.textContent.trim() === "Workflows");
			b?.click();
			await until(() => railEl(), 5000);
			afterBack = railEl() ? cards(railEl()).map((x) => x.name) : null;
		}
		return { hash: location.hash, detail, sections, afterBack };`, { id: dune?.id });
	c.equal(r.detail, "Workflow QA-Dune 1/2 · plan", "the workflow opens");
	if (!phone) {
		c.equal(r.hash, `#/w/${dune?.id}`, "it is the selected workflow");
		const section = (r.sections ?? []).find((s) => s.label === "Program · QA-Dune");
		c.equal(section?.cards ?? null, [["QA-Dune 1/2 · plan", true], ["QA-Dune 2/2 · build", false]], "in the rail with its program, marked selected");
		// An archived one too: opened from Show: Archived, the rail (active side) keeps it, selected, with its group.
		const beacon = byName("QA-Beacon 3/3 · docs");
		const a = page(`
			await openAll(); await until(() => $("[data-workflow-groups]"));
			await filterPick("show", "Archived");
			const line = $('[data-group-key="program:qa-beacon/3"]');
			await unfold(line);
			const card = line ? $$("[data-workflow-card]", line).find((el) => idOf(el) === ARGS.id) : null;
			card?.click();
			await until(() => !pageEl() && railEl(), 5000);
			await sleep(400);
			const s = $$("[data-rail-section]").find((x) => x.getAttribute("aria-label") === "Program · QA-Beacon");
			return { hash: location.hash, cards: s ? cards(s).map((x) => [x.name, x.selected]) : null };`, { id: beacon?.id });
		c.equal(a.hash, `#/w/${beacon?.id}`, "the archived workflow is selected");
		c.check(
			Array.isArray(a.cards) && a.cards.some(([n, sel]) => n === "QA-Beacon 3/3 · docs" && sel) && a.cards.some(([n]) => n === "QA-Beacon 1/3 · server"),
			`the archived workflow is in the rail, selected, with its program (${JSON.stringify(a.cards)})`,
		);
	} else {
		// A phone shows the detail alone while a workflow is open (unchanged
		// layout); its Back deselects, and the rail is back to open and recent work.
		c.equal(r.sections, null, "on a phone the list steps aside while a workflow is open");
		c.check(Array.isArray(r.afterBack) && !r.afterBack.includes("QA-Dune 1/2 · plan"), "after Back, nothing selected: the rail keeps to open and recent work");
	}
}

async function c12(vp, c) {
	fresh();
	const target = byName("QA-Single draft");
	const detail = (await api("GET", `/api/workflows/${target.id}`)).json;
	const step = detail.steps.find((s) => s.kind !== "context");
	const r1 = page(`
		const f = fetchLog();
		await openAll(); await until(() => $("[data-workflow-groups]"));
		window.__qaT0 = Date.now();
		await search("QA-"); // every name matches: a filter is on, and the page is long enough to scroll
		const input = $("[data-workflow-search]");
		input.focus();
		const panelsBefore = expandedMap();
		window.scrollTo(0, 400);
		await sleep(100);
		return { scrollY: window.scrollY, panelsBefore, focus: document.activeElement === input };`);
	c.check(r1.focus, "the search has the focus before the change");
	const changed = await api("POST", `/api/workflows/${target.id}/steps/${step.id}/status`, { status: "failed" });
	c.equal(changed.status, 200, "the status changes through the API");
	const r2 = page(`
		const seen = await until(() => { const card = $$("[data-workflow-card]").find((el) => idOf(el) === ARGS.id); return card && card.querySelector(".badge--failed") ? Date.now() : null; }, 8000);
		const input = $("[data-workflow-search]");
		return { seen: Boolean(seen), search: input.value, focus: document.activeElement === input, scrollY: window.scrollY, panels: expandedMap() };`, { id: target.id });
	await api("POST", `/api/workflows/${target.id}/steps/${step.id}/status`, { status: "pending" });
	// The focused workflow completes: a poll moves it from Open single workflows to Finished; the focus follows it.
	const f1 = page(`
		await until(() => $$('[data-section="singles"] [data-workflow-id]').find((el) => el.getAttribute("data-workflow-id") === ARGS.id), 8000);
		const card = $$('[data-section="singles"] [data-workflow-id]').find((el) => el.getAttribute("data-workflow-id") === ARGS.id);
		card?.focus();
		return { focused: Boolean(card) && document.activeElement === card };`, { id: target.id });
	await api("POST", `/api/workflows/${target.id}/steps/${step.id}/status`, { status: "done" });
	const f2 = page(`
		const moved = await until(() => $$('[data-section="finished"] [data-workflow-id]').find((el) => el.getAttribute("data-workflow-id") === ARGS.id), 8000);
		await sleep(300);
		const a = document.activeElement;
		return { moved: Boolean(moved), focusOn: a?.getAttribute("data-workflow-id") ?? (a === document.body ? "body" : a?.tagName), inFinished: Boolean(a?.closest('[data-section="finished"]')) };`, { id: target.id });
	await api("POST", `/api/workflows/${target.id}/steps/${step.id}/status`, { status: "pending" });
	c.check(f1.focused, "the workflow's card has the focus");
	c.check(f2.moved, "a poll moves it to Finished");
	c.check(f2.focusOn === target.id && f2.inFinished, `the focus follows it to its Finished line (${JSON.stringify(f2)})`);
	c.check(r2.seen, "the change shows up within a few seconds");
	c.equal(r2.search, "QA-", "the search is kept");
	c.check(r2.focus, "the focus is kept");
	c.check(Math.abs(r2.scrollY - r1.scrollY) <= 2, `the scroll is kept (${r1.scrollY} → ${r2.scrollY})`);
	c.equal(r2.panels, r1.panelsBefore, "the panels are as they were");
	const r3 = page(`
		const f = fetchLog();
		await until(() => Date.now() - window.__qaT0 >= 11000, 15000, 200);
		const grouped = f.log.filter((x) => new URL(x.url, location.href).pathname === "/api/targets").map((x) => x.at);
		$('[data-view-option="flat"]').click();
		const flatFrom = Date.now(); await sleep(3500);
		const flat = f.log.filter((x) => x.at >= flatFrom && new URL(x.url, location.href).pathname.startsWith("/api/targets")).length;
		$('[data-view-option="grouped"]').click(); await sleep(200);
		await back();
		const railFrom = Date.now(); await sleep(2500);
		const rail = f.log.filter((x) => x.at >= railFrom && new URL(x.url, location.href).pathname.startsWith("/api/targets")).length;
		return { grouped: grouped.map((t) => t - window.__qaT0), flat, rail };`);
	const times = r3.grouped;
	c.check(times.length >= 1 && times.length <= 2, `GET /api/targets asked once or twice in 11 s of Grouped (${JSON.stringify(times)})`);
	c.check(times.every((t, i) => i === 0 || t - times[i - 1] >= 9950), `at most once every 10 s (${JSON.stringify(times)})`);
	c.equal(r3.flat, 0, "never in Flat");
	c.equal(r3.rail, 0, "never for the rail");
}

async function c13(vp, c) {
	fresh();
	page(`document.activeElement?.blur?.(); return true;`);
	fb(["raw", "press", "Alt+w"]);
	const rail = page(`await sleep(200); const first = railEl()?.querySelector("[data-workflow-card]"); return { ok: Boolean(first) && document.activeElement === first, name: first ? nameOf(first) : null };`);
	c.check(rail.ok, `the shortcut lands on the rail's first card (${rail.name})`);
	page(`await openAll(); await until(() => $("[data-workflow-groups]")); document.activeElement?.blur?.(); return true;`);
	fb(["raw", "press", "Alt+w"]);
	const onPage = page(`await sleep(200); const first = pageEl()?.querySelector("[data-workflow-list] [data-workflow-card]"); return { ok: Boolean(first) && document.activeElement === first, name: first ? nameOf(first) : null };`);
	c.check(onPage.ok, `the shortcut lands on the page's first card (${onPage.name})`);
	const sel = '[data-section="open"] [data-group-toggle]';
	const before = page(`return $('${sel}')?.getAttribute("aria-expanded");`);
	fb(["raw", "focus", sel]);
	fb(["raw", "press", "Enter"]);
	const after = page(`
		await sleep(200);
		const el = $('${sel}');
		const style = getComputedStyle(el);
		return { expanded: el.getAttribute("aria-expanded"), focused: document.activeElement === el, visible: el.matches(":focus-visible"), outline: style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0 };`);
	fb(["raw", "press", "Enter"]);
	const back_ = page(`await sleep(200); return $('${sel}')?.getAttribute("aria-expanded");`);
	c.check(before === "true" || before === "false", `the panel says aria-expanded (${before})`);
	c.equal(after.expanded, before === "true" ? "false" : "true", "Enter toggles the panel");
	c.check(after.focused && after.visible && after.outline, `the focus stays on it and shows (${JSON.stringify(after)})`);
	c.equal(back_, before, "Enter again restores it");
}

async function c14(vp, c) {
	const lantern = targetId("QA-Lantern");
	for (const status of [403, 500]) {
		fresh();
		const r = page(`
			const f = fetchLog();
			f.answers.push({ pattern: "^/api/targets", status: ARGS.status, body: { error: "qa_forced" } });
			await openAll(); await until(() => $("[data-workflow-groups]"));
			await sleep(1200);
			const panel = $('[data-group-key="target:' + ARGS.lantern + '"]');
			return {
				asked: f.log.filter((x) => x.url.startsWith("/api/targets")).length,
				panel: Boolean(panel),
				head: panel?.querySelector("[data-group-toggle]")?.innerText.replace(/\\s+/g, " ") ?? "",
				m2: panel ? cards(panel.querySelector('[data-milestone="2"]') || document.createElement("div")).length : 0,
				next: Boolean(panel?.querySelector("[data-next-milestone]")),
				errors: errorsShown(),
				groups: groups().length,
			};`, { status, lantern });
		c.check(r.asked >= 1, `GET /api/targets was asked and answered ${status}`);
		c.check(r.panel && r.head.includes("1 of 2 milestones"), `${status}: the Target panel is built from the workflows (${r.head})`);
		c.equal(r.m2, 4, `${status}: its milestone in progress with its cards`);
		c.equal(r.next, false, `${status}: no Next line`);
		c.equal(r.errors, 0, `${status}: no error shown`);
		c.check(r.groups > 3, `${status}: not an empty page`);
	}
	fresh();
	const rail = page(`
		const f = fetchLog();
		f.answers.push({ pattern: "^/api/workflows\\\\?", status: 200, body: { workflows: [] } });
		return Boolean(await until(() => railEl()?.innerText.includes("No workflows yet"), 6000));`);
	c.check(rail, "an empty list: the rail shows No workflows yet");
	fresh();
	const onPage = page(`
		const f = fetchLog();
		await openAll(); await until(() => $("[data-workflow-groups]"));
		f.answers.push({ pattern: "^/api/workflows\\\\?", status: 200, body: { workflows: [] } });
		return Boolean(await until(() => pageEl()?.innerText.includes("No workflows yet"), 6000));`);
	c.check(onPage, "an empty list: the page shows No workflows yet");
}

async function c15(vp, c) {
	fresh();
	const atlas = targetId("QA-Atlas");
	const r = page(`
		await openAll(); await until(() => $("[data-workflow-groups]"));
		await showAllFinished();
		const atlas = $('[data-group-key="target:' + ARGS.atlas + '"]');
		atlas?.querySelector("[data-group-toggle]")?.click(); await sleep(400);
		const longnames = $('[data-group-key="program:qa-longnames/8"]');
		const rect = (el) => el.getBoundingClientRect();
		const overlaps = (list) => { const out = []; for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { const a = rect(list[i]); const b = rect(list[j]); const w = Math.min(a.right, b.right) - Math.max(a.left, b.left); const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); if (w > 1 && h > 1) out.push([nameOf(list[i]), nameOf(list[j])]); } return out; };
		const outside = (list, box) => list.filter((el) => { const a = rect(el); const b = rect(box); return a.left < b.left - 1 || a.right > b.right + 1; }).map(nameOf);
		const lnCards = longnames ? $$("[data-workflow-card]", longnames) : [];
		const atlasCards = atlas ? $$("[data-workflow-card]", atlas) : [];
		const cutWithoutTooltip = [];
		for (const el of $$("*", pageEl())) {
			if (el.children.length > 0 || !el.textContent.trim()) continue;
			const s = getComputedStyle(el);
			if (s.overflowX === "visible" && s.overflowY === "visible") continue; // only an element that clips can cut its text
			const cut = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
			if (!cut || el.closest("[data-status-tabs]")) continue;
			if (!el.closest("[title]")) cutWithoutTooltip.push(el.textContent.trim().slice(0, 60));
		}
		return {
			widths: { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth },
			lnCount: lnCards.length,
			lnOverlaps: overlaps(lnCards),
			lnOutside: longnames ? outside(lnCards, longnames) : ["no panel"],
			milestones: atlas ? $$("[data-milestone]", atlas).length : 0,
			atlasOverlaps: overlaps(atlasCards),
			atlasOutside: atlas ? outside(atlasCards, atlas) : ["no line"],
			cutWithoutTooltip: cutWithoutTooltip.slice(0, 5),
		};`, { atlas });
	c.check(r.widths.sw <= r.widths.cw + 1, `the page never scrolls sideways (${r.widths.sw} > ${r.widths.cw})`);
	c.equal(r.lnCount, 8, "the 8 long-named cards");
	c.equal(r.lnOverlaps, [], "no card overlaps another");
	c.equal(r.lnOutside, [], "no card leaves its panel");
	c.equal(r.milestones, 16, "the 16 milestones of QA-Atlas, unfolded");
	c.equal(r.atlasOverlaps, [], "no overlap among them");
	c.equal(r.atlasOutside, [], "none leaves its line");
	c.equal(r.cutWithoutTooltip, [], "nothing is cut without a tooltip");
	// The rail too: no sideways scroll of the view, and cut labels keep their tooltip.
	fresh();
	const rail = page(`
		const cut = $$("[data-rail-section] > div:first-child span").filter((el) => el.scrollWidth > el.clientWidth + 1 && !el.closest("[title]")).length;
		return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, cut };`);
	c.check(rail.sw <= rail.cw + 1, `the workflows view never scrolls sideways (${rail.sw} > ${rail.cw})`);
	c.equal(rail.cut, 0, "the rail's cut labels keep a tooltip");
}

const FUNCTIONS = { C1: c1, C2: c2, C3: c3, C4: c4, C5: c5, C6: c6, C7: c7, C8: c8, C9: c9, C10: c10, C11: c11, C12: c12, C13: c13, C14: c14, C15: c15 };

// --------------------------------------------------------------------------------
// Setup: the hub, the account, the data, the browser

async function waitHealth(timeoutMs) {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		try {
			const res = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(2000) });
			if (res.ok) return true;
		} catch {
			// not up yet
		}
		await sleep(250);
	}
	return false;
}

const ACCOUNT_FILE = () => path.join(QA_HOME, "qa-workflow-groups-account.json");
async function password() {
	const status = (await api("GET", "/api/auth/status", undefined, { auth: false })).json;
	if (status?.setupCompleted === false) {
		const pw = `QA-WG-${crypto.randomBytes(18).toString("hex")}`;
		const res = await api("POST", "/api/auth/setup", { password: pw, displayName: "QA-WG operator" }, { auth: false });
		if (res.status !== 200) throw new Error(`POST /api/auth/setup → ${res.status}`);
		fs.writeFileSync(ACCOUNT_FILE(), `${JSON.stringify({ password: pw })}\n`, { mode: 0o600 });
		return pw;
	}
	if (fs.existsSync(ACCOUNT_FILE())) return JSON.parse(fs.readFileSync(ACCOUNT_FILE(), "utf8")).password;
	if (process.env.QA_PASSWORD) return process.env.QA_PASSWORD;
	refuse(`the hub already has an account this script did not create: set QA_PASSWORD (it is never printed)`);
}

function runSeed(reason) {
	const res = spawnSync(NODE, [SEED], {
		env: { ...process.env, QA_BASE_URL: BASE_URL, QA_HUB_CONFIG: HUB_CONFIG, QA_HOME },
		encoding: "utf8",
		timeout: 120_000,
	});
	const first = (res.stdout ?? "").split("\n")[0];
	process.stdout.write(`seed (${reason}): ${first || (res.stderr ?? "").trim()}\n`);
	if (res.status !== 0) throw new Error(`seed.mjs exited ${res.status}: ${(res.stderr ?? "").trim().slice(0, 300)}`);
}

async function setup() {
	if (ownHub && !(await waitHealth(60_000))) throw new Error("our hub did not come up");
	if (!ownHub && !(await waitHealth(10_000))) throw new Error(`the QA hub at ${BASE_URL} does not answer`);
	ADMIN_TOKEN = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8")).adminToken ?? "";
	if (!ADMIN_TOKEN) throw new Error("no admin token in the hub's config");
	const names = new Set(((await api("GET", "/api/workflows?archived=include")).json?.workflows ?? []).map((w) => w.name));
	const there = ["QA-Lantern planner", "QA-Atlas M16 1/1 · part-16 (finishes part 16)", "QA-Old single 8", "QA-Beacon 3/3 · docs", "QA-Dock 1/1 · crane"].every((n) => names.has(n));
	runSeed(there ? "data there: ages and states measured from now" : "data missing: seeding");
	await refresh();
	const pw = await password();
	try {
		fb(["raw", "close"], 15_000);
	} catch {
		// no earlier session
	}
	browserOpen = true;
	fb(["open", `${BASE_URL}/`]);
	const login = page(`const r = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: ARGS.pw }) }); return r.status;`, { pw });
	if (login !== 200) throw new Error(`the browser could not sign in (${login})`);
}

// --------------------------------------------------------------------------------
// Main

let cleaningUp = false;
async function cleanup() {
	if (cleaningUp) return;
	cleaningUp = true;
	closeBrowser();
	await stopOwnHub();
	if (OWN_ROOT) fs.rmSync(OWN_ROOT, { recursive: true, force: true });
}
const onSignal = () => {
	void cleanup().finally(() => process.exit(130));
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);
const watchdog = setTimeout(() => {
	process.stderr.write("the run took too long: stopping\n");
	void cleanup().finally(() => process.exit(1));
}, RUN_BUDGET_MS);

const started = Date.now();
let setupError = null;
try {
	await setup();
} catch (err) {
	setupError = String(err?.message ?? err);
}

const perCase = new Map(CASES.map(([id, title]) => [id, { id, title, viewports: {} }]));
if (!setupError) {
	try {
		for (const vp of VIEWPORTS) {
			fb(["raw", "set", "viewport", String(vp[0]), String(vp[1])]);
			for (const [id, title] of CASES) {
				const c = checker();
				const t0 = Date.now();
				try {
					await refresh();
					await FUNCTIONS[id](vp, c);
				} catch (err) {
					c.problems.push(`error: ${String(err?.message ?? err).split("\n")[0].slice(0, 300)}`);
				}
				const pass = c.problems.length === 0;
				perCase.get(id).viewports[vp[0]] = { result: pass ? "pass" : "fail", problems: c.problems, seconds: Math.round((Date.now() - t0) / 100) / 10 };
				process.stdout.write(`${pass ? "PASS" : "FAIL"} ${id} ${vp[0]}px ${title}${pass ? "" : `: ${c.problems.join("; ")}`}\n`);
			}
		}
	} finally {
		// the browser closes, also when a case throws
	}
}

await cleanup();
clearTimeout(watchdog);
const list = [...perCase.values()].map((x) => ({
	...x,
	result: VIEWPORTS.every((vp) => x.viewports[vp[0]]?.result === "pass") ? "pass" : "fail",
}));
const passed = setupError ? 0 : list.filter((x) => x.result === "pass").length;
const failed = PLANNED - passed;
fs.writeFileSync(
	RESULTS_FILE,
	`${JSON.stringify(
		{
			generatedAt: new Date().toISOString(),
			mode,
			hubPort: new URL(BASE_URL).port,
			viewports: VIEWPORTS.map(([w, h]) => `${w}x${h}`),
			browser: `free-browser session ${SESSION} (one window, closed at the end)`,
			seconds: Math.round((Date.now() - started) / 1000),
			setupError,
			planned: PLANNED,
			passed,
			failed,
			cases: list,
		},
		null,
		2,
	)}\n`,
);
if (setupError) process.stderr.write(`setup failed: ${setupError}\n`);
process.stdout.write(`QA SUMMARY planned=${PLANNED} passed=${passed} failed=${failed}\n`);
exitCode = failed === 0 ? 0 : 1;
process.exit(exitCode);

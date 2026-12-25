/**
 * The browser cases of the Target controls M3 QA: C14 (the target-server's Targets page, with the Target the
 * hub reports to it, read at each state) and C16 (the hub's own page of a Target in each state, at 390 px and
 * 1440 px). Each check reads the page itself (free-browser, its own headless Chrome, one window). Plain Node.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PRELUDE } from "../../target-controls-m1/lib/browser.mjs";
import { addStep, check, CaseFailure, linkWf, milestoneOf, planner, release, runsOfId, S, short, startWf, targetDetail, targetOf, until, workflow } from "../../target-controls-m2/lib/framework.mjs";
import { waitTsStatus } from "./target-server.mjs";
import { baselineKinds, documentedSnapshotKeys } from "./cases-a.mjs";
import { DatabaseSync } from "node:sqlite";
import { pauseActionOf, pauseOk, resumeOk, resumeTarget, wait, waitHeld, waitPauseState, writeRelinkRequired } from "./common.mjs";

const SIZES = [
	{ w: 390, h: 844 },
	{ w: 1440, h: 900 },
];
const sizeLabel = (s) => `${s.w}x${s.h}`;

function shot(c, name) {
	const file = `${c.id}-${c.size ?? "run"}-${name}.jpg`.replace(/[^A-Za-z0-9._-]+/g, "_");
	S.browser.screenshot(path.join(S.shots, file));
	c.details.shots = [...(c.details.shots ?? []), file];
}

/** Signs the browser in to a hub (the hub's own login) and opens its app. */
function signInBrowser(pair) {
	const b = S.browser;
	b.go(`${pair.hub}/`);
	const ok = b.page(`const r = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: ARGS.pw }) }); return r.status;`, { pw: pair.password }, PRELUDE);
	check(ok === 200, `the browser could not sign in to the hub (${ok})`);
}

/** Opens the hub's app, its Targets tab, and one Target; the page is then the Target's detail. */
function openTargetOnHub(pair, targetId, name) {
	const b = S.browser;
	b.go(`${pair.hub}/`);
	const ready = b.page(`return Boolean(await until(() => tabButton("Targets") || document.body.innerText.includes("Sign in") || document.body.innerText.includes("Set up"), 15000));`, {}, PRELUDE);
	check(ready, "the app did not load");
	check(b.page(`return await openTargets();`, {}, PRELUDE), "the Targets tab did not open");
	const picked = b.page(`return await pickTarget(ARGS.id);`, { id: targetId, name }, PRELUDE);
	check(picked, `the Target ${name} is in the list`);
}

/** What the Target's page shows now: its pause buttons, the block, the pill, and the page's width. */
function pageNow() {
	return S.browser.page(
		`const s = $('section[aria-label="Target"]');
		const buttons = s ? $$("button", s).map((x) => ({ text: textOf(x), disabled: x.disabled, title: x.getAttribute("title"), action: x.getAttribute("data-pause-control") })) : [];
		const pauseBlock = $("[data-pause-state]");
		const heading = pauseBlock ? textOf(pauseBlock.querySelector("b")) : null;
		const pill = s ? s.querySelector("h3 [data-status]") : null;
		return {
			pauseButtons: buttons.filter((x) => x.action || /Pause Target|Resume Target|Pausing…|Resuming…/.test(x.text)),
			allButtonTexts: buttons.map((x) => x.text),
			pauseState: pauseBlock ? pauseBlock.getAttribute("data-pause-state") : null,
			heading,
			blockText: pauseBlock ? textOf(pauseBlock) : null,
			pill: pill ? { status: pill.getAttribute("data-status"), text: textOf(pill) } : null,
			sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
			width: window.innerWidth,
		};`,
		{},
		PRELUDE,
	);
}

/** The planner's own pause: clicks Pause planner (or Resume planner), checks the label changes, and clicks back. */
function plannerToggle() {
	return S.browser.page(
		`const s = () => $('section[aria-label="Target"]');
		const find = () => $$("button", s()).find((x) => /^(Pause|Resume) planner$/.test(textOf(x)));
		const b = find(); if (!b) return null;
		const before = textOf(b); b.click(); await sleep(900);
		const after = await until(() => { const now = find(); return now && textOf(now) !== before ? textOf(now) : null; }, 15000);
		if (!after) return { before, after: null };
		find().click(); await sleep(900);
		const restored = await until(() => { const now = find(); return now && textOf(now) === before ? true : null; }, 15000);
		return { before, after, restored: Boolean(restored) };`,
		{},
		PRELUDE,
	);
}

/** Clicks a pause control twice, fast, and counts the POSTs of its route: one click, one request. */
function doubleClick(routeFragment, selector) {
	return S.browser.page(
		`if (!window.__qaCount) { window.__qaCount = { n: {}, orig: window.fetch.bind(window) };
			window.fetch = (u, i) => { const m = i && i.method ? String(i.method).toUpperCase() : "GET"; if (m === "POST" && typeof u === "string") { window.__qaCount.n[u] = (window.__qaCount.n[u] || 0) + 1; } return window.__qaCount.orig(u, i); }; }
		window.__qaCount.n = {};
		const first = document.querySelector(ARGS.selector); if (!first) return { error: "no control" };
		first.click(); first.click();
		await sleep(2500);
		const counts = Object.entries(window.__qaCount.n).filter(([u]) => u.includes(ARGS.route)).map(([u, n]) => ({ u, n }));
		return { counts };`,
		{ route: routeFragment, selector },
		PRELUDE,
	);
}

/** A fetch wrapper that drops the given fields from this Target's reads: an older hub's answer. */
function dropFields(targetId, fields) {
	return S.browser.page(
		`if (!window.__qaRaw) { window.__qaRaw = window.fetch.bind(window); }
		window.__qaDrop = { id: ARGS.id, fields: ARGS.fields };
		window.fetch = async (u, i) => {
			const r = await window.__qaRaw(u, i);
			const d = window.__qaDrop;
			if (d && typeof u === "string" && u.includes("/api/targets/" + d.id) && !u.includes("/api/targets/" + d.id + "/")) {
				const j = await r.clone().json();
				if (j && j.target) for (const f of d.fields) delete j.target[f];
				return new Response(JSON.stringify(j), { status: r.status, headers: { "content-type": "application/json" } });
			}
			return r;
		};
		return true;`,
		{ id: targetId, fields },
		PRELUDE,
	);
}

function restoreFetch() {
	return S.browser.page(`if (window.__qaRaw) { window.fetch = window.__qaRaw; window.__qaDrop = null; } return true;`, {}, PRELUDE);
}

// C14 -----------------------------------------------------------------------------------

/** Signs the browser in to the target-server and opens its Targets tab. */
function tsOpenTargets(ts) {
	S.browser.go(`${ts.base}/`);
	const status = S.browser.page(
		`const r = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: ARGS.email, password: ARGS.password }) }); return r.status;`,
		{ email: ts.email, password: ts.password },
		PRELUDE,
	);
	check(status === 200, `the browser could not sign in to target-server (${status})`);
	S.browser.go(`${ts.base}/`);
	const opened = S.browser.page(
		`const ok = await until(() => tabButton("Targets"), 20000); if (!ok) return false; ok.click(); await sleep(800); return Boolean(await until(() => { const t = document.querySelector(".dash-tab--active"); return t && t.textContent.trim() === "Targets"; }, 15000));`,
		{},
		PRELUDE,
	);
	check(opened, "the Targets tab of target-server did not open");
}

/** The Targets page's row of one Target now: its text, the pause controls on the page, the page's width. */
function tsRow(name) {
	return S.browser.page(
		`const found = await until(() => document.body.innerText.includes(ARGS.name), 15000); if (!found) return { found: false };
		const rows = [...document.querySelectorAll("tr, li, article, [class*=card], [class*=row], div")].filter((e) => e.innerText && e.innerText.includes(ARGS.name));
		const el = rows.sort((a, b) => a.innerText.length - b.innerText.length)[0];
		const controls = [...document.querySelectorAll("button")].map((x) => x.textContent.trim()).filter((t) => /Pause Target|Resume Target|Pause planner|Resume planner/.test(t));
		const all = document.body.innerText.split(String.fromCharCode(10)).map((l) => l.trim()).filter(Boolean); const at = all.findIndex((l) => l.includes(ARGS.name)); const windowText = at < 0 ? "" : all.slice(at, at + 4).join(" ").toLowerCase();
		return { found: true, text: windowText, controls, sideways: document.documentElement.scrollWidth > window.innerWidth + 1 };`,
		{ name },
		PRELUDE,
	);
}

/**
 * What the target-server stored for this run, read from its own temporary database (never a real one): every kind is one
 * the hub sends on main, and every target.snapshot has exactly the keys docs/targets.md documents.
 */
function storedEventProblems(ts) {
	const db = new DatabaseSync(ts.dbPath, { readOnly: true });
	try {
		const rows = db.prepare("SELECT kind, data FROM events").all();
		const known = baselineKinds();
		const problems = [];
		const unknown = [...new Set(rows.map((r) => r.kind))].filter((kind) => !known.has(kind));
		if (unknown.length > 0) problems.push(`the target-server stored kinds that main does not send: ${unknown.join(", ")}`);
		const want = JSON.stringify(documentedSnapshotKeys());
		const snapshots = rows.filter((r) => r.kind === "target.snapshot");
		if (snapshots.length === 0) problems.push("no target.snapshot was stored");
		const wrong = snapshots.map((r) => Object.keys(JSON.parse(r.data ?? "{}") ?? {}).sort()).find((keys) => JSON.stringify(keys) !== want);
		if (wrong) problems.push(`a stored target.snapshot has the keys ${wrong.join(", ")}, not the documented ones`);
		return problems;
	} finally {
		db.close();
	}
}

/**
 * C14 on ../target-server itself (`ts`, run from its folder): the Targets API across active, paused, active again and
 * achieved; the events it stored for the run; and its Targets page at 390x844 and 1440x900 in each of those states,
 * with no pause control on the page.
 */
export async function c14(c, pair, ts) {
	const p = await planner(c, pair, "c14 planner", []);
	const t = await targetOf(c, pair, "C14 target", { status: "active", planner: p.id });
	const name = `QA-TC-${c.id}-C14 target`;
	const fails = Object.fromEntries(SIZES.map((s) => [s.w, []]));
	const reads = [];

	// The Targets page at this state, at each size: the Target's row shows the status, and no pause control is on the page.
	const pageAt = async (status, tag = status) => {
		for (const size of SIZES) {
			c.size = sizeLabel(size);
			try {
				S.browser.viewport(size.w, size.h);
				tsOpenTargets(ts);
				const row = await until(`the row shows ${status}`, async () => {
					const r = tsRow(name);
					return r.found && r.text.includes(status) ? r : null;
				}, 40_000).catch(() => tsRow(name));
				if (!row.found) throw new CaseFailure(`the Target is not on the Targets page at ${status}`);
				if (!row.text.includes(status)) throw new CaseFailure(`the row says ${short(row.text.slice(0, 120))}, not ${status}`);
				if (row.controls.length > 0) throw new CaseFailure(`the page has pause controls: ${short(row.controls)}`);
				if (row.sideways) throw new CaseFailure("the Targets page scrolls sideways");
				shot(c, `targets-${tag}`);
			} catch (err) {
				fails[size.w].push(`${status}: ${err.message}`);
			}
		}
	};

	reads.push(await waitTsStatus(ts, t, ["active"], "the Target after it is created", 120_000));
	check(reads[0].status === "active" && reads[0].plannerPaused === false, `target-server shows the Target active: ${short(reads[0])}`);
	await pageAt("active");
	await pauseOk(pair, t, "pause the Target");
	reads.push(await waitTsStatus(ts, t, ["paused"], "after the pause", 120_000));
	await pageAt("paused");
	await resumeOk(pair, t, "resume the Target");
	reads.push(await waitTsStatus(ts, t, ["active"], "after the resume", 120_000));
	await pageAt("active", "active-again");
	check((await pair.api("PATCH", `/api/targets/${t}`, { status: "achieved" })).status === 200, "mark the Target achieved");
	reads.push(await waitTsStatus(ts, t, ["achieved"], "after it is achieved", 120_000));
	await pageAt("achieved");
	c.details.tsStatuses = reads.map((r) => r.displayStatus);
	// The target-server accepted every event the hub sent (its ingest log): none rejected, so no event kind it refuses.
	const ingest = fs.readFileSync(ts.logPath, "utf8").split(String.fromCharCode(10)).filter((l) => /ingest from/.test(l));
	let acked = 0;
	let rejected = 0;
	for (const line of ingest) {
		const m = /\((\d+) acked, (\d+) rejected\)/.exec(line);
		if (m) {
			acked += Number(m[1]);
			rejected += Number(m[2]);
		}
	}
	c.details.ingest = { acked, rejected };
	const ingestProblem = acked > 0 && rejected === 0 ? null : `the target-server ingest: ${acked} acked, ${rejected} rejected`;
	const apiProblems = [ingestProblem, ...storedEventProblems(ts)].filter(Boolean);
	c.size = null;
	c.record("api", apiProblems.length === 0, apiProblems.length > 0 ? apiProblems.join("; ") : null);

	for (const size of SIZES) {
		c.size = sizeLabel(size);
		const problems = fails[size.w];
		if (problems.length > 0) c.record(sizeLabel(size), false, problems.join("; "));
		else c.record(sizeLabel(size), true, null);
	}
	c.size = null;
	restoreFetch();
}

// C16 -----------------------------------------------------------------------------------

/** One Target of a state, with its planner; `hold` starts a linked workflow whose first step is in flight. */
async function stateTarget(c, pair, tag, status, { hold = false } = {}) {
	const p = await planner(c, pair, `c16 ${tag} planner`, [`[[QA-FAKE id=c16-${tag}-planner]] the planner's step`]);
	const t = await targetOf(c, pair, `C16 ${tag}`, { status, planner: p.id });
	const out = { t, planner: p.id };
	if (hold) {
		const m = await milestoneOf(pair, t, `C16 ${tag} milestone`);
		const w = await workflow(c, pair, `c16 ${tag} work`);
		await linkWf(pair, w.id, m);
		out.a = await addStep(pair, w.id, `[[QA-FAKE id=c16-${tag}-a hold]] the work in flight`);
		out.b = await addStep(pair, w.id, `[[QA-FAKE id=c16-${tag}-b]] the next step, held as the turn`);
		check((await startWf(pair, w.id, [out.a, out.b])).status === 200, `start the work of ${tag}`);
	}
	return out;
}

/**
 * What each state shows: the pause control (pause, resume, or none), the block's heading, the pill, and whether a
 * Start Target button may show (a draft offers its Start; a paused or pausing Target offers none).
 */
const STATE_EXPECT = {
	draft: { action: null, heading: null, pill: "draft", start: true },
	active: { action: "pause", heading: null, pill: "active", start: null },
	pausing: { action: "resume", heading: "Pausing", pill: "pausing", start: false },
	paused: { action: "resume", heading: "Paused", pill: "paused", start: false },
	resuming: { action: "pause", heading: "Resuming", pill: "active", start: null },
	resumed: { action: "pause", heading: null, pill: "active", start: null },
	achieved: { action: null, heading: null, pill: "achieved", start: false },
	abandoned: { action: null, heading: null, pill: "abandoned", start: false },
	archived: { action: null, heading: null, pill: "active", start: null },
};

export async function c16(c, pair) {
	// The Targets of each state, set up on the hub before their pages are read.
	const T = {};
	T.draft = await stateTarget(c, pair, "draft", "draft");
	T.active = await stateTarget(c, pair, "active", "active");
	T.pausing = await stateTarget(c, pair, "pausing", "active", { hold: true });
	T.paused = await stateTarget(c, pair, "paused", "active", { hold: true });
	T.resuming = await stateTarget(c, pair, "resuming", "active", { hold: true });
	T.resumed = T.resuming;
	T.achieved = await stateTarget(c, pair, "achieved", "achieved");
	T.abandoned = await stateTarget(c, pair, "abandoned", "abandoned");
	T.archived = await stateTarget(c, pair, "archived", "active");
	check((await pair.api("PATCH", `/api/targets/${T.archived.t}`, { archived: true })).status === 200, "archive the archived Target");
	// The press Targets, one per size, so each press changes its own Target.
	const press = {};
	for (const size of SIZES) {
		press[size.w] = {
			active: await stateTarget(c, pair, `press-active-${size.w}`, "active"),
			paused: await stateTarget(c, pair, `press-paused-${size.w}`, "active", { hold: true }),
		};
	}

	// Runs in flight: the pausing Target keeps its run until its page is read; the paused and the press Targets
	// finish theirs now, so their turns are held; the resuming Target is paused (its resume comes once the broker is down).
	await pauseOk(pair, T.pausing.t, "pausing: pause with a run in flight");
	await pauseOk(pair, T.paused.t, "paused: pause with a run in flight");
	await pauseOk(pair, T.resuming.t, "resuming: pause with a run in flight");
	for (const size of SIZES) await pauseOk(pair, press[size.w].paused.t, "press target: pause with a run in flight");
	await until("the runs are in flight", () => runsOfId("c16-pausing-a").length >= 1 && runsOfId("c16-paused-a").length >= 1 && runsOfId("c16-resuming-a").length >= 1, 120_000);
	release("c16-paused-a");
	release("c16-resuming-a");
	for (const size of SIZES) release(`c16-press-paused-${size.w}-a`);
	await waitHeld(pair, T.paused.t, (h) => h.some((x) => x.kind === "exec" && x.stepId === null), "paused: the turn is held");
	await waitHeld(pair, T.resuming.t, (h) => h.some((x) => x.kind === "exec" && x.stepId === null), "resuming: the turn is held");
	check((await pair.api("POST", `/api/targets/${T.paused.t}/log`, { kind: "operator", message: "C16 note while paused" })).status === 201, "queue a note while paused");
	await until("the note is queued", async () => ((await targetDetail(pair, T.paused.t)).queuedWakes ?? []).length >= 1, 30_000);

	const rows = [];
	const stateCheck = async (size, state, expect) => {
		openTargetOnHub(pair, T[state].t, `QA-TC-C16 ${state}`);
		const now = await until(`the page shows ${state}`, () => {
			const n = pageNow();
			return n && (expect.heading === null ? n.pill?.status === expect.pill || n.pill?.text?.toLowerCase() === expect.pill : n.heading === expect.heading) ? n : null;
		}, 20_000).catch(() => pageNow());
		const problems = [];
		const pauseBtn = now.pauseButtons.filter((x) => x.action);
		const actionOf = pauseBtn.length === 0 ? null : pauseBtn[0].action;
		if (actionOf !== expect.action) problems.push(`the pause control is ${actionOf} (expected ${expect.action})`);
		if (pauseBtn.length > 1) problems.push("both controls are shown");
		if (expect.action === "resume" && pauseBtn[0] && !/Resume Target|Resuming/.test(pauseBtn[0].text)) problems.push(`the button says ${pauseBtn[0].text}`);
		if (expect.action === "pause" && pauseBtn[0] && !/Pause Target|Pausing/.test(pauseBtn[0].text)) problems.push(`the button says ${pauseBtn[0].text}`);
		if (expect.heading && now.heading !== expect.heading) problems.push(`the block says ${now.heading} (expected ${expect.heading})`);
		if (expect.start === false && now.allButtonTexts.includes("Start Target")) problems.push("a Start Target button is shown here");
		if (expect.start === true && !now.allButtonTexts.includes("Start Target")) problems.push("a draft has no Start Target");
		if (now.pill?.status !== expect.pill && now.pill?.text?.toLowerCase() !== expect.pill) problems.push(`the pill says ${now.pill?.text} (expected ${expect.pill})`);
		if (now.sideways) problems.push("the page scrolls sideways");
		const pl = plannerToggle();
		if (pl && pl.after === null) problems.push("the planner's own pause does not work here");
		if (pl && pl.restored === false) problems.push("the planner's pause did not toggle back");
		shot(c, `state-${state}-${sizeLabel(size)}`);
		rows.push({ size: sizeLabel(size), state, action: actionOf, heading: now.heading, pill: now.pill?.text ?? null });
		if (problems.length > 0) throw new CaseFailure(`${state}: ${problems.join("; ")}`);
	};
	// Every state read at one size, the page's own checks first; a failure of one state fails this size.
	const readStates = async (size, states) => {
		const label = sizeLabel(size);
		c.size = label;
		const failures = [];
		S.browser.viewport(size.w, size.h);
		signInBrowser(pair);
		for (const state of states) {
			try {
				await stateCheck(size, state, STATE_EXPECT[state]);
			} catch (err) {
				restoreFetch();
				failures.push(err instanceof CaseFailure || err instanceof Error ? err.message : String(err));
			}
		}
		return failures;
	};

	// Phase A: the broker is up. Every state but the resuming and the resumed ones, the presses, the workflow's line,
	// and a detail without pauseAction, each at 390 px and 1440 px.
	const phaseA = ["draft", "active", "pausing", "paused", "achieved", "abandoned", "archived"];
	for (const size of SIZES) {
		const failures = await readStates(size, phaseA);
		if (failures.length > 0) c.record(sizeLabel(size), false, failures.join("; "));
		else c.record(sizeLabel(size), true, null);
	}
	for (const size of SIZES) {
		const label = sizeLabel(size);
		c.size = label;
		try {
			S.browser.viewport(size.w, size.h);
			signInBrowser(pair);
			openTargetOnHub(pair, press[size.w].active.t, `QA-TC-C16 press-active-${size.w}`);
			const pressed = doubleClick("/pause", `[data-pause-control="pause"]`);
			check(pressed.counts?.length === 1 && pressed.counts[0].n === 1, `a double click on Pause Target sends one request: ${short(pressed)}`);
			await until("the pause took effect", async () => ["pausing", "paused"].includes((await targetDetail(pair, press[size.w].active.t)).pause?.state), 30_000);
			openTargetOnHub(pair, press[size.w].paused.t, `QA-TC-C16 press-paused-${size.w}`);
			await until("the press target is paused", async () => (await pauseActionOf(pair, press[size.w].paused.t)) === "resume", 30_000);
			const resumed = doubleClick("/resume", `[data-pause-control="resume"]`);
			check(resumed.counts?.length === 1 && resumed.counts[0].n === 1, `a double click on Resume Target sends one request: ${short(resumed)}`);
			await until("the resume took effect", async () => (await targetDetail(pair, press[size.w].paused.t)).pause?.state !== "paused", 30_000);
			shot(c, `press-done-${label}`);
			c.record(label, true, null);
		} catch (err) {
			restoreFetch();
			c.record(label, false, err instanceof CaseFailure || err instanceof Error ? err.message : String(err));
		}
	}
	{
		// The workflow's line (at 1440 px): a workflow of the paused Target says nothing new starts there, with a link.
		const label = sizeLabel(SIZES[1]);
		c.size = label;
		try {
			S.browser.viewport(SIZES[1].w, SIZES[1].h);
			signInBrowser(pair);
			openTargetOnHub(pair, T.paused.t, "QA-TC-C16 paused");
			const line = S.browser.page(
				`const first = $("[data-pause-state] button"); if (!first) return { error: "no workflow line button" };
				first.click(); const ok = await until(() => document.querySelector("[data-target-paused]"), 15000);
				return ok ? { text: textOf(ok) } : { error: "no line on the workflow page" };`,
				{},
				PRELUDE,
			);
			check(line.text && /nothing new starts here until the Target is resumed/.test(line.text), `the workflow's page says its Target is paused: ${short(line)}`);
			shot(c, "workflow-line");
			c.record(label, true, null);
		} catch (err) {
			restoreFetch();
			c.record(label, false, err instanceof CaseFailure || err instanceof Error ? err.message : String(err));
		}
	}
	for (const size of SIZES) {
		const label = sizeLabel(size);
		c.size = label;
		try {
			S.browser.viewport(size.w, size.h);
			signInBrowser(pair);
			openTargetOnHub(pair, T.paused.t, "QA-TC-C16 paused");
			dropFields(T.paused.t, ["pauseAction"]);
			await wait(3000);
			const noAction = pageNow();
			check(noAction.pauseButtons.filter((x) => x.action).length === 0, "a detail with pause and no pauseAction shows no pause control");
			dropFields(T.paused.t, ["pause", "pauseAction"]);
			await wait(3000);
			const neither = pageNow();
			check(neither.pauseButtons.filter((x) => x.action).length === 0 && neither.pauseState === null, "a detail with neither field shows no pause control and no block");
			restoreFetch();
			const errs = S.browser.errors();
			check(!/Uncaught/i.test(String(errs ?? "")), `the page has no uncaught error: ${short(errs)}`);
			c.record(label, true, null);
		} catch (err) {
			restoreFetch();
			c.record(label, false, err instanceof CaseFailure || err instanceof Error ? err.message : String(err));
		}
	}

	// The pausing Target's run ends now (the broker is up, so its callback arrives): the Target is paused.
	release("c16-pausing-a");
	await waitPauseState(pair, T.pausing.t, "paused", "the pausing Target's run ends", 120_000);

	// Phase B: the broker goes down; the resume of the resuming Target waits, and its page says so.
	await pair.stopBroker();
	await resumeOk(pair, T.resuming.t, "resuming: resume with the broker down");
	await until("the Target waits for the broker", async () => (await targetDetail(pair, T.resuming.t)).pause?.state === "resuming", 60_000);
	for (const size of SIZES) {
		const label = sizeLabel(size);
		const failures = await readStates(size, ["resuming"]);
		if (failures.length > 0) c.record(label, false, failures.join("; "));
		else c.record(label, true, null);
	}

	// Phase C: the broker answers again; the work goes on by itself, and the page shows the Target active again.
	await pair.restartBroker();
	await until("the resuming Target is released", async () => (await targetDetail(pair, T.resuming.t)).pause === null, 120_000);
	for (const size of SIZES) {
		const label = sizeLabel(size);
		const failures = await readStates(size, ["resumed"]);
		if (failures.length > 0) c.record(label, false, failures.join("; "));
		else c.record(label, true, null);
	}
	c.size = null;
	c.details.states = rows.length;
}

// C16, the permission part -----------------------------------------------------------------

/**
 * Without the permission, the page's pause control is disabled and its tooltip names what is missing. The pair's owner
 * mode is read-only (relink required), so the page reads that no permission is granted; the Target is paused before
 * that, so the Resume Target control is the one to check, at 390 px and 1440 px.
 */
export async function c16Permission(c, pair) {
	const t = await targetOf(c, pair, "C16 permission target", { status: "active" });
	await pauseOk(pair, t, "pause before the permission is lost");
	writeRelinkRequired(pair);
	for (const size of SIZES) {
		const label = sizeLabel(size);
		c.size = label;
		try {
			S.browser.viewport(size.w, size.h);
			signInBrowser(pair);
			openTargetOnHub(pair, t, "QA-TC-C16-C16 permission target");
			const now = await until("the page shows the paused Target", () => {
				const n = pageNow();
				return n && n.heading === "Paused" ? n : null;
			}, 20_000).catch(() => pageNow());
			const resume = now.pauseButtons.find((x) => x.action === "resume");
			check(resume, `the page offers Resume Target: ${short(now.allButtonTexts)}`);
			check(resume.disabled === true, `without the permission the button is disabled: ${short(resume)}`);
			check(typeof resume.title === "string" && /Requires client\.targets\.manage/.test(resume.title), `the tooltip names what is missing: ${short(resume.title)}`);
			check(!now.pauseButtons.some((x) => x.action === "pause"), "no Pause Target control beside it");
			shot(c, `permission-${label}`);
			c.record(label, true, null);
		} catch (err) {
			restoreFetch();
			c.record(label, false, err instanceof CaseFailure || err instanceof Error ? err.message : String(err));
		}
	}
	c.size = null;
}

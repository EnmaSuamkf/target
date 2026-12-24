/**
 * C14 of the Target controls M2 QA (browser): the page of a paused Target, at 390 px and 1440 px.
 * It runs in the one window of the browser (free-browser, its own headless Chrome), closed when the
 * case ends. Plain Node, built-ins only.
 */
import * as path from "node:path";
import { PRELUDE } from "../../target-controls-m1/lib/browser.mjs";
import { check, CaseFailure, eqJson, linkWf, milestoneOf, pauseTarget, planner, S, short, sleep, targetDetail, targetOf, until } from "./framework.mjs";

const SIZES = [
	{ w: 390, h: 844 },
	{ w: 1440, h: 900 },
];

function shot(c, name) {
	const file = `${c.id}-${c.size ?? "run"}-${name}.jpg`.replace(/[^A-Za-z0-9._-]+/g, "_");
	S.browser.screenshot(path.join(S.shots, file));
	c.details.shots = [...(c.details.shots ?? []), file];
	return file;
}

/** Signs the browser in with the pair's account (the hub's own login), once per pair. */
function openApp(pair) {
	const b = S.browser;
	if (!pair.signedIn) {
		b.go(`${pair.hub}/`);
		const res = b.page(`const r = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: ARGS.pw }) }); return r.status;`, { pw: pair.password }, PRELUDE);
		check(res === 200, `the browser could not sign in (${res})`);
		pair.signedIn = true;
	}
	b.go(`${pair.hub}/`);
	const ready = b.page(`return Boolean(await until(() => tabButton("Targets") || document.body.innerText.includes("Sign in") || document.body.innerText.includes("Set up"), 15000));`, {}, PRELUDE);
	check(ready, "the app did not load");
}

function goTargets(pair, targetId, name) {
	openApp(pair);
	const opened = S.browser.page(`return await openTargets();`, {}, PRELUDE);
	check(opened, "the Targets tab did not open");
	const picked = S.browser.page(`return await pickTarget(ARGS.id);`, { id: targetId, name }, PRELUDE);
	check(picked, `the Target ${targetId} is not in the list`);
}

/** The Target's page as the browser sees it now. */
function pageState() {
	return S.browser.page(
		`const s = $('section[aria-label="Target"]'); const text = s ? s.innerText.replace(/\\s+/g, " ") : "";
		const buttons = s ? $$("button", s).map((b) => textOf(b)) : [];
		const wakes = $('section[aria-label="Queued wakes"]');
		return { text, buttons, wakesText: wakes ? textOf(wakes) : null,
			sideways: document.documentElement.scrollWidth > window.innerWidth + 1, innerWidth: window.innerWidth };`,
		{},
		PRELUDE,
	);
}

/** Makes the page's next detail reads come without the `pause` field (an older hub's answer). */
function stripPauseFromReads(id) {
	return S.browser.page(
		`if (!window.__qaFetch) { window.__qaFetch = window.fetch.bind(window); }
		window.__qaStripId = ARGS.id;
		window.fetch = async (u, i) => {
			const r = await window.__qaFetch(u, i);
			if (typeof u === "string" && window.__qaStripId && u.includes("/api/targets/" + window.__qaStripId) && !u.includes("/api/targets/" + window.__qaStripId + "/")) {
				const j = await r.clone().json();
				if (j && j.target) delete j.target.pause;
				return new Response(JSON.stringify(j), { status: r.status, headers: { "content-type": "application/json" } });
			}
			return r;
		};
		return true;`,
		{ id },
		PRELUDE,
	);
}

function restoreFetch() {
	return S.browser.page(`if (window.__qaFetch) { window.fetch = window.__qaFetch; window.__qaStripId = null; } return true;`, {}, PRELUDE);
}

export async function c14(c, pair) {
	// The data: a planner, a Target with a milestone and a linked workflow, paused, with a note queued.
	const p = await planner(c, pair, "c14 planner", [`[[QA-FAKE id=c14-p]] planner work`]);
	const t = await targetOf(c, pair, "C14 target", { status: "active", planner: p.id });
	const m = await milestoneOf(pair, t, "C14 milestone");
	const w = await planner(c, pair, "c14 linked", [`[[QA-FAKE id=c14-w]] linked work`]);
	await linkWf(pair, w.id, m);
	check((await pauseTarget(pair, t)).json.paused === true, "pause the Target");
	check((await pair.api("POST", `/api/targets/${t}/log`, { kind: "operator", message: "Queued while paused." })).status === 201, "queue a note");
	await until("the note is queued", async () => (await targetDetail(pair, t)).queuedWakes.length === 1, 30_000);

	const sizes = [];
	for (const size of SIZES) {
		const label = `${size.w}x${size.h}`;
		c.size = label;
		try {
			S.browser.viewport(size.w, size.h);
			goTargets(pair, t, `QA-TC-${c.id}-C14 target`);
			// The page says Paused, the queued note says so, and no Target button is shown.
			const paused = await until("the page shows the paused Target", () => {
				const st = pageState();
				return st.text.includes("paused") || st.text.toLowerCase().includes("paused") ? st : null;
			}, 20_000);
			check(/paused/i.test(paused.text), `the page shows Paused: ${short(paused.text.slice(0, 160))}`);
			check(paused.wakesText && paused.wakesText.includes("The Target is paused: these go out, in order, when it is resumed."), `the queued note says the Target is paused: ${short(paused.wakesText)}`);
			const problems = [];
			for (const forbidden of ["Start Target", "Pause Target", "Resume Target"]) {
				if (paused.buttons.some((b) => b === forbidden)) problems.push(`a ${forbidden} button is on the page of a paused Target`);
			}
			if (paused.sideways) problems.push("the page scrolls sideways");
			shot(c, "paused");
			// The planner's own pause and resume work while the Target is paused.
			const toggle = (from, to) =>
				S.browser.page(
					`const s = $('section[aria-label="Target"]'); const b = $$("button", s).find((x) => textOf(x) === ARGS.from); if (!b) return "missing"; b.click(); await sleep(600);
					const ok = await until(() => $$("button", $('section[aria-label="Target"]')).some((x) => textOf(x) === ARGS.to), 15000); return ok ? "ok" : "stuck";`,
					{ from, to },
					PRELUDE,
				);
			if (toggle("Pause planner", "Resume planner") !== "ok") problems.push("Pause planner does not work while the Target is paused");
			if (toggle("Resume planner", "Pause planner") !== "ok") problems.push("Resume planner does not work while the Target is paused");
			check((await targetDetail(pair, t)).pause !== null, "the Target is still paused after the planner's toggles");
			// A detail without `pause` (an older hub's answer): the page works as before, with no paused block.
			stripPauseFromReads(t);
			S.browser.page(`window.__qaStripId = ARGS.id; const r = await fetch("/api/targets/" + ARGS.id, { headers: { accept: "application/json" } }); return r.status;`, { id: t }, PRELUDE);
			await sleep(3000);
			const older = pageState();
			if (!older.wakesText || !older.wakesText.includes("On their way to the planner.")) problems.push(`a detail without pause gets the ordinary queued note: ${short(older.wakesText)}`);
			if (older.sideways) problems.push("a sideways scroll without pause");
			restoreFetch();
			S.browser.errors();
			if (problems.length > 0) throw new CaseFailure(problems.join("; "));
			sizes.push(label);
			c.record(label, true, null);
		} catch (err) {
			c.record(label, false, err instanceof CaseFailure || err instanceof Error ? err.message : String(err));
		}
	}
	c.size = null;
	c.details.sizes = sizes;
	await sleep(100);
}

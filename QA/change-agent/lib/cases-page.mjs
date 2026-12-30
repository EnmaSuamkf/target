/**
 * Cases C15 and C16 of the change-agent QA: the page, in its own browser, at 390x844 and at 1440x900. They need the built
 * page: the runner runs them when hub/ui/dist/index.html is newer than every file of hub/ui/src, and otherwise they are
 * NOT RUN (and the exit code is not zero). They share one browser window, so they run one after the other. Each check reads
 * the page's own elements, what the page sent, and the hub's answers. The screenshots are for a person to look at.
 *
 * The older hub (C15): the page is served through a proxy in front of the hub, which takes the keys an older hub does not
 * have out of every JSON answer of the API: agentChange, recoveryRunner and ranWith, and the workflowAgents marker of
 * GET /api/runners. A change of window.fetch would be lost with the page's reload, so the removal is done on the wire.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { check, same, short, until as untilTrue, wait } from "./check.mjs";
import { CODEX, addStep, callsOf, createWorkflow, detailOf, makePipeline, patchAgent, release, startSteps, stepOf, waitDone, waitHeldCount, waitStep } from "./flow.mjs";
import { CODEX_MODEL, freePort } from "./stack.mjs";
import { CODEX_LEVELS } from "./cases-c.mjs";
import { clearErrors, evaluate, fb, openPage, pageErrors, shot, stopBrowser, until } from "./browser.mjs";

const SIZES = [
	{ name: "390x844", width: 390, height: 844 },
	{ name: "1440x900", width: 1440, height: 900 },
];

/** The efforts codex has, written here (effort.ts): the picker of codex lists them after the CLI default. */
const CODEX_EFFORT_OPTIONS = ["CLI default", ...CODEX_LEVELS.split(", ")];
/** The agents as the page names them, in the hub's order (GET /api/runners). free-code is not installed in the QA stack. */
const AGENT_LABELS = ["Claude Code", "free-code (not installed)", "Cursor Agent", "GitHub Copilot", "OpenAI Codex"];
/**
 * The second line of each of those agents while the workflow runs on claude. free-code and cursor take their effort in the
 * model id: the hub sends an empty level list for both (`efforts` in GET /api/runners).
 */
const AGENT_NOTES = ["Current agent", "Effort goes in the model id", "Effort goes in the model id", "New conversation, with a handoff", "New conversation, with a handoff"];
/** What an older hub does not send: the page must draw none of the new controls without them. */
const OLDER_HUB_NO_KEYS = ["agentChange", "recoveryRunner", "ranWith", "workflowAgents"];
/** The agent line of a step that ran on codex with its model and level (stepAgentLine: "agent · model · level effort"). */
const CODEX_STEP_LINE = `OpenAI Codex · ${CODEX_MODEL} · high effort`;
/** The agent line of a step that ran on claude with the CLI's own model and level (stepAgentLine: the agent's label). */
const CLAUDE_STEP_LINE = "Claude Code";

const AGENT = "[data-workflow-agent]";
const RECOVERY = "[data-workflow-recovery-agent]";
const RETRY = "[data-retry-with-agent]";

let loads = 0;
/** The password of the account that the first page of a temporary hub creates (its first-run setup). */
const PASSWORD = "QA-change-agent-throwaway";
/**
 * Loads a page of the hub, signed in: a login session (the first-run setup on a fresh hub), and the pair's admin token,
 * which the page keeps in localStorage. The address gets a
 * new query each time: with only another hash the browser stays in the same document, and the page would not load again.
 */
async function openSigned(pair, hash, size, origin = pair.hub) {
	loads += 1;
	await openPage(`${origin}/?qa=${loads}`, size.width, size.height);
	const signed = await evaluate(`(async () => {
		localStorage.setItem("targetAdminToken", ${JSON.stringify(pair.token)});
		if ((await fetch("/api/auth/me")).ok) return 200;
		const { setupCompleted } = await (await fetch("/api/auth/status")).json();
		const res = await fetch(setupCompleted ? "/api/auth/login" : "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: ${JSON.stringify(PASSWORD)} }) });
		return res.status;
	})()`);
	same(signed, 200, "the page signs in");
	loads += 1;
	await openPage(`${origin}/?qa=${loads}${hash}`, size.width, size.height);
	await until("the page is signed in", `[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Targets")`, 60_000);
	// What the page sends from now on: every request that is not a GET, and how many times it listed the models.
	await evaluate(`(() => { window.__qaSent = []; window.__qaModelLists = 0; const real = window.fetch; window.fetch = async (...args) => { const url = String(args[0]?.url ?? args[0]); const method = String(args[1]?.method ?? "GET").toUpperCase(); if (url.includes("/api/runners?models=1")) window.__qaModelLists += 1; if (method !== "GET") window.__qaSent.push({ method, path: new URL(url, location.href).pathname, body: args[1]?.body ? JSON.parse(args[1].body) : null }); return real(...args); }; return true; })()`);
}

/** Opens a workflow's page and waits for its steps. */
async function openWorkflow(pair, wf, size, origin = pair.hub) {
	await openSigned(pair, `#/w/${wf.id}`, size, origin);
	await until("the workflow's page is drawn with its steps", `!!document.querySelector("li[data-step-id]")`, 60_000);
}

/** The requests of one method and path end that the page sent since it was loaded. */
const sentBy = async (method, end) => (await evaluate(`window.__qaSent`)).filter((r) => r.method === method && r.path.endsWith(end));
/** The browser's answers come with their keys sorted: a value with its keys in one order, to compare what the page sent. */
const sorted = (value) => {
	if (Array.isArray(value)) return value.map(sorted);
	if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
	return value;
};

/** Sets a select's value the way a person's choice does (React sees the change event). */
const choose = async (selector, value) => {
	const got = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el || el.disabled) return "missing"; const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("change", { bubbles: true })); return el.value; })()`);
	same(got, value, `the choice ${JSON.stringify(value)} is in ${selector}`);
};

/** Types into an input the way a person does (React sees the input event). */
const type = (selector, value) =>
	evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return "missing"; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); return el.value; })()`);

/** Clicks the enabled button whose aria-label or text is exactly the text, inside `scope` when given. */
async function click(label, scope = "body") {
	const got = await evaluate(`(() => { const root = document.querySelector(${JSON.stringify(scope)}); const el = root && [...root.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim() === ${JSON.stringify(label)}); if (!el) return "missing"; if (el.disabled) return "disabled"; el.click(); return "clicked"; })()`);
	same(got, "clicked", `the button ${JSON.stringify(label)} in ${scope}`);
}

const textOf = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent.trim() : null; })()`);
const existsIn = (selector) => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
const valueOf = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.value : null; })()`);
/** The card's rows as the page draws them: each row's key, its label, its value, its whole text and its Change button. */
const rowsOf = () => evaluate(`[...document.querySelectorAll("[data-agent-row]")].map((row) => ({ key: row.dataset.agentRow, label: row.children[0].textContent.trim(), value: row.children[1].textContent.trim(), text: row.textContent.trim(), change: row.querySelector("button")?.getAttribute("aria-label") ?? null }))`);
/** Chooses a radio of a group by its value, the way a person's click does (React sees the change event). */
const pickRadio = async (group, value) => {
	const got = await evaluate(`(() => { const el = document.querySelector('input[name="${group}"][value="${value}"]'); if (!el || el.disabled) return "missing"; el.click(); return document.querySelector('input[name="${group}"]:checked')?.value ?? "none"; })()`);
	same(got, value, `the choice ${JSON.stringify(value)} is in ${group}`);
};
/** The value of the checked radio of a group. */
const checkedRadio = (group) => evaluate(`document.querySelector('input[name="${group}"]:checked')?.value ?? null`);
/** The names of a group's choices, as the page writes them (the bold line of each option). */
const radioNames = (group) => evaluate(`[...document.querySelectorAll('input[name="${group}"]')].map((el) => el.closest("label").querySelector("b").textContent.trim())`);
const disabledOf = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.disabled === true : null; })()`);
const optionsOf = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? [...el.options].map((o) => o.textContent.trim()) : null; })()`);
/** The text of the hints inside a block (its explanations), joined. */
const hintsIn = (selector) => evaluate(`[...document.querySelectorAll(${JSON.stringify(`${selector} p.hint`)})].map((p) => p.textContent).join(" | ")`);
/** Presses a key in the page, the way a keyboard does (the focused element takes it). */
const press = (key) => fb(["raw", "press", key]);

/** Presses Tab until the focus is on an element that matches: the way a person without a mouse gets there. */
async function tabTo(selector, what, max = 120) {
	for (let i = 0; i < max; i++) {
		if (await evaluate(`!!document.activeElement && document.activeElement.matches(${JSON.stringify(selector)})`)) return i;
		await press("Tab");
	}
	check(false, `the keyboard reaches ${what} with Tab`);
}

/**
 * "List models" of a block. The page asks the hub for them (GET /api/runners?models=1), and the button is free again when
 * the answer is in the lists.
 */
async function listModels(scope, label) {
	const before = Number(await evaluate(`window.__qaModelLists`));
	await click(label, scope);
	await until("the models are listed", `window.__qaModelLists > ${before} && ![...document.querySelectorAll(${JSON.stringify(`${scope} button`)})].some((b) => b.getAttribute("aria-busy") === "true")`, 60_000);
}

/**
 * The layout of a block at this size: the page does not scroll sideways, and every control and text of the block is inside
 * the window, is not empty of size, has its text whole (nothing cut), and overlaps no other one, and no button is stretched
 * by what is next to it. An open panel is checked with the whole row of its step: its neighbours are part of the layout.
 *
 * A block inside a box that scrolls (the body of a sheet, over its fixed foot) is read at every position of that scroll, from
 * its start to its end, and what is compared is the part of each item that the box shows there: a text that is scrolled away
 * is not under the foot, it is not drawn. Each item must be shown whole at one position at least, and no such box may scroll
 * sideways.
 */
export const layoutScript = (selector) => `(() => {
		const out = new Set();
		if (document.documentElement.scrollWidth > window.innerWidth + 1) out.add("the page scrolls sideways: " + document.documentElement.scrollWidth + " > " + window.innerWidth);
		const root = document.querySelector(${JSON.stringify(selector)});
		if (!root) return ["no " + ${JSON.stringify(selector)}];
		const name = (el) => el.tagName.toLowerCase() + " " + JSON.stringify((el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40));
		const boxesOf = (el) => { const found = []; for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight + 1) found.push(p); return found; };
		const items = [...root.querySelectorAll("select, button, label, p, legend, [data-step-agent]")].filter((el) => el.offsetParent !== null).map((el) => ({ el, boxes: boxesOf(el), whole: false }));
		const scrollers = [...new Set(items.flatMap((item) => item.boxes))];
		for (const box of scrollers) if (box.scrollWidth > box.clientWidth + 1) out.add("a box scrolls sideways: " + box.scrollWidth + " > " + box.clientWidth);
		const before = scrollers.map((box) => box.scrollTop);
		const steps = Math.max(0, ...scrollers.map((box) => Math.ceil((box.scrollHeight - box.clientHeight) / (box.clientHeight / 3))));
		for (let step = 0; step <= steps; step++) {
			for (const box of scrollers) box.scrollTo({ top: ((box.scrollHeight - box.clientHeight) * step) / Math.max(1, steps), behavior: "instant" });
			for (const item of items) {
				const { el } = item;
				const r = item.r = el.getBoundingClientRect();
				let top = r.top, bottom = r.bottom;
				for (const box of item.boxes) { const b = box.getBoundingClientRect(); top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
				item.top = top;
				item.bottom = bottom;
				if (top <= r.top + 1 && bottom >= r.bottom - 1) item.whole = true;
				if (r.width < 1 || r.height < 1) out.add(name(el) + " has no size");
				if (r.left < -1 || r.right > window.innerWidth + 1) out.add(name(el) + " is outside the window: " + Math.round(r.left) + ".." + Math.round(r.right));
				if (el.tagName === "BUTTON" && r.height > 64) out.add(name(el) + " is stretched to " + Math.round(r.height) + " px");
				if (el.tagName !== "SELECT") {
					const range = document.createRange();
					range.selectNodeContents(el);
					const t = range.getBoundingClientRect();
					if (t.width > 0 && (t.left < r.left - 1 || t.right > r.right + 1)) out.add(name(el) + " has a text wider than its box");
				}
				if (el.tagName !== "SELECT" && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === "hidden") out.add(name(el) + " is cut");
			}
			for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
				const a = items[i], b = items[j];
				if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
				const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
				if (w > 1 && h > 1) out.add(name(a.el) + " overlaps " + name(b.el));
			}
		}
		scrollers.forEach((box, i) => box.scrollTo({ top: before[i], behavior: "instant" }));
		for (const item of items) if (!item.whole) out.add(name(item.el) + " is never shown whole");
		return [...out];
	})()`;
async function layout(selector, what) {
	same(await evaluate(layoutScript(selector)), [], `${what}: the layout`);
}

/** A screenshot with a block in the middle of the window. */
async function shotOf(folder, name, selector) {
	await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.scrollIntoView({ block: "center" }); return true; })()`);
	await wait(150);
	return shot(folder, name);
}

/** No uncaught error in the pages of the case, and no error message on the page that is open. */
async function noErrors(what) {
	const errors = String(await pageErrors());
	check(!/Error|Uncaught/i.test(errors), `${what}: no uncaught error: ${short(errors)}`);
	same(await evaluate(`[...document.querySelectorAll('.msg--error, [role="alert"]')].filter((el) => el.offsetParent !== null).map((el) => el.textContent.trim()).filter(Boolean)`), [], `${what}: no error message on the page`);
}

/** Waits until the hub's workflow reads the probe (a poll of the hub, never a fixed time). */
async function untilHub(pair, wf, what, probe, timeoutMs = 30_000) {
	return untilTrue(what, async () => {
		const { workflow } = await detailOf(pair, wf);
		return probe(workflow) ? workflow : null;
	}, timeoutMs, 250);
}

/**
 * An older hub in front of the current one. The proxy forwards every request, and the JSON answers of the API lose the keys
 * listed in OLDER_HUB_NO_KEYS at every depth. The answers are asked for without compression, so the proxy can read them.
 */
async function startOlderHub(hubUrl, used) {
	const port = await freePort(used);
	const target = new URL(hubUrl);
	const strip = (value) => {
		if (Array.isArray(value)) return value.map(strip);
		if (value && typeof value === "object") {
			const out = {};
			for (const [key, item] of Object.entries(value)) if (!OLDER_HUB_NO_KEYS.includes(key)) out[key] = strip(item);
			return out;
		}
		return value;
	};
	const server = http.createServer((req, res) => {
		// The hub refuses a request from another origin: behind the proxy the page's origin is the hub's.
		const headers = { ...req.headers, host: target.host, "accept-encoding": "identity", ...(req.headers.origin ? { origin: target.origin } : {}) };
		const upstream = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers }, (up) => {
			const json = String(up.headers["content-type"] || "").includes("application/json") && String(req.url || "").startsWith("/api/");
			if (!json) {
				res.writeHead(up.statusCode ?? 502, up.headers);
				up.pipe(res);
				return;
			}
			const chunks = [];
			up.on("data", (chunk) => chunks.push(chunk));
			up.on("end", () => {
				let body = Buffer.concat(chunks);
				try {
					body = Buffer.from(JSON.stringify(strip(JSON.parse(body.toString("utf8")))));
				} catch {
					// not JSON after all: sent as it was
				}
				const outHeaders = { ...up.headers, "content-length": String(body.length) };
				delete outHeaders["transfer-encoding"];
				res.writeHead(up.statusCode ?? 502, outHeaders);
				res.end(body);
			});
		});
		upstream.on("error", () => {
			res.writeHead(502);
			res.end();
		});
		req.pipe(upstream);
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	return { url: `http://127.0.0.1:${port}`, stop: () => server.close() };
}

/**
 * C15: the workflow's page: the card with its three rows and one Change button each; the Agent's editor inline at 1440 px and as
 * a bottom sheet at 390 px, with its radio choices, Escape and the focus; its lists and cursor; a change saved in one request;
 * the recovery's editor and its lock; the pending change with its Cancel; a reload; a draft that a refresh leaves alone; the
 * keyboard; and an older hub, which draws no card.
 */
async function c15Page(pair, size, folder) {
	await clearErrors();
	const tag = size.name;
	const sheet = size.width < 640;
	const wf = await createWorkflow(pair, `c15-${tag}`);
	const idle = await addStep(pair, wf, "QA-CA-C15 idle first: answer in one word");
	await startSteps(pair, wf, [idle]);
	await waitDone(pair, wf, [idle], "C15: the first step");
	const agentGroup = `agent-${wf.id}`;
	const recoveryGroup = `recovery-agent-${wf.id}`;
	const effort = `#agent-${wf.id}-effort`;
	const model = `#agent-${wf.id}-model`;
	const agentRadios = `input[name="${agentGroup}"]`;
	const changeAgent = `[data-agent-row="agent"] button[aria-label="Change agent"]`;
	const changeRecovery = `[data-agent-row="recovery"] button[aria-label="Change failure recovery"]`;
	// The recovery's editor is a sheet at 390 px (the dialog is its only scope there), and inline at 1440 px.
	const recoveryScope = sheet ? '[role="dialog"]' : RECOVERY;
	await openWorkflow(pair, wf, size);

	// At rest: the card has its three rows, each with one Change button, and nothing is open.
	await until("C15: the Agent card is drawn", `!!document.querySelector("${AGENT}")`, 60_000);
	const rows = await rowsOf();
	same(rows.map((row) => [row.key, row.label]), [["agent", "Agent"], ["modelEffort", "Model and effort"], ["recovery", "Failure recovery"]], "C15: the card has its three rows, in order");
	same(rows.map((row) => row.change), ["Change agent", "Change model and effort", "Change failure recovery"], "C15: each row has one Change button, named for its row");
	same(rows[0].value, "Claude Code", "C15: the Agent row names the workflow's agent");
	check(rows[2].value.startsWith("Workflow's agent"), `C15: the Failure recovery row says Workflow's agent when none is set: ${short(rows[2].value)}`);
	same(await existsIn(`${AGENT} ${agentRadios}`), false, "C15: nothing is open at rest");
	await layout(AGENT, "C15 at rest");
	await shotOf(folder, `c15-${tag}-1-at-rest`, AGENT);

	// The Agent's editor: inline under the rows from 640 px, a bottom sheet below. Its layout is checked where it is drawn.
	await click("Change agent", AGENT);
	await until("C15: the Agent editor is open with its agents", `document.querySelectorAll('input[name="${agentGroup}"]').length > 1`, 30_000);
	const editorScope = sheet ? '[role="dialog"]' : `${AGENT} [data-editor="agent"]`;
	if (sheet) {
		same(await existsIn('[data-editor="agent"]'), false, "C15 at 390: the editor is the sheet, with no inline copy");
		check(await evaluate(`(() => { const r = document.querySelector('[role="dialog"]').getBoundingClientRect(); return r.bottom >= window.innerHeight - 2 && r.left <= 1 && r.right >= window.innerWidth - 1; })()`), "C15 at 390: the sheet sits at the foot of the window, full width");
	} else {
		same(await existsIn('[role="dialog"]'), false, "C15 at 1440: the editor is inline, with no sheet");
		check(await evaluate(`(() => { const ed = document.querySelector('[data-editor="agent"]').getBoundingClientRect(); const last = [...document.querySelectorAll('[data-agent-row]')].pop().getBoundingClientRect(); return ed.top >= last.bottom - 1; })()`), "C15 at 1440: the editor opens under the rows");
	}
	same(await radioNames(agentGroup), AGENT_LABELS, "C15: the agents of the hub's list, in its order, as radio choices");
	same(await checkedRadio(agentGroup), "claude", "C15: the editor starts on the workflow's agent");
	same(await evaluate(`[...document.querySelectorAll('${agentRadios}')].map((el) => el.closest("label").querySelector("small")?.textContent ?? null)`), AGENT_NOTES, "C15: each choice says what it is: the current agent, a handoff, or where its effort goes");
	check(/Choose another agent/.test(String(await textOf(`${editorScope} [data-agent-reason]`))), "C15: Save says why it is off");
	same(await disabledOf(`${editorScope} button[data-agent-save]`), true, "C15: and Save is off while the agent is the current one");
	same(await existsIn(`${editorScope} ${model}`), false, "C15: with the same agent, the model and effort are not drawn");
	same(await evaluate(`document.activeElement && document.activeElement.name`), agentGroup, "C15: focus moves into the editor when it opens, to its agents");
	same(await evaluate(`[...document.querySelectorAll('${AGENT} select')].filter((el) => !document.querySelector('label[for="' + el.id + '"]')).map((el) => el.id)`), [], "C15: every select has its label");
	await layout(editorScope, "C15 the Agent's editor, at rest");

	// Escape closes the editor, and the focus goes back to the Change button that opened it.
	await press("Escape");
	await until("C15: Escape closes the editor", `!document.querySelector('${agentRadios}')`, 30_000);
	same(await evaluate(`document.activeElement && document.activeElement.getAttribute("aria-label")`), "Change agent", "C15: the focus goes back to the Agent's Change button");
	await click("Change agent", AGENT);
	await until("C15: the editor opens again", `!!document.querySelector('${agentRadios}')`, 30_000);

	// The lists follow the agent. cursor: no level list (it says where its effort goes) and no codex model. codex: its levels
	// after the CLI default, and its model once the models are listed. A level cursor does not have is cleared.
	await pickRadio(agentGroup, "codex");
	check(/new agent starts a new conversation with a handoff/.test(String(await textOf(`${editorScope} [data-agent-sentence]`))), "C15: the sentence about the new conversation and its handoff, once the agent changes");
	same(await optionsOf(effort), CODEX_EFFORT_OPTIONS, "C15: codex's levels are listed, after the CLI default");
	await choose(effort, "low");
	await pickRadio(agentGroup, "cursor");
	same(await existsIn(effort), false, "C15: cursor has no level list");
	check(/takes the effort inside the model id/.test(String(await hintsIn(AGENT))), "C15: cursor says its effort goes in the model id");
	await listModels(AGENT, "List models for the agent");
	const cursorModels = await optionsOf(model);
	check(cursorModels && !cursorModels.some((o) => o.includes(CODEX_MODEL)), `C15: cursor's model list does not have codex's model: ${short(cursorModels)}`);
	await shotOf(folder, `c15-${tag}-2-cursor`, editorScope);
	await pickRadio(agentGroup, "codex");
	same(await valueOf(`#agent-${wf.id}-effort`), "", "C15: the level that cursor does not have was cleared");
	const codexModels = await optionsOf(model);
	check(codexModels && codexModels.some((o) => o.includes(CODEX_MODEL)), `C15: codex's model list has codex's model: ${short(codexModels)}`);

	// Agent, model and effort are saved in one go: one request with the three, applied at once. Save says the new agent.
	await choose(model, CODEX_MODEL);
	await choose(effort, "high");
	same(await textOf(`${editorScope} button[data-agent-save]`), "Switch to OpenAI Codex", "C15: Save names the agent it switches to");
	await layout(editorScope, "C15 the Agent's editor, with the change");
	await click("Switch to OpenAI Codex", editorScope);
	const saved = await untilHub(pair, wf, "C15: the hub runs codex after Save", (w) => w.harness === "codex");
	same([saved.model, saved.effort, saved.agentChange], [CODEX_MODEL, "high", null], "C15: the hub has the three, and nothing waits");
	same(sorted(await sentBy("PATCH", "/agent")), sorted([{ method: "PATCH", path: `/api/workflows/${wf.id}/agent`, body: CODEX }]), "C15: one request, with the agent, its model and its effort");
	await until("C15: the card shows the new agent", `/OpenAI Codex/.test(document.querySelector('[data-agent-row="agent"]')?.textContent ?? "")`, 30_000);

	// The recovery's agent: "Workflow's agent" first, then the same agents; saved with its own button, and locked while a step runs.
	await click("Change failure recovery", AGENT);
	await until("C15: the recovery's editor is open", `!!document.querySelector('input[name="${recoveryGroup}"]')`, 30_000);
	same(await radioNames(recoveryGroup), ["Workflow's agent", ...AGENT_LABELS], "C15: the recovery's agent starts with Workflow's agent");
	await pickRadio(recoveryGroup, "claude");
	await choose(`#recovery-agent-${wf.id}-effort`, "high");
	await layout(recoveryScope, "C15 recovery's agent");
	await click("Save recovery agent", recoveryScope);
	const recovery = await untilHub(pair, wf, "C15: the recovery's agent is saved", (w) => w.recoveryRunner === "claude");
	same([recovery.recoveryEffort, recovery.harness], ["high", "codex"], "C15: its level is saved with it, and the workflow keeps its agent");
	await click("Change failure recovery", AGENT);
	await until("C15: the recovery's control has nothing left to save", `/Nothing to save/.test(document.querySelector('${recoveryScope} [data-agent-reason]')?.textContent ?? "")`);
	await shotOf(folder, `c15-${tag}-3-recovery`, recoveryScope);
	await click("Cancel", recoveryScope);
	await until("C15: Cancel closes the recovery's editor", `!document.querySelector('input[name="${recoveryGroup}"]')`, 30_000);

	// While a step runs (the page stays open: its refresh shows it): the Agent can be used and says when it is applied; the
	// recovery's row is locked, with the reason in it, as Model and effort is.
	const held = await addStep(pair, wf, `QA-CA-C15 held [[QA-FAKE id=c15-held-${tag} hold]]`);
	const after = await addStep(pair, wf, "QA-CA-C15 after the change: answer in one word");
	await startSteps(pair, wf, [held]);
	await waitHeldCount(pair, `c15-held-${tag}`, 1, "C15: the second step runs");
	await until("C15: the open page shows the lock of the running step", `document.querySelector(${JSON.stringify(changeRecovery)})?.disabled === true`, 30_000);
	same(await disabledOf(changeRecovery), true, "C15: the recovery's Change is off while a step runs");
	check(/Locked while a step or a recovery runs/.test(String((await rowsOf())[2].text)), "C15: the recovery's row says why it is locked");
	same(await disabledOf(`[data-agent-row="modelEffort"] button`), true, "C15: the model and effort are locked while a step runs");
	await click("Change agent", AGENT);
	await until("C15: the Agent's editor says the change waits for the next step", `!!document.querySelector('${AGENT} [data-agent-work]')`, 30_000);
	check(/applied at the next step/.test(String(await textOf(`${AGENT} [data-agent-work]`))), "C15: it says that the change will be applied at the next step");
	same(await disabledOf(`${AGENT} button[data-agent-save]`), true, "C15: Save is off until the agent is changed");

	// A form that is being filled in stays as it is through the page's refreshes (every 2 seconds).
	await pickRadio(agentGroup, "cursor");
	await wait(5000);
	same(await checkedRadio(agentGroup), "cursor", "C15: a refresh leaves the draft alone");
	await pickRadio(agentGroup, "claude");
	await click("Switch to Claude Code", AGENT);
	await until("C15: the pending line", `!!document.querySelector("[data-pending-agent]")`, 30_000);
	same(await textOf("[data-pending-agent]"), "Changes to Claude Code at the next step", "C15: the pending line names the agent");
	same((await detailOf(pair, wf)).workflow.agentChange?.runner, "claude", "C15: the hub has the change waiting");
	await layout(AGENT, "C15 with a change waiting");
	await shotOf(folder, `c15-${tag}-4-pending`, "[data-pending-agent]");

	// A reload while the change waits: the line and its Cancel are still there. Cancel changes nothing.
	await openWorkflow(pair, wf, size);
	await until("C15: the pending line after a reload", `!!document.querySelector("[data-pending-agent]")`, 60_000);
	same(await textOf("[data-pending-agent]"), "Changes to Claude Code at the next step", "C15: after a reload the pending line is still there");
	// The editor opened on the change waiting: its agent is the one the line names.
	await click("Change agent", AGENT);
	await until("C15: the editor opens on the change waiting", `!!document.querySelector('input[name="${agentGroup}"]')`, 30_000);
	same(await checkedRadio(agentGroup), "claude", "C15: the Agent editor opens on the change waiting, not on the current agent");
	await click("Cancel", AGENT);
	await click("Cancel the pending change of agent", AGENT);
	await until("C15: the pending change is cancelled", `!document.querySelector("[data-pending-agent]")`, 30_000);
	const cancelled = (await detailOf(pair, wf)).workflow;
	same([cancelled.agentChange, cancelled.harness], [null, "codex"], "C15: the cancelled change changed nothing");

	// Asked for again and not cancelled: it is applied when the step ends, with the page open, and the card follows it.
	await click("Change agent", AGENT);
	await until("C15: the agents are listed after the reload", `document.querySelectorAll('input[name="${agentGroup}"]').length > 1`, 30_000);
	await pickRadio(agentGroup, "claude");
	await click("Switch to Claude Code", AGENT);
	await until("C15: the change waits again", `!!document.querySelector("[data-pending-agent]")`, 30_000);
	release(pair, `c15-held-${tag}`);
	await waitDone(pair, wf, [held], "C15: the second step ends");
	await until("C15: the open page shows the applied change", `!document.querySelector("[data-pending-agent]") && !document.querySelector('${AGENT} [data-agent-work]') && /Claude Code/.test(document.querySelector('[data-agent-row="agent"]')?.textContent ?? "")`, 30_000);
	same((await detailOf(pair, wf)).workflow.harness, "claude", "C15: the change was applied when the step ended");
	await startSteps(pair, wf, [after]);
	await waitDone(pair, wf, [after], "C15: the step after the change");
	same(callsOf(pair, wf).filter((c) => c.text.includes("QA-CA-C15 after the change: answer")).map((c) => c.as), ["claude"], "C15: the next step ran on the agent chosen on the page");

	// The keyboard only: Tab reaches the row's Change button, Enter opens the editor with the focus in it, an arrow key moves the
	// choice, Escape closes it and gives the focus back, and Tab then Enter on Save applies the choice. No script focuses anything.
	await openWorkflow(pair, wf, size);
	await until("C15: the card is drawn for the keyboard", `!!document.querySelector(${JSON.stringify(changeAgent)})`, 60_000);
	await tabTo(changeAgent, "the Change button of the agent");
	await press("Enter");
	await until("C15: Enter opens the Agent's editor", `!!document.querySelector('${agentRadios}')`, 60_000);
	same(await evaluate(`document.activeElement && document.activeElement.name`), agentGroup, "C15: the focus is in the editor when it opens");
	await press("Escape");
	await until("C15: Escape closes it", `!document.querySelector('${agentRadios}')`, 30_000);
	same(await evaluate(`document.activeElement && document.activeElement.getAttribute("aria-label")`), "Change agent", "C15: and the focus is back on its Change button");
	await press("Enter");
	await until("C15: Enter opens it again", `!!document.querySelector('${agentRadios}')`, 30_000);
	await press("ArrowUp");
	same(await checkedRadio(agentGroup), "codex", "C15: an arrow key moves the agent to the last one of the list");
	await tabTo(`${AGENT} button[data-agent-save]`, "Save");
	await shotOf(folder, `c15-${tag}-5-keyboard`, AGENT);
	await press("Enter");
	await untilHub(pair, wf, "C15: Enter on Save applies the keyboard's choice", (w) => w.harness === "codex");
	await noErrors("C15");

	// An older hub (none of the new keys, through the proxy), on a workflow with everything the controls would show: two agents
	// and a failed step. No card, no error, the model blocks from before are there, and nothing new is sent.
	const failing = await addStep(pair, wf, `QA-CA-C15 failing [[QA-FAKE id=c15-fail-${tag} fail=1]]`);
	await startSteps(pair, wf, [failing]);
	await waitStep(pair, wf, failing, ["failed"], "C15: a failed step for the older hub", 120_000);
	const older = await startOlderHub(pair.hub, pair.run.used);
	try {
		await clearErrors();
		await openWorkflow(pair, wf, size, older.url);
		await until("C15 older hub: the failed step is drawn", `[...document.querySelectorAll('li[data-step-id="${failing}"] button')].some((b) => b.textContent.trim() === "Retry")`, 30_000);
		await until("C15 older hub: Model and Recovery model from before are drawn", `!!document.querySelector('#recovery-model-${wf.id}, #recovery-effort-${wf.id}')`, 30_000);
		for (const selector of [AGENT, RECOVERY, "[data-agent-sentence]", "[data-pending-agent]", RETRY, "[data-step-agent]"]) {
			same(await existsIn(selector), false, `C15 older hub: no ${selector}`);
		}
		await shotOf(folder, `c15-${tag}-6-older-hub`, `#recovery-effort-${wf.id}`);
		await openSigned(pair, "", size, older.url);
		await click("New");
		await until("C15 older hub: the create dialog", `!!document.querySelector("#create-workflow")`, 30_000);
		await until("C15 older hub: its agents are listed", `!!document.querySelector('button[form="create-workflow"]') && [...document.querySelectorAll("#create-workflow select")].some((x) => [...x.options].some((o) => /Claude Code/.test(o.textContent)))`, 30_000);
		same(await existsIn("[data-create-recovery-agent], [data-create-recovery-model], [data-create-recovery-effort]"), false, "C15 older hub: the create dialog has no recovery agent");
		const name = `QA-CA-c15-older-${tag}`;
		await type(`#create-workflow input[type="text"]`, name);
		await until("C15 older hub: the dialog can be sent", `!document.querySelector('button[form="create-workflow"]').disabled`, 30_000);
		await click("Create workflow");
		await until("C15 older hub: the dialog has sent its request", `window.__qaSent.some((r) => r.method === "POST" && r.path.endsWith("/api/workflows"))`, 30_000);
		const [created] = await sentBy("POST", "/api/workflows");
		same(Object.keys(created.body).filter((key) => /^recovery/.test(key)), [], "C15 older hub: no new field is sent");
		await until("C15 older hub: the dialog closes", `!document.querySelector("#create-workflow")`, 30_000);
		const listed = (await pair.api("GET", "/api/workflows")).json?.workflows ?? [];
		check(listed.some((w) => w.name === name), "C15 older hub: the workflow was created");
		await noErrors("C15 older hub");
	} finally {
		older.stop();
	}
}

/**
 * C16: a failed step's retry panel (both options and their explanations; "Only this step" off with its reason on a command
 * step; both retries sent from the page), each step's agent, the create and clone dialogs with the recovery's agent, and
 * the Target page with its planner's new agent.
 */
async function c16Page(pair, size, folder) {
	await clearErrors();
	const tag = size.name;
	const digits = tag.replace(/[^0-9]/g, "");
	const pipeline = await makePipeline(pair, `qa-ca-c16-fail-${digits}`, `name: qa-ca-c16-fail-${digits}\ndescription: "QA fails on purpose."\nsteps:\n  - name: Fail\n    run: exit 3\n`);
	const wf = await createWorkflow(pair, `c16-${tag}`);
	const task = await addStep(pair, wf, "QA-CA-C16 claude step: answer in one word");
	await startSteps(pair, wf, [task]);
	await waitDone(pair, wf, [task], "C16: the first step on claude");
	const alone = await openAgentLines(pair, wf, size);
	same(alone, [], "C16: with one agent only, no step shows an agent");
	await patchAgent(pair, wf, CODEX);
	const next = await addStep(pair, wf, "QA-CA-C16 codex step: answer in one word");
	await startSteps(pair, wf, [next]);
	await waitDone(pair, wf, [next], "C16: the step on codex");
	const command = await addStep(pair, wf, "QA-CA-C16 failing command", { kind: "command", pipelineId: pipeline.id });
	await startSteps(pair, wf, [command]);
	await waitStep(pair, wf, command, ["failed"], "C16: the command step fails", 120_000);

	// A command step that failed: "Only this step" is off and says why; "From here on" can be used.
	await openWorkflow(pair, wf, size);
	const commandRow = `li[data-step-id="${command}"]`;
	await until("C16: the failed command step has its button", `!!document.querySelector('${commandRow} ${RETRY} button')`, 60_000);
	await click("Retry with another agent", commandRow);
	await until("C16: the panel is open", `!!document.querySelector('${commandRow} ${RETRY} fieldset')`, 30_000);
	const radios = (row) => evaluate(`[...document.querySelectorAll('${row} ${RETRY} input[type="radio"]')].map((x) => ({ scope: x.value, label: x.closest("label").textContent.trim(), disabled: x.disabled, checked: x.checked, says: (x.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" | ") }))`);
	const [only, from] = await radios(commandRow);
	same([only.label, only.disabled], ["Only this step", true], "C16: Only this step is off on a command step");
	check(/A command step has no agent of its own: retry it with From here on/.test(only.says), `C16: its reason is a visible text, tied to it: ${short(only.says)}`);
	same([from.label, from.disabled, from.checked], ["From here on", false, true], "C16: From here on is on, and chosen");
	await layout(commandRow, "C16 a command step with its panel open");
	await shotOf(folder, `c16-${tag}-1-command-step`, `${commandRow} ${RETRY} fieldset`);
	// Each step shows the agent that ran it, by its own row; a pipeline has none.
	same(await textOf(`li[data-step-id="${task}"] [data-step-agent]`), CLAUDE_STEP_LINE, "C16: the claude step shows Claude Code");
	same(await textOf(`li[data-step-id="${next}"] [data-step-agent]`), CODEX_STEP_LINE, "C16: the codex step shows its agent, model and level");
	same(await existsIn(`${commandRow} [data-step-agent]`), false, "C16: the pipeline, which no agent ran, shows none");
	await layout(`li[data-step-id="${next}"]`, "C16 a step with its agent");
	await shotOf(folder, `c16-${tag}-2-step-agents`, `li[data-step-id="${next}"]`);

	// An agent step that failed: both options, each with one line that explains it. "Only this step", sent from the page.
	const agentWf = await createWorkflow(pair, `c16-agent-${tag}`, { body: { recoveryRunner: "codex", recoveryModel: CODEX_MODEL, recoveryEffort: "high" } });
	const first = await addStep(pair, agentWf, "QA-CA-C16 agent first: answer in one word");
	await startSteps(pair, agentWf, [first]);
	await waitDone(pair, agentWf, [first], "C16: the first step of the agent workflow");
	const failing = await addStep(pair, agentWf, `QA-CA-C16 agent failing [[QA-FAKE id=c16-only-${digits} fail=1]]`);
	await startSteps(pair, agentWf, [failing]);
	await waitStep(pair, agentWf, failing, ["failed"], "C16: the agent step fails", 120_000);
	await openWorkflow(pair, agentWf, size);
	const row = `li[data-step-id="${failing}"]`;
	await until("C16: the failed agent step has its button", `!!document.querySelector('${row} ${RETRY} button')`, 60_000);
	await click("Retry with another agent", row);
	await until("C16: the agent step's panel is open", `!!document.querySelector('${row} ${RETRY} fieldset') && document.querySelector('${row} ${RETRY} select').options.length > 1`, 30_000);
	const both = await radios(row);
	same(both.map((x) => [x.label, x.disabled]), [["Only this step", false], ["From here on", false]], "C16: both options are on for an agent step");
	check(/Runs this step alone, on that agent, as a standalone step/.test(both[0].says), `C16: Only this step says what it does: ${short(both[0].says)}`);
	check(/this step and the steps after it run on it, in a new conversation with a handoff/.test(both[1].says), `C16: From here on says what it does: ${short(both[1].says)}`);
	same(await disabledOf(`${row} ${RETRY} button.btn--primary`), true, "C16: Retry waits for an agent");
	const field = (name) => `#retry-agent-${failing}-${name}`;
	await choose(field("agent"), "codex");
	await listModels(`${row} ${RETRY}`, "List models");
	await choose(field("model"), CODEX_MODEL);
	await choose(field("effort"), "high");
	await layout(row, "C16 an agent step with its panel open");
	await shotOf(folder, `c16-${tag}-3-agent-step`, `${row} ${RETRY} fieldset`);
	await click("Retry with another agent: only this step", row);
	const retried = await untilTrue("C16: the retry ends", async () => {
		const step = await stepOf(pair, agentWf, failing);
		return step.status === "done" ? step : null;
	}, 120_000);
	same(sorted(await sentBy("POST", "/retry-agent")), sorted([{ method: "POST", path: `/api/workflows/${agentWf.id}/steps/${failing}/retry-agent`, body: { scope: "step", ...CODEX } }]), "C16: one request, with the scope, the agent, its model and its effort");
	same([retried.kind, retried.standaloneRunner, retried.ranWith], ["standalone", "codex", CODEX], "C16: the step ran alone, on codex");
	same((await detailOf(pair, agentWf)).workflow.harness, "claude", "C16: the workflow keeps its agent");

	// "From here on", sent from the page on another failed step: the workflow changes, and its page shows it.
	const second = await addStep(pair, agentWf, `QA-CA-C16 agent failing again [[QA-FAKE id=c16-from-${digits} fail=1]]`);
	await startSteps(pair, agentWf, [second]);
	await waitStep(pair, agentWf, second, ["failed"], "C16: the second agent step fails", 120_000);
	const row2 = `li[data-step-id="${second}"]`;
	await until("C16: the open page shows the second failed step", `!!document.querySelector('${row2} ${RETRY} button')`, 30_000);
	await click("Retry with another agent", row2);
	await until("C16: its panel is open", `!!document.querySelector('${row2} ${RETRY} fieldset') && document.querySelector('${row2} ${RETRY} select').options.length > 1`, 30_000);
	await choose(`#retry-agent-${second}-agent`, "codex");
	await evaluate(`(() => { document.querySelector('${row2} ${RETRY} input[value="workflow"]').click(); return true; })()`);
	await click("Retry with another agent: from here on", row2);
	await untilTrue("C16: the retry from here on ends", async () => (await stepOf(pair, agentWf, second)).status === "done", 120_000);
	same((await detailOf(pair, agentWf)).workflow.harness, "codex", "C16: the workflow changed to codex");
	await until("C16: the page shows the new agent and which one ran each step", `/OpenAI Codex/.test(document.querySelector('[data-agent-row="agent"]')?.textContent ?? "") && document.querySelector('${row2} [data-step-agent]')?.textContent.trim() === "OpenAI Codex"`, 30_000);
	check((await rowsOf())[2].value.startsWith("OpenAI Codex"), "C16: the card's Failure recovery row shows the recovery agent the workflow was made with");
	same(await evaluate(`[...document.querySelectorAll("li[data-step-id]")].map((li) => li.querySelector("[data-step-agent]")?.textContent.trim() ?? null).filter(Boolean)`), [CLAUDE_STEP_LINE, CODEX_STEP_LINE, "OpenAI Codex"], "C16: each step shows its own agent");
	await noErrors("C16 the retries");

	// The create dialog: the recovery's agent, "Workflow's agent" first; what is chosen reaches the hub.
	await openSigned(pair, "", size);
	await click("New");
	await until("C16: the create dialog", `!!document.querySelector("[data-create-recovery-agent]") && document.querySelector("[data-create-recovery-agent]").options.length > 1 && !document.querySelector("[data-create-recovery-agent]").disabled`, 60_000);
	same(await optionsOf("[data-create-recovery-agent]"), ["Workflow's agent", ...AGENT_LABELS], "C16: the create dialog's recovery agent starts with Workflow's agent");
	same(await valueOf("[data-create-recovery-agent]"), "", "C16: and it is the first choice");
	const createdName = `QA-CA-c16-created-${tag}`;
	await type(`#create-workflow input[type="text"]`, createdName);
	await choose("[data-create-recovery-agent]", "codex");
	same(await optionsOf("[data-create-recovery-effort]"), CODEX_EFFORT_OPTIONS, "C16: its levels follow the recovery's agent");
	await choose("[data-create-recovery-effort]", "low");
	await layout("#create-workflow", "C16 the create dialog");
	await shotOf(folder, `c16-${tag}-4-create`, "[data-create-recovery-agent]");
	await until("C16: the create dialog can be sent", `!document.querySelector('button[form="create-workflow"]').disabled`, 30_000);
	await click("Create workflow");
	const find = (name) => untilTrue(`C16: the workflow ${name} exists`, async () => {
		const res = await pair.api("GET", "/api/workflows");
		return (res.json?.workflows ?? []).find((w) => w.name === name) ?? null;
	}, 30_000);
	const created = await find(createdName);
	same([created.harness, created.recoveryRunner, created.recoveryModel, created.recoveryEffort], ["claude", "codex", null, "low"], "C16: the new workflow has the recovery agent of the dialog");

	// The clone dialog: seeded with the source's recovery agent, and what is changed there is the clone's.
	await openWorkflow(pair, agentWf, size);
	await click("Clone");
	await until("C16: the clone dialog, seeded from the source", `document.querySelector("[data-create-recovery-agent]")?.value === "codex"`, 60_000);
	same(await optionsOf("[data-create-recovery-agent]"), ["Workflow's agent", ...AGENT_LABELS], "C16: the clone dialog's recovery agent starts with Workflow's agent");
	same([await valueOf("[data-create-recovery-model]"), await valueOf("[data-create-recovery-effort]")], [CODEX_MODEL, "high"], "C16: with the source's recovery model and level");
	await choose("[data-create-recovery-agent]", "claude");
	same(await valueOf("[data-create-recovery-model]"), "", "C16: the model that claude does not have is cleared");
	const cloneName = `QA-CA-c16-clone-${tag}`;
	await type(`#create-workflow input[type="text"]`, cloneName);
	await layout("#create-workflow", "C16 the clone dialog");
	await shotOf(folder, `c16-${tag}-5-clone`, "[data-create-recovery-agent]");
	await until("C16: the clone dialog can be sent", `!document.querySelector('button[form="create-workflow"]').disabled`, 30_000);
	await click("Clone workflow");
	const clone = await find(cloneName);
	same([clone.harness, clone.recoveryRunner, clone.recoveryModel], ["codex", "claude", null], "C16: the clone has the recovery agent of the dialog, and the source's agent");
	same((await detailOf(pair, agentWf)).workflow.recoveryRunner, "codex", "C16: the source keeps its own");

	// The Target page: its planner's agent, and the new one after a change, with the page open.
	const targetName = `QA-CA-C16 target ${tag}`;
	const target = await pair.api("POST", "/api/targets", { name: targetName, status: "active" });
	const linked = await pair.api("PUT", `/api/targets/${target.json.target.id}/planner`, { workflowId: wf.id });
	check(linked.status === 200, `C16: link the planner: HTTP ${linked.status}`);
	await openSigned(pair, "", size);
	await click("Targets");
	await until("C16: the Target is listed", `document.body.textContent.includes(${JSON.stringify(targetName)})`, 30_000);
	await evaluate(`(() => { const el = [...document.querySelectorAll("button, a, [role=button]")].find((b) => b.textContent.includes(${JSON.stringify(targetName)})); if (el) el.click(); return true; })()`);
	const planner = `(() => { const dt = [...document.querySelectorAll("dt")].find((d) => d.textContent.trim() === "Agent"); return dt?.nextElementSibling?.textContent.trim() ?? null; })()`;
	// The Target page names the agent by its id, as it always did (plannerAgentLine): "agent · model · level effort".
	await until("C16: the Target page shows its planner's agent", `${planner} === ${JSON.stringify(`codex · ${CODEX_MODEL} · high effort`)}`, 30_000);
	const changed = await patchAgent(pair, wf, { runner: "claude", model: null, effort: null });
	same(changed.json?.applied, true, "C16: the planner's agent changes in the same way");
	await until("C16: the Target page shows the planner's new agent", `${planner} === "claude"`, 30_000);
	await evaluate(`(() => { const dt = [...document.querySelectorAll("dt")].find((d) => d.textContent.trim() === "Agent"); dt.scrollIntoView({ block: "center" }); return true; })()`);
	await shot(folder, `c16-${tag}-6-target`);
	same(await evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`), true, "C16: the Target page does not scroll sideways");
	await noErrors("C16");
}

/** The agent lines of a workflow's steps, once its page is drawn. */
async function openAgentLines(pair, wf, size) {
	await openWorkflow(pair, wf, size);
	await until("the Agent control is drawn", `!!document.querySelector("${AGENT}")`, 60_000);
	return evaluate(`[...document.querySelectorAll("[data-step-agent]")].map((el) => el.textContent.trim())`);
}

/** Runs one page case at both sizes; the browser is closed at the end, also when a check fails. */
async function pageCase(ctx, pair, body, name) {
	const folder = path.join(ctx.run.root, "screenshots");
	// Screenshots go to a folder of the run's temporary folder: nothing of the page is kept in the repository.
	fs.mkdirSync(folder, { recursive: true });
	for (const size of SIZES) {
		await ctx.sub(`${name} at ${size.name}`, () => body(pair, size, folder));
	}
}

export const CASES_PAGE = {
	c15: async (ctx) => {
		const pair = ctx.run.pair("c15");
		await pair.setUp();
		await pair.up();
		try {
			await pageCase(ctx, pair, c15Page, "the workflow's page");
		} finally {
			await stopBrowser();
		}
	},
	c16: async (ctx) => {
		const pair = ctx.run.pair("c16");
		await pair.setUp();
		await pair.up();
		try {
			await pageCase(ctx, pair, c16Page, "a failed step, the dialogs and the Target page");
		} finally {
			await stopBrowser();
		}
	},
};

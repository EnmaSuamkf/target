/**
 * The browser of the Target controls QA: free-browser (its own headless Chrome)
 * with one named session, one window, closed at the end. The operator's Chrome is
 * never touched. Checks run inside the page with `raw eval`, which returns JSON.
 */
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

export const FREE_BROWSER = path.join(os.homedir(), ".claude", ".free-browser", "bin", "free-browser");
export const SESSION = "qa-target-controls";

export function makeBrowser() {
	let open = false;

	/** Runs one free-browser command; `open` gets one retry, as the other QA scripts do. */
	function fb(args, timeoutMs = 45_000) {
		const run = () =>
			execFileSync(FREE_BROWSER, args, {
				env: { ...process.env, FREE_BROWSER_SESSION: SESSION, AGENT_BROWSER_ARGS: "--no-sandbox", AGENT_BROWSER_SCREENSHOT_FORMAT: "jpeg" },
				encoding: "utf8",
				timeout: timeoutMs,
				stdio: ["ignore", "pipe", "pipe"],
			});
		try {
			return run();
		} catch (err) {
			if (args[0] !== "open") throw err;
			execFileSync("sleep", ["2"]);
			return run();
		}
	}

	return {
		fb,
		/** Opens a URL in the session's one window (a fresh load: about:blank first). */
		go(url) {
			open = true;
			fb(["open", "about:blank"]);
			fb(["open", url]);
		},
		/** The viewport of the window, in CSS pixels. */
		viewport(width, height) {
			fb(["raw", "set", "viewport", String(width), String(height)]);
		},
		/** Evaluates `body` (the code of an async function) in the page; returns what it returns, as JSON. */
		page(body, args = {}, prelude = "") {
			const code = `(async () => { const ARGS = ${JSON.stringify(args)}; ${prelude}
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
		},
		/** A screenshot of the page as it is now, written to `file` (a .jpg or .png name). */
		screenshot(file) {
			fb(["raw", "screenshot", file], 60_000);
		},
		/** The page's uncaught errors so far (free-browser's own log). */
		errors() {
			return fb(["raw", "errors"], 20_000);
		},
		/** Closes the session's window; safe to call twice. */
		close() {
			if (!open) return;
			open = false;
			try {
				fb(["raw", "close"], 20_000);
			} catch {
				// already gone
			}
		},
	};
}

/** Helpers every page evaluation starts with (the page reloads between checks). */
export const PRELUDE = String.raw`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000, step = 150) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = fn(); if (v) return v; } catch {} await sleep(step); } try { return fn(); } catch { return null; } };
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const textOf = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
const visible = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
const tabButton = (label) => $$("button, a").find((b) => b.textContent.trim() === label) || null;
const openTargets = async () => { const b = tabButton("Targets"); if (b) b.click(); return Boolean(await until(() => $('[aria-label="Targets"]') || $("[data-target-card]") || document.body.innerText.includes("No targets yet"), 10000)); };
const pickTarget = async (id) => { let card = await until(() => $('[data-target-card="' + id + '"]'), 4000); if (!card) { const box = $$("aside label").find((l) => l.textContent.trim() === "Show archived"); const input = box && box.querySelector("input"); if (input && !input.checked) { input.click(); await sleep(400); } card = await until(() => $('[data-target-card="' + id + '"]'), 8000); } if (!card) return false; card.click(); return Boolean(await until(() => $('section[aria-label="Target"] h3') && $('section[aria-label="Target"] h3').textContent.includes(ARGS.name || "") || $('section[aria-label="Target"] h3'), 10000)); };
const startBtn = () => $("[data-start-target]");
const startMsg = () => $("[data-start-message]");
const startAlert = () => $("[data-start-alert]");
const detailText = () => { const s = $('section[aria-label="Target"]'); return s ? s.innerText : ""; };
const plannerRow = () => $$("dl dt").find((t) => t.textContent.trim() === "Planner")?.parentElement ?? null;
const statusOf = (el) => el ? el.textContent.replace(/\s+/g, " ").trim() : null;
`;

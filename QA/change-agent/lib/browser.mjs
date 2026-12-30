/**
 * The browser of the change-agent QA's page cases (C15, C16): the free-browser wrapper, in its own headless Chrome, with
 * its own session name. The QA works in ONE window, which every page of a case reuses, and closes its browser when a page
 * case ends, also when a check fails. It never closes the operator's Chrome or any tab it did not
 * open. Plain Node, built-ins only.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const FREE_BROWSER = path.join(os.homedir(), ".claude", ".free-browser", "bin", "free-browser");
export const SESSION = "qa-change-agent";

/** Runs one free-browser command; resolves its stdout (trimmed), rejects on a non-zero exit with its stderr. */
export function fb(args, { timeoutMs = 60_000 } = {}) {
	return new Promise((resolve, reject) => {
		execFile(
			FREE_BROWSER,
			args,
			{ env: { ...process.env, FREE_BROWSER_SESSION: SESSION, AGENT_BROWSER_ARGS: "--no-sandbox" }, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err) reject(new Error(`free-browser ${args.join(" ").slice(0, 80)}: ${String(stderr || err.message).slice(0, 300)}`));
				else resolve(String(stdout).trim());
			},
		);
	});
}

/** Evaluates a script in the page and returns its result, parsed as JSON when it is JSON. */
export async function evaluate(script) {
	const out = await fb(["raw", "eval", script]);
	try {
		return JSON.parse(out);
	} catch {
		return out;
	}
}

/** The uncaught errors of the pages since the last `clearErrors` (free-browser's `raw errors`), as text. */
export const pageErrors = () => fb(["raw", "errors"]);
export const clearErrors = () => fb(["raw", "errors", "--clear"]);

/** Saves a screenshot in the run's screenshot folder and returns its path. */
export async function shot(folder, name) {
	fs.mkdirSync(folder, { recursive: true });
	const file = path.join(folder, `${name.replace(/[^a-z0-9-]+/gi, "-")}.png`);
	await fb(["raw", "screenshot", file]);
	return file;
}

/** Opens a page in this session's window, at a viewport. */
export async function openPage(url, width, height) {
	await fb(["open", url]);
	await fb(["raw", "set", "viewport", String(width), String(height)]);
}

/** Waits until a script's probe is true in the page (never a fixed time). */
export async function until(what, probe, timeoutMs = 30_000, step = 250) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		let value = null;
		try {
			value = await evaluate(probe);
		} catch {
			value = null;
		}
		if (value === true || (value && value !== "false" && value !== "null")) return value;
		if (Date.now() >= end) throw new Error(`timed out waiting in the page: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, step));
	}
}

/**
 * Closes the QA's own browser: this session only. Never the wrapper's `stop`: it closes every agent-browser session of the
 * machine and kills by a name pattern, so it would take the browser of another agent with it. Errors are not fatal: the
 * browser may already be gone.
 */
export async function stopBrowser() {
	try {
		await fb(["raw", "close"], { timeoutMs: 30_000 });
	} catch {
		// already closed
	}
}

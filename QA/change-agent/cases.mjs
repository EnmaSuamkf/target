#!/usr/bin/env node
/**
 * The change-agent QA (C1 to C16 of the workflow's context). It starts its own stack in temporary homes: a hub from this
 * folder and a broker from vendor/agent-webhook-bridge, both children of this script on free ports (never 8890, 8893,
 * 8993 or 8994), and the fake agent CLIs first in PATH. It ignores QA_BASE_URL and every other QA_* variable.
 *
 *   node QA/change-agent/cases.mjs                 the whole list
 *   node QA/change-agent/cases.mjs --cases C1,C5   only those
 *
 * C15 and C16 (the page) need no flag: they run when the built page is current (hub/ui/dist/index.html is newer than every
 * file of hub/ui/src), one after the other, in one browser. Otherwise they are NOT RUN, with the reason, and a selected case
 * that did not run makes the exit code non-zero.
 *
 * It prints PASS or FAIL per check and per case, and the last line `QA SUMMARY planned=16 passed=<n> failed=<n>`. It writes
 * results.json (without tokens) and exits non-zero on any failure or NOT RUN. It stops only its own processes, by PID, and
 * its browser, also on SIGINT and SIGTERM, and closes its browser when a browser case ends, also when a check fails.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { SECRETS, CaseFailure, redact, short } from "./lib/check.mjs";
import { REPO, Run, stopFakesOf } from "./lib/stack.mjs";
import { stopBrowser } from "./lib/browser.mjs";
import { CASES_A } from "./lib/cases-a.mjs";
import { CASES_B } from "./lib/cases-b.mjs";
import { CASES_C } from "./lib/cases-c.mjs";
import { CASES_D } from "./lib/cases-d.mjs";
import { CASES_PAGE } from "./lib/cases-page.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLANNED = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C12", "C13", "C14", "C15", "C16"];
const CONCURRENCY = 6;

/** The cases that run on their own stacks in parallel: each has its own pairs, so they do not disturb each other. */
const CASES = {
	C1: { title: "a change at rest", run: CASES_A.c1 },
	C2: { title: "a change while work runs", run: CASES_A.c2 },
	C3: { title: "cancel, replace and restart of a pending change", run: CASES_A.c3 },
	C4: { title: "the handoff's prompt", run: CASES_A.c4 },
	C5: { title: "the handoff sent once and never lost", run: CASES_B.c5 },
	C6: { title: "the waits: a quota wait, a held launch, a paused workflow, a paused Target", run: CASES_B.c6 },
	C7: { title: "retry only this step with another agent", run: CASES_C.c7 },
	C8: { title: "retry from here on with another agent", run: CASES_C.c8 },
	C9: { title: "the Failure recovery's own agent", run: CASES_C.c9 },
	C10: { title: "back and again, restart, adoption, clone and schedule", run: CASES_C.c10 },
	C11: { title: "who ran what", run: CASES_C.c11 },
	C12: { title: "the report to target-server", run: CASES_D.c12 },
	C13: { title: "validation, permissions and MCP", run: CASES_D.c13 },
	C14: { title: "the upgrade from main", run: CASES_D.c14 },
};

/** The page cases: they need the built page and one browser, so they run one after the other, after the others. */
const BROWSER = {
	C15: { title: "the workflow's page, at 390x844 and 1440x900", run: CASES_PAGE.c15 },
	C16: { title: "a failed step, the dialogs and the Target page, at 390x844 and 1440x900", run: CASES_PAGE.c16 },
};

function parseArgs(argv) {
	const index = argv.indexOf("--cases");
	const wanted = index < 0 ? PLANNED : (argv[index + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
	const unknown = wanted.filter((id) => !PLANNED.includes(id));
	if (unknown.length) throw new Error(`unknown case(s): ${unknown.join(", ")}`);
	return { selected: PLANNED.filter((id) => wanted.includes(id)) };
}

/** The newest modification time of every file under a folder, at any depth; 0 when there is none. */
function newestIn(dir) {
	let newest = 0;
	if (!fs.existsSync(dir)) return newest;
	const folders = [dir];
	while (folders.length) {
		const current = folders.pop();
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) folders.push(full);
			else newest = Math.max(newest, fs.statSync(full).mtimeMs);
		}
	}
	return newest;
}

/** Why the page cases cannot run now, or null: the built page must be newer than every file it is built from. */
export function builtPageReason(repo = REPO) {
	const index = path.join(repo, "hub", "ui", "dist", "index.html");
	if (!fs.existsSync(index)) return "the built page does not exist yet (hub/ui/dist/index.html): a later step builds it";
	const built = fs.statSync(index).mtimeMs;
	const sources = newestIn(path.join(repo, "hub", "ui", "src"));
	if (built <= sources) return "the built page is not newer than hub/ui/src: a later step builds it";
	return null;
}

const results = [];
const printed = (line) => console.log(redact(line));
/** The run of this process, and whether a browser case used the browser: what a signal must stop. */
let activeRun = null;
let browserUsed = false;
let stopping = false;

/** The context a case gets: its id, its stack run, and `sub`, which runs one check and prints it PASS or FAIL. */
function caseContext(id, run) {
	const subs = [];
	return {
		id,
		run,
		subs,
		async sub(name, fn) {
			const started = Date.now();
			try {
				await fn();
				subs.push({ name, status: "PASS", ms: Date.now() - started });
				printed(`PASS ${id} ${name}`);
			} catch (err) {
				const message = redact(err instanceof CaseFailure ? err.message : String(err?.stack ?? err?.message ?? err));
				subs.push({ name, status: "FAIL", ms: Date.now() - started, message: message.slice(0, 2000) });
				printed(`FAIL ${id} ${name}: ${short(message, 600)}`);
			}
		},
	};
}

/** The same context with one more thing: `isolated(name, fn)` runs a check on a pair of its own, stopped at its end. */
function isolatedContext(id, run, ctx) {
	ctx.isolated = async (name, fn) => {
		const pair = run.pair(`${id.toLowerCase()}-${name.replace(/[^a-z0-9]+/gi, "").slice(0, 12).toLowerCase()}-${run.pairs.length}`);
		try {
			await pair.setUp();
			await pair.up();
			await ctx.sub(name, () => fn(pair));
		} finally {
			await pair.stopAll();
			stopFakesOf(pair.state, run.bin);
		}
	};
	return ctx;
}

/** Runs one case (its entry) and records its result; its checks print as they end. */
async function runCase(id, run, entry) {
	const ctx = isolatedContext(id, run, caseContext(id, run));
	const started = Date.now();
	let error = null;
	try {
		await entry.run(ctx);
	} catch (err) {
		error = redact(String(err?.message ?? err)).slice(0, 2000);
	}
	const failed = ctx.subs.some((s) => s.status === "FAIL") || error !== null;
	const status = failed ? "FAIL" : "PASS";
	printed(`${status} ${id} ${entry.title}${error ? `: ${short(error, 600)}` : ""}`);
	results.push({ id, title: entry.title, status, durationMs: Date.now() - started, subs: ctx.subs, error });
}

/** Runs the cases in a pool of CONCURRENCY: each case has its own pairs, so they do not disturb each other. */
async function runAll(ids, run) {
	const queue = [...ids];
	const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
		while (queue.length) {
			const id = queue.shift();
			await runCase(id, run, CASES[id]);
		}
	});
	await Promise.all(workers);
}

/** SIGINT and SIGTERM: stop the browser and the processes this run started, then exit. */
async function stopEverything(signal) {
	if (stopping) return;
	stopping = true;
	printed(`QA stopping on ${signal}: its own processes and its browser`);
	if (browserUsed) await stopBrowser();
	if (activeRun) await activeRun.stopAll();
	process.exit(signal === "SIGINT" ? 130 : 143);
}
process.on("SIGINT", () => void stopEverything("SIGINT"));
process.on("SIGTERM", () => void stopEverything("SIGTERM"));

async function main() {
	const { selected } = parseArgs(process.argv.slice(2));
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "qa-change-agent-"));
	const screenshots = path.join(root, "screenshots");
	fs.mkdirSync(screenshots, { recursive: true });
	const run = new Run({ root, logs: path.join(root, "logs") });
	activeRun = run;
	SECRETS.values = run.secrets;
	printed(`QA change-agent: stack in ${root}`);
	const pageReason = builtPageReason();
	try {
		await runAll(selected.filter((id) => CASES[id]), run);
		for (const id of selected.filter((x) => BROWSER[x])) {
			if (pageReason) {
				const reason = `a browser case: ${pageReason}`;
				printed(`NOT RUN ${id} ${BROWSER[id].title}: ${reason}`);
				results.push({ id, title: BROWSER[id].title, status: "NOT RUN", reason, subs: [] });
				continue;
			}
			browserUsed = true;
			await runCase(id, run, BROWSER[id]);
		}
	} finally {
		await run.stopAll();
		if (browserUsed) await stopBrowser();
	}
	const passed = results.filter((r) => r.status === "PASS").length;
	const failed = results.filter((r) => r.status === "FAIL").length;
	const notRun = results.filter((r) => r.status === "NOT RUN").length;
	const order = (a, b) => PLANNED.indexOf(a.id) - PLANNED.indexOf(b.id);
	const out = {
		generatedAt: new Date().toISOString(),
		planned: PLANNED.length,
		selected,
		summary: { passed, failed, notRun },
		cases: results.sort(order),
	};
	const text = redact(JSON.stringify(out, null, 2));
	fs.writeFileSync(path.join(HERE, "results.json"), `${text}\n`);
	printed(`QA SUMMARY planned=${PLANNED.length} passed=${passed} failed=${failed}`);
	// A selected case that did not run is not a pass: the exit code says so.
	process.exitCode = failed > 0 || notRun > 0 ? 1 : 0;
}

main().catch(async (err) => {
	printed(`QA crashed: ${short(String(err?.stack ?? err), 1200)}`);
	if (browserUsed) await stopBrowser();
	if (activeRun) await activeRun.stopAll();
	process.exitCode = 1;
});

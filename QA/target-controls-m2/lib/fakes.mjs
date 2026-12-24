/**
 * The fake agent CLIs of the Target controls M2 QA (cases.mjs). Plain Node, built-ins only.
 *
 * A fake is a `claude` executable first in PATH. It is never a real CLI: it records each
 * run it is asked for (in STATE/invocations.jsonl, with the prompt replaced) and does only
 * what its prompt and the state folder say:
 *
 *   [[QA-FAKE id=<name> hold]]   the run waits until STATE/release-<name> exists
 *   [[QA-FAKE id=<name> fail=N]] the first N runs of that id fail
 *   STATE/hold-<name>            (a file) the same hold, for a run whose prompt the case does not write
 *                                (a recovery agent, a branch agent): <name> is the id or the folder's name
 *   STATE/judge-reject-<folder>  (a file with N) the first N judgements of that folder reject, with a reason
 *   STATE/judge-hold-<folder>    (a file) a judgement of that folder waits until STATE/release-judge-<folder>
 *
 * Judgements are the runs whose prompt has `true|false` (the acceptance judge); a recovery
 * agent is `You are the Failure recovery agent`. Launches are counted from invocations.jsonl by
 * the cases, never from what the hub says. Every process a fake starts records its PID, and
 * stopFakes stops only those, by PID, after checking their command line is one of ours.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { NODE } from "../../target-controls-m1/lib/stack.mjs";

const FAKE_PROGRAM = String.raw`// QA fake agent CLI (QA/target-controls-m2). Never a real CLI.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const as = globalThis.QA_FAKE_AS;
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
	process.stdout.write(as + " 99.0.0-qa (QA fake)\n");
	process.exit(0);
}
const state = process.env.QA_FAKE_STATE;
if (!state || !fs.existsSync(state)) {
	process.stderr.write("QA fake " + as + ": no QA_FAKE_STATE, refusing to run\n");
	process.exit(3);
}
if (as !== "claude") {
	process.stderr.write("QA fake " + as + ": not run by these cases\n");
	process.exit(1);
}
const p = args.indexOf("-p");
const prompt = p >= 0 ? (args[p + 1] ?? "") : "";
const promptIndex = p >= 0 ? p + 1 : -1;
const r = args.indexOf("--resume");
const resume = r >= 0 ? args[r + 1] : null;

const recovery = prompt.includes("You are the Failure recovery agent");
const judge = prompt.includes("true|false") && !recovery;
const kind = judge ? "judge" : recovery ? "recovery" : "task";
const directives = (tag) => [...prompt.matchAll(new RegExp("\\[\\[" + tag + " ([^\\]]*)\\]\\]", "g"))];
const parse = (text) => {
	const out = {};
	for (const pair of text.trim().split(/\s+/)) {
		const [k, v] = pair.split("=");
		out[k] = v ?? "1";
	}
	return out;
};
const last = directives("QA-FAKE").at(-1);
const d = last ? parse(last[1]) : {};
const label = path.basename(process.cwd());
const id = d.id ?? label;
const key = kind === "judge" ? label : id;
const counterFile = path.join(state, "count-" + id + "-" + kind + ".txt");
const n = Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : "0") + 1;
fs.writeFileSync(counterFile, String(n));
const session = resume ?? crypto.randomUUID();
fs.writeFileSync(path.join(state, "pid-" + kind + "-" + key + "-" + process.pid), String(process.pid));
fs.appendFileSync(path.join(state, "invocations.jsonl"), JSON.stringify({
	at: new Date().toISOString(),
	label,
	cwd: process.cwd(),
	id,
	kind,
	n,
	resume,
	session,
	args: args.map((a, i) => (i === promptIndex ? "<prompt>" : a)),
}) + "\n");

const waitFor = (file) => {
	const until = Date.now() + 240000;
	while (!fs.existsSync(file) && Date.now() < until) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	}
};

if (judge) {
	const holdJudge = path.join(state, "judge-hold-" + label);
	if (fs.existsSync(holdJudge)) {
		fs.writeFileSync(path.join(state, "judge-held-" + label + "-" + n), "1");
		waitFor(path.join(state, "release-judge-" + label));
	}
	const rejectFile = path.join(state, "judge-reject-" + label);
	if (fs.existsSync(rejectFile)) {
		const left = Number(fs.readFileSync(rejectFile, "utf8")) || 0;
		if (left > 0) {
			fs.writeFileSync(rejectFile, String(left - 1));
			fs.writeFileSync(path.join(state, "judge-rejected-" + label + "-" + n), "1");
			process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ ok: false, reason: "QA fake judge rejects on purpose" }), session_id: session }));
			process.exit(0);
		}
	}
	process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ ok: true, reason: "QA fake judge accepts" }), session_id: session }));
	process.exit(0);
}
const holdName = (recovery ? "recovery-" : "") + key; // a recovery run has its own hold, apart from its step's run
const holdRun = d.hold !== undefined || fs.existsSync(path.join(state, "hold-" + holdName));
if (holdRun) {
	fs.writeFileSync(path.join(state, "held-" + key + "-" + n), "1");
	waitFor(path.join(state, "release-" + holdName));
}
if (d.fail !== undefined && n <= Number(d.fail)) {
	process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "QA fake fails on purpose", session_id: session }));
	process.stderr.write("QA fake: failing on purpose (run " + n + ")\n");
	process.exit(1);
}
if (recovery && fs.existsSync(path.join(state, "relaunch-" + holdName))) {
	// As its prompt tells it: the relaunch with the recovery's own token, at the base URL the prompt gives.
	const token = (prompt.match(/Token: ([0-9a-f]{32,})/) ?? [])[1]; // the prompt may carry its newlines escaped
	const base = (prompt.match(/(https?:\/\/[^\s']+)\/relaunch/) ?? [])[1];
	const res = await fetch(base + "/relaunch", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ summary: "QA fake recovery relaunches" }) });
	const answer = await res.text();
	fs.writeFileSync(path.join(state, "relaunched-" + holdName + "-" + n), res.status + " " + answer.slice(0, 400));
}
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "QA-OK " + id, session_id: session }));
process.exit(0);
`;

/** Writes the fake CLIs into binDir (claude is the one these cases run; the others only answer --version). */
export function writeFakes(binDir) {
	const impl = path.join(binDir, "qa-fake-cli.mjs");
	fs.writeFileSync(impl, FAKE_PROGRAM, { mode: 0o600 });
	for (const name of ["claude", "codex", "copilot", "agent", "free-code"]) {
		const file = path.join(binDir, name);
		fs.writeFileSync(file, `#!${NODE}\nglobalThis.QA_FAKE_AS = ${JSON.stringify(name)};\nawait import(${JSON.stringify(pathToFileURL(impl).href)});\n`, { mode: 0o755 });
	}
}

/** The fake runs this script recorded, oldest first. */
export function invocationsOf(stateDir) {
	const file = path.join(stateDir, "invocations.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

/** Whether a fake run with this folder label (or id) and kind was recorded. */
export const countRuns = (stateDir, { label, id, kind = "task" }) =>
	invocationsOf(stateDir).filter((r) => (label === undefined || r.label === label) && (id === undefined || r.id === id) && r.kind === kind).length;

/** Stops the fake processes this run started, by the PIDs they recorded, after their command line is checked. */
export function stopFakes(stateDir, binDir) {
	for (const name of fs.readdirSync(stateDir)) {
		if (!name.startsWith("pid-")) continue;
		const pid = Number(fs.readFileSync(path.join(stateDir, name), "utf8"));
		try {
			const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (cmdline.includes(binDir)) process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
}

/** The PIDs the fakes recorded for a key (the held run's process, to check it is still alive). */
export function pidsOf(stateDir, key) {
	return fs
		.readdirSync(stateDir)
		.filter((name) => name.startsWith("pid-") && name.includes(`-${key}-`))
		.map((name) => Number(fs.readFileSync(path.join(stateDir, name), "utf8")));
}

/** True while a process is alive (signal 0; no signal is sent). */
export function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

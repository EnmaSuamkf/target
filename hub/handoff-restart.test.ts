/**
 * The handoff across a real hub restart (contract B3): a hub process stops while a launch is with the broker and the
 * broker has not answered it. The handoff was not accepted, so it is still owed; the next hub process, started from
 * nothing, sends the launch with the handoff in its first prompt.
 *
 * The lives are real processes (fixtures/handoff-restart-life.ts): each one starts, does its part, prints its result
 * and exits. The broker is a real HTTP server in this process, and it records what the lives send: the agent the hook
 * names, the session, and the prompt. It can be told to hold a request without answering it, which is the broker that
 * does not answer.
 */
import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-handoff-restart-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });

const hooksFile = path.join(awbHome, "hooks.json");

/** What the broker received from the lives: one entry per request, in order. */
interface Received {
	/** The hook's name (the workflow's agent name, or a standalone or recovery hook's). */
	name: string;
	/** The agent the hook named when the request came in (read from hooks.json then). */
	runner: string | null;
	/** The session the run resumes (the `sessionid` header), or null for a new conversation. */
	session: string | null;
	/** The prompt, as the hub sent it. */
	input: string;
	/** Whether the broker answered it (accepted it). */
	accepted: boolean;
}
const received: Received[] = [];
/** "accepted": the broker answers at once. "silent": it takes the request and never answers. */
let mode: "accepted" | "silent" = "accepted";
const openRequests: http.ServerResponse[] = [];

function hookRunner(name: string): string | null {
	const hooks = (JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, { consumers?: string[] }> }).hooks;
	const spawn = (hooks[name]?.consumers ?? []).find((c) => c.startsWith("spawn:"));
	return spawn ? spawn.slice("spawn:".length) : null;
}

const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		let body: { input?: string } = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { input?: string };
		} catch {
			body = {};
		}
		const name = decodeURIComponent((req.url ?? "").split("/")[2] ?? "");
		const session = req.headers.sessionid;
		received.push({
			name,
			runner: hookRunner(name),
			session: typeof session === "string" ? session : null,
			input: body.input ?? "",
			accepted: mode === "accepted",
		});
		if (mode === "silent") {
			openRequests.push(res);
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;
// The hooks file names the broker's port: the lives create their hooks on it.
fs.writeFileSync(hooksFile, JSON.stringify({ host: "127.0.0.1", port: brokerPort, hooks: {} }));

after(() => {
	for (const res of openRequests) res.destroy();
	broker.closeAllConnections();
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

const execFileAsync = promisify(execFile);
const life = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "handoff-restart-life.ts");

/** One life of the hub: a new process, with the same homes, that prints its RESULT line and exits. */
async function hubLife(phase: "build" | "crash" | "resume", input: Record<string, string> = {}): Promise<Record<string, any>> {
	const { stdout } = await execFileAsync(process.execPath, [life, phase, JSON.stringify(input)], {
		env: process.env,
		timeout: 60_000,
	});
	const line = stdout.split("\n").reverse().find((l) => l.startsWith("RESULT "));
	assert.ok(line, `the ${phase} life printed its result: ${stdout}`);
	return JSON.parse(line.slice("RESULT ".length)) as Record<string, any>;
}

test("a hub that stops before the broker accepts a launch: the next hub process carries the handoff in its first prompt", async () => {
	const workdir = fs.mkdtempSync(path.join(tmpHome, "wd-"));
	const build = await hubLife("build", { workdir });
	const workflowId = build.workflowId as string;
	assert.equal(build.applied, true, "the agent changed at rest, after two finished steps");
	assert.equal(build.state.handoffFrom, "claude", "a handoff is owed from the agent that worked");
	assert.equal(build.state.handoffRun, null, "nothing has carried it yet");
	assert.ok(received.length >= 3, "the first life sent its context turn and two steps");

	// The hub stops with the launch with the broker, unanswered.
	mode = "silent";
	const crash = await hubLife("crash", { workflowId });
	mode = "accepted";
	const stepId = crash.stepId as string;
	assert.equal(crash.stepStatus, "pending", "the step is not queued: the broker has not accepted its launch");
	assert.equal(crash.state.handoffRun, null, "a launch the broker did not answer is not delivered");
	assert.equal(crash.state.handoffFrom, "claude", "the handoff is still owed");
	const unanswered = received.at(-1)!;
	assert.equal(unanswered.accepted, false, "the broker received it and did not answer");
	assert.equal(unanswered.runner, "codex");
	assert.match(unanswered.input, /Another agent \(claude\) worked on this workflow before/, "the unanswered launch carried it");

	// A new hub process boots from nothing and runs the step: the handoff goes in its first prompt.
	const resume = await hubLife("resume", { workflowId, stepId });
	assert.equal(resume.stepBefore, "pending", "the new process finds the step still pending");
	const answered = received.at(-1)!;
	assert.equal(answered.accepted, true, "the broker answered the new process's launch");
	assert.equal(answered.runner, "codex", "on the new agent");
	assert.equal(answered.session, null, "in a new conversation");
	assert.match(answered.input, /Another agent \(claude\) worked on this workflow before/, "the handoff is in the first prompt");
	assert.match(answered.input, /The steps of this workflow that have finished/);
	assert.match(answered.input, /BACKGROUND-OF-THE-RESTART/, "and the full context");
	assert.equal(resume.state.handoffRun, stepId, "delivered by the accepted run");
	assert.ok(resume.repairs, "the boot repairs ran in the new process");
});

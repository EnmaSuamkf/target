/**
 * The handoff (contract B3): the first prompt of a workflow's new conversation, after its agent was changed. The tests
 * read the exact prompt that reaches the broker: the six parts in order, the index, the last three results, the
 * budget, the cut and the redaction, the once-only delivery and its way back, and the steps that never carry it.
 *
 * The broker is a fetch stub on the hook URLs: it records each attempt, the agent the hook names, the session the run
 * resumes and the prompt, and answers in the mode the test sets (accepted, refused, no answer, unreachable). The
 * hub's own modules run unchanged; the tests play the agent through `onStepResult`.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-handoff-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");
process.env.AWB_HOME = path.join(tmpHome, ".agent-webhook-bridge");
fs.mkdirSync(process.env.TARGET_HOME, { recursive: true });
fs.mkdirSync(process.env.AWB_HOME, { recursive: true });

const { getContextStep, getStep, getWorkflow, open } = await import("./db.ts");
const { hookRuntime } = await import("./awb.ts");
const { loadConfig } = await import("./config.ts");
const { dispatchTiming } = await import("./runner.ts");
const { stepResultPath } = await import("./step-results.ts");
const { _quotaLaunchImpl } = await import("./quota-wait.ts");
const { saveQuotaSettings } = await import("./quota-gate.ts");
const { insertPipeline } = await import("./pipeline-store.ts");
const {
	addStep,
	createWorkflow,
	forgetInMemoryWorkForTests,
	onStepResult,
	recheckQuotaWait,
	requestWorkflowAgent,
	restartWorkflow,
	runStep,
	setQuotaWaitRuntime,
	startWorkflow,
} = await import("./workflow.ts");

const cfg = loadConfig();
const logs: string[] = [];
const log = (message: string) => {
	logs.push(message);
};

// --- the broker: a fetch stub on the hook URLs ----------------------------------------------

type Mode = "accepted" | "refused" | "silent" | "unreachable";
let mode: Mode = "accepted";

interface Attempt {
	/** The hook's name (the workflow's agent name, a standalone step's hook, or a recovery's). */
	name: string;
	/** The agent the hook named when it was called. */
	runner: string | null;
	/** The session the run resumes (the `sessionid` header), or null for a new conversation. */
	session: string | null;
	/** The prompt, exactly as the hub sent it. */
	input: string;
	/** Whether the broker accepted it (answered 200). */
	accepted: boolean;
}
const attempts: Attempt[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const at = url.indexOf("/hook/");
	if (at < 0) return realFetch(input, init);
	const name = decodeURIComponent(url.slice(at + "/hook/".length));
	const body = init?.body ? (JSON.parse(String(init.body)) as { input?: string }) : {};
	const headers = (init?.headers ?? {}) as Record<string, string>;
	const hook = JSON.parse(fs.readFileSync(path.join(process.env.AWB_HOME!, "hooks.json"), "utf8")).hooks?.[name] as
		| { consumers?: string[] }
		| undefined;
	const spawn = (hook?.consumers ?? []).find((c) => c.startsWith("spawn:"));
	const record: Attempt = {
		name,
		runner: spawn ? spawn.slice("spawn:".length) : null,
		session: headers.sessionid ?? null,
		input: body.input ?? "",
		accepted: mode === "accepted",
	};
	attempts.push(record);
	if (mode === "unreachable") {
		throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" }) });
	}
	if (mode === "silent") {
		return new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new DOMException("the broker does not answer", "AbortError")));
		});
	}
	if (mode === "refused") return new Response("refused", { status: 500 });
	return new Response("{}", { status: 200 });
}) as typeof fetch;

/** The attempts to the workflow's own agent hook, oldest first. */
function attemptsOf(workflowId: string): Attempt[] {
	const name = getWorkflow(workflowId)!.agentName;
	return attempts.filter((a) => a.name === name);
}

async function settle(ms = 25): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!check()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

afterEach(() => {
	mode = "accepted";
	dispatchTiming.timeoutMs = 10_000;
	_quotaLaunchImpl.read = null;
	saveQuotaSettings({ enabled: false });
	setQuotaWaitRuntime(null);
});

test.after(() => {
	globalThis.fetch = realFetch;
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

let seq = 0;
function freshWorkdir(): string {
	return fs.mkdtempSync(path.join(tmpHome, "wd-"));
}

/** A workflow on claude with a conversation context, and the three steps of the work already finished on it. */
async function finishedWorkflow(context: string | null = "CONTEXT-OF-THE-WORKFLOW"): Promise<{
	id: string;
	s1: string;
	s2: string;
}> {
	const wf = createWorkflow(`QA- handoff ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: context });
	const s1 = addStep(wf.id, "QA- step one");
	const s2 = addStep(wf.id, "QA- step two");
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, s1.id, s2.id]);
	await until(() => attemptsOf(wf.id).length === 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "Acknowledged.", sessionId: "sess-claude" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 2, "step one");
	await onStepResult(s1.id, { ok: true, result: "result of step one", sessionId: "sess-claude" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 3, "step two");
	await onStepResult(s2.id, { ok: true, result: "result of step two", sessionId: "sess-claude" }, cfg, log);
	await until(() => getWorkflow(wf.id)!.status === "completed", "the workflow completed");
	return { id: wf.id, s1: s1.id, s2: s2.id };
}

/** Changes the workflow's agent to codex, at rest. */
function changeToCodex(workflowId: string): void {
	const answer = requestWorkflowAgent(workflowId, { runner: "codex", model: null, effort: null, recoveryModel: null, recoveryEffort: null }, log, cfg);
	assert.equal(answer.applied, true, "the change applies at rest");
	assert.equal(hookRuntime(getWorkflow(workflowId)!.hookUrl).harness, "codex");
}

/** The byte count of what sits between each BEGIN and END of the results blocks, summed. */
function resultBytes(prompt: string): number {
	let total = 0;
	for (const match of prompt.matchAll(/----- BEGIN RESULT OF [^\n]+ -----\n([\s\S]*?)\n----- END RESULT OF [^\n]+ -----/g)) {
		total += Buffer.byteLength(match[1]!, "utf8");
	}
	return total;
}

const CARRIED = "Another agent (claude) worked on this workflow before this conversation.";

// --- the six parts, in their order -----------------------------------------------------------

test("the first prompt of the new conversation carries the six parts of B3, in order, with the full context", async () => {
	const { id } = await finishedWorkflow("CONTEXT-OF-THE-WORKFLOW\nsecond paragraph of the background");
	changeToCodex(id);
	const ctx = getContextStep(id)!;
	assert.equal(ctx.status, "done", "the context step finished before the change");
	const s3 = addStep(id, "QA- step three, on codex");
	const since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the first prompt on codex");
	const first = attempts[since]!;
	assert.equal(first.runner, "codex");
	assert.equal(first.session, null, "a new conversation");
	const prompt = first.input;

	const markers = [
		"CONTEXT-OF-THE-WORKFLOW\nsecond paragraph of the background", // 1: the full context
		CARRIED, // 2: the note
		"The steps of this workflow that have finished", // 3: the index
		"The results of the last three finished steps, newest first", // 4: the results
		"The results of every step of this workflow are in the folder", // 5: the folder
		"QA- step three, on codex", // 6: the step's own prompt
	];
	const at = markers.map((m) => {
		const i = prompt.indexOf(m);
		assert.ok(i >= 0, `the prompt has: ${m}`);
		return i;
	});
	assert.deepEqual(at, [...at].sort((a, b) => a - b), "in the order of B3");
	assert.equal(prompt.indexOf(CARRIED), prompt.lastIndexOf(CARRIED), "the note is there once");
});

test("the index has one line per finished step: number, title, status, agent and the path of its result file", async () => {
	const wf = createWorkflow(`QA- handoff index ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG" });
	const pipeline = insertPipeline({ source: "name: build\nsteps:\n  - name: Build\n    run: echo built\n", approve: true });
	const command = addStep(wf.id, "QA- the build command", { kind: "command", pipelineId: pipeline.id, pipelineInputs: {} });
	const s1 = addStep(wf.id, "QA- step one");
	const s2 = addStep(wf.id, "QA- step two that fails");
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, command.id, s1.id, s2.id]);
	await until(() => attemptsOf(wf.id).length === 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-i" }, cfg, log);
	await until(() => getStep(command.id)?.status === "done", "the command step");
	await until(() => attemptsOf(wf.id).length === 2, "step one");
	await onStepResult(s1.id, { ok: true, result: "one", sessionId: "sess-i" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 3, "step two");
	await onStepResult(s2.id, { ok: false, error: "it broke" }, cfg, log);
	await until(() => getStep(s2.id)?.status === "failed", "step two failed");
	changeToCodex(wf.id);

	const next = addStep(wf.id, "QA- the next step");
	const since = attempts.length;
	await runStep(wf.id, next.id, cfg, log);
	await until(() => attempts.length > since, "the next prompt");
	const prompt = attempts[since]!.input;
	const lineFor = (stepId: string, title: string, status: string, agent: string): string => {
		const step = getStep(stepId)!;
		return `- Step ${step.orderIndex + 1}: ${title} — ${status} — agent: ${agent} — \`${stepResultPath(getWorkflow(wf.id)!.agentName, step)}\``;
	};
	assert.ok(prompt.includes(lineFor(command.id, "QA- the build command", "done", "no agent (pipeline only)")), "the command step's line");
	assert.ok(prompt.includes(lineFor(s1.id, "QA- step one", "done", "claude")), "step one's line");
	assert.ok(prompt.includes(lineFor(s2.id, "QA- step two that fails", "failed", "claude")), "step two's line, failed");
	const indexLines = prompt.split("\n").filter((l) => /^- Step \d+: /.test(l));
	assert.equal(indexLines.length, 3, "one line per finished step");
	assert.ok(!prompt.includes("QA- the next step\n- Step"), "the step itself is not in the index");
});

test("the last three results are between BEGIN and END lines, newest first, redacted; the rest are not carried", async () => {
	const wf = createWorkflow(`QA- handoff last ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG" });
	const steps = ["one", "two", "three", "four"].map((word) => addStep(wf.id, `QA- step ${word}`));
	const results = ["result-ONE", "result-TWO with ghp_abcdefghijklmnop1234 inside", "result-THREE", "result-FOUR"];
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, ...steps.map((s) => s.id)]);
	await until(() => attemptsOf(wf.id).length === 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-l" }, cfg, log);
	for (let i = 0; i < steps.length; i++) {
		await until(() => attemptsOf(wf.id).length === i + 2, `step ${i + 1}`);
		await onStepResult(steps[i]!.id, { ok: true, result: results[i]!, sessionId: "sess-l" }, cfg, log);
	}
	await until(() => getWorkflow(wf.id)!.status === "completed", "completed");
	changeToCodex(wf.id);

	const next = addStep(wf.id, "QA- after the four");
	const since = attempts.length;
	await runStep(wf.id, next.id, cfg, log);
	await until(() => attempts.length > since, "the prompt");
	const prompt = attempts[since]!.input;
	const blocks = [...prompt.matchAll(/----- BEGIN RESULT OF STEP (\d+) \([0-9a-f]{8}\) -----\n([\s\S]*?)\n----- END RESULT OF/g)];
	assert.deepEqual(blocks.map((b) => b[1]), ["4", "3", "2"], "the last three, newest first");
	assert.ok(blocks[0]![2]!.includes("result-FOUR") && blocks[1]![2]!.includes("result-THREE"));
	assert.ok(!prompt.includes("result-ONE"), "the first step is not carried: it is in the index and in its file");
	assert.ok(!prompt.includes("ghp_abcdefghijklmnop1234"), "the token is redacted");
	assert.ok(blocks[2]![2]!.includes("result-TWO with *** inside"), "the token is replaced by ***");
});

test("the three results share 16 KiB, newest first; a cut one says it is cut and names its file", async () => {
	const wf = createWorkflow(`QA- handoff budget ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG" });
	const steps = ["one", "two", "three", "four"].map((word) => addStep(wf.id, `QA- step ${word}`));
	const results = ["a".repeat(2000), "Y".repeat(40_000), "X".repeat(100), "Z".repeat(12_000)];
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, ...steps.map((s) => s.id)]);
	await until(() => attemptsOf(wf.id).length === 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-b" }, cfg, log);
	for (let i = 0; i < steps.length; i++) {
		await until(() => attemptsOf(wf.id).length === i + 2, `step ${i + 1}`);
		await onStepResult(steps[i]!.id, { ok: true, result: results[i]!, sessionId: "sess-b" }, cfg, log);
	}
	await until(() => getWorkflow(wf.id)!.status === "completed", "completed");
	changeToCodex(wf.id);

	const next = addStep(wf.id, "QA- after the budget");
	const since = attempts.length;
	await runStep(wf.id, next.id, cfg, log);
	await until(() => attempts.length > since, "the prompt");
	const prompt = attempts[since]!.input;
	// Read each block by its own BEGIN and END lines: the paths in the prompt may contain any letter.
	const blockOf = (position: number): { body: string; start: number; end: number } => {
		const match = prompt.match(new RegExp(`----- BEGIN RESULT OF STEP ${position} \\([0-9a-f]{8}\\) -----\\n([\\s\\S]*?)\\n----- END RESULT OF STEP ${position} `));
		assert.ok(match, `the block of step ${position}`);
		return { body: match[1]!, start: match.index!, end: match.index! + match[0].length };
	};
	const four = blockOf(4);
	const three = blockOf(3);
	const two = blockOf(2);
	assert.equal(four.body, "Z".repeat(12_000), "the newest result, in full, fits first");
	assert.equal(three.body, "X".repeat(100));
	assert.match(two.body, /^Y+$/, "the second one is shown");
	assert.equal(two.body.length, 16 * 1024 - 12_000 - 100, "and gets what is left of the 16 KiB");
	assert.equal(resultBytes(prompt), 16 * 1024, "the three together fill 16 KiB exactly, and not more");
	assert.ok(four.start < three.start && three.start < two.start, "newest first");
	const cut = prompt.indexOf("[The result was cut", two.end);
	assert.ok(cut > two.end, "the cut note follows the cut block");
	assert.equal(prompt.split("[The result was cut").length - 1, 1, "only the cut result says so");
	const cutNote = prompt.slice(cut, prompt.indexOf("]", cut) + 1);
	assert.ok(cutNote.includes(stepResultPath(getWorkflow(wf.id)!.agentName, getStep(steps[1]!.id)!)), "and names its file");
});

test("a missing result file does not break the prompt: it is written again, and an empty result is said to be empty", async () => {
	const { id, s1, s2 } = await finishedWorkflow("BG");
	// Step one's file is lost, step two reports nothing.
	fs.rmSync(stepResultPath(getWorkflow(id)!.agentName, getStep(s1)!), { force: true });
	changeToCodex(id);
	const s3 = addStep(id, "QA- step three after losses");
	const since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the prompt");
	assert.ok(fs.existsSync(stepResultPath(getWorkflow(id)!.agentName, getStep(s1)!)), "the file named in the index exists");
	assert.ok(attempts[since]!.input.includes("result of step two"), "the results it has are carried");
	assert.ok(getStep(s2), "step two is still there");
});

test("a finished step with an empty result is named in the index, and its last-results block says it reported nothing", async () => {
	const wf = createWorkflow(`QA- handoff empty ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG" });
	const s1 = addStep(wf.id, "QA- silent step");
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, s1.id]);
	await until(() => attemptsOf(wf.id).length === 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-e" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 2, "the silent step");
	await onStepResult(s1.id, { ok: true, result: "", sessionId: "sess-e" }, cfg, log);
	await until(() => getWorkflow(wf.id)!.status === "completed", "completed");
	changeToCodex(wf.id);
	const next = addStep(wf.id, "QA- after the silent one");
	const since = attempts.length;
	await runStep(wf.id, next.id, cfg, log);
	await until(() => attempts.length > since, "the prompt");
	const prompt = attempts[since]!.input;
	assert.ok(prompt.includes(`— done — agent: claude — \`${stepResultPath(getWorkflow(wf.id)!.agentName, getStep(s1.id)!)}\``));
	assert.ok(prompt.includes("(it reported no result)"));
	assert.ok(fs.existsSync(stepResultPath(getWorkflow(wf.id)!.agentName, getStep(s1.id)!)), "its file exists, empty of result");
});

// --- the second prompt, and the steps that never carry it -------------------------------------

test("the second prompt of the conversation resumes its session and has no handoff", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const s3 = addStep(id, "QA- first codex step");
	const s4 = addStep(id, "QA- second codex step");
	let since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the first prompt");
	assert.match(attempts[since]!.input, /Another agent \(claude\)/);
	await onStepResult(s3.id, { ok: true, result: "three", sessionId: "sess-codex-1" }, cfg, log);
	since = attempts.length;
	await runStep(id, s4.id, cfg, log);
	await until(() => attempts.length > since, "the second prompt");
	const second = attempts[since]!;
	assert.equal(second.session, "sess-codex-1", "it resumes the session");
	assert.ok(!second.input.includes("Another agent"), "no handoff");
	assert.ok(!second.input.includes("The steps of this workflow that have finished"));
	assert.ok(second.input.includes("QA- second codex step"));
});

test("a standalone step's prompt and a judge's prompt carry no handoff", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const standalone = addStep(id, "QA- a standalone step", { kind: "standalone", useSubagent: false, standaloneEffort: "high" });
	const judged = addStep(id, "QA- a judged step", { acceptanceCriteria: "the answer says yes", maxRetries: 0 });
	let since = attempts.length;
	await runStep(id, standalone.id, cfg, log);
	await until(() => attempts.length > since, "the standalone prompt");
	const standaloneAttempt = attempts[since]!;
	assert.ok(standaloneAttempt.name.includes("-standalone-"), "its own hook");
	assert.ok(!standaloneAttempt.input.includes("Another agent"), "a standalone step has none");
	await onStepResult(standalone.id, { ok: true, result: "standalone answer", sessionId: "sess-sa" }, cfg, log);

	// The judged step's first run gives back no session: its judge runs in a fresh session, which has no handoff either.
	since = attempts.length;
	await runStep(id, judged.id, cfg, log);
	await until(() => attempts.length > since, "the judged step's run");
	assert.ok(attempts[since]!.input.includes("Another agent"), "the step's own run carries the handoff");
	await onStepResult(judged.id, { ok: true, result: "yes" }, cfg, log);
	await until(() => attempts.length > since + 1, "the judge");
	const judge = attempts[since + 1]!;
	assert.equal(judge.session, null, "a fresh session for the judge");
	assert.ok(!judge.input.includes("Another agent"), "a judge has none");
});

test("a recovery's prompt carries no handoff", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const judged = addStep(id, "QA- a step that fails its judge", {
		acceptanceCriteria: "the answer says six",
		maxRetries: 0,
		recoverOnFailure: true,
	});
	const since = attempts.length;
	await runStep(id, judged.id, cfg, log);
	await until(() => attempts.length > since, "the step");
	await onStepResult(judged.id, { ok: true, result: "five" }, cfg, log);
	await until(() => attempts.length > since + 1, "the judge");
	await onStepResult(judged.id, { ok: true, result: JSON.stringify({ ok: false, reason: "not six" }) }, cfg, log);
	const recoveryHook = `${getWorkflow(id)!.agentName}-recovery`;
	await until(() => attempts.some((a) => a.name === recoveryHook), "the recovery run");
	const recovery = attempts.find((a) => a.name === recoveryHook)!;
	assert.ok(!recovery.input.includes("Another agent"), "a recovery has none");
});

test("a workflow with no finished step has the ordinary first prompt, and one whose agent never changed has none", async () => {
	const wf = createWorkflow(`QA- handoff none ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG" });
	changeToCodex(wf.id);
	const s1 = addStep(wf.id, "QA- the first step of a fresh workflow");
	const since = attempts.length;
	await startWorkflow(wf.id, cfg, log, [s1.id]);
	await until(() => attempts.length > since, "the first prompt");
	const first = attempts[since]!.input;
	assert.ok(!first.includes("Another agent"));
	assert.ok(!first.includes("The steps of this workflow that have finished"));

	const { id } = await finishedWorkflow("BG");
	const later = addStep(id, "QA- a step that never saw a change");
	const sinceLater = attempts.length;
	await runStep(id, later.id, cfg, log);
	await until(() => attempts.length > sinceLater, "the later prompt");
	assert.equal(attempts[sinceLater]!.runner, "claude");
	assert.ok(!attempts[sinceLater]!.input.includes("Another agent"));
	assert.ok(!attempts[sinceLater]!.input.includes("The steps of this workflow that have finished"));
});

test("a pending standalone output appears once in the prompt, and is not repeated among the last three", async () => {
	const { id } = await finishedWorkflow("BG");
	const standalone = addStep(id, "QA- a standalone that owes its output", { kind: "standalone", useSubagent: false });
	await runStep(id, standalone.id, cfg, log);
	await until(() => attempts.some((a) => a.name.includes("-standalone-")), "the standalone run");
	await onStepResult(standalone.id, { ok: true, result: "PENDING-OUTPUT-MARKER", sessionId: "sess-p" }, cfg, log);
	changeToCodex(id);
	const next = addStep(id, "QA- the step that carries the output");
	const since = attempts.length;
	await runStep(id, next.id, cfg, log);
	await until(() => attempts.length > since, "the prompt");
	const prompt = attempts[since]!.input;
	assert.equal(prompt.split("PENDING-OUTPUT-MARKER").length - 1, 1, "the output appears once");
	assert.ok(prompt.includes("Another agent"));
});

// --- the once-only delivery, and its way back --------------------------------------------------

test("a refused launch gives the handoff back: the next launch carries it again", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const s3 = addStep(id, "QA- refused first");
	mode = "refused";
	await runStep(id, s3.id, cfg, log);
	await until(() => getStep(s3.id)?.status === "failed", "the refusal");
	assert.equal(getWorkflow(id)!.handoffRun, null, "not delivered");
	mode = "accepted";
	const since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the second launch");
	assert.ok(attempts[since]!.input.includes("Another agent"), "carried again");
	assert.equal(attempts[since]!.accepted, true);
});

test("a broker that does not answer and a broker that cannot be reached both give the handoff back", async () => {
	dispatchTiming.timeoutMs = 150;
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const s3 = addStep(id, "QA- unanswered first");
	mode = "silent";
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length >= 1 && getWorkflow(id)!.handoffRun === null, "the unanswered attempt");
	mode = "unreachable";
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length >= 2, "the unreachable attempt");
	assert.ok(attempts.slice(-2).every((a) => a.input.includes("Another agent")), "both attempts carried it");
	assert.equal(getWorkflow(id)!.handoffRun, null, "neither was taken");
	mode = "accepted";
	const since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the accepted launch");
	assert.ok(attempts[since]!.input.includes("Another agent"));
});

test("a hub restart before the broker accepted: the next launch carries the handoff", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const s3 = addStep(id, "QA- restarted before accepted");
	mode = "refused";
	await runStep(id, s3.id, cfg, log);
	await until(() => getStep(s3.id)?.status === "failed", "the refusal");
	forgetInMemoryWorkForTests();
	mode = "accepted";
	const since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the launch after the restart");
	assert.ok(attempts[since]!.input.includes("Another agent"));
});

test("a quota deferral holds the handoff back, and the resumed launch carries it", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	const usage = { codex: 95 };
	_quotaLaunchImpl.read = async (runner) =>
		({
			runner,
			accountKey: "0123456789abcdef0123456789abcdef",
			plan: "max",
			status: "ok",
			reason: null,
			source: "simulated",
			fetchedAt: new Date().toISOString(),
			ageSeconds: 0,
			windows: [{ kind: "five_hour", scope: null, usedPercent: usage[runner as "codex"] ?? 10, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), windowMinutes: 300 }],
		}) as never;
	setQuotaWaitRuntime({ cfg, log });
	const s3 = addStep(id, "QA- deferred by quota");
	const since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => getWorkflow(id)!.status === "quota_wait", "the quota wait");
	assert.equal(attempts.length, since, "nothing was sent while deferred");
	assert.equal(getWorkflow(id)!.handoffRun, null);
	usage.codex = 10;
	await recheckQuotaWait(id, cfg, log, "api");
	await until(() => attempts.length > since, "the resumed launch");
	assert.ok(attempts[since]!.input.includes("Another agent"), "the resumed prompt carries it");
	assert.equal(attempts.length - since, 1, "once");
});

test("an accepted run that gave back no session owes the handoff again", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const s3 = addStep(id, "QA- accepted without a session");
	const s4 = addStep(id, "QA- the step after it");
	let since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the first launch");
	assert.ok(attempts[since]!.input.includes("Another agent"));
	await onStepResult(s3.id, { ok: true, result: "three, no session" }, cfg, log);
	since = attempts.length;
	await runStep(id, s4.id, cfg, log);
	await until(() => attempts.length > since, "the next launch");
	assert.ok(attempts[since]!.input.includes("Another agent"), "owed again");
	assert.equal(attempts[since]!.session, null);
});

test("after an accepted run that gave back a session, the handoff is never carried again", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const s3 = addStep(id, "QA- accepted with a session");
	const s4 = addStep(id, "QA- the step after it");
	let since = attempts.length;
	await runStep(id, s3.id, cfg, log);
	await until(() => attempts.length > since, "the first launch");
	assert.ok(attempts[since]!.input.includes("Another agent"));
	await onStepResult(s3.id, { ok: true, result: "three", sessionId: "sess-codex-once" }, cfg, log);
	since = attempts.length;
	await runStep(id, s4.id, cfg, log);
	await until(() => attempts.length > since, "the next launch");
	assert.equal(attempts[since]!.session, "sess-codex-once");
	assert.ok(!attempts[since]!.input.includes("Another agent"), "never twice after an accepted run");
	assert.equal(attemptsOf(id).filter((a) => a.input.includes("Another agent")).length, 1, "carried exactly once in this workflow");
});

test("the handoff's delivered mark is the same way of marking as the reports: set when accepted, undone when deferred", async () => {
	const { id } = await finishedWorkflow("BG");
	changeToCodex(id);
	const s3 = addStep(id, "QA- marked when accepted");
	await runStep(id, s3.id, cfg, log);
	await until(() => attemptsOf(id).length > 0, "the accepted launch");
	assert.equal(getWorkflow(id)!.handoffRun, s3.id, "delivered: the step that carried it");
	assert.ok(open().prepare("SELECT 1 FROM workflows WHERE id = ? AND handoff_from IS NOT NULL").get(id), "the handoff's source is kept");
});

test("a restart starts a conversation with no handoff owed (B8): its first prompt is the ordinary one", async () => {
	const { id, s1, s2 } = await finishedWorkflow("BG");
	changeToCodex(id);
	const sinceRestart = attempts.length;
	await restartWorkflow(id, cfg, log, [getContextStep(id)!.id, s1, s2]);
	await until(() => attempts.length > sinceRestart, "the first prompt after the restart");
	const first = attemptsOf(id).at(-1)!;
	assert.equal(first.runner, "codex");
	assert.equal(first.session, null, "a new conversation");
	assert.ok(!first.input.includes("Another agent"), "no handoff after a restart");
	assert.equal(getWorkflow(id)!.handoffFrom, null, "the handoff is cleared");
});

test("in docker, the results folder the handoff names is mounted into the sandbox, and exists before the prompt names it", async () => {
	const wf = createWorkflow(`QA- handoff docker ${++seq}`, { workdir: freshWorkdir(), runner: "claude", conversationContext: "BG", sandbox: "docker" });
	const s1 = addStep(wf.id, "QA- docker step one");
	const ctx = getContextStep(wf.id)!;
	await startWorkflow(wf.id, cfg, log, [ctx.id, s1.id]);
	await until(() => attemptsOf(wf.id).length === 1, "the context turn");
	await onStepResult(ctx.id, { ok: true, result: "ack", sessionId: "sess-d" }, cfg, log);
	await until(() => attemptsOf(wf.id).length === 2, "step one");
	await onStepResult(s1.id, { ok: true, result: "", sessionId: "sess-d" }, cfg, log);
	await until(() => getWorkflow(wf.id)!.status === "completed", "completed");
	requestWorkflowAgent(wf.id, { runner: "codex", model: null, effort: null, recoveryModel: null, recoveryEffort: null }, log, cfg);
	const next = addStep(wf.id, "QA- docker step two");
	const since = attempts.length;
	await runStep(wf.id, next.id, cfg, log);
	await until(() => attempts.length > since, "the docker prompt");
	const dir = path.dirname(stepResultPath(getWorkflow(wf.id)!.agentName, getStep(s1.id)!));
	assert.ok(fs.existsSync(dir), "the folder exists");
	const hooks = JSON.parse(fs.readFileSync(path.join(process.env.AWB_HOME!, "hooks.json"), "utf8")).hooks as Record<string, { sandbox?: { mounts?: string[] } }>;
	assert.ok((hooks[getWorkflow(wf.id)!.agentName]!.sandbox?.mounts ?? []).includes(dir), "the folder is a mount of the docker sandbox");
	assert.ok(attempts[since]!.input.includes(`\`${dir}/\``), "the prompt names the mounted folder");
});

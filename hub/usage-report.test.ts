/**
 * Tests for the token figures the hub reports — the ones that have to agree
 * with what the operator's own client says about the same session.
 *
 * The bug these pin: the hub reported the bare `usage.input_tokens` field as a
 * session's input total. With prompt caching on, essentially every input token
 * is a cache READ, so that field is near-zero and the report server's "INPUT
 * TOKENS" tile disagreed with the client by four orders of magnitude. Measured
 * on a real transcript on this machine
 * (session 1cc22650-7429-49c2-a6b3-d187ab222d9d, 143 turns):
 *
 *   input_tokens              416
 *   cache_creation      1,605,396
 *   cache_read         14,409,380
 *   ------------------------------
 *   total              16,015,192   ← what the client shows as "in 16.0M"
 *   output_tokens          98,599   ← "out 98.6k", which always agreed
 *
 * `readTokenUsage` already had the total (`totalInputTokens`); nothing read it
 * on the way out. So the coverage here is the whole path: that the sum is
 * right, that the report payload leads with it, and that the UI states those
 * same numbers to the operator exactly once, in the Conversation panel.
 *
 * HOME is redirected to a scratch dir before transcript.ts is imported, so the
 * claude-layout fixtures never touch the real ~/.claude.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-usage-report-"));
process.env.HOME = tmpHome;
process.env.TARGET_HOME = path.join(tmpHome, ".target");

const { claudeProjectDir, contextPercent, readTokenUsage, usageSnapshot } = await import("./transcript.ts");

const hubDir = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => fs.readFileSync(path.join(hubDir, rel), "utf8");

const workdir = path.join(tmpHome, "workdir");

/** One claude assistant turn, in the shape Claude Code writes with caching on. */
function turn(
	id: string,
	usage: { input: number; cacheCreation: number; cacheRead: number; output: number },
	model = "claude-opus-5",
): string {
	return JSON.stringify({
		type: "assistant",
		message: {
			id,
			role: "assistant",
			model,
			usage: {
				input_tokens: usage.input,
				cache_creation_input_tokens: usage.cacheCreation,
				cache_read_input_tokens: usage.cacheRead,
				output_tokens: usage.output,
			},
		},
	});
}

function writeMain(sessionId: string, lines: string[]): void {
	const file = path.join(claudeProjectDir(workdir), `${sessionId}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function writeSubagent(sessionId: string, name: string, lines: string[]): void {
	const file = path.join(claudeProjectDir(workdir), sessionId, "subagents", `${name}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

test("a session's input total is new input + cache creation + cache read, not the bare field", () => {
	writeMain("s-cached", [
		turn("m1", { input: 4, cacheCreation: 12_000, cacheRead: 0, output: 300 }),
		turn("m2", { input: 3, cacheCreation: 1_000, cacheRead: 12_000, output: 200 }),
	]);

	const usage = readTokenUsage(workdir, "s-cached");

	// The three components, kept apart so the total stays auditable.
	assert.equal(usage.inputTokens, 7);
	assert.equal(usage.cacheCreationTokens, 13_000);
	assert.equal(usage.cacheReadTokens, 12_000);
	assert.equal(usage.outputTokens, 500);
	// …and the headline, which is their sum. The bare field (7) is what the hub
	// used to report as "input tokens" for this session.
	assert.equal(usage.totalInputTokens, 25_007);
	assert.equal(usage.turns, 2);
	// Occupancy is the LAST turn's input + cache, not the running total.
	assert.equal(usage.contextTokens, 13_003);
});

test("a streamed assistant copy is replaced by the finalized one with the same message id", () => {
	// Claude Code appends a streaming copy first, then a finalized copy. The
	// streaming line can carry cumulative cache reads that make contextTokens
	// look like totalInputTokens — the Conversation panel flickered at ~131%
	// until a later turn moved lastContext on. The finalized copy has the real
	// per-turn occupancy; it must win over the earlier line.
	writeMain("s-stream", [
		turn("msg-1", { input: 50_000, cacheCreation: 0, cacheRead: 0, output: 100 }),
		// Streaming copy: cumulative totals masquerading as this turn's occupancy.
		turn("msg-2", { input: 100, cacheCreation: 0, cacheRead: 1_249_900, output: 50 }),
		// Finalized copy: the per-turn occupancy the /context panel reports.
		turn("msg-2", { input: 80_000, cacheCreation: 5_000, cacheRead: 740_500, output: 200 }),
	]);

	const usage = readTokenUsage(workdir, "s-stream");

	assert.equal(usage.turns, 2, "two assistant messages, not three lines");
	assert.equal(usage.totalInputTokens, 50_000 + 825_500);
	assert.equal(usage.contextTokens, 825_500, "occupancy is the LAST copy of msg-2, not the streaming one");
	assert.notEqual(usage.contextTokens, usage.totalInputTokens, "context must not read as the session total");
});

test("subagent transcripts are folded into the totals and the session says so", () => {
	writeMain("s-subs", [turn("m1", { input: 10, cacheCreation: 500, cacheRead: 2_000, output: 40 })]);
	writeSubagent("s-subs", "agent-a1", [turn("a1", { input: 5, cacheCreation: 100, cacheRead: 9_000, output: 60 })]);

	const usage = readTokenUsage(workdir, "s-subs");

	assert.equal(usage.turns, 2, "the subagent's turn counts — the client counts it too");
	assert.equal(usage.totalInputTokens, 10 + 500 + 2_000 + 5 + 100 + 9_000);
	assert.equal(usage.outputTokens, 100);
	assert.equal(usage.includesSubagents, true);
	// The window belongs to the MAIN thread, so occupancy ignores the subagent.
	assert.equal(usage.contextTokens, 2_510);
});

test("usageSnapshot leads with the total the client shows, and keeps every component", () => {
	// The real measured session, verbatim — this is the case that made the
	// dashboard read 416 next to a client reading 16.0M.
	const usage = {
		contextTokens: 202_014,
		contextEstimated: false,
		contextWindow: 1_000_000,
		model: "claude-opus-5",
		lastCompactionAt: null,
		compactions: 0,
		inputTokens: 416,
		cacheCreationTokens: 1_605_396,
		cacheReadTokens: 14_409_380,
		outputTokens: 98_599,
		totalInputTokens: 16_015_192,
		turns: 143,
		includesSubagents: true,
		costUsd: null,
	};

	const payload = usageSnapshot(usage);

	// The tile that was wrong.
	assert.equal(payload.input_tokens, 16_015_192, "input_tokens IS the total the client calls 'in'");
	assert.notEqual(payload.input_tokens, usage.inputTokens, "…and is no longer the uncached field");
	// Output always agreed; it must keep agreeing.
	assert.equal(payload.output_tokens, 98_599);
	// Nothing is lost: the total can be re-derived from the parts.
	assert.equal(payload.input_tokens_uncached, 416);
	assert.equal(payload.cache_creation, 1_605_396);
	assert.equal(payload.cache_read, 14_409_380);
	assert.equal(
		payload.input_tokens_uncached + payload.cache_creation + payload.cache_read,
		payload.input_tokens,
		"the headline is exactly the sum of its parts",
	);
	// What the server had no notion of at all before: how full the window is,
	// how many turns it took, and whether subagents are in the numbers.
	assert.equal(payload.context_tokens, 202_014);
	assert.equal(payload.context_window, 1_000_000);
	assert.equal(payload.context_pct, 20.2, "the same 20.2% the client's bar reads");
	assert.equal(payload.context_estimated, false, "a Claude Code reading is the harness's own, not an estimate");
	assert.equal(payload.model, "claude-opus-5");
	assert.equal(payload.turns, 143);
	assert.equal(payload.includes_subagents, true);
	assert.equal(payload.compacted, false);
});

test("context percentage is against the model's real window, and is 0 rather than NaN with no window", () => {
	const base = {
		contextTokens: 100_000,
		contextEstimated: false,
		contextWindow: 200_000,
		model: "claude-sonnet-4",
		lastCompactionAt: null,
		compactions: 1,
		inputTokens: 1,
		cacheCreationTokens: 2,
		cacheReadTokens: 3,
		outputTokens: 4,
		totalInputTokens: 6,
		turns: 1,
		includesSubagents: false,
		costUsd: null,
	};
	assert.equal(contextPercent(base), 50);
	// A 200k-window session at 100k is half full; the same occupancy against a
	// 1M window is a tenth. Quoting one window for both is the bug this guards.
	assert.equal(contextPercent({ ...base, contextWindow: 1_000_000 }), 10);
	assert.equal(contextPercent({ ...base, contextWindow: 0 }), 0);
	assert.equal(usageSnapshot({ ...base, compactions: 2 }).compacted, true);
});

test("the report event is built from usageSnapshot, so the wire can't drift from the meter", () => {
	const source = read("workflow.ts");
	// `marks` only adds keys, and only for a standalone step (see standalone-steps.test.ts).
	assert.match(source, /reportEmit\(\s*"usage\.snapshot",[\s\S]{0,200}data: \{ \.\.\.usageSnapshot\(u, runtime\.harness\), \.\.\.marks \},/);
	// The old hand-rolled payload, which is what quoted the bare field.
	assert.doesNotMatch(source, /input_tokens: u\.inputTokens/);
});

test("the workflow detail page states the token readout once, in the Conversation panel", () => {
	const detail = read("ui/src/views/WorkflowDetail.tsx");

	// The page once carried its own "Token usage" panel as well, so the same
	// context bar and the same "n turns · in · out" line were printed twice, one
	// directly above the other. The numbers describe the session, so they are
	// stated where the session is — and nowhere else on the page.
	assert.doesNotMatch(detail, /data-workflow-usage/);
	assert.doesNotMatch(detail, /<UsageMeter/, "the meter is the Conversation panel's to render");
	assert.doesNotMatch(detail, /Token usage/);

	// It is still on the page, once, because SessionPanel renders it.
	assert.match(detail, /<SessionPanel/);
	assert.match(read("ui/src/views/SessionPanel.tsx"), /<UsageMeter usage=\{usage\} \/>/);
});

test("the meter quotes the total, in the client's own abbreviations", () => {
	const meter = read("ui/src/views/UsageMeter.tsx");

	// "Context 202.0k / 1.0M" … "20.2%" — or "Context ≈96.7k / 200.0k" … "≈48.4%"
	// when the hub had to estimate it (Cursor), so an estimate never passes for a reading.
	assert.match(meter, /Context \{approx\}\{compactNumber\(usage\.contextTokens\)\} \/ \{compactNumber\(usage\.contextWindow\)\}/);
	assert.match(meter, /\{approx\}\{pct\.toFixed\(1\)\}%/);
	assert.match(meter, /usage\.contextEstimated \? "≈" : ""/);
	// "143 turns · in 16.0M · out 98.6k · incl. subagents"
	assert.match(meter, /\{usage\.turns\} turns · in \{compactNumber\(usage\.totalInputTokens\)\}/);
	assert.match(meter, /out \{compactNumber\(usage\.outputTokens\)\}/);
	assert.match(meter, /incl\. subagents/);
	// Never the uncached field — that is the number that read as 416.
	assert.doesNotMatch(meter, /compactNumber\(usage\.inputTokens\)/);

	// The Conversation panel renders THIS component rather than its own copy of
	// the markup, so the readout has one definition and one place on the page.
	assert.match(read("ui/src/views/SessionPanel.tsx"), /<UsageMeter usage=\{usage\} \/>/);
});

test("the Conversation panel shows the meter whenever usage exists", () => {
	const panel = read("ui/src/views/SessionPanel.tsx");
	assert.doesNotMatch(panel, /usage\.turns > 0/, "a failed run with no assistant turn yet still shows Context 0 / window");
	assert.match(panel, /\{usage && <UsageMeter usage=\{usage\} \/>/);
	assert.doesNotMatch(panel, /Over 60%/, "inline steps are not overridden based on context occupancy");
});

test("canReadTokenUsage accepts free-code session paths without a workdir", async () => {
	const { canReadTokenUsage } = await import("./transcript.ts");
	const file = "/tmp/sessions/foo.jsonl";
	assert.equal(canReadTokenUsage(null, file), true);
	assert.equal(canReadTokenUsage(null, "sess-uuid"), false);
	assert.equal(canReadTokenUsage("/work", "sess-uuid"), true);
});

test("usageSnapshot carries the runner id as `agent` for each runner, and omits it when unknown", () => {
	const usage = readTokenUsage(workdir, "no-such-session");
	for (const agent of ["claude", "free-code", "cursor"]) {
		assert.equal(usageSnapshot(usage, agent).agent, agent);
	}
	for (const unknown of [undefined, null, ""]) {
		const payload = usageSnapshot(usage, unknown);
		assert.equal("agent" in payload, false, "an unknown runner is omitted, never guessed");
		assert.equal(payload.input_tokens, usage.totalInputTokens, "the rest of the payload is unchanged");
	}
});

test("reportUsageSnapshot threads the harness the step runs on into the payload", () => {
	// The harness is the one of the session's agent (B6): the step's record, else its hook's.
	assert.match(read("workflow.ts"), /const runtime = conversationRuntimeOf\(step, workflow\);[\s\S]{0,600}usageSnapshot\(u, runtime\.harness\)/);
});

// --- cost_usd: only a figure the runner itself recorded, never computed here ---

function freeCodeTurn(id: string, tokens: { input: number; output: number }, cost?: { total: number }): string {
	return JSON.stringify({
		type: "message",
		id,
		message: { role: "assistant", usage: { input: tokens.input, output: tokens.output, cacheRead: 0, cacheWrite: 0, ...(cost ? { cost } : {}) } },
	});
}

function freeCodeFile(name: string, lines: string[]): string {
	const file = path.join(tmpHome, "fc-cost", name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	return file;
}

test("cost_usd: free-code's own per-turn cost is summed over the session, like the token buckets", () => {
	const file = freeCodeFile("priced.jsonl", [
		JSON.stringify({ type: "model_change", modelId: "claude-sonnet-4-5" }),
		freeCodeTurn("a", { input: 3_381, output: 46 }, { total: 0.0091425 }),
		freeCodeTurn("b", { input: 5_000, output: 100 }, { total: 0.0165 }),
		// The same turn written twice: counted once, the last copy wins.
		freeCodeTurn("b", { input: 5_000, output: 100 }, { total: 0.0165 }),
	]);
	const payload = usageSnapshot(readTokenUsage("/nowhere", file), "free-code");
	assert.equal(payload.turns, 2);
	assert.ok(Math.abs((payload.cost_usd ?? NaN) - 0.0256425) < 1e-9, `cost_usd was ${payload.cost_usd}`);
});

test("cost_usd: a free-code session on a model the runner has no price for stays null", () => {
	// kimi-k3 / glm-5p2 turns carry `cost.total: 0` next to millions of tokens:
	// that is "unpriced", not "free". The server prices it by (agent, model).
	const file = freeCodeFile("unpriced.jsonl", [
		JSON.stringify({ type: "model_change", modelId: "accounts/fireworks/models/kimi-k3" }),
		freeCodeTurn("a", { input: 338, output: 372 }, { total: 0 }),
	]);
	assert.equal(usageSnapshot(readTokenUsage("/nowhere", file), "free-code").cost_usd, null);
});

test("cost_usd: one unpriced turn makes the whole free-code figure null rather than an undercount", () => {
	const file = freeCodeFile("mixed.jsonl", [
		freeCodeTurn("a", { input: 1_000, output: 10 }, { total: 0.01 }),
		freeCodeTurn("b", { input: 1_000, output: 10 }),
	]);
	assert.equal(readTokenUsage("/nowhere", file).costUsd, null);
});

test("cost_usd: claude stays null — its result `total_cost_usd` and `cost-state` records are per run, not per session", () => {
	writeMain("sess-cost-claude", [
		turn("m1", { input: 10, cacheCreation: 0, cacheRead: 5_000, output: 20 }),
		// What Claude Code writes: a per-process snapshot that resets on --resume.
		JSON.stringify({ type: "cost-state", sessionId: "sess-cost-claude", totalCostUSD: 1.13, modelUsage: {} }),
	]);
	assert.equal(usageSnapshot(readTokenUsage(workdir, "sess-cost-claude"), "claude").cost_usd, null);
});

test("cost_usd: cursor stays null — its result JSON carries tokens and no cost", () => {
	assert.equal(usageSnapshot({ ...readTokenUsage(workdir, "no-such-session"), turns: 1 }, "cursor").cost_usd, null);
});

test("no hub code multiplies token counts by a price", () => {
	assert.doesNotMatch(read("transcript.ts"), /(?:inputTokens|outputTokens|cacheReadTokens|cacheCreationTokens)\s*\*\s*\w*(?:price|rate|usd|cost)/i);
	assert.doesNotMatch(read("workflow.ts"), /cost_usd:\s*[^n]/);
});

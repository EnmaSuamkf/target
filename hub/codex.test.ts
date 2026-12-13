import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { codexFile, readTokenUsage, usageSnapshot } from "./transcript.ts";
import { findConversation, readConversationPreview } from "./conversations.ts";
import { runnerCatalog } from "./model-catalog.ts";

test("Codex rollouts retain only the last cumulative snapshot and expose public turns", (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-rollout-"));
	const old = process.env.CODEX_HOME;
	process.env.CODEX_HOME = home;
	t.after(() => {
		if (old === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = old;
		fs.rmSync(home, { recursive: true, force: true });
	});
	const dir = path.join(home, "sessions", "2026", "12", "12");
	fs.mkdirSync(dir, { recursive: true });
	const id = "01234567-abcd-1234-8989-1234567890ab";
	const file = path.join(dir, "rollout-date-" + id + ".jsonl");
	const snapshot = {
		type: "event_msg",
		payload: {
			type: "token_count",
			info: {
				model_context_window: 250000,
				last_token_usage: { total_tokens: 84 },
				total_token_usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 25, reasoning_output_tokens: 10 },
			},
		},
	};
	fs.writeFileSync(
		file,
		[
			{ type: "session_meta", payload: { cwd: home } },
			{ type: "turn_context", payload: { model: "qa-codex" } },
			{
				type: "response_item",
				payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "PRIVATE" }] },
			},
			{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Question" }] } },
			{ type: "event_msg", payload: { type: "agent_reasoning", message: "PRIVATE" } },
			{
				type: "response_item",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer" }] },
			},
			{ type: "compacted", timestamp: "2026-12-12T10:00:00Z" },
			snapshot,
			snapshot,
			{ type: "event_msg", payload: { type: "task_complete" } },
		]
			.map((e) => JSON.stringify(e))
			.join("\n") + "\n{",
	);
	assert.equal(codexFile(id), file);
	assert.equal(codexFile("../invalid"), null);
	const u = readTokenUsage("", id, "codex");
	assert.equal(u.inputTokens, 200);
	assert.equal(u.cacheReadTokens, 100);
	assert.equal(u.totalInputTokens, 300);
	assert.equal(u.outputTokens, 25);
	assert.equal(u.contextTokens, 84);
	assert.equal(u.contextWindow, 250000);
	assert.equal(u.compactions, 1);
	assert.equal(u.turns, 1);
	assert.equal(usageSnapshot(u, "codex").reasoning_tokens, 10);
	const conv = findConversation("codex", id);
	assert.equal(conv?.workdir, home);
	assert.ok(conv);
	const preview = readConversationPreview(conv, 500).text;
	assert.match(preview, /Question/);
	assert.match(preview, /Answer/);
	assert.doesNotMatch(preview, /PRIVATE/);
	fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "qa-codex", visibility: "list" }] }));
	assert.ok(runnerCatalog("codex").some((m) => m.id === "qa-codex"));
});

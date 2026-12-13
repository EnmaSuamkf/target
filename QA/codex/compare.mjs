// Reconcile a completed remote.mjs run. Only numeric usage leaves the test directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readTokenUsage } from "../../hub/transcript.ts";
const lines = fs.readFileSync(process.argv[2], "utf8").split("\n");
const report = JSON.parse(lines.find((l) => l.startsWith('{"agent"')));
const logs = path.join(lines[0], "awb/logs");
const last = new Map();
for (const file of fs.readdirSync(logs).sort()) {
	let id;
	for (const line of fs.readFileSync(path.join(logs, file), "utf8").split("\n")) {
		if (!line.startsWith("{")) continue;
		const e = JSON.parse(line);
		if (e.type === "thread.started") id = e.thread_id;
		if (e.type === "turn.completed" && id) last.set(id, e.usage);
	}
}
const result = {};
for (const kind of ["usage", "standalone"]) {
	const server = report[kind];
	const original = last.get(server.sessionId);
	assert.ok(original);
	const hub = readTokenUsage("", server.sessionId, "codex");
	const values = {};
	for (const [cliKey, hubKey, serverKey] of [
		["input_tokens", "totalInputTokens", "inputTokens"],
		["cached_input_tokens", "cacheReadTokens", "cacheRead"],
		["output_tokens", "outputTokens", "outputTokens"],
		["reasoning_output_tokens", "reasoningTokens", "reasoningTokens"],
	]) {
		assert.equal(original[cliKey], hub[hubKey]);
		assert.equal(hub[hubKey], server[serverKey]);
		values[cliKey] = original[cliKey];
	}
	result[kind] = {
		...values,
		model: server.model,
		context_estimated: server.contextEstimated,
		context_tokens: server.contextTokens,
		context_window: server.contextWindow,
	};
}
console.log(JSON.stringify(result, null, 2));

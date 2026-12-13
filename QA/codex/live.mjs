import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { root, repo, bridge, launch, request, children, insertPipeline } from "./stack.mjs";
const pipeline = insertPipeline({ source: "name: calculate\nsteps:\n  - run: node test.cjs\n", approve: true });
try {
	launch(bridge, "broker/daemon.ts", "broker");
	launch(repo, "hub/daemon.ts", "hub");
	for (let i = 0; i < 60; i++) {
		const r = await request("runners").catch(() => null);
		if (r?.runners?.some((a) => a.id === "codex" && a.installed)) break;
		await sleep(500);
	}
	const { workflow } = await request("workflows", {
		name: "Codex QA",
		runner: "codex",
		workdir: path.join(root, "work"),
		...(process.argv.includes("--full-access")
			? { permissionMode: "bypassPermissions", acceptBypassRisk: true }
			: { permissionMode: "acceptEdits" }),
	});
	const url = "workflows/" + workflow.id;
	await request(
		url + "/context",
		{ conversationContext: "Remember the codeword ORCHID72 for this workflow. Do not write it to files." },
		"PUT",
	);
	const steps = [
		{
			description: "Create calc.cjs exporting add(a,b) and test.cjs using node:assert to test it. Use CommonJS. Do not commit.",
			useSubagent: false,
		},
		{ kind: "command", description: "Run tests", pipelineId: pipeline.id, pipelineInputs: {} },
		{ description: "Add multiply to calc.cjs and test.cjs. Keep add. Do not commit.", useSubagent: false },
		{
			kind: "standalone",
			standaloneRunner: "codex",
			description: "Inspect calc.cjs. Reply REVIEW42 followed by a one-line recommendation. Do not edit.",
		},
		{
			description:
				"Reply with the codeword from the initial context and the review identifier from the standalone result. Do not use tools.",
			useSubagent: false,
		},
		{ kind: "command", description: "Verify tests", pipelineId: pipeline.id, pipelineInputs: {} },
		{
			kind: "standalone",
			standaloneRunner: "codex",
			description: "Run node test.cjs and reply with QA57 if successful. Do not edit.",
		},
		{
			description:
				"Create README.md documenting both functions and the final QA identifier from the last standalone. Do not commit.",
			useSubagent: false,
		},
	];
	const stepIds = [];
	for (const step of steps) stepIds.push((await request(url + "/steps", { ...step, maxRetries: 0 })).step.id);
	await request(url + "/start", { stepIds });
	let last = "";
	for (let i = 0; i < 480; i++) {
		await sleep(1000);
		const data = await request(url);
		const state = data.steps.map((s) => s.status).join(" ");
		if (state !== last) console.log(state);
		last = state;
		if (["failed", "completed", "paused"].includes(data.workflow.status)) {
			const info = await request(url + "/session-info");
			console.log(JSON.stringify(info));
			fs.writeFileSync(path.join(root, "result.json"), JSON.stringify(data));
			assert.equal(data.workflow.status, "completed");
			assert.equal(info.harness, "codex");
			const main = data.steps.filter((s) => ["task", "context"].includes(s.kind));
			assert.ok(main.every((s) => s.sessionId === info.sessionId));
			assert.equal(new Set(data.steps.filter((s) => s.sessionId).map((s) => s.sessionId)).size, 3);
			assert.ok(data.steps.filter((s) => s.kind === "command").every((s) => !s.sessionId));
			assert.match(main[3].result, /ORCHID72/);
			assert.match(main[3].result, /REVIEW42/);
			assert.ok(info.usage.totalInputTokens > 0);
			assert.match(fs.readFileSync(path.join(root, "work/README.md"), "utf8"), /QA57/);
			console.log("PASS");
			break;
		}
		if (i === 479) throw Error("workflow timeout");
	}
} finally {
	for (const child of children) child.kill();
}

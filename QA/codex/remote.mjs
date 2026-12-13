import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { port, root, repo, bridge, launch, request, children, insertPipeline } from "./stack.mjs";
const serverRepo = path.resolve(repo, "../target-server");
const serverPort = await port();
const base = "http://127.0.0.1:" + serverPort;
Object.assign(process.env, {
	TARGET_SERVER_DB: path.join(root, "server.db"),
	PORT: String(serverPort),
	HOST: "127.0.0.1",
	TARGET_REPORT_URL: base + "/ingest",
	TARGET_REPORT_ENABLED: "true",
	TARGET_REPORT_INTERVAL_MS: "1000",
	TARGET_REPORT_INCLUDE_CONVERSATIONS: "full",
	TARGET_SYNC_ENABLED: "true",
	TARGET_SYNC_URL: base,
	TARGET_SYNC_INTERVAL_MS: "5000",
	TARGET_MAIL_TRANSPORT: "file",
});
delete process.env.TARGET_SYNC_TOKEN;
delete process.env.TARGET_REPORT_TOKEN;
let cookie;
async function api(route, body) {
	const res = await fetch(base + "/api/" + route, {
		headers: { cookie, "content-type": "application/json" },
		method: body ? "POST" : "GET",
		body: JSON.stringify(body),
	});
	const data = await res.json();
	if (!res.ok) throw Error(route + " " + res.status + " " + JSON.stringify(data.errors ?? data.error));
	return data;
}
async function until(fn, seconds = 75) {
	for (let i = 0; i < seconds; i++) {
		const value = await fn();
		if (value) return value;
		await sleep(1000);
	}
	throw Error("Timeout " + fn.toString().slice(0, 120));
}
try {
	launch(serverRepo, "server.mjs", "server");
	const { login } = await import("../../../target-server/test/helpers.mjs");
	cookie = await until(() => login(base).catch(() => null), 15);
	launch(bridge, "broker/daemon.ts", "broker");
	launch(repo, "hub/daemon.ts", "hub");
	const client = await until(async () =>
		(await api("sync/clients")).clients.find((c) => c.capabilities?.runners?.some((a) => a.id === "codex" && a.installed)),
	);
	console.log("Codex client registered");
	// Second independent client, with its own sandbox, registration, hooks and port.
	const second = path.join(root, "other");
	const otherPort = await port();
	fs.mkdirSync(second);
	fs.writeFileSync(path.join(second, "config.json"), JSON.stringify({ host: "127.0.0.1", port: otherPort }));
	launch(repo, "hub/daemon.ts", "other", { ...process.env, TARGET_HOME: second, AWB_HOME: path.join(second, "awb") });
	await until(async () => (await api("sync/clients")).clients.some((c) => c.id !== client.id));
	const pipeline = insertPipeline({ source: "name: verify\nsteps:\n  - run: node --version\n", approve: true });
	const createdHere = await request("workflows", { name: "Local Codex QA", runner: "codex", workdir: path.join(root, "work") });
	const localUrl = "workflows/" + createdHere.workflow.id;
	const ids = [];
	for (const step of [
		{ description: "Reply only LOCAL31. Do not use tools.", useSubagent: false },
		{ kind: "command", description: "Verify Node", pipelineId: pipeline.id, pipelineInputs: {} },
		{ kind: "standalone", standaloneRunner: "codex", description: "Reply only SOLO29. No tools." },
		{ description: "Reply with the previous LOCAL and SOLO markers. No tools.", useSubagent: false },
	])
		ids.push((await request(localUrl + "/steps", step)).step.id);
	await request(localUrl + "/start", { stepIds: ids });
	const context = "Remember the word MAGNOLIA83. Never use tools for this test.";
	const created = await api("sync/remote-workflows", {
		client_id: client.id,
		name: "Remote Codex QA",
		agent: "codex",
		conversation_context: context,
		steps: [
			{ description: "Reply with the word from the workflow context. No tools.", use_subagent: false },
			{ kind: "standalone", standalone_runner: "codex", description: "Reply only INDEPENDENT92. No tools." },
			{ description: "Repeat the workflow word and the standalone result. No tools.", use_subagent: false },
		],
	});
	const remote = created.remote_workflow;
	assert.equal(remote.agent, "codex");
	const { getWorkflowByRemoteId, listSteps } = await import("../../hub/db.ts");
	const local = await until(() => {
		const wf = getWorkflowByRemoteId(remote.id);
		return wf && listSteps(wf.id).length === 4 && wf;
	});
	assert.equal(local.conversationContext, context);
	const steps = listSteps(local.id).filter((s) => s.kind !== "context");
	console.log(
		"Remote context and steps",
		steps.map((s) => s.kind),
	);
	const detail = "sync/remote-workflows/" + remote.id;
	const keys = created.step_commands.map((c) => c.payload.step_key);
	await api(detail + "/commands", { type: "workflow.start", payload: { step_keys: keys } });
	await until(async () => {
		const wf = getWorkflowByRemoteId(remote.id);
		if (wf.status === "failed") throw Error("remote execution failed");
		return wf.status === "completed";
	}, 240);
	const info = await request("workflows/" + local.id + "/session-info");
	assert.equal(info.harness, "codex");
	assert.equal(info.sandbox, "docker");
	const report = await until(async () => {
		const data = await api("workflows/" + local.id);
		return (
			data.usage?.sessions?.some((s) => s.sessionId === info.sessionId && s.inputTokens === info.usage.totalInputTokens) && data
		);
	});
	const main = report.usage.sessions.find((s) => s.sessionId === info.sessionId);
	for (const key of ["outputTokens", "contextTokens", "contextWindow", "model", "turns", "reasoningTokens", "contextEstimated"])
		assert.equal(main[key], info.usage[key], key);
	assert.equal(report.usage.sessions.length, 1);
	assert.equal(report.usage.standaloneSessions.length, 1);
	const standalone = report.usage.standaloneSessions[0];
	assert.equal(standalone.stepId, steps[1].id);
	assert.notEqual(main.sessionId, standalone.sessionId);
	assert.equal(report.usage.inputTokens, main.inputTokens + standalone.inputTokens);
	assert.equal(report.usage.outputTokens, main.outputTokens + standalone.outputTokens);
	assert.match(listSteps(local.id).at(-1).result, /MAGNOLIA83.*INDEPENDENT92/s);
	const { events } = await api("events?workflow=" + local.id + "&limit=100");
	const prose = events.filter((e) => e.kind === "conversation.snapshot" && !e.data.standalone);
	assert.ok(prose.some((e) => e.data.text?.includes("MAGNOLIA83 INDEPENDENT92")));
	assert.ok(prose.every((e) => !e.data.text?.includes("<environment_context>")));
	const rows = await api("workflows?agent=codex");
	assert.ok(rows.workflows.some((w) => w.workflowId === local.id && w.agent === "codex"));
	console.log(
		JSON.stringify({
			agent: info.harness,
			sandbox: info.sandbox,
			sessions: report.usage.sessions.length,
			standalone,
			usage: main,
		}),
	);
	const otherCfg = JSON.parse(fs.readFileSync(path.join(second, "config.json")));
	const otherData = await (
		await fetch("http://127.0.0.1:" + otherPort + "/api/workflows", {
			headers: { authorization: "Bearer " + otherCfg.adminToken },
		})
	).json();
	assert.equal(otherData.workflows.length, 0);
	const here = await until(async () => {
		const data = await request(localUrl);
		if (data.workflow.status === "failed") throw Error("local workflow failed");
		return data.workflow.status === "completed" && data;
	});
	assert.match(here.steps.at(-1).result, /LOCAL31.*SOLO29/s);
	const localReport = await until(async () => {
		const data = await api(localUrl);
		return data.usage?.standaloneSessions?.length === 1 && data;
	});
	assert.equal(localReport.usage.sessions.length, 1);
	assert.ok(rows.workflows.some((w) => w.workflowId === createdHere.workflow.id));
	console.log("PASS local + remote, 2 clients");
} finally {
	for (const child of children) child.kill();
}

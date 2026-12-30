/**
 * add_step_note in the Target MCP server: the hub request it builds marks the
 * note as an agent note, the tool's input schema does not let the agent choose
 * the source, and the request/response path still works end to end.
 *
 * Run by `npm test` at the repo root (`node --test mcp/target-mcp.test.mjs`).
 */
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const mcpPath = fileURLToPath(new URL("./target-mcp.mjs", import.meta.url));
const { buildStepNoteRequest, buildUpdateMemoryRequest, MEMORY_SKILL_SOURCES } = await import("./target-mcp.mjs");

test("buildStepNoteRequest posts the note with source agent", () => {
	const req = buildStepNoteRequest({ workflowId: "wf 1", stepId: "s/2", content: "checked the logs", theme: "warning" });
	assert.equal(req.method, "POST");
	assert.equal(req.path, "/api/workflows/wf%201/steps/s%2F2/notes");
	assert.deepEqual(req.body, { content: "checked the logs", theme: "warning", source: "agent" });
});

test("buildStepNoteRequest sends source agent without a theme", () => {
	const req = buildStepNoteRequest({ workflowId: "wf", stepId: "s", content: "no theme" });
	assert.deepEqual(req.body, { content: "no theme", source: "agent" });
});

test("buildStepNoteRequest ignores any source passed in the arguments", () => {
	const req = buildStepNoteRequest({ workflowId: "wf", stepId: "s", content: "x", source: "operator" });
	assert.equal(req.body.source, "agent");
});

/** Runs the server as a child process and returns a `request(msg)` that resolves with the reply to `msg.id`. */
function startServer(env) {
	const child = spawn(process.execPath, [mcpPath], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
	const replies = new Map();
	const waiters = new Map();
	let buffer = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let nl = buffer.indexOf("\n");
		while (nl !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (line) {
				const msg = JSON.parse(line);
				const waiter = waiters.get(msg.id);
				if (waiter) {
					waiters.delete(msg.id);
					waiter(msg);
				} else {
					replies.set(msg.id, msg);
				}
			}
			nl = buffer.indexOf("\n");
		}
	});
	const request = (msg) =>
		new Promise((resolve) => {
			if (replies.has(msg.id)) return resolve(replies.get(msg.id));
			waiters.set(msg.id, resolve);
			child.stdin.write(`${JSON.stringify(msg)}\n`);
		});
	const stop = () => {
		child.stdin.end();
		child.kill();
	};
	return { request, stop };
}

test("tools/list describes add_step_note as an agent note and offers no source parameter", async () => {
	const server = startServer({ TARGET_HUB_URL: "http://127.0.0.1:1", TARGET_ADMIN_TOKEN: "unused" });
	try {
		const reply = await server.request({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		const tool = reply.result.tools.find((t) => t.name === "add_step_note");
		assert.ok(tool, "add_step_note is still listed under the same name");
		assert.match(tool.description, /agent note/);
		assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["content", "stepId", "theme", "workflowId"]);
		assert.deepEqual(tool.inputSchema.required, ["workflowId", "stepId", "content"]);
		assert.equal(tool.inputSchema.additionalProperties, false);
	} finally {
		server.stop();
	}
});

test("tools/call add_step_note sends source agent to the hub and returns the hub's note unchanged", async () => {
	const captured = [];
	const hub = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			captured.push({ method: req.method, url: req.url, body: JSON.parse(raw || "{}"), auth: req.headers.authorization });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ note: { id: "n1", content: "from the agent", theme: "neutral", source: "agent" } }));
		});
	});
	await new Promise((resolve) => hub.listen(0, "127.0.0.1", resolve));
	const { port } = hub.address();
	const server = startServer({ TARGET_HUB_URL: `http://127.0.0.1:${port}`, TARGET_ADMIN_TOKEN: "test-admin-token" });
	try {
		const reply = await server.request({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "add_step_note", arguments: { workflowId: "wf-1", stepId: "step-1", content: "from the agent" } },
		});
		assert.equal(captured.length, 1);
		assert.equal(captured[0].method, "POST");
		assert.equal(captured[0].url, "/api/workflows/wf-1/steps/step-1/notes");
		assert.deepEqual(captured[0].body, { content: "from the agent", source: "agent" });
		assert.equal(captured[0].auth, "Bearer test-admin-token");

		assert.equal(reply.result.isError, undefined);
		assert.deepEqual(JSON.parse(reply.result.content[0].text), {
			note: { id: "n1", content: "from the agent", theme: "neutral", source: "agent" },
		});
	} finally {
		server.stop();
		hub.close();
	}
});

/** A stand-in hub: records each request and answers with what `respond` returns. */
async function withHub(respond, run) {
	const captured = [];
	const hub = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = raw ? JSON.parse(raw) : undefined;
			captured.push({ method: req.method, url: req.url, body, auth: req.headers.authorization, client: req.headers["x-target-client"] });
			const { status = 200, payload } = respond({ method: req.method, url: req.url, body }) ?? {};
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(payload ?? {}));
		});
	});
	await new Promise((resolve) => hub.listen(0, "127.0.0.1", resolve));
	const { port } = hub.address();
	const server = startServer({ TARGET_HUB_URL: `http://127.0.0.1:${port}`, TARGET_ADMIN_TOKEN: "test-admin-token" });
	try {
		return await run(server, captured);
	} finally {
		server.stop();
		hub.close();
	}
}

async function listTools() {
	const server = startServer({ TARGET_HUB_URL: "http://127.0.0.1:1", TARGET_ADMIN_TOKEN: "unused" });
	try {
		const reply = await server.request({ jsonrpc: "2.0", id: 90, method: "tools/list" });
		return reply.result.tools;
	} finally {
		server.stop();
	}
}

test("the pipeline read tools and the writers are listed under their names", async () => {
	const names = (await listTools()).map((t) => t.name);
	for (const name of ["list_pipelines", "get_pipeline", "create_pipeline", "update_pipeline"]) {
		assert.ok(names.includes(name), `${name} is listed`);
	}
});

test("add_step and edit_step accept kind, pipelineId and pipelineInputs", async () => {
	const tools = await listTools();
	for (const name of ["add_step", "edit_step"]) {
		const props = tools.find((t) => t.name === name).inputSchema.properties;
		assert.deepEqual(props.kind.enum, ["task", "command", "standalone"], `${name}.kind is task|command|standalone`);
		assert.equal(props.pipelineId.type, "string", `${name}.pipelineId is a string`);
		assert.equal(props.pipelineInputs.type, "object", `${name}.pipelineInputs is an object`);
		assert.deepEqual(props.pipelineInputs.additionalProperties, { type: "string" }, `${name}.pipelineInputs values are strings`);
		assert.deepEqual(props.onSuccessTask.type, ["string", "null"], `${name}.onSuccessTask is a string or null`);
		assert.deepEqual(props.onFailureTask.type, ["string", "null"], `${name}.onFailureTask is a string or null`);
	}
});

test("no tool approves a pipeline or reads or writes a secret", async () => {
	const names = (await listTools()).map((t) => t.name);
	const forbidden = names.filter((name) => /approv|secret/i.test(name));
	assert.deepEqual(forbidden, [], "no approve or secret tool is listed");
});

test("create_pipeline says the saved pipeline stays untrusted until an operator approves it", async () => {
	const tool = (await listTools()).find((t) => t.name === "create_pipeline");
	assert.match(tool.description, /UNTRUSTED/);
	assert.match(tool.description, /operator approves it in the hub UI/);
});

test("list_pipelines filters by name or tag on the client and calls the hub's list route", async () => {
	const pipelines = [
		{ id: "p1", name: "deploy-staging", tags: ["ops"] },
		{ id: "p2", name: "verify", tags: ["ci", "Deploy-Tag"] },
		{ id: "p3", name: "lint", tags: [] },
	];
	await withHub(
		() => ({ payload: { pipelines } }),
		async (server, captured) => {
			const reply = await server.request({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "list_pipelines", arguments: { q: "deploy" } },
			});
			assert.equal(captured[0].method, "GET");
			assert.equal(captured[0].url, "/api/pipelines");
			assert.equal(captured[0].auth, "Bearer test-admin-token");
			const ids = JSON.parse(reply.result.content[0].text).pipelines.map((p) => p.id);
			assert.deepEqual(ids, ["p1", "p2"], "matches the name in one and the tag in the other, case-insensitively");
		},
	);
});

test("get_pipeline reads one pipeline by id", async () => {
	await withHub(
		() => ({ payload: { pipeline: { id: "p 1", name: "verify" } } }),
		async (server, captured) => {
			await server.request({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "get_pipeline", arguments: { pipelineId: "p 1" } },
			});
			assert.equal(captured[0].method, "GET");
			assert.equal(captured[0].url, "/api/pipelines/p%201");
		},
	);
});

test("add_step sends the command fields to the hub unchanged", async () => {
	await withHub(
		() => ({ status: 200, payload: { step: { id: "s1" } } }),
		async (server, captured) => {
			await server.request({
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: {
					name: "add_step",
					arguments: {
						workflowId: "wf-1",
						description: "",
						kind: "command",
						pipelineId: "p1",
						pipelineInputs: { branch: "main" },
					},
				},
			});
			assert.equal(captured[0].method, "POST");
			assert.equal(captured[0].url, "/api/workflows/wf-1/steps");
			assert.equal(captured[0].body.kind, "command");
			assert.equal(captured[0].body.pipelineId, "p1");
			assert.deepEqual(captured[0].body.pipelineInputs, { branch: "main" });
		},
	);
});

// ---------------------------------------------------------------------------
// Failure recovery: step fields, the workflow's recovery model, and the
// reopen_step / set_workflow_model / set_recovery_model tools.
// ---------------------------------------------------------------------------

/** Calls one tool against a stand-in hub and returns what the hub received. */
async function callTool(name, args, respond = () => ({ payload: { ok: true } })) {
	return withHub(respond, async (server, captured) => {
		const reply = await server.request({ jsonrpc: "2.0", id: 100, method: "tools/call", params: { name, arguments: args } });
		return { reply, captured };
	});
}

test("add_step and edit_step expose recoverOnFailure (boolean) and maxRecoveries (integer ≥ 0)", async () => {
	const tools = await listTools();
	for (const name of ["add_step", "edit_step"]) {
		const tool = tools.find((t) => t.name === name);
		const props = tool.inputSchema.properties;
		assert.equal(props.recoverOnFailure.type, "boolean", `${name}.recoverOnFailure is a boolean`);
		assert.match(props.recoverOnFailure.description, /Failure recovery when this step fails for good/);
		assert.equal(props.maxRecoveries.type, "integer", `${name}.maxRecoveries is an integer`);
		assert.equal(props.maxRecoveries.minimum, 0, `${name}.maxRecoveries has minimum 0`);
		assert.match(props.maxRecoveries.description, /default 1/);
		assert.match(tool.description, /Failure recovery/);
		assert.ok(!(tool.inputSchema.required ?? []).includes("recoverOnFailure"), "recoverOnFailure is optional");
		assert.ok(!(tool.inputSchema.required ?? []).includes("maxRecoveries"), "maxRecoveries is optional");
	}
});

test("create_workflow and clone_workflow expose recoveryModel", async () => {
	const tools = await listTools();
	const create = tools.find((t) => t.name === "create_workflow").inputSchema.properties;
	assert.equal(create.recoveryModel.type, "string");
	assert.match(create.recoveryModel.description, /list_runners models\[\]/);
	const clone = tools.find((t) => t.name === "clone_workflow").inputSchema.properties;
	assert.deepEqual(clone.recoveryModel.type, ["string", "null"]);
	assert.match(clone.recoveryModel.description, /omit to inherit/);
});

test("reopen_step, set_workflow_model and set_recovery_model are listed with their parameters", async () => {
	const tools = await listTools();
	const reopen = tools.find((t) => t.name === "reopen_step");
	assert.ok(reopen, "reopen_step is listed");
	assert.deepEqual(Object.keys(reopen.inputSchema.properties).sort(), ["stepId", "workflowId"]);
	assert.deepEqual(reopen.inputSchema.required, ["workflowId", "stepId"]);
	assert.equal(reopen.inputSchema.additionalProperties, false);
	assert.match(reopen.description, /retries reset/);
	assert.match(reopen.description, /recovery count/);
	for (const name of ["set_workflow_model", "set_recovery_model"]) {
		const tool = tools.find((t) => t.name === name);
		assert.ok(tool, `${name} is listed`);
		assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["model", "workflowId"]);
		assert.deepEqual(tool.inputSchema.required, ["workflowId", "model"]);
		assert.deepEqual(tool.inputSchema.properties.model.type, ["string", "null"], `${name}.model is a string or null`);
		assert.equal(tool.inputSchema.additionalProperties, false);
	}
	assert.match(tools.find((t) => t.name === "set_recovery_model").description, /Failure recovery/);
});

test("add_step forwards recoverOnFailure and maxRecoveries to the hub", async () => {
	const { captured } = await callTool("add_step", {
		workflowId: "wf-1",
		description: "build it",
		recoverOnFailure: true,
		maxRecoveries: 3,
	});
	assert.equal(captured[0].method, "POST");
	assert.equal(captured[0].url, "/api/workflows/wf-1/steps");
	assert.equal(captured[0].body.recoverOnFailure, true);
	assert.equal(captured[0].body.maxRecoveries, 3);
});

test("add_step forwards recoverOnFailure false and maxRecoveries 0", async () => {
	const { captured } = await callTool("add_step", {
		workflowId: "wf-1",
		description: "build it",
		recoverOnFailure: false,
		maxRecoveries: 0,
	});
	assert.equal(captured[0].body.recoverOnFailure, false);
	assert.equal(captured[0].body.maxRecoveries, 0);
});

test("add_step without the recovery fields sends neither (the hub defaults apply)", async () => {
	const { captured } = await callTool("add_step", { workflowId: "wf-1", description: "build it" });
	assert.ok(!("recoverOnFailure" in captured[0].body));
	assert.ok(!("maxRecoveries" in captured[0].body));
});

test("edit_step sends the recovery fields only when given (omitted = unchanged)", async () => {
	const omitted = await callTool("edit_step", { workflowId: "wf-1", stepId: "s 1", description: "new text" });
	assert.equal(omitted.captured[0].method, "PATCH");
	assert.equal(omitted.captured[0].url, "/api/workflows/wf-1/steps/s%201");
	assert.deepEqual(omitted.captured[0].body, { description: "new text" }, "only the given field is sent");

	const onlyToggle = await callTool("edit_step", { workflowId: "wf-1", stepId: "s1", description: "d", recoverOnFailure: true });
	assert.deepEqual(onlyToggle.captured[0].body, { description: "d", recoverOnFailure: true }, "maxRecoveries stays unchanged");

	const both = await callTool("edit_step", {
		workflowId: "wf-1",
		stepId: "s1",
		description: "d",
		recoverOnFailure: false,
		maxRecoveries: 2,
	});
	assert.deepEqual(both.captured[0].body, { description: "d", recoverOnFailure: false, maxRecoveries: 2 });
});

test("create_workflow forwards recoveryModel, and omits it when not given", async () => {
	const withModel = await callTool("create_workflow", { name: "wf", runner: "claude", recoveryModel: "claude-opus-5-5" });
	assert.equal(withModel.captured[0].method, "POST");
	assert.equal(withModel.captured[0].url, "/api/workflows");
	assert.equal(withModel.captured[0].body.recoveryModel, "claude-opus-5-5");

	const without = await callTool("create_workflow", { name: "wf", runner: "claude" });
	assert.ok(!("recoveryModel" in without.captured[0].body));
});

test("clone_workflow forwards recoveryModel, maps null to the CLI default, and inherits when omitted", async () => {
	const form = { workflowId: "src 1", name: "copy", runner: "claude", sandbox: "none" };
	const set = await callTool("clone_workflow", { ...form, recoveryModel: "claude-sonnet-5-5" });
	assert.equal(set.captured[0].method, "POST");
	assert.equal(set.captured[0].url, "/api/workflows/src%201/clone");
	assert.equal(set.captured[0].body.recoveryModel, "claude-sonnet-5-5");

	const cleared = await callTool("clone_workflow", { ...form, recoveryModel: null });
	assert.equal(cleared.captured[0].body.recoveryModel, "", "null = CLI default");

	const inherited = await callTool("clone_workflow", form);
	assert.ok(!("recoveryModel" in inherited.captured[0].body), "omitted = inherit the source's");

	const plain = await callTool("clone_workflow", { workflowId: "src", recoveryModel: "claude-haiku-5-5" });
	assert.deepEqual(plain.captured[0].body, { recoveryModel: "claude-haiku-5-5" }, "a plain copy still carries it");

	const plainInherit = await callTool("clone_workflow", { workflowId: "src" });
	assert.equal(plainInherit.captured[0].body, undefined, "a plain copy without it sends no body");
});

test("reopen_step posts to the hub's reopen route", async () => {
	const { captured, reply } = await callTool("reopen_step", { workflowId: "wf 1", stepId: "s/2" }, () => ({
		payload: { step: { id: "s/2", status: "pending", retryCount: 0, recoveryCount: 1 } },
	}));
	assert.equal(captured.length, 1);
	assert.equal(captured[0].method, "POST");
	assert.equal(captured[0].url, "/api/workflows/wf%201/steps/s%2F2/reopen");
	assert.equal(captured[0].auth, "Bearer test-admin-token");
	assert.equal(JSON.parse(reply.result.content[0].text).step.recoveryCount, 1);
});

test("reopen_step reports the hub's refusal as a tool error", async () => {
	const { reply } = await callTool("reopen_step", { workflowId: "wf", stepId: "s" }, () => ({
		status: 400,
		payload: { error: "step_not_failed" },
	}));
	assert.equal(reply.result.isError, true);
	assert.match(reply.result.content[0].text, /step_not_failed/);
});

// --- usage protection: recheck_quota_wait (contract row S4) ---------------------------

test("recheck_quota_wait is listed with { workflowId } and describes the route, its answers and its 409", async () => {
	const tool = (await listTools()).find((t) => t.name === "recheck_quota_wait");
	assert.ok(tool, "recheck_quota_wait is listed");
	assert.deepEqual(Object.keys(tool.inputSchema.properties), ["workflowId"]);
	assert.equal(tool.inputSchema.properties.workflowId.type, "string");
	assert.deepEqual(tool.inputSchema.required, ["workflowId"]);
	assert.equal(tool.inputSchema.additionalProperties, false);
	assert.match(tool.description, /POST \/api\/workflows\/:id\/quota-wait\/recheck/);
	assert.match(tool.description, /\{resumed: false, quotaWait\}/);
	assert.match(tool.description, /\{resumed: true, quotaWait: null\}/);
	assert.match(tool.description, /409 no_quota_wait/);
	assert.match(tool.description, /get_workflow/, "points to where the current wait is read");
});

test("recheck_quota_wait posts to the hub's recheck route and returns its JSON unchanged", async () => {
	const still = {
		resumed: false,
		quotaWait: {
			id: "qw-1",
			runner: "claude",
			model: "claude-opus-5-5",
			stepId: "s1",
			reason: "claude five_hour 95% > 90%",
			thresholdPercent: 90,
			blockingWindows: [{ kind: "five_hour", scope: null, usedPercent: 95, resetsAt: "2026-12-19T17:40:00.000Z" }],
			checks: 2,
			pausedByOperator: false,
		},
	};
	const { captured, reply } = await callTool("recheck_quota_wait", { workflowId: "wf 1" }, () => ({ payload: still }));
	assert.equal(captured.length, 1);
	assert.equal(captured[0].method, "POST");
	assert.equal(captured[0].url, "/api/workflows/wf%201/quota-wait/recheck");
	assert.equal(captured[0].auth, "Bearer test-admin-token");
	assert.equal(captured[0].body, undefined, "no body, like the route expects");
	assert.equal(reply.result.isError, undefined);
	assert.deepEqual(JSON.parse(reply.result.content[0].text), still);

	const resumed = await callTool("recheck_quota_wait", { workflowId: "wf-2" }, () => ({ payload: { resumed: true, quotaWait: null } }));
	assert.deepEqual(JSON.parse(resumed.reply.result.content[0].text), { resumed: true, quotaWait: null });
});

test("recheck_quota_wait reports the hub's 409 no_quota_wait (and 404) as a tool error", async () => {
	const { reply } = await callTool("recheck_quota_wait", { workflowId: "idle" }, () => ({ status: 409, payload: { error: "no_quota_wait" } }));
	assert.equal(reply.result.isError, true);
	const error = JSON.parse(reply.result.content[0].text);
	assert.equal(error.error, "hub_error");
	assert.deepEqual(JSON.parse(error.message), { error: "no_quota_wait" });

	const unknown = await callTool("recheck_quota_wait", { workflowId: "nope" }, () => ({ status: 404, payload: { error: "unknown_workflow" } }));
	assert.equal(unknown.reply.result.isError, true);
	assert.match(unknown.reply.result.content[0].text, /unknown_workflow/);
});

test("recheck_quota_wait without a workflowId is a tool error and calls nothing", async () => {
	const { captured, reply } = await callTool("recheck_quota_wait", {});
	assert.equal(reply.result.isError, true);
	assert.match(reply.result.content[0].text, /missing_workflowId/);
	assert.equal(captured.length, 0);
});

test("fail_attempt is listed and posts the reason to the hub's fail-attempt route", async () => {
	const tools = await listTools();
	const tool = tools.find((t) => t.name === "fail_attempt");
	assert.ok(tool, "fail_attempt is listed");
	assert.deepEqual(tool.inputSchema.required, ["workflowId", "stepId", "reason"]);
	const { captured, reply } = await callTool("fail_attempt", { workflowId: "wf 1", stepId: "s/2", reason: "S6 failed at 390 px" }, () => ({
		payload: { ok: true, stepId: "s/2" },
	}));
	assert.equal(captured.length, 1);
	assert.equal(captured[0].method, "POST");
	assert.equal(captured[0].url, "/api/workflows/wf%201/steps/s%2F2/fail-attempt");
	assert.equal(captured[0].auth, "Bearer test-admin-token");
	assert.deepEqual(captured[0].body, { reason: "S6 failed at 390 px" });
	assert.equal(JSON.parse(reply.result.content[0].text).ok, true);
});

test("set_workflow_model patches the model route; null clears it", async () => {
	const set = await callTool("set_workflow_model", { workflowId: "wf 1", model: "claude-opus-5-5" });
	assert.equal(set.captured[0].method, "PATCH");
	assert.equal(set.captured[0].url, "/api/workflows/wf%201/model");
	assert.deepEqual(set.captured[0].body, { model: "claude-opus-5-5" });

	const cleared = await callTool("set_workflow_model", { workflowId: "wf", model: null });
	assert.deepEqual(cleared.captured[0].body, { model: "" }, "the model route clears on an empty model");
});

test("set_recovery_model patches the recovery-model route; null clears it", async () => {
	const set = await callTool("set_recovery_model", { workflowId: "wf 1", model: "claude-sonnet-5-5" });
	assert.equal(set.captured[0].method, "PATCH");
	assert.equal(set.captured[0].url, "/api/workflows/wf%201/recovery-model");
	assert.deepEqual(set.captured[0].body, { recoveryModel: "claude-sonnet-5-5" });

	const cleared = await callTool("set_recovery_model", { workflowId: "wf", model: null });
	assert.deepEqual(cleared.captured[0].body, { recoveryModel: null });

	const blank = await callTool("set_recovery_model", { workflowId: "wf", model: "  " });
	assert.deepEqual(blank.captured[0].body, { recoveryModel: null }, "a blank model is the CLI default too");
});

// ---------------------------------------------------------------------------
// Standalone steps: the kind, its four settings, and the operator's yes to one
// that asks for more privileges than its workflow has (acceptBypassRisk).
// ---------------------------------------------------------------------------

const STANDALONE = {
	kind: "standalone",
	standaloneRunner: "cursor",
	standaloneModel: "gpt-5",
	standalonePermissionMode: "readOnly",
	standaloneSandbox: "docker",
};
/** Where a tool takes a step's fields: on itself, or in each step of a template. */
const STEP_TOOLS = ["add_step", "edit_step"];
const TEMPLATE_TOOLS = ["create_template", "update_template"];

function stepProperties(tool) {
	const { properties } = tool.inputSchema;
	return TEMPLATE_TOOLS.includes(tool.name) ? properties.steps.items.properties : properties;
}

test("add_step, edit_step, create_template and update_template take a standalone step and its four settings", async () => {
	const tools = await listTools();
	for (const name of [...STEP_TOOLS, ...TEMPLATE_TOOLS]) {
		const tool = tools.find((t) => t.name === name);
		const props = stepProperties(tool);
		assert.deepEqual(props.kind.enum, ["task", "command", "standalone"], `${name}: kind`);
		assert.deepEqual(props.standaloneRunner.enum, ["claude", "free-code", "cursor", "copilot", "codex", null], `${name}: standaloneRunner`);
		assert.deepEqual(
			props.standalonePermissionMode.enum,
			["readOnly", "acceptEdits", "auto", "manual", "dontAsk", "plan", "bypassPermissions", null],
			`${name}: standalonePermissionMode`,
		);
		assert.deepEqual(props.standaloneSandbox.enum, ["host", "docker", null], `${name}: standaloneSandbox`);
		for (const field of ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox"]) {
			assert.deepEqual(props[field].type, ["string", "null"], `${name}: ${field} may be null`);
			assert.match(props[field].description, /null = /, `${name}: ${field} says what null means`);
		}
	}
});

test("the tools explain what a standalone step is", async () => {
	const tools = await listTools();
	for (const name of ["add_step", "create_template", "update_template"]) {
		const { description } = tools.find((t) => t.name === name);
		assert.match(description, /runs outside the workflow's conversation: in a session of its own/, name);
		assert.match(description, /its final answer is handed to the next agent step/, name);
	}
	for (const name of [...STEP_TOOLS, ...TEMPLATE_TOOLS]) {
		const { kind } = stepProperties(tools.find((t) => t.name === name));
		assert.match(kind.description, /runs outside the workflow's conversation/, `${name}: kind`);
	}
});

test("every tool that can end in a step with more privileges takes acceptBypassRisk, only after the operator explicitly agreed", async () => {
	const tools = await listTools();
	for (const name of [...STEP_TOOLS, ...TEMPLATE_TOOLS, "add_steps_from_template", "create_workflow", "clone_workflow"]) {
		const tool = tools.find((t) => t.name === name);
		const { acceptBypassRisk } = tool.inputSchema.properties;
		assert.equal(acceptBypassRisk.type, "boolean", name);
		assert.match(acceptBypassRisk.description, /ONLY after the operator explicitly agreed/, name);
		assert.match(acceptBypassRisk.description, /Never send it on your own initiative/, name);
		assert.match(acceptBypassRisk.description, /only for a Target's planner in autonomous mode: a line in the operator's memory/, `${name}: the standing yes`);
		assert.ok(!(tool.inputSchema.required ?? []).includes("acceptBypassRisk"), `${name}: optional`);
	}
	for (const name of [...STEP_TOOLS, ...TEMPLATE_TOOLS, "add_steps_from_template"]) {
		const { description } = tools.find((t) => t.name === name);
		assert.match(description, /acceptBypassRisk.*you may send only after the operator explicitly agreed/, `${name}: its own description too`);
	}
});

test("add_step and edit_step send a standalone step's fields to the hub as given", async () => {
	const add = await callTool("add_step", { workflowId: "wf", description: "check it", ...STANDALONE });
	assert.equal(add.captured[0].url, "/api/workflows/wf/steps");
	assert.deepEqual(add.captured[0].body, { description: "check it", ...STANDALONE }, "and nothing else: no acceptBypassRisk of its own");

	const edit = await callTool("edit_step", { workflowId: "wf", stepId: "s", description: "x", standaloneModel: null });
	assert.equal(edit.captured[0].method, "PATCH");
	assert.deepEqual(edit.captured[0].body, { description: "x", standaloneModel: null }, "null clears one, an omitted one is not sent");
});

test("add_step, edit_step and add_steps_from_template send acceptBypassRisk only when it is exactly true", async () => {
	const calls = [
		["add_step", { workflowId: "wf", description: "x", ...STANDALONE }],
		["edit_step", { workflowId: "wf", stepId: "s", description: "x" }],
		["add_steps_from_template", { workflowId: "wf", templateId: "t" }],
		["create_workflow", { name: "wf", templateId: "t" }],
		["clone_workflow", { workflowId: "wf", name: "copy", runner: "claude", sandbox: "host" }],
	];
	for (const [name, args] of calls) {
		const yes = await callTool(name, { ...args, acceptBypassRisk: true });
		assert.equal(yes.captured[0].body.acceptBypassRisk, true, name);
		for (const acceptBypassRisk of [undefined, false, "true", 1]) {
			const no = await callTool(name, { ...args, acceptBypassRisk });
			assert.ok(!("acceptBypassRisk" in no.captured[0].body), `${name} with ${JSON.stringify(acceptBypassRisk)}`);
		}
	}
	// A plain copy has no form to carry it in, and still does.
	const plain = await callTool("clone_workflow", { workflowId: "wf", acceptBypassRisk: true });
	assert.deepEqual(plain.captured[0].body, { acceptBypassRisk: true });
	const without = await callTool("clone_workflow", { workflowId: "wf" });
	assert.equal(without.captured[0].body, undefined);
});

test("create_template and update_template send their standalone steps to the hub", async () => {
	const steps = [{ description: "an agent step" }, { description: "a standalone one", ...STANDALONE }];
	const created = await callTool("create_template", { name: "t", tags: [], steps });
	assert.equal(created.captured[0].url, "/api/templates");
	assert.deepEqual(created.captured[0].body, { name: "t", tags: [], steps });
	const updated = await callTool("update_template", { templateId: "t 1", steps });
	assert.equal(updated.captured[0].method, "PATCH");
	assert.equal(updated.captured[0].url, "/api/templates/t%201");
	assert.deepEqual(updated.captured[0].body, { steps });
});

test("the hub's refusal of a step that asks for more reaches the agent, with the setting it names", async () => {
	const error =
		'standalonePermissionMode "bypassPermissions" may let this step do more than its workflow, which runs with "acceptEdits". Send acceptBypassRisk: true to confirm you want that.';
	for (const [name, args] of [
		["add_step", { workflowId: "wf", description: "x", kind: "standalone", standalonePermissionMode: "bypassPermissions" }],
		["edit_step", { workflowId: "wf", stepId: "s", description: "x" }],
		["add_steps_from_template", { workflowId: "wf", templateId: "t" }],
	]) {
		const { reply, captured } = await callTool(name, args, () => ({ status: 400, payload: { error, code: "accept_bypass_risk_required" } }));
		assert.equal(reply.result.isError, true, name);
		assert.ok(JSON.parse(JSON.parse(reply.result.content[0].text).message).error === error, name);
		assert.equal(captured.length, 1, `${name} does not try again by itself`);
	}
});

// ---------------------------------------------------------------------------
// The Target memory: read_memory and update_memory (docs/memory.md).
// ---------------------------------------------------------------------------

const MEMORY_BODY = {
	name: "workflows",
	version: "0123456789abcdef",
	bytes: 120,
	content: "# Memory\n\n## Hard rules\n\n- Never use `run-command`.\n",
	sections: [{ heading: "Hard rules", level: 2, text: "- Never use `run-command`." }],
};

/** One tool call; returns the parsed JSON of the reply's text and whether it is an error. */
function parseReply(reply) {
	return { isError: reply.result.isError === true, json: JSON.parse(reply.result.content[0].text) };
}

test("read_memory and update_memory are listed with the inputs and the rules of their descriptions", async () => {
	const tools = await listTools();
	const read = tools.find((t) => t.name === "read_memory");
	assert.ok(read, "read_memory is listed");
	assert.deepEqual(Object.keys(read.inputSchema.properties).sort(), ["name", "section"]);
	assert.equal(read.inputSchema.required, undefined, "both inputs are optional");
	assert.match(read.description, /operator's standing rules for Target workflows/);
	assert.match(read.description, /agent settings, which template or pipeline fills each role, lessons, per-project notes/);
	assert.match(read.description, /before creating or changing workflows and whenever a step asks how something is done here/);
	assert.match(read.description, /overrides a skill's defaults/);
	assert.match(read.inputSchema.properties.name.description, /workflows/);

	const update = tools.find((t) => t.name === "update_memory");
	assert.ok(update, "update_memory is listed");
	assert.deepEqual(Object.keys(update.inputSchema.properties).sort(), ["baseVersion", "name", "operatorApproved", "ops", "reason", "source"]);
	assert.deepEqual([...update.inputSchema.required].sort(), ["baseVersion", "operatorApproved", "ops", "reason", "source"]);
	assert.deepEqual(update.inputSchema.properties.source.enum, ["build-workflow", "create-workflow"]);
	assert.equal(update.inputSchema.properties.operatorApproved.type, "boolean");
	assert.deepEqual(update.inputSchema.properties.ops.items.properties.action.enum, ["append", "replace", "remove"]);
	assert.deepEqual(update.inputSchema.properties.ops.items.required, ["action", "section"]);
	assert.match(update.description, /Only the build-workflow and create-workflow skills write here/);
	assert.match(update.description, /only after the operator approved the exact line in the chat/);
	assert.match(update.description, /check it against what is already written/);
	assert.match(update.description, /Never write workflow, task or step IDs, secrets or personal data/);
	assert.deepEqual(MEMORY_SKILL_SOURCES, ["build-workflow", "create-workflow"]);
});

test("buildUpdateMemoryRequest patches the memory and sends operatorApproved true only when it is exactly true", () => {
	const ops = [{ action: "append", section: "Lessons", text: "- QA" }];
	const req = buildUpdateMemoryRequest({ baseVersion: "v1", reason: "r", source: "create-workflow", operatorApproved: true, ops });
	assert.equal(req.method, "PATCH");
	assert.equal(req.path, "/api/memory/workflows", "the name defaults to workflows");
	assert.deepEqual(req.body, { baseVersion: "v1", reason: "r", source: "create-workflow", operatorApproved: true, ops });
	for (const approval of [undefined, "true", 1, false]) {
		const body = buildUpdateMemoryRequest({ baseVersion: "v1", reason: "r", source: "build-workflow", operatorApproved: approval, ops }).body;
		assert.equal(body.operatorApproved, false, `operatorApproved ${String(approval)} is not an approval`);
	}
	assert.equal(buildUpdateMemoryRequest({ name: "other/../x", ops }).path, "/api/memory/other%2F..%2Fx", "the name is one encoded path segment");
});

test("read_memory reads the whole file: content, version, bytes, the section headings and the size warning", async () => {
	const { captured, reply } = await callTool("read_memory", {}, () => ({
		payload: { ...MEMORY_BODY, warning: "The memory is 21000 bytes, above 20 KiB of its 24 KiB limit." },
	}));
	assert.equal(captured.length, 1);
	assert.equal(captured[0].method, "GET");
	assert.equal(captured[0].url, "/api/memory/workflows");
	assert.equal(captured[0].auth, "Bearer test-admin-token");
	const { isError, json } = parseReply(reply);
	assert.equal(isError, false);
	assert.equal(json.content, MEMORY_BODY.content);
	assert.equal(json.version, MEMORY_BODY.version);
	assert.equal(json.bytes, MEMORY_BODY.bytes);
	assert.deepEqual(json.sections, [{ heading: "Hard rules", level: 2 }], "headings only: the text is already in content");
	assert.match(json.warning, /20 KiB/);
});

test("read_memory asks the hub for one section and reports an unknown one as a tool error", async () => {
	const one = await callTool("read_memory", { section: "Projects / Shop (web)" }, () => ({ payload: { ...MEMORY_BODY, section: "Projects / Shop (web)" } }));
	assert.equal(one.captured[0].url, `/api/memory/workflows?section=${encodeURIComponent("Projects / Shop (web)")}`);
	assert.equal(parseReply(one.reply).json.section, "Projects / Shop (web)");
	assert.equal(parseReply(one.reply).json.warning, undefined, "no warning below 20 KiB");

	const missing = await callTool("read_memory", { section: "Nope" }, () => ({
		status: 404,
		payload: { error: "unknown_section", message: "There is no section `Nope`.", sections: ["Hard rules"] },
	}));
	const { isError, json } = parseReply(missing.reply);
	assert.equal(isError, true);
	assert.equal(json.status, 404);
	assert.equal(json.error, "unknown_section");
	assert.deepEqual(json.sections, ["Hard rules"]);
});

test("update_memory sends the operations, source and operatorApproved to the hub and returns the new version", async () => {
	const ops = [{ action: "append", section: "Projects / QA-project", text: "- QA-mcp line (2026-12-13; why: test)" }];
	const { captured, reply } = await callTool(
		"update_memory",
		{ baseVersion: "0123456789abcdef", reason: "operator approved", source: "create-workflow", operatorApproved: true, ops },
		() => ({ payload: { ...MEMORY_BODY, version: "fedcba9876543210", historyId: "2026-12-13T10-00-00.000Z-create-workflow" } }),
	);
	assert.equal(captured.length, 1);
	assert.equal(captured[0].method, "PATCH");
	assert.equal(captured[0].url, "/api/memory/workflows");
	assert.deepEqual(captured[0].body, { baseVersion: "0123456789abcdef", reason: "operator approved", source: "create-workflow", operatorApproved: true, ops });
	const { isError, json } = parseReply(reply);
	assert.equal(isError, false);
	assert.equal(json.ok, true);
	assert.equal(json.version, "fedcba9876543210");
	assert.equal(json.historyId, "2026-12-13T10-00-00.000Z-create-workflow");
});

test("update_memory without operatorApproved sends false and returns the hub's refusal as a tool error", async () => {
	const ops = [{ action: "append", section: "Lessons", text: "- QA" }];
	const { captured, reply } = await callTool("update_memory", { baseVersion: "v", reason: "r", source: "build-workflow", ops }, ({ body }) =>
		body.operatorApproved === true
			? { payload: MEMORY_BODY }
			: { status: 400, payload: { error: "operator_approval_required", message: "A write from build-workflow needs `operatorApproved: true`." } },
	);
	assert.equal(captured[0].body.operatorApproved, false);
	const { isError, json } = parseReply(reply);
	assert.equal(isError, true);
	assert.equal(json.status, 400);
	assert.equal(json.error, "operator_approval_required");
	assert.match(json.hint, /Nothing was written/);
});

test("update_memory refuses a source other than the two skills without calling the hub", async () => {
	for (const source of ["ui", "codex", undefined]) {
		const { captured, reply } = await callTool("update_memory", { baseVersion: "v", reason: "r", source, operatorApproved: true, ops: [] });
		assert.equal(captured.length, 0, `source ${String(source)} never reaches the hub`);
		const { isError, json } = parseReply(reply);
		assert.equal(isError, true);
		assert.equal(json.error, "invalid_source");
	}
});

test("update_memory surfaces the hub's 409, 400 and 413 as tool errors with their status and fields", async () => {
	const args = { baseVersion: "old", reason: "r", source: "build-workflow", operatorApproved: true, ops: [{ action: "append", section: "Lessons", text: "- QA" }] };
	const cases = [
		[409, { error: "stale_version", message: "The memory changed since you read it.", version: "1111111111111111" }, /read_memory again/],
		[400, { error: "invalid_op", message: "op 1 (remove in 'Lessons'): no line equal to `- QA-x` in that section.", op: 1 }, /names the failing op/],
		[400, { error: "fixed_heading_missing", message: "Missing: ## Lessons.", missing: ["Lessons"] }, /Nothing was written/],
		[413, { error: "memory_too_large", message: "The memory would be 25000 bytes.", bytes: 25000, limit: 24576 }, /24 KiB/],
		// A linked hub whose role lacks client.memory.edit: the approved line must not be lost silently.
		[403, { error: "forbidden", permission: "client.memory.edit", mode: "enforced" }, /NOT saved[\s\S]*Catalog → Memory/],
	];
	for (const [status, payload, hint] of cases) {
		const { reply } = await callTool("update_memory", args, () => ({ status, payload }));
		const { isError, json } = parseReply(reply);
		assert.equal(isError, true, `${status} ${payload.error} is a tool error`);
		assert.equal(json.status, status);
		assert.equal(json.error, payload.error);
		if (payload.message) assert.equal(json.message, payload.message);
		assert.match(json.hint, hint);
		for (const [key, value] of Object.entries(payload)) assert.deepEqual(json[key], value, `${payload.error} keeps ${key}`);
	}
});

test("read_memory and update_memory against a real hub: refusal without approval, append, history, 409, back to the seed", async () => {
	// A real hub server in this process, on a throwaway home: never the real ~/.target.
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "target-mcp-memory-"));
	const savedEnv = { TARGET_HOME: process.env.TARGET_HOME, AWB_HOME: process.env.AWB_HOME };
	process.env.TARGET_HOME = home;
	process.env.AWB_HOME = home;
	const { loadConfig } = await import("../hub/config.ts");
	const { createServer } = await import("../hub/server.ts");
	const { ensureMemory, memoryDir } = await import("../hub/memory.ts");
	assert.ok(memoryDir().startsWith(home));
	const cfg = loadConfig();
	ensureMemory();
	const hub = createServer(cfg, () => {});
	await new Promise((resolve) => hub.listen(0, "127.0.0.1", resolve));
	const server = startServer({ TARGET_HUB_URL: `http://127.0.0.1:${hub.address().port}`, TARGET_ADMIN_TOKEN: cfg.adminToken });
	let id = 200;
	const call = async (name, args) => parseReply(await server.request({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }));
	try {
		const seed = await call("read_memory", {});
		assert.equal(seed.isError, false);
		assert.match(seed.json.version, /^[0-9a-f]{16}$/);
		assert.match(seed.json.content, /## Hard rules/);
		assert.equal(seed.json.sections.filter((s) => s.level === 2).length, 6);

		const line = "- QA-mcp line (2026-12-13; why: test)";
		const ops = [{ action: "append", section: "Lessons", text: line }];
		const unapproved = await call("update_memory", { baseVersion: seed.json.version, reason: "no approval", source: "create-workflow", ops });
		assert.equal(unapproved.isError, true);
		assert.equal(unapproved.json.status, 400);
		assert.equal(unapproved.json.error, "operator_approval_required");
		assert.equal((await call("read_memory", {})).json.version, seed.json.version, "nothing was written");

		const saved = await call("update_memory", { baseVersion: seed.json.version, reason: "approved in the chat", source: "create-workflow", operatorApproved: true, ops });
		assert.equal(saved.isError, false, JSON.stringify(saved.json));
		assert.notEqual(saved.json.version, seed.json.version);
		const lessons = await call("read_memory", { section: "Lessons" });
		assert.match(lessons.json.content, /QA-mcp line/);
		assert.deepEqual(lessons.json.sections, [{ heading: "Lessons", level: 2 }]);

		const history = await (await fetch(`http://127.0.0.1:${hub.address().port}/api/memory/workflows/history`, { headers: { authorization: `Bearer ${cfg.adminToken}` } })).json();
		assert.equal(history[0].source, "create-workflow");
		assert.equal(history[0].reason, "approved in the chat");

		const stale = await call("update_memory", { baseVersion: seed.json.version, reason: "stale", source: "build-workflow", operatorApproved: true, ops });
		assert.equal(stale.isError, true);
		assert.equal(stale.json.status, 409);
		assert.equal(stale.json.version, saved.json.version, "the 409 carries the current version");

		const removed = await call("update_memory", {
			baseVersion: saved.json.version,
			reason: "clean up",
			source: "build-workflow",
			operatorApproved: true,
			ops: [{ action: "remove", section: "Lessons", find: line }],
		});
		assert.equal(removed.json.version, seed.json.version, "back to the seed");
	} finally {
		server.stop();
		await new Promise((resolve) => hub.close(resolve));
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(home, { recursive: true, force: true });
	}
});

// --- Targets tools (hub/targets-store.ts; /api/targets) ---------------------

const TARGET_TOOLS = [
	"list_targets",
	"get_target",
	"create_target",
	"update_target",
	"set_target_status",
	"add_milestone",
	"update_milestone",
	"move_milestone",
	"set_workflow_milestone",
	"record_target_release",
	"add_target_note",
	"set_target_planner",
	"pause_target_planner",
	"resume_target_planner",
];

test("the 14 Targets tools are listed, and there is no delete_target", async () => {
	const names = (await listTools()).map((t) => t.name);
	for (const name of TARGET_TOOLS) assert.ok(names.includes(name), `${name} is listed`);
	assert.equal(names.filter((n) => TARGET_TOOLS.includes(n)).length, 14);
	assert.ok(!names.includes("delete_target"), "no delete_target tool");
	assert.deepEqual(names.filter((n) => /delete.*(target|milestone)/.test(n)), [], "no tool deletes a Target or a milestone");
});

test("the Targets tools take the context's inputs", async () => {
	const tools = new Map((await listTools()).map((t) => [t.name, t.inputSchema]));
	const expected = {
		list_targets: [[], ["q"]],
		get_target: [["targetId"], ["targetId"]],
		create_target: [["name"], ["name", "goal", "doneCriteria", "instructions", "workdirs", "releaseTagPattern"]],
		update_target: [["targetId"], ["targetId", "name", "goal", "doneCriteria", "instructions", "workdirs", "releaseTagPattern"]],
		set_target_status: [["targetId", "status"], ["targetId", "status"]],
		add_milestone: [["targetId", "title"], ["targetId", "title", "description", "position", "createdBy"]],
		update_milestone: [["targetId", "milestoneId"], ["targetId", "milestoneId", "title", "description", "skipped"]],
		move_milestone: [["targetId", "milestoneId", "direction"], ["targetId", "milestoneId", "direction"]],
		set_workflow_milestone: [["workflowId", "milestoneId"], ["workflowId", "milestoneId", "order"]],
		record_target_release: [["targetId", "milestoneId", "version"], ["targetId", "milestoneId", "version", "tag", "notes", "links"]],
		add_target_note: [["targetId", "message"], ["targetId", "message", "kind", "milestoneId"]],
		set_target_planner: [["targetId", "workflowId"], ["targetId", "workflowId"]],
		pause_target_planner: [["targetId"], ["targetId"]],
		resume_target_planner: [["targetId"], ["targetId"]],
	};
	for (const [name, [required, properties]] of Object.entries(expected)) {
		const schema = tools.get(name);
		assert.deepEqual((schema.required ?? []).slice().sort(), required.slice().sort(), `${name} required`);
		assert.deepEqual(Object.keys(schema.properties).sort(), properties.slice().sort(), `${name} properties`);
		assert.equal(schema.additionalProperties, false, `${name} takes nothing else`);
	}
	assert.deepEqual(tools.get("set_target_status").properties.status.enum, ["draft", "active", "achieved", "abandoned"]);
	assert.deepEqual(tools.get("move_milestone").properties.direction.enum, ["up", "down"]);
	assert.deepEqual(tools.get("add_milestone").properties.createdBy.enum, ["operator", "planner"]);
	assert.deepEqual(tools.get("add_target_note").properties.kind.enum, ["wake", "decision", "release", "fail", "operator"]);
	assert.deepEqual(tools.get("set_workflow_milestone").properties.milestoneId.type, ["string", "null"]);
	assert.deepEqual(tools.get("set_target_planner").properties.workflowId.type, ["string", "null"]);
	assert.ok(tools.get("create_workflow").properties.milestoneId, "create_workflow takes milestoneId");
	assert.ok(tools.get("clone_workflow").properties.milestoneId, "clone_workflow takes milestoneId");
});

test("each Targets tool sends its method, path and body to the hub", async () => {
	const links = [{ label: "PR", url: "https://example.com/pr/1" }];
	const cases = [
		["list_targets", {}, "GET", "/api/targets", undefined],
		["list_targets", { q: "lfc ai" }, "GET", "/api/targets?q=lfc%20ai", undefined],
		["get_target", { targetId: "t 1" }, "GET", "/api/targets/t%201", undefined],
		[
			"create_target",
			{ name: "T", goal: "g", doneCriteria: "d", instructions: "i", workdirs: ["/w"], releaseTagPattern: "t-v0.N.0" },
			"POST",
			"/api/targets",
			{ name: "T", goal: "g", doneCriteria: "d", instructions: "i", workdirs: ["/w"], releaseTagPattern: "t-v0.N.0" },
		],
		["create_target", { name: "Only name" }, "POST", "/api/targets", { name: "Only name" }],
		["update_target", { targetId: "t1", goal: "new goal", workdirs: [] }, "PATCH", "/api/targets/t1", { goal: "new goal", workdirs: [] }],
		["set_target_status", { targetId: "t1", status: "active" }, "PATCH", "/api/targets/t1", { status: "active" }],
		["add_milestone", { targetId: "t1", title: "M1" }, "POST", "/api/targets/t1/milestones", { title: "M1" }],
		[
			"add_milestone",
			{ targetId: "t1", title: "M0", description: "first", position: 1, createdBy: "planner" },
			"POST",
			"/api/targets/t1/milestones",
			{ title: "M0", description: "first", position: 1, createdBy: "planner" },
		],
		[
			"update_milestone",
			{ targetId: "t1", milestoneId: "m 1", title: "Renamed", skipped: true },
			"PATCH",
			"/api/targets/t1/milestones/m%201",
			{ title: "Renamed", skipped: true },
		],
		["update_milestone", { targetId: "t1", milestoneId: "m1", skipped: false }, "PATCH", "/api/targets/t1/milestones/m1", { skipped: false }],
		[
			"set_workflow_milestone",
			{ workflowId: "w1", milestoneId: "m1", order: 2 },
			"PATCH",
			"/api/workflows/w1/milestone",
			{ milestoneId: "m1", order: 2 },
		],
		["set_workflow_milestone", { workflowId: "w1", milestoneId: null }, "PATCH", "/api/workflows/w1/milestone", { milestoneId: null }],
		[
			"record_target_release",
			{ targetId: "t1", milestoneId: "m1", version: "v0.1.0", tag: "t-v0.1.0", notes: "n", links },
			"POST",
			"/api/targets/t1/releases",
			{ milestoneId: "m1", version: "v0.1.0", tag: "t-v0.1.0", notes: "n", links },
		],
		["add_target_note", { targetId: "t1", message: "chose B" }, "POST", "/api/targets/t1/log", { kind: "decision", message: "chose B" }],
		[
			"add_target_note",
			{ targetId: "t1", message: "operator says", kind: "operator", milestoneId: "m1" },
			"POST",
			"/api/targets/t1/log",
			{ kind: "operator", message: "operator says", milestoneId: "m1" },
		],
		["set_target_planner", { targetId: "t1", workflowId: "w9" }, "PUT", "/api/targets/t1/planner", { workflowId: "w9" }],
		["set_target_planner", { targetId: "t1", workflowId: null }, "PUT", "/api/targets/t1/planner", { workflowId: null }],
		["pause_target_planner", { targetId: "t1" }, "POST", "/api/targets/t1/planner/pause", undefined],
		["resume_target_planner", { targetId: "t1" }, "POST", "/api/targets/t1/planner/resume", undefined],
	];
	await withHub(
		() => ({ payload: { target: { id: "t1" } } }),
		async (server, captured) => {
			let id = 200;
			for (const [name, args, method, url, body] of cases) {
				const before = captured.length;
				const reply = await server.request({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } });
				assert.equal(reply.result.isError, undefined, `${name} ${JSON.stringify(args)}: ${reply.result.content[0].text}`);
				assert.equal(captured.length, before + 1, `${name} makes one request`);
				const sent = captured[before];
				assert.equal(sent.method, method, `${name} method`);
				assert.equal(sent.url, url, `${name} path`);
				assert.deepEqual(sent.body, body, `${name} body`);
				assert.equal(sent.auth, "Bearer test-admin-token");
				// How the hub tells an agent's operator note from the operator's own (loop guard, hub/target-wake.ts).
				assert.equal(sent.client, "mcp", `${name} says it comes from the MCP`);
			}
		},
	);
});

test("move_milestone reads the order, swaps the neighbours and PUTs the order route", async () => {
	const target = { id: "t1", milestones: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] };
	const respond = ({ method }) => ({ payload: method === "GET" ? { target } : { target: { id: "t1", reordered: true } } });
	await withHub(respond, async (server, captured) => {
		const call = (id, args) =>
			server.request({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "move_milestone", arguments: args } });

		await call(300, { targetId: "t1", milestoneId: "m2", direction: "up" });
		assert.deepEqual(
			captured.map((c) => [c.method, c.url, c.body]),
			[
				["GET", "/api/targets/t1", undefined],
				["PUT", "/api/targets/t1/milestones/order", { milestoneIds: ["m2", "m1", "m3"] }],
			],
		);

		captured.length = 0;
		await call(301, { targetId: "t1", milestoneId: "m2", direction: "down" });
		assert.deepEqual(captured[1].body, { milestoneIds: ["m1", "m3", "m2"] });

		captured.length = 0;
		const atTop = await call(302, { targetId: "t1", milestoneId: "m1", direction: "up" });
		assert.equal(captured.length, 1, "at the top: read only, no PUT");
		assert.equal(JSON.parse(atTop.result.content[0].text).moved, false);

		captured.length = 0;
		const unknown = await call(303, { targetId: "t1", milestoneId: "nope", direction: "down" });
		assert.equal(unknown.result.isError, true);
		assert.match(unknown.result.content[0].text, /unknown_milestone/);
		assert.equal(captured.length, 1, "an unknown milestone sends no PUT");
	});
});

test("create_workflow and clone_workflow send milestoneId; a clone without it sends none", async () => {
	const created = await callTool("create_workflow", { name: "wf", runner: "claude", milestoneId: "m1" });
	assert.equal(created.captured[0].url, "/api/workflows");
	assert.equal(created.captured[0].body.milestoneId, "m1");
	const plainCreate = await callTool("create_workflow", { name: "wf", runner: "claude" });
	assert.ok(!("milestoneId" in plainCreate.captured[0].body));

	const form = { workflowId: "src", name: "copy", runner: "claude", sandbox: "host" };
	const cloned = await callTool("clone_workflow", { ...form, milestoneId: "m2" });
	assert.equal(cloned.captured[0].url, "/api/workflows/src/clone");
	assert.equal(cloned.captured[0].body.milestoneId, "m2");
	const clonedPlain = await callTool("clone_workflow", { workflowId: "src", milestoneId: "m3" });
	assert.deepEqual(clonedPlain.captured[0].body, { milestoneId: "m3" }, "a plain copy carries it too");
	const notLinked = await callTool("clone_workflow", form);
	assert.ok(!("milestoneId" in notLinked.captured[0].body), "omitted = the clone is in no milestone");
});

test("the hub's Targets refusals reach the agent as tool errors with their code", async () => {
	const refused = await callTool("set_workflow_milestone", { workflowId: "planner", milestoneId: "m1" }, () => ({
		status: 409,
		payload: { error: "workflow_is_planner" },
	}));
	assert.equal(refused.reply.result.isError, true);
	assert.match(refused.reply.result.content[0].text, /workflow_is_planner/);

	const invalid = await callTool("add_target_note", { targetId: "t1", message: "x", kind: "gossip" }, () => ({
		status: 400,
		payload: { error: "invalid_target", errors: [{ field: "kind", message: "must be one of …" }] },
	}));
	assert.equal(invalid.reply.result.isError, true);
	assert.match(invalid.reply.result.content[0].text, /invalid_target/);

	const missing = await callTool("set_target_planner", { targetId: "t1" });
	assert.equal(missing.reply.result.isError, true, "workflowId must be sent (null clears)");
	assert.equal(missing.captured.length, 0, "nothing reaches the hub");
});

// ---------------------------------------------------------------------------
// Reasoning effort (contract rows E3 and E4): effort and recoveryEffort on a
// workflow, standaloneEffort on a standalone step, the two set_*_effort tools,
// and efforts[] in list_runners.
// ---------------------------------------------------------------------------

test("create_workflow and clone_workflow take effort and recoveryEffort, and say what the levels are", async () => {
	const tools = await listTools();
	const create = tools.find((t) => t.name === "create_workflow").inputSchema.properties;
	for (const field of ["effort", "recoveryEffort"]) {
		assert.equal(create[field].type, "string", `create_workflow.${field}`);
		assert.match(create[field].description, /list_runners efforts\[\]/);
		assert.match(create[field].description, /Cursor and free-code have no levels: their effort goes in the model id/);
	}
	assert.match(create.recoveryEffort.description, /Never taken from effort/);
	const clone = tools.find((t) => t.name === "clone_workflow").inputSchema.properties;
	for (const field of ["effort", "recoveryEffort"]) {
		assert.deepEqual(clone[field].type, ["string", "null"], `clone_workflow.${field}`);
		assert.match(clone[field].description, /omit to inherit the source's \(same runner only\)/);
	}
});

test("create_workflow forwards effort and recoveryEffort, and omits them when not given", async () => {
	const withEffort = await callTool("create_workflow", { name: "wf", runner: "claude", effort: "high", recoveryEffort: "max" });
	assert.equal(withEffort.captured[0].url, "/api/workflows");
	assert.equal(withEffort.captured[0].body.effort, "high");
	assert.equal(withEffort.captured[0].body.recoveryEffort, "max");
	const without = await callTool("create_workflow", { name: "wf", runner: "claude" });
	assert.ok(!("effort" in without.captured[0].body));
	assert.ok(!("recoveryEffort" in without.captured[0].body));
});

test("clone_workflow forwards the efforts, maps null to the CLI default, and inherits when omitted", async () => {
	const form = { workflowId: "src 1", name: "copy", runner: "claude", sandbox: "host" };
	const set = await callTool("clone_workflow", { ...form, effort: "low", recoveryEffort: "xhigh" });
	assert.equal(set.captured[0].url, "/api/workflows/src%201/clone");
	assert.equal(set.captured[0].body.effort, "low");
	assert.equal(set.captured[0].body.recoveryEffort, "xhigh");
	const cleared = await callTool("clone_workflow", { ...form, effort: null, recoveryEffort: null });
	assert.equal(cleared.captured[0].body.effort, "", "null = CLI default");
	assert.equal(cleared.captured[0].body.recoveryEffort, "");
	const inherited = await callTool("clone_workflow", form);
	assert.ok(!("effort" in inherited.captured[0].body), "omitted = inherit the source's");
	assert.ok(!("recoveryEffort" in inherited.captured[0].body));
	const plain = await callTool("clone_workflow", { workflowId: "src", effort: "max" });
	assert.deepEqual(plain.captured[0].body, { effort: "max" }, "a plain copy still carries it");
});

test("add_step, edit_step, create_template and update_template take standaloneEffort", async () => {
	const tools = await listTools();
	for (const name of [...STEP_TOOLS, ...TEMPLATE_TOOLS]) {
		const props = stepProperties(tools.find((t) => t.name === name));
		assert.deepEqual(props.standaloneEffort.type, ["string", "null"], `${name}: standaloneEffort may be null`);
		assert.match(props.standaloneEffort.description, /null = the workflow's effort when the agent is the workflow's, else that agent's CLI default/, name);
		assert.match(props.standaloneEffort.description, /list_runners efforts\[\]/, name);
	}
	for (const name of ["add_step", "create_template"]) {
		assert.match(tools.find((t) => t.name === name).description, /standaloneEffort say so/, `${name} explains it with the other settings`);
	}
});

test("add_step, edit_step and the template tools send standaloneEffort to the hub as given, null included", async () => {
	const add = await callTool("add_step", { workflowId: "wf", description: "check it", kind: "standalone", standaloneEffort: "high" });
	assert.equal(add.captured[0].url, "/api/workflows/wf/steps");
	assert.deepEqual(add.captured[0].body, { description: "check it", kind: "standalone", standaloneEffort: "high" });
	const edit = await callTool("edit_step", { workflowId: "wf", stepId: "s 1", description: "check it", standaloneEffort: null });
	assert.equal(edit.captured[0].method, "PATCH");
	assert.equal(edit.captured[0].url, "/api/workflows/wf/steps/s%201");
	assert.deepEqual(edit.captured[0].body, { description: "check it", standaloneEffort: null }, "null = inherited");
	const omitted = await callTool("edit_step", { workflowId: "wf", stepId: "s", description: "check it" });
	assert.ok(!("standaloneEffort" in omitted.captured[0].body), "omitted = unchanged");
	const steps = [{ description: "a standalone one", kind: "standalone", standaloneRunner: "copilot", standaloneEffort: "minimal" }];
	const template = await callTool("create_template", { name: "t", tags: [], steps });
	assert.deepEqual(template.captured[0].body.steps, steps);
});

test("set_workflow_effort and set_recovery_effort are listed with { workflowId, effort }", async () => {
	const tools = await listTools();
	for (const name of ["set_workflow_effort", "set_recovery_effort"]) {
		const tool = tools.find((t) => t.name === name);
		assert.ok(tool, `${name} is listed`);
		assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["effort", "workflowId"]);
		assert.deepEqual(tool.inputSchema.required, ["workflowId", "effort"]);
		assert.deepEqual(tool.inputSchema.properties.effort.type, ["string", "null"], `${name}.effort is a string or null`);
		assert.equal(tool.inputSchema.additionalProperties, false);
		assert.match(tool.description, /list_runners efforts\[\]/);
	}
	assert.match(tools.find((t) => t.name === "set_workflow_effort").description, /PATCH \/api\/workflows\/:id\/effort.*refused while a step runs/);
	assert.match(tools.find((t) => t.name === "set_recovery_effort").description, /It never inherits the workflow's effort: null is the CLI default/);
});

test("set_workflow_effort patches the effort route; null and blank clear it", async () => {
	const set = await callTool("set_workflow_effort", { workflowId: "wf 1", effort: "high" });
	assert.equal(set.captured[0].method, "PATCH");
	assert.equal(set.captured[0].url, "/api/workflows/wf%201/effort");
	assert.deepEqual(set.captured[0].body, { effort: "high" });
	const cleared = await callTool("set_workflow_effort", { workflowId: "wf", effort: null });
	assert.deepEqual(cleared.captured[0].body, { effort: null });
	const blank = await callTool("set_workflow_effort", { workflowId: "wf", effort: "  " });
	assert.deepEqual(blank.captured[0].body, { effort: null });
});

test("set_recovery_effort patches the recovery-effort route; null clears it", async () => {
	const set = await callTool("set_recovery_effort", { workflowId: "wf 1", effort: "max" });
	assert.equal(set.captured[0].method, "PATCH");
	assert.equal(set.captured[0].url, "/api/workflows/wf%201/recovery-effort");
	assert.deepEqual(set.captured[0].body, { recoveryEffort: "max" });
	const cleared = await callTool("set_recovery_effort", { workflowId: "wf", effort: null });
	assert.deepEqual(cleared.captured[0].body, { recoveryEffort: null });
});

test("the hub's refusal of a level reaches the agent as a tool error with the allowed levels", async () => {
	const error = 'invalid effort "minimal" for claude (allowed: low, medium, high, xhigh, max)';
	const { reply } = await callTool("set_workflow_effort", { workflowId: "wf", effort: "minimal" }, () => ({ status: 400, payload: { error } }));
	assert.equal(reply.result.isError, true);
	assert.match(reply.result.content[0].text, /allowed: low, medium, high, xhigh, max/);
});

test("list_runners asks the hub for its runners and returns efforts[] unchanged", async () => {
	const tools = await listTools();
	assert.match(tools.find((t) => t.name === "list_runners").description, /efforts\[\]: the reasoning-effort levels it takes, in order; empty for cursor and free-code/);
	const runners = [
		{ id: "claude", installed: true, models: [], efforts: ["low", "medium", "high", "xhigh", "max"] },
		{ id: "copilot", installed: true, models: [], efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
		{ id: "cursor", installed: true, models: [], efforts: [] },
	];
	const { reply, captured } = await callTool("list_runners", {}, () => ({ payload: { runners, sandboxes: [] } }));
	assert.equal(captured[0].method, "GET");
	assert.equal(captured[0].url, "/api/runners?models=1");
	assert.deepEqual(JSON.parse(reply.result.content[0].text).runners, runners);
});

// --- the agent tools (contract B1, B4, B5) and recoveryRunner on create and clone ---------------

test("the agent tools are listed: each says what happens while work is in flight, the new conversation and the handoff, and that it is used only when asked", async () => {
	const tools = await listTools();
	for (const name of ["set_workflow_agent", "cancel_workflow_agent_change", "retry_step_with_agent", "set_recovery_agent"]) {
		assert.ok(tools.find((t) => t.name === name), `${name} is listed`);
	}
	const set = tools.find((t) => t.name === "set_workflow_agent");
	assert.deepEqual(set.inputSchema.required, ["workflowId", "runner"]);
	assert.deepEqual(set.inputSchema.properties.runner.enum, ["claude", "free-code", "cursor", "copilot", "codex"]);
	assert.match(set.description, /in flight|a step runs/);
	assert.match(set.description, /NEW conversation with a handoff/);
	assert.match(set.description, /Use it only when the operator asked/);

	const cancel = tools.find((t) => t.name === "cancel_workflow_agent_change");
	assert.deepEqual(cancel.inputSchema.required, ["workflowId"]);
	assert.match(cancel.description, /409 no_agent_change/);
	assert.match(cancel.description, /Use it only when the operator asked/);

	const retry = tools.find((t) => t.name === "retry_step_with_agent");
	assert.deepEqual(retry.inputSchema.required, ["workflowId", "stepId", "scope", "runner"]);
	assert.deepEqual(retry.inputSchema.properties.scope.enum, ["step", "workflow"]);
	assert.match(retry.description, /command step/);
	assert.match(retry.description, /handoff/);
	assert.match(retry.description, /Use it only when the operator asked/);

	const recovery = tools.find((t) => t.name === "set_recovery_agent");
	assert.deepEqual(recovery.inputSchema.required, ["workflowId", "recoveryRunner"]);
	assert.match(recovery.description, /null = the workflow's own agent/);
	assert.match(recovery.description, /Use it only when the operator asked/);
});

test("create_workflow and clone_workflow expose recoveryRunner, and forward it only when given", async () => {
	const tools = await listTools();
	assert.deepEqual(tools.find((t) => t.name === "create_workflow").inputSchema.properties.recoveryRunner.enum, ["claude", "free-code", "cursor", "copilot", "codex"]);
	assert.ok(tools.find((t) => t.name === "clone_workflow").inputSchema.properties.recoveryRunner, "the clone lists it too");

	const withAgent = await callTool("create_workflow", { name: "wf", runner: "claude", recoveryRunner: "codex", recoveryModel: "gpt-x" });
	assert.equal(withAgent.captured[0].method, "POST");
	assert.equal(withAgent.captured[0].url, "/api/workflows");
	assert.equal(withAgent.captured[0].body.recoveryRunner, "codex");
	const without = await callTool("create_workflow", { name: "wf", runner: "claude" });
	assert.ok(!("recoveryRunner" in without.captured[0].body), "omitted: the workflow's own agent");

	const own = await callTool("clone_workflow", { workflowId: "src", recoveryRunner: null });
	assert.equal(own.captured[0].url, "/api/workflows/src/clone");
	assert.equal(own.captured[0].body.recoveryRunner, "", "null is the clone's own agent (the route reads empty so)");
	const inherits = await callTool("clone_workflow", { workflowId: "src", name: "copy", runner: "claude", sandbox: "host" });
	assert.ok(!("recoveryRunner" in inherits.captured[0].body), "omitted: the source's agent is inherited");
	const copyWithAgent = await callTool("clone_workflow", { workflowId: "src", name: "copy", runner: "claude", sandbox: "host", recoveryRunner: "copilot" });
	assert.equal(copyWithAgent.captured[0].body.recoveryRunner, "copilot");
});

test("set_workflow_agent sends PATCH /api/workflows/:id/agent with the runner, the model and the effort; a null model or effort is the CLI default", async () => {
	const full = await callTool("set_workflow_agent", { workflowId: "wf 1", runner: "codex", model: "gpt-x", effort: "low" });
	assert.equal(full.captured[0].method, "PATCH");
	assert.equal(full.captured[0].url, "/api/workflows/wf%201/agent");
	assert.deepEqual(full.captured[0].body, { runner: "codex", model: "gpt-x", effort: "low" });
	assert.equal(full.reply.result.isError, undefined);

	const defaults = await callTool("set_workflow_agent", { workflowId: "wf", runner: "claude", model: null, effort: null });
	assert.deepEqual(defaults.captured[0].body, { runner: "claude", model: null, effort: null });

	const onlyRunner = await callTool("set_workflow_agent", { workflowId: "wf", runner: "cursor" });
	assert.deepEqual(onlyRunner.captured[0].body, { runner: "cursor" }, "the model and effort are not sent when not given");

	const recovery = await callTool("set_workflow_agent", { workflowId: "wf", runner: "codex", recoveryModel: null, recoveryEffort: "high" });
	assert.deepEqual(recovery.captured[0].body, { runner: "codex", recoveryModel: null, recoveryEffort: "high" });
});

test("cancel_workflow_agent_change sends DELETE /api/workflows/:id/agent and returns the hub's answer", async () => {
	const { reply, captured } = await callTool("cancel_workflow_agent_change", { workflowId: "wf 2" }, () => ({ payload: { workflow: { id: "wf 2", agentChange: null } } }));
	assert.equal(captured.length, 1);
	assert.equal(captured[0].method, "DELETE");
	assert.equal(captured[0].url, "/api/workflows/wf%202/agent");
	assert.equal(reply.result.isError, undefined);
	assert.deepEqual(JSON.parse(reply.result.content[0].text), { workflow: { id: "wf 2", agentChange: null } });
});

test("retry_step_with_agent sends POST /api/workflows/:id/steps/:stepId/retry-agent with the scope, the agent, the model and the effort", async () => {
	const step = await callTool("retry_step_with_agent", { workflowId: "wf", stepId: "s 1", scope: "step", runner: "codex", effort: "low" });
	assert.equal(step.captured[0].method, "POST");
	assert.equal(step.captured[0].url, "/api/workflows/wf/steps/s%201/retry-agent");
	assert.deepEqual(step.captured[0].body, { scope: "step", runner: "codex", model: null, effort: "low" });

	const workflow = await callTool("retry_step_with_agent", { workflowId: "wf", stepId: "s", scope: "workflow", runner: "claude", model: "m-1" });
	assert.deepEqual(workflow.captured[0].body, { scope: "workflow", runner: "claude", model: "m-1", effort: null });
});

test("set_recovery_agent sends PATCH /api/workflows/:id/recovery-agent; null is the workflow's own agent", async () => {
	const withAgent = await callTool("set_recovery_agent", { workflowId: "wf", recoveryRunner: "codex", recoveryModel: "gpt-x", recoveryEffort: "low" });
	assert.equal(withAgent.captured[0].method, "PATCH");
	assert.equal(withAgent.captured[0].url, "/api/workflows/wf/recovery-agent");
	assert.deepEqual(withAgent.captured[0].body, { recoveryRunner: "codex", recoveryModel: "gpt-x", recoveryEffort: "low" });

	const own = await callTool("set_recovery_agent", { workflowId: "wf", recoveryRunner: null });
	assert.deepEqual(own.captured[0].body, { recoveryRunner: null, recoveryModel: null, recoveryEffort: null });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-install-"));
process.env.TARGET_HOME = path.join(home, ".target");
process.env.AWB_HOME = path.join(home, ".awb");
process.env.AWB_DIR = path.resolve(import.meta.dirname, "../../../agent-webhook-bridge");
process.env.TARGET_REPORT_ENABLED = "false";
process.env.TARGET_SYNC_ENABLED = "false";
const { syncSkills, syncMcp } = await import("../../hub/agent-sync.ts");
const { loadConfig, saveConfig } = await import("../../hub/config.ts");
const { createServer } = await import("../../hub/server.ts");
const { refreshAvailableRunners } = await import("../../hub/awb.ts");
const cfg = loadConfig();
cfg.host = "127.0.0.1";
const server = createServer(cfg, () => {});
server.listen(0, cfg.host);
await once(server, "listening");
cfg.port = server.address().port;
saveConfig(cfg);
const options = { homeDir: home, cfg };
const sync = (fn, opts = {}) =>
	fn({ ...options, ...opts })
		.filter((a) => a.harness === "codex")
		.map((a) => a.action);
const env = { ...process.env, HOME: home, CODEX_HOME: path.join(home, ".codex") };
const cli = (...args) => execFileSync("codex", ["mcp", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
try {
	const saved = process.env.PATH;
	process.env.PATH = home;
	try {
		assert.deepEqual(sync(syncSkills), ["skipped"]);
		assert.deepEqual(sync(syncMcp), ["skipped"]);
	} finally {
		process.env.PATH = saved;
	}
	assert.deepEqual(sync(syncSkills), Array(3).fill("synced"));
	assert.deepEqual(sync(syncSkills), Array(3).fill("unchanged"));
	assert.deepEqual(sync(syncMcp), ["synced"]);
	assert.deepEqual(sync(syncMcp), ["unchanged"]);
	assert.ok(!fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8").includes(cfg.adminToken));
	const { transport } = JSON.parse(cli("get", "target", "--json"));
	await refreshAvailableRunners();
	const mcp = spawn(transport.command, transport.args, { env: { ...env, ...transport.env }, stdio: ["pipe", "pipe", "inherit"] });
	const call = {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "create_workflow", arguments: { name: "MCP Codex QA", runner: "codex", workdir: home } },
	};
	mcp.stdin.end(JSON.stringify(call) + "\n");
	let out = "";
	for await (const chunk of mcp.stdout) out += chunk;
	const reply = JSON.parse(out);
	assert.ok(!reply.error && !reply.result.isError);
	assert.match(out, /MCP Codex QA/);
	console.log("PASS authenticated MCP create_workflow");
	if (process.argv.includes("--live")) {
		// Per-process override only. The signed-in CLI keeps its usual account.
		const name = "qa_target";
		const flags = Object.entries({ command: transport.command, args: transport.args, env: transport.env }).flatMap(([k, v]) => [
			"-c",
			"mcp_servers." +
				name +
				"." +
				k +
				"=" +
				(k === "env"
					? "{" +
						Object.entries(v)
							.map(([key, val]) => key + "=" + JSON.stringify(val))
							.join(",") +
						"}"
					: JSON.stringify(v)),
		]);
		flags.push("-c", 'mcp_servers.qa_target.tools.create_workflow.approval_mode="approve"');
		const child = spawn(
			"codex",
			[
				"exec",
				"--skip-git-repo-check",
				"--json",
				...flags,
				"Use only the qa_target MCP create_workflow tool once to create an empty workflow named CodexCLIQA with runner codex, host sandbox, default permissions and no steps. Do not start it. Reply with its id.",
			],
			{ cwd: home, timeout: 90000, stdio: ["ignore", "pipe", "ignore"] },
		);
		let raw = "";
		for await (const chunk of child.stdout) raw += chunk;
		assert.match(raw, /mcp_tool_call/);
		const workflows = await (
			await fetch("http://127.0.0.1:" + cfg.port + "/api/workflows", { headers: { authorization: "Bearer " + cfg.adminToken } })
		).json();
		assert.ok(workflows.workflows.some((w) => w.name === "CodexCLIQA"));
		console.log("PASS real codex exec -> MCP -> Hub");
	}
	assert.deepEqual(sync(syncMcp, { remove: true }), ["removed"]);
	cli("add", "target", "--", "node", "custom.js");
	assert.deepEqual(sync(syncMcp), ["skipped"]);
	const skill = path.join(home, ".agents/skills/create-workflow/SKILL.md");
	fs.writeFileSync(skill, "custom");
	assert.ok(sync(syncSkills, { remove: true }).includes("skipped"));
	assert.equal(fs.readFileSync(skill, "utf8"), "custom");
	console.log("PASS absent, install, repeat, remove and preserve");
} finally {
	server.close();
}

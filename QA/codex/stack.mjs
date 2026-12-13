// Run with Node 24 and a signed-in Codex CLI. Uses real quota and temporary databases.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

import { createServer } from "node:net";

async function port() {
	const s = createServer();
	await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
	const n = s.address().port;
	s.close();
	return n;
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "target-live-"));
const repo = path.resolve(import.meta.dirname, "../..");
const bridge = path.resolve(repo, "../agent-webhook-bridge");
console.log(root);
const hubPort = await port(),
	brokerPort = await port();
Object.assign(process.env, {
	AWB_HOME: path.join(root, "awb"),
	AWB_DIR: bridge,
	TARGET_HOME: path.join(root, "target"),
	TARGET_SYNC_ENABLED: "false",
	TARGET_REPORT_ENABLED: "false",
});
for (const dir of [process.env.AWB_HOME, process.env.TARGET_HOME, path.join(root, "work")]) fs.mkdirSync(dir);
fs.writeFileSync(path.join(root, "awb/hooks.json"), JSON.stringify({ port: brokerPort, hooks: {}, host: "127.0.0.1" }));
fs.writeFileSync(path.join(root, "target/config.json"), JSON.stringify({ port: hubPort, host: "127.0.0.1" }));
const { loadConfig } = await import("../../hub/config.ts");
const cfg = loadConfig();
const { insertPipeline } = await import("../../hub/pipeline-store.ts");

const children = [];
function launch(cwd, entry, name, env = process.env) {
	const fd = fs.openSync(path.join(root, name + ".log"), "a");
	children.push(spawn(process.execPath, [entry], { cwd, env, stdio: ["ignore", fd, fd] }));
	fs.closeSync(fd);
}
async function request(route, body, method) {
	const res = await fetch("http://127.0.0.1:" + hubPort + "/api/" + route, {
		method: method ?? (body ? "POST" : "GET"),
		headers: { authorization: "Bearer " + cfg.adminToken, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = await res.json();
	if (!res.ok) throw Error(route + " " + res.status + " " + data.error);
	return data;
}
export { port, root, repo, bridge, launch, request, children, insertPipeline };

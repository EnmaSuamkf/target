/**
 * HTTP tests for GET/PUT /api/settings/quota (server.ts, contract row G4):
 * the operator gate (401 without a token or session), the defaults, valid
 * saves (either or both fields) that round-trip, 400 invalid_quota_settings
 * for bad values (nothing saved), and the owner-permission check the PUT
 * shares with pausing a workflow (execute or manage).
 *
 * Same throwaway-TARGET_HOME convention as the other route tests: nothing
 * here reads a quota, reaches a real account, CLI or the network. Tests share
 * one server and run in order.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-settings-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude-config");
process.env.CODEX_HOME = path.join(tmpHome, "codex-home");

const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { getQuotaSettings } = await import("./quota-gate.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");

const hubLog: string[] = [];
const cfg = loadConfig();
const server = createServer(cfg, (message) => {
	hubLog.push(message);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind a port");
const baseUrl = `http://127.0.0.1:${address.port}`;

test.after(() => {
	server.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

async function call(
	method: string,
	body?: unknown,
	auth: string | null = cfg.adminToken,
): Promise<{ status: number; json: any }> {
	const headers: Record<string, string> = {};
	if (auth !== null) headers.authorization = `Bearer ${auth}`;
	if (body !== undefined) headers["content-type"] = "application/json";
	const res = await fetch(`${baseUrl}/api/settings/quota`, {
		method,
		headers,
		body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await res.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { status: res.status, json };
}

test("401 login_required without a valid admin token or session (GET and PUT); nothing saved", async () => {
	for (const auth of [null, "not-the-admin-token"]) {
		const get = await call("GET", undefined, auth);
		assert.equal(get.status, 401);
		assert.deepEqual(get.json, { error: "login_required" });
		const put = await call("PUT", { enabled: false, thresholdPercent: 50 }, auth);
		assert.equal(put.status, 401);
		assert.deepEqual(put.json, { error: "login_required" });
	}
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
});

test("GET answers the defaults: {enabled: true, thresholdPercent: 90}", async () => {
	const res = await call("GET");
	assert.equal(res.status, 200);
	assert.deepEqual(res.json, { enabled: true, thresholdPercent: 90 });
});

test("PUT with both fields saves them, answers the saved settings, and GET reads them back", async () => {
	const put = await call("PUT", { enabled: false, thresholdPercent: 80 });
	assert.equal(put.status, 200);
	assert.deepEqual(put.json, { enabled: false, thresholdPercent: 80 });
	assert.deepEqual((await call("GET")).json, { enabled: false, thresholdPercent: 80 });
	assert.deepEqual(getQuotaSettings(), { enabled: false, thresholdPercent: 80 });
	assert.ok(hubLog.some((line) => line.includes("quota settings updated") && line.includes("off") && line.includes("80%")));
});

test("PUT with either field alone keeps the other", async () => {
	const threshold = await call("PUT", { thresholdPercent: 95.5 });
	assert.equal(threshold.status, 200);
	assert.deepEqual(threshold.json, { enabled: false, thresholdPercent: 95.5 });
	const enabled = await call("PUT", { enabled: true });
	assert.equal(enabled.status, 200);
	assert.deepEqual(enabled.json, { enabled: true, thresholdPercent: 95.5 });
	for (const edge of [1, 100]) {
		const res = await call("PUT", { thresholdPercent: edge });
		assert.equal(res.status, 200);
		assert.deepEqual(res.json, { enabled: true, thresholdPercent: edge });
	}
	assert.deepEqual((await call("GET")).json, { enabled: true, thresholdPercent: 100 });
});

test("PUT with a bad value is 400 invalid_quota_settings and saves nothing", async () => {
	const before = (await call("PUT", { enabled: true, thresholdPercent: 90 })).json;
	assert.deepEqual(before, { enabled: true, thresholdPercent: 90 });
	const bad: unknown[] = [
		{ thresholdPercent: 0 },
		{ thresholdPercent: 101 },
		{ thresholdPercent: "x" },
		{ thresholdPercent: "90" },
		{ thresholdPercent: null },
		{ thresholdPercent: -1 },
		{ enabled: "false" },
		{ enabled: 1 },
		{ enabled: null },
		{ enabled: false, thresholdPercent: 101 },
		{},
		{ something: "else" },
	];
	for (const body of bad) {
		const res = await call("PUT", body);
		assert.equal(res.status, 400, JSON.stringify(body));
		assert.deepEqual(res.json, { error: "invalid_quota_settings" }, JSON.stringify(body));
	}
	assert.deepEqual((await call("GET")).json, { enabled: true, thresholdPercent: 90 });
});

test("PUT with a body that is not JSON is 400 (nothing saved); other methods are 404", async () => {
	const res = await call("PUT", "not json");
	assert.equal(res.status, 400);
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	const post = await call("POST", { enabled: false });
	assert.equal(post.status, 404);
	const del = await call("DELETE");
	assert.equal(del.status, 404);
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
});

// The owner-permission check (a hub linked to a server, in "enforced" mode):
// the same ids as POST /api/workflows/:id/pause — execute or manage.

const ORIGIN = "https://server.example";

function linkAndGrant(permissions: string[]): void {
	deleteDeviceLink();
	beginDeviceLink({ origin: ORIGIN, deviceName: "quota-settings" });
	activateDeviceCredential({
		deviceId: "dev_quota_settings",
		deviceSecret: "secret",
		scopes: ["ingest:write", "sync:write"],
		credentialVersion: 1,
	});
	recordOwnerSnapshot({ id: "owner_quota_settings", permissions, granted: { groups: [] } }, "dev_quota_settings", ORIGIN);
}

test("PUT needs execute or manage like pause: 403 forbidden with neither, 200 with either", async () => {
	try {
		linkAndGrant(["client.read"]);
		const denied = await call("PUT", { thresholdPercent: 70 });
		assert.equal(denied.status, 403);
		assert.equal(denied.json.error, "forbidden");
		assert.equal(denied.json.permission, "client.workflows.execute");
		assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
		// GET stays a read: allowed with read-only permissions.
		assert.equal((await call("GET")).status, 200);

		linkAndGrant(["client.read", "client.workflows.execute"]);
		const execute = await call("PUT", { thresholdPercent: 70 });
		assert.equal(execute.status, 200);
		assert.deepEqual(execute.json, { enabled: true, thresholdPercent: 70 });

		linkAndGrant(["client.read", "client.workflows.manage"]);
		const manage = await call("PUT", { thresholdPercent: 90 });
		assert.equal(manage.status, 200);
		assert.deepEqual(manage.json, { enabled: true, thresholdPercent: 90 });
	} finally {
		deleteDeviceLink();
	}
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
});

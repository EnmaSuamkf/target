/**
 * HTTP tests for GET/PUT /api/settings/quota (server.ts, contract rows G4 and
 * K3): the operator gate (401 without a token or session), the defaults in
 * the K3 shape, valid saves (global and per harness, the K3 body and the old
 * `{ enabled, thresholdPercent }` body) that round-trip, 400
 * invalid_quota_settings with a message for bad values (nothing saved), the
 * settings surviving a hub restart, and the owner-permission check the PUT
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
const { closeDatabase } = await import("./db.ts");
const { getQuotaSettings } = await import("./quota-gate.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");

const hubLog: string[] = [];
const cfg = loadConfig();

async function startHub(): Promise<{ server: ReturnType<typeof createServer>; baseUrl: string }> {
	const hub = createServer(cfg, (message) => {
		hubLog.push(message);
	});
	await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
	const address = hub.address();
	if (!address || typeof address === "string") throw new Error("server did not bind a port");
	return { server: hub, baseUrl: `http://127.0.0.1:${address.port}` };
}

let { server, baseUrl } = await startHub();

test.after(() => {
	server.close();
	closeDatabase();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

type Harness = "claude" | "codex" | "copilot";
interface HarnessView {
	enabled: boolean | null;
	threshold: number | null;
	effectiveEnabled: boolean;
	effectiveThreshold: number;
	source: "override" | "inherit";
}

/** The K3 object: every harness inheriting the global values, then the given harnesses replaced. */
function k3(enabled: boolean, threshold: number, harnesses: Partial<Record<Harness, HarnessView>> = {}) {
	const inherit: HarnessView = { enabled: null, threshold: null, effectiveEnabled: enabled, effectiveThreshold: threshold, source: "inherit" };
	return {
		enabled,
		threshold,
		thresholdPercent: threshold,
		harnesses: { claude: { ...inherit }, codex: { ...inherit }, copilot: { ...inherit }, ...harnesses },
	};
}

const DEFAULTS = k3(true, 90);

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
		const k3Put = await call("PUT", { harnesses: { claude: { threshold: 50 } } }, auth);
		assert.equal(k3Put.status, 401);
	}
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	assert.deepEqual((await call("GET")).json, DEFAULTS);
});

test("GET answers the defaults in the K3 shape: global on / 90, every harness inheriting", async () => {
	const res = await call("GET");
	assert.equal(res.status, 200);
	assert.deepEqual(res.json, DEFAULTS);
	// The K3 names, exactly (thresholdPercent stays for the clients written before K3).
	assert.deepEqual(Object.keys(res.json), ["enabled", "threshold", "thresholdPercent", "harnesses"]);
	assert.deepEqual(Object.keys(res.json.harnesses), ["claude", "codex", "copilot"]);
	for (const harness of ["claude", "codex", "copilot"] as const) {
		assert.deepEqual(Object.keys(res.json.harnesses[harness]), ["enabled", "threshold", "effectiveEnabled", "effectiveThreshold", "source"]);
		assert.equal(res.json.harnesses[harness].effectiveThreshold, 90);
		assert.equal(res.json.harnesses[harness].source, "inherit");
	}
});

test("the old PUT body {enabled, thresholdPercent} saves both, answers the saved settings, and GET reads them back", async () => {
	const put = await call("PUT", { enabled: false, thresholdPercent: 80 });
	assert.equal(put.status, 200);
	assert.deepEqual(put.json, k3(false, 80));
	assert.deepEqual((await call("GET")).json, k3(false, 80));
	assert.deepEqual(getQuotaSettings(), { enabled: false, thresholdPercent: 80 });
	assert.ok(hubLog.some((line) => line.includes("quota settings updated") && line.includes("off") && line.includes("80%")));
	// The old client reads the fields it knows.
	assert.equal(put.json.enabled, false);
	assert.equal(put.json.thresholdPercent, 80);
});

test("PUT with either global field alone keeps the other; threshold and thresholdPercent are the same value; 1 and 100 accepted", async () => {
	const threshold = await call("PUT", { threshold: 95 });
	assert.equal(threshold.status, 200);
	assert.deepEqual(threshold.json, k3(false, 95));
	const enabled = await call("PUT", { enabled: true });
	assert.equal(enabled.status, 200);
	assert.deepEqual(enabled.json, k3(true, 95));
	for (const edge of [1, 100]) {
		const res = await call("PUT", { threshold: edge });
		assert.equal(res.status, 200);
		assert.deepEqual(res.json, k3(true, edge));
		const old = await call("PUT", { thresholdPercent: edge });
		assert.equal(old.status, 200);
		assert.deepEqual(old.json, k3(true, edge));
	}
	assert.deepEqual((await call("PUT", { threshold: 90, thresholdPercent: 90 })).json, k3(true, 90));
	assert.deepEqual((await call("GET")).json, DEFAULTS);
});

test("per-harness overrides: Claude 85, Codex inherits, Copilot off; null sets a field back to inherit", async () => {
	const claude = await call("PUT", { harnesses: { claude: { threshold: 85 } } });
	assert.equal(claude.status, 200);
	const copilot = await call("PUT", { harnesses: { copilot: { enabled: false } } });
	assert.equal(copilot.status, 200);
	const expected = k3(true, 90, {
		claude: { enabled: null, threshold: 85, effectiveEnabled: true, effectiveThreshold: 85, source: "override" },
		copilot: { enabled: false, threshold: null, effectiveEnabled: false, effectiveThreshold: 90, source: "override" },
	});
	assert.deepEqual(copilot.json, expected);
	assert.deepEqual((await call("GET")).json, expected);
	assert.equal(expected.harnesses.codex.source, "inherit");
	// The gate's global settings are untouched by an override.
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	assert.ok(hubLog.some((line) => line.includes("quota settings updated") && line.includes("claude 85%") && line.includes("copilot off")));

	// Global off: every harness off, every preference kept; on restores them.
	const off = await call("PUT", { enabled: false });
	assert.equal(off.status, 200);
	for (const harness of ["claude", "codex", "copilot"] as const) {
		assert.equal(off.json.harnesses[harness].effectiveEnabled, false, harness);
		assert.equal(off.json.harnesses[harness].enabled, expected.harnesses[harness].enabled, harness);
		assert.equal(off.json.harnesses[harness].threshold, expected.harnesses[harness].threshold, harness);
	}
	assert.deepEqual((await call("PUT", { enabled: true })).json, expected);

	// The GET object can be sent back as it is.
	const roundTrip = await call("PUT", expected);
	assert.equal(roundTrip.status, 200);
	assert.deepEqual(roundTrip.json, expected);

	const cleared = await call("PUT", { harnesses: { claude: { threshold: null }, copilot: { enabled: null } } });
	assert.equal(cleared.status, 200);
	assert.deepEqual(cleared.json, DEFAULTS);
});

test("PUT with a bad value is 400 invalid_quota_settings with a message, and saves nothing", async () => {
	const before = (await call("PUT", { enabled: true, threshold: 90, harnesses: { codex: { threshold: 70 } } })).json;
	assert.equal(before.harnesses.codex.effectiveThreshold, 70);
	const bad: Array<[unknown, RegExp]> = [
		[{ thresholdPercent: 0 }, /thresholdPercent must be an integer from 1 to 100/],
		[{ thresholdPercent: 101 }, /thresholdPercent must be an integer from 1 to 100/],
		[{ thresholdPercent: 90.5 }, /thresholdPercent must be an integer from 1 to 100/],
		[{ threshold: 0 }, /threshold must be an integer from 1 to 100/],
		[{ threshold: 101 }, /threshold must be an integer from 1 to 100/],
		[{ threshold: 90.5 }, /threshold must be an integer from 1 to 100/],
		[{ threshold: null }, /threshold must be an integer/],
		[{ thresholdPercent: "x" }, /thresholdPercent must be an integer/],
		[{ thresholdPercent: "90" }, /thresholdPercent must be an integer/],
		[{ thresholdPercent: null }, /thresholdPercent must be an integer/],
		[{ thresholdPercent: -1 }, /thresholdPercent must be an integer/],
		[{ threshold: 80, thresholdPercent: 85 }, /disagree/],
		[{ enabled: "false" }, /enabled must be true or false/],
		[{ enabled: 1 }, /enabled must be true or false/],
		[{ enabled: null }, /enabled must be true or false/],
		[{ enabled: false, thresholdPercent: 101 }, /thresholdPercent must be an integer/],
		[{ harnesses: { claude: { threshold: 0 } } }, /harnesses\.claude\.threshold must be an integer from 1 to 100, or null to inherit/],
		[{ harnesses: { claude: { threshold: 101 } } }, /harnesses\.claude\.threshold must be an integer from 1 to 100/],
		[{ harnesses: { codex: { threshold: 90.5 } } }, /harnesses\.codex\.threshold must be an integer from 1 to 100/],
		[{ harnesses: { copilot: { threshold: "85" } } }, /harnesses\.copilot\.threshold must be an integer/],
		[{ harnesses: { copilot: { enabled: "off" } } }, /harnesses\.copilot\.enabled must be true, false or null/],
		[{ harnesses: { cursor: { threshold: 80 } } }, /unknown harness "cursor".*claude, codex or copilot/],
		[{ enabled: false, harnesses: { claude: { threshold: 85 }, gemini: { enabled: false } } }, /unknown harness "gemini"/],
		[{ harnesses: { claude: { thresholdPercent: 85 } } }, /harnesses\.claude has an unknown field "thresholdPercent"/],
		[{ harnesses: { claude: 85 } }, /harnesses\.claude must be an object/],
		[{ harnesses: [] }, /harnesses must be an object keyed by claude, codex or copilot/],
		[{ harnesses: null }, /harnesses must be an object/],
		[{}, /give at least one of enabled, threshold/],
		[{ something: "else" }, /give at least one of enabled, threshold/],
	];
	for (const [body, message] of bad) {
		const res = await call("PUT", body);
		assert.equal(res.status, 400, JSON.stringify(body));
		assert.equal(res.json.error, "invalid_quota_settings", JSON.stringify(body));
		assert.match(res.json.message, message, JSON.stringify(body));
		assert.deepEqual(Object.keys(res.json), ["error", "message"]);
	}
	assert.deepEqual((await call("GET")).json, before);
	assert.deepEqual((await call("PUT", { harnesses: { codex: { threshold: null } } })).json, DEFAULTS);
});

test("PUT with a body that is not JSON is 400 (nothing saved); other methods are 404", async () => {
	const res = await call("PUT", "not json");
	assert.equal(res.status, 400);
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	const post = await call("POST", { enabled: false });
	assert.equal(post.status, 404);
	const del = await call("DELETE");
	assert.equal(del.status, 404);
	assert.deepEqual((await call("GET")).json, DEFAULTS);
});

test("the global and per-harness settings persist across a hub restart", async () => {
	const saved = await call("PUT", { enabled: false, threshold: 88, harnesses: { claude: { threshold: 85 }, copilot: { enabled: false } } });
	assert.equal(saved.status, 200);
	server.close();
	closeDatabase();
	({ server, baseUrl } = await startHub());
	const after = await call("GET");
	assert.equal(after.status, 200);
	assert.deepEqual(after.json, saved.json);
	assert.deepEqual(
		after.json,
		k3(false, 88, {
			claude: { enabled: null, threshold: 85, effectiveEnabled: false, effectiveThreshold: 85, source: "override" },
			copilot: { enabled: false, threshold: null, effectiveEnabled: false, effectiveThreshold: 88, source: "override" },
		}),
	);
	const restored = await call("PUT", { enabled: true, threshold: 90, harnesses: { claude: { threshold: null }, copilot: { enabled: null } } });
	assert.deepEqual(restored.json, DEFAULTS);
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
		const deniedHarness = await call("PUT", { harnesses: { claude: { enabled: false } } });
		assert.equal(deniedHarness.status, 403);
		assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
		// GET stays a read: allowed with read-only permissions.
		assert.equal((await call("GET")).status, 200);

		linkAndGrant(["client.read", "client.workflows.execute"]);
		const execute = await call("PUT", { thresholdPercent: 70 });
		assert.equal(execute.status, 200);
		assert.deepEqual(execute.json, k3(true, 70));
		const harness = await call("PUT", { harnesses: { codex: { threshold: 60 } } });
		assert.equal(harness.status, 200);
		assert.equal(harness.json.harnesses.codex.effectiveThreshold, 60);

		linkAndGrant(["client.read", "client.workflows.manage"]);
		const manage = await call("PUT", { thresholdPercent: 90, harnesses: { codex: { threshold: null } } });
		assert.equal(manage.status, 200);
		assert.deepEqual(manage.json, DEFAULTS);
	} finally {
		deleteDeviceLink();
	}
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	assert.deepEqual((await call("GET")).json, DEFAULTS);
});

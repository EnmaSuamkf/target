/**
 * HTTP tests for the memory routes (server.ts, /api/memory): shapes, statuses,
 * the auth gate and the `client.memory.edit` permission.
 *
 * Same throwaway-TARGET_HOME convention as pipelines-routes.test.ts: the hub
 * home is a temp dir set before any hub module loads, so the real ~/.target is
 * never read or written. Tests share one server and run in order.
 */
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-memory-routes-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;

const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { ensureMemory, memoryDir } = await import("./memory.ts");
const { repoRoot } = await import("./repo-paths.ts");
const { activateDeviceCredential, beginDeviceLink, deleteDeviceLink } = await import("./device-link.ts");
const { recordOwnerSnapshot } = await import("./owner-permissions.ts");

const cfg = loadConfig();
ensureMemory();
const server = createServer(cfg, () => {});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind a port");
const baseUrl = `http://127.0.0.1:${address.port}`;

test.after(() => {
	deleteDeviceLink();
	server.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

const SEED = fs.readFileSync(path.join(repoRoot(), "memory", "workflows.md"), "utf8");
const SEED_VERSION = crypto.createHash("sha256").update(SEED, "utf8").digest("hex").slice(0, 16);

async function call(method: string, route: string, body?: unknown, auth = true): Promise<{ status: number; json: any; text: string }> {
	const headers: Record<string, string> = {};
	if (body !== undefined) headers["content-type"] = "application/json";
	if (auth) headers.authorization = `Bearer ${cfg.adminToken}`;
	const res = await fetch(`${baseUrl}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await res.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { status: res.status, json, text };
}

async function version(): Promise<string> {
	return (await call("GET", "/api/memory/workflows")).json.version;
}

function approved(baseVersion: string, ops: unknown[], extra: Record<string, unknown> = {}) {
	return { baseVersion, reason: "route test", source: "build-workflow", operatorApproved: true, ops, ...extra };
}

function linkWith(permissions: string[]): void {
	deleteDeviceLink();
	beginDeviceLink({ origin: "https://server.example", deviceName: "memory-routes" });
	activateDeviceCredential({ deviceId: "dev_memory", deviceSecret: "secret", scopes: ["ingest:write", "sync:write"], credentialVersion: 1 });
	recordOwnerSnapshot({ id: "owner_memory", permissions, granted: { groups: [] } }, "dev_memory", "https://server.example");
}

test("the hub home is a temp dir, never the real ~/.target", () => {
	assert.ok(memoryDir().startsWith(tmpHome));
});

test("no Authorization header is a 401 on every memory route", async () => {
	for (const [method, route, body] of [
		["GET", "/api/memory", undefined],
		["GET", "/api/memory/workflows", undefined],
		["GET", "/api/memory/workflows/history", undefined],
		["PATCH", "/api/memory/workflows", approved(SEED_VERSION, [{ action: "append", section: "Lessons", text: "- x" }])],
		["PUT", "/api/memory/workflows", { baseVersion: SEED_VERSION, content: SEED, reason: "r" }],
		["POST", "/api/memory/workflows/history/2026-01-01T00-00-00.000Z-ui/restore", { baseVersion: SEED_VERSION, reason: "r" }],
	] as const) {
		const res = await call(method, route, body, false);
		assert.equal(res.status, 401, `${method} ${route}`);
	}
	assert.equal(await version(), SEED_VERSION);
});

test("GET /api/memory lists workflows with bytes, updatedAt and a 16-hex version", async () => {
	const res = await call("GET", "/api/memory");
	assert.equal(res.status, 200, res.text);
	assert.equal(res.json.files.length, 1);
	const [file] = res.json.files;
	assert.equal(file.name, "workflows");
	assert.equal(file.bytes, Buffer.byteLength(SEED));
	assert.equal(file.version, SEED_VERSION);
	assert.match(file.version, /^[0-9a-f]{16}$/);
	assert.ok(!Number.isNaN(Date.parse(file.updatedAt)));
});

test("GET /api/memory/workflows returns name, version, bytes, content and six level-2 sections; ?section returns one", async () => {
	const res = await call("GET", "/api/memory/workflows");
	assert.equal(res.status, 200);
	assert.deepEqual(Object.keys(res.json).sort(), ["bytes", "content", "name", "sections", "version"]);
	assert.equal(res.json.content, SEED);
	assert.deepEqual(
		res.json.sections.map((s: { heading: string; level: number }) => [s.heading, s.level]),
		[
			["Hard rules", 2],
			["Agent settings", 2],
			["Roles → templates and pipelines", 2],
			["When a pipeline or template is missing", 2],
			["Lessons", 2],
			["Projects", 2],
		],
	);
	assert.match(res.json.sections[0].text, /`run-command`/);

	const one = await call("GET", `/api/memory/workflows?section=${encodeURIComponent("Agent settings")}`);
	assert.equal(one.status, 200);
	assert.equal(one.json.sections.length, 1);
	assert.equal(one.json.sections[0].heading, "Agent settings");
	assert.doesNotMatch(one.json.content, /Hard rules/);
	assert.equal(one.json.version, SEED_VERSION);

	const absent = await call("GET", "/api/memory/workflows?section=Nope");
	assert.equal(absent.status, 404);
	assert.equal(absent.json.error, "unknown_section");
});

test("names: a valid absent one is 404; invalid ones are 400 and nothing outside memory/ is read", async () => {
	const missing = await call("GET", "/api/memory/qa-missing");
	assert.equal(missing.status, 404);
	assert.equal(missing.json.error, "unknown_memory");
	for (const name of ["..%2Fconfig", "Workflows", "a".repeat(41), "config.json", "%2E%2E%2Fconfig.json"]) {
		const res = await call("GET", `/api/memory/${name}`);
		assert.equal(res.status, 400, name);
		assert.equal(res.json.error, "invalid_name", name);
		assert.doesNotMatch(res.text, new RegExp(cfg.adminToken), "no config content leaks");
		const hist = await call("GET", `/api/memory/${name}/history`);
		assert.equal(hist.status, 400, `${name}/history`);
	}
	const patch = await call("PATCH", "/api/memory/Workflows", approved(SEED_VERSION, [{ action: "append", section: "Lessons", text: "- x" }]));
	assert.equal(patch.status, 400);
	const badId = await call("GET", "/api/memory/workflows/history/..%2F..%2Fconfig");
	assert.equal(badId.status, 400);
	assert.equal(badId.json.error, "invalid_history_id");
});

test("PATCH append, replace and remove each return a new version; the last one is the seed's again", async () => {
	const appended = await call("PATCH", "/api/memory/workflows", approved(SEED_VERSION, [{ action: "append", section: "Agent settings", text: "- QA-rule one (2026-12-13; why: test)" }]));
	assert.equal(appended.status, 200, appended.text);
	assert.notEqual(appended.json.version, SEED_VERSION);
	assert.match(appended.json.historyId, /-build-workflow$/);
	assert.match((await call("GET", "/api/memory/workflows?section=Agent%20settings")).json.content, /QA-rule one/);

	const replaced = await call(
		"PATCH",
		"/api/memory/workflows",
		approved(appended.json.version, [{ action: "replace", section: "Agent settings", find: "- QA-rule one (2026-12-13; why: test)", text: "- QA-rule two (2026-12-13; why: test)" }]),
	);
	assert.equal(replaced.status, 200, replaced.text);
	assert.notEqual(replaced.json.version, appended.json.version);

	const sub = await call("PATCH", "/api/memory/workflows", approved(replaced.json.version, [{ action: "append", section: "Projects / QA-project", text: "- QA-project line" }]));
	assert.equal(sub.status, 200, sub.text);
	assert.match(sub.json.content, /### QA-project/);

	const removed = await call(
		"PATCH",
		"/api/memory/workflows",
		approved(sub.json.version, [
			{ action: "remove", section: "Agent settings", find: "- QA-rule two (2026-12-13; why: test)" },
			{ action: "remove", section: "Projects / QA-project", find: "- QA-project line" },
		]),
	);
	assert.equal(removed.status, 200, removed.text);
	assert.equal(removed.json.version, SEED_VERSION);
	assert.doesNotMatch(removed.json.content, /QA-/);
});

test("refusals write nothing: 409 stale, 400 bad op with its index, 400 fixed heading, 400 unapproved skill source, 413 too large", async () => {
	const before = await version();
	const historyBefore = (await call("GET", "/api/memory/workflows/history")).json.length;

	const stale = await call("PATCH", "/api/memory/workflows", approved("0000000000000000", [{ action: "append", section: "Lessons", text: "- x" }]));
	assert.equal(stale.status, 409);
	assert.equal(stale.json.version, before);
	assert.equal(typeof stale.json.error, "string");

	const badOp = await call(
		"PATCH",
		"/api/memory/workflows",
		approved(before, [
			{ action: "append", section: "Lessons", text: "- QA-good" },
			{ action: "remove", section: "Lessons", find: "- QA-absent" },
		]),
	);
	assert.equal(badOp.status, 400);
	assert.equal(badOp.json.op, 1);
	assert.match(badOp.json.message, /^op 1 /);

	const heading = await call("PATCH", "/api/memory/workflows", approved(before, [{ action: "remove", section: "Lessons", find: "## Lessons" }]));
	assert.equal(heading.status, 400);
	const putHeading = await call("PUT", "/api/memory/workflows", { baseVersion: before, content: SEED.replace("## Lessons\n", ""), reason: "r" });
	assert.equal(putHeading.status, 400);
	assert.equal(putHeading.json.error, "fixed_heading_missing");
	assert.match(putHeading.json.message, /## Lessons/);

	const unapproved = await call("PATCH", "/api/memory/workflows", { ...approved(before, [{ action: "append", section: "Lessons", text: "- x" }]), source: "create-workflow", operatorApproved: undefined });
	assert.equal(unapproved.status, 400);
	assert.equal(unapproved.json.error, "operator_approval_required");

	const huge = SEED.replace("## Projects", `- ${"z".repeat(25 * 1024)}\n\n## Projects`);
	const tooLarge = await call("PUT", "/api/memory/workflows", { baseVersion: before, content: huge, reason: "r" });
	assert.equal(tooLarge.status, 413);
	assert.equal(tooLarge.json.error, "memory_too_large");

	const wrongType = await fetch(`${baseUrl}/api/memory/workflows`, {
		method: "PUT",
		headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "text/plain" },
		body: JSON.stringify({ baseVersion: before, content: SEED, reason: "r" }),
	});
	assert.equal(wrongType.status, 415);

	assert.equal(await version(), before, "nothing was written");
	assert.equal((await call("GET", "/api/memory/workflows/history")).json.length, historyBefore, "no history entry either");
});

test("PUT between 20 and 24 KiB is saved and GET carries the warning; a PUT of the seed brings it back", async () => {
	const before = await version();
	const big = SEED.replace("## Projects", `- ${"z".repeat(21 * 1024 - Buffer.byteLength(SEED))}\n\n## Projects`);
	const saved = await call("PUT", "/api/memory/workflows", { baseVersion: before, content: big, reason: "size" });
	assert.equal(saved.status, 200, saved.text);
	assert.match(saved.json.warning, /20 KiB/);
	const read = await call("GET", "/api/memory/workflows");
	assert.match(read.json.warning, /24 KiB/);
	const back = await call("PUT", "/api/memory/workflows", { baseVersion: saved.json.version, content: SEED, reason: "back to the seed" });
	assert.equal(back.status, 200);
	assert.equal(back.json.version, SEED_VERSION);
	assert.equal(back.json.warning, undefined);
});

test("history: newest first with id, at, source, reason, version; an entry returns its content; restore adds its own entry", async () => {
	const list = await call("GET", "/api/memory/workflows/history");
	assert.equal(list.status, 200);
	assert.ok(Array.isArray(list.json));
	const [newest, previous] = list.json;
	assert.deepEqual(Object.keys(newest).sort(), ["at", "id", "reason", "source", "version"]);
	assert.equal(newest.source, "ui");
	assert.equal(newest.reason, "back to the seed");
	assert.ok(Date.parse(newest.at) > Date.parse(previous.at));

	const entry = await call("GET", `/api/memory/workflows/history/${newest.id}`);
	assert.equal(entry.status, 200);
	assert.match(entry.json.content, /zzzz/, "the entry holds the text the write replaced");
	assert.equal(entry.json.version, newest.version);

	const staleRestore = await call("POST", `/api/memory/workflows/history/${newest.id}/restore`, { baseVersion: "0000000000000000", reason: "r" });
	assert.equal(staleRestore.status, 409);
	assert.equal(staleRestore.json.version, SEED_VERSION);

	const restored = await call("POST", `/api/memory/workflows/history/${newest.id}/restore`, { baseVersion: SEED_VERSION, reason: "restore test" });
	assert.equal(restored.status, 200, restored.text);
	assert.equal(restored.json.version, newest.version);
	const after = await call("GET", "/api/memory/workflows/history");
	assert.equal(after.json.length, list.json.length + 1);
	assert.equal(after.json[0].source, "restore");
	assert.equal(after.json[0].reason, "restore test");

	const unknown = await call("GET", "/api/memory/workflows/history/2026-01-01T00-00-00.000Z-ui");
	assert.equal(unknown.status, 404);

	const back = await call("PUT", "/api/memory/workflows", { baseVersion: restored.json.version, content: SEED, reason: "back to the seed" });
	assert.equal(back.json.version, SEED_VERSION);
});

test("PATCH, PUT and restore need client.memory.edit on a linked hub; reads stay open", async () => {
	const entryId = (await call("GET", "/api/memory/workflows/history")).json[0].id;
	linkWith(["client.read", "client.pipelines.edit", "client.workflows.manage"]);
	try {
		const writes = [
			await call("PATCH", "/api/memory/workflows", approved(SEED_VERSION, [{ action: "append", section: "Lessons", text: "- QA-perm" }])),
			await call("PUT", "/api/memory/workflows", { baseVersion: SEED_VERSION, content: SEED, reason: "r" }),
			await call("POST", `/api/memory/workflows/history/${entryId}/restore`, { baseVersion: SEED_VERSION, reason: "r" }),
		];
		for (const res of writes) {
			assert.equal(res.status, 403, res.text);
			assert.equal(res.json.permission, "client.memory.edit");
		}
		for (const route of ["/api/memory", "/api/memory/workflows", "/api/memory/workflows/history", `/api/memory/workflows/history/${entryId}`]) {
			assert.equal((await call("GET", route)).status, 200, route);
		}
		assert.equal(await version(), SEED_VERSION);

		linkWith(["client.memory.edit"]);
		const allowed = await call("PATCH", "/api/memory/workflows", approved(SEED_VERSION, [{ action: "append", section: "Lessons", text: "- QA-perm" }]));
		assert.equal(allowed.status, 200, allowed.text);
		const undo = await call("PATCH", "/api/memory/workflows", approved(allowed.json.version, [{ action: "remove", section: "Lessons", find: "- QA-perm" }]));
		assert.equal(undo.json.version, SEED_VERSION);
	} finally {
		deleteDeviceLink();
	}
});

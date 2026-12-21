/**
 * HTTP tests for the quota routes (server.ts): GET /api/quota and
 * GET /api/quota/:runner — the auth gate, shape and order, one runner, the
 * unsupported-runner 404, ?refresh=1 deduplication, provider failures as 200
 * readings, and no credential material in any response body or log line.
 *
 * Same throwaway-TARGET_HOME convention as the other route tests. The real
 * providers are replaced by fakes before any request, so no test reaches a
 * real account, CLI or the network. Tests share one server and run in order.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-routes-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude-config");
process.env.CODEX_HOME = path.join(tmpHome, "codex-home");
process.env.COPILOT_HOME = path.join(tmpHome, "copilot-home");

const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { QuotaFailure, _quotaImpl, quotaAccountKey } = await import("./quota.ts");
const { copilotQuotaProvider } = await import("./quota-copilot.ts");
const COPILOT_FIXTURE = JSON.parse(fs.readFileSync(new URL("./fixtures/quota/copilot-get-quota.json", import.meta.url), "utf8")) as Record<string, any>;
type QuotaProvider = import("./quota.ts").QuotaProvider;
type QuotaRunner = import("./quota.ts").QuotaRunner;

// Fake credential material: must never appear in a response body or a log line.
const FAKE_TOKEN = "sk-ant-oat01-FAKE-ROUTE-TOKEN-0001";
const FAKE_REFRESH = "FAKE-ROUTE-REFRESH-0002";
const FAKE_EMAIL = "fake-route-user@example.invalid";
const FAKE_ACCOUNT_ID = "FAKE-ROUTE-ACCOUNT-ID-0003";
const FAKE_RAW = "FAKE-RAW-PROVIDER-OUTPUT-0004";
const FAKE_PATH = path.join(tmpHome, "claude-config", ".credentials.json");
const SECRETS = [FAKE_TOKEN, FAKE_REFRESH, FAKE_EMAIL, FAKE_ACCOUNT_ID, FAKE_RAW, FAKE_PATH, ".credentials.json", "auth.json"];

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

// ---------------------------------------------------------------------------
// Fake providers

interface Fake {
	provider: QuotaProvider;
	accountId: string | null;
	usedPercent: number;
	fail: unknown;
	identifyThrows: unknown;
	gate: Promise<void> | null;
	identifies: number;
	calls: number;
}

const RESET = "2026-12-20T10:00:00.000Z";
const SOURCES = { claude: "claude-oauth-usage", codex: "codex-app-server", copilot: "copilot-account-quota" } as const;

function fakeProvider(runner: QuotaRunner): Fake {
	const fake: Fake = {
		accountId: FAKE_ACCOUNT_ID,
		usedPercent: runner === "claude" ? 90.4 : 42,
		fail: null,
		identifyThrows: undefined,
		gate: null,
		identifies: 0,
		calls: 0,
		provider: {
			runner,
			source: SOURCES[runner],
			identify() {
				fake.identifies++;
				if (fake.identifyThrows !== undefined) throw fake.identifyThrows;
				return { accountId: fake.accountId, plan: "max", credential: { accessToken: FAKE_TOKEN, refreshToken: FAKE_REFRESH, email: FAKE_EMAIL, path: FAKE_PATH } };
			},
			async fetchRaw() {
				fake.calls++;
				if (fake.gate) await fake.gate;
				if (fake.fail !== null) throw fake.fail;
				// A provider-shaped answer that also carries identifiers and raw text the core must drop.
				return {
					email: FAKE_EMAIL,
					account_id: FAKE_ACCOUNT_ID,
					raw: FAKE_RAW,
					windows: [
						{ kind: "five_hour", scope: null, usedPercent: fake.usedPercent, resetsAt: RESET, windowMinutes: 300, note: FAKE_RAW },
						{ kind: "weekly", scope: null, usedPercent: 10, resetsAt: RESET, windowMinutes: 10080 },
					],
				};
			},
			parse(raw) {
				const answer = raw as { windows: unknown[] };
				return { windows: answer.windows as never, plan: "max" };
			},
		},
	};
	return fake;
}

let claude: Fake;
let codex: Fake;
let copilot: Fake;
/** Copilot's answer in the CLI's own shape: it goes through the real parse. */
let copilotAnswer: Record<string, any>;
const quotaLog: string[] = [];
const bodies: string[] = [];

beforeEach(() => {
	_quotaImpl.reset();
	claude = fakeProvider("claude");
	codex = fakeProvider("codex");
	copilot = fakeProvider("copilot");
	copilotAnswer = structuredClone(COPILOT_FIXTURE);
	const fetchFake = copilot.provider.fetchRaw;
	copilot.provider.fetchRaw = async (identity, signal) => {
		await fetchFake(identity, signal);
		return { ...copilotAnswer, email: FAKE_EMAIL, login: FAKE_ACCOUNT_ID, token: FAKE_TOKEN, raw: FAKE_RAW };
	};
	copilot.provider.parse = copilotQuotaProvider.parse;
	_quotaImpl.providers.claude = claude.provider;
	_quotaImpl.providers.codex = codex.provider;
	_quotaImpl.providers.copilot = copilot.provider;
	_quotaImpl.log = (line) => {
		quotaLog.push(line);
	};
});

async function get(route: string, auth: string | null = cfg.adminToken): Promise<{ status: number; json: any; text: string }> {
	const headers: Record<string, string> = {};
	if (auth !== null) headers.authorization = `Bearer ${auth}`;
	const res = await fetch(`${baseUrl}${route}`, { headers });
	const text = await res.text();
	bodies.push(text);
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { status: res.status, json, text };
}

const READING_KEYS = ["runner", "accountKey", "plan", "status", "reason", "source", "fetchedAt", "ageSeconds", "windows"];
const WINDOW_KEYS = ["kind", "scope", "usedPercent", "resetsAt", "windowMinutes"];

function assertReadingShape(reading: any, runner: QuotaRunner): void {
	// Only a Copilot reading has an entitlement: the other two keep exactly the Q1 fields.
	assert.deepEqual(Object.keys(reading), runner === "copilot" ? [...READING_KEYS, "entitlement"] : READING_KEYS);
	if (runner === "copilot") assert.ok(["limited", "unlimited", "unknown"].includes(reading.entitlement));
	assert.equal(reading.runner, runner);
	assert.ok(reading.accountKey === null || /^[0-9a-f]{16,}$/.test(reading.accountKey));
	assert.ok(reading.plan === null || typeof reading.plan === "string");
	assert.ok(["ok", "stale", "unavailable"].includes(reading.status));
	assert.ok(reading.reason === null || typeof reading.reason === "string");
	assert.ok([...Object.values(SOURCES), "simulated"].includes(reading.source));
	assert.ok(reading.fetchedAt === null || !Number.isNaN(Date.parse(reading.fetchedAt)));
	assert.ok(reading.ageSeconds === null || (typeof reading.ageSeconds === "number" && reading.ageSeconds >= 0));
	assert.ok(Array.isArray(reading.windows));
	for (const window of reading.windows) assert.deepEqual(Object.keys(window), WINDOW_KEYS);
}

function assertNoSecrets(text: string): void {
	for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

/** Waits until `predicate` holds (polling the event loop), failing after ~2 s. */
async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
	assert.ok(predicate(), "condition not reached");
}

// ---------------------------------------------------------------------------

test("401 without a valid admin token or session, before any provider is asked", async () => {
	for (const route of ["/api/quota", "/api/quota/claude", "/api/quota/codex?refresh=1", "/api/quota/copilot", "/api/quota/cursor"]) {
		for (const auth of [null, "not-the-admin-token"]) {
			const res = await get(route, auth);
			assert.equal(res.status, 401, `${route} with ${auth ?? "no token"}`);
			assert.deepEqual(res.json, { error: "login_required" });
		}
	}
	assert.equal([claude, codex, copilot].reduce((sum, fake) => sum + fake.identifies + fake.calls, 0), 0);
});

test("GET /api/quota: 200 {readings: [claude, codex, copilot]} with every Q1 field", async () => {
	const res = await get("/api/quota");
	assert.equal(res.status, 200);
	assert.equal(res.json !== null && typeof res.json === "object", true);
	assert.deepEqual(Object.keys(res.json), ["readings"]);
	assert.equal(res.json.readings.length, 3);
	assert.deepEqual(
		res.json.readings.map((r: any) => r.runner),
		["claude", "codex", "copilot"],
	);
	assertReadingShape(res.json.readings[0], "claude");
	assertReadingShape(res.json.readings[1], "codex");
	assertReadingShape(res.json.readings[2], "copilot");
	const [claudeReading, codexReading, copilotReading] = res.json.readings;
	assert.equal(claudeReading.status, "ok");
	assert.equal(claudeReading.source, "claude-oauth-usage");
	assert.equal(claudeReading.accountKey, quotaAccountKey("claude", FAKE_ACCOUNT_ID));
	assert.equal(claudeReading.windows[0].usedPercent, 90.4);
	assert.equal(codexReading.accountKey, quotaAccountKey("codex", FAKE_ACCOUNT_ID));
	assert.equal(codexReading.windows[0].usedPercent, 42);
	assert.deepEqual(codexReading.windows[0], { kind: "five_hour", scope: null, usedPercent: 42, resetsAt: RESET, windowMinutes: 300 });
	assert.equal(copilotReading.accountKey, quotaAccountKey("copilot", FAKE_ACCOUNT_ID));
	assert.equal(copilotReading.entitlement, "limited");
	assertNoSecrets(res.text);
});

test("GET /api/quota/copilot: the K1 fields for a limited, an unlimited and an unknown entitlement", async () => {
	copilotAnswer.quotaSnapshots.premium_interactions.remainingPercentage = 5;
	const limited = await get("/api/quota/copilot");
	assert.equal(limited.status, 200);
	assertReadingShape(limited.json, "copilot");
	assert.deepEqual(
		[limited.json.runner, limited.json.status, limited.json.reason, limited.json.source, limited.json.entitlement],
		["copilot", "ok", null, "copilot-account-quota", "limited"],
	);
	assert.match(limited.json.accountKey, /^[0-9a-f]{32}$/);
	assert.ok(!Number.isNaN(Date.parse(limited.json.fetchedAt)));
	assert.equal(typeof limited.json.ageSeconds, "number");
	assert.deepEqual(limited.json.windows, [
		{ kind: "premium_requests", scope: null, usedPercent: 95, resetsAt: "2027-01-01T00:00:00.000Z", windowMinutes: null },
	]);
	assertNoSecrets(limited.text);

	copilotAnswer.quotaSnapshots.premium_interactions = { ...copilotAnswer.quotaSnapshots.premium_interactions, isUnlimitedEntitlement: true, entitlementRequests: -1 };
	const unlimited = await get("/api/quota/copilot?refresh=1");
	assertReadingShape(unlimited.json, "copilot");
	assert.deepEqual([unlimited.json.status, unlimited.json.entitlement, unlimited.json.windows], ["ok", "unlimited", []]);

	delete copilotAnswer.quotaSnapshots.premium_interactions;
	const unknown = await get("/api/quota/copilot?refresh=1");
	assertReadingShape(unknown.json, "copilot");
	assert.deepEqual([unknown.json.status, unknown.json.entitlement, unknown.json.windows], ["ok", "unknown", []]);
	for (const res of [unlimited, unknown]) assert.ok(!res.text.includes("usedPercent"), "no usage is shown, not even 0");
	assert.equal(claude.calls + codex.calls, 0, "only Copilot was asked");
});

test("GET /api/quota/:runner: one reading for each runner", async () => {
	for (const runner of ["claude", "codex", "copilot"] as const) {
		const res = await get(`/api/quota/${runner}`);
		assert.equal(res.status, 200);
		assertReadingShape(res.json, runner);
		assert.equal(res.json.status, "ok");
		assertNoSecrets(res.text);
	}
	assert.equal(claude.calls, 1);
	assert.equal(codex.calls, 1);
	assert.equal(copilot.calls, 1);
});

test("404 quota_unsupported_runner for cursor, free-code and unknown names", async () => {
	for (const runner of ["cursor", "free-code", "nope", "Claude", "codex%20"]) {
		const res = await get(`/api/quota/${runner}`);
		assert.equal(res.status, 404, runner);
		assert.deepEqual(res.json, { error: "quota_unsupported_runner" });
	}
	for (const runner of ["cursor", "nope"]) {
		const res = await get(`/api/quota/${runner}?refresh=1`);
		assert.equal(res.status, 404);
		assert.deepEqual(res.json, { error: "quota_unsupported_runner" });
	}
	assert.equal(claude.identifies + codex.identifies + copilot.identifies, 0, "no provider asked for an unsupported runner");
	// A deeper path is not a quota route at all.
	assert.equal((await get("/api/quota/codex/extra")).status, 404);
});

test("?refresh=1 bypasses the TTL but concurrent refreshes share one provider call per account", async () => {
	let release!: () => void;
	codex.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const pending = Array.from({ length: 10 }, () => get("/api/quota/codex?refresh=1"));
	try {
		await until(() => codex.identifies === 10);
	} finally {
		release();
	}
	assert.equal(codex.calls, 1, "one provider call while the 10 requests waited");
	const results = await Promise.all(pending);
	assert.ok(results.every((r) => r.status === 200 && r.json.status === "ok"));
	assert.equal(new Set(results.map((r) => r.json.fetchedAt)).size, 1, "all ten got the same reading");
	assert.equal(codex.calls, 1);
	codex.gate = null;

	const cached = await get("/api/quota/codex");
	assert.equal(cached.json.fetchedAt, results[0].json.fetchedAt, "a plain GET within the TTL is the cached reading");
	assert.equal(codex.calls, 1);
	await get("/api/quota/codex?refresh=1");
	assert.equal(codex.calls, 2, "refresh=1 asks the provider again");

	// The list route too: five concurrent refreshes → one call per runner.
	let releaseBoth!: () => void;
	const both = new Promise<void>((resolve) => {
		releaseBoth = resolve;
	});
	claude.gate = both;
	codex.gate = both;
	copilot.gate = both;
	const claudeBefore = claude.identifies;
	const codexBefore = codex.identifies;
	const lists = Array.from({ length: 5 }, () => get("/api/quota?refresh=1"));
	try {
		await until(() => claude.identifies === claudeBefore + 5 && codex.identifies === codexBefore + 5 && copilot.identifies === 5);
	} finally {
		releaseBoth();
	}
	const listed = await Promise.all(lists);
	assert.ok(listed.every((r) => r.status === 200 && r.json.readings.length === 3));
	assert.equal(claude.calls, 1);
	assert.equal(codex.calls, 3);
	assert.equal(copilot.calls, 1);
});

test("provider failures are 200 readings (unavailable or stale), never 5xx, and carry no raw output", async () => {
	codex.fail = new Error(`codex app-server crashed: ${FAKE_RAW} token=${FAKE_TOKEN} user=${FAKE_EMAIL}`);
	claude.fail = new QuotaFailure("timeout");
	copilot.fail = new Error(`copilot crashed: ${FAKE_RAW} token=${FAKE_TOKEN} user=${FAKE_EMAIL}`);
	const list = await get("/api/quota?refresh=1");
	assert.equal(list.status, 200);
	const [claudeReading, codexReading, copilotReading] = list.json.readings;
	assertReadingShape(copilotReading, "copilot");
	assert.deepEqual(
		[copilotReading.status, copilotReading.reason, copilotReading.windows, copilotReading.entitlement],
		["unavailable", "provider_error", [], "unknown"],
	);
	assertReadingShape(claudeReading, "claude");
	assertReadingShape(codexReading, "codex");
	assert.deepEqual([claudeReading.status, claudeReading.reason, claudeReading.windows], ["unavailable", "timeout", []]);
	assert.deepEqual([codexReading.status, codexReading.reason, codexReading.windows], ["unavailable", "provider_error", []]);
	assertNoSecrets(list.text);

	// Every reason code a provider can raise comes back as a 200 reading.
	for (const reason of ["not_logged_in", "token_expired", "unsupported_auth", "cli_missing", "malformed", "http_error", "rate_limited"] as const) {
		codex.fail = new QuotaFailure(reason);
		const res = await get("/api/quota/codex?refresh=1");
		assert.equal(res.status, 200);
		assert.equal(res.json.status, "unavailable");
		assert.equal(res.json.reason, reason);
	}

	// A crash while resolving the account: still a 200 reading.
	codex.identifyThrows = new Error(`cannot read ${FAKE_PATH}: ${FAKE_RAW}`);
	const crashed = await get("/api/quota/codex?refresh=1");
	assert.equal(crashed.status, 200);
	assert.deepEqual([crashed.json.status, crashed.json.reason, crashed.json.accountKey], ["unavailable", "provider_error", null]);
	assertNoSecrets(crashed.text);
	codex.identifyThrows = undefined;

	// Nobody logged in: unavailable with accountKey null.
	codex.accountId = null;
	codex.fail = null;
	const loggedOut = await get("/api/quota/codex");
	assert.deepEqual([loggedOut.status, loggedOut.json.status, loggedOut.json.reason, loggedOut.json.accountKey], [200, "unavailable", "not_logged_in", null]);

	// A failed refresh after a good reading of the same account: 200 stale with the last good windows.
	codex.accountId = FAKE_ACCOUNT_ID;
	const good = await get("/api/quota/codex?refresh=1");
	assert.equal(good.json.status, "ok");
	codex.fail = new QuotaFailure("rate_limited");
	const stale = await get("/api/quota/codex?refresh=1");
	assert.equal(stale.status, 200);
	assert.equal(stale.json.status, "stale");
	assert.equal(stale.json.reason, "rate_limited");
	assert.deepEqual(stale.json.windows, good.json.windows);
	assert.equal(stale.json.fetchedAt, good.json.fetchedAt);
});

test("GET /api/quota ages every reading when it answers, although one runner finished long before the other", async () => {
	let release!: () => void;
	codex.gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const pending = get("/api/quota?refresh=1");
	try {
		await until(() => claude.calls === 1 && codex.calls === 1);
		await new Promise((resolve) => setTimeout(resolve, 1_200));
	} finally {
		release();
	}
	const res = await pending;
	assert.equal(res.status, 200);
	const [claudeReading, codexReading] = res.json.readings;
	assert.equal(claudeReading.status, "ok");
	assert.ok(claudeReading.ageSeconds >= 1, `claude's reading is aged as of the answer: ageSeconds ${claudeReading.ageSeconds}`);
	assert.equal(codexReading.status, "ok");
	assert.equal(codexReading.ageSeconds, 0);
});

test("no fake token, email, account id, credential path or raw output in any response body or log line", async () => {
	assert.ok(bodies.length >= 45, `every earlier response body was collected (${bodies.length})`);
	for (const body of bodies) assertNoSecrets(body);
	for (const line of [...quotaLog, ...hubLog]) assertNoSecrets(line);
	assert.ok(quotaLog.length > 0);
	for (const line of quotaLog) {
		assert.match(line, /^quota runner=(claude|codex|copilot) accountKey=[0-9a-f]{32} status=(ok|stale|unavailable) reason=([a-z_]+|-) durationMs=\d+$/);
	}
});

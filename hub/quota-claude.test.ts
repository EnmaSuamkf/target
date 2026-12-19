/**
 * The Claude quota provider (quota-claude.ts): local identity and token
 * expiry, the usage request over a FAKE fetch, validation and mapping of the
 * answer, and the wiring into readQuota("claude") and the quota simulation.
 *
 * Never the network and never the real ~/.claude: the fetch seam is faked,
 * CLAUDE_CONFIG_DIR / TARGET_HOME are throwaway dirs, and every credential is
 * a fake string.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-claude-"));
const claudeDir = path.join(tmpHome, "claude-config");
process.env.TARGET_HOME = path.join(tmpHome, "target");
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.CODEX_HOME = path.join(tmpHome, "codex-home");
// Must never redirect the token: the usage URL is fixed.
process.env.ANTHROPIC_BASE_URL = "https://evil.example.invalid";
fs.mkdirSync(process.env.TARGET_HOME, { recursive: true });

const { CLAUDE_USAGE_URL, _claudeQuotaImpl, claudeConfigDir, claudeGlobalConfigFile, claudeQuotaProvider, parseClaudeUsage, readClaudeIdentity } =
	await import("./quota-claude.ts");
const { QuotaFailure, _quotaImpl, quotaAccountKey, quotaSimulationPath, readQuota } = await import("./quota.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaReason = import("./quota.ts").QuotaReason;

const FIXTURE = JSON.parse(fs.readFileSync(new URL("./fixtures/quota/claude-oauth-usage.json", import.meta.url), "utf8")) as Record<string, unknown>;
const fixture = (): Record<string, any> => structuredClone(FIXTURE);

const FAKE_TOKEN = "sk-ant-oat01-FAKE-ACCESS-TOKEN-0001";
const FAKE_REFRESH = "sk-ant-ort01-FAKE-REFRESH-TOKEN-0002";
const FAKE_UUID_A = "FAKE-CLAUDE-ACCOUNT-A-0003";
const FAKE_UUID_B = "FAKE-CLAUDE-ACCOUNT-B-0004";
const FAKE_ORG = "FAKE-ORG-UUID-0005";
const FAKE_EMAIL = "fake-claude-user@example.invalid";
const FAKE_ORG_NAME = "FAKE Org Name 0006";
const FAKE_API_KEY = "sk-ant-api03-FAKE-API-KEY-0007";
const FAKE_BODY_TEXT = "FAKE-RAW-BODY-0008";
const SECRETS = [FAKE_TOKEN, FAKE_REFRESH, FAKE_UUID_A, FAKE_UUID_B, FAKE_ORG, FAKE_EMAIL, FAKE_ORG_NAME, FAKE_API_KEY, FAKE_BODY_TEXT];

const HOUR = 3_600_000;
const RESET_5H = "2026-12-19T17:40:00+00:00";
const RESET_WEEK = "2026-12-22T14:00:00+00:00";
const ISO_5H = "2026-12-19T17:40:00.000Z";
const ISO_WEEK = "2026-12-22T14:00:00.000Z";

// ---------------------------------------------------------------------------
// Fake local files

function oauthCredentials(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		mcpOAuth: {},
		claudeAiOauth: {
			accessToken: FAKE_TOKEN,
			refreshToken: FAKE_REFRESH,
			expiresAt: Date.now() + 8 * HOUR,
			refreshTokenExpiresAt: Date.now() + 30 * 24 * HOUR,
			scopes: ["user:inference", "user:profile"],
			subscriptionType: "max",
			rateLimitTier: "fake_tier",
			accountUuid: FAKE_UUID_A,
			organizationUuid: FAKE_ORG,
			...overrides,
		},
	};
}

function globalConfig(accountUuid: string | null = FAKE_UUID_A, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		...(accountUuid ? { oauthAccount: { accountUuid, emailAddress: FAKE_EMAIL, organizationUuid: FAKE_ORG, organizationName: FAKE_ORG_NAME } } : {}),
		...extra,
	};
}

const credentialsFile = () => path.join(claudeDir, ".credentials.json");

function writeJson(file: string, content: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

// ---------------------------------------------------------------------------
// Fake fetch

interface FetchCall {
	url: string;
	init: RequestInit;
}

let calls: FetchCall[];
let respond: (call: FetchCall) => Promise<Response> | Response;
let logs: string[];
let readings: QuotaReading[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
	_quotaImpl.reset();
	_quotaImpl.providers.claude = claudeQuotaProvider;
	logs = [];
	readings = [];
	_quotaImpl.log = (line) => {
		logs.push(line);
	};
	calls = [];
	respond = () => json(fixture());
	_claudeQuotaImpl.fetch = async (url, init) => {
		const call = { url, init };
		calls.push(call);
		return respond(call);
	};
	fs.rmSync(claudeDir, { recursive: true, force: true });
	fs.rmSync(quotaSimulationPath(), { force: true });
	writeJson(credentialsFile(), oauthCredentials());
	writeJson(claudeGlobalConfigFile(), globalConfig());
});

/** readQuota("claude"), remembering every reading so each test can check none leaks. */
async function read(options: { refresh?: boolean } = { refresh: true }): Promise<QuotaReading> {
	const reading = await readQuota("claude", options);
	readings.push(reading);
	return reading;
}

function assertNothingLeaked(): void {
	const text = JSON.stringify([readings, logs]);
	for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

function assertUnavailable(reading: QuotaReading, reason: QuotaReason): void {
	assert.equal(reading.status, "unavailable", JSON.stringify(reading));
	assert.equal(reading.reason, reason);
	assert.deepEqual(reading.windows, []);
}

const windowsOf = (reading: QuotaReading) => reading.windows.map((w) => [w.kind, w.scope, w.usedPercent, w.resetsAt, w.windowMinutes]);

// ---------------------------------------------------------------------------
// Valid answers

test("valid answer: five-hour 90, weekly 90.4 and an opus-scoped weekly 95, unchanged; scope only on the scoped window", async () => {
	respond = () =>
		json({
			five_hour: { utilization: 90, resets_at: RESET_5H },
			seven_day: { utilization: 90.4, resets_at: RESET_WEEK },
			seven_day_opus: { utilization: 95, resets_at: RESET_WEEK },
			seven_day_sonnet: null,
			seven_day_oauth_apps: { utilization: 50, resets_at: RESET_WEEK },
			seven_day_cowork: { utilization: 60, resets_at: RESET_WEEK },
			extra_usage: { is_enabled: false, utilization: 0 },
		});
	const reading = await read();
	assert.equal(reading.status, "ok");
	assert.equal(reading.reason, null);
	assert.equal(reading.source, "claude-oauth-usage");
	assert.equal(reading.plan, "max");
	assert.equal(reading.accountKey, quotaAccountKey("claude", FAKE_UUID_A));
	assert.deepEqual(windowsOf(reading), [
		["five_hour", null, 90, ISO_5H, 300],
		["weekly", null, 90.4, ISO_WEEK, 10080],
		["weekly", "opus", 95, ISO_WEEK, 10080],
	]);

	// The same values from the `limits` rows.
	respond = () =>
		json({
			five_hour: null,
			seven_day: null,
			limits: [
				{ kind: "session", group: "session", percent: 90, resets_at: RESET_5H, scope: null },
				{ kind: "weekly_all", group: "weekly", percent: 90.4, resets_at: RESET_WEEK, scope: null },
				{ kind: "weekly_scoped", group: "weekly", percent: 95, resets_at: RESET_WEEK, scope: { model: { id: null, display_name: "Opus" } }, scope_key: "opus" },
				{ kind: "some_future_meter", percent: "n/a" },
			],
		});
	assert.deepEqual(windowsOf(await read()), [
		["five_hour", null, 90, ISO_5H, 300],
		["weekly", null, 90.4, ISO_WEEK, 10080],
		["weekly", "opus", 95, ISO_WEEK, 10080],
	]);
	assertNothingLeaked();
});

test("the real shape (fixture): limits first, the precise percentage, legacy fields not repeated", () => {
	const parsed = parseClaudeUsage(fixture());
	assert.deepEqual(parsed.windows, [
		{ kind: "five_hour", scope: null, usedPercent: 52.9, resetsAt: ISO_5H, windowMinutes: 300 },
		{ kind: "weekly", scope: null, usedPercent: 81.3, resetsAt: ISO_WEEK, windowMinutes: 10080 },
		{ kind: "weekly", scope: "opus", usedPercent: 0.2, resetsAt: ISO_WEEK, windowMinutes: 10080 },
	]);
	// Without the precise value, the plain percentage is taken as is.
	const plain = fixture();
	delete plain.limits[0].percent_precise;
	delete plain.five_hour.utilization_precise;
	assert.equal(parseClaudeUsage(plain).windows[0].usedPercent, 53);
	// Without `limits`, the legacy fields give the windows (precise first).
	const legacy = fixture();
	delete legacy.limits;
	assert.deepEqual(
		parseClaudeUsage(legacy).windows.map((w) => [w.kind, w.scope, w.usedPercent]),
		[
			["five_hour", null, 52.9],
			["weekly", null, 81.3],
		],
	);
	// The scope falls back to the model's display name; a scoped row without a usable name is left out.
	const byName = fixture();
	delete byName.limits[2].scope_key;
	assert.equal(parseClaudeUsage(byName).windows[2].scope, "opus");
	const nameless = fixture();
	delete nameless.limits[2].scope_key;
	nameless.limits[2].scope = null;
	assert.equal(parseClaudeUsage(nameless).windows.length, 2);
});

test("a window the answer does not report is left out, never 0%", async () => {
	respond = () =>
		json({
			five_hour: { utilization: 12, resets_at: RESET_5H },
			seven_day: null,
			seven_day_opus: null,
		});
	assert.deepEqual(windowsOf(await read()), [["five_hour", null, 12, ISO_5H, 300]]);
	respond = () => json({ limits: [{ kind: "session", percent: 7, resets_at: RESET_5H }] });
	assert.deepEqual(windowsOf(await read()), [["five_hour", null, 7, ISO_5H, 300]]);
	assertNothingLeaked();
});

// ---------------------------------------------------------------------------
// Validation: malformed, never a limit and never 0%

test("non-numeric utilization, a missing reset or a wrong shape is malformed", async () => {
	const bodies: unknown[] = [
		{ five_hour: { utilization: "90", resets_at: RESET_5H }, seven_day: null },
		{ five_hour: { utilization: null, resets_at: RESET_5H }, seven_day: null },
		{ five_hour: { resets_at: RESET_5H }, seven_day: null },
		{ five_hour: { utilization: -1, resets_at: RESET_5H }, seven_day: null },
		{ five_hour: { utilization: 40 }, seven_day: null },
		{ five_hour: { utilization: 40, resets_at: null }, seven_day: null },
		{ five_hour: { utilization: 40, resets_at: "tomorrow" }, seven_day: null },
		{ five_hour: { utilization: 40, resets_at: "0" }, seven_day: null },
		{ limits: [] },
		{ five_hour: null, seven_day: null, limits: [] },
		{ five_hour: "40%", seven_day: null },
		{ seven_day_opus: { utilization: 40, resets_at: RESET_WEEK } },
		{ unrelated: true },
		{ limits: "session 40%" },
		{ limits: [42] },
		{ limits: [{ kind: "session", percent: "40", resets_at: RESET_5H }] },
		{ limits: [{ kind: "weekly_all", percent: 40 }] },
		[],
		"just text",
	];
	for (const body of bodies) {
		respond = () => json(body);
		assertUnavailable(await read(), "malformed");
	}
	respond = () => new Response(`<html>${FAKE_BODY_TEXT}</html>`, { status: 200 });
	assertUnavailable(await read(), "malformed");
	respond = () => new Response("x".repeat(300 * 1024), { status: 200 });
	assertUnavailable(await read(), "malformed");
	assertNothingLeaked();
});

// ---------------------------------------------------------------------------
// The request and its failures

test("the request: one GET of the fixed usage URL with the bearer token, no redirects", async () => {
	await read();
	assert.equal(calls.length, 1);
	const { url, init } = calls[0];
	assert.equal(url, CLAUDE_USAGE_URL);
	assert.equal(url, "https://api.anthropic.com/api/oauth/usage", "ANTHROPIC_BASE_URL is ignored");
	assert.equal(init.method, "GET");
	assert.equal(init.redirect, "manual");
	const headers = new Headers(init.headers);
	assert.equal(headers.get("authorization"), `Bearer ${FAKE_TOKEN}`);
	assert.equal(headers.get("anthropic-beta"), "oauth-2025-04-20");
	assert.ok(init.signal instanceof AbortSignal);
	assertNothingLeaked();
});

test("an expired token answers token_expired without any request, and credentials are never written", async () => {
	const before = fs.readFileSync(credentialsFile(), "utf8");
	writeJson(credentialsFile(), oauthCredentials({ expiresAt: Date.now() - 60_000 }));
	const expired = await read();
	assertUnavailable(expired, "token_expired");
	assert.equal(expired.accountKey, quotaAccountKey("claude", FAKE_UUID_A));
	assert.equal(calls.length, 0, "no request with an expired token");
	// Expiry in epoch seconds is understood too.
	writeJson(credentialsFile(), oauthCredentials({ expiresAt: Math.floor(Date.now() / 1000) - 60 }));
	assertUnavailable(await read(), "token_expired");
	assert.equal(calls.length, 0);
	// A valid token: the request is made, and the file is left exactly as it was.
	writeJson(credentialsFile(), before);
	const beforeBytes = fs.readFileSync(credentialsFile());
	const beforeMtime = fs.statSync(credentialsFile()).mtimeMs;
	assert.equal((await read()).status, "ok");
	assert.deepEqual(fs.readFileSync(credentialsFile()), beforeBytes);
	assert.equal(fs.statSync(credentialsFile()).mtimeMs, beforeMtime);
	assertNothingLeaked();
});

test("HTTP 401/403 → token_expired, 429 → rate_limited, other non-2xx → http_error", async () => {
	const cases: Array<[number, QuotaReason]> = [
		[401, "token_expired"],
		[403, "token_expired"],
		[429, "rate_limited"],
		[500, "http_error"],
		[502, "http_error"],
		[404, "http_error"],
		[302, "http_error"],
	];
	for (const [status, reason] of cases) {
		respond = () =>
			status === 302
				? new Response(null, { status, headers: { location: "https://elsewhere.example.invalid/" } })
				: new Response(JSON.stringify({ error: { message: `${FAKE_BODY_TEXT} ${FAKE_TOKEN}` } }), { status });
		const reading = await read();
		assertUnavailable(reading, reason);
		assert.equal(reading.accountKey, quotaAccountKey("claude", FAKE_UUID_A));
	}
	assert.equal(calls.length, cases.length);
	assertNothingLeaked();
});

test("a network failure → provider_error, with nothing of the error kept", async () => {
	respond = () => {
		throw new TypeError(`fetch failed: connect ECONNREFUSED (Authorization: Bearer ${FAKE_TOKEN})`);
	};
	const reading = await read();
	assertUnavailable(reading, "provider_error");
	assertNothingLeaked();
});

test("no answer within 10 s → timeout, and the request is aborted", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	let signal: AbortSignal | undefined;
	respond = ({ init }) =>
		new Promise<Response>((_resolve, reject) => {
			signal = init.signal ?? undefined;
			signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
		});
	const pending = readQuota("claude");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(calls.length, 1);
	assert.equal(signal?.aborted, false);
	t.mock.timers.tick(10_000);
	const reading = await pending;
	readings.push(reading);
	assertUnavailable(reading, "timeout");
	assert.equal(signal?.aborted, true);
	assertNothingLeaked();
});

// ---------------------------------------------------------------------------
// Identity

test("API-key login → unsupported_auth; no login → not_logged_in; both without a request", async () => {
	fs.rmSync(credentialsFile());
	writeJson(claudeGlobalConfigFile(), globalConfig(null, { primaryApiKey: FAKE_API_KEY }));
	const apiKey = await read();
	assertUnavailable(apiKey, "unsupported_auth");
	assert.equal(apiKey.accountKey, null);

	// Credentials with only MCP logins and an API key in the config: still an API-key login.
	writeJson(credentialsFile(), { mcpOAuth: { someServer: { accessToken: FAKE_TOKEN } } });
	assertUnavailable(await read(), "unsupported_auth");

	writeJson(claudeGlobalConfigFile(), globalConfig(null));
	const noLogin = await read();
	assertUnavailable(noLogin, "not_logged_in");
	assert.equal(noLogin.accountKey, null);
	fs.rmSync(credentialsFile());
	fs.rmSync(claudeGlobalConfigFile());
	const nothing = await read();
	assertUnavailable(nothing, "not_logged_in");
	assert.equal(nothing.accountKey, null);
	assert.equal(calls.length, 0);
	assertNothingLeaked();
});

test("identity: the account id is hashed into accountKey and never returned; two accounts, two keys", async () => {
	assert.equal(claudeConfigDir(), claudeDir);
	assert.equal(claudeGlobalConfigFile(), path.join(claudeDir, ".claude.json"));
	const identity = readClaudeIdentity();
	assert.equal(identity.accountId, FAKE_UUID_A);
	assert.equal(identity.plan, "max");

	const a = await read();
	assert.equal(a.accountKey, quotaAccountKey("claude", FAKE_UUID_A));
	assert.match(a.accountKey ?? "", /^[0-9a-f]{32}$/);

	// Account id only in ~/.claude.json (older credentials file): still found.
	writeJson(credentialsFile(), oauthCredentials({ accountUuid: undefined }));
	writeJson(claudeGlobalConfigFile(), globalConfig(FAKE_UUID_B));
	respond = () => json({ five_hour: { utilization: 77, resets_at: RESET_5H }, seven_day: null });
	const b = await read({});
	assert.equal(b.accountKey, quotaAccountKey("claude", FAKE_UUID_B));
	assert.notEqual(b.accountKey, a.accountKey);
	assert.equal(b.windows[0].usedPercent, 77, "B's own reading, at once");

	// No account id anywhere, or unreadable credentials: malformed.
	writeJson(claudeGlobalConfigFile(), globalConfig(null));
	assertUnavailable(await read(), "malformed");
	writeJson(credentialsFile(), "{ not json");
	assertUnavailable(await read(), "malformed");
	assertNothingLeaked();

	// Without CLAUDE_CONFIG_DIR the config is ~/.claude.json (path only; nothing is read here).
	const saved = process.env.CLAUDE_CONFIG_DIR;
	delete process.env.CLAUDE_CONFIG_DIR;
	try {
		assert.equal(claudeConfigDir(), path.join(os.homedir(), ".claude"));
		assert.equal(claudeGlobalConfigFile(), path.join(os.homedir(), ".claude.json"));
	} finally {
		process.env.CLAUDE_CONFIG_DIR = saved;
	}
});

// ---------------------------------------------------------------------------
// Q5 simulation

test("Q5: a simulated claude answer goes through the same parsing and validation, without any request", async () => {
	try {
		const simulate = (entry: Record<string, unknown>) => fs.writeFileSync(quotaSimulationPath(), JSON.stringify({ claude: entry }));
		simulate({ accountId: "QA-account-A", plan: "max", answer: fixture(), credentials: { accessToken: "QA-SECRET-token-0001", email: "qa-user@example.invalid" } });
		const simulated = await read();
		assert.equal(simulated.status, "ok");
		assert.equal(simulated.source, "simulated");
		assert.equal(simulated.plan, "max");
		assert.equal(simulated.accountKey, quotaAccountKey("claude", "QA-account-A"));
		assert.deepEqual(
			simulated.windows.map((w) => [w.kind, w.scope, w.usedPercent]),
			[
				["five_hour", null, 52.9],
				["weekly", null, 81.3],
				["weekly", "opus", 0.2],
			],
		);
		const cases: Array<[Record<string, unknown>, QuotaReason]> = [
			[{ accountId: "QA-account-B", httpStatus: 403 }, "token_expired"],
			[{ accountId: "QA-account-B", httpStatus: 429 }, "rate_limited"],
			[{ accountId: "QA-account-B", httpStatus: 500 }, "http_error"],
			[{ accountId: "QA-account-B", failure: "token_expired" }, "token_expired"],
			[{ accountId: "QA-account-B", answer: { five_hour: { utilization: "lots", resets_at: RESET_5H } } }, "malformed"],
			[{ accountId: "QA-account-B", answer: { five_hour: { utilization: 40 } } }, "malformed"],
		];
		for (const [entry, reason] of cases) {
			simulate(entry);
			assertUnavailable(await read(), reason);
		}
		assert.equal(calls.length, 0, "the simulation never calls the endpoint");
		const text = JSON.stringify([readings, logs]);
		assert.ok(!text.includes("QA-SECRET") && !text.includes("qa-user@") && !text.includes("QA-account-"));
	} finally {
		fs.rmSync(quotaSimulationPath(), { force: true });
	}
});

test("QuotaFailure messages are the reason code only", async () => {
	respond = () => new Response(FAKE_BODY_TEXT, { status: 500 });
	await assert.rejects(
		claudeQuotaProvider.fetchRaw(readClaudeIdentity(), new AbortController().signal),
		(err: unknown) => err instanceof QuotaFailure && err.reason === "http_error" && err.message === "http_error",
	);
});

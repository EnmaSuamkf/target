/**
 * The quota core (quota.ts): contract shape, per-account cache, dedupe,
 * timeout, stale → unavailable, account and runner isolation, validation and
 * the quota-simulation.json switch.
 *
 * Only fakes: fake providers, mocked setTimeout/Date, and a throwaway
 * TARGET_HOME. No network, no real CLI, no real home or account.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-"));
process.env.TARGET_HOME = tmpHome;
// Point the runners' homes into the throwaway dir as well, so nothing here
// could ever resolve a real login even if a real provider were wired in.
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude-config");
process.env.CODEX_HOME = path.join(tmpHome, "codex-home");

const {
	QUOTA_REASONS,
	QUOTA_RUNNERS,
	QuotaFailure,
	_quotaImpl,
	ageQuotaReading,
	httpStatusReason,
	isQuotaPlan,
	isQuotaScope,
	isoFromProviderTime,
	isQuotaReason,
	isQuotaRunner,
	placeholderQuotaProvider,
	quotaAccountKey,
	quotaSimulationPath,
	readQuota,
	windowKindForMinutes,
} = await import("./quota.ts");
type QuotaProvider = import("./quota.ts").QuotaProvider;
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaReason = import("./quota.ts").QuotaReason;
type QuotaRunner = import("./quota.ts").QuotaRunner;
type ParsedQuota = import("./quota.ts").ParsedQuota;
type QuotaWindow = import("./quota.ts").QuotaWindow;

const T0 = Date.parse("2026-12-19T10:00:00.000Z");
const FAKE_TOKEN = "FAKE-SECRET-ACCESS-TOKEN-0001";
const FAKE_EMAIL = "fake-user@example.invalid";

// ---------------------------------------------------------------------------
// Fake provider. Its provider-shaped answer is `{ plan?, email?, limits: [{ minutes, pct, reset, model? }] }`
// with `reset` in epoch seconds; its parse maps that to windows (only 300 / 10080 minute lengths).

interface FakeLimit {
	minutes: number;
	pct: unknown;
	reset: number | null;
	model?: string;
}

function answer(limits: FakeLimit[], extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { ...extra, limits };
}

function fakeParse(raw: unknown): ParsedQuota {
	if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { limits?: unknown }).limits)) throw new QuotaFailure("malformed");
	const body = raw as { limits: FakeLimit[]; plan?: string };
	const windows: QuotaWindow[] = [];
	for (const limit of body.limits) {
		const kind = windowKindForMinutes(limit.minutes);
		if (!kind) continue;
		windows.push({
			kind,
			scope: limit.model ?? null,
			usedPercent: limit.pct as number,
			resetsAt: limit.reset === null ? null : new Date(limit.reset * 1000).toISOString(),
			windowMinutes: limit.minutes,
		});
	}
	return { windows, plan: body.plan ?? null };
}

interface Deferred {
	promise: Promise<void>;
	resolve: () => void;
}

function deferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

interface Fake {
	provider: QuotaProvider;
	accountId: string | null;
	identityReason: QuotaReason | undefined;
	identityThrows: unknown;
	plan: string | null;
	answer: unknown;
	failWith: unknown;
	gate: Deferred | null;
	calls: number;
	parses: number;
	signals: AbortSignal[];
	/** Resolves on the next fetchRaw call. */
	nextCall(): Promise<void>;
}

function fakeProvider(runner: QuotaRunner, source: QuotaProvider["source"]): Fake {
	let called = deferred();
	const fake: Fake = {
		accountId: "acct-A",
		identityReason: undefined,
		identityThrows: undefined,
		plan: "pro",
		answer: answer([
			{ minutes: 300, pct: 12, reset: T0 / 1000 + 3600 },
			{ minutes: 10080, pct: 34, reset: T0 / 1000 + 86400 },
		]),
		failWith: null,
		gate: null,
		calls: 0,
		parses: 0,
		signals: [],
		nextCall: () => called.promise,
		provider: {
			runner,
			source,
			identify() {
				if (fake.identityThrows !== undefined) throw fake.identityThrows;
				return { accountId: fake.accountId, plan: fake.plan, reason: fake.identityReason, credential: { accessToken: FAKE_TOKEN, email: FAKE_EMAIL } };
			},
			async fetchRaw(_identity, signal) {
				fake.calls++;
				fake.signals.push(signal);
				const current = called;
				called = deferred();
				current.resolve();
				if (fake.gate) await fake.gate.promise;
				if (fake.failWith !== null) throw fake.failWith;
				return structuredClone(fake.answer);
			},
			parse(raw) {
				fake.parses++;
				return fakeParse(raw);
			},
		},
	};
	return fake;
}

let codex: Fake;
let claude: Fake;
let copilot: Fake;
let logs: string[];

beforeEach(() => {
	_quotaImpl.reset();
	codex = fakeProvider("codex", "codex-app-server");
	claude = fakeProvider("claude", "claude-oauth-usage");
	copilot = fakeProvider("copilot", "copilot-account-quota");
	_quotaImpl.providers.codex = codex.provider;
	_quotaImpl.providers.claude = claude.provider;
	_quotaImpl.providers.copilot = copilot.provider;
	logs = [];
	_quotaImpl.log = (line) => {
		logs.push(line);
	};
	fs.rmSync(quotaSimulationPath(), { force: true });
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function writeSimulation(data: unknown): void {
	fs.writeFileSync(quotaSimulationPath(), typeof data === "string" ? data : JSON.stringify(data));
}

const LOG_LINE = /^quota runner=(claude|codex|copilot) accountKey=[0-9a-f]{32} status=(ok|stale|unavailable) reason=([a-z_]+|-) durationMs=\d+$/;

function assertUnavailable(reading: QuotaReading, reason: QuotaReason): void {
	assert.equal(reading.status, "unavailable");
	assert.equal(reading.reason, reason);
	assert.deepEqual(reading.windows, []);
	assert.equal(reading.fetchedAt, null);
	assert.equal(reading.ageSeconds, null);
}

// ---------------------------------------------------------------------------

test("contract: runners, reason codes and helpers", () => {
	assert.deepEqual([...QUOTA_RUNNERS], ["claude", "codex", "copilot"]);
	assert.equal(isQuotaRunner("claude"), true);
	assert.equal(isQuotaRunner("codex"), true);
	assert.equal(isQuotaRunner("copilot"), true);
	for (const other of ["cursor", "free-code", "nope", "", "Claude"]) assert.equal(isQuotaRunner(other), false, other);
	assert.deepEqual(
		[...QUOTA_REASONS],
		["not_logged_in", "token_expired", "unsupported_auth", "cli_missing", "timeout", "malformed", "http_error", "rate_limited", "provider_error"],
	);
	assert.equal(isQuotaReason("timeout"), true);
	assert.equal(isQuotaReason("limited"), false);
	assert.equal(windowKindForMinutes(300), "five_hour");
	assert.equal(windowKindForMinutes(10080), "weekly");
	for (const minutes of [60, 299, 301, 1440, 10079, 43200]) assert.equal(windowKindForMinutes(minutes), null, String(minutes));
	assert.equal(httpStatusReason(401), "token_expired");
	assert.equal(httpStatusReason(429), "rate_limited");
	assert.equal(httpStatusReason(500), "http_error");
	assert.equal(httpStatusReason(403), "http_error");
});

test("an ok reading has exactly the Q1 fields, and accountKey is an opaque hash", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const reading = await readQuota("codex");
	assert.deepEqual(Object.keys(reading), ["runner", "accountKey", "plan", "status", "reason", "source", "fetchedAt", "ageSeconds", "windows"]);
	assert.equal(reading.runner, "codex");
	assert.equal(reading.status, "ok");
	assert.equal(reading.reason, null);
	assert.equal(reading.source, "codex-app-server");
	assert.equal(reading.plan, "pro", "the local plan is used when the answer has none");
	assert.equal(reading.fetchedAt, "2026-12-19T10:00:00.000Z");
	assert.equal(reading.ageSeconds, 0);
	assert.match(reading.accountKey ?? "", /^[0-9a-f]{32}$/);
	assert.equal(reading.accountKey, quotaAccountKey("codex", "acct-A"));
	assert.ok(!reading.accountKey?.includes("acct"));
	assert.deepEqual(reading.windows, [
		{ kind: "five_hour", scope: null, usedPercent: 12, resetsAt: "2026-12-19T11:00:00.000Z", windowMinutes: 300 },
		{ kind: "weekly", scope: null, usedPercent: 34, resetsAt: "2026-12-20T10:00:00.000Z", windowMinutes: 10080 },
	]);
	for (const window of reading.windows) assert.deepEqual(Object.keys(window), ["kind", "scope", "usedPercent", "resetsAt", "windowMinutes"]);

	codex.answer = answer([{ minutes: 300, pct: 1, reset: null }], { plan: "plus" });
	const withPlan = await readQuota("codex", { refresh: true });
	assert.equal(withPlan.plan, "plus", "the answer's plan wins over the local one");
	assert.equal(withPlan.windows[0].resetsAt, null, "a window without a reset keeps null");
	// The signal of a finished call is aborted: the provider releases its process or request.
	assert.ok(codex.signals.every((signal) => signal.aborted));
	assert.equal(logs.length, 2);
	for (const line of logs) assert.match(line, LOG_LINE);
});

test("usedPercent passes through unchanged (90, 90.4, 101) and odd window lengths are left out", async () => {
	claude.answer = answer([
		{ minutes: 10080, pct: 101, reset: T0 / 1000 + 7 * 86400, model: "opus" },
		{ minutes: 10080, pct: 90.4, reset: T0 / 1000 + 3 * 86400 },
		{ minutes: 1440, pct: 55, reset: T0 / 1000 + 86400 },
		{ minutes: 300, pct: 90, reset: T0 / 1000 + 7200 },
	]);
	const reading = await readQuota("claude");
	assert.equal(reading.status, "ok");
	assert.deepEqual(
		reading.windows.map((w) => [w.kind, w.scope, w.usedPercent, w.windowMinutes]),
		[
			["five_hour", null, 90, 300],
			["weekly", null, 90.4, 10080],
			["weekly", "opus", 101, 10080],
		],
	);
});

test("TTL: 60 s per account, then a new provider call; refresh bypasses it", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const first = await readQuota("codex");
	assert.equal(codex.calls, 1);
	t.mock.timers.tick(59_999);
	const cached = await readQuota("codex");
	assert.equal(codex.calls, 1, "served from the cache within the TTL");
	assert.equal(cached.fetchedAt, first.fetchedAt);
	assert.equal(cached.ageSeconds, 59);
	t.mock.timers.tick(1);
	const expired = await readQuota("codex");
	assert.equal(codex.calls, 2, "a new call once the TTL is over");
	assert.equal(expired.fetchedAt, "2026-12-19T10:01:00.000Z");
	const refreshed = await readQuota("codex", { refresh: true });
	assert.equal(codex.calls, 3, "refresh bypasses the TTL");
	assert.equal(refreshed.status, "ok");
});

test("10 concurrent reads of one account share one provider call, also with refresh", async () => {
	codex.gate = deferred();
	const called = codex.nextCall();
	const plain = Array.from({ length: 10 }, () => readQuota("codex"));
	await called;
	await flush();
	assert.equal(codex.calls, 1);
	codex.gate.resolve();
	const readings = await Promise.all(plain);
	assert.equal(codex.calls, 1);
	assert.equal(new Set(readings.map((r) => r.fetchedAt)).size, 1);
	assert.ok(readings.every((r) => r.status === "ok"));

	codex.gate = deferred();
	codex.answer = answer([{ minutes: 300, pct: 95, reset: T0 / 1000 + 3600 }]);
	const calledAgain = codex.nextCall();
	const refreshes = Array.from({ length: 10 }, () => readQuota("codex", { refresh: true }));
	await calledAgain;
	await flush();
	// A plain read while that refresh is in flight joins it too (Q3), although
	// the cached reading (12%) is still within its TTL: it gets the refreshed 95%.
	let plainSettled = false;
	const duringRefresh = readQuota("codex").then((reading) => {
		plainSettled = true;
		return reading;
	});
	await flush();
	assert.equal(plainSettled, false, "the plain read waits for the call in flight instead of the cache");
	assert.equal(codex.calls, 2);
	codex.gate.resolve();
	const refreshed = await Promise.all(refreshes);
	const plainRead = await duringRefresh;
	assert.equal(codex.calls, 2, "ten refreshes and a plain read → exactly one more provider call");
	assert.equal(new Set(refreshed.map((r) => r.fetchedAt)).size, 1);
	assert.ok(refreshed.every((r) => r.status === "ok" && r.windows[0].usedPercent === 95));
	assert.equal(plainRead.status, "ok");
	assert.equal(plainRead.windows[0].usedPercent, 95, "the plain read got the refreshed value, not the cached 12%");
	assert.equal(logs.length, 2, "one log line per provider call");
});

test("a provider call times out after 10 s, is aborted and reads as timeout", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
	codex.gate = deferred(); // never resolved: the fake ignores its signal on purpose
	const called = codex.nextCall();
	let settled = false;
	const pending = readQuota("codex").then((reading) => {
		settled = true;
		return reading;
	});
	await called;
	t.mock.timers.tick(9_999);
	await flush();
	assert.equal(settled, false, "still waiting before 10 s");
	assert.equal(codex.signals[0].aborted, false);
	t.mock.timers.tick(1);
	const reading = await pending;
	assertUnavailable(reading, "timeout");
	assert.equal(reading.accountKey, quotaAccountKey("codex", "acct-A"));
	assert.equal(codex.signals[0].aborted, true, "the call was aborted");
	assert.match(logs[0], LOG_LINE);
	assert.match(logs[0], /status=unavailable reason=timeout durationMs=10000$/);
	codex.gate.resolve();
});

test("stale after a failed refresh (same account) until 10 minutes, then unavailable", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const good = await readQuota("codex");
	assert.equal(good.status, "ok");

	codex.failWith = new QuotaFailure("http_error");
	t.mock.timers.tick(61_000);
	const stale = await readQuota("codex");
	assert.equal(codex.calls, 2);
	assert.equal(stale.status, "stale");
	assert.equal(stale.reason, "http_error");
	assert.equal(stale.accountKey, good.accountKey);
	assert.deepEqual(stale.windows, good.windows, "the last good windows");
	assert.equal(stale.fetchedAt, good.fetchedAt);
	assert.equal(stale.ageSeconds, 61);
	assert.equal(stale.plan, good.plan);

	t.mock.timers.tick(599_000 - 61_000);
	const stillStale = await readQuota("codex", { refresh: true });
	assert.equal(stillStale.status, "stale");
	assert.equal(stillStale.ageSeconds, 599);

	// Two seconds later the cached failure (within its TTL, no new call) has
	// outlived the stale limit: unavailable, no windows.
	t.mock.timers.tick(2_000);
	const callsBefore = codex.calls;
	const gone = await readQuota("codex");
	assert.equal(codex.calls, callsBefore, "served from the cached failure");
	assertUnavailable(gone, "http_error");
	assert.equal(gone.accountKey, good.accountKey);

	codex.failWith = null;
	const back = await readQuota("codex", { refresh: true });
	assert.equal(back.status, "ok");
	assert.equal(back.reason, null);
	assert.equal(back.fetchedAt, new Date(T0 + 601_000).toISOString());
});

test("fetchedAt is when the provider answered; ageSeconds counts from it", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	codex.gate = deferred();
	const called = codex.nextCall();
	const pending = readQuota("codex");
	await called;
	t.mock.timers.tick(2_000);
	codex.gate.resolve();
	const reading = await pending;
	assert.equal(reading.fetchedAt, "2026-12-19T10:00:02.000Z");
	assert.equal(reading.ageSeconds, 0);
	t.mock.timers.tick(30_500);
	const later = await readQuota("codex");
	assert.equal(later.fetchedAt, "2026-12-19T10:00:02.000Z");
	assert.equal(later.ageSeconds, 30);
	assert.equal(codex.calls, 1);
});

test("two accounts of one runner never share a reading, a call or a stale entry", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	codex.answer = answer([{ minutes: 300, pct: 10, reset: T0 / 1000 + 3600 }]);
	const a = await readQuota("codex");
	assert.equal(a.windows[0].usedPercent, 10);

	// Switch the login to B within A's TTL: B's own call and values at once.
	codex.accountId = "acct-B";
	codex.answer = answer([{ minutes: 300, pct: 77, reset: T0 / 1000 + 7200 }]);
	t.mock.timers.tick(1_000);
	const b = await readQuota("codex");
	assert.equal(codex.calls, 2);
	assert.notEqual(b.accountKey, a.accountKey);
	assert.equal(b.accountKey, quotaAccountKey("codex", "acct-B"));
	assert.equal(b.windows[0].usedPercent, 77);

	// Back to A: A's own cached reading, not B's.
	codex.accountId = "acct-A";
	const aAgain = await readQuota("codex");
	assert.equal(codex.calls, 2);
	assert.equal(aAgain.accountKey, a.accountKey);
	assert.equal(aAgain.windows[0].usedPercent, 10);

	// A new account C whose first read fails gets nothing of A or B.
	codex.accountId = "acct-C";
	codex.failWith = new QuotaFailure("rate_limited");
	const c = await readQuota("codex");
	assertUnavailable(c, "rate_limited");
	assert.equal(c.accountKey, quotaAccountKey("codex", "acct-C"));

	// B's own failure is stale with B's windows only.
	codex.accountId = "acct-B";
	const bStale = await readQuota("codex", { refresh: true });
	assert.equal(bStale.status, "stale");
	assert.equal(bStale.windows[0].usedPercent, 77);
	assert.equal(bStale.accountKey, b.accountKey);

	// No longer logged in: nobody's reading.
	codex.accountId = null;
	const none = await readQuota("codex");
	assertUnavailable(none, "not_logged_in");
	assert.equal(none.accountKey, null);
});

test("Claude and Codex never share entries, in-flight calls or errors", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	// Same account id on both runners: still two different keys.
	const codexReading = await readQuota("codex");
	const claudeReading = await readQuota("claude");
	assert.notEqual(codexReading.accountKey, claudeReading.accountKey);
	assert.equal(codex.calls, 1);
	assert.equal(claude.calls, 1);

	// A Claude call in flight does not hold a Codex read, and its failure does not touch Codex.
	claude.gate = deferred();
	claude.failWith = new QuotaFailure("token_expired");
	const claudeCalled = claude.nextCall();
	const claudePending = readQuota("claude", { refresh: true });
	await claudeCalled;
	const codexDuring = await readQuota("codex", { refresh: true });
	assert.equal(codexDuring.status, "ok");
	assert.equal(codex.calls, 2);
	claude.gate.resolve();
	const claudeFailed = await claudePending;
	assert.equal(claudeFailed.status, "stale");
	assert.equal(claudeFailed.reason, "token_expired");
	const codexAfter = await readQuota("codex");
	assert.equal(codexAfter.status, "ok");
	assert.equal(codexAfter.fetchedAt, codexDuring.fetchedAt);

	// And the reverse.
	codex.failWith = new QuotaFailure("cli_missing");
	claude.failWith = null;
	claude.gate = null;
	const claudeOk = await readQuota("claude", { refresh: true });
	const codexFailed = await readQuota("codex", { refresh: true });
	assert.equal(codexFailed.reason, "cli_missing");
	const claudeAfter = await readQuota("claude");
	assert.equal(claudeAfter.status, "ok");
	assert.equal(claudeAfter.fetchedAt, claudeOk.fetchedAt);
});

test("unavailable readings have no windows and a reason code; nothing leaks from errors", async () => {
	// Nobody logged in: no provider call, no accountKey.
	codex.accountId = null;
	const notLoggedIn = await readQuota("codex");
	assertUnavailable(notLoggedIn, "not_logged_in");
	assert.equal(notLoggedIn.accountKey, null);
	assert.equal(notLoggedIn.plan, null);
	assert.equal(codex.calls, 0);

	// A login the provider can't be asked for: accountKey, no call.
	codex.accountId = "acct-A";
	codex.identityReason = "unsupported_auth";
	const apiKey = await readQuota("codex");
	assertUnavailable(apiKey, "unsupported_auth");
	assert.equal(apiKey.accountKey, quotaAccountKey("codex", "acct-A"));
	assert.equal(codex.calls, 0);
	codex.identityReason = undefined;

	// identify() failing: its reason, or provider_error for anything else — never its message.
	codex.identityThrows = new QuotaFailure("malformed");
	assertUnavailable(await readQuota("codex"), "malformed");
	codex.identityThrows = new Error(`cannot parse auth.json near ${FAKE_TOKEN} for ${FAKE_EMAIL}`);
	const identifyCrash = await readQuota("codex");
	assertUnavailable(identifyCrash, "provider_error");
	codex.identityThrows = undefined;

	// fetchRaw failing with a raw error: provider_error, message dropped.
	codex.failWith = new Error(`HTTP 500 body: {"token":"${FAKE_TOKEN}","email":"${FAKE_EMAIL}"}`);
	const crash = await readQuota("codex", { refresh: true });
	assertUnavailable(crash, "provider_error");
	codex.failWith = null;

	// Answers that do not validate are malformed, never a limit.
	const malformedAnswers: unknown[] = [
		"not json at all",
		{ windows: "nope" },
		answer([{ minutes: 300, pct: "90%", reset: T0 / 1000 }]),
		answer([{ minutes: 300, pct: Number.NaN, reset: T0 / 1000 }]),
		answer([{ minutes: 300, pct: -1, reset: T0 / 1000 }]),
	];
	for (const bad of malformedAnswers) {
		claude.answer = bad;
		const reading = await readQuota("claude", { refresh: true });
		assertUnavailable(reading, "malformed");
	}
	// A parse that returns a window inconsistent with its kind, or a bad reset, is rejected by the core.
	const badParses: unknown[] = [
		{ windows: [{ kind: "weekly", scope: null, usedPercent: 5, resetsAt: null, windowMinutes: 300 }] },
		{ windows: [{ kind: "monthly", scope: null, usedPercent: 5, resetsAt: null, windowMinutes: null }] },
		{ windows: [{ kind: "weekly", scope: null, usedPercent: 5, resetsAt: "tomorrow", windowMinutes: null }] },
		{ windows: [{ kind: "weekly", scope: "a@b.invalid", usedPercent: 5, resetsAt: null, windowMinutes: null }] },
		{ windows: [{ kind: "weekly", usedPercent: 5, resetsAt: null, windowMinutes: null }] },
	];
	for (const parsed of badParses) {
		claude.provider.parse = () => parsed as ParsedQuota;
		assertUnavailable(await readQuota("claude", { refresh: true }), "malformed");
	}

	// Every reason code a provider raises comes back as is.
	claude.provider.parse = fakeParse;
	for (const reason of QUOTA_REASONS) {
		claude.failWith = new QuotaFailure(reason);
		const reading = await readQuota("claude", { refresh: true });
		assertUnavailable(reading, reason);
	}

	// The placeholder provider (until the real readers are wired) is unavailable / provider_error.
	_quotaImpl.providers.codex = placeholderQuotaProvider("codex");
	const placeholder = await readQuota("codex");
	assertUnavailable(placeholder, "provider_error");
	assert.equal(placeholder.source, "codex-app-server");

	const everything = JSON.stringify(logs);
	assert.ok(!everything.includes(FAKE_TOKEN) && !everything.includes(FAKE_EMAIL) && !everything.includes("acct-"));
	for (const line of logs) assert.match(line, LOG_LINE);
});

test("readQuota rejects a runner outside QUOTA_RUNNERS (a caller bug, not a provider problem)", async () => {
	await assert.rejects(readQuota("cursor" as QuotaRunner), TypeError);
});

test("an answer with no usable window is malformed and keeps the last good reading as the stale fallback", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const good = await readQuota("codex");
	assert.equal(good.status, "ok");
	codex.answer = answer([{ minutes: 1440, pct: 5, reset: null }]); // only an unsupported length: no usable window
	t.mock.timers.tick(5_000);
	const empty = await readQuota("codex", { refresh: true });
	assert.equal(empty.status, "stale");
	assert.equal(empty.reason, "malformed");
	assert.deepEqual(empty.windows, good.windows, "the last good windows, not an empty ok");
	assert.equal(empty.fetchedAt, good.fetchedAt);
	codex.accountId = "acct-new";
	assertUnavailable(await readQuota("codex"), "malformed");
});

test("identifier-shaped plan or scope strings never reach a reading", async () => {
	assert.equal(isQuotaPlan("max"), true);
	assert.equal(isQuotaPlan("self_serve_business_usage_based"), true);
	assert.equal(isQuotaScope("gpt-5.3-codex-spark"), true);
	assert.equal(isQuotaScope("opus"), true);
	const identifiers = [
		"123e4567-e89b-12d3-a456-426614174000",
		"sk-ant-oat01-abcdef",
		"ghp_abcdefgh",
		"eyJhbGciOiJIUzI1NiJ9",
		"user@example.invalid",
		"a1b2c3d4e5f6a7b8",
		"acct-12345678",
		"x/y",
		"9max",
	];
	for (const value of identifiers) {
		assert.equal(isQuotaPlan(value), false, value);
		assert.equal(isQuotaScope(value), false, value);
	}
	// A plan that looks like an id is dropped (the local plan is used instead).
	codex.provider.parse = () => ({ windows: [{ kind: "five_hour", scope: null, usedPercent: 1, resetsAt: null, windowMinutes: 300 }], plan: "123e4567-e89b-12d3-a456-426614174000" });
	const reading = await readQuota("codex");
	assert.equal(reading.status, "ok");
	assert.equal(reading.plan, "pro");
	// A scope that looks like a credential makes the answer malformed instead of showing it.
	codex.provider.parse = () => ({ windows: [{ kind: "weekly", scope: "sk-ant-oat01-abcdef", usedPercent: 1, resetsAt: null, windowMinutes: 10080 }] });
	codex.accountId = "acct-scope";
	const scoped = await readQuota("codex");
	assertUnavailable(scoped, "malformed");
	assert.ok(!JSON.stringify(scoped).includes("sk-ant"));
});

test("reset strings must be ISO 8601 with a time zone", () => {
	assert.equal(isoFromProviderTime("2026-12-19T21:19:19+02:00"), "2026-12-19T19:19:19.000Z");
	assert.equal(isoFromProviderTime("2026-12-19T19:19:19Z"), "2026-12-19T19:19:19.000Z");
	assert.equal(isoFromProviderTime("2026-12-19T19:19:19.123456+00:00"), "2026-12-19T19:19:19.123Z");
	for (const bad of ["0", "2026", "2026-12-19", "Sat Dec 19 2026", "2026-12-19T19:19:19", "tomorrow", ""]) {
		assert.throws(
			() => isoFromProviderTime(bad),
			(err: unknown) => err instanceof QuotaFailure && err.reason === "malformed",
			bad,
		);
	}
});

test("ageQuotaReading: ageSeconds as of now, and a stale reading past the stale limit becomes unavailable", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const good = await readQuota("codex");
	t.mock.timers.tick(12_000);
	const aged = ageQuotaReading(good);
	assert.equal(aged.ageSeconds, 12);
	assert.equal(aged.status, "ok");
	assert.equal(good.ageSeconds, 0, "the original reading is not changed");

	codex.failWith = new QuotaFailure("timeout");
	t.mock.timers.tick(60_000);
	const stale = await readQuota("codex", { refresh: true });
	assert.equal(stale.status, "stale");
	t.mock.timers.tick(600_000 - 72_000 - 1_000);
	assert.equal(ageQuotaReading(stale).status, "stale");
	t.mock.timers.tick(1_000);
	const gone = ageQuotaReading(stale);
	assertUnavailable(gone, "timeout");
	assert.equal(gone.accountKey, stale.accountKey);
	const unavailable = { ...gone };
	assert.deepEqual(ageQuotaReading(unavailable), unavailable, "an unavailable reading is returned as is");
});

// ---------------------------------------------------------------------------
// quota-simulation.json

const SIM_SECRETS = { accessToken: "QA-SECRET-token-0001", refreshToken: "QA-SECRET-refresh-0002", email: "qa-user@example.invalid", accountId: "QA-ACCOUNT-ID-0003" };

test("simulation file: ignored when absent, applied when present, through the real parse", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const real = await readQuota("codex");
	assert.equal(real.source, "codex-app-server");
	assert.equal(codex.calls, 1);

	writeSimulation({
		codex: {
			accountId: "QA-account-A",
			plan: "plus",
			credentials: SIM_SECRETS,
			answer: answer(
				[
					{ minutes: 300, pct: 42, reset: T0 / 1000 + 7200 },
					{ minutes: 10080, pct: 91, reset: T0 / 1000 + 3 * 86400 },
				],
				{ email: SIM_SECRETS.email, account_id: SIM_SECRETS.accountId },
			),
		},
	});
	const simulated = await readQuota("codex");
	assert.equal(simulated.source, "simulated");
	assert.equal(simulated.status, "ok");
	assert.equal(simulated.plan, "plus");
	assert.equal(simulated.accountKey, quotaAccountKey("codex", "QA-account-A"));
	assert.deepEqual(
		simulated.windows.map((w) => [w.kind, w.usedPercent, w.resetsAt, w.windowMinutes]),
		[
			["five_hour", 42, "2026-12-19T12:00:00.000Z", 300],
			["weekly", 91, "2026-12-22T10:00:00.000Z", 10080],
		],
	);
	assert.equal(codex.calls, 1, "the real provider was not asked");
	assert.equal(codex.parses, 2, "the simulated answer went through the real parse");

	// A runner the file does not name keeps its real provider.
	const claudeReading = await readQuota("claude");
	assert.equal(claudeReading.source, "claude-oauth-usage");
	assert.equal(claude.calls, 1);

	// Removed: back to the real account's reading.
	fs.rmSync(quotaSimulationPath());
	const realAgain = await readQuota("codex");
	assert.equal(realAgain.source, "codex-app-server");
	assert.equal(realAgain.accountKey, real.accountKey);

	const everything = JSON.stringify([real, simulated, claudeReading, realAgain]) + JSON.stringify(logs);
	for (const secret of [...Object.values(SIM_SECRETS), "QA-account-A"]) assert.ok(!everything.includes(secret), secret);
});

test("simulation file: failures, delay, timeout and the two accounts", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
	const ok = answer([{ minutes: 300, pct: 5, reset: T0 / 1000 + 3600 }]);
	const cases: Array<[Record<string, unknown>, QuotaReason]> = [
		[{ failure: "not_logged_in", accountId: "QA-account-A" }, "not_logged_in"],
		[{}, "not_logged_in"],
		[{ accountId: "QA-account-A", failure: "token_expired" }, "token_expired"],
		[{ accountId: "QA-account-A", httpStatus: 429 }, "rate_limited"],
		[{ accountId: "QA-account-A", httpStatus: 500 }, "http_error"],
		[{ accountId: "QA-account-A", httpStatus: 401 }, "token_expired"],
		[{ accountId: "QA-account-A", failure: "malformed", answer: ok }, "malformed"],
		[{ accountId: "QA-account-A", answer: { limits: [{ minutes: 300, pct: "lots", reset: 1 }] } }, "malformed"],
		[{ accountId: "QA-account-A" }, "malformed"],
		[{ accountId: "QA-account-A", failure: "cli_missing" }, "cli_missing"],
	];
	for (const [entry, reason] of cases) {
		writeSimulation({ claude: { credentials: SIM_SECRETS, ...entry } });
		const reading = await readQuota("claude", { refresh: true });
		assertUnavailable(reading, reason);
		assert.equal(reading.source, "simulated");
		if (reason === "not_logged_in") assert.equal(reading.accountKey, null);
		else assert.equal(reading.accountKey, quotaAccountKey("claude", "QA-account-A"));
	}
	assert.equal(claude.calls, 0, "the real Claude provider was never asked");

	// delayMs: the answer comes after the delay.
	writeSimulation({ codex: { accountId: "QA-account-A", delayMs: 1500, answer: ok } });
	let settled = false;
	const delayed = readQuota("codex", { refresh: true }).then((r) => {
		settled = true;
		return r;
	});
	await flush();
	t.mock.timers.tick(1_499);
	await flush();
	assert.equal(settled, false);
	t.mock.timers.tick(1);
	const afterDelay = await delayed;
	assert.equal(afterDelay.status, "ok");
	assert.equal(afterDelay.fetchedAt, new Date(T0 + 1_500).toISOString());

	// A delay beyond the (shortened) timeout, and "timeout": unavailable / timeout after timeoutMs.
	for (const entry of [{ delayMs: 5_000 }, { failure: "timeout" }]) {
		writeSimulation({ timeoutMs: 1_000, codex: { accountId: "QA-account-T", answer: ok, ...entry } });
		const pending = readQuota("codex", { refresh: true });
		await flush();
		t.mock.timers.tick(1_000);
		const timedOut = await pending;
		assertUnavailable(timedOut, "timeout");
	}

	// Two simulated accounts: switching serves each one's own values at once.
	writeSimulation({ codex: { accountId: "QA-account-A", answer: answer([{ minutes: 300, pct: 11, reset: null }]) } });
	const a = await readQuota("codex", { refresh: true });
	writeSimulation({ codex: { accountId: "QA-account-B", answer: answer([{ minutes: 300, pct: 88, reset: null }]) } });
	const b = await readQuota("codex");
	assert.notEqual(a.accountKey, b.accountKey);
	assert.equal(b.windows[0].usedPercent, 88);
	writeSimulation({ codex: { accountId: "QA-account-A", answer: answer([{ minutes: 300, pct: 11, reset: null }]) } });
	const aAgain = await readQuota("codex");
	assert.equal(aAgain.accountKey, a.accountKey);
	assert.equal(aAgain.windows[0].usedPercent, 11);
	assert.equal(codex.calls, 0, "the real Codex provider was never asked");

	const everything = JSON.stringify(logs);
	for (const secret of [...Object.values(SIM_SECRETS), "QA-account-A", "QA-account-B"]) assert.ok(!everything.includes(secret), secret);
});

test("simulation file: TTL and stale-limit overrides shorten the defaults only while it exists", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const entry = { accountId: "QA-account-A", answer: answer([{ minutes: 300, pct: 20, reset: null }]) };
	writeSimulation({ ttlSeconds: 2, staleLimitSeconds: 5, codex: entry });
	const first = await readQuota("codex");
	t.mock.timers.tick(1_999);
	assert.equal((await readQuota("codex")).fetchedAt, first.fetchedAt, "within the 2 s TTL");
	t.mock.timers.tick(1);
	const second = await readQuota("codex");
	assert.notEqual(second.fetchedAt, first.fetchedAt, "a new call after the 2 s TTL");

	writeSimulation({ ttlSeconds: 2, staleLimitSeconds: 5, codex: { ...entry, httpStatus: 500 } });
	t.mock.timers.tick(4_000);
	const stale = await readQuota("codex", { refresh: true });
	assert.equal(stale.status, "stale");
	assert.equal(stale.reason, "http_error");
	assert.equal(stale.windows[0].usedPercent, 20);
	t.mock.timers.tick(1_000);
	assertUnavailable(await readQuota("codex", { refresh: true }), "http_error");

	// Overrides can't lengthen: a TTL of an hour still expires after 60 s.
	writeSimulation({ ttlSeconds: 3600, codex: entry });
	const long = await readQuota("codex", { refresh: true });
	t.mock.timers.tick(60_000);
	assert.notEqual((await readQuota("codex")).fetchedAt, long.fetchedAt);

	// Without the file the defaults are back: a real reading stays cached for 60 s.
	fs.rmSync(quotaSimulationPath());
	const real = await readQuota("codex");
	t.mock.timers.tick(30_000);
	assert.equal((await readQuota("codex")).fetchedAt, real.fetchedAt);
	assert.equal(codex.calls, 1);
});

test("a simulation file that cannot be checked (not just absent) never falls back to the real accounts", async () => {
	// A symlink to itself: stat fails with ELOOP (as it would with EACCES or EIO), even as root.
	fs.symlinkSync(path.basename(quotaSimulationPath()), quotaSimulationPath());
	try {
		for (const runner of QUOTA_RUNNERS) {
			const reading = await readQuota(runner, { refresh: true });
			assertUnavailable(reading, "provider_error");
			assert.equal(reading.source, "simulated");
		}
		assert.equal(codex.calls + claude.calls + copilot.calls, 0, "no real provider was asked");
		assert.equal(logs.length, 1);
		assert.match(logs[0], /^quota simulation file is invalid/);
	} finally {
		fs.rmSync(quotaSimulationPath(), { force: true });
	}
});

test("an invalid simulation file never falls back to the real accounts", async () => {
	for (const content of ["{ not json", "[]", JSON.stringify({ ttlSeconds: -1 }), JSON.stringify({ timeoutMs: "fast" })]) {
		_quotaImpl.reset();
		logs = [];
		writeSimulation(content);
		for (const runner of QUOTA_RUNNERS) {
			const reading = await readQuota(runner, { refresh: true });
			assertUnavailable(reading, "provider_error");
			assert.equal(reading.source, "simulated");
			assert.equal(reading.accountKey, null);
		}
		assert.equal(logs.length, 1, "one warning per file version");
		assert.match(logs[0], /^quota simulation file is invalid/);
	}
	// A bad entry only affects its own runner.
	_quotaImpl.reset();
	writeSimulation({ codex: { accountId: 42 }, claude: { accountId: "QA-account-A", answer: answer([{ minutes: 300, pct: 3, reset: null }]) } });
	assertUnavailable(await readQuota("codex"), "provider_error");
	assert.equal((await readQuota("claude")).status, "ok");
	assert.equal(codex.calls + claude.calls + copilot.calls, 0);
});

/**
 * The Codex quota provider (quota-codex.ts): parsing of the
 * `account/rateLimits/read` result, the local identity, the app-server call
 * over a FAKE child process, and the wiring into readQuota("codex") and the
 * quota simulation.
 *
 * Never the real codex: the spawn seam returns a scripted fake child, the
 * binary lookup is faked, CODEX_HOME and TARGET_HOME are throwaway dirs, and
 * every credential below is a fake string.
 */
import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { beforeEach, test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-codex-"));
const codexDir = path.join(tmpHome, "codex-home");
process.env.TARGET_HOME = path.join(tmpHome, "target");
process.env.CODEX_HOME = codexDir;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude-config");
// A hub-side secret that must not be handed to the codex child.
process.env.TARGET_FAKE_HUB_SECRET = "FAKE-HUB-SECRET-0009";
fs.mkdirSync(process.env.TARGET_HOME, { recursive: true });

const { _codexQuotaImpl, codexHome, codexQuotaProvider, fetchCodexRateLimits, parseCodexRateLimits, readCodexIdentity } = await import(
	"./quota-codex.ts"
);
const { QuotaFailure, _quotaImpl, isoFromProviderTime, quotaAccountKey, quotaSimulationPath, readQuota } = await import("./quota.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaReason = import("./quota.ts").QuotaReason;

const FIXTURE = JSON.parse(fs.readFileSync(new URL("./fixtures/quota/codex-rate-limits-read.json", import.meta.url), "utf8")) as Record<
	string,
	unknown
>;
const fixture = (): Record<string, any> => structuredClone(FIXTURE);

const FAKE_ID_A = "FAKE-CODEX-ACCOUNT-A-0001";
const FAKE_ID_B = "FAKE-CODEX-ACCOUNT-B-0002";
const FAKE_EMAIL = "fake-codex-user@example.invalid";
const FAKE_ACCESS = "FAKE-ACCESS-TOKEN-0003";
const FAKE_REFRESH = "FAKE-REFRESH-TOKEN-0004";
const FAKE_RESPONSE_ID = "FAKE-RESPONSE-ACCOUNT-ID-0005";
const FAKE_STDERR = "FAKE-STDERR-NOISE-0006 token=FAKE-ACCESS-TOKEN-0003";
const FAKE_RAW_ERROR = "FAKE-RAW-ERROR-TEXT-0007";
const SECRETS = [FAKE_ID_A, FAKE_ID_B, FAKE_EMAIL, FAKE_ACCESS, FAKE_REFRESH, FAKE_RESPONSE_ID, FAKE_STDERR, FAKE_RAW_ERROR, "FAKE-HUB-SECRET-0009"];

// ---------------------------------------------------------------------------
// Fake auth.json

function fakeJwt(claims: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none" })}.${encode(claims)}.fake-signature`;
}

function chatgptAuth(accountId: string, plan = "plus", overrides: { accessToken?: string; lastRefresh?: string } = {}): Record<string, unknown> {
	return {
		auth_mode: "chatgpt",
		OPENAI_API_KEY: null,
		tokens: {
			id_token: fakeJwt({
				email: FAKE_EMAIL,
				"https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan, chatgpt_user_id: "FAKE-USER-ID" },
			}),
			access_token: overrides.accessToken ?? FAKE_ACCESS,
			refresh_token: FAKE_REFRESH,
			account_id: accountId,
		},
		// A recent refresh, so codex has no reason to renew the login (see the freshness test).
		last_refresh: overrides.lastRefresh ?? new Date().toISOString(),
	};
}

function writeAuth(content: unknown, home = codexDir): void {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "auth.json"), typeof content === "string" ? content : JSON.stringify(content));
}

// ---------------------------------------------------------------------------
// Fake `codex app-server` child

type Message = Record<string, any>;
type Responder = (message: Message, child: FakeChild) => void;

class FakeChild extends EventEmitter {
	stdin: Writable;
	stdout = new PassThrough();
	stderr = new PassThrough();
	pid: number | undefined = undefined;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	received: Message[] = [];
	kills: string[] = [];
	exitOnKill = true;
	exiting = false;

	constructor(respond: Responder) {
		super();
		let pending = "";
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				pending += chunk.toString();
				let newline: number;
				while ((newline = pending.indexOf("\n")) >= 0) {
					const message = JSON.parse(pending.slice(0, newline)) as Message;
					pending = pending.slice(newline + 1);
					this.received.push(message);
					respond(message, this);
				}
				callback();
			},
		});
	}

	send(message: unknown): void {
		this.stdout.write(`${JSON.stringify(message)}\n`);
	}

	exit(code: number): void {
		this.exitCode = code;
		this.stdout.end();
		this.emit("exit", code, null);
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		this.kills.push(signal);
		if (this.exitOnKill && this.exitCode === null && this.signalCode === null && !this.exiting) {
			// Like a real process: the exit is reported later, not inside kill().
			this.exiting = true;
			setImmediate(() => {
				this.signalCode = signal;
				this.stdout.end();
				this.emit("exit", null, signal);
			});
		}
		return true;
	}
}

/** A well-behaved app-server: answers initialize, adds noise, and answers the read with `read`. */
function appServer(read: (message: Message) => Message | null): Responder {
	return (message, child) => {
		if (message.method === "initialize") {
			child.stderr.write(`${FAKE_STDERR}\n`);
			child.send({ id: message.id, result: { userAgent: "fake", codexHome: "/fake", platformFamily: "unix", platformOs: "linux" } });
			child.send({ method: "configWarning", params: { message: "fake warning" } });
			child.stdout.write("this line is not JSON\n");
			return;
		}
		if (message.method === "account/rateLimits/read") {
			const answer = read(message);
			if (answer) child.send({ id: message.id, ...answer });
		}
	};
}

const answering = (result: unknown): Responder => appServer(() => ({ result }));

interface SpawnCall {
	command: string;
	args: string[];
	options: SpawnOptions;
}

let spawnCalls: SpawnCall[];
let children: FakeChild[];
let responder: Responder;
let logs: string[];

beforeEach(() => {
	_quotaImpl.reset();
	_quotaImpl.providers.codex = codexQuotaProvider;
	logs = [];
	_quotaImpl.log = (line) => {
		logs.push(line);
	};
	spawnCalls = [];
	children = [];
	responder = answering(fixture());
	_codexQuotaImpl.findCodex = () => "/fake/bin/codex";
	_codexQuotaImpl.spawn = (command, args, options) => {
		spawnCalls.push({ command, args: [...args], options });
		const child = new FakeChild(responder);
		children.push(child);
		return child as unknown as ChildProcess;
	};
	fs.rmSync(codexDir, { recursive: true, force: true });
	fs.rmSync(quotaSimulationPath(), { force: true });
	writeAuth(chatgptAuth(FAKE_ID_A));
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function assertNoSecrets(value: unknown): void {
	const text = JSON.stringify(value);
	for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

function assertUnavailable(reading: QuotaReading, reason: QuotaReason): void {
	assert.equal(reading.status, "unavailable");
	assert.equal(reading.reason, reason);
	assert.deepEqual(reading.windows, []);
}

async function rejectsWith(promise: Promise<unknown>, reason: QuotaReason): Promise<void> {
	await assert.rejects(promise, (err: unknown) => err instanceof QuotaFailure && err.reason === reason && err.message === reason);
}

const ISO_5H = "2026-12-19T19:19:19.000Z";
const ISO_WEEK = "2026-12-22T22:22:41.000Z";

// ---------------------------------------------------------------------------
// Parsing

test("valid answer (fixture of the real shape): both windows, usedPercent unchanged, resetsAt in ISO UTC, plan", () => {
	const parsed = parseCodexRateLimits(fixture());
	assert.deepEqual(parsed, {
		windows: [
			{ kind: "five_hour", scope: null, usedPercent: 29, resetsAt: ISO_5H, windowMinutes: 300 },
			{ kind: "weekly", scope: null, usedPercent: 9, resetsAt: ISO_WEEK, windowMinutes: 10080 },
		],
		plan: "plus",
	});
	const exact = fixture();
	exact.rateLimits.primary.usedPercent = 90.4;
	exact.rateLimits.secondary.usedPercent = 101;
	assert.deepEqual(
		parseCodexRateLimits(exact).windows.map((w) => w.usedPercent),
		[90.4, 101],
	);
	const withId = fixture();
	withId.accountId = FAKE_RESPONSE_ID;
	assertNoSecrets(parseCodexRateLimits(withId));
	const unknownPlan = fixture();
	unknownPlan.rateLimits.planType = "unknown";
	assert.equal(parseCodexRateLimits(unknownPlan).plan, null);
});

test("only one window reported: only that window", () => {
	const fiveHourOnly = fixture();
	fiveHourOnly.rateLimits.secondary = null;
	assert.deepEqual(
		parseCodexRateLimits(fiveHourOnly).windows.map((w) => w.kind),
		["five_hour"],
	);
	const weeklyOnly = fixture();
	weeklyOnly.rateLimits.primary = null;
	assert.deepEqual(
		parseCodexRateLimits(weeklyOnly).windows.map((w) => [w.kind, w.usedPercent]),
		[["weekly", 9]],
	);
});

test("missing windows or a missing snapshot is malformed", () => {
	const noWindows = fixture();
	noWindows.rateLimits.primary = null;
	noWindows.rateLimits.secondary = null;
	const noKeys = fixture();
	delete noKeys.rateLimits.primary;
	delete noKeys.rateLimits.secondary;
	const noSnapshot = fixture();
	delete noSnapshot.rateLimits;
	const nullSnapshot = fixture();
	nullSnapshot.rateLimits = null;
	for (const bad of [noWindows, noKeys, noSnapshot, nullSnapshot, null, "text", [], 42]) {
		assert.throws(
			() => parseCodexRateLimits(bad),
			(err: unknown) => err instanceof QuotaFailure && err.reason === "malformed",
		);
	}
});

test("wrong types are malformed", () => {
	const mutations: Array<(r: Record<string, any>) => void> = [
		(r) => (r.rateLimits.primary.usedPercent = "29"),
		(r) => (r.rateLimits.primary.usedPercent = null),
		(r) => (r.rateLimits.secondary.windowDurationMins = "10080"),
		(r) => (r.rateLimits.primary.resetsAt = "soon"),
		(r) => (r.rateLimits.primary.resetsAt = {}),
		(r) => delete r.rateLimits.primary.resetsAt,
		(r) => delete r.rateLimits.primary.windowDurationMins,
		(r) => (r.rateLimits.primary = "29%"),
		(r) => (r.rateLimitsByLimitId = "codex"),
		(r) => (r.rateLimitsByLimitId.other = 5),
	];
	for (const mutate of mutations) {
		const bad = fixture();
		mutate(bad);
		assert.throws(
			() => parseCodexRateLimits(bad),
			(err: unknown) => err instanceof QuotaFailure && err.reason === "malformed",
			mutate.toString(),
		);
	}
});

test("other window lengths are left out; other buckets become model-scoped windows", () => {
	const odd = fixture();
	odd.rateLimits.primary.windowDurationMins = 1440;
	odd.rateLimits.secondary.windowDurationMins = null;
	odd.rateLimits.secondary = { usedPercent: 3, windowDurationMins: null, resetsAt: null };
	assert.deepEqual(parseCodexRateLimits(odd).windows, [], "1440 and unknown lengths are not guessed");

	const buckets = fixture();
	buckets.rateLimitsByLimitId.codex_spark = {
		...structuredClone(buckets.rateLimits),
		limitId: "codex_spark",
		normalModelSlug: "gpt-5.3-codex-spark",
		primary: { usedPercent: 95, windowDurationMins: 300, resetsAt: 1797707959 },
		secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797978161 },
	};
	buckets.rateLimitsByLimitId.codex_other = {
		...structuredClone(buckets.rateLimits),
		limitId: "codex_other",
		secondary: null,
		primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null },
	};
	buckets.rateLimitsByLimitId["bad/name"] = { ...structuredClone(buckets.rateLimits), limitId: "bad/name", limitName: "a/b" };
	const parsed = parseCodexRateLimits(buckets);
	assert.deepEqual(
		parsed.windows.map((w) => [w.kind, w.scope, w.usedPercent, w.resetsAt]),
		[
			["five_hour", null, 29, ISO_5H],
			["weekly", null, 9, ISO_WEEK],
			["five_hour", "gpt-5.3-codex-spark", 95, ISO_5H],
			["weekly", "gpt-5.3-codex-spark", 40, ISO_WEEK],
			["five_hour", "codex_other", 12, null],
		],
		"the main bucket is not repeated; an unsafe bucket name is left out",
	);
});

test("resetsAt: epoch seconds, epoch milliseconds and ISO input all become ISO UTC", () => {
	assert.equal(isoFromProviderTime(1797707959), ISO_5H);
	assert.equal(isoFromProviderTime(1797707959000), ISO_5H);
	assert.equal(isoFromProviderTime("2026-12-19T21:19:19+02:00"), ISO_5H);
	assert.equal(isoFromProviderTime(null), null);
	const iso = fixture();
	iso.rateLimits.primary.resetsAt = "2026-12-19T21:19:19+02:00";
	assert.equal(parseCodexRateLimits(iso).windows[0].resetsAt, ISO_5H);
});

// ---------------------------------------------------------------------------
// Identity

test("identity from auth.json: account id, plan, not logged in, API key and broken files", () => {
	assert.equal(codexHome(), codexDir);
	const ok = readCodexIdentity();
	assert.equal(ok.accountId, FAKE_ID_A);
	assert.equal(ok.plan, "plus");
	assert.equal(ok.reason, undefined);
	assert.deepEqual(ok.credential, { home: codexDir }, "only the home dir is carried, never a token");

	const fromClaim = chatgptAuth(FAKE_ID_B, "pro") as { tokens: Record<string, unknown> };
	delete fromClaim.tokens.account_id;
	writeAuth(fromClaim);
	assert.equal(readCodexIdentity().accountId, FAKE_ID_B, "falls back to the id_token claim");
	assert.equal(readCodexIdentity().plan, "pro");

	const cases: Array<[unknown, QuotaReason]> = [
		[{ auth_mode: "apikey", OPENAI_API_KEY: "FAKE-API-KEY", tokens: null }, "unsupported_auth"],
		[{ OPENAI_API_KEY: "FAKE-API-KEY" }, "unsupported_auth"],
		[{ auth_mode: "headers", tokens: { account_id: FAKE_ID_A } }, "unsupported_auth"],
		[{ auth_mode: "chatgpt", tokens: { access_token: FAKE_ACCESS } }, "malformed"],
		[{}, "not_logged_in"],
		["{ not json", "malformed"],
		["[]", "malformed"],
	];
	for (const [content, reason] of cases) {
		writeAuth(content);
		const identity = readCodexIdentity();
		assert.equal(identity.accountId, null, JSON.stringify(content));
		assert.equal(identity.reason, reason, JSON.stringify(content));
	}
	fs.rmSync(path.join(codexDir, "auth.json"));
	assert.deepEqual(readCodexIdentity(), { accountId: null, reason: "not_logged_in" });
});

// ---------------------------------------------------------------------------
// The app-server call (fake child)

test("the app-server call: initialize → initialized → account/rateLimits/read, same CODEX_HOME, child closed", async () => {
	const result = await fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal);
	assert.deepEqual(result, FIXTURE);
	assert.equal(spawnCalls.length, 1);
	const call = spawnCalls[0];
	assert.equal(call.command, "/fake/bin/codex");
	assert.deepEqual(call.args, ["app-server"], "no credential on the command line");
	assert.equal(call.options.env?.CODEX_HOME, codexDir);
	assert.equal(call.options.env?.TARGET_FAKE_HUB_SECRET, undefined, "hub secrets stay in the hub");
	assertNoSecrets(call.options.env);
	assert.deepEqual(call.options.stdio, ["pipe", "pipe", "pipe"]);

	const child = children[0];
	assert.deepEqual(
		child.received.map((m) => [m.id ?? null, m.method]),
		[
			[1, "initialize"],
			[null, "initialized"],
			[2, "account/rateLimits/read"],
		],
	);
	assert.equal(child.received[0].params.clientInfo.name, "target_hub");
	assert.deepEqual(child.received[2].params, { excludeResetCreditDetails: true });
	assert.equal(child.stdin.writableEnded, true, "stdin closed");
	assert.deepEqual(child.kills, ["SIGTERM"], "the child is closed after the answer");
});

test("codex binary missing → cli_missing", async () => {
	_codexQuotaImpl.findCodex = () => null;
	await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), "cli_missing");
	assert.equal(spawnCalls.length, 0);

	_codexQuotaImpl.findCodex = () => "/fake/bin/codex";
	responder = () => {};
	const pending = fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal);
	children[0].emit("error", Object.assign(new Error("spawn /fake/bin/codex ENOENT"), { code: "ENOENT" }));
	await rejectsWith(pending, "cli_missing");

	_codexQuotaImpl.spawn = () => {
		throw new Error("spawn failed");
	};
	await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), "cli_missing");
});

test("JSON-RPC errors map to rate_limited, token_expired or provider_error, and close the child", async () => {
	const cases: Array<[unknown, QuotaReason]> = [
		[{ code: -32603, message: `internal failure ${FAKE_RAW_ERROR}` }, "provider_error"],
		[{ code: -32000, message: "upstream answered 429 Too Many Requests" }, "rate_limited"],
		[{ code: -32000, message: "usage endpoint is rate limited, retry later" }, "rate_limited"],
		[{ code: -32000, message: "rate limit exceeded for this account" }, "rate_limited"],
		[{ code: -32000, message: "Your refresh token has expired. Please sign in again." }, "token_expired"],
		[{ code: -32000, message: "request failed", data: { status: 401, body: "unauthorized" } }, "token_expired"],
		[{ code: -32600, message: "codex account authentication required to read rate limits" }, "token_expired"],
	];
	for (const [error, reason] of cases) {
		responder = appServer(() => ({ error }));
		await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), reason);
		assert.deepEqual(children.at(-1)?.kills, ["SIGTERM"]);
	}
	// An error on initialize itself.
	responder = (message, child) => child.send({ id: message.id, error: { code: -32603, message: FAKE_RAW_ERROR } });
	await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), "provider_error");
});

test("a child that ends without answering, an answer without result, or a flood of output", async () => {
	responder = (message, child) => {
		if (message.method === "initialize") child.exit(1);
	};
	await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), "provider_error");

	responder = appServer(() => ({}));
	await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), "malformed");

	responder = (message, child) => {
		if (message.method === "initialize") child.stdout.write("x".repeat(1024 * 1024 + 10));
	};
	await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), "malformed");
	assert.deepEqual(children.at(-1)?.kills, ["SIGTERM"]);
});

test("timeout: no answer within 10 s → timeout, and the child is killed (SIGTERM, then SIGKILL)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-19T10:00:00.000Z") });
	responder = appServer(() => null); // never answers the read
	const pending = readQuota("codex");
	await flush();
	await flush();
	const child = children[0];
	child.exitOnKill = false; // a stubborn child: only SIGKILL takes it down
	assert.deepEqual(child.kills, []);
	t.mock.timers.tick(10_000);
	const reading = await pending;
	assertUnavailable(reading, "timeout");
	assert.equal(reading.accountKey, quotaAccountKey("codex", FAKE_ID_A));
	assert.deepEqual(child.kills, ["SIGTERM"]);
	assert.equal(child.stdin.writableEnded, true);
	t.mock.timers.tick(2_000);
	assert.deepEqual(child.kills, ["SIGTERM", "SIGKILL"]);
});

test("a login codex would renew is token_expired and codex is not started (the hub never causes a refresh)", async () => {
	const now = Math.floor(Date.now() / 1000);
	// Access token expired (or within a minute of it): no child.
	writeAuth(chatgptAuth(FAKE_ID_A, "plus", { accessToken: fakeJwt({ exp: now - 10 }) }));
	assert.deepEqual([readCodexIdentity().accountId, readCodexIdentity().reason], [FAKE_ID_A, "token_expired"]);
	writeAuth(chatgptAuth(FAKE_ID_A, "plus", { accessToken: fakeJwt({ exp: now + 30 }) }));
	assert.equal(readCodexIdentity().reason, "token_expired");
	// Last refreshed 8+ days ago: codex would renew it on start, so no child either.
	writeAuth(chatgptAuth(FAKE_ID_A, "plus", { accessToken: fakeJwt({ exp: now + 3600 }), lastRefresh: new Date(Date.now() - 9 * 86400_000).toISOString() }));
	assert.equal(readCodexIdentity().reason, "token_expired");
	const expired = await readQuota("codex", { refresh: true });
	assertUnavailable(expired, "token_expired");
	assert.equal(expired.accountKey, quotaAccountKey("codex", FAKE_ID_A));
	assert.equal(spawnCalls.length, 0, "codex was never started for a login it would renew");
	// A fresh login: the read goes ahead.
	writeAuth(chatgptAuth(FAKE_ID_A, "plus", { accessToken: fakeJwt({ exp: now + 3600 }), lastRefresh: new Date(Date.now() - 86400_000).toISOString() }));
	assert.equal(readCodexIdentity().reason, undefined);
	assert.equal((await readQuota("codex", { refresh: true })).status, "ok");
	assert.equal(spawnCalls.length, 1);
});

test("a login switched while codex starts is never filed under the previous account", async () => {
	responder = (message, child) => {
		if (message.method === "initialize") {
			child.send({ id: message.id, result: { userAgent: "fake" } });
			return;
		}
		if (message.method === "account/rateLimits/read") {
			// Account B logs in between identify() (A) and the answer.
			writeAuth(chatgptAuth(FAKE_ID_B, "pro"));
			const answer = fixture();
			answer.rateLimits.primary.usedPercent = 77;
			child.send({ id: message.id, result: answer });
		}
	};
	const reading = await readQuota("codex");
	assertUnavailable(reading, "provider_error");
	assert.equal(reading.accountKey, quotaAccountKey("codex", FAKE_ID_A));
	// B's own read (the login is now B) gets B's own key; A was never given B's windows.
	responder = answering(fixture());
	const b = await readQuota("codex");
	assert.equal(b.status, "ok");
	assert.equal(b.accountKey, quotaAccountKey("codex", FAKE_ID_B));
	writeAuth(chatgptAuth(FAKE_ID_A));
	const a = await readQuota("codex");
	assert.ok(a.windows.every((w) => w.usedPercent !== 77), "A never shows B's 77%");
});

test("the process group gets SIGKILL after the grace even when codex itself exited on SIGTERM", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	await fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal);
	const child = children[0];
	assert.deepEqual(child.kills, ["SIGTERM"]);
	await flush();
	assert.notEqual(child.signalCode, null, "codex exited on SIGTERM");
	t.mock.timers.tick(2_000);
	assert.deepEqual(child.kills, ["SIGTERM", "SIGKILL"], "what codex started in its group is killed too");
});

test("a stdout or stderr error ends the read as provider_error instead of crashing the hub", async () => {
	responder = (message, child) => {
		if (message.method === "initialize") setImmediate(() => child.stdout.emit("error", new Error("EPIPE")));
	};
	await rejectsWith(fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), "provider_error");
	assert.deepEqual(children.at(-1)?.kills, ["SIGTERM"]);
	responder = (message, child) => {
		if (message.method === "initialize") child.stderr.emit("error", new Error("EPIPE"));
		appServer(() => ({ result: fixture() }))(message, child);
	};
	assert.deepEqual(await fetchCodexRateLimits(readCodexIdentity(), new AbortController().signal), FIXTURE, "a stderr error is ignored");
});

test("an answer whose windows all have unsupported lengths is malformed, not an empty ok", async () => {
	const odd = fixture();
	odd.rateLimits.primary.windowDurationMins = 1440;
	odd.rateLimits.secondary.windowDurationMins = 60;
	responder = answering(odd);
	assertUnavailable(await readQuota("codex"), "malformed");
});

// ---------------------------------------------------------------------------
// Through readQuota("codex")

test("readQuota('codex'): an ok reading with a hashed account id and nothing raw", async () => {
	const answer = fixture();
	answer.accountId = FAKE_RESPONSE_ID;
	responder = answering(answer);
	const reading = await readQuota("codex");
	assert.equal(reading.status, "ok");
	assert.equal(reading.reason, null);
	assert.equal(reading.source, "codex-app-server");
	assert.equal(reading.plan, "plus");
	assert.equal(reading.accountKey, quotaAccountKey("codex", FAKE_ID_A));
	assert.match(reading.accountKey ?? "", /^[0-9a-f]{32}$/);
	assert.deepEqual(
		reading.windows.map((w) => [w.kind, w.usedPercent, w.resetsAt, w.windowMinutes]),
		[
			["five_hour", 29, ISO_5H, 300],
			["weekly", 9, ISO_WEEK, 10080],
		],
	);
	assertNoSecrets(reading);
	assertNoSecrets(logs);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /^quota runner=codex accountKey=[0-9a-f]{32} status=ok reason=- durationMs=\d+$/);
});

test("two auth states give two accountKeys and never each other's reading", async () => {
	const a = await readQuota("codex");

	writeAuth(chatgptAuth(FAKE_ID_B, "pro"));
	const answerB = fixture();
	answerB.rateLimits.primary.usedPercent = 77;
	answerB.rateLimits.planType = "pro";
	responder = answering(answerB);
	const b = await readQuota("codex");
	assert.notEqual(b.accountKey, a.accountKey);
	assert.equal(b.accountKey, quotaAccountKey("codex", FAKE_ID_B));
	assert.equal(b.windows[0].usedPercent, 77);
	assert.equal(b.plan, "pro");
	assert.equal(spawnCalls.length, 2);

	writeAuth(chatgptAuth(FAKE_ID_A));
	const aAgain = await readQuota("codex");
	assert.equal(aAgain.accountKey, a.accountKey);
	assert.equal(aAgain.windows[0].usedPercent, 29, "A's own cached reading");
	assert.equal(spawnCalls.length, 2);
	assertNoSecrets([a, b, aAgain, logs]);
});

test("readQuota('codex'): not logged in, API key, expired auth, cli missing, JSON-RPC error", async () => {
	fs.rmSync(path.join(codexDir, "auth.json"));
	const notLoggedIn = await readQuota("codex");
	assertUnavailable(notLoggedIn, "not_logged_in");
	assert.equal(notLoggedIn.accountKey, null);

	writeAuth({ auth_mode: "apikey", OPENAI_API_KEY: "FAKE-API-KEY-0008" });
	const apiKey = await readQuota("codex");
	assertUnavailable(apiKey, "unsupported_auth");
	assert.equal(apiKey.accountKey, null);
	assert.equal(spawnCalls.length, 0, "no child without a subscription login");

	writeAuth(chatgptAuth(FAKE_ID_A));
	responder = appServer(() => ({ error: { code: -32000, message: `refresh token expired ${FAKE_RAW_ERROR}` } }));
	const expired = await readQuota("codex", { refresh: true });
	assertUnavailable(expired, "token_expired");
	assert.equal(expired.accountKey, quotaAccountKey("codex", FAKE_ID_A));

	responder = appServer(() => ({ error: { code: -32603, message: FAKE_RAW_ERROR } }));
	assertUnavailable(await readQuota("codex", { refresh: true }), "provider_error");

	_codexQuotaImpl.findCodex = () => null;
	assertUnavailable(await readQuota("codex", { refresh: true }), "cli_missing");

	responder = appServer(() => ({ result: { rateLimits: { primary: null, secondary: null } } }));
	_codexQuotaImpl.findCodex = () => "/fake/bin/codex";
	assertUnavailable(await readQuota("codex", { refresh: true }), "malformed");
	assertNoSecrets(logs);
});

test("Q5: a simulated codex answer goes through the same mapping and never starts codex", async () => {
	try {
		fs.writeFileSync(
			quotaSimulationPath(),
			JSON.stringify({
				codex: {
					accountId: "QA-account-A",
					plan: "plus",
					credentials: { accessToken: "QA-SECRET-token-0001", email: "qa-user@example.invalid" },
					answer: fixture(),
				},
			}),
		);
		const simulated = await readQuota("codex");
		assert.equal(simulated.status, "ok");
		assert.equal(simulated.source, "simulated");
		assert.equal(simulated.accountKey, quotaAccountKey("codex", "QA-account-A"));
		assert.deepEqual(
			simulated.windows.map((w) => [w.kind, w.usedPercent, w.resetsAt, w.windowMinutes]),
			[
				["five_hour", 29, ISO_5H, 300],
				["weekly", 9, ISO_WEEK, 10080],
			],
		);
		const missing = fixture();
		missing.rateLimits.primary = null;
		missing.rateLimits.secondary = null;
		// Same account: its last good reading is served stale with the failure's reason.
		fs.writeFileSync(quotaSimulationPath(), JSON.stringify({ codex: { accountId: "QA-account-A", answer: missing } }));
		const stale = await readQuota("codex", { refresh: true });
		assert.equal(stale.status, "stale");
		assert.equal(stale.reason, "malformed");
		// Another account without a good reading: unavailable / malformed.
		fs.writeFileSync(quotaSimulationPath(), JSON.stringify({ codex: { accountId: "QA-account-M", answer: missing } }));
		assertUnavailable(await readQuota("codex", { refresh: true }), "malformed");
		assert.equal(spawnCalls.length, 0, "the simulation never starts codex");
		const text = JSON.stringify([simulated, logs]);
		assert.ok(!text.includes("QA-SECRET") && !text.includes("qa-user@") && !text.includes("QA-account-A"));
	} finally {
		fs.rmSync(quotaSimulationPath(), { force: true });
	}
});

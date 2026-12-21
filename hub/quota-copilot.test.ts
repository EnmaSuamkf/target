/**
 * The Copilot quota provider (quota-copilot.ts): the entitlement and windows of
 * an `account.getQuota` answer, the local identity, the CLI call over a FAKE
 * child process, and the wiring into readQuota("copilot") and the quota
 * simulation.
 *
 * Never the real copilot, a real account or the network: the spawn seam returns
 * a scripted fake child, the binary lookup is faked, COPILOT_HOME, GH_CONFIG_DIR
 * and TARGET_HOME are throwaway dirs, the token variables are cleared, and every
 * credential below is a fake string.
 */
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { beforeEach, test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-copilot-"));
const copilotDir = path.join(tmpHome, "copilot-home");
const ghDir = path.join(tmpHome, "gh");
process.env.TARGET_HOME = path.join(tmpHome, "target");
process.env.COPILOT_HOME = copilotDir;
process.env.GH_CONFIG_DIR = ghDir;
// A hub-side secret that must not be handed to the copilot child.
process.env.TARGET_FAKE_HUB_SECRET = "FAKE-HUB-SECRET-0009";
fs.mkdirSync(process.env.TARGET_HOME, { recursive: true });
fs.mkdirSync(ghDir, { recursive: true });

const { _copilotQuotaImpl, copilotQuotaProvider, fetchCopilotQuota, parseCopilotQuota, readCopilotDockerIdentity, readCopilotIdentity } = await import(
	"./quota-copilot.ts"
);
const { saveCopilotToken } = await import("./db.ts");
const { QuotaFailure, _quotaImpl, ageQuotaReading, quotaAccountKey, quotaSimulationPath, readQuota } = await import("./quota.ts");
const { _impl: awbImpl } = await import("./awb.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaReason = import("./quota.ts").QuotaReason;

const FIXTURE = JSON.parse(fs.readFileSync(new URL("./fixtures/quota/copilot-get-quota.json", import.meta.url), "utf8")) as Record<string, unknown>;
const fixture = (): Record<string, any> => structuredClone(FIXTURE);
/** The fixture with some premium_interactions fields replaced (undefined removes one). */
function premium(fields: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, any> {
	const answer = { ...fixture(), ...extra } as Record<string, any>;
	Object.assign(answer.quotaSnapshots.premium_interactions, fields);
	return structuredClone(JSON.parse(JSON.stringify(answer)));
}

const RESET = "2027-01-01T00:00:00.000Z";
const T0 = Date.parse("2026-12-19T10:00:00.000Z");
const LOGIN_A = "Fake-Copilot-User-A";
const LOGIN_B = "fake-copilot-user-b";
const FAKE_TOKEN = "gho_FAKECOPILOTTOKEN0001";
const FAKE_TOKEN_B = "github_pat_FAKECOPILOTTOKEN0002";
const FAKE_EMAIL = "fake-copilot-user@example.invalid";
const FAKE_STDERR = "FAKE-STDERR-NOISE-0006";
const FAKE_RAW_ERROR = "FAKE-RAW-ERROR-TEXT-0007";
const SECRETS = [LOGIN_A, LOGIN_A.toLowerCase(), LOGIN_B, FAKE_TOKEN, FAKE_TOKEN_B, FAKE_EMAIL, FAKE_STDERR, FAKE_RAW_ERROR, "FAKE-HUB-SECRET-0009"];
const KEY_A = quotaAccountKey("copilot", `login:github.com:${LOGIN_A.toLowerCase()}`);
const KEY_B = quotaAccountKey("copilot", `login:github.com:${LOGIN_B}`);

// ---------------------------------------------------------------------------
// Fake local login

function writeLogin(login: string | null, host = "https://github.com"): void {
	fs.mkdirSync(copilotDir, { recursive: true });
	const config = login === null ? { firstLaunchAt: "x" } : { lastLoggedInUser: { host, login }, loggedInUsers: [{ host, login, kind: "githubDotCom" }] };
	fs.writeFileSync(path.join(copilotDir, "config.json"), `// Managed by the CLI.\n${JSON.stringify(config, null, 2)}\n`);
}

function writeGhLogin(login: string): void {
	fs.writeFileSync(
		path.join(ghDir, "hosts.yml"),
		`ghe.example.com:\n    user: other-host-user\ngithub.com:\n    git_protocol: https\n    users:\n        ${login}:\n            git_protocol: https\n    user: ${login}\n`,
	);
}

// ---------------------------------------------------------------------------
// Fake `copilot --headless --stdio` child

type Message = Record<string, any>;
type Responder = (message: Message, child: FakeChild) => void;

function frame(message: unknown): string {
	const body = JSON.stringify(message);
	return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

class FakeChild extends EventEmitter {
	stdin: Writable;
	stdout = new PassThrough();
	stderr = new PassThrough();
	pid: number | undefined = undefined;
	received: Message[] = [];
	kills: string[] = [];

	constructor(respond: Responder) {
		super();
		let pending = "";
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				pending += chunk.toString();
				for (;;) {
					const head = /^Content-Length: (\d+)\r\n\r\n/.exec(pending);
					if (!head || pending.length < head[0].length + Number(head[1])) break;
					const body = pending.slice(head[0].length, head[0].length + Number(head[1]));
					pending = pending.slice(head[0].length + body.length);
					const message = JSON.parse(body) as Message;
					this.received.push(message);
					respond(message, this);
				}
				callback();
			},
		});
	}

	send(message: unknown): void {
		this.stdout.write(frame(message));
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		this.kills.push(signal);
		return true;
	}
}

/** The `authInfo` the CLI answers for a keyring login. It carries more than the hub may keep. */
const userAuth = (login: string, tokenBasedBilling?: boolean): Message => ({
	type: "user",
	host: "https://github.com",
	login,
	copilotUser: { login, email: FAKE_EMAIL, token_based_billing: tokenBasedBilling },
});

/** A well-behaved server: connect, the login, noise, and `quota` as the answer to the read (null = never answers). */
function server(quota: (message: Message) => Message | null, authInfo: Message | null = userAuth(LOGIN_A)): Responder {
	return (message, child) => {
		if (message.method === "connect") {
			child.stderr.write(`${FAKE_STDERR}\n`);
			child.send({ jsonrpc: "2.0", method: "session.notice", params: { message: "a notification" } });
			child.send({ jsonrpc: "2.0", id: message.id, result: { ok: true, protocolVersion: 3, version: "1.0.89" } });
		} else if (message.method === "account.getCurrentAuth") {
			child.send({ jsonrpc: "2.0", id: message.id, result: authInfo ? { authInfo } : {} });
		} else if (message.method === "account.getQuota") {
			const answer = quota(message);
			if (answer) child.send({ jsonrpc: "2.0", id: message.id, ...answer });
		}
	};
}

const answering = (answer: Record<string, any>, authInfo?: Message): Responder => server(() => ({ result: { quotaSnapshots: answer.quotaSnapshots } }), authInfo);

let spawnCalls: Array<{ command: string; args: string[]; options: SpawnOptions }>;
let children: FakeChild[];
let responder: Responder;
let logs: string[];

/**
 * The `gh` seam of copilot-token.ts (`gh auth token` for a Docker launch with no
 * token in the environment or Settings) is swapped for "not installed", so this
 * file never runs the installed GitHub CLI.
 */
const realSpawnSync = awbImpl.spawnSync;
const noGhCli = (() => ({
	pid: 0,
	output: [],
	stdout: "",
	stderr: "",
	status: null,
	signal: null,
	error: Object.assign(new Error("gh is not installed (test)"), { code: "ENOENT" }),
})) as unknown as typeof realSpawnSync;

beforeEach(() => {
	for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL"]) delete process.env[name];
	_quotaImpl.reset();
	_quotaImpl.providers.copilot = copilotQuotaProvider;
	logs = [];
	_quotaImpl.log = (line) => {
		logs.push(line);
	};
	spawnCalls = [];
	children = [];
	responder = answering(fixture());
	awbImpl.spawnSync = noGhCli;
	_copilotQuotaImpl.findCopilot = () => "/fake/bin/copilot";
	_copilotQuotaImpl.spawn = (command, args, options) => {
		spawnCalls.push({ command, args: [...args], options });
		const child = new FakeChild(responder);
		children.push(child);
		return child as unknown as ChildProcess;
	};
	fs.rmSync(path.join(ghDir, "hosts.yml"), { force: true });
	fs.rmSync(quotaSimulationPath(), { force: true });
	writeLogin(LOGIN_A);
});

test.after(() => {
	awbImpl.spawnSync = realSpawnSync;
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function assertNoSecrets(value: unknown): void {
	const text = JSON.stringify(value);
	for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

function assertUnavailable(reading: QuotaReading, reason: QuotaReason): void {
	assert.deepEqual([reading.status, reading.reason, reading.windows, reading.entitlement], ["unavailable", reason, [], "unknown"]);
	assert.deepEqual([reading.fetchedAt, reading.ageSeconds], [null, null]);
}

const read = (signal = new AbortController().signal) => fetchCopilotQuota(readCopilotIdentity(), signal);

async function rejectsWith(promise: Promise<unknown>, reason: QuotaReason): Promise<void> {
	await assert.rejects(promise, (err: unknown) => err instanceof QuotaFailure && err.reason === reason && err.message === reason);
}

// ---------------------------------------------------------------------------
// Parsing: entitlement and windows

test("limited: premium requests or AI credits, one window with the used percentage and the reset time", () => {
	assert.deepEqual(parseCopilotQuota(fixture()), {
		entitlement: "limited",
		windows: [{ kind: "premium_requests", scope: null, usedPercent: 42, resetsAt: RESET, windowMinutes: null }],
	});
	const credits = parseCopilotQuota(premium({ remainingPercentage: 48.175 }, { tokenBasedBilling: true }));
	assert.equal(credits.entitlement, "limited");
	assert.deepEqual([credits.windows[0].kind, credits.windows[0].usedPercent], ["ai_credits", 51.825]);

	// The threshold's neighbourhood is exact; an overage goes above 100.
	for (const [remaining, used] of [[10, 90], [9.6, 90.4], [9, 91], [0, 100], [-12.5, 112.5], [100, 0]]) {
		assert.equal(parseCopilotQuota(premium({ remainingPercentage: remaining })).windows[0].usedPercent, used, String(remaining));
	}
	assert.equal(parseCopilotQuota(premium({ resetDate: undefined })).windows[0].resetsAt, null, "no reset date given");
	assert.equal(parseCopilotQuota(premium({ resetDate: "2027-01-01T01:00:00+01:00" })).windows[0].resetsAt, RESET);
});

test("unlimited: said as such, with no window and no percentage", () => {
	for (const answer of [
		premium({ isUnlimitedEntitlement: true, entitlementRequests: -1 }),
		premium({ isUnlimitedEntitlement: true }),
		premium({ isUnlimitedEntitlement: false, entitlementRequests: -1, remainingPercentage: 0 }),
	]) {
		assert.deepEqual(parseCopilotQuota(answer), { entitlement: "unlimited", windows: [] });
	}
});

test("unknown: no premium allowance reported, one without an amount, or an amount of 0", () => {
	const without = fixture();
	delete without.quotaSnapshots.premium_interactions;
	const empty = fixture();
	empty.quotaSnapshots = {};
	const nulled = fixture();
	nulled.quotaSnapshots.premium_interactions = null;
	for (const answer of [
		without,
		empty,
		nulled,
		premium({ isUnlimitedEntitlement: undefined }),
		premium({ entitlementRequests: null }),
		premium({ entitlementRequests: 0, remainingPercentage: 0 }),
		premium({ entitlementRequests: 0, remainingPercentage: 100 }),
	]) {
		assert.deepEqual(parseCopilotQuota(answer), { entitlement: "unknown", windows: [] }, JSON.stringify(answer));
	}
});

test("malformed: wrong types, a limited entitlement without a percentage, a bad reset date", () => {
	const text = fixture();
	text.quotaSnapshots.premium_interactions = "58%";
	for (const bad of [
		null,
		"text",
		[],
		{},
		{ quotaSnapshots: null },
		{ quotaSnapshots: [] },
		text,
		premium({ isUnlimitedEntitlement: "no" }),
		premium({ entitlementRequests: "300" }),
		premium({ remainingPercentage: "58" }),
		premium({ remainingPercentage: null }),
		premium({ remainingPercentage: undefined }),
		premium({ remainingPercentage: 100.5 }),
		premium({ resetDate: "tomorrow" }),
		premium({ resetDate: "2027-01-01" }),
	]) {
		assert.throws(
			() => parseCopilotQuota(bad),
			(err: unknown) => err instanceof QuotaFailure && err.reason === "malformed",
			JSON.stringify(bad),
		);
	}
});

// ---------------------------------------------------------------------------
// Identity

test("identity: token variables first, then Copilot's own login, then the GitHub CLI's", () => {
	assert.deepEqual(readCopilotIdentity(), {
		accountId: `login:github.com:${LOGIN_A.toLowerCase()}`,
		credential: { host: "github.com", login: LOGIN_A.toLowerCase() },
	});
	// The same account however its host and login are written.
	writeLogin(LOGIN_A.toUpperCase(), "GitHub.com/");
	assert.equal(readCopilotIdentity().accountId, `login:github.com:${LOGIN_A.toLowerCase()}`);
	writeLogin(LOGIN_A, "https://acme.ghe.com");
	assert.equal(readCopilotIdentity().accountId, `login:acme.ghe.com:${LOGIN_A.toLowerCase()}`, "another host is another account");

	writeLogin(null);
	writeGhLogin(LOGIN_B);
	assert.equal(readCopilotIdentity().accountId, `login:github.com:${LOGIN_B}`);
	fs.rmSync(path.join(copilotDir, "config.json"));
	assert.equal(readCopilotIdentity().accountId, `login:github.com:${LOGIN_B}`);
	fs.rmSync(path.join(ghDir, "hosts.yml"));
	assert.deepEqual(readCopilotIdentity(), { accountId: null, reason: "not_logged_in" });

	writeLogin(LOGIN_A);
	process.env.GITHUB_TOKEN = FAKE_TOKEN_B;
	const second = readCopilotIdentity();
	process.env.COPILOT_GITHUB_TOKEN = FAKE_TOKEN;
	const first = readCopilotIdentity();
	assert.deepEqual([first.credential, second.credential], [{ envVar: "COPILOT_GITHUB_TOKEN" }, { envVar: "GITHUB_TOKEN" }]);
	assert.notEqual(first.accountId, second.accountId, "two tokens are two accounts");
	assertNoSecrets([first, second]);
});

test("identity: logins without a Copilot quota and broken files", () => {
	process.env.GH_TOKEN = "ghp_FAKECLASSICTOKEN";
	assert.deepEqual(readCopilotIdentity(), { accountId: null, reason: "unsupported_auth" }, "Copilot rejects classic tokens");
	delete process.env.GH_TOKEN;
	process.env.COPILOT_PROVIDER_BASE_URL = "http://127.0.0.1:11434";
	assert.deepEqual(readCopilotIdentity(), { accountId: null, reason: "unsupported_auth" }, "a custom provider spends no Copilot quota");
	delete process.env.COPILOT_PROVIDER_BASE_URL;
	for (const text of ["{ not json", "[]"]) {
		fs.writeFileSync(path.join(copilotDir, "config.json"), text);
		assert.deepEqual(readCopilotIdentity(), { accountId: null, reason: "malformed" }, text);
	}
});

// ---------------------------------------------------------------------------
// The CLI call (fake child)

test("the call: connect → account.getCurrentAuth → account.getQuota, nothing secret handed over, child closed", async () => {
	responder = answering(fixture(), userAuth(LOGIN_A, false));
	assert.deepEqual(await read(), FIXTURE);
	assert.equal(spawnCalls.length, 1);
	const { command, args, options } = spawnCalls[0];
	assert.equal(command, "/fake/bin/copilot");
	assert.deepEqual(args, ["--headless", "--no-auto-update", "--log-level", "none", "--stdio"]);
	assert.equal(options.env?.COPILOT_HOME, copilotDir);
	assert.equal(options.env?.TARGET_FAKE_HUB_SECRET, undefined, "hub secrets stay in the hub");
	assertNoSecrets([args, options.env]);
	const child = children[0];
	assert.deepEqual(
		child.received.map((m) => [m.jsonrpc, m.id, m.method, m.params]),
		[
			["2.0", 1, "connect", {}],
			["2.0", 2, "account.getCurrentAuth", {}],
			["2.0", 3, "account.getQuota", {}],
		],
	);
	assert.equal(child.stdin.writableEnded, true);
	assert.deepEqual(child.kills, ["SIGTERM"]);
});

test("AI credits: the account's billing flag travels with the answer", async () => {
	responder = answering(fixture(), userAuth(LOGIN_A, true));
	const reading = await readQuota("copilot");
	assert.deepEqual([reading.entitlement, reading.windows[0].kind, reading.windows[0].usedPercent], ["limited", "ai_credits", 42]);
});

test("messages split across chunks or sent together are read alike", async () => {
	responder = (message, child) => {
		if (message.method === "connect") return child.send({ jsonrpc: "2.0", id: message.id, result: { ok: true } });
		if (message.method === "account.getCurrentAuth") {
			// One byte at a time, with a multi-byte character in the body.
			const bytes = Buffer.from(frame({ jsonrpc: "2.0", id: message.id, result: { authInfo: { ...userAuth(LOGIN_A), note: "ñ→✓" } } }));
			for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
			return;
		}
		child.stdout.write(frame({ jsonrpc: "2.0", method: "notice" }) + frame({ jsonrpc: "2.0", id: message.id, result: { quotaSnapshots: fixture().quotaSnapshots } }));
	};
	assert.equal((await readQuota("copilot")).windows[0].usedPercent, 42);
});

test("the child's own login must be the identified one", async () => {
	responder = answering(fixture(), userAuth(LOGIN_B));
	await rejectsWith(read(), "provider_error");
	assert.deepEqual(children[0].received.map((m) => m.method), ["connect", "account.getCurrentAuth"], "the quota is not even asked for");
	responder = answering(fixture(), { ...userAuth(LOGIN_A), host: "https://acme.ghe.com" });
	await rejectsWith(read(), "provider_error");
	responder = server(() => ({ result: fixture() }), null);
	await rejectsWith(read(), "token_expired");

	process.env.COPILOT_GITHUB_TOKEN = FAKE_TOKEN;
	responder = answering(fixture(), { type: "env", host: "https://github.com", login: LOGIN_A, envVar: "COPILOT_GITHUB_TOKEN", token: FAKE_TOKEN });
	assertNoSecrets(await read());
	assert.equal(spawnCalls.at(-1)?.options.env?.COPILOT_GITHUB_TOKEN, FAKE_TOKEN, "the CLI reads its own token variable");
	assertNoSecrets(spawnCalls.at(-1)?.args);
	responder = answering(fixture(), userAuth(LOGIN_A));
	await rejectsWith(read(), "provider_error");
});

test("a Docker launch reads the account of the token the hub hands it, not the host's login", async () => {
	assert.deepEqual(readCopilotDockerIdentity(), { accountId: null, reason: "not_logged_in" }, "the host's login does not reach a container");
	saveCopilotToken(FAKE_TOKEN);
	try {
		responder = answering(premium({ remainingPercentage: 5 }), { type: "env", host: "https://github.com", login: LOGIN_B, envVar: "COPILOT_GITHUB_TOKEN" });
		const docker = await readQuota("copilot", { dockerToken: true });
		assert.deepEqual([docker.status, docker.windows[0].usedPercent], ["ok", 95]);
		assert.equal(spawnCalls[0].options.env?.COPILOT_GITHUB_TOKEN, FAKE_TOKEN);
		assertNoSecrets([docker, spawnCalls[0].args, logs]);

		responder = answering(fixture());
		const host = await readQuota("copilot");
		assert.deepEqual([host.accountKey, host.windows[0].usedPercent], [KEY_A, 42]);
		assert.notEqual(docker.accountKey, host.accountKey);
		assert.equal(spawnCalls[1].options.env?.COPILOT_GITHUB_TOKEN, undefined);
		assert.equal((await readQuota("copilot", { dockerToken: true })).windows[0].usedPercent, 95, "each keeps its own cache");
		assert.equal(spawnCalls.length, 2);

		saveCopilotToken("ghp_FAKECLASSICTOKEN");
		assert.equal(readCopilotDockerIdentity().reason, "unsupported_auth");
	} finally {
		saveCopilotToken("");
	}
});

test("a Docker token rotated while its quota is read: the reading is the account logged in when the read ends, read again once", async () => {
	const tokenKey = (token: string) => quotaAccountKey("copilot", `token:${crypto.createHash("sha256").update(token).digest("hex")}`);
	const answers = [premium({ remainingPercentage: 90 }), premium({ remainingPercentage: 5 })]; // account A at 10 %, account B at 95 %
	let asked = 0;
	saveCopilotToken(FAKE_TOKEN);
	try {
		responder = server(
			() => {
				asked += 1;
				// The answer for account A arrives after the hub's token was rotated to account B.
				if (asked === 1) saveCopilotToken(FAKE_TOKEN_B);
				return { result: { quotaSnapshots: answers[Math.min(asked, 2) - 1].quotaSnapshots } };
			},
			{ type: "env", host: "https://github.com", login: LOGIN_B, envVar: "COPILOT_GITHUB_TOKEN" },
		);
		const reading = await readQuota("copilot", { dockerToken: true });
		assert.equal(asked, 2, "the read that ended under another login is made again, once");
		assert.deepEqual([reading.accountKey, reading.windows[0]?.usedPercent], [tokenKey(FAKE_TOKEN_B), 95], "the reading is about account B, the one a launch would use");
		assert.deepEqual([spawnCalls[0].options.env?.COPILOT_GITHUB_TOKEN, spawnCalls[1].options.env?.COPILOT_GITHUB_TOKEN], [FAKE_TOKEN, FAKE_TOKEN_B]);
		assertNoSecrets([reading, logs]);
	} finally {
		saveCopilotToken("");
	}
});

test("a login switched while the CLI answers is never filed under the previous account", async () => {
	responder = server(() => {
		writeLogin(LOGIN_B);
		return { result: premium({ remainingPercentage: 3 }) };
	});
	const reading = await readQuota("copilot");
	assertUnavailable(reading, "provider_error");
	// The read is made again under the login that is current when it ends (B): it is never filed under A.
	assert.equal(reading.accountKey, KEY_B);
});

test("expired or rejected logins, rate limits and other JSON-RPC errors map to reason codes only", async () => {
	const cases: Array<[string, QuotaReason]> = [
		["Request account.getQuota failed with message: Not authenticated. Please authenticate first.", "token_expired"],
		["Request failed with status 401: Bad credentials", "token_expired"],
		["The OAuth token has expired", "token_expired"],
		["Failed to fetch: 429 Too Many Requests", "rate_limited"],
		["You have exceeded a secondary rate limit", "rate_limited"],
		[`Unhandled method account.getQuota ${FAKE_RAW_ERROR}`, "provider_error"],
	];
	for (const [message, reason] of cases) {
		responder = server(() => ({ error: { code: -32603, message } }));
		await rejectsWith(read(), reason);
		assert.deepEqual(children.at(-1)?.kills, ["SIGTERM"]);
	}
	responder = (message, child) => child.send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: FAKE_RAW_ERROR } });
	await rejectsWith(read(), "provider_error");
});

test("no CLI, a child that dies, broken framing and a flood of output", async () => {
	_copilotQuotaImpl.findCopilot = () => null;
	await rejectsWith(read(), "cli_missing");
	assert.equal(spawnCalls.length, 0);
	_copilotQuotaImpl.findCopilot = () => "/fake/bin/copilot";

	const cases: Array<[(child: FakeChild) => void, QuotaReason]> = [
		[(child) => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })), "cli_missing"],
		[(child) => child.stdout.end(), "provider_error"],
		[(child) => child.stdout.emit("error", new Error("EPIPE")), "provider_error"],
		[(child) => child.stdout.write("X-Other: 1\r\n\r\n{}"), "malformed"],
		[(child) => child.stdout.write("Content-Length: 5\r\n\r\n{nope"), "malformed"],
		[(child) => child.stdout.write("x".repeat(1024 * 1024 + 10)), "malformed"],
		[(child) => child.send({ jsonrpc: "2.0", id: 1 }), "malformed"],
	];
	for (const [act, reason] of cases) {
		responder = (_message, child) => setImmediate(() => act(child));
		await rejectsWith(read(), reason);
		assert.deepEqual(children.at(-1)?.kills, ["SIGTERM"], act.toString());
	}
});

test("timed out: no answer within 10 s → timeout, and the child's group is killed (SIGTERM, then SIGKILL)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
	responder = server(() => null); // never answers the read
	const pending = readQuota("copilot");
	for (let i = 0; i < 6; i++) await flush();
	const child = children[0];
	assert.equal(child.received.at(-1)?.method, "account.getQuota");
	assert.deepEqual(child.kills, []);
	t.mock.timers.tick(10_000);
	const reading = await pending;
	assertUnavailable(reading, "timeout");
	assert.equal(reading.accountKey, KEY_A);
	assert.deepEqual(child.kills, ["SIGTERM"]);
	t.mock.timers.tick(2_000);
	assert.deepEqual(child.kills, ["SIGTERM", "SIGKILL"]);
});

// ---------------------------------------------------------------------------
// Through readQuota("copilot")

test("readQuota('copilot'): the K1 fields, a hashed account and nothing raw", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const reading = await readQuota("copilot");
	assert.deepEqual(reading, {
		runner: "copilot",
		accountKey: KEY_A,
		plan: null,
		status: "ok",
		reason: null,
		source: "copilot-account-quota",
		fetchedAt: "2026-12-19T10:00:00.000Z",
		ageSeconds: 0,
		windows: [{ kind: "premium_requests", scope: null, usedPercent: 42, resetsAt: RESET, windowMinutes: null }],
		entitlement: "limited",
	});
	assert.match(reading.accountKey ?? "", /^[0-9a-f]{32}$/);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /^quota runner=copilot accountKey=[0-9a-f]{32} status=ok reason=- durationMs=\d+$/);
	assertNoSecrets([reading, logs]);
});

test("unlimited and unknown read as ok without any usage, and replace an earlier limited reading", async () => {
	assert.equal((await readQuota("copilot")).entitlement, "limited");
	for (const [answer, entitlement] of [
		[premium({ isUnlimitedEntitlement: true, entitlementRequests: -1 }), "unlimited"],
		[{ quotaSnapshots: {} }, "unknown"],
	] as const) {
		responder = answering(answer);
		const reading = await readQuota("copilot", { refresh: true });
		assert.deepEqual([reading.status, reading.reason, reading.entitlement, reading.windows], ["ok", null, entitlement, []]);
		assert.notEqual(reading.fetchedAt, null, "the provider did answer");
		assert.ok(!JSON.stringify(reading).includes("usedPercent"), "not shown as 0%");
	}
});

test("a reset date at or before the read is kept as the provider gave it, for the wait to judge", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const now = new Date(T0).toISOString();
	responder = answering(premium({ remainingPercentage: 5, resetDate: now }));
	const reading = await readQuota("copilot");
	assert.deepEqual([reading.fetchedAt, reading.windows[0].resetsAt, reading.windows[0].usedPercent], [now, now, 95]);
});

test("cache and dedupe: one CLI start per account within 60 s, one for concurrent refreshes", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const readings = await Promise.all(Array.from({ length: 5 }, () => readQuota("copilot")));
	assert.ok(readings.every((r) => r.status === "ok"));
	assert.equal(spawnCalls.length, 1);
	t.mock.timers.tick(59_000);
	assert.equal((await readQuota("copilot")).ageSeconds, 59);
	assert.equal(spawnCalls.length, 1);
	t.mock.timers.tick(1_000);
	assert.equal((await readQuota("copilot")).ageSeconds, 0);
	assert.equal(spawnCalls.length, 2);
	await Promise.all(Array.from({ length: 5 }, () => readQuota("copilot", { refresh: true })));
	assert.equal(spawnCalls.length, 3);
});

test("two accounts never share a reading", async () => {
	responder = answering(premium({ remainingPercentage: 5 }), userAuth(LOGIN_A));
	const a = await readQuota("copilot");
	writeLogin(LOGIN_B);
	responder = answering(premium({ remainingPercentage: 90 }), userAuth(LOGIN_B));
	const b = await readQuota("copilot");
	assert.deepEqual([a.accountKey, a.windows[0].usedPercent, b.accountKey, b.windows[0].usedPercent], [KEY_A, 95, KEY_B, 10]);
	writeLogin(LOGIN_A);
	assert.equal((await readQuota("copilot")).windows[0].usedPercent, 95, "A's own cached reading");
	assert.equal(spawnCalls.length, 2);
	assertNoSecrets([a, b, logs]);
});

test("expired: a rejected login keeps the last good reading as stale for 10 minutes, then it is unavailable and unknown", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const good = await readQuota("copilot");
	responder = server(() => ({ error: { code: -32603, message: `token expired ${FAKE_TOKEN}` } }));
	t.mock.timers.tick(61_000);
	const stale = await readQuota("copilot");
	assert.deepEqual([stale.status, stale.reason, stale.entitlement, stale.ageSeconds], ["stale", "token_expired", "limited", 61]);
	assert.deepEqual([stale.windows, stale.fetchedAt], [good.windows, good.fetchedAt]);
	t.mock.timers.tick(539_000);
	assertUnavailable(ageQuotaReading(stale), "token_expired");
	assertUnavailable(await readQuota("copilot", { refresh: true }), "token_expired");
	assertNoSecrets(logs);
});

test("a malformed answer and a logged-out machine are unavailable, never zero usage", async () => {
	responder = answering(premium({ remainingPercentage: "58" }));
	assertUnavailable(await readQuota("copilot"), "malformed");
	fs.rmSync(path.join(copilotDir, "config.json"));
	const loggedOut = await readQuota("copilot");
	assertUnavailable(loggedOut, "not_logged_in");
	assert.equal(loggedOut.accountKey, null);
	assert.equal(spawnCalls.length, 1, "the CLI is not started without a login");
});

test("Q5: a simulated copilot answer goes through the same mapping and never starts the CLI", async () => {
	const write = (copilot: unknown) => fs.writeFileSync(quotaSimulationPath(), JSON.stringify({ copilot }));
	write({
		accountId: "QA-account-A",
		credentials: { token: FAKE_TOKEN, email: FAKE_EMAIL },
		answer: premium({ remainingPercentage: 5 }),
	});
	const limited = await readQuota("copilot");
	assert.deepEqual(
		[limited.source, limited.status, limited.entitlement, limited.accountKey, limited.windows[0].usedPercent],
		["simulated", "ok", "limited", quotaAccountKey("copilot", "QA-account-A"), 95],
	);
	write({ accountId: "QA-account-A", answer: { quotaSnapshots: {} } });
	assert.equal((await readQuota("copilot", { refresh: true })).entitlement, "unknown");
	fs.writeFileSync(quotaSimulationPath(), JSON.stringify({ timeoutMs: 20, copilot: { accountId: "QA-account-B", failure: "timeout" } }));
	assertUnavailable(await readQuota("copilot"), "timeout");
	assert.equal(spawnCalls.length, 0);
	const text = JSON.stringify([limited, logs]);
	assert.ok(!text.includes("QA-account"));
	assertNoSecrets([limited, logs]);
});

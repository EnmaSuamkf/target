/**
 * GitHub Copilot quota: the provider behind readQuota("copilot").
 *
 * Source "copilot-account-quota": the JSON-RPC method `account.getQuota` of the
 * local Copilot CLI (1.0.89). The hub starts a short-lived
 * `copilot --headless --stdio` child, the server Copilot's own SDK talks to,
 * with the login a Copilot launch uses, and closes it on success, error and
 * timeout. Messages are JSON-RPC 2.0 framed with `Content-Length` headers.
 * No session is opened and no model is called, so a read costs no quota.
 *
 *   connect                → { ok, protocolVersion, version }
 *   account.getCurrentAuth → { authInfo?: { type, host, login?, envVar?, copilotUser? } }
 *   account.getQuota       → { quotaSnapshots: { [type]: {
 *       isUnlimitedEntitlement, entitlementRequests (-1 = unlimited), usedRequests,
 *       remainingPercentage, overage, usageAllowedWithExhaustedQuota,
 *       overageAllowedWithExhaustedQuota, resetDate? (ISO 8601) } } }
 *
 * The shapes come from the CLI's own schemas/api.schema.json. The handshake and
 * the logged-out answers were checked against the installed CLI without any
 * account; the hub's tests use fixtures only.
 *
 * Account, resolved from local data only, in the CLI's own order:
 *  1. COPILOT_GITHUB_TOKEN, GH_TOKEN, GITHUB_TOKEN: the token's account. Its
 *     login is not known locally, so a hash of the token stands for it.
 *  2. `lastLoggedInUser` of `$COPILOT_HOME/config.json` (default ~/.copilot);
 *     the token itself stays in the OS keyring, the hub never reads it.
 *  3. The GitHub CLI's github.com user (`gh/hosts.yml`), Copilot's fallback.
 * A launch in a Docker sandbox cannot use the keyring: it gets the token the hub
 * resolves (copilot-token.ts: environment, Settings, `gh auth token`), which may
 * be another account's. Such a launch is read with that very token
 * (`dockerToken`), handed to the child in its environment.
 *
 * The child then says who it really is (account.getCurrentAuth). If that is not
 * the account resolved here, the answer is dropped, never filed under it.
 *
 * getCurrentAuth can carry a token: only its type, host, login, variable name
 * and the billing flag are read. Nothing the child prints reaches a log line, a
 * reading or an error message: failures are reason codes only.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ParsedQuota, QuotaIdentity, QuotaProvider } from "./quota.ts";
import { resolveCopilotToken } from "./copilot-token.ts";
import { findCliBinary, killProcessTree } from "./quota-child.ts";
import { QuotaFailure, isoFromProviderTime, type QuotaReason } from "./quota-shared.ts";

/** Copilot's state dir: COPILOT_HOME, else ~/.copilot (as transcript.ts resolves it). */
function copilotDir(): string {
	return process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
}

/** The GitHub CLI's config dir: GH_CONFIG_DIR, else $XDG_CONFIG_HOME/gh, else ~/.config/gh. */
function ghConfigDir(): string {
	return process.env.GH_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "gh");
}

// ---------------------------------------------------------------------------
// Identity (local data only)

/** Copilot's own precedence. */
const TOKEN_ENV_NAMES = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;

/** What the child's own answer about its login must match. `token` only for a Docker launch: the child is given it. */
type ExpectedAccount = { envVar: string; token?: string } | { host: string; login: string };

/**
 * Whose quota a Copilot launch on this machine uses. Never throws, never starts
 * the CLI:
 *  - a custom model provider (COPILOT_PROVIDER_BASE_URL) or a classic `ghp_`
 *    token, which Copilot rejects → unsupported_auth (accountId null)
 *  - no token variable, no Copilot login and no GitHub CLI login → not_logged_in
 *  - a config.json that cannot be parsed → malformed; one that cannot be read →
 *    provider_error
 */
export function readCopilotIdentity(): QuotaIdentity {
	// Bring-your-own-key launches do not spend the GitHub account's quota.
	if ((process.env.COPILOT_PROVIDER_BASE_URL ?? "").trim() !== "") return { accountId: null, reason: "unsupported_auth" };
	for (const envVar of TOKEN_ENV_NAMES) {
		const token = (process.env[envVar] ?? "").trim();
		if (token !== "") return tokenIdentity(token, { envVar });
	}
	let account: { host: string; login: string } | null;
	try {
		account = copilotLogin() ?? ghLogin();
	} catch (err) {
		return { accountId: null, reason: err instanceof QuotaFailure ? err.reason : "provider_error" };
	}
	if (!account) return { accountId: null, reason: "not_logged_in" };
	return { accountId: `login:${account.host}:${account.login}`, credential: account satisfies ExpectedAccount };
}

/** The account of a token: its login is not known locally, so a hash of the token stands for it. */
function tokenIdentity(token: string, expected: ExpectedAccount): QuotaIdentity {
	if (token.startsWith("ghp_")) return { accountId: null, reason: "unsupported_auth" };
	return { accountId: `token:${crypto.createHash("sha256").update(token).digest("hex")}`, credential: expected };
}

/** Whose quota a Copilot launch in a Docker sandbox uses: the token's the hub hands it. No token → not_logged_in. */
export function readCopilotDockerIdentity(): QuotaIdentity {
	const resolved = resolveCopilotToken();
	if (!resolved) return { accountId: null, reason: "not_logged_in" };
	return tokenIdentity(resolved.token, { envVar: "COPILOT_GITHUB_TOKEN", token: resolved.token });
}

/** A file's text, or null when it does not exist. */
function readIfPresent(file: string): string | null {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw new QuotaFailure("provider_error");
	}
}

/** The account Copilot is logged in with (`lastLoggedInUser`); null when there is none. */
function copilotLogin(): { host: string; login: string } | null {
	const text = readIfPresent(path.join(copilotDir(), "config.json"));
	if (text === null) return null;
	let config: unknown;
	try {
		// The CLI heads this file with `//` comment lines.
		config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
	} catch {
		throw new QuotaFailure("malformed");
	}
	if (!isObject(config)) throw new QuotaFailure("malformed");
	const user = config.lastLoggedInUser;
	if (!isObject(user)) return null;
	return accountOf(user.host, user.login);
}

/** The active github.com user of the GitHub CLI (`user:` under `github.com:` in hosts.yml); null when there is none. */
function ghLogin(): { host: string; login: string } | null {
	const text = readIfPresent(path.join(ghConfigDir(), "hosts.yml"));
	if (text === null) return null;
	let inHost = false;
	for (const line of text.split("\n")) {
		if (/^\S/.test(line)) inHost = /^["']?github\.com["']?:\s*$/.test(line);
		const user = inHost ? /^\s+user:\s*["']?([^\s"'#]+)/.exec(line) : null;
		if (user) return accountOf("github.com", user[1]);
	}
	return null;
}

/** Host and login in one comparable form: no scheme or trailing slash, lower case (GitHub logins ignore case). */
function accountOf(host: unknown, login: unknown): { host: string; login: string } | null {
	if (typeof login !== "string" || login.trim() === "") return null;
	const name = typeof host === "string" ? host.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "") : "";
	return { host: name || "github.com", login: login.trim().toLowerCase() };
}

/** Whether the child's `authInfo` is the account the identity was resolved to. */
function isExpectedAccount(authInfo: Record<string, unknown>, expected: ExpectedAccount): boolean {
	if ("envVar" in expected) return authInfo.type === "env" && authInfo.envVar === expected.envVar;
	const actual = accountOf(authInfo.host, authInfo.login);
	return actual !== null && actual.host === expected.host && actual.login === expected.login;
}

// ---------------------------------------------------------------------------
// The CLI call

/** Test seams: the process spawner, the binary lookup, the process-tree killer and the close grace. */
export const _copilotQuotaImpl = {
	spawn: spawn as (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
	findCopilot: (() => findCliBinary("copilot")) as () => string | null,
	killTree: killProcessTree as (child: ChildProcess, signal: NodeJS.Signals) => void,
	/** After SIGTERM, a child still running this long later gets SIGKILL. */
	closeGraceMs: 2_000,
};

/** What Copilot's SDK starts its server with, minus logging. */
const SERVER_ARGS = ["--headless", "--no-auto-update", "--log-level", "none", "--stdio"] as const;

const CONNECT_ID = 1;
const AUTH_ID = 2;
const QUOTA_ID = 3;
/** More than this on stdout without the answer is not a quota read. */
const MAX_STDOUT_BYTES = 1024 * 1024;

/**
 * Only what the CLI needs from the hub's environment: system basics, proxy and
 * CA settings, and the variables that decide which login it uses. Hub secrets
 * (TARGET_*, SLACK_*, …) are not handed to the child.
 */
const CHILD_ENV_KEYS =
	/^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TMPDIR|TEMP|TMP|SYSTEMROOT|SystemRoot|USERPROFILE|APPDATA|LOCALAPPDATA|DBUS_SESSION_BUS_ADDRESS|LC_[A-Z_]+|XDG_[A-Z_]+|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|COPILOT_(HOME|GITHUB_TOKEN|GH_HOST|API_URL|DISABLE_KEYTAR|CLI_VERSION|CLI_DIST_DIR)|GITHUB_COPILOT_API_TOKEN|GITHUB_TOKEN|GH_(TOKEN|HOST|CONFIG_DIR)|CODESPACES)$/;

function childEnv(token?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && CHILD_ENV_KEYS.test(key)) env[key] = value;
	}
	// An npm-installed `copilot` is a `#!/usr/bin/env node` script: node must be on PATH.
	env.PATH = [env.PATH, path.dirname(process.execPath)].filter(Boolean).join(path.delimiter);
	env.COPILOT_AUTO_UPDATE = "false";
	// First in the CLI's own precedence, so no other login of this machine is used.
	if (token !== undefined) env.COPILOT_GITHUB_TOKEN = token;
	return env;
}

/**
 * Runs one `account.getQuota` and returns `{ quotaSnapshots, tokenBasedBilling }`
 * (unparsed): the method's result, plus the account's billing flag from
 * account.getCurrentAuth, which tells AI credits from premium requests.
 * Rejects with QuotaFailure: cli_missing (no copilot binary / spawn ENOENT),
 * timeout (the signal aborted), token_expired (the CLI cannot authenticate the
 * login, or an auth error), rate_limited / provider_error (another JSON-RPC
 * error, a login that is not the identified one, or a child that ended without
 * answering), malformed (an answer without a result, broken framing or too much
 * output). The child is closed in every case.
 */
export function fetchCopilotQuota(identity: QuotaIdentity, signal: AbortSignal): Promise<unknown> {
	const expected = identity.credential as ExpectedAccount | undefined;
	if (!expected) return Promise.reject(new QuotaFailure("not_logged_in"));
	const givenToken = "envVar" in expected ? expected.token : undefined;
	const bin = _copilotQuotaImpl.findCopilot();
	if (!bin) return Promise.reject(new QuotaFailure("cli_missing"));
	if (signal.aborted) return Promise.reject(new QuotaFailure("timeout"));

	return new Promise((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = _copilotQuotaImpl.spawn(bin, SERVER_ARGS, {
				env: childEnv(givenToken),
				// Neutral: the CLI reads project settings from its working directory.
				cwd: os.tmpdir(),
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
			});
		} catch {
			reject(new QuotaFailure("cli_missing"));
			return;
		}
		let settled = false;
		const finish = (failure: QuotaFailure | null, result?: unknown) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			closeChild(child);
			if (failure) reject(failure);
			else resolve(result);
		};
		const fail = (reason: QuotaReason) => finish(new QuotaFailure(reason));
		const onAbort = () => fail("timeout");
		signal.addEventListener("abort", onAbort, { once: true });

		const send = (id: number, method: string) => {
			const body = JSON.stringify({ jsonrpc: "2.0", id, method, params: {} });
			try {
				child.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
			} catch {
				fail("provider_error");
			}
		};
		let tokenBasedBilling: boolean | undefined;
		const onMessage = (message: Record<string, unknown>) => {
			// Notifications and server requests carry a method: not ours.
			if (message.method !== undefined) return;
			if (message.id !== CONNECT_ID && message.id !== AUTH_ID && message.id !== QUOTA_ID) return;
			if (message.error !== undefined) return fail(rpcErrorReason(message.error));
			const result = message.result;
			if (!isObject(result)) return fail("malformed");
			if (message.id === CONNECT_ID) return send(AUTH_ID, "account.getCurrentAuth");
			if (message.id === AUTH_ID) {
				// A login is known locally, but the CLI has no usable credential for it.
				if (!isObject(result.authInfo)) return fail("token_expired");
				if (!isExpectedAccount(result.authInfo, expected)) return fail("provider_error");
				const user = result.authInfo.copilotUser;
				if (isObject(user) && typeof user.token_based_billing === "boolean") tokenBasedBilling = user.token_based_billing;
				return send(QUOTA_ID, "account.getQuota");
			}
			// The login may have changed while the CLI was answering: never file
			// another account's quota under this one's key. (A given token cannot.)
			if (givenToken === undefined && readCopilotIdentity().accountId !== identity.accountId) return fail("provider_error");
			finish(null, { quotaSnapshots: result.quotaSnapshots, tokenBasedBilling });
		};

		child.on("error", (err: NodeJS.ErrnoException) => {
			fail(err.code === "ENOENT" || err.code === "EACCES" ? "cli_missing" : "provider_error");
		});
		child.stdin?.on("error", () => {
			// EPIPE when the child is gone; its end of stdout reports that.
		});
		child.stderr?.on("error", () => {
			// a discarded stream: its errors are not ours to report
		});
		child.stderr?.resume(); // drained and discarded, never read
		let buffer = Buffer.alloc(0);
		let received = 0;
		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			received += chunk.length;
			if (received > MAX_STDOUT_BYTES) return fail("malformed");
			buffer = Buffer.concat([buffer, chunk]);
			while (!settled) {
				const headerEnd = buffer.indexOf("\r\n\r\n");
				if (headerEnd < 0) return;
				const length = /content-length:\s*(\d+)/i.exec(buffer.toString("latin1", 0, headerEnd));
				if (!length) return fail("malformed");
				const bodyStart = headerEnd + 4;
				const bodyEnd = bodyStart + Number(length[1]);
				if (buffer.length < bodyEnd) return;
				let message: unknown;
				try {
					message = JSON.parse(buffer.toString("utf8", bodyStart, bodyEnd));
				} catch {
					return fail("malformed");
				}
				buffer = buffer.subarray(bodyEnd);
				if (isObject(message)) onMessage(message);
			}
		});
		// A broken pipe must end the read, never crash the hub.
		child.stdout?.on("error", () => fail("provider_error"));
		// The child closed its output without answering the read.
		child.stdout?.on("end", () => fail("provider_error"));

		send(CONNECT_ID, "connect");
	});
}

/**
 * Ends stdin (the server exits on it), sends SIGTERM to the child's process
 * group, and SIGKILL to the group after the grace, even when the CLI itself has
 * already exited: something it started may still run there.
 */
function closeChild(child: ChildProcess): void {
	try {
		child.stdin?.end();
	} catch {
		// already closed
	}
	_copilotQuotaImpl.killTree(child, "SIGTERM");
	const timer = setTimeout(() => _copilotQuotaImpl.killTree(child, "SIGKILL"), _copilotQuotaImpl.closeGraceMs);
	timer.unref?.();
}

/** The reason code for a JSON-RPC error. Its message is only matched here, never kept. */
function rpcErrorReason(error: unknown): QuotaReason {
	const text = isObject(error) && typeof error.message === "string" ? error.message.slice(0, 4096) : "";
	if (/\b429\b|too many requests|rate[ _-]?limit/i.test(text)) return "rate_limited";
	// The CLI's own logged-out answer is "Not authenticated. Please authenticate first."
	if (/\b401\b|unauthori[sz]ed|not authenticated|authenticate first|authentication (required|failed)|bad credentials|token[^.]{0,40}(expired|invalid|revoked)|(expired|invalid|revoked)[^.]{0,20}token|not (logged|signed) in/i.test(text))
		return "token_expired";
	return "provider_error";
}

// ---------------------------------------------------------------------------
// Parsing the answer

/**
 * The `{ quotaSnapshots, tokenBasedBilling }` answer → entitlement and windows.
 *
 * Only `premium_interactions` counts: it is the allowance a Copilot CLI run
 * spends. `chat` and `completions` are other products' quotas and are left out.
 *  - unlimited: isUnlimitedEntitlement, or an entitlement of -1.
 *  - unknown: no premium_interactions snapshot, one that does not say how much
 *    is included, or an entitlement of 0 (a percentage of nothing).
 *  - limited: one window, kind ai_credits when the account is on usage-based
 *    billing, else premium_requests. usedPercent = 100 - remainingPercentage.
 *    windowMinutes is null: a billing month has no fixed length.
 *
 * resetsAt is the provider's resetDate as given, also when it is not after the
 * time of the read (Copilot can answer its own "now"): such a time says nothing
 * about the renewal, and whoever schedules on it has to check it. Wrong types,
 * a limited entitlement without a percentage or a bad date → malformed.
 */
export function parseCopilotQuota(raw: unknown): ParsedQuota {
	if (!isObject(raw) || !isObject(raw.quotaSnapshots)) throw new QuotaFailure("malformed");
	const snapshot = raw.quotaSnapshots.premium_interactions ?? null;
	if (snapshot === null) return { windows: [], entitlement: "unknown" };
	if (!isObject(snapshot)) throw new QuotaFailure("malformed");
	const unlimited = snapshot.isUnlimitedEntitlement ?? null;
	const included = snapshot.entitlementRequests ?? null;
	if (unlimited !== null && typeof unlimited !== "boolean") throw new QuotaFailure("malformed");
	if (included !== null && (typeof included !== "number" || !Number.isFinite(included))) throw new QuotaFailure("malformed");
	if (unlimited === true || included === -1) return { windows: [], entitlement: "unlimited" };
	if (unlimited === null || included === null || included <= 0) return { windows: [], entitlement: "unknown" };

	const remaining = snapshot.remainingPercentage;
	if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining > 100) throw new QuotaFailure("malformed");
	return {
		entitlement: "limited",
		windows: [
			{
				kind: raw.tokenBasedBilling === true ? "ai_credits" : "premium_requests",
				scope: null,
				// Only the subtraction's float noise goes (100 - 48.175): never enough to move a value over a threshold.
				usedPercent: Number((100 - remaining).toFixed(9)),
				resetsAt: isoFromProviderTime(snapshot.resetDate ?? null),
				windowMinutes: null,
			},
		],
	};
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------

export const copilotQuotaProvider: QuotaProvider = {
	runner: "copilot",
	source: "copilot-account-quota",
	identify: (options) => (options?.dockerToken ? readCopilotDockerIdentity() : readCopilotIdentity()),
	fetchRaw: (identity, signal) => fetchCopilotQuota(identity, signal),
	parse: (raw) => parseCopilotQuota(raw),
};

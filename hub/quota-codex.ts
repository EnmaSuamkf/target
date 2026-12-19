/**
 * Codex subscription quota: the provider behind readQuota("codex").
 *
 * Source: the Codex app-server JSON-RPC method `account/rateLimits/read`
 * (codex-cli 0.179.0). The hub starts a short-lived `codex app-server` child
 * over stdio with the CODEX_HOME the runs use (CODEX_HOME, default ~/.codex),
 * sends `initialize`, the `initialized` notification and the read, and closes
 * the child on success, error and timeout. Messages are newline-delimited JSON
 * without a "jsonrpc" member, as the app-server speaks them.
 *
 * Confirmed read-only against the installed CLI (shape only, see
 * fixtures/quota/codex-rate-limits-read.json):
 *   result = {
 *     ordinaryUsageAllowed: boolean | null,
 *     rateLimits: RateLimitSnapshot,                      // the account-wide "codex" bucket
 *     rateLimitsByLimitId: { [limitId]: RateLimitSnapshot } | null,
 *     rateLimitResetCredits: {…} | null,
 *     accountId: string | null,                           // an identifier: never kept
 *     rateLimitUpsell: unknown | null,
 *   }
 *   RateLimitSnapshot = { limitId, limitName, normalModelSlug, primary, secondary,
 *                         credits, individualLimit, spendControlReached, planType,
 *                         rateLimitReachedType }
 *   window = { usedPercent: number, windowDurationMins: number | null, resetsAt: epoch seconds | null }
 * On a Plus account `primary` is the 300-minute window and `secondary` the
 * 10080-minute one; the code maps by `windowDurationMins`, not by position.
 *
 * Identity: `$CODEX_HOME/auth.json`, the file Codex itself keeps. The account
 * id is `tokens.account_id` (or the id_token's `chatgpt_account_id` claim),
 * the plan the id_token's `chatgpt_plan_type` claim. Nothing from that file is
 * logged, returned or passed on: the child gets no credential on its command
 * line or in its environment beyond what codex itself reads from CODEX_HOME.
 * A login kept in the OS keyring instead of auth.json reads as not_logged_in.
 *
 * Nothing the child prints (stdout, stderr, error messages) reaches a log
 * line, a reading or an error message: failures are reason codes only.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ParsedQuota, QuotaIdentity, QuotaProvider, QuotaWindow } from "./quota.ts";
import { QuotaFailure, isQuotaScope, isoFromProviderTime, windowKindForMinutes, type QuotaReason } from "./quota-shared.ts";

/** The Codex home the runs use: CODEX_HOME, else ~/.codex (as awb.ts and codex-mcp.ts resolve it). */
export function codexHome(): string {
	return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

// ---------------------------------------------------------------------------
// Identity (local files only)

/**
 * Codex renews a ChatGPT login on its own when its access token has expired,
 * and proactively once it is about a week old. The hub never lets a quota read
 * be the reason it does: with an access token expired (or about to) or a login
 * last refreshed this long ago, the read answers token_expired and codex is not
 * started (a run of codex renews it, as it always does).
 */
const CODEX_REFRESH_AFTER_MS = 8 * 24 * 60 * 60 * 1000;
const ACCESS_TOKEN_MARGIN_MS = 60_000;

/** auth_mode values that are a ChatGPT (subscription) login. Absent = older auth.json, treated the same. */
const CHATGPT_AUTH_MODES = new Set(["chatgpt", "chatgptAuthTokens"]);

interface CodexCredential {
	home: string;
}

/**
 * Who is logged in to Codex under `home`, from auth.json only. Never throws:
 *  - no auth.json → not_logged_in (accountId null)
 *  - API-key login (auth_mode "apikey", or only OPENAI_API_KEY) or another
 *    non-ChatGPT mode → unsupported_auth (accountId null: no plan windows)
 *  - unreadable / unparsable file, or a ChatGPT login without an account id → malformed
 *  - a login codex would renew before answering (access token expired, or last
 *    refreshed 8+ days ago) → token_expired with the account id, codex not started
 */
export function readCodexIdentity(home: string = codexHome()): QuotaIdentity {
	let text: string;
	try {
		text = fs.readFileSync(path.join(home, "auth.json"), "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return { accountId: null, reason: code === "ENOENT" || code === "ENOTDIR" ? "not_logged_in" : "provider_error" };
	}
	let auth: unknown;
	try {
		auth = JSON.parse(text);
	} catch {
		return { accountId: null, reason: "malformed" };
	}
	if (!isObject(auth)) return { accountId: null, reason: "malformed" };
	const mode = typeof auth.auth_mode === "string" ? auth.auth_mode : null;
	const tokens = isObject(auth.tokens) ? auth.tokens : null;
	const hasApiKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY !== "";
	if (mode !== null && !CHATGPT_AUTH_MODES.has(mode)) return { accountId: null, reason: "unsupported_auth" };
	if (!tokens) return { accountId: null, reason: hasApiKey ? "unsupported_auth" : "not_logged_in" };
	const claims = idTokenAuthClaims(tokens.id_token);
	const accountId = nonEmptyString(tokens.account_id) ?? nonEmptyString(claims?.chatgpt_account_id);
	if (!accountId) return { accountId: null, reason: "malformed" };
	const plan = planName(claims?.chatgpt_plan_type);
	const accessExp = jwtPayload(tokens.access_token)?.exp;
	if (typeof accessExp === "number" && Number.isFinite(accessExp) && accessExp * 1000 <= Date.now() + ACCESS_TOKEN_MARGIN_MS) {
		return { accountId, plan, reason: "token_expired" };
	}
	const lastRefresh = typeof auth.last_refresh === "string" ? Date.parse(auth.last_refresh) : Number.NaN;
	if (Number.isFinite(lastRefresh) && Date.now() - lastRefresh >= CODEX_REFRESH_AFTER_MS) {
		return { accountId, plan, reason: "token_expired" };
	}
	const credential: CodexCredential = { home };
	return { accountId, plan, credential };
}

/** The decoded payload of a JWT (not verified: it is Codex's own local file), or null. */
function jwtPayload(token: unknown): Record<string, unknown> | null {
	if (typeof token !== "string") return null;
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		return isObject(payload) ? payload : null;
	} catch {
		return null;
	}
}

/** The `https://api.openai.com/auth` claim of the id_token (decoded, not verified: it is Codex's own local file). */
function idTokenAuthClaims(idToken: unknown): Record<string, unknown> | null {
	const claim = jwtPayload(idToken)?.["https://api.openai.com/auth"];
	return isObject(claim) ? claim : null;
}

// ---------------------------------------------------------------------------
// The app-server call

/** Test seams: the process spawner, the binary lookup, the process-tree killer and the close grace. */
export const _codexQuotaImpl = {
	spawn: spawn as (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
	findCodex: findCodexBinary as () => string | null,
	killTree: killProcessTree as (child: ChildProcess, signal: NodeJS.Signals) => void,
	/** After SIGTERM, a child still running this long later gets SIGKILL. */
	closeGraceMs: 2_000,
};

const INITIALIZE_ID = 1;
const READ_ID = 2;
/** More than this on stdout without the answer is not a rate-limit read. */
const MAX_STDOUT_BYTES = 1024 * 1024;

/** `codex` on PATH, else next to the node binary (where an nvm global install puts it). null when none is executable. */
function findCodexBinary(): string | null {
	const name = process.platform === "win32" ? "codex.exe" : "codex";
	const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
	dirs.push(path.dirname(process.execPath));
	for (const dir of dirs) {
		const file = path.join(dir, name);
		try {
			fs.accessSync(file, fs.constants.X_OK);
			if (fs.statSync(file).isFile()) return file;
		} catch {
			// not here
		}
	}
	return null;
}

/** The child runs in its own process group (detached), so the whole group goes, not just codex. */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch {
			// group already gone or not a group leader: fall back to the child itself
		}
	}
	try {
		child.kill(signal);
	} catch {
		// already exited
	}
}

/**
 * Only what codex needs from the hub's environment: system basics, proxy and
 * CA settings, and codex's / OpenAI's own variables. Hub secrets (tokens in
 * TARGET_*, SLACK_*, …) are not handed to the child.
 */
const CHILD_ENV_KEYS =
	/^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TMPDIR|TEMP|TMP|SYSTEMROOT|SystemRoot|USERPROFILE|APPDATA|LOCALAPPDATA|DBUS_SESSION_BUS_ADDRESS|LC_[A-Z_]+|XDG_[A-Z_]+|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|CODEX_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+)$/;

function childEnv(home: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && CHILD_ENV_KEYS.test(key)) env[key] = value;
	}
	env.CODEX_HOME = home;
	return env;
}

/**
 * Runs one `account/rateLimits/read` and returns its `result` (unparsed).
 * Rejects with QuotaFailure: cli_missing (no codex binary / spawn ENOENT),
 * timeout (the signal aborted), token_expired / rate_limited / provider_error
 * (a JSON-RPC error, by what it says), provider_error (the child ended without
 * answering), malformed (an answer without a result, or too much output).
 * The child is closed in every case.
 */
export function fetchCodexRateLimits(identity: QuotaIdentity, signal: AbortSignal): Promise<unknown> {
	const credential = identity.credential as CodexCredential | undefined;
	const home = typeof credential?.home === "string" ? credential.home : codexHome();
	const bin = _codexQuotaImpl.findCodex();
	if (!bin) return Promise.reject(new QuotaFailure("cli_missing"));
	if (signal.aborted) return Promise.reject(new QuotaFailure("timeout"));

	return new Promise((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = _codexQuotaImpl.spawn(bin, ["app-server"], {
				env: childEnv(home),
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
		const onAbort = () => finish(new QuotaFailure("timeout"));
		signal.addEventListener("abort", onAbort, { once: true });

		const send = (message: Record<string, unknown>) => {
			try {
				child.stdin?.write(`${JSON.stringify(message)}\n`);
			} catch {
				finish(new QuotaFailure("provider_error"));
			}
		};
		const onMessage = (message: Record<string, unknown>) => {
			// Notifications (configWarning, …) and server requests carry a method: not ours.
			if (message.method !== undefined) return;
			if (message.id === INITIALIZE_ID) {
				if (message.error !== undefined) return finish(new QuotaFailure(rpcErrorReason(message.error)));
				send({ method: "initialized" });
				send({ id: READ_ID, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
				return;
			}
			if (message.id === READ_ID) {
				if (message.error !== undefined) return finish(new QuotaFailure(rpcErrorReason(message.error)));
				if (!("result" in message)) return finish(new QuotaFailure("malformed"));
				// The login may have changed between identify() and the child reading
				// auth.json: never file another account's windows under this one's key.
				if (readCodexIdentity(home).accountId !== identity.accountId) return finish(new QuotaFailure("provider_error"));
				finish(null, message.result);
			}
		};

		child.on("error", (err: NodeJS.ErrnoException) => {
			finish(new QuotaFailure(err.code === "ENOENT" || err.code === "EACCES" ? "cli_missing" : "provider_error"));
		});
		child.stdin?.on("error", () => {
			// EPIPE when the child is gone; its end of stdout reports that.
		});
		child.stderr?.on("error", () => {
			// a discarded stream: its errors are not ours to report
		});
		child.stderr?.resume(); // drained and discarded, never read
		let buffer = "";
		let received = 0;
		const consume = (final: boolean) => {
			let newline: number;
			while (!settled && (newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				parseLine(line);
			}
			if (final && !settled && buffer.trim() !== "") parseLine(buffer);
		};
		const parseLine = (line: string) => {
			if (line.trim() === "") return;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				return; // not a protocol line: ignored, never echoed
			}
			if (isObject(message)) onMessage(message);
		};
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			received += Buffer.byteLength(chunk);
			if (received > MAX_STDOUT_BYTES) return finish(new QuotaFailure("malformed"));
			buffer += chunk;
			consume(false);
		});
		child.stdout?.on("error", () => {
			// A broken pipe must end the read, never crash the hub.
			finish(new QuotaFailure("provider_error"));
		});
		child.stdout?.on("end", () => {
			consume(true);
			// The child closed its output without answering the read.
			finish(new QuotaFailure("provider_error"));
		});

		send({
			id: INITIALIZE_ID,
			method: "initialize",
			params: {
				clientInfo: { name: "target_hub", title: null, version: "1.0.0" },
				capabilities: { experimentalApi: false, requestAttestation: false },
			},
		});
	});
}

/**
 * Ends stdin, sends SIGTERM to the child's process group, and SIGKILL to the
 * group after the grace. Both go to the GROUP even when codex itself has
 * already exited: something it started may still run there and ignore SIGTERM.
 * A group that is already empty answers ESRCH, which is ignored.
 */
function closeChild(child: ChildProcess): void {
	try {
		child.stdin?.end();
	} catch {
		// already closed
	}
	_codexQuotaImpl.killTree(child, "SIGTERM");
	const timer = setTimeout(() => _codexQuotaImpl.killTree(child, "SIGKILL"), _codexQuotaImpl.closeGraceMs);
	timer.unref?.();
}

/**
 * The reason code for a JSON-RPC error, from what its message/data say. The
 * text is only matched here, never kept.
 */
function rpcErrorReason(error: unknown): QuotaReason {
	let text = "";
	if (isObject(error)) {
		const parts: string[] = [];
		if (typeof error.message === "string") parts.push(error.message);
		if (error.data !== undefined) {
			try {
				parts.push(JSON.stringify(error.data));
			} catch {
				// unserializable data: ignore it
			}
		}
		text = parts.join(" ").slice(0, 4096);
	}
	// Narrow on purpose: codex's own "authentication required to read rate limits" is an auth error.
	if (/\b429\b|too many requests|rate[ _-]?limited|rate[ _-]?limit (exceeded|reached|hit)/i.test(text)) return "rate_limited";
	if (
		/\b401\b|unauthori[sz]ed|invalid_grant|refresh[ _-]?token|access[ _-]?token|token (has )?expired|expired token|log(ged)? ?in again|sign(ed)? ?in again|re-?authenticat|authentication required|not (logged|signed) in/i.test(
			text,
		)
	)
		return "token_expired";
	return "provider_error";
}

// ---------------------------------------------------------------------------
// Parsing the answer

/**
 * `account/rateLimits/read` result → windows.
 *  - `rateLimits` (the account-wide bucket) gives the windows with scope null.
 *    It must report at least one window (primary or secondary), else malformed.
 *  - Every other bucket of `rateLimitsByLimitId` is model-scoped: its windows
 *    get the bucket's model (normalModelSlug, else limitName, else its limit
 *    id) as scope. A bucket whose name is not a safe scope is left out.
 *  - A window maps by `windowDurationMins`: 300 → five_hour, 10080 → weekly.
 *    Any other length, or null, is left out (never guessed from its position).
 *  - usedPercent is kept exactly; resetsAt (epoch seconds) becomes ISO UTC.
 *  - Wrong types anywhere in a window → malformed. Identifiers in the answer
 *    (accountId, …) are never read.
 */
export function parseCodexRateLimits(raw: unknown): ParsedQuota {
	if (!isObject(raw) || !isObject(raw.rateLimits)) throw new QuotaFailure("malformed");
	const main = raw.rateLimits;
	const windows = snapshotWindows(main, null, true);
	const mainId = typeof main.limitId === "string" ? main.limitId : "codex";
	const buckets = raw.rateLimitsByLimitId;
	if (buckets !== undefined && buckets !== null) {
		if (!isObject(buckets)) throw new QuotaFailure("malformed");
		for (const [limitId, snapshot] of Object.entries(buckets)) {
			if (limitId === mainId || snapshot === null || snapshot === undefined) continue;
			if (!isObject(snapshot)) throw new QuotaFailure("malformed");
			const scope = bucketScope(limitId, snapshot);
			if (scope === null) continue;
			windows.push(...snapshotWindows(snapshot, scope, false));
		}
	}
	return { windows, plan: planName(main.planType) };
}

function snapshotWindows(snapshot: Record<string, unknown>, scope: string | null, required: boolean): QuotaWindow[] {
	const reported = [snapshot.primary, snapshot.secondary].filter((w) => w !== null && w !== undefined);
	if (required && reported.length === 0) throw new QuotaFailure("malformed");
	const windows: QuotaWindow[] = [];
	for (const window of reported) {
		const mapped = codexWindow(window, scope);
		if (mapped) windows.push(mapped);
	}
	return windows;
}

function codexWindow(value: unknown, scope: string | null): QuotaWindow | null {
	if (!isObject(value)) throw new QuotaFailure("malformed");
	const { usedPercent, windowDurationMins, resetsAt } = value;
	if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) throw new QuotaFailure("malformed");
	if (windowDurationMins === undefined || resetsAt === undefined) throw new QuotaFailure("malformed");
	if (windowDurationMins !== null && (typeof windowDurationMins !== "number" || !Number.isFinite(windowDurationMins))) {
		throw new QuotaFailure("malformed");
	}
	const resets = isoFromProviderTime(resetsAt);
	if (windowDurationMins === null) return null;
	const kind = windowKindForMinutes(windowDurationMins);
	if (!kind) return null;
	return { kind, scope, usedPercent, resetsAt: resets, windowMinutes: windowDurationMins };
}

function bucketScope(limitId: string, snapshot: Record<string, unknown>): string | null {
	for (const candidate of [snapshot.normalModelSlug, snapshot.limitName, limitId]) {
		if (isQuotaScope(candidate)) return candidate;
	}
	return null;
}

/** A plan name worth showing: a non-empty string other than "unknown". */
function planName(value: unknown): string | null {
	return typeof value === "string" && value !== "" && value !== "unknown" ? value : null;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------

export const codexQuotaProvider: QuotaProvider = {
	runner: "codex",
	source: "codex-app-server",
	identify: () => readCodexIdentity(),
	fetchRaw: (identity, signal) => fetchCodexRateLimits(identity, signal),
	parse: (raw) => parseCodexRateLimits(raw),
};

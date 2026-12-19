/**
 * Claude subscription quota: the provider behind readQuota("claude").
 *
 * Source "claude-oauth-usage": GET https://api.anthropic.com/api/oauth/usage,
 * the endpoint Claude Code's own usage screen reads (its binary calls
 * `/api/oauth/usage` with the `anthropic-beta: oauth-2025-04-20` header), sent
 * with the local OAuth access token. Read-only. The URL is fixed: no
 * environment variable can point the token anywhere else, and redirects are
 * not followed.
 *
 * Account: the one Claude Code uses on this machine.
 *  - credentials: `$CLAUDE_CONFIG_DIR/.credentials.json` (default
 *    ~/.claude/.credentials.json), object `claudeAiOauth` { accessToken,
 *    expiresAt (epoch ms), subscriptionType, accountUuid, … }.
 *  - config: `$CLAUDE_CONFIG_DIR/.claude.json` when CLAUDE_CONFIG_DIR is set,
 *    else ~/.claude.json, object `oauthAccount` { accountUuid, … }.
 * The account id is `claudeAiOauth.accountUuid` (it sits next to the token,
 * so it is always the token's account), else `oauthAccount.accountUuid`. The
 * plan is `claudeAiOauth.subscriptionType`.
 *
 * The hub only reads these files. It never refreshes, rewrites or rotates
 * Claude's credentials: an access token whose `expiresAt` has passed answers
 * "token_expired" without a request (Claude Code refreshes it on its next run).
 * The token goes only into the Authorization header of that one request; it
 * is never logged, returned or put in an error. A macOS keychain login (no
 * .credentials.json) reads as not_logged_in.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ParsedQuota, QuotaIdentity, QuotaProvider, QuotaWindow, QuotaWindowKind } from "./quota.ts";
import { QuotaFailure, isQuotaScope, isoFromProviderTime, type QuotaReason } from "./quota-shared.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
/** A usage answer is a few hundred bytes; anything this large is not one. */
const MAX_BODY_BYTES = 256 * 1024;

/** Claude Code's config dir: CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeConfigDir(): string {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

/** Claude Code's global config file: `$CLAUDE_CONFIG_DIR/.claude.json` when set, else ~/.claude.json. */
export function claudeGlobalConfigFile(): string {
	return process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(os.homedir(), ".claude.json");
}

/** Test seam: the HTTP client. */
export const _claudeQuotaImpl = {
	fetch: ((url: string, init: RequestInit) => globalThis.fetch(url, init)) as (url: string, init: RequestInit) => Promise<Response>,
};

// ---------------------------------------------------------------------------
// Identity (local files only)

interface ClaudeCredential {
	accessToken: string;
}

type ReadResult = { ok: true; value: unknown } | { ok: false; missing: boolean };

function readJsonFile(file: string): ReadResult {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return { ok: false, missing: code === "ENOENT" || code === "ENOTDIR" };
	}
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false, missing: false };
	}
}

/**
 * Who is logged in to Claude Code, from its local files only. Never throws,
 * never writes:
 *  - no OAuth login (no .credentials.json, or no `claudeAiOauth` access token):
 *    unsupported_auth when the config holds an API key (`primaryApiKey`),
 *    else not_logged_in — accountId null either way
 *  - unreadable / unparsable credentials, or a login without an account id → malformed
 *  - an access token whose `expiresAt` has passed → token_expired (accountId
 *    set, so the last good reading of that account can still be served stale)
 */
export function readClaudeIdentity(): QuotaIdentity {
	const credentials = readJsonFile(path.join(claudeConfigDir(), ".credentials.json"));
	if (!credentials.ok && !credentials.missing) return { accountId: null, reason: "malformed" };
	const oauth = credentials.ok && isObject(credentials.value) && isObject(credentials.value.claudeAiOauth) ? credentials.value.claudeAiOauth : null;
	if (credentials.ok && !isObject(credentials.value)) return { accountId: null, reason: "malformed" };

	const config = readJsonFile(claudeGlobalConfigFile());
	const configObject = config.ok && isObject(config.value) ? config.value : null;
	const accessToken = oauth ? nonEmptyString(oauth.accessToken) : null;
	if (!accessToken) {
		const apiKey = configObject !== null && nonEmptyString(configObject.primaryApiKey) !== null;
		return { accountId: null, reason: apiKey ? "unsupported_auth" : "not_logged_in" };
	}
	const oauthAccount = configObject && isObject(configObject.oauthAccount) ? configObject.oauthAccount : null;
	const accountId = nonEmptyString(oauth?.accountUuid) ?? nonEmptyString(oauthAccount?.accountUuid);
	if (!accountId) return { accountId: null, reason: "malformed" };
	const plan = nonEmptyString(oauth?.subscriptionType);

	const expiresAt = oauth?.expiresAt;
	if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
		const expiresAtMs = expiresAt > 1e11 ? expiresAt : expiresAt * 1000;
		if (expiresAtMs <= Date.now()) return { accountId, plan, reason: "token_expired" };
	}
	const credential: ClaudeCredential = { accessToken };
	return { accountId, plan, credential };
}

// ---------------------------------------------------------------------------
// The request

/** 401/403 → token_expired, 429 → rate_limited, any other non-2xx → http_error. */
export function claudeHttpStatusReason(status: number): QuotaReason {
	if (status === 401 || status === 403) return "token_expired";
	if (status === 429) return "rate_limited";
	return "http_error";
}

/**
 * One GET of the usage endpoint with the local access token. Returns the JSON
 * body (unparsed into windows). Rejects with QuotaFailure: the HTTP status
 * mapping above, timeout (the signal aborted), provider_error (network
 * failure), malformed (a body that is not JSON or is too large). Nothing of
 * the response or the error text is kept.
 */
export async function fetchClaudeUsage(identity: QuotaIdentity, signal: AbortSignal): Promise<unknown> {
	const credential = identity.credential as ClaudeCredential | undefined;
	const token = typeof credential?.accessToken === "string" ? credential.accessToken : null;
	if (!token) throw new QuotaFailure("not_logged_in");
	let response: Response;
	try {
		response = await _claudeQuotaImpl.fetch(CLAUDE_USAGE_URL, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${token}`,
				"anthropic-beta": CLAUDE_OAUTH_BETA,
				Accept: "application/json",
				"User-Agent": "target-hub (quota reader)",
			},
			redirect: "manual",
			signal,
		});
	} catch {
		throw new QuotaFailure(signal.aborted ? "timeout" : "provider_error");
	}
	if (response.status < 200 || response.status > 299) {
		try {
			await response.body?.cancel();
		} catch {
			// nothing to release
		}
		throw new QuotaFailure(claudeHttpStatusReason(response.status));
	}
	let text: string;
	try {
		text = await response.text();
	} catch {
		throw new QuotaFailure(signal.aborted ? "timeout" : "provider_error");
	}
	if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new QuotaFailure("malformed");
	try {
		return JSON.parse(text);
	} catch {
		throw new QuotaFailure("malformed");
	}
}

// ---------------------------------------------------------------------------
// Parsing and validating the answer

/** Model families whose legacy `seven_day_<family>` window is a model-scoped weekly window. */
export const CLAUDE_MODEL_FAMILIES = ["opus", "sonnet", "haiku"] as const;

/** `limits[].kind` → window kind ("Classify a row on this, never on a label", as Claude Code's own code says). */
const LIMIT_KINDS: Record<string, { kind: QuotaWindowKind; scoped: boolean; windowMinutes: number }> = {
	session: { kind: "five_hour", scoped: false, windowMinutes: 300 },
	weekly_all: { kind: "weekly", scoped: false, windowMinutes: 10080 },
	weekly_scoped: { kind: "weekly", scoped: true, windowMinutes: 10080 },
};

/**
 * Usage answer → windows. Validated before it is trusted.
 *
 * The answer (confirmed read-only on 2026-12-19, see
 * fixtures/quota/claude-oauth-usage.json) carries the windows twice:
 *  - `limits[]`: one row per meter, `{ kind, group, percent, percent_precise,
 *    resets_at, scope, scope_key, … }`. `kind` "session" → five_hour (300),
 *    "weekly_all" → weekly (10080) with scope null, "weekly_scoped" → weekly
 *    with scope = the model family (`scope_key`, else `scope.model.display_name`,
 *    lower-cased). This is where a model-scoped weekly window shows up on a
 *    current account; other kinds are left out.
 *  - the older fields `five_hour`, `seven_day` and `seven_day_<family>`
 *    (opus, sonnet, haiku) `{ utilization, utilization_precise, resets_at }`.
 *    They fill in only the windows `limits` does not give (same kind and
 *    scope); seven_day_oauth_apps, seven_day_cowork, extra_usage, … are not
 *    model windows and are left out.
 *
 * Rules: the body must be an object with `limits`, `five_hour` or `seven_day`,
 * else malformed. A window that is absent or null is not reported and is left
 * out (never 0%). A reported window must have a finite, non-negative
 * percentage and a valid reset date, else the whole answer is malformed.
 * Percentages are already 0–100: `*_precise` (e.g. 52.9) is taken when it is a
 * number, else `percent` / `utilization` (the provider's rounded 53); neither is
 * rounded or clamped here.
 */
export function parseClaudeUsage(raw: unknown): ParsedQuota {
	if (!isObject(raw) || (!("limits" in raw) && !("five_hour" in raw) && !("seven_day" in raw))) throw new QuotaFailure("malformed");
	const windows: QuotaWindow[] = [];
	const has = (kind: QuotaWindowKind, scope: string | null) => windows.some((w) => w.kind === kind && w.scope === scope);

	const limits = raw.limits;
	if (limits !== undefined && limits !== null) {
		if (!Array.isArray(limits)) throw new QuotaFailure("malformed");
		for (const row of limits) {
			if (!isObject(row)) throw new QuotaFailure("malformed");
			const meter = typeof row.kind === "string" ? LIMIT_KINDS[row.kind] : undefined;
			if (!meter) continue;
			let scope: string | null = null;
			if (meter.scoped) {
				scope = limitScope(row);
				if (scope === null) continue; // a scoped meter without a usable model name: left out
			}
			if (has(meter.kind, scope)) continue;
			windows.push(validWindow(row.percent_precise, row.percent, row, meter.kind, scope, meter.windowMinutes));
		}
	}

	const legacy = (value: unknown, kind: QuotaWindowKind, scope: string | null, windowMinutes: number) => {
		if (value === undefined || value === null || has(kind, scope)) return;
		if (!isObject(value)) throw new QuotaFailure("malformed");
		windows.push(validWindow(value.utilization_precise, value.utilization, value, kind, scope, windowMinutes));
	};
	legacy(raw.five_hour, "five_hour", null, 300);
	legacy(raw.seven_day, "weekly", null, 10080);
	for (const family of CLAUDE_MODEL_FAMILIES) legacy(raw[`seven_day_${family}`], "weekly", family, 10080);
	return { windows, plan: null };
}

/** A reported window: the precise percentage when given, else the plain one (required); a valid reset date (required). */
function validWindow(
	precise: unknown,
	plain: unknown,
	source: Record<string, unknown>,
	kind: QuotaWindowKind,
	scope: string | null,
	windowMinutes: number,
): QuotaWindow {
	if (typeof plain !== "number" || !Number.isFinite(plain) || plain < 0) throw new QuotaFailure("malformed");
	const usedPercent = typeof precise === "number" && Number.isFinite(precise) && precise >= 0 ? precise : plain;
	if (!("resets_at" in source) || source.resets_at === null) throw new QuotaFailure("malformed");
	const resetsAt = isoFromProviderTime(source.resets_at);
	return { kind, scope, usedPercent, resetsAt, windowMinutes };
}

/** The model family of a scoped `limits` row, lower-cased, when it is a safe scope name. */
function limitScope(row: Record<string, unknown>): string | null {
	const scope = isObject(row.scope) ? row.scope : null;
	const model = scope && isObject(scope.model) ? scope.model : null;
	for (const candidate of [row.scope_key, model?.display_name]) {
		if (typeof candidate !== "string") continue;
		const name = candidate.trim().toLowerCase();
		if (isQuotaScope(name)) return name;
	}
	return null;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------

export const claudeQuotaProvider: QuotaProvider = {
	runner: "claude",
	source: "claude-oauth-usage",
	identify: () => readClaudeIdentity(),
	fetchRaw: (identity, signal) => fetchClaudeUsage(identity, signal),
	parse: (raw) => parseClaudeUsage(raw),
	httpStatusReason: claudeHttpStatusReason,
};

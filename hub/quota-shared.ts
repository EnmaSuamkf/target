/**
 * The runtime values the quota core (quota.ts) and its providers
 * (quota-codex.ts, …) share. A leaf module: it imports nothing from the quota
 * modules, so quota.ts can import the providers without an import cycle.
 * Everything here is re-exported by quota.ts, which stays the public entry.
 */

/**
 * Why a reading is not "ok". Every code means "unknown", never "limited".
 *  - not_logged_in: no account is logged in for the runner on this machine.
 *  - token_expired: the login exists but its token is expired or rejected (401).
 *  - unsupported_auth: a login without plan windows (API key, non-subscription).
 *  - cli_missing: the runner's CLI is not installed or cannot be started.
 *  - timeout: the provider did not answer within the timeout.
 *  - malformed: the provider answered something that does not validate.
 *  - http_error: the provider answered an HTTP error (other than 401/429).
 *  - rate_limited: the provider's usage endpoint answered 429, or said it is rate limited.
 *  - provider_error: anything else (unexpected failure, invalid simulation file).
 */
export const QUOTA_REASONS = [
	"not_logged_in",
	"token_expired",
	"unsupported_auth",
	"cli_missing",
	"timeout",
	"malformed",
	"http_error",
	"rate_limited",
	"provider_error",
] as const;
export type QuotaReason = (typeof QUOTA_REASONS)[number];

export function isQuotaReason(value: unknown): value is QuotaReason {
	return typeof value === "string" && (QUOTA_REASONS as readonly string[]).includes(value);
}

export type QuotaWindowKind = "five_hour" | "weekly";

/** A provider failure with its reason code. Its message is the code itself, never provider output. */
export class QuotaFailure extends Error {
	readonly reason: QuotaReason;
	constructor(reason: QuotaReason) {
		super(reason);
		this.name = "QuotaFailure";
		this.reason = reason;
	}
}

/** Default mapping of an HTTP error status to a reason code. */
export function httpStatusReason(status: number): QuotaReason {
	if (status === 401) return "token_expired";
	if (status === 429) return "rate_limited";
	return "http_error";
}

/**
 * The window kind for a window length in minutes: only exactly 300 (five
 * hours) and 10080 (a week) map to a kind. Any other length returns null and
 * the window is left out.
 */
export function windowKindForMinutes(minutes: number): QuotaWindowKind | null {
	if (minutes === 300) return "five_hour";
	if (minutes === 10080) return "weekly";
	return null;
}

/**
 * A provider's reset time as ISO 8601 UTC. Numbers are epoch seconds (a value
 * above 1e11 — beyond the year 5000 in seconds — is taken as epoch
 * milliseconds); strings must parse as a date. null stays null. Anything else
 * throws QuotaFailure("malformed").
 */
export function isoFromProviderTime(value: unknown): string | null {
	if (value === null) return null;
	let ms: number;
	if (typeof value === "number" && Number.isFinite(value)) ms = value > 1e11 ? value : value * 1000;
	else if (typeof value === "string" && value.trim() !== "") ms = Date.parse(value);
	else throw new QuotaFailure("malformed");
	if (!Number.isFinite(ms)) throw new QuotaFailure("malformed");
	const date = new Date(ms);
	if (Number.isNaN(date.getTime())) throw new QuotaFailure("malformed");
	return date.toISOString();
}

const SCOPE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;

/** Whether a model scope name is safe to show: 1–40 letters, digits, space, "_", "." or "-", starting alphanumeric. */
export function isQuotaScope(value: unknown): value is string {
	return typeof value === "string" && SCOPE_SHAPE.test(value);
}

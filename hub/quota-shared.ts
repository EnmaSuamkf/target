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

/**
 * What a window meters. Claude and Codex report time windows (five_hour,
 * weekly). Copilot reports one monthly allowance, named by its unit:
 * premium_requests, or ai_credits on usage-based billing.
 */
export type QuotaWindowKind = "five_hour" | "weekly" | "premium_requests" | "ai_credits";

/**
 * What a Copilot account is entitled to:
 *  - limited: an allowance with a usage percentage (the reading's windows).
 *  - unlimited: the provider says there is no limit. No windows.
 *  - unknown: the provider does not say, or there is no reading. No windows.
 *    Never the same as zero usage.
 */
export const QUOTA_ENTITLEMENTS = ["limited", "unlimited", "unknown"] as const;
export type QuotaEntitlement = (typeof QUOTA_ENTITLEMENTS)[number];

export function isQuotaEntitlement(value: unknown): value is QuotaEntitlement {
	return typeof value === "string" && (QUOTA_ENTITLEMENTS as readonly string[]).includes(value);
}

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

/** An ISO 8601 date-time with a time zone (Z or ±hh:mm), the only string form a reset time may take. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * A provider's reset time as ISO 8601 UTC. Numbers are epoch seconds (a value
 * above 1e11 — beyond the year 5000 in seconds — is taken as epoch
 * milliseconds); strings must be an ISO 8601 date-time with a time zone
 * (`Date.parse` alone would take "0" for the year 2000). null stays null.
 * Anything else throws QuotaFailure("malformed").
 */
export function isoFromProviderTime(value: unknown): string | null {
	if (value === null) return null;
	let ms: number;
	if (typeof value === "number" && Number.isFinite(value)) ms = value > 1e11 ? value : value * 1000;
	else if (typeof value === "string" && ISO_DATE_TIME.test(value.trim())) ms = Date.parse(value.trim());
	else throw new QuotaFailure("malformed");
	if (!Number.isFinite(ms)) throw new QuotaFailure("malformed");
	const date = new Date(ms);
	if (Number.isNaN(date.getTime())) throw new QuotaFailure("malformed");
	return date.toISOString();
}

/**
 * Shapes of identifiers and secrets that must never be shown as a plan or a
 * scope, even when a provider puts one there: UUID-like or long hex runs,
 * long digit runs, known token prefixes, and anything with "@", "/" or "\\".
 */
const IDENTIFIER_SHAPES = [
	/[0-9a-f]{8}-[0-9a-f]{4}/i,
	/[0-9a-f]{12,}/i,
	/\d{6,}/,
	/^(sk|rk)-/i,
	/^(ghp|gho|ghs|ghu|ghr)_/i,
	/^github_pat_/i,
	/^xox[a-z]-/i,
	/^eyJ/,
	/[@/\\]/,
];

/** Whether a string looks like an identifier or a secret rather than a name. */
export function looksLikeIdentifier(value: string): boolean {
	return IDENTIFIER_SHAPES.some((shape) => shape.test(value));
}

const SCOPE_SHAPE = /^[A-Za-z][A-Za-z0-9 _.-]{0,39}$/;
const PLAN_SHAPE = /^[A-Za-z][A-Za-z0-9 _.+-]{0,31}$/;

/**
 * Whether a model scope name is safe to show: 1–40 letters, digits, space,
 * "_", "." or "-", starting with a letter, and not identifier-shaped.
 */
export function isQuotaScope(value: unknown): value is string {
	return typeof value === "string" && SCOPE_SHAPE.test(value) && !looksLikeIdentifier(value);
}

/**
 * Whether a plan name is safe to show: 1–32 letters, digits, space, "_", ".",
 * "+" or "-", starting with a letter, and not identifier-shaped.
 */
export function isQuotaPlan(value: unknown): value is string {
	return typeof value === "string" && PLAN_SHAPE.test(value) && !looksLikeIdentifier(value);
}

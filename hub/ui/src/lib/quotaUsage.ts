/**
 * Pure helpers behind Settings → Quota (components/QuotaSection.tsx; usage
 * protection, milestone 3, contract row S5): the threshold field's validation,
 * and the usage table built from GET /api/quota — one row per runner with its
 * status, the reason code when it is not `ok`, each window (kind, scope, used %,
 * local reset time, highlighted above the threshold), Copilot's entitlement,
 * when it was fetched and how old it is.
 *
 * A row is built from an explicit list of the reading's fields, so nothing the
 * API might add later reaches the page by accident; and the reading itself
 * carries no token, email, account id or raw provider output (docs/quota.md).
 * Kept free of React and the DOM so the hub's node:test suite can drive it
 * (hub/ui-quota-settings.test.ts).
 */
import type { QuotaEntitlement, QuotaReading, QuotaReadingStatus, QuotaReadingWindow, QuotaReason, QuotaRunner } from "../api/types.ts";
import { formatUsedPercent, quotaDateTime, quotaWindowName } from "./quotaWait.ts";

// --- the threshold field -------------------------------------------------------

/**
 * A threshold field as typed → the number to save, or the inline error to show
 * instead (and nothing is sent). Mirrors the hub's rule for a saved threshold
 * (milestone 6, `normalizeQuotaThreshold`): a whole number from 1 to 100.
 */
export function parseThresholdInput(text: string): { ok: true; value: number } | { ok: false; error: string } {
	const trimmed = text.trim();
	if (trimmed === "") return { ok: false, error: "Enter a threshold from 1 to 100." };
	// Number("") and Number(" ") are 0, and Number("0x10") is 16: only plain
	// decimal numbers are accepted.
	if (!/^[+]?(\d+(\.\d*)?|\.\d+)$/.test(trimmed)) return { ok: false, error: "The threshold must be a whole number from 1 to 100." };
	const value = Number(trimmed);
	if (!Number.isFinite(value) || value < 1 || value > 100) {
		return { ok: false, error: "The threshold must be from 1 to 100 (a window above it makes launches wait)." };
	}
	if (!Number.isInteger(value)) return { ok: false, error: "The threshold must be a whole number from 1 to 100 (no decimals)." };
	return { ok: true, value };
}

/**
 * The inline error for a refused save: the HTTP status, the hub's `error` code
 * and, for a 400, the hub's own `message` naming the field when it sent one.
 */
export function quotaSettingsSaveError(status: number, code: string, message?: string | null): string {
	if (status === 400 && code === "invalid_quota_settings") {
		return typeof message === "string" && message.trim() !== ""
			? `The hub refused these settings (invalid_quota_settings): ${message.trim()}.`
			: "The hub refused these settings (invalid_quota_settings): a threshold must be a whole number from 1 to 100.";
	}
	if (status === 403) return "Your role does not allow this (requires client.workflows.execute or client.workflows.manage).";
	if (status === 401) return "Log in again: the admin token is missing or invalid.";
	if (status === 0) return `The hub did not answer${code ? ` (${code})` : ""}.`;
	return `Could not save the quota settings: ${code || `HTTP ${status}`}.`;
}

// --- the highlight -------------------------------------------------------------------

/**
 * Whether a window is above the threshold — the gate's own rule: strictly
 * greater, on the unrounded value (at 90, 90 is not above and 90.4 is). Only a
 * window of an `ok` reading is a confirmed limit: a `stale` one (the last good
 * windows) and an `unavailable` one (no windows) never block.
 */
export function windowAboveThreshold(usedPercent: number, thresholdPercent: number | null | undefined): boolean {
	if (thresholdPercent === null || thresholdPercent === undefined || !Number.isFinite(thresholdPercent)) return false;
	return Number.isFinite(usedPercent) && usedPercent > thresholdPercent;
}

/**
 * The tooltip of a highlighted window, by the saved settings: with usage
 * protection on, launches on that account wait; with it off, the gate lets them
 * through, so the tooltip must not say they wait.
 */
export function aboveThresholdTitle(thresholdPercent: number, enabled: boolean): string {
	return enabled
		? `Above the ${formatUsedPercent(thresholdPercent)} threshold: launches on this account wait.`
		: `Above the ${formatUsedPercent(thresholdPercent)} threshold, but usage protection is off: launches are not held.`;
}

/**
 * Whether a window's own reset time has passed (by the browser's clock): its
 * usage was reset then, so — like the gate — it no longer blocks, and the
 * table does not highlight it. False when the provider gave no reset time.
 */
export function windowResetPassed(resetsAt: string | null | undefined, nowMs: number): boolean {
	if (!resetsAt) return false;
	const at = Date.parse(resetsAt);
	return Number.isFinite(at) && at <= nowMs;
}

/** A window's reset cell: "resets Dec 19, 17:40", "reset Dec 19, 12:00 (passed)", or that the provider gave none. */
export function usageWindowReset(resetsAt: string | null | undefined, nowMs: number): string {
	const when = quotaDateTime(resetsAt);
	if (!when) return "no reset time given";
	return windowResetPassed(resetsAt, nowMs) ? `reset ${when} (passed)` : `resets ${when}`;
}

/**
 * Copilot can give a reset time that is not after its own read: no renewal time
 * at all (the gate's `invalid_reset`, docs/quota.md "Copilot").
 */
function hasInvalidReset(reading: QuotaReading, window: QuotaReadingWindow): boolean {
	if (reading.runner !== "copilot" || !window.resetsAt || !reading.fetchedAt) return false;
	return Date.parse(window.resetsAt) <= Date.parse(reading.fetchedAt);
}

/**
 * The hub's cache TTL for a Copilot reading (quota-gate.ts `copilotUnconfirmed`,
 * which uses the 60 s cache): a reading older than this is stale and blocks nothing.
 */
const COPILOT_FRESH_MAX_SECONDS = 60;

/**
 * Whether this window makes launches wait, by the gate's rules. Only an `ok`
 * reading blocks: a `stale` one never does, for any runner. Claude and Codex:
 * above the threshold and not yet reset. Copilot: above the threshold in a
 * reading that is still fresh now (`ageSeconds`, aged live), whatever its reset
 * time says.
 */
function windowBlocks(
	reading: QuotaReading,
	window: QuotaReadingWindow,
	thresholdPercent: number | null,
	nowMs: number,
	ageSeconds: number | null,
): boolean {
	if (!windowAboveThreshold(window.usedPercent, thresholdPercent)) return false;
	if (reading.status !== "ok") return false;
	if (reading.runner !== "copilot") return !windowResetPassed(window.resetsAt, nowMs);
	return ageSeconds !== null && ageSeconds <= COPILOT_FRESH_MAX_SECONDS;
}

// --- age -----------------------------------------------------------------------------

/**
 * How old a reading is now: the hub's `ageSeconds` (as of its answer) plus the
 * time since that answer arrived — the browser's clock may differ from the
 * hub's, so `fetchedAt` is not subtracted from it. Null without a reading.
 */
export function readingAgeSeconds(ageSeconds: number | null, receivedAtMs: number, nowMs: number): number | null {
	if (ageSeconds === null || !Number.isFinite(ageSeconds)) return null;
	return Math.max(0, Math.floor(ageSeconds + Math.max(0, nowMs - receivedAtMs) / 1000));
}

/** "just now" under 5 s, "42 s ago", "7 min ago", "1 h 05 min ago", "2 d 3 h ago"; "—" without one. */
export function formatAge(seconds: number | null): string {
	if (seconds === null || !Number.isFinite(seconds)) return "—";
	const s = Math.max(0, Math.floor(seconds));
	if (s < 5) return "just now";
	if (s < 60) return `${s} s ago`;
	if (s < 3600) return `${Math.floor(s / 60)} min ago`;
	if (s < 86400) return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} min ago`;
	return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h ago`;
}

// --- the rows -------------------------------------------------------------------------

const RUNNER_LABEL: Record<QuotaRunner, string> = { claude: "Claude", codex: "Codex", copilot: "Copilot" };

/** What each reason code means (docs/quota.md "Reason codes"): always unknown, never limited. */
const REASON_TEXT: Record<QuotaReason, string> = {
	not_logged_in: "No account is logged in for this runner on this machine.",
	token_expired: "The login exists but its token is expired or was refused.",
	unsupported_auth: "This login has no plan windows (an API key or a non-subscription login).",
	cli_missing: "The runner's CLI is not installed or cannot start.",
	timeout: "The provider did not answer in time.",
	malformed: "The provider's answer did not validate.",
	http_error: "The provider answered an HTTP error.",
	rate_limited: "The provider's usage endpoint is rate limited.",
	provider_error: "A network or provider error.",
};

const STATUS_TEXT: Record<QuotaReadingStatus, string> = {
	ok: "Read from the provider.",
	stale: "The last refresh failed: these are the account's last good windows (kept up to 10 minutes).",
	unavailable: "No usable reading. Unknown is not a limit: launches go ahead.",
};

export interface QuotaUsageWindowRow {
	/** "five_hour" or "weekly · opus". */
	name: string;
	/** "42%", "90.4%". */
	percent: string;
	/** "resets Dec 19, 17:40" (local time), "reset … (passed)", or "no reset time given". */
	resets: string;
	/** Above the saved threshold and not yet reset: highlighted (the windows that make launches wait). */
	above: boolean;
}

export interface QuotaUsageRow {
	runner: QuotaRunner;
	runnerLabel: string;
	status: QuotaReadingStatus;
	statusText: string;
	/** The reason code when not `ok`, else null. */
	reason: QuotaReason | null;
	reasonText: string | null;
	windows: QuotaUsageWindowRow[];
	/** Local date and time with seconds, or "—". */
	fetched: string;
	/** "42 s ago", or "—". */
	age: string;
	/** The plan name, only when the API gave one. */
	plan: string | null;
	/** The opaque account hash, only when the API gave one (never an email or id). */
	accountKey: string | null;
	/** Where the windows come from ("simulated" on a QA hub). */
	source: string;
	/** Copilot only: what the account is entitled to. Absent for the other runners. */
	entitlement?: QuotaEntitlement;
}

/** What the Windows cell says without windows. Never a percentage: unlimited and unknown are not 0% used. */
export function noWindowsText(row: Pick<QuotaUsageRow, "status" | "entitlement">): string {
	if (row.status === "unavailable") return "No reading — never blocks a launch.";
	if (row.entitlement === "unlimited") return "Unlimited — never blocks a launch.";
	if (row.entitlement === "unknown") return "Usage unknown: Copilot did not say what is included — never blocks a launch.";
	return "No windows reported.";
}

/**
 * One table row from one reading, built from the reading's documented fields
 * only. `thresholdPercent` is the SAVED threshold (null while unknown: nothing
 * is highlighted); `receivedAtMs`/`nowMs` age the reading live.
 */
export function quotaUsageRow(
	reading: QuotaReading,
	thresholdPercent: number | null,
	receivedAtMs: number,
	nowMs: number,
): QuotaUsageRow {
	const status: QuotaReadingStatus = reading.status;
	const reason = status === "ok" ? null : (reading.reason ?? null);
	// An unavailable reading shows no windows, whatever it carries.
	const windows = status === "unavailable" ? [] : (reading.windows ?? []);
	const ageSeconds = readingAgeSeconds(reading.ageSeconds, receivedAtMs, nowMs);
	return {
		runner: reading.runner,
		runnerLabel: RUNNER_LABEL[reading.runner] ?? reading.runner,
		status,
		statusText: STATUS_TEXT[status] ?? status,
		reason,
		reasonText: reason ? (REASON_TEXT[reason] ?? null) : null,
		windows: windows.map((w) => ({
			name: quotaWindowName({ kind: w.kind, scope: w.scope }),
			percent: formatUsedPercent(w.usedPercent),
			resets: hasInvalidReset(reading, w) ? "no valid reset time" : usageWindowReset(w.resetsAt, nowMs),
			above: windowBlocks(reading, w, thresholdPercent, nowMs, ageSeconds),
		})),
		fetched: quotaDateTime(reading.fetchedAt, true) || "—",
		age: formatAge(ageSeconds),
		plan: typeof reading.plan === "string" && reading.plan !== "" ? reading.plan : null,
		accountKey: typeof reading.accountKey === "string" && reading.accountKey !== "" ? reading.accountKey : null,
		source: reading.source,
		...(reading.runner === "copilot" ? { entitlement: reading.entitlement ?? "unknown" } : {}),
	};
}

/** The account key as shown: its first 8 hex characters (the whole opaque hash is in the tooltip). */
export function shortAccountKey(accountKey: string): string {
	return accountKey.length > 8 ? `${accountKey.slice(0, 8)}…` : accountKey;
}

/**
 * The quota gate (usage protection, milestone 2, contract row G2): before an
 * agent launch, decide from the selected account's subscription quota reading
 * (quota.ts, contract rows Q1–Q6, unchanged) whether the launch may start now.
 *
 *  - `getQuotaSettings()` — `{ enabled, thresholdPercent }`, stored with the
 *    other hub settings (db.ts, key "quota"); defaults on / 90. A valid
 *    threshold is a number from 1 to 100.
 *  - `applicableWindows(reading, model)` — the windows of a reading that apply
 *    to a launch on `model`: the account-wide five_hour and weekly windows
 *    always; a model-scoped window (scope set) only when the model belongs to
 *    that family (the scope name appears in the model id or alias,
 *    case-insensitive). An unknown or default model gets only the account-wide
 *    windows.
 *  - `evaluateQuotaGate(input)` — pure: the effective runner and model of the
 *    launch, its reading and the settings in, a decision out:
 *      "allow"   a runner without quota readings (cursor, copilot, free-code,
 *                …), the gate switched off, or no applicable window above the
 *                threshold;
 *      "wait"    an "ok" or "stale" reading with at least one applicable window
 *                whose usedPercent is STRICTLY greater than the threshold
 *                (90 allows, 90.4 and 91 block) and which has not reset yet;
 *      "unknown" an "unavailable" reading (any reason code) or none at all.
 *                Unknown is never limited: the caller lets the launch start.
 *    `nextCheckAt` (wait only) is the latest resetsAt among the blocking
 *    windows plus 60 s, or now + 15 minutes when a blocking window has no
 *    resetsAt.
 *  - `checkQuotaGate(input)` — reads the reading through `readQuota` (or an
 *    injected reader, for tests) and evaluates it. Never throws.
 *
 * One rule beyond "usedPercent > threshold": a window whose own resetsAt is
 * already in the past (a reading served from the cache or stale across the
 * reset) no longer blocks. Its usage was reset at that time, the same
 * reasoning by which an unavailable reading stops holding a wait once every
 * blocking window's reset has passed (contract row G6). It also keeps
 * `nextCheckAt` from ever being in the past.
 *
 * Nothing here launches, defers or logs anything: the launch paths
 * (runner.ts / workflow.ts) call the gate and act on its decision.
 */
import { getStoredQuotaSettings, normalizeQuotaThresholdPercent, saveStoredQuotaSettings } from "./db.ts";
import { isQuotaRunner, readQuota, type QuotaReading, type QuotaRunner, type QuotaWindow, type QuotaWindowKind } from "./quota.ts";

// ---------------------------------------------------------------------------
// Settings

export interface QuotaSettings {
	/** False switches usage protection off: every launch is allowed without a reading. */
	enabled: boolean;
	/** A window blocks a launch only when its usedPercent is strictly greater than this (1–100). */
	thresholdPercent: number;
}

/** The quota-gate settings as stored (defaults `{ enabled: true, thresholdPercent: 90 }`). */
export function getQuotaSettings(): QuotaSettings {
	const stored = getStoredQuotaSettings();
	return { enabled: stored.enabled, thresholdPercent: stored.thresholdPercent };
}

/** A bad PUT /api/settings/quota body: 400 `{ error: "invalid_quota_settings" }`. */
export class QuotaSettingsError extends Error {
	readonly code = "invalid_quota_settings";
	constructor(message: string) {
		super(message);
		this.name = "QuotaSettingsError";
	}
}

/**
 * Validates a settings update: `enabled` (a boolean) and/or `thresholdPercent`
 * (a number from 1 to 100). At least one of them must be given; other fields
 * are ignored. Throws a QuotaSettingsError otherwise.
 */
export function parseQuotaSettingsUpdate(body: Record<string, unknown>): Partial<QuotaSettings> {
	const update: Partial<QuotaSettings> = {};
	const hasEnabled = Object.prototype.hasOwnProperty.call(body, "enabled");
	const hasThreshold = Object.prototype.hasOwnProperty.call(body, "thresholdPercent");
	if (!hasEnabled && !hasThreshold) throw new QuotaSettingsError("give enabled and/or thresholdPercent");
	if (hasEnabled) {
		if (typeof body.enabled !== "boolean") throw new QuotaSettingsError("enabled must be a boolean");
		update.enabled = body.enabled;
	}
	if (hasThreshold) {
		const threshold = normalizeQuotaThresholdPercent(body.thresholdPercent);
		if (threshold === null) throw new QuotaSettingsError("thresholdPercent must be a number from 1 to 100");
		update.thresholdPercent = threshold;
	}
	return update;
}

/** Saves an update (a field left out keeps its stored value) and returns the saved settings. */
export function saveQuotaSettings(update: Partial<QuotaSettings>): QuotaSettings {
	const saved = saveStoredQuotaSettings(update);
	return { enabled: saved.enabled, thresholdPercent: saved.thresholdPercent };
}

// ---------------------------------------------------------------------------
// Windows that apply to a model

/** True for no model at all or the CLI's default: only account-wide windows apply then. */
export function isDefaultModel(model: string | null | undefined): boolean {
	const value = (model ?? "").trim().toLowerCase();
	return value === "" || value === "default";
}

/** Whether `model` (an id or alias) belongs to the model family `scope`: the scope name appears in it, case-insensitive. */
export function modelBelongsToScope(model: string | null | undefined, scope: string): boolean {
	if (isDefaultModel(model)) return false;
	const family = scope.trim().toLowerCase();
	if (family === "") return false;
	return (model ?? "").toLowerCase().includes(family);
}

/**
 * The windows of `reading` that apply to a launch on `model`: every
 * account-wide window (scope null: five_hour, weekly), and a model-scoped
 * window only when the model belongs to its family. No reading → none.
 */
export function applicableWindows(reading: QuotaReading | null | undefined, model: string | null | undefined): QuotaWindow[] {
	if (!reading || !Array.isArray(reading.windows)) return [];
	return reading.windows.filter((window) => window.scope === null || modelBelongsToScope(model, window.scope));
}

// ---------------------------------------------------------------------------
// The decision

export type QuotaGateDecision = "allow" | "wait" | "unknown";

export interface QuotaBlockingWindow {
	kind: QuotaWindowKind;
	scope: string | null;
	usedPercent: number;
	resetsAt: string | null;
}

export interface QuotaGateResult {
	decision: QuotaGateDecision;
	/** The effective runner of the launch (any runner; only claude/codex can ever be "wait"). */
	runner: string;
	/** The effective model of the launch, trimmed; null when none (the CLI default). */
	model: string | null;
	thresholdPercent: number;
	/** The applicable windows above the threshold; empty unless "wait". */
	blockingWindows: QuotaBlockingWindow[];
	/** One line for logs and the UI, e.g. "claude five_hour 91% > 90%". Never a secret. */
	reason: string;
	/** "wait" only: when to read again (ISO 8601 UTC). null otherwise. */
	nextCheckAt: string | null;
}

export interface QuotaGateInput {
	/** The launch's effective runner (a standalone step's own runner, the recovery agent's, …). */
	runner: string;
	/** The launch's effective model (null/""/"default" = the CLI default). */
	model?: string | null;
	/** The runner's reading; null/undefined when none could be made (→ "unknown"). */
	reading?: QuotaReading | null;
	/** Defaults to the stored settings (`getQuotaSettings()`). */
	settings?: QuotaSettings;
	/** Defaults to the wall clock. */
	now?: number | Date;
}

/** After the latest blocking window resets, wait this long before reading again. */
export const QUOTA_RECHECK_AFTER_RESET_MS = 60_000;
/** When a blocking window has no reset time, read again after this long. */
export const QUOTA_RECHECK_WITHOUT_RESET_MS = 15 * 60_000;

function nowMs(now: number | Date | undefined): number {
	if (now instanceof Date) return now.getTime();
	if (typeof now === "number" && Number.isFinite(now)) return now;
	return Date.now();
}

function resetMs(window: QuotaWindow): number | null {
	if (typeof window.resetsAt !== "string") return null;
	const ms = Date.parse(window.resetsAt);
	return Number.isFinite(ms) ? ms : null;
}

/** A percentage for a reason line: up to two decimals, but never rounded down onto the threshold. */
function formatPercent(value: number, threshold?: number): string {
	const rounded = Math.round(value * 100) / 100;
	if (threshold !== undefined && value > threshold && rounded <= threshold) return String(value);
	return String(rounded);
}

function windowLabel(window: { kind: QuotaWindowKind; scope: string | null }): string {
	return window.scope === null ? window.kind : `${window.kind} (${window.scope})`;
}

/**
 * The gate's decision for one launch (contract row G2). Pure apart from the
 * default settings and clock; never throws for any reading.
 */
export function evaluateQuotaGate(input: QuotaGateInput): QuotaGateResult {
	const settings = input.settings ?? getQuotaSettings();
	const threshold = settings.thresholdPercent;
	const now = nowMs(input.now);
	const runner = String(input.runner ?? "");
	const model = typeof input.model === "string" && input.model.trim() !== "" ? input.model.trim() : null;
	const result = (decision: QuotaGateDecision, reason: string, blockingWindows: QuotaBlockingWindow[] = [], nextCheckAt: string | null = null): QuotaGateResult => ({
		decision,
		runner,
		model,
		thresholdPercent: threshold,
		blockingWindows,
		reason,
		nextCheckAt,
	});

	if (!isQuotaRunner(runner)) return result("allow", `${runner || "this runner"} has no subscription quota`);
	if (!settings.enabled) return result("allow", "usage protection is off");

	const reading = input.reading ?? null;
	if (reading === null) return result("unknown", `${runner} quota unknown (no reading)`);
	if (reading.runner !== runner) return result("unknown", `${runner} quota unknown (reading of another runner)`);
	if (reading.status !== "ok" && reading.status !== "stale") {
		return result("unknown", `${runner} quota unknown (${reading.reason ?? "unavailable"})`);
	}

	const windows = applicableWindows(reading, model).filter((window) => Number.isFinite(window.usedPercent));
	const stale = reading.status === "stale" ? " (stale reading)" : "";
	const blocking = windows.filter((window) => {
		if (!(window.usedPercent > threshold)) return false;
		const reset = resetMs(window);
		// Its own reset time has passed: the usage it reported is gone.
		return reset === null || reset > now;
	});

	if (blocking.length === 0) {
		const summary = windows.map((window) => `${windowLabel(window)} ${formatPercent(window.usedPercent)}%`).join(", ");
		return result("allow", `${runner} within ${threshold}%${summary ? ` (${summary})` : " (no applicable window)"}${stale}`);
	}

	const blockingWindows: QuotaBlockingWindow[] = blocking.map((window) => ({
		kind: window.kind,
		scope: window.scope,
		usedPercent: window.usedPercent,
		resetsAt: resetMs(window) === null ? null : window.resetsAt,
	}));
	const resets = blocking.map(resetMs);
	const nextCheckMs = resets.some((reset) => reset === null)
		? now + QUOTA_RECHECK_WITHOUT_RESET_MS
		: Math.max(...(resets as number[])) + QUOTA_RECHECK_AFTER_RESET_MS;
	const reason =
		blocking.map((window) => `${runner} ${windowLabel(window)} ${formatPercent(window.usedPercent, threshold)}% > ${threshold}%`).join("; ") + stale;
	return result("wait", reason, blockingWindows, new Date(nextCheckMs).toISOString());
}

// ---------------------------------------------------------------------------
// Read + decide

/** How the gate reads a runner's quota; `readQuota` unless a test injects a fake. */
export type QuotaReader = (runner: QuotaRunner, options: { refresh?: boolean }) => Promise<QuotaReading>;

export interface QuotaGateCheckInput {
	runner: string;
	model?: string | null;
	/** Bypass the reading cache (a recheck reads fresh: readQuota's `refresh`). */
	refresh?: boolean;
	/** Defaults to `readQuota`. */
	read?: QuotaReader;
	/** Defaults to the stored settings. */
	settings?: QuotaSettings;
	/** Defaults to the wall clock; read after the reading arrives. */
	clock?: () => number;
}

export interface QuotaGateCheck {
	gate: QuotaGateResult;
	/** The reading the decision was made on; null when none was read (no quota runner, gate off, reader failure). */
	reading: QuotaReading | null;
}

/**
 * Reads the effective runner's quota (only for claude/codex while the gate is
 * on) and evaluates the gate on it. Never throws: a reader that fails counts
 * as no reading, which is "unknown" (the launch is allowed).
 */
export async function checkQuotaGate(input: QuotaGateCheckInput): Promise<QuotaGateCheck> {
	const settings = input.settings ?? getQuotaSettings();
	const clock = input.clock ?? Date.now;
	const base = { runner: input.runner, model: input.model ?? null, settings };
	if (!isQuotaRunner(input.runner) || !settings.enabled) {
		return { gate: evaluateQuotaGate({ ...base, reading: null, now: clock() }), reading: null };
	}
	const read = input.read ?? readQuota;
	let reading: QuotaReading | null = null;
	try {
		reading = await read(input.runner, { refresh: input.refresh === true });
	} catch {
		reading = null;
	}
	return { gate: evaluateQuotaGate({ ...base, reading, now: clock() }), reading };
}

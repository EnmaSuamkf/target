/**
 * Usage-protection settings (milestone 6, contract row K3): the global switch
 * and default threshold, plus per-harness overrides for every harness with
 * quota readings (claude, codex, copilot).
 *
 * Stored by db.ts (settings key "quota"). This module is the model on top of
 * it:
 *
 *  - `getQuotaSettings()` — the global `{ enabled, thresholdPercent }`, as
 *    before (the gate's input, quota-gate.ts).
 *  - `resolveLaunchQuotaSettings({ runner, model })` — the resolver of one
 *    launch: its effective runner (a standalone step's own, a ▶ run's, the
 *    recovery agent's) → the harness, effectiveEnabled, effectiveThreshold.
 *    The quota gate (quota-gate.ts, quota-wait.ts `gateLaunch`) checks every
 *    launch with it.
 *  - `resolveQuotaHarnessSettings(stored, harness)` / `getEffectiveQuotaSettings(runner)`
 *    — the effective values of one harness:
 *        effectiveEnabled   = global enabled AND (harness enabled ?? true)
 *        effectiveThreshold = harness threshold ?? global threshold
 *    Global off therefore disables every check without touching a harness's
 *    own preferences; global on restores them as they were.
 *  - `getQuotaSettingsView()` — the GET /api/settings/quota object (K3):
 *        { enabled, threshold, thresholdPercent, harnesses: { claude, codex, copilot } }
 *    each harness `{ enabled, threshold, effectiveEnabled, effectiveThreshold, source }`.
 *    `thresholdPercent` repeats `threshold` for the clients written before K3.
 *  - `parseQuotaSettingsUpdate(body)` — validates a PUT body (the K3 partial
 *    shape, or the old `{ enabled, thresholdPercent }`); a QuotaSettingsError
 *    with a message that names the field otherwise.
 *  - `saveQuotaSettings(update)` — saves a parsed update, returns the view.
 *
 * Nothing here reads a quota or decides a launch.
 */
import {
	QUOTA_HARNESSES,
	getStoredQuotaSettings,
	isQuotaHarness,
	normalizeQuotaThreshold,
	saveStoredQuotaSettings,
	type QuotaHarness,
	type StoredQuotaHarnessOverride,
	type StoredQuotaSettings,
} from "./db.ts";

export { QUOTA_HARNESSES, isQuotaHarness, type QuotaHarness };

// ---------------------------------------------------------------------------
// Types

/** The gate's settings for one launch: whether to check, and the threshold a window must exceed. */
export interface QuotaSettings {
	/** False switches usage protection off: every launch is allowed without a reading. */
	enabled: boolean;
	/** A window blocks a launch only when its usedPercent is strictly greater than this (1–100). */
	thresholdPercent: number;
}

/** Whether a harness's effective values come from its own overrides or all from the global ones. */
export type QuotaSettingsSource = "override" | "inherit";

/** One harness in GET /api/settings/quota (K3). */
export interface QuotaHarnessSettings {
	/** The harness's own switch; null = inherit the global one. */
	enabled: boolean | null;
	/** The harness's own threshold (integer 1–100); null = inherit the global one. */
	threshold: number | null;
	/** Whether launches on this harness are checked: false whenever the global switch is off. */
	effectiveEnabled: boolean;
	/** The threshold launches on this harness are checked against. */
	effectiveThreshold: number;
	/** "override" when the harness sets enabled and/or threshold itself; "inherit" when both are null. */
	source: QuotaSettingsSource;
}

/** GET /api/settings/quota and the PUT answer (K3). */
export interface QuotaSettingsView {
	/** The global switch. */
	enabled: boolean;
	/** The global default threshold (90 initially). */
	threshold: number;
	/** The same value as `threshold`, kept for clients written before K3. */
	thresholdPercent: number;
	harnesses: Record<QuotaHarness, QuotaHarnessSettings>;
}

/** A validated update: a field left out keeps its stored value; null on a harness field = inherit. */
export interface QuotaSettingsUpdate {
	enabled?: boolean;
	/** The global default threshold (PUT field `threshold`, or the old `thresholdPercent`). */
	thresholdPercent?: number;
	harnesses?: Partial<Record<QuotaHarness, { enabled?: boolean | null; threshold?: number | null }>>;
}

// ---------------------------------------------------------------------------
// Effective values

/** The effective values of one harness from the global settings and its overrides. Pure. */
export function resolveQuotaHarnessSettings(
	global: QuotaSettings,
	override: StoredQuotaHarnessOverride,
): QuotaHarnessSettings {
	return {
		enabled: override.enabled,
		threshold: override.threshold,
		effectiveEnabled: global.enabled && override.enabled !== false,
		effectiveThreshold: override.threshold ?? global.thresholdPercent,
		source: override.enabled !== null || override.threshold !== null ? "override" : "inherit",
	};
}

/** The API object (K3) for stored settings. Pure. */
export function quotaSettingsView(stored: Pick<StoredQuotaSettings, "enabled" | "thresholdPercent" | "harnesses">): QuotaSettingsView {
	const global: QuotaSettings = { enabled: stored.enabled, thresholdPercent: stored.thresholdPercent };
	const harnesses = Object.fromEntries(
		QUOTA_HARNESSES.map((harness) => [harness, resolveQuotaHarnessSettings(global, stored.harnesses[harness])]),
	) as Record<QuotaHarness, QuotaHarnessSettings>;
	return { enabled: stored.enabled, threshold: stored.thresholdPercent, thresholdPercent: stored.thresholdPercent, harnesses };
}

/** The global quota-gate settings as stored (defaults `{ enabled: true, thresholdPercent: 90 }`). */
export function getQuotaSettings(): QuotaSettings {
	const stored = getStoredQuotaSettings();
	return { enabled: stored.enabled, thresholdPercent: stored.thresholdPercent };
}

/**
 * The settings a launch on `runner` is checked with: its harness's effective
 * enabled flag and threshold. A runner without its own settings (no quota
 * readings: cursor, free-code, …) gets the global ones; the gate allows it
 * anyway.
 */
export function getEffectiveQuotaSettings(runner: string, stored: StoredQuotaSettings = getStoredQuotaSettings()): QuotaSettings {
	if (!isQuotaHarness(runner)) return { enabled: stored.enabled, thresholdPercent: stored.thresholdPercent };
	const resolved = resolveQuotaHarnessSettings(
		{ enabled: stored.enabled, thresholdPercent: stored.thresholdPercent },
		stored.harnesses[runner],
	);
	return { enabled: resolved.effectiveEnabled, thresholdPercent: resolved.effectiveThreshold };
}

/** What usage protection applies to one agent launch (`resolveLaunchQuotaSettings`). */
export interface LaunchQuotaSettings {
	/** The launch's effective runner: a standalone step's own, the recovery agent's, the workflow hook's otherwise. "" when unknown. */
	runner: string;
	/** The launch's effective model, trimmed; null for the CLI default. */
	model: string | null;
	/** The harness whose settings apply: the effective runner when it has quota readings (claude, codex, copilot), else null (never checked). */
	harness: QuotaHarness | null;
	/** Whether the launch is checked: the global switch AND the harness's own (inherit = on). False for a runner without quota readings. */
	effectiveEnabled: boolean;
	/** The threshold a window of the launch must exceed (strictly) to defer it: the harness's own, else the global default. */
	effectiveThreshold: number;
	/** "override" when the harness sets enabled or threshold itself; "inherit" otherwise (a runner without a harness included). */
	source: QuotaSettingsSource;
	/** Whether the launch is unchecked because the global switch is off (as opposed to its harness's own switch). */
	globalOff: boolean;
}

/**
 * The resolver of one launch (milestone 6, D2): its effective runner and model
 * in — the ones the launch really runs with (standalone.ts `launchRuntime` /
 * `recoveryRuntime`: a standalone step's own runner and model, a ▶ run's, the
 * recovery agent's recovery model) — and the harness, its effective enabled
 * flag and threshold out. Reads the stored settings unless given them.
 */
export function resolveLaunchQuotaSettings(
	launch: { runner: string | null | undefined; model?: string | null },
	stored: StoredQuotaSettings = getStoredQuotaSettings(),
): LaunchQuotaSettings {
	const runner = typeof launch.runner === "string" ? launch.runner : "";
	const model = typeof launch.model === "string" && launch.model.trim() !== "" ? launch.model.trim() : null;
	const global: QuotaSettings = { enabled: stored.enabled, thresholdPercent: stored.thresholdPercent };
	if (!isQuotaHarness(runner)) {
		return {
			runner,
			model,
			harness: null,
			effectiveEnabled: false,
			effectiveThreshold: global.thresholdPercent,
			source: "inherit",
			globalOff: !global.enabled,
		};
	}
	const resolved = resolveQuotaHarnessSettings(global, stored.harnesses[runner]);
	return {
		runner,
		model,
		harness: runner,
		effectiveEnabled: resolved.effectiveEnabled,
		effectiveThreshold: resolved.effectiveThreshold,
		source: resolved.source,
		globalOff: !global.enabled,
	};
}

type QuotaSettingsValues = Pick<StoredQuotaSettings, "enabled" | "thresholdPercent" | "harnesses">;

/**
 * The harnesses whose pending quota waits a settings change re-evaluates
 * (milestone 6, D3). Pure.
 *  - Global protection switched (or left) off: none. Nothing resumes by
 *    itself while protection is off globally; the per-harness values are
 *    kept for when it comes back.
 *  - Global protection switched back on: every harness, once.
 *  - Otherwise: each harness whose EFFECTIVE enabled flag or threshold
 *    changed (its own override, or the global default it inherits). A change
 *    that leaves a harness's effective values as they were touches nothing.
 */
export function quotaHarnessesToRecheck(before: QuotaSettingsValues, after: QuotaSettingsValues): QuotaHarness[] {
	if (!after.enabled) return [];
	if (!before.enabled) return [...QUOTA_HARNESSES];
	const globalBefore: QuotaSettings = { enabled: before.enabled, thresholdPercent: before.thresholdPercent };
	const globalAfter: QuotaSettings = { enabled: after.enabled, thresholdPercent: after.thresholdPercent };
	return QUOTA_HARNESSES.filter((harness) => {
		const was = resolveQuotaHarnessSettings(globalBefore, before.harnesses[harness]);
		const now = resolveQuotaHarnessSettings(globalAfter, after.harnesses[harness]);
		return was.effectiveEnabled !== now.effectiveEnabled || was.effectiveThreshold !== now.effectiveThreshold;
	});
}

/** GET /api/settings/quota (K3). */
export function getQuotaSettingsView(): QuotaSettingsView {
	return quotaSettingsView(getStoredQuotaSettings());
}

// ---------------------------------------------------------------------------
// Validation

/** A bad PUT /api/settings/quota body: 400 `{ error: "invalid_quota_settings", message }`. */
export class QuotaSettingsError extends Error {
	readonly code = "invalid_quota_settings";
	constructor(message: string) {
		super(message);
		this.name = "QuotaSettingsError";
	}
}

/** The fields of a harness object in GET that a client may send back unchanged; PUT ignores them. */
const READ_ONLY_HARNESS_FIELDS: ReadonlySet<string> = new Set(["effectiveEnabled", "effectiveThreshold", "source"]);

const HARNESS_LIST = `${QUOTA_HARNESSES.slice(0, -1).join(", ")} or ${QUOTA_HARNESSES[QUOTA_HARNESSES.length - 1]}`;

function has(object: Record<string, unknown>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(object, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON of a value for an error message, short. */
function shown(value: unknown): string {
	const text = JSON.stringify(value) ?? String(value);
	return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

function parseGlobalThreshold(field: string, value: unknown): number {
	const threshold = normalizeQuotaThreshold(value);
	if (threshold === null) throw new QuotaSettingsError(`${field} must be an integer from 1 to 100 (got ${shown(value)})`);
	return threshold;
}

function parseHarnessUpdate(harness: QuotaHarness, raw: unknown): { enabled?: boolean | null; threshold?: number | null } {
	if (!isPlainObject(raw)) {
		throw new QuotaSettingsError(`harnesses.${harness} must be an object with enabled and/or threshold (got ${shown(raw)})`);
	}
	for (const key of Object.keys(raw)) {
		if (key !== "enabled" && key !== "threshold" && !READ_ONLY_HARNESS_FIELDS.has(key)) {
			throw new QuotaSettingsError(`harnesses.${harness} has an unknown field "${key}": use enabled and/or threshold`);
		}
	}
	const update: { enabled?: boolean | null; threshold?: number | null } = {};
	if (has(raw, "enabled")) {
		if (raw.enabled !== null && typeof raw.enabled !== "boolean") {
			throw new QuotaSettingsError(`harnesses.${harness}.enabled must be true, false or null to inherit (got ${shown(raw.enabled)})`);
		}
		update.enabled = raw.enabled;
	}
	if (has(raw, "threshold")) {
		const threshold = raw.threshold === null ? null : normalizeQuotaThreshold(raw.threshold);
		if (raw.threshold !== null && threshold === null) {
			throw new QuotaSettingsError(
				`harnesses.${harness}.threshold must be an integer from 1 to 100, or null to inherit (got ${shown(raw.threshold)})`,
			);
		}
		update.threshold = threshold;
	}
	return update;
}

/**
 * Validates a PUT /api/settings/quota body. Accepted, all optional but at least
 * one given:
 *   enabled      true or false (the global switch)
 *   threshold    an integer from 1 to 100 (the global default); the old name
 *                `thresholdPercent` is accepted too (both may be sent when equal)
 *   harnesses    { claude?, codex?, copilot? }, each { enabled?: boolean | null,
 *                threshold?: integer 1–100 | null } (null = inherit). The
 *                read-only fields of GET (effectiveEnabled, effectiveThreshold,
 *                source) are ignored, so a GET object can be sent back.
 * Other top-level fields are ignored, as before. Throws a QuotaSettingsError
 * naming the bad field otherwise.
 */
export function parseQuotaSettingsUpdate(body: Record<string, unknown>): QuotaSettingsUpdate {
	if (!isPlainObject(body)) throw new QuotaSettingsError("the body must be a JSON object");
	const hasEnabled = has(body, "enabled");
	const hasThreshold = has(body, "threshold");
	const hasThresholdPercent = has(body, "thresholdPercent");
	const hasHarnesses = has(body, "harnesses");
	if (!hasEnabled && !hasThreshold && !hasThresholdPercent && !hasHarnesses) {
		throw new QuotaSettingsError("give at least one of enabled, threshold (or thresholdPercent) and harnesses");
	}
	const update: QuotaSettingsUpdate = {};
	if (hasEnabled) {
		if (typeof body.enabled !== "boolean") throw new QuotaSettingsError(`enabled must be true or false (got ${shown(body.enabled)})`);
		update.enabled = body.enabled;
	}
	if (hasThreshold) update.thresholdPercent = parseGlobalThreshold("threshold", body.threshold);
	if (hasThresholdPercent) {
		const thresholdPercent = parseGlobalThreshold("thresholdPercent", body.thresholdPercent);
		if (update.thresholdPercent !== undefined && update.thresholdPercent !== thresholdPercent) {
			throw new QuotaSettingsError(
				`threshold (${update.thresholdPercent}) and thresholdPercent (${thresholdPercent}) disagree: send one of them`,
			);
		}
		update.thresholdPercent = thresholdPercent;
	}
	if (hasHarnesses) {
		if (!isPlainObject(body.harnesses)) {
			throw new QuotaSettingsError(`harnesses must be an object keyed by ${HARNESS_LIST} (got ${shown(body.harnesses)})`);
		}
		const harnesses: NonNullable<QuotaSettingsUpdate["harnesses"]> = {};
		for (const [key, raw] of Object.entries(body.harnesses)) {
			if (!isQuotaHarness(key)) {
				throw new QuotaSettingsError(`unknown harness "${key}": usage protection has settings for ${HARNESS_LIST}`);
			}
			harnesses[key] = parseHarnessUpdate(key, raw);
		}
		update.harnesses = harnesses;
	}
	return update;
}

/** Saves a validated update (a field left out keeps its stored value) and returns the saved settings (K3). */
export function saveQuotaSettings(update: QuotaSettingsUpdate): QuotaSettingsView {
	return quotaSettingsView(saveStoredQuotaSettings(update));
}

/** One line for the hub log: the global values and any harness override. */
export function describeQuotaSettings(view: QuotaSettingsView): string {
	const overrides = QUOTA_HARNESSES.filter((harness) => view.harnesses[harness].source === "override").map((harness) => {
		const settings = view.harnesses[harness];
		const parts = [
			settings.enabled === null ? null : settings.enabled ? "on" : "off",
			settings.threshold === null ? null : `${settings.threshold}%`,
		].filter((part) => part !== null);
		return `${harness} ${parts.join(" ")}`;
	});
	return `usage protection ${view.enabled ? "on" : "off"}, threshold ${view.threshold}%${
		overrides.length ? `; overrides: ${overrides.join(", ")}` : "; every harness inherits"
	}`;
}

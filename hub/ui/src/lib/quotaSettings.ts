/**
 * Pure helpers behind the settings part of Settings → Quota
 * (components/QuotaSection.tsx; usage protection, milestone 6, contract row
 * K3): the global switch and default threshold, and one row per harness
 * (Claude, Codex, GitHub Copilot) with its override controls — Protection
 * (inherit, on, off) and Threshold % (1–100, empty = inherit) — and the
 * effective values in force with their source.
 *
 * The form reads and writes only K3 (`GET`/`PUT /api/settings/quota`:
 * `{ enabled, threshold, harnesses }`). Kept free of React and the DOM so the
 * hub's node:test suite can drive it (hub/ui-quota-settings.test.ts).
 */
import type { QuotaHarness, QuotaHarnessSettings, QuotaSettings, QuotaSettingsInput } from "../api/types.ts";
import { parseThresholdInput } from "./quotaUsage.ts";

/** The harnesses with their own settings, in the order the section lists them. */
export const QUOTA_HARNESSES: readonly QuotaHarness[] = ["claude", "codex", "copilot"];

/** How the section names each harness. */
export const QUOTA_HARNESS_LABEL: Record<QuotaHarness, string> = {
	claude: "Claude",
	codex: "Codex",
	copilot: "GitHub Copilot",
};

/** A harness's Protection control: its own switch, or the global one. */
export type HarnessProtectionChoice = "inherit" | "on" | "off";

/** One harness row as edited (not saved yet). `threshold` is the field's text: "" = inherit. */
export interface HarnessDraft {
	protection: HarnessProtectionChoice;
	threshold: string;
}

/** The whole form as edited: the global switch and default threshold text, and every harness row. */
export interface QuotaSettingsDraft {
	enabled: boolean;
	threshold: string;
	harnesses: Record<QuotaHarness, HarnessDraft>;
}

/** The form's errors: the global threshold's and each harness threshold's, by harness. */
export interface QuotaSettingsErrors {
	threshold?: string;
	harnesses: Partial<Record<QuotaHarness, string>>;
}

/** A row's controls from the saved harness (K3): null fields show as "inherit". */
export function harnessDraft(saved: Pick<QuotaHarnessSettings, "enabled" | "threshold">): HarnessDraft {
	return {
		protection: saved.enabled === null ? "inherit" : saved.enabled ? "on" : "off",
		threshold: saved.threshold === null ? "" : String(saved.threshold),
	};
}

/** The whole form from the saved settings (K3). */
export function quotaSettingsDraft(saved: QuotaSettings): QuotaSettingsDraft {
	const harnesses = {} as Record<QuotaHarness, HarnessDraft>;
	for (const harness of QUOTA_HARNESSES) harnesses[harness] = harnessDraft(saved.harnesses[harness]);
	return { enabled: saved.enabled, threshold: String(saved.threshold), harnesses };
}

/**
 * A harness's Threshold % field → its override: empty is null (inherit the
 * global default), otherwise the same rule as the default threshold (a whole
 * number from 1 to 100).
 */
export function parseHarnessThreshold(text: string): { ok: true; value: number | null } | { ok: false; error: string } {
	if (text.trim() === "") return { ok: true, value: null };
	const parsed = parseThresholdInput(text);
	return parsed.ok ? parsed : { ok: false, error: `${parsed.error} Leave it empty to inherit the default.` };
}

/**
 * The PUT body (K3) for the form, or the errors to show inline instead (and
 * nothing is sent). The body always carries the global values and every
 * harness, so what is saved is exactly what the form shows.
 */
export function buildQuotaSettingsInput(
	draft: QuotaSettingsDraft,
): { ok: true; input: Required<QuotaSettingsInput> } | { ok: false; errors: QuotaSettingsErrors } {
	const errors: QuotaSettingsErrors = { harnesses: {} };
	const threshold = parseThresholdInput(draft.threshold);
	if (!threshold.ok) errors.threshold = threshold.error;
	const harnesses: NonNullable<QuotaSettingsInput["harnesses"]> = {};
	for (const harness of QUOTA_HARNESSES) {
		const row = draft.harnesses[harness];
		const parsed = parseHarnessThreshold(row.threshold);
		if (!parsed.ok) {
			errors.harnesses[harness] = parsed.error;
			continue;
		}
		harnesses[harness] = {
			enabled: row.protection === "inherit" ? null : row.protection === "on",
			threshold: parsed.value,
		};
	}
	if (!threshold.ok || Object.keys(errors.harnesses).length > 0) return { ok: false, errors };
	return { ok: true, input: { enabled: draft.enabled, threshold: threshold.value, harnesses } };
}

/** Whether the form has any error to show. */
export function hasQuotaSettingsErrors(errors: QuotaSettingsErrors): boolean {
	return errors.threshold !== undefined || Object.values(errors.harnesses).some((error) => error !== undefined);
}

/** What a row's "In force" cell says: the effective values the hub reported (K3) and where they come from. */
export interface HarnessEffective {
	/** "On · 85%" or "Off". */
	value: string;
	/** Why it is off, when it is: the global switch or the harness's own. */
	offReason: string | null;
	/** The K3 source as the row's badge: "Overridden" or "Inherited". */
	sourceLabel: string;
	/** Field by field: "protection inherited · threshold overridden". */
	detail: string;
}

/** A row's "In force" cell, from the SAVED settings (what launches are checked with now). */
export function harnessEffective(saved: Pick<QuotaSettings, "enabled">, harness: QuotaHarnessSettings): HarnessEffective {
	const offReason = harness.effectiveEnabled
		? null
		: !saved.enabled
			? "global protection is off (its own settings are kept)"
			: "switched off for this harness";
	return {
		value: harness.effectiveEnabled ? `On · ${harness.effectiveThreshold}%` : "Off",
		offReason,
		sourceLabel: harness.source === "override" ? "Overridden" : "Inherited",
		detail: `protection ${harness.enabled === null ? "inherited" : "overridden"} · threshold ${harness.threshold === null ? "inherited" : "overridden"} (${harness.effectiveThreshold}%)`,
	};
}

/** The Protection control's "inherit" option, saying what it inherits now. */
export function inheritProtectionLabel(globalEnabled: boolean): string {
	return `Inherit (${globalEnabled ? "on" : "off"})`;
}

/** The Threshold % field's placeholder: the default it inherits when left empty. */
export function inheritThresholdPlaceholder(globalThreshold: string): string {
	const parsed = parseThresholdInput(globalThreshold);
	return parsed.ok ? `Inherit (${parsed.value})` : "Inherit";
}

/**
 * Settings → Quota (usage protection, milestone 3, contract row S5, settings
 * part): the Enabled switch and Threshold % saved through PUT
 * /api/settings/quota with inline validation, and the usage table from GET
 * /api/quota with its Refresh (?refresh=1).
 *
 * The pure helpers (hub/ui/src/lib/quotaUsage.ts) are driven directly with
 * fixed clocks; the component is checked at source level, like the other
 * ui-*.test.ts files.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { QuotaReading } from "./ui/src/api/types.ts";

const {
	aboveThresholdTitle,
	formatAge,
	noWindowsText,
	parseThresholdInput,
	quotaSettingsSaveError,
	quotaUsageRow,
	readingAgeSeconds,
	shortAccountKey,
	usageWindowReset,
	windowAboveThreshold,
	windowResetPassed,
} = await import("./ui/src/lib/quotaUsage.ts");
const { quotaDateTime } = await import("./ui/src/lib/quotaWait.ts");
const {
	QUOTA_HARNESSES,
	QUOTA_HARNESS_LABEL,
	buildQuotaSettingsInput,
	harnessDraft,
	harnessEffective,
	hasQuotaSettingsErrors,
	inheritProtectionLabel,
	inheritThresholdPlaceholder,
	parseHarnessThreshold,
	quotaSettingsDraft,
} = await import("./ui/src/lib/quotaSettings.ts");
const { normalizeQuotaThreshold } = await import("./db.ts");
const { quotaSettingsView } = await import("./quota-settings.ts");
type QuotaSettings = import("./ui/src/api/types.ts").QuotaSettings;

const uiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui", "src");
const read = (rel: string): string => fs.readFileSync(path.join(uiRoot, rel), "utf8");

const NOW = Date.parse("2026-12-19T15:40:00.000Z");

function reading(over: Partial<QuotaReading> = {}): QuotaReading {
	return {
		runner: "claude",
		accountKey: "5c1e0f6a9b2d4c7e8f0a1b2c3d4e5f60",
		plan: "max",
		status: "ok",
		reason: null,
		source: "simulated",
		fetchedAt: "2026-12-19T15:39:30.000Z",
		ageSeconds: 30,
		windows: [
			{ kind: "five_hour", scope: null, usedPercent: 42, resetsAt: "2026-12-19T17:40:00.000Z", windowMinutes: 300 },
			{ kind: "weekly", scope: null, usedPercent: 91, resetsAt: "2026-12-22T14:00:00.000Z", windowMinutes: 10080 },
		],
		...over,
	};
}

// --- threshold validation ----------------------------------------------------------

test("the threshold field: a whole number from 1 to 100 is sent; empty, 0, 101, 90.5 and non-numbers are refused inline", () => {
	assert.deepEqual(parseThresholdInput("90"), { ok: true, value: 90 });
	assert.deepEqual(parseThresholdInput(" 85 "), { ok: true, value: 85 });
	assert.deepEqual(parseThresholdInput("1"), { ok: true, value: 1 });
	assert.deepEqual(parseThresholdInput("100"), { ok: true, value: 100 });
	assert.deepEqual(parseThresholdInput("90.0"), { ok: true, value: 90 }, "a whole number written with a zero decimal");
	assert.match((parseThresholdInput("90.5") as { error: string }).error, /whole number from 1 to 100/);
	for (const bad of ["", "   ", "0", "101", "100.01", "0.5", "87.5", "90.5", "-5", "abc", "9o", "1e2", "0x10", "Infinity", "NaN"]) {
		const result = parseThresholdInput(bad);
		assert.equal(result.ok, false, `"${bad}" is refused`);
		assert.ok(!result.ok && result.error.length > 0, `"${bad}" has an inline error`);
	}
	assert.equal((parseThresholdInput("") as { error: string }).error, "Enter a threshold from 1 to 100.");
	assert.match((parseThresholdInput("101") as { error: string }).error, /from 1 to 100/);
	// The same rule as the hub's for a saved threshold: whatever the field sends, the hub accepts, and nothing it refuses.
	for (const text of ["1", "50", "85", "100"]) {
		const parsed = parseThresholdInput(text);
		assert.ok(parsed.ok && normalizeQuotaThreshold(parsed.value) === parsed.value, text);
	}
	for (const text of ["0", "101", "0.99", "90.5", "87.5"]) {
		assert.equal(parseThresholdInput(text).ok, false, text);
		assert.equal(normalizeQuotaThreshold(Number(text)), null, text);
	}
});

test("a refused save is explained inline: the hub's 400 invalid_quota_settings, a missing permission, the rest", () => {
	assert.match(quotaSettingsSaveError(400, "invalid_quota_settings"), /invalid_quota_settings/);
	assert.match(quotaSettingsSaveError(400, "invalid_quota_settings"), /whole number from 1 to 100/);
	// The hub's own message (K3: it names the field) is shown when it sent one.
	assert.equal(
		quotaSettingsSaveError(400, "invalid_quota_settings", "harnesses.claude.threshold must be an integer from 1 to 100, or null to inherit (got 101)"),
		"The hub refused these settings (invalid_quota_settings): harnesses.claude.threshold must be an integer from 1 to 100, or null to inherit (got 101).",
	);
	assert.match(quotaSettingsSaveError(403, "forbidden"), /client\.workflows\.execute or client\.workflows\.manage/);
	assert.match(quotaSettingsSaveError(401, "login_required"), /Log in again/);
	assert.equal(quotaSettingsSaveError(0, "Failed to fetch"), "The hub did not answer (Failed to fetch).");
	assert.equal(quotaSettingsSaveError(500, "internal"), "Could not save the quota settings: internal.");
});

// --- the highlight -------------------------------------------------------------------

test("the highlight: a window strictly above the saved threshold, on the unrounded value", () => {
	assert.equal(windowAboveThreshold(91, 90), true);
	assert.equal(windowAboveThreshold(90.4, 90), true, "90.4 is above 90");
	assert.equal(windowAboveThreshold(90, 90), false, "at the threshold is allowed");
	assert.equal(windowAboveThreshold(42, 90), false);
	assert.equal(windowAboveThreshold(86, 85), true, "follows the saved threshold");
	assert.equal(windowAboveThreshold(95, null), false, "nothing is highlighted while the threshold is unknown");
	assert.equal(windowAboveThreshold(Number.NaN, 90), false);
});

test("the highlight's tooltip follows the saved Enabled: launches wait only while usage protection is on", () => {
	assert.equal(aboveThresholdTitle(90, true), "Above the 90% threshold: launches on this account wait.");
	assert.equal(aboveThresholdTitle(85.5, true), "Above the 85.5% threshold: launches on this account wait.");
	const off = aboveThresholdTitle(90, false);
	assert.match(off, /usage protection is off: launches are not held/);
	assert.doesNotMatch(off, /launches on this account wait/, "with protection off the gate lets them through");
	const section = read("components/QuotaSection.tsx");
	assert.match(
		section,
		/aboveThresholdTitle\(harness\.effectiveThreshold, harness\.effectiveEnabled\)/,
		"each runner's SAVED effective values (K3), not the unsaved form",
	);
	assert.match(section, /const harness = saved\?\.harnesses\[r\.runner\] \?\? null;/);
});

test("the highlight follows the gate: a window whose own reset time has passed no longer blocks", () => {
	assert.equal(windowResetPassed("2026-12-19T15:00:00.000Z", NOW), true);
	assert.equal(windowResetPassed("2026-12-19T15:40:00.000Z", NOW), true, "at the reset time it is reset");
	assert.equal(windowResetPassed("2026-12-19T17:40:00.000Z", NOW), false);
	assert.equal(windowResetPassed(null, NOW), false, "no reset time: still blocks");
	assert.equal(windowResetPassed("not a date", NOW), false);

	assert.equal(usageWindowReset("2026-12-19T17:40:00.000Z", NOW), `resets ${quotaDateTime("2026-12-19T17:40:00.000Z")}`);
	assert.equal(usageWindowReset("2026-12-19T15:00:00.000Z", NOW), `reset ${quotaDateTime("2026-12-19T15:00:00.000Z")} (passed)`);
	assert.equal(usageWindowReset(null, NOW), "no reset time given");

	const row = quotaUsageRow(
		reading({
			windows: [
				{ kind: "five_hour", scope: null, usedPercent: 97, resetsAt: "2026-12-19T15:00:00.000Z", windowMinutes: 300 },
				{ kind: "weekly", scope: null, usedPercent: 97, resetsAt: null, windowMinutes: 10080 },
			],
		}),
		90,
		NOW,
		NOW,
	);
	assert.equal(row.windows[0]?.above, false, "97% but already reset: not highlighted");
	assert.match(row.windows[0]?.resets ?? "", /\(passed\)$/);
	assert.equal(row.windows[1]?.above, true, "97% without a reset time: highlighted");
});

// --- age -------------------------------------------------------------------------------

test("age: the hub's ageSeconds plus the time since its answer, in words", () => {
	assert.equal(readingAgeSeconds(30, NOW, NOW), 30);
	assert.equal(readingAgeSeconds(30, NOW, NOW + 12_500), 42, "keeps counting between reads");
	assert.equal(readingAgeSeconds(30, NOW, NOW - 5_000), 30, "a clock going back never makes it younger");
	assert.equal(readingAgeSeconds(null, NOW, NOW), null, "no reading, no age");

	assert.equal(formatAge(null), "—");
	assert.equal(formatAge(0), "just now");
	assert.equal(formatAge(4), "just now");
	assert.equal(formatAge(42), "42 s ago");
	assert.equal(formatAge(60), "1 min ago");
	assert.equal(formatAge(7 * 60 + 59), "7 min ago");
	assert.equal(formatAge(3600 + 5 * 60), "1 h 05 min ago");
	assert.equal(formatAge(2 * 86400 + 3 * 3600), "2 d 3 h ago");
});

// --- row formatting ---------------------------------------------------------------------

test("an ok row: status, every window with kind, scope, % and local reset time, fetched and age", () => {
	const row = quotaUsageRow(
		reading({
			windows: [
				{ kind: "five_hour", scope: null, usedPercent: 42, resetsAt: "2026-12-19T17:40:00.000Z", windowMinutes: 300 },
				{ kind: "weekly", scope: null, usedPercent: 91, resetsAt: "2026-12-22T14:00:00.000Z", windowMinutes: 10080 },
				{ kind: "weekly", scope: "opus", usedPercent: 0.2, resetsAt: null, windowMinutes: 10080 },
			],
		}),
		90,
		NOW,
		NOW + 12_000,
	);
	assert.equal(row.runner, "claude");
	assert.equal(row.runnerLabel, "Claude");
	assert.equal(row.status, "ok");
	assert.equal(row.reason, null, "no reason when ok");
	assert.deepEqual(row.windows, [
		{ name: "five_hour", percent: "42%", resets: `resets ${quotaDateTime("2026-12-19T17:40:00.000Z")}`, above: false },
		{ name: "weekly", percent: "91%", resets: `resets ${quotaDateTime("2026-12-22T14:00:00.000Z")}`, above: true },
		{ name: "weekly · opus", percent: "0.2%", resets: "no reset time given", above: false },
	]);
	// The reset time is the browser's local time, not the UTC string.
	const local = new Date("2026-12-19T17:40:00.000Z");
	assert.ok(
		row.windows[0]!.resets.endsWith(`${String(local.getHours()).padStart(2, "0")}:${String(local.getMinutes()).padStart(2, "0")}`),
		row.windows[0]!.resets,
	);
	assert.equal(row.fetched, quotaDateTime("2026-12-19T15:39:30.000Z", true));
	assert.equal(row.age, "42 s ago");
	assert.equal(row.plan, "max");
	assert.equal(row.accountKey, "5c1e0f6a9b2d4c7e8f0a1b2c3d4e5f60");
	assert.equal(shortAccountKey(row.accountKey!), "5c1e0f6a…");
});

test("a stale row keeps its windows and says why; an unavailable row has none and its reason", () => {
	const stale = quotaUsageRow(reading({ status: "stale", reason: "timeout", ageSeconds: 412 }), 90, NOW, NOW);
	assert.equal(stale.status, "stale");
	assert.equal(stale.reason, "timeout");
	assert.equal(stale.reasonText, "The provider did not answer in time.");
	assert.equal(stale.windows.length, 2, "the last good windows are still shown");
	assert.equal(stale.windows[1]?.above, false, "a stale window above the threshold is not highlighted: the gate never blocks on a stale reading");
	assert.equal(stale.age, "6 min ago");

	const unavailable = quotaUsageRow(
		reading({ runner: "codex", status: "unavailable", reason: "timeout", fetchedAt: null, ageSeconds: null, windows: [], accountKey: null, plan: null, source: "codex-app-server" }),
		90,
		NOW,
		NOW,
	);
	assert.equal(unavailable.runnerLabel, "Codex");
	assert.equal(unavailable.status, "unavailable");
	assert.equal(unavailable.reason, "timeout");
	assert.deepEqual(unavailable.windows, []);
	assert.equal(unavailable.fetched, "—");
	assert.equal(unavailable.age, "—");
	assert.equal(unavailable.plan, null, "no plan when the API gives none");
	assert.equal(unavailable.accountKey, null, "no account key when the API gives none");
	assert.match(unavailable.statusText, /Unknown is not a limit/);

	const notLoggedIn = quotaUsageRow(reading({ status: "unavailable", reason: "not_logged_in", windows: [] }), 90, NOW, NOW);
	assert.match(notLoggedIn.reasonText ?? "", /No account is logged in/);
});

test("a row is built from the documented fields only: nothing else from the account reaches the page", () => {
	const leaky = {
		...reading(),
		email: "someone@example.com",
		accountId: "acct-0123456789",
		token: "sk-ant-oat01-SECRET",
		raw: "{\"access_token\":\"eyJhbGciOi…\"}",
	} as unknown as QuotaReading;
	const row = quotaUsageRow(leaky, 90, NOW, NOW);
	const text = JSON.stringify(row);
	for (const secret of ["someone@example.com", "acct-0123456789", "sk-ant-oat01-SECRET", "access_token", "eyJhbGciOi"]) {
		assert.ok(!text.includes(secret), `${secret} is not in the row`);
	}
	assert.deepEqual(
		Object.keys(row).sort(),
		["accountKey", "age", "fetched", "plan", "reason", "reasonText", "runner", "runnerLabel", "source", "status", "statusText", "windows"],
	);
});

// --- the Copilot row (milestone 5) ------------------------------------------------------

/** A Copilot reading at `usedPercent`, fetched 30 s before NOW. */
function copilot(usedPercent: number, over: Partial<QuotaReading> = {}): QuotaReading {
	return reading({
		runner: "copilot",
		plan: null,
		source: "copilot-account-quota",
		entitlement: "limited",
		windows: [{ kind: "premium_requests", scope: null, usedPercent, resetsAt: "2027-01-01T00:00:00.000Z", windowMinutes: null }],
		...over,
	});
}

test("the copilot row: status, entitlement, its window with usage and local reset time, fetched and age", () => {
	const row = quotaUsageRow(copilot(95), 90, NOW, NOW + 12_000);
	assert.deepEqual([row.runner, row.runnerLabel, row.status, row.entitlement], ["copilot", "Copilot", "ok", "limited"]);
	assert.deepEqual(row.windows, [
		{ name: "premium_requests", percent: "95%", resets: `resets ${quotaDateTime("2027-01-01T00:00:00.000Z")}`, above: true },
	]);
	assert.equal(row.fetched, quotaDateTime("2026-12-19T15:39:30.000Z", true));
	assert.equal(row.age, "42 s ago");
	assert.equal(quotaUsageRow(copilot(90), 90, NOW, NOW).windows[0]!.above, false);
	assert.equal("entitlement" in quotaUsageRow(reading(), 90, NOW, NOW), false, "Claude and Codex rows have none");
});

test("copilot without a limited entitlement: said in words, never as 0%", () => {
	for (const [entitlement, text] of [
		["unlimited", /^Unlimited — never blocks a launch\.$/],
		["unknown", /^Usage unknown: .* never blocks a launch\.$/],
	] as const) {
		const row = quotaUsageRow(copilot(0, { entitlement, windows: [] }), 90, NOW, NOW);
		assert.deepEqual([row.status, row.entitlement, row.windows], ["ok", entitlement, []]);
		assert.match(noWindowsText(row), text);
		assert.ok(!noWindowsText(row).includes("%"));
	}
	const unavailable = quotaUsageRow(copilot(0, { status: "unavailable", reason: "cli_missing", entitlement: "unknown", windows: [], fetchedAt: null, ageSeconds: null }), 90, NOW, NOW);
	assert.equal(noWindowsText(unavailable), "No reading — never blocks a launch.");
	assert.equal(noWindowsText(quotaUsageRow(reading({ windows: [] }), 90, NOW, NOW)), "No windows reported.");
});

test("the copilot highlight follows its gate: an unusable or passed reset time still blocks, a stale reading never does", () => {
	const window = { kind: "premium_requests", scope: null, usedPercent: 95, windowMinutes: null } as const;
	const fetchedAt = "2026-12-19T15:39:30.000Z";
	const invalid = quotaUsageRow(copilot(95, { windows: [{ ...window, resetsAt: fetchedAt }] }), 90, NOW, NOW).windows[0]!;
	assert.deepEqual([invalid.resets, invalid.above], ["no valid reset time", true]);
	const passed = quotaUsageRow(copilot(95, { windows: [{ ...window, resetsAt: "2026-12-19T15:39:32.000Z" }] }), 90, NOW, NOW).windows[0]!;
	assert.match(passed.resets, /\(passed\)$/);
	assert.equal(passed.above, true);
	assert.equal(quotaUsageRow(copilot(95, { status: "stale", reason: "timeout" }), 90, NOW, NOW).windows[0]!.above, false);
	// The reading's age is aged live (the default reading is 30 s old when it arrives): past the gate's 60 s it no longer blocks, as the gate says.
	assert.equal(quotaUsageRow(copilot(95), 90, NOW, NOW + 30_000).windows[0]!.above, true, "60 s old: still fresh");
	assert.equal(quotaUsageRow(copilot(95), 90, NOW, NOW + 31_000).windows[0]!.above, false, "61 s old: stale, not highlighted");
});

// --- the component, at source level -----------------------------------------------------

test("Settings shows a Quota section: Enabled, the default threshold, one row per harness, Save through PUT (K3), the help line, the usage table and Refresh", () => {
	const settings = read("views/SettingsView.tsx");
	assert.match(settings, /import \{ QuotaSection \} from "\.\.\/components\/QuotaSection\.tsx";/);
	assert.match(settings, /<QuotaSection disabled=\{busy\} \/>/);

	const section = read("components/QuotaSection.tsx");
	assert.match(section, />\s*Quota\s*</, "titled Quota");
	// The global switch and the default threshold.
	assert.match(section, /<span className="label">Enabled<\/span>/);
	assert.match(section, /<Switch[\s\S]*?checked=\{enabled\}/);
	assert.match(section, /label="Default threshold %"/);
	assert.match(section, /type="number"[\s\S]*?min=\{1\}[\s\S]*?max=\{100\}[\s\S]*?step=\{1\}/);
	// One row per harness: Protection (inherit/on/off), Threshold % (empty = inherit), In force (effective value and source).
	assert.match(section, /QUOTA_HARNESSES\.map\(\(harness\) =>/);
	assert.match(section, /<tr key=\{harness\} data-quota-harness=\{harness\}>/);
	assert.match(section, /<option value="inherit">\{inheritProtectionLabel\(enabled\)\}<\/option>\s*<option value="on">On<\/option>\s*<option value="off">Off<\/option>/);
	assert.match(section, /placeholder=\{inheritThresholdPlaceholder\(draft\?\.threshold \?\? ""\)\}/);
	assert.match(section, /const inForce = saved \? harnessEffective\(saved, saved\.harnesses\[harness\]\) : null;/, "In force = the SAVED effective values");
	for (const hook of ["data-quota-harnesses", "data-quota-harness-protection", "data-quota-harness-threshold", "data-quota-harness-error", "data-quota-effective", "data-quota-source"]) {
		assert.ok(section.includes(hook), hook);
	}
	for (const column of ["Harness", "Protection", "Threshold %", "In force"]) assert.ok(section.includes(`<th scope="col">${column}</th>`), column);
	// Invalid input is refused before anything is sent, under its own field.
	assert.match(section, /const built = buildQuotaSettingsInput\(draft, saved\);\s*if \(!built\.ok\) \{\s*setErrors\(built\.errors\);\s*return;\s*\}/);
	assert.match(section, /if \(!built\.changed\) \{\s*toast\.info\(/, "nothing changed: nothing is sent");
	assert.match(section, /saveQuotaSettings\(built\.input\)/, "only the K3 body built from the form is sent");
	assert.match(section, /setSaved\(next\);\s*setDraft\(quotaSettingsDraft\(next\)\);/, "the form follows what the hub saved");
	assert.match(section, /errors\.threshold \? \{ error: errors\.threshold \}/);
	assert.match(section, /\{label\}: \{error\}/, "a harness row's error names the harness");
	assert.match(section, /quotaSettingsSaveError\(err\.status, err\.message, refusalMessage\(err\)\)/, "the hub's 400 is shown inline, with its message");
	assert.match(section, /data-quota-save-error/);
	assert.match(section, /A stale or unavailable reading never blocks a launch/);
	assert.match(section, /the launch waits/);
	// K3 only: the form never reads or writes the old `thresholdPercent`.
	assert.doesNotMatch(section, /thresholdPercent/);
	assert.doesNotMatch(read("lib/quotaSettings.ts"), /thresholdPercent/);
	// The table and its Refresh.
	assert.match(section, /getQuotaReadings\(\{ refresh \}\)/);
	assert.match(section, /onClick=\{\(\) => void readUsage\(true\)\}/);
	assert.match(section, /\{reading \? "Refreshing…" : "Refresh"\}/);
	assert.match(section, /quotaUsageRow\(r, harness\?\.effectiveThreshold \?\? null, receivedAt, now\)/, "highlighted against the harness's SAVED effective threshold");
	for (const hook of ["data-quota-usage", "data-quota-status", "data-quota-reason", "data-quota-window", "data-quota-above", "data-quota-fetched", "data-quota-age", "data-quota-entitlement"]) {
		assert.ok(section.includes(hook), hook);
	}
	// Nothing of the reading is rendered except through the row.
	assert.doesNotMatch(section, /readings\.map\([^)]*\)\s*=>\s*<|reading\.(email|token|accountId)/);

	const client = read("api/client.ts");
	assert.match(client, /request<QuotaSettings>\("\/api\/settings\/quota", \{\s*method: "PUT",\s*admin: true,/);
	assert.match(client, /`\/api\/quota\$\{options\.refresh \? "\?refresh=1" : ""\}`/);

	const css = read("components/QuotaSection.module.css");
	assert.match(css, /@media \(max-width: 768px\)[\s\S]*\.table td \{\s*display: block;/, "the table stacks on a phone");
	assert.match(css, /\.status_unavailable \{[\s\S]*?--gray-/, "unavailable is neutral, not an alarm");
	assert.match(css, /\.windowAbove \{/);
	assert.match(css, /@media \(max-width: 768px\)[\s\S]*\.harnessTable td,\s*\.harnessTable tbody th \{\s*display: block;/, "the harness rows stack on a phone");
	assert.match(css, /\.source_override \{/);
});

// --- per harness (milestone 6, K3) -------------------------------------------------

/** A K3 object built by the hub's own resolution (quota-settings.ts), so the UI is driven with what the hub sends. */
function k3(over: { enabled?: boolean; thresholdPercent?: number; harnesses?: Partial<Record<"claude" | "codex" | "copilot", { enabled: boolean | null; threshold: number | null }>> } = {}): QuotaSettings {
	const inherit = { enabled: null, threshold: null };
	return quotaSettingsView({
		enabled: over.enabled ?? true,
		thresholdPercent: over.thresholdPercent ?? 90,
		harnesses: { claude: { ...inherit }, codex: { ...inherit }, copilot: { ...inherit }, ...over.harnesses },
	}) as QuotaSettings;
}

test("the rows: Claude, Codex and GitHub Copilot, in that order; the form starts from what the hub saved", () => {
	assert.deepEqual([...QUOTA_HARNESSES], ["claude", "codex", "copilot"]);
	assert.deepEqual(QUOTA_HARNESSES.map((h) => QUOTA_HARNESS_LABEL[h]), ["Claude", "Codex", "GitHub Copilot"]);
	assert.deepEqual(harnessDraft({ enabled: null, threshold: null }), { protection: "inherit", threshold: "" });
	assert.deepEqual(harnessDraft({ enabled: true, threshold: 85 }), { protection: "on", threshold: "85" });
	assert.deepEqual(harnessDraft({ enabled: false, threshold: null }), { protection: "off", threshold: "" });
	assert.deepEqual(quotaSettingsDraft(k3({ thresholdPercent: 80, harnesses: { claude: { enabled: null, threshold: 85 }, copilot: { enabled: false, threshold: null } } })), {
		enabled: true,
		threshold: "80",
		harnesses: {
			claude: { protection: "inherit", threshold: "85" },
			codex: { protection: "inherit", threshold: "" },
			copilot: { protection: "off", threshold: "" },
		},
	});
	assert.equal(inheritProtectionLabel(true), "Inherit (on)");
	assert.equal(inheritProtectionLabel(false), "Inherit (off)");
	assert.equal(inheritThresholdPlaceholder("90"), "Inherit (90)");
	assert.equal(inheritThresholdPlaceholder("abc"), "Inherit");
});

test("a harness threshold: empty inherits (null); 1 and 100 accepted; 0, 101, 90.5 refused with a message", () => {
	assert.deepEqual(parseHarnessThreshold(""), { ok: true, value: null });
	assert.deepEqual(parseHarnessThreshold("  "), { ok: true, value: null });
	assert.deepEqual(parseHarnessThreshold("1"), { ok: true, value: 1 });
	assert.deepEqual(parseHarnessThreshold("100"), { ok: true, value: 100 });
	for (const bad of ["0", "101", "90.5", "abc", "-1"]) {
		const parsed = parseHarnessThreshold(bad);
		assert.equal(parsed.ok, false, bad);
		assert.match((parsed as { error: string }).error, /Leave it empty to inherit the default\.$/, bad);
	}
});

test("Save sends only what changed (K3); an invalid value anywhere is shown under its field and nothing is sent", () => {
	const saved = k3();
	const draft = quotaSettingsDraft(saved);
	// Nothing changed: nothing to send.
	assert.deepEqual(buildQuotaSettingsInput(draft, saved), { ok: true, input: {}, changed: false });
	const built = buildQuotaSettingsInput(
		{
			...draft,
			threshold: "88",
			harnesses: {
				claude: { protection: "inherit", threshold: "85" },
				codex: { protection: "inherit", threshold: "" },
				copilot: { protection: "off", threshold: "" },
			},
		},
		saved,
	);
	assert.deepEqual(built, {
		ok: true,
		input: { threshold: 88, harnesses: { claude: { threshold: 85 }, copilot: { enabled: false } } },
		changed: true,
	});
	assert.ok(built.ok && !("thresholdPercent" in built.input), "K3 names only");
	// Explicit on with a threshold; back to inherit is sent as null.
	const on = buildQuotaSettingsInput({ ...draft, harnesses: { ...draft.harnesses, codex: { protection: "on", threshold: "95" } } }, saved);
	assert.ok(on.ok);
	assert.deepEqual(on.input, { harnesses: { codex: { enabled: true, threshold: 95 } } });
	const overridden = k3({ harnesses: { claude: { enabled: false, threshold: 85 } } });
	const cleared = buildQuotaSettingsInput(
		{ ...quotaSettingsDraft(overridden), harnesses: { ...quotaSettingsDraft(overridden).harnesses, claude: { protection: "inherit", threshold: "" } } },
		overridden,
	);
	assert.deepEqual(cleared, { ok: true, input: { harnesses: { claude: { enabled: null, threshold: null } } }, changed: true });
	// The global switch alone.
	assert.deepEqual(buildQuotaSettingsInput({ ...draft, enabled: false }, saved), { ok: true, input: { enabled: false }, changed: true });

	// Invalid: every bad field gets its own message; nothing to send.
	const bad = buildQuotaSettingsInput(
		{
			...draft,
			threshold: "101",
			harnesses: { ...draft.harnesses, claude: { protection: "inherit", threshold: "0" }, copilot: { protection: "on", threshold: "90.5" } },
		},
		saved,
	);
	assert.equal(bad.ok, false);
	assert.ok(!bad.ok);
	assert.match(bad.errors.threshold ?? "", /from 1 to 100/);
	assert.match(bad.errors.harnesses.claude ?? "", /from 1 to 100/);
	assert.match(bad.errors.harnesses.copilot ?? "", /whole number/);
	assert.equal(bad.errors.harnesses.codex, undefined, "the valid row has no error");
	assert.equal(hasQuotaSettingsErrors(bad.errors), true);
	assert.equal(hasQuotaSettingsErrors({ harnesses: {} }), false);
	// One bad row alone blocks the save too.
	const oneBad = buildQuotaSettingsInput({ ...draft, harnesses: { ...draft.harnesses, codex: { protection: "inherit", threshold: "101" } } }, saved);
	assert.equal(oneBad.ok, false);
});

test("a fractional default saved before thresholds became integers (85.5) does not block other changes, and is not sent", () => {
	const legacy = k3({ thresholdPercent: 85.5 });
	const draft = quotaSettingsDraft(legacy);
	assert.equal(draft.threshold, "85.5");
	assert.equal(inheritThresholdPlaceholder(draft.threshold), "Inherit (85.5)");
	// Global off, or Copilot alone: accepted, and the 85.5 stays as it is (not in the body).
	assert.deepEqual(buildQuotaSettingsInput({ ...draft, enabled: false }, legacy), { ok: true, input: { enabled: false }, changed: true });
	assert.deepEqual(
		buildQuotaSettingsInput({ ...draft, harnesses: { ...draft.harnesses, copilot: { protection: "off", threshold: "" } } }, legacy),
		{ ok: true, input: { harnesses: { copilot: { enabled: false } } }, changed: true },
	);
	// Changing the default itself must give a whole number.
	const typed = buildQuotaSettingsInput({ ...draft, threshold: "87.5" }, legacy);
	assert.equal(typed.ok, false);
	assert.deepEqual(buildQuotaSettingsInput({ ...draft, threshold: "86" }, legacy), { ok: true, input: { threshold: 86 }, changed: true });
});

test("two operators: saving one harness never sends, so never overwrites, another harness's settings", () => {
	// Both open Settings with every harness inheriting.
	const opened = k3();
	// Operator B changes only Claude's threshold, on a form opened before A switched Copilot off.
	const formB = quotaSettingsDraft(opened);
	const built = buildQuotaSettingsInput({ ...formB, harnesses: { ...formB.harnesses, claude: { protection: "inherit", threshold: "85" } } }, opened);
	assert.deepEqual(built, { ok: true, input: { harnesses: { claude: { threshold: 85 } } }, changed: true });
	assert.ok(built.ok && built.input.harnesses?.copilot === undefined, "Copilot is not in B's body: A's Copilot off survives B's save");
	assert.ok(built.ok && built.input.enabled === undefined && built.input.threshold === undefined, "nor the global values B did not touch");
});

test("In force: each row's effective value and source, from the saved settings (K3)", () => {
	const saved = k3({ harnesses: { claude: { enabled: null, threshold: 85 }, copilot: { enabled: false, threshold: null } } });
	assert.deepEqual(harnessEffective(saved, saved.harnesses.claude), {
		value: "On · 85%",
		offReason: null,
		sourceLabel: "Overridden",
		detail: "protection inherited · threshold overridden (85%)",
	});
	assert.deepEqual(harnessEffective(saved, saved.harnesses.codex), {
		value: "On · 90%",
		offReason: null,
		sourceLabel: "Inherited",
		detail: "protection inherited · threshold inherited (90%)",
	});
	const copilot = harnessEffective(saved, saved.harnesses.copilot);
	assert.equal(copilot.value, "Off");
	assert.equal(copilot.offReason, "switched off for this harness");
	assert.equal(copilot.sourceLabel, "Overridden");
	// Global off: every row is off, each keeps its own values.
	const off = k3({ enabled: false, harnesses: { claude: { enabled: null, threshold: 85 } } });
	for (const harness of QUOTA_HARNESSES) {
		const effective = harnessEffective(off, off.harnesses[harness]);
		assert.equal(effective.value, "Off", harness);
		assert.equal(effective.offReason, "global protection is off (its own settings are kept)", harness);
	}
	assert.match(harnessEffective(off, off.harnesses.claude).detail, /threshold overridden \(85%\)/);
});

test("the usage table highlights each runner against its own harness's effective threshold", () => {
	const r = reading({ windows: [{ kind: "five_hour", scope: null, usedPercent: 86, resetsAt: "2026-12-19T17:40:00.000Z", windowMinutes: 300 }] });
	const saved = k3({ harnesses: { claude: { enabled: null, threshold: 85 } } });
	assert.equal(quotaUsageRow(r, saved.harnesses.claude.effectiveThreshold, NOW, NOW).windows[0]!.above, true, "86 > Claude's 85");
	assert.equal(quotaUsageRow(r, saved.harnesses.codex.effectiveThreshold, NOW, NOW).windows[0]!.above, false, "86 is within the inherited 90");
});

/**
 * Unit tests for the per-harness usage-protection settings (quota-settings.ts
 * over db.ts, milestone 6, contract row K3).
 *
 * What is pinned down:
 *  - inheritance: with no override a harness's effective values are the global
 *    ones and its source is "inherit"; an override changes only that harness;
 *  - the global switch: off makes every harness's effectiveEnabled false and
 *    keeps every override; on restores them as they were;
 *  - validation: thresholds are integers from 1 to 100 (0, 101, 90.5 refused;
 *    1 and 100 accepted), globally and per harness; unknown harnesses, unknown
 *    harness fields and wrong types are refused with a message naming the
 *    field, and storage writes nothing then;
 *  - the old shapes: a settings row saved before per-harness settings reads as
 *    all-inherit with the same effective values; the old update
 *    `{ enabled, thresholdPercent }` keeps working;
 *  - persistence: overrides survive closing and reopening the database (a hub
 *    restart).
 *
 * Nothing here reads a quota, an account, a CLI or the network.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-settings-model-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude-config");
process.env.CODEX_HOME = path.join(tmpHome, "codex-home");

const { closeDatabase, getStoredQuotaSettings, normalizeQuotaThreshold, open } = await import("./db.ts");
const {
	QUOTA_HARNESSES,
	QuotaSettingsError,
	describeQuotaSettings,
	getEffectiveQuotaSettings,
	getQuotaSettings,
	getQuotaSettingsView,
	parseQuotaSettingsUpdate,
	quotaSettingsView,
	resolveQuotaHarnessSettings,
	saveQuotaSettings,
} = await import("./quota-settings.ts");
const { QUOTA_RUNNERS } = await import("./quota.ts");
type QuotaSettingsView = import("./quota-settings.ts").QuotaSettingsView;
type QuotaHarnessSettings = import("./quota-settings.ts").QuotaHarnessSettings;

test.after(() => {
	closeDatabase();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

const INHERIT_90: QuotaHarnessSettings = { enabled: null, threshold: null, effectiveEnabled: true, effectiveThreshold: 90, source: "inherit" };

/** The K3 object with every harness inheriting, then the given harnesses replaced. */
function expected(
	enabled: boolean,
	threshold: number,
	harnesses: Partial<Record<"claude" | "codex" | "copilot", QuotaHarnessSettings>> = {},
): QuotaSettingsView {
	const inherit: QuotaHarnessSettings = { enabled: null, threshold: null, effectiveEnabled: enabled, effectiveThreshold: threshold, source: "inherit" };
	return {
		enabled,
		threshold,
		thresholdPercent: threshold,
		harnesses: { claude: { ...inherit }, codex: { ...inherit }, copilot: { ...inherit }, ...harnesses },
	};
}

function writeRaw(value: string): void {
	open()
		.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES ('quota', ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.run(value, "2026-12-22T08:00:00.000Z");
}

function readRaw(): unknown {
	const row = open().prepare("SELECT value FROM settings WHERE key = 'quota'").get() as { value: string } | undefined;
	return row ? JSON.parse(row.value) : undefined;
}

function reset(): void {
	open().prepare("DELETE FROM settings WHERE key = 'quota'").run();
}

function messageOf(fn: () => unknown): string {
	try {
		fn();
	} catch (err) {
		assert.ok(err instanceof QuotaSettingsError, `a QuotaSettingsError, got ${String(err)}`);
		assert.equal(err.code, "invalid_quota_settings");
		return err.message;
	}
	assert.fail("expected a QuotaSettingsError");
}

// ---------------------------------------------------------------------------
// The harnesses

test("the harnesses are exactly the runners with quota readings: claude, codex, copilot", () => {
	assert.deepEqual([...QUOTA_HARNESSES], ["claude", "codex", "copilot"]);
	assert.deepEqual([...QUOTA_HARNESSES], [...QUOTA_RUNNERS]);
});

// ---------------------------------------------------------------------------
// Defaults and the K3 names

test("defaults: global on / 90, every harness inheriting; the K3 names exactly", () => {
	reset();
	const view = getQuotaSettingsView();
	assert.deepEqual(view, expected(true, 90));
	assert.deepEqual(Object.keys(view), ["enabled", "threshold", "thresholdPercent", "harnesses"]);
	assert.deepEqual(Object.keys(view.harnesses), ["claude", "codex", "copilot"]);
	for (const harness of QUOTA_HARNESSES) {
		assert.deepEqual(Object.keys(view.harnesses[harness]), ["enabled", "threshold", "effectiveEnabled", "effectiveThreshold", "source"]);
		assert.deepEqual(view.harnesses[harness], INHERIT_90);
	}
	// The gate's global settings are unchanged by K3.
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	assert.deepEqual(getStoredQuotaSettings().harnesses, {
		claude: { enabled: null, threshold: null },
		codex: { enabled: null, threshold: null },
		copilot: { enabled: null, threshold: null },
	});
});

// ---------------------------------------------------------------------------
// Inheritance and override

test("resolution: null inherits, a value overrides, global off wins over a harness on", () => {
	const on90 = { enabled: true, thresholdPercent: 90 };
	assert.deepEqual(resolveQuotaHarnessSettings(on90, { enabled: null, threshold: null }), INHERIT_90);
	assert.deepEqual(resolveQuotaHarnessSettings(on90, { enabled: null, threshold: 85 }), {
		enabled: null,
		threshold: 85,
		effectiveEnabled: true,
		effectiveThreshold: 85,
		source: "override",
	});
	assert.deepEqual(resolveQuotaHarnessSettings(on90, { enabled: false, threshold: null }), {
		enabled: false,
		threshold: null,
		effectiveEnabled: false,
		effectiveThreshold: 90,
		source: "override",
	});
	// An explicit "on" equal to the global is still the harness's own setting.
	assert.equal(resolveQuotaHarnessSettings(on90, { enabled: true, threshold: null }).source, "override");
	// Global off: nothing is checked, whatever the harness says; its own values stay visible.
	const off90 = { enabled: false, thresholdPercent: 90 };
	assert.deepEqual(resolveQuotaHarnessSettings(off90, { enabled: true, threshold: 70 }), {
		enabled: true,
		threshold: 70,
		effectiveEnabled: false,
		effectiveThreshold: 70,
		source: "override",
	});
	assert.equal(resolveQuotaHarnessSettings(off90, { enabled: null, threshold: null }).effectiveEnabled, false);
});

test("an override of one harness changes only that harness; the others keep inheriting the global value", () => {
	reset();
	const afterClaude = saveQuotaSettings({ harnesses: { claude: { threshold: 85 } } });
	assert.deepEqual(
		afterClaude,
		expected(true, 90, { claude: { enabled: null, threshold: 85, effectiveEnabled: true, effectiveThreshold: 85, source: "override" } }),
	);
	const afterCopilot = saveQuotaSettings({ harnesses: { copilot: { enabled: false } } });
	assert.deepEqual(
		afterCopilot,
		expected(true, 90, {
			claude: { enabled: null, threshold: 85, effectiveEnabled: true, effectiveThreshold: 85, source: "override" },
			copilot: { enabled: false, threshold: null, effectiveEnabled: false, effectiveThreshold: 90, source: "override" },
		}),
	);
	// Codex never moved.
	assert.deepEqual(afterCopilot.harnesses.codex, INHERIT_90);
	// The global default moves every inheriting harness, never an overridden threshold.
	const global80 = saveQuotaSettings({ thresholdPercent: 80 });
	assert.equal(global80.harnesses.codex.effectiveThreshold, 80);
	assert.equal(global80.harnesses.copilot.effectiveThreshold, 80, "copilot overrides enabled only: its threshold still inherits");
	assert.equal(global80.harnesses.claude.effectiveThreshold, 85);
	// The effective settings a launch is checked with (wired into the gate by D2).
	assert.deepEqual(getEffectiveQuotaSettings("claude"), { enabled: true, thresholdPercent: 85 });
	assert.deepEqual(getEffectiveQuotaSettings("codex"), { enabled: true, thresholdPercent: 80 });
	assert.deepEqual(getEffectiveQuotaSettings("copilot"), { enabled: false, thresholdPercent: 80 });
	assert.deepEqual(getEffectiveQuotaSettings("cursor"), { enabled: true, thresholdPercent: 80 }, "a runner without quota readings: the global values");
	// null sets a field back to inherit; a field left out is untouched.
	const cleared = saveQuotaSettings({ thresholdPercent: 90, harnesses: { claude: { threshold: null }, copilot: { enabled: null } } });
	assert.deepEqual(cleared, expected(true, 90));
	reset();
});

test("global off disables every harness and keeps every preference; global on restores them", () => {
	reset();
	saveQuotaSettings({ harnesses: { claude: { threshold: 85 }, copilot: { enabled: false }, codex: { enabled: true, threshold: 95 } } });
	const before = getQuotaSettingsView();
	const off = saveQuotaSettings({ enabled: false });
	assert.equal(off.enabled, false);
	for (const harness of QUOTA_HARNESSES) {
		assert.equal(off.harnesses[harness].effectiveEnabled, false, harness);
		assert.equal(off.harnesses[harness].enabled, before.harnesses[harness].enabled, `${harness} keeps its own switch`);
		assert.equal(off.harnesses[harness].threshold, before.harnesses[harness].threshold, `${harness} keeps its own threshold`);
		assert.equal(off.harnesses[harness].effectiveThreshold, before.harnesses[harness].effectiveThreshold);
		assert.deepEqual(getEffectiveQuotaSettings(harness).enabled, false);
	}
	const on = saveQuotaSettings({ enabled: true });
	assert.deepEqual(on, before);
	reset();
});

// ---------------------------------------------------------------------------
// Validation

test("threshold boundaries: 1 and 100 accepted, 0, 101 and 90.5 refused (global and per harness)", () => {
	for (const value of [1, 100]) {
		assert.deepEqual(parseQuotaSettingsUpdate({ threshold: value }), { thresholdPercent: value });
		assert.deepEqual(parseQuotaSettingsUpdate({ thresholdPercent: value }), { thresholdPercent: value });
		assert.deepEqual(parseQuotaSettingsUpdate({ harnesses: { codex: { threshold: value } } }), { harnesses: { codex: { threshold: value } } });
		assert.equal(normalizeQuotaThreshold(value), value);
	}
	for (const value of [0, 101, 90.5]) {
		assert.match(messageOf(() => parseQuotaSettingsUpdate({ threshold: value })), /^threshold must be an integer from 1 to 100/);
		assert.match(messageOf(() => parseQuotaSettingsUpdate({ thresholdPercent: value })), /^thresholdPercent must be an integer from 1 to 100/);
		assert.match(
			messageOf(() => parseQuotaSettingsUpdate({ harnesses: { claude: { threshold: value } } })),
			/^harnesses\.claude\.threshold must be an integer from 1 to 100, or null to inherit/,
		);
		assert.equal(normalizeQuotaThreshold(value), null);
	}
	// Storage refuses them too (RangeError) and writes nothing.
	reset();
	saveQuotaSettings({ thresholdPercent: 1 });
	assert.equal(getQuotaSettingsView().threshold, 1);
	saveQuotaSettings({ thresholdPercent: 100, harnesses: { copilot: { threshold: 1 } } });
	assert.equal(getQuotaSettingsView().harnesses.copilot.effectiveThreshold, 1);
	const stored = readRaw();
	for (const value of [0, 101, 90.5]) {
		assert.throws(() => saveQuotaSettings({ thresholdPercent: value }), RangeError);
		assert.throws(() => saveQuotaSettings({ harnesses: { copilot: { threshold: value } } }), RangeError);
	}
	assert.deepEqual(readRaw(), stored);
	reset();
});

test("unknown harnesses, unknown fields and wrong types are refused with a message naming the field", () => {
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: { cursor: { threshold: 80 } } })), /unknown harness "cursor".*claude, codex or copilot/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate(JSON.parse('{"harnesses":{"__proto__":{"threshold":80}}}'))), /unknown harness "__proto__"/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: { Claude: {} } })), /unknown harness "Claude"/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: [] })), /^harnesses must be an object keyed by claude, codex or copilot/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: null })), /^harnesses must be an object/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: "claude" })), /^harnesses must be an object/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: { claude: 85 } })), /^harnesses\.claude must be an object/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: { claude: null } })), /^harnesses\.claude must be an object/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: { claude: { thresholdPercent: 85 } } })), /harnesses\.claude has an unknown field "thresholdPercent"/);
	for (const enabled of ["true", 1, 0, "off", {}]) {
		assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: { codex: { enabled } } })), /^harnesses\.codex\.enabled must be true, false or null/);
	}
	for (const threshold of ["85", true, {}, [], Number.NaN, Number.POSITIVE_INFINITY, -5]) {
		assert.match(messageOf(() => parseQuotaSettingsUpdate({ harnesses: { copilot: { threshold } } })), /^harnesses\.copilot\.threshold must be an integer/);
	}
	for (const enabled of ["true", 1, null]) {
		assert.match(messageOf(() => parseQuotaSettingsUpdate({ enabled })), /^enabled must be true or false/);
	}
	for (const threshold of [null, "90", true]) {
		assert.match(messageOf(() => parseQuotaSettingsUpdate({ threshold })), /^threshold must be an integer from 1 to 100/);
	}
	assert.match(messageOf(() => parseQuotaSettingsUpdate({})), /give at least one of enabled, threshold/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ other: 1 })), /give at least one of enabled, threshold/);
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ threshold: 80, thresholdPercent: 85 })), /threshold \(80\) and thresholdPercent \(85\) disagree/);
	// One bad harness refuses the whole update, the good fields included.
	assert.match(messageOf(() => parseQuotaSettingsUpdate({ enabled: false, harnesses: { claude: { threshold: 85 }, gemini: {} } })), /unknown harness "gemini"/);

	// Storage refuses an unknown harness or a wrong type too, and writes nothing.
	reset();
	saveQuotaSettings({ harnesses: { codex: { threshold: 70 } } });
	const stored = readRaw();
	assert.throws(() => saveQuotaSettings({ harnesses: { cursor: { threshold: 80 } } } as never), RangeError);
	assert.throws(() => saveQuotaSettings({ enabled: false, harnesses: { claude: { enabled: "no" } } } as never), RangeError);
	assert.throws(() => saveQuotaSettings({ harnesses: { claude: 5 } } as never), RangeError);
	assert.deepEqual(readRaw(), stored, "nothing written, not even the valid enabled: false");
	assert.equal(getQuotaSettingsView().enabled, true);
	reset();
});

test("a valid update parses to the stored names; read-only fields of GET are ignored so a GET object can be sent back", () => {
	assert.deepEqual(parseQuotaSettingsUpdate({ enabled: false, threshold: 80, ignored: "x" }), { enabled: false, thresholdPercent: 80 });
	assert.deepEqual(parseQuotaSettingsUpdate({ threshold: 80, thresholdPercent: 80 }), { thresholdPercent: 80 });
	assert.deepEqual(parseQuotaSettingsUpdate({ harnesses: { claude: { enabled: null, threshold: null } } }), {
		harnesses: { claude: { enabled: null, threshold: null } },
	});
	assert.deepEqual(parseQuotaSettingsUpdate({ harnesses: {} }), { harnesses: {} });
	reset();
	saveQuotaSettings({ harnesses: { claude: { threshold: 85 }, copilot: { enabled: false } } });
	const view = getQuotaSettingsView();
	const roundTrip = parseQuotaSettingsUpdate(JSON.parse(JSON.stringify(view)));
	assert.deepEqual(roundTrip, {
		enabled: true,
		thresholdPercent: 90,
		harnesses: {
			claude: { enabled: null, threshold: 85 },
			codex: { enabled: null, threshold: null },
			copilot: { enabled: false, threshold: null },
		},
	});
	assert.deepEqual(saveQuotaSettings(roundTrip), view);
	reset();
});

// ---------------------------------------------------------------------------
// The old shapes (upgrade)

test("migration: a settings row in the old shape loads as all-inherit with the same effective values, and keeps them on the next save", () => {
	for (const old of [
		{ enabled: true, thresholdPercent: 90 },
		{ enabled: false, thresholdPercent: 75 },
		{ enabled: true, thresholdPercent: 85.5 },
	]) {
		writeRaw(JSON.stringify(old));
		// The gate's global settings are what they were.
		assert.deepEqual(getQuotaSettings(), old);
		const view = getQuotaSettingsView();
		assert.deepEqual(view, expected(old.enabled, old.thresholdPercent));
		for (const harness of QUOTA_HARNESSES) {
			assert.deepEqual(getEffectiveQuotaSettings(harness), old, `${harness} behaves as before`);
		}
		// The first save after the upgrade keeps the old values and adds the harnesses.
		saveQuotaSettings({ harnesses: { codex: { threshold: 60 } } });
		assert.deepEqual(readRaw(), {
			enabled: old.enabled,
			thresholdPercent: old.thresholdPercent,
			harnesses: {
				claude: { enabled: null, threshold: null },
				codex: { enabled: null, threshold: 60 },
				copilot: { enabled: null, threshold: null },
			},
		});
		assert.deepEqual(getQuotaSettings(), old);
	}
	reset();
});

test("the old update shape { enabled, thresholdPercent } keeps working and touches no harness", () => {
	reset();
	saveQuotaSettings({ harnesses: { claude: { threshold: 85 } } });
	const update = parseQuotaSettingsUpdate({ enabled: false, thresholdPercent: 80 });
	assert.deepEqual(update, { enabled: false, thresholdPercent: 80 });
	const saved = saveQuotaSettings(update);
	assert.equal(saved.enabled, false);
	assert.equal(saved.threshold, 80);
	assert.equal(saved.thresholdPercent, 80);
	assert.deepEqual(getQuotaSettings(), { enabled: false, thresholdPercent: 80 });
	assert.equal(saved.harnesses.claude.threshold, 85, "the override survives an old-shape save");
	assert.equal(saved.harnesses.codex.effectiveThreshold, 80);
	reset();
});

test("a malformed stored harness reads as inherit (never off, never a threshold nobody set)", () => {
	writeRaw(
		JSON.stringify({
			enabled: true,
			thresholdPercent: 90,
			harnesses: { claude: { enabled: "no", threshold: 500 }, codex: "broken", copilot: { enabled: false, threshold: 90.5 }, cursor: { enabled: false } },
		}),
	);
	assert.deepEqual(
		getQuotaSettingsView(),
		expected(true, 90, { copilot: { enabled: false, threshold: null, effectiveEnabled: false, effectiveThreshold: 90, source: "override" } }),
	);
	writeRaw(JSON.stringify({ enabled: true, thresholdPercent: 90, harnesses: [] }));
	assert.deepEqual(getQuotaSettingsView(), expected(true, 90));
	writeRaw("[]");
	assert.deepEqual(getQuotaSettingsView(), expected(true, 90));
	writeRaw("not json");
	assert.deepEqual(getQuotaSettingsView(), expected(true, 90));
	reset();
});

// ---------------------------------------------------------------------------
// Persistence

test("overrides and the global values persist across a restart (the database closed and reopened)", () => {
	reset();
	saveQuotaSettings({ enabled: false, thresholdPercent: 88, harnesses: { claude: { threshold: 85 }, copilot: { enabled: false, threshold: 99 } } });
	const before = getQuotaSettingsView();
	closeDatabase();
	assert.deepEqual(getQuotaSettingsView(), before);
	assert.deepEqual(
		before,
		expected(false, 88, {
			claude: { enabled: null, threshold: 85, effectiveEnabled: false, effectiveThreshold: 85, source: "override" },
			copilot: { enabled: false, threshold: 99, effectiveEnabled: false, effectiveThreshold: 99, source: "override" },
		}),
	);
	reset();
});

// ---------------------------------------------------------------------------
// The log line

test("the log line names the global values and every override", () => {
	assert.equal(describeQuotaSettings(quotaSettingsView(getStoredQuotaSettings())), "usage protection on, threshold 90%; every harness inherits");
	const view = quotaSettingsView({
		enabled: false,
		thresholdPercent: 80,
		harnesses: { claude: { enabled: null, threshold: 85 }, codex: { enabled: null, threshold: null }, copilot: { enabled: false, threshold: 99 } },
	});
	assert.equal(describeQuotaSettings(view), "usage protection off, threshold 80%; overrides: claude 85%, copilot off 99%");
});

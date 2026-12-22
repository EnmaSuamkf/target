/**
 * Tests for the quota gate (quota-gate.ts, contract row G2) and its settings
 * storage (db.ts, key "quota").
 *
 * What is pinned down:
 *  - blocking is STRICTLY greater than the threshold, per window: 90 allows,
 *    89.99 allows, 90.4 and 91 block, for five_hour and weekly alike;
 *  - "wait" only from an "ok" reading; a "stale" or "unavailable" reading
 *    (every reason code) or no reading is "unknown" and never blocks (stale:
 *    milestone 6); runners without quota readings and a disabled gate are
 *    "allow";
 *  - nextCheckAt is the latest blocking resetsAt + 60 s, or now + 15 min when
 *    a blocking window has no resetsAt; a window already reset never blocks;
 *  - model-scoped windows apply only to the matching model family; an unknown
 *    or default model gets the account-wide windows only;
 *  - settings defaults (on, 90), validation (integer 1–100, boolean), partial
 *    saves and round-trip; a malformed stored row reads as the defaults. The
 *    per-harness settings (K3) have their own tests: quota-settings.test.ts.
 *
 * Readings are built by hand (fakes): no test reaches a real account, CLI or
 * the network. Every evaluation passes `now`, so nothing depends on the clock.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-quota-gate-"));
process.env.TARGET_HOME = tmpHome;
process.env.AWB_HOME = tmpHome;
process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, "claude-config");
process.env.CODEX_HOME = path.join(tmpHome, "codex-home");

const { open } = await import("./db.ts");
const {
	QUOTA_RECHECK_AFTER_RESET_MS,
	QUOTA_RECHECK_WITHOUT_RESET_MS,
	QuotaSettingsError,
	applicableWindows,
	checkQuotaGate,
	evaluateQuotaGate,
	getQuotaSettings,
	isDefaultModel,
	modelBelongsToScope,
	parseQuotaSettingsUpdate,
	saveQuotaSettings,
} = await import("./quota-gate.ts");
const { QUOTA_REASONS, readQuota } = await import("./quota.ts");
type QuotaReading = import("./quota.ts").QuotaReading;
type QuotaWindow = import("./quota.ts").QuotaWindow;
type QuotaRunner = import("./quota.ts").QuotaRunner;

test.after(() => {
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fakes

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const FIVE_HOUR_RESET = "2026-12-19T15:00:00.000Z";
const WEEKLY_RESET = "2026-12-22T14:00:00.000Z";
const SETTINGS = { enabled: true, thresholdPercent: 90 };

function win(kind: QuotaWindow["kind"], usedPercent: number, extra: Partial<QuotaWindow> = {}): QuotaWindow {
	return {
		kind,
		scope: null,
		usedPercent,
		resetsAt: kind === "five_hour" ? FIVE_HOUR_RESET : WEEKLY_RESET,
		windowMinutes: kind === "five_hour" ? 300 : 10080,
		...extra,
	};
}

function reading(runner: QuotaRunner, windows: QuotaWindow[], extra: Partial<QuotaReading> = {}): QuotaReading {
	return {
		runner,
		accountKey: "0123456789abcdef0123456789abcdef",
		plan: runner === "claude" ? "max" : "plus",
		status: "ok",
		reason: null,
		source: runner === "claude" ? "claude-oauth-usage" : "codex-app-server",
		fetchedAt: new Date(NOW - 5_000).toISOString(),
		ageSeconds: 5,
		windows,
		...extra,
	};
}

function unavailable(runner: QuotaRunner, reason: QuotaReading["reason"]): QuotaReading {
	return reading(runner, [], { status: "unavailable", reason, fetchedAt: null, ageSeconds: null, accountKey: null });
}

function gate(runner: string, windows: QuotaWindow[], options: { model?: string | null; settings?: typeof SETTINGS; extra?: Partial<QuotaReading> } = {}) {
	const r = runner === "claude" || runner === "codex" ? reading(runner, windows, options.extra) : null;
	return evaluateQuotaGate({ runner, model: options.model ?? null, reading: r, settings: options.settings ?? SETTINGS, now: NOW });
}

// ---------------------------------------------------------------------------
// The threshold: strictly greater

test("90 allows on five_hour and on weekly (exactly at the threshold is not over it)", () => {
	for (const kind of ["five_hour", "weekly"] as const) {
		const other = kind === "five_hour" ? win("weekly", 10) : win("five_hour", 10);
		const result = gate("claude", [win(kind, 90), other]);
		assert.equal(result.decision, "allow", kind);
		assert.deepEqual(result.blockingWindows, []);
		assert.equal(result.nextCheckAt, null);
		assert.equal(result.thresholdPercent, 90);
	}
	const both = gate("claude", [win("five_hour", 90), win("weekly", 90)]);
	assert.equal(both.decision, "allow");
});

test("89.99 allows", () => {
	assert.equal(gate("claude", [win("five_hour", 89.99), win("weekly", 89.99)]).decision, "allow");
	assert.equal(gate("codex", [win("five_hour", 89.99), win("weekly", 89.99)]).decision, "allow");
});

test("90.4 and 91 block on five_hour, with that window only", () => {
	for (const used of [90.4, 91]) {
		const result = gate("claude", [win("five_hour", used), win("weekly", 10)]);
		assert.equal(result.decision, "wait", String(used));
		assert.equal(result.runner, "claude");
		assert.deepEqual(result.blockingWindows, [{ kind: "five_hour", scope: null, usedPercent: used, resetsAt: FIVE_HOUR_RESET }]);
		assert.equal(result.reason, `claude five_hour ${used}% > 90%`);
		assert.equal(result.nextCheckAt, new Date(Date.parse(FIVE_HOUR_RESET) + 60_000).toISOString());
	}
});

test("90.4 and 91 block on weekly, with that window only", () => {
	for (const used of [90.4, 91]) {
		const result = gate("claude", [win("five_hour", 10), win("weekly", used)]);
		assert.equal(result.decision, "wait", String(used));
		assert.deepEqual(result.blockingWindows, [{ kind: "weekly", scope: null, usedPercent: used, resetsAt: WEEKLY_RESET }]);
		assert.equal(result.reason, `claude weekly ${used}% > 90%`);
		assert.equal(result.nextCheckAt, new Date(Date.parse(WEEKLY_RESET) + 60_000).toISOString());
	}
});

test("a value just above the threshold is never shown rounded down onto it", () => {
	const result = gate("claude", [win("five_hour", 90.001)]);
	assert.equal(result.decision, "wait");
	assert.equal(result.reason, "claude five_hour 90.001% > 90%");
});

test("a custom threshold (80) is respected and reported", () => {
	const settings = { enabled: true, thresholdPercent: 80 };
	assert.equal(gate("claude", [win("five_hour", 80), win("weekly", 10)], { settings }).decision, "allow");
	const over = gate("claude", [win("five_hour", 80.5), win("weekly", 10)], { settings });
	assert.equal(over.decision, "wait");
	assert.equal(over.thresholdPercent, 80);
	assert.equal(over.reason, "claude five_hour 80.5% > 80%");
	// 85 blocks at 80 but not at the default 90.
	assert.equal(gate("codex", [win("weekly", 85)], { settings }).decision, "wait");
	assert.equal(gate("codex", [win("weekly", 85)]).decision, "allow");
	// A fractional threshold works the same way.
	const fractional = { enabled: true, thresholdPercent: 85.5 };
	assert.equal(gate("codex", [win("weekly", 85.5)], { settings: fractional }).decision, "allow");
	assert.equal(gate("codex", [win("weekly", 85.6)], { settings: fractional }).decision, "wait");
});

// ---------------------------------------------------------------------------
// nextCheckAt

test("several blocking windows: all listed, nextCheckAt from the LATEST reset + 60 s", () => {
	const result = gate("claude", [win("five_hour", 95), win("weekly", 91)]);
	assert.equal(result.decision, "wait");
	assert.deepEqual(
		result.blockingWindows.map((w) => w.kind),
		["five_hour", "weekly"],
	);
	assert.equal(result.reason, "claude five_hour 95% > 90%; claude weekly 91% > 90%");
	assert.equal(result.nextCheckAt, new Date(Date.parse(WEEKLY_RESET) + QUOTA_RECHECK_AFTER_RESET_MS).toISOString());
	assert.equal(QUOTA_RECHECK_AFTER_RESET_MS, 60_000);

	// Order of the windows does not matter: still the latest.
	const swapped = gate("codex", [win("weekly", 91, { resetsAt: "2026-12-19T13:00:00.000Z" }), win("five_hour", 99, { resetsAt: "2026-12-19T16:30:00.000Z" })]);
	assert.equal(swapped.nextCheckAt, "2026-12-19T16:31:00.000Z");
});

test("a blocking window without resetsAt: nextCheckAt is now + 15 minutes", () => {
	const result = gate("claude", [win("five_hour", 92, { resetsAt: null }), win("weekly", 10)]);
	assert.equal(result.decision, "wait");
	assert.deepEqual(result.blockingWindows, [{ kind: "five_hour", scope: null, usedPercent: 92, resetsAt: null }]);
	assert.equal(result.nextCheckAt, new Date(NOW + 15 * 60_000).toISOString());
	assert.equal(QUOTA_RECHECK_WITHOUT_RESET_MS, 15 * 60_000);

	// Mixed with a blocking window that has a reset: the missing one wins (now + 15 min).
	const mixed = gate("claude", [win("five_hour", 92), win("weekly", 95, { resetsAt: null })]);
	assert.equal(mixed.nextCheckAt, new Date(NOW + 15 * 60_000).toISOString());
});

test("non-blocking windows never move nextCheckAt", () => {
	const result = gate("claude", [win("five_hour", 95), win("weekly", 50, { resetsAt: "2027-01-30T00:00:00.000Z" })]);
	assert.equal(result.nextCheckAt, new Date(Date.parse(FIVE_HOUR_RESET) + 60_000).toISOString());
});

test("a window whose own resetsAt has already passed no longer blocks", () => {
	const past = "2026-12-19T11:59:00.000Z";
	const result = gate("claude", [win("five_hour", 99, { resetsAt: past }), win("weekly", 10)]);
	assert.equal(result.decision, "allow");
	assert.deepEqual(result.blockingWindows, []);
	// Exactly at the reset instant it has reset too.
	assert.equal(gate("claude", [win("five_hour", 99, { resetsAt: new Date(NOW).toISOString() })]).decision, "allow");
	// The other window still over: it alone blocks, and it alone sets nextCheckAt.
	const other = gate("claude", [win("five_hour", 99, { resetsAt: past }), win("weekly", 93)]);
	assert.equal(other.decision, "wait");
	assert.deepEqual(
		other.blockingWindows.map((w) => w.kind),
		["weekly"],
	);
	assert.equal(other.nextCheckAt, new Date(Date.parse(WEEKLY_RESET) + 60_000).toISOString());
});

// ---------------------------------------------------------------------------
// Reading status

test("a stale reading is 'unknown' and never blocks, whatever its last good windows say (milestone 6)", () => {
	for (const runner of ["claude", "codex"] as const) {
		for (const used of [50, 91, 100, 150]) {
			const result = gate(runner, [win("five_hour", used), win("weekly", used)], {
				extra: { status: "stale", reason: "timeout", ageSeconds: 412 },
			});
			assert.equal(result.decision, "unknown", `${runner} stale ${used}%`);
			assert.deepEqual(result.blockingWindows, []);
			assert.equal(result.nextCheckAt, null);
			assert.equal(result.reason, `${runner} quota unknown (stale: timeout)`);
		}
	}
	// Even at the lowest threshold.
	const lowest = gate("claude", [win("five_hour", 99)], { settings: { enabled: true, thresholdPercent: 1 }, extra: { status: "stale", reason: "rate_limited" } });
	assert.equal(lowest.decision, "unknown");
	assert.equal(lowest.reason, "claude quota unknown (stale: rate_limited)");
	// A stale reading without a reason code says why it is unknown anyway.
	assert.equal(gate("codex", [win("weekly", 95)], { extra: { status: "stale", reason: null } }).reason, "codex quota unknown (stale: older than the cache)");
});

test("an unavailable reading is 'unknown' for every reason code (and blocks nothing)", () => {
	assert.ok(QUOTA_REASONS.length >= 9);
	for (const runner of ["claude", "codex"] as const) {
		for (const reason of QUOTA_REASONS) {
			const result = evaluateQuotaGate({ runner, model: null, reading: unavailable(runner, reason), settings: SETTINGS, now: NOW });
			assert.equal(result.decision, "unknown", `${runner} ${reason}`);
			assert.deepEqual(result.blockingWindows, []);
			assert.equal(result.nextCheckAt, null);
			assert.ok(result.reason.includes(reason), result.reason);
		}
	}
});

test("no reading at all (or another runner's) is 'unknown'", () => {
	assert.equal(evaluateQuotaGate({ runner: "claude", model: null, reading: null, settings: SETTINGS, now: NOW }).decision, "unknown");
	assert.equal(evaluateQuotaGate({ runner: "codex", settings: SETTINGS, now: NOW }).decision, "unknown");
	const mismatch = evaluateQuotaGate({ runner: "codex", reading: reading("claude", [win("five_hour", 99)]), settings: SETTINGS, now: NOW });
	assert.equal(mismatch.decision, "unknown");
});

// ---------------------------------------------------------------------------
// Runners and the switch

test("cursor, free-code and unknown runners are always 'allow'", () => {
	for (const runner of ["cursor", "free-code", "something-else"]) {
		const result = evaluateQuotaGate({ runner, model: "claude-opus-5-5", reading: null, settings: SETTINGS, now: NOW });
		assert.equal(result.decision, "allow", runner);
		assert.equal(result.runner, runner);
		assert.deepEqual(result.blockingWindows, []);
		assert.equal(result.nextCheckAt, null);
	}
});

test("a disabled gate allows even far over the threshold", () => {
	const off = { enabled: false, thresholdPercent: 90 };
	for (const runner of ["claude", "codex"]) {
		const result = gate(runner, [win("five_hour", 120), win("weekly", 100)], { settings: off });
		assert.equal(result.decision, "allow", runner);
		assert.deepEqual(result.blockingWindows, []);
		assert.equal(result.nextCheckAt, null);
	}
});

test("codex windows block like claude's (five_hour, weekly)", () => {
	const fiveHour = gate("codex", [win("five_hour", 91), win("weekly", 9)], { model: "gpt-6.3-astra" });
	assert.equal(fiveHour.decision, "wait");
	assert.equal(fiveHour.runner, "codex");
	assert.equal(fiveHour.model, "gpt-6.3-astra");
	assert.equal(fiveHour.reason, "codex five_hour 91% > 90%");
	const weekly = gate("codex", [win("five_hour", 29), win("weekly", 95)]);
	assert.equal(weekly.decision, "wait");
	assert.deepEqual(weekly.blockingWindows, [{ kind: "weekly", scope: null, usedPercent: 95, resetsAt: WEEKLY_RESET }]);
	assert.equal(gate("codex", [win("five_hour", 90), win("weekly", 90)]).decision, "allow");
});

// ---------------------------------------------------------------------------
// Model-scoped windows

const OPUS_SCOPED = [win("five_hour", 10), win("weekly", 20), win("weekly", 95, { scope: "opus" })];

test("an opus-scoped window is ignored for haiku and sonnet models", () => {
	for (const model of ["claude-haiku-5-5", "haiku", "claude-sonnet-5-5", "sonnet", "Sonnet"]) {
		const result = gate("claude", OPUS_SCOPED, { model });
		assert.equal(result.decision, "allow", model);
		assert.deepEqual(
			applicableWindows(reading("claude", OPUS_SCOPED), model).map((w) => w.scope),
			[null, null],
			model,
		);
	}
});

test("an opus-scoped window applies to 'claude-opus-5-5', 'opus' and other spellings of opus", () => {
	for (const model of ["claude-opus-5-5", "opus", "OPUS", "Claude-Opus-5-5[1m]"]) {
		const result = gate("claude", OPUS_SCOPED, { model });
		assert.equal(result.decision, "wait", model);
		assert.deepEqual(result.blockingWindows, [{ kind: "weekly", scope: "opus", usedPercent: 95, resetsAt: WEEKLY_RESET }]);
		assert.equal(result.reason, "claude weekly (opus) 95% > 90%");
		assert.equal(result.model, model);
	}
});

test("an unknown or default model gets the account-wide windows only", () => {
	for (const model of [null, undefined, "", "  ", "default", "Default", "some-unknown-model"]) {
		const result = evaluateQuotaGate({ runner: "claude", model, reading: reading("claude", OPUS_SCOPED), settings: SETTINGS, now: NOW });
		assert.equal(result.decision, "allow", String(model));
		assert.deepEqual(
			applicableWindows(reading("claude", OPUS_SCOPED), model).map((w) => w.scope),
			[null, null],
		);
	}
	assert.equal(evaluateQuotaGate({ runner: "claude", model: "  ", reading: null, settings: SETTINGS, now: NOW }).model, null);
	// The account-wide windows still block a default model.
	const wide = gate("claude", [win("five_hour", 91), win("weekly", 95, { scope: "opus" })], { model: "default" });
	assert.equal(wide.decision, "wait");
	assert.deepEqual(
		wide.blockingWindows.map((w) => [w.kind, w.scope]),
		[["five_hour", null]],
	);
});

test("codex model-scoped windows apply only to the matching model", () => {
	const windows = [win("five_hour", 10), win("weekly", 10), win("five_hour", 97, { scope: "gpt-6.3-codex-spark" })];
	assert.equal(gate("codex", windows, { model: "gpt-6.3-codex-spark" }).decision, "wait");
	assert.equal(gate("codex", windows, { model: "gpt-6.3-astra" }).decision, "allow");
	assert.equal(gate("codex", windows, { model: null }).decision, "allow");
});

test("isDefaultModel / modelBelongsToScope / applicableWindows helpers", () => {
	assert.equal(isDefaultModel(null), true);
	assert.equal(isDefaultModel(""), true);
	assert.equal(isDefaultModel("default"), true);
	assert.equal(isDefaultModel("opus"), false);
	assert.equal(modelBelongsToScope("claude-opus-5-5", "opus"), true);
	assert.equal(modelBelongsToScope("claude-opus-5-5", "OPUS"), true);
	assert.equal(modelBelongsToScope("claude-sonnet-5-5", "opus"), false);
	assert.equal(modelBelongsToScope(null, "opus"), false);
	assert.equal(modelBelongsToScope("default", "default"), false);
	assert.equal(modelBelongsToScope("opus", "  "), false);
	assert.deepEqual(applicableWindows(null, "opus"), []);
	assert.deepEqual(applicableWindows(unavailable("claude", "timeout"), "opus"), []);
});

// ---------------------------------------------------------------------------
// checkQuotaGate: reads through an injected reader

test("checkQuotaGate reads through the injected reader (with refresh) and evaluates", async () => {
	const calls: Array<{ runner: string; refresh?: boolean }> = [];
	const read = async (runner: QuotaRunner, options: { refresh?: boolean }) => {
		calls.push({ runner, refresh: options.refresh });
		return reading(runner, [win("five_hour", 91), win("weekly", 10)]);
	};
	const { gate: result, reading: used } = await checkQuotaGate({ runner: "claude", model: "opus", refresh: true, read, settings: SETTINGS, clock: () => NOW });
	assert.equal(result.decision, "wait");
	assert.equal(used?.runner, "claude");
	assert.deepEqual(calls, [{ runner: "claude", refresh: true }]);

	const plain = await checkQuotaGate({ runner: "codex", read, settings: SETTINGS, clock: () => NOW });
	assert.equal(plain.gate.decision, "wait");
	assert.deepEqual(calls[1], { runner: "codex", refresh: false });
});

test("checkQuotaGate never reads for a non-quota runner or a disabled gate", async () => {
	let reads = 0;
	const read = async (runner: QuotaRunner) => {
		reads++;
		return reading(runner, [win("five_hour", 99)]);
	};
	for (const runner of ["cursor", "free-code"]) {
		const { gate: result, reading: used } = await checkQuotaGate({ runner, model: null, read, settings: SETTINGS, clock: () => NOW });
		assert.equal(result.decision, "allow");
		assert.equal(used, null);
	}
	const off = await checkQuotaGate({ runner: "claude", read, settings: { enabled: false, thresholdPercent: 90 }, clock: () => NOW });
	assert.equal(off.gate.decision, "allow");
	assert.equal(reads, 0);
});

test("checkQuotaGate: an unavailable reading or a throwing reader is 'unknown'", async () => {
	const unavailableRead = async (runner: QuotaRunner) => unavailable(runner, "timeout");
	assert.equal((await checkQuotaGate({ runner: "claude", read: unavailableRead, settings: SETTINGS, clock: () => NOW })).gate.decision, "unknown");
	const throwing = async (): Promise<QuotaReading> => {
		throw new Error("boom");
	};
	const result = await checkQuotaGate({ runner: "codex", read: throwing, settings: SETTINGS, clock: () => NOW });
	assert.equal(result.gate.decision, "unknown");
	assert.equal(result.reading, null);
});

test("checkQuotaGate defaults to readQuota and the stored settings", async () => {
	// The default reader is quota.ts's readQuota (real providers are never asked
	// here: the gate is switched off, so nothing is read at all).
	assert.equal(typeof readQuota, "function");
	saveQuotaSettings({ enabled: false });
	try {
		const { gate: result, reading: used } = await checkQuotaGate({ runner: "claude", model: null });
		assert.equal(result.decision, "allow");
		assert.equal(used, null);
	} finally {
		saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	}
});

test("evaluateQuotaGate without settings uses the stored ones", () => {
	saveQuotaSettings({ thresholdPercent: 95 });
	try {
		const result = evaluateQuotaGate({ runner: "claude", reading: reading("claude", [win("five_hour", 93)]), now: NOW });
		assert.equal(result.thresholdPercent, 95);
		assert.equal(result.decision, "allow");
	} finally {
		saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	}
});

// ---------------------------------------------------------------------------
// Settings

test("settings default to enabled true, thresholdPercent 90 (exactly those two fields)", () => {
	open().prepare("DELETE FROM settings WHERE key = 'quota'").run();
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
});

test("settings round-trip, and a field left out keeps its stored value", () => {
	// saveQuotaSettings answers the whole K3 object; the global part is checked here.
	const global = (view: { enabled: boolean; thresholdPercent: number }) => ({ enabled: view.enabled, thresholdPercent: view.thresholdPercent });
	assert.deepEqual(global(saveQuotaSettings({ enabled: false, thresholdPercent: 80 })), { enabled: false, thresholdPercent: 80 });
	assert.deepEqual(getQuotaSettings(), { enabled: false, thresholdPercent: 80 });
	assert.deepEqual(global(saveQuotaSettings({ thresholdPercent: 1 })), { enabled: false, thresholdPercent: 1 });
	assert.deepEqual(global(saveQuotaSettings({ enabled: true })), { enabled: true, thresholdPercent: 1 });
	assert.deepEqual(global(saveQuotaSettings({ thresholdPercent: 100 })), { enabled: true, thresholdPercent: 100 });
	// Thresholds are integers since per-harness settings (K3): a fraction is refused and nothing changes.
	assert.throws(() => saveQuotaSettings({ thresholdPercent: 87.5 }), RangeError);
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 100 });
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
});

test("settings validation: thresholdPercent an integer from 1 to 100, enabled a boolean, at least one field", () => {
	for (const thresholdPercent of [0, 0.99, 87.5, 90.5, 100.01, 101, -5, "x", "90", null, true, Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
		assert.throws(() => parseQuotaSettingsUpdate({ thresholdPercent }), QuotaSettingsError, JSON.stringify(thresholdPercent));
	}
	for (const enabled of ["true", 1, 0, null, "yes"]) {
		assert.throws(() => parseQuotaSettingsUpdate({ enabled }), QuotaSettingsError, JSON.stringify(enabled));
	}
	assert.throws(() => parseQuotaSettingsUpdate({}), QuotaSettingsError);
	assert.throws(() => parseQuotaSettingsUpdate({ other: 1 }), QuotaSettingsError);
	// One bad field rejects the whole update.
	assert.throws(() => parseQuotaSettingsUpdate({ enabled: true, thresholdPercent: 0 }), QuotaSettingsError);
	const error = (() => {
		try {
			parseQuotaSettingsUpdate({ thresholdPercent: 101 });
		} catch (err) {
			return err as InstanceType<typeof QuotaSettingsError>;
		}
		return null;
	})();
	assert.equal(error?.code, "invalid_quota_settings");

	assert.deepEqual(parseQuotaSettingsUpdate({ thresholdPercent: 1 }), { thresholdPercent: 1 });
	assert.deepEqual(parseQuotaSettingsUpdate({ thresholdPercent: 100 }), { thresholdPercent: 100 });
	assert.deepEqual(parseQuotaSettingsUpdate({ enabled: false }), { enabled: false });
	assert.deepEqual(parseQuotaSettingsUpdate({ enabled: true, thresholdPercent: 80, ignored: "x" }), { enabled: true, thresholdPercent: 80 });

	// Storage refuses invalid values too, and writes nothing then.
	saveQuotaSettings({ enabled: true, thresholdPercent: 90 });
	assert.throws(() => saveQuotaSettings({ thresholdPercent: 0 }), RangeError);
	assert.throws(() => saveQuotaSettings({ enabled: "no" as unknown as boolean }), RangeError);
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
});

test("a malformed stored row reads as the defaults (protection never silently off)", () => {
	const write = (value: string) =>
		open()
			.prepare(
				`INSERT INTO settings (key, value, updated_at) VALUES ('quota', ?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
			)
			.run(value, new Date(NOW).toISOString());
	write("not json");
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	write(JSON.stringify({ enabled: "no", thresholdPercent: 500 }));
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
	write(JSON.stringify({ enabled: false, thresholdPercent: 0 }));
	assert.deepEqual(getQuotaSettings(), { enabled: false, thresholdPercent: 90 });
	open().prepare("DELETE FROM settings WHERE key = 'quota'").run();
	assert.deepEqual(getQuotaSettings(), { enabled: true, thresholdPercent: 90 });
});

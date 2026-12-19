#!/usr/bin/env node
/**
 * Usage protection M1 — QA script cases C1–C11 (workflow "Usage protection M1
 * 1/1 · target"): the hub's quota readings (GET /api/quota, /api/quota/:runner)
 * with simulated Claude and Codex providers, and one read-only live reading.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline,
 * which runs this script with these variables exported (all three required):
 *   QA_BASE_URL    the throwaway hub, e.g. http://127.0.0.1:8993
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken), $QA_HOME/target/config.json
 *   QA_HOME        /tmp/target-qa-<port> (the hub's TARGET_HOME is $QA_HOME/target)
 *   QA_TARGET_DIR  the Target repository (optional; recorded only)
 * By hand, after the stack is up:
 *   QA_BASE_URL=http://127.0.0.1:8993 QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json \
 *   QA_HOME=/tmp/target-qa-8993 node QA/usage-protection-m1/api-cases.mjs
 *
 * Safety: refuses to run (exit 2, before any request) when one of the three
 * variables is missing, when the hub is the live one (port 8893) or the live
 * broker's (8890), when the config is under the real ~/.target, when QA_HOME is
 * inside the real HOME, or when QA_HUB_CONFIG is not $QA_HOME/target/config.json
 * (the simulation file must land in the TARGET_HOME of the hub under test).
 * The admin token is read from that config and never reaches stdout or the
 * results file.
 *
 * Simulation: cases C1–C10 write `$QA_HOME/target/quota-simulation.json`
 * (format: docs/quota.md) with BOTH runners simulated, so no real account is
 * asked before C11, and with a shortened TTL (3 s), stale limit (6 s) and
 * timeout (1.5 s). Every change is followed by `?refresh=1`. The fake
 * credential strings it carries (QA-SECRET-…, qa-user@example.invalid,
 * QA-ACCOUNT-ID-…) must never appear in a response body or in the hub log
 * /tmp/target-serve/<hub port>.log (C10). C11 runs last, with no simulation
 * file: one read-only reading of the real local accounts, of which only
 * status, reason, window kinds, percentages, windowMinutes and resetsAt are
 * recorded.
 *
 * Cleanup: the simulation file is deleted once before the cases (a rerun
 * starts clean) and again in `finally`. Nothing else is created on the hub.
 *
 * Output: `PASS Cn <title>` or `FAIL Cn <title>: <reason>` per case, then
 * `QA SUMMARY planned=11 passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (method, path, status, short excerpts without secrets) go to
 * QA/usage-protection-m1/api-results.json next to this file.
 *
 * Plain Node >= 24, built-ins only.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");

// --------------------------------------------------------------------------------
// Guard: the throwaway stack, or nothing.

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

for (const name of ["QA_BASE_URL", "QA_HUB_CONFIG", "QA_HOME"]) {
	if (!process.env[name]) {
		refuse(`${name} is not set: run this through the target-qa-stack pipeline, or export QA_BASE_URL, QA_HUB_CONFIG and QA_HOME of the running QA stack (see the header)`);
	}
}

const BASE_URL = process.env.QA_BASE_URL.replace(/\/+$/, "");
let HUB_PORT = "";
{
	let url;
	try {
		url = new URL(BASE_URL);
	} catch {
		refuse(`QA_BASE_URL is not a URL (${JSON.stringify(BASE_URL)})`);
	}
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) {
		refuse(`QA_BASE_URL must be http://127.0.0.1:<port> (got ${BASE_URL})`);
	}
	if (url.port === "" || url.port === "8893") refuse("QA_BASE_URL must not be the live hub (port 8893)");
	if (url.port === "8890") refuse("QA_BASE_URL must not be the live broker (port 8890)");
	HUB_PORT = url.port;
}
const REAL_HOME = path.resolve(os.homedir());
const REAL_TARGET = path.join(REAL_HOME, ".target");
const QA_HOME = path.resolve(process.env.QA_HOME);
const HUB_CONFIG = path.resolve(process.env.QA_HUB_CONFIG);
const TARGET_DIR = process.env.QA_TARGET_DIR ? path.resolve(process.env.QA_TARGET_DIR) : null;
const QA_TARGET_HOME = path.join(QA_HOME, "target");
const SIM_FILE = path.join(QA_TARGET_HOME, "quota-simulation.json");
const HUB_LOG = `/tmp/target-serve/${HUB_PORT}.log`;
{
	const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
	if (inside(HUB_CONFIG, REAL_TARGET)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (QA_HOME === path.parse(QA_HOME).root) refuse("QA_HOME must not be the filesystem root");
	if (HUB_CONFIG !== path.join(QA_TARGET_HOME, "config.json")) {
		refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) must be $QA_HOME/target/config.json, the TARGET_HOME the simulation file is written to`);
	}
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
}

const ADMIN_TOKEN = (() => {
	try {
		const token = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8")).adminToken;
		if (typeof token !== "string" || token === "") refuse(`no adminToken in ${HUB_CONFIG} (has the QA hub started?)`);
		return token;
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
})();

// --------------------------------------------------------------------------------
// Fake credential material for the simulation. It must never come back in a
// response body or appear in the hub log (C10).

const RUN = crypto.randomBytes(4).toString("hex");
const FAKE = {
	accessToken: `QA-SECRET-${RUN}-access-token`,
	refreshToken: `QA-SECRET-${RUN}-refresh-token`,
	email: "qa-user@example.invalid",
	accountId: `QA-ACCOUNT-ID-${RUN}`,
};
/** Substrings no response body (C1–C10) or hub log line may contain. Simulated account ids are account ids too. */
const LEAK_MARKERS = ["QA-SECRET-", "qa-user@example.invalid", "QA-ACCOUNT-ID-", "QA-account-"];

// --------------------------------------------------------------------------------
// Secrets never leave this process: every text that is printed or written goes
// through `redact`.

function redact(text) {
	return String(text)
		.split(ADMIN_TOKEN)
		.join("[REDACTED]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]")
		.replace(/QA-SECRET-[A-Za-z0-9-]+/g, "[QA-SECRET]")
		.replace(/QA-ACCOUNT-ID-[A-Za-z0-9-]+/g, "[QA-ACCOUNT-ID]")
		.replace(/qa-user@example\.invalid/g, "[QA-EMAIL]");
}

// --------------------------------------------------------------------------------
// Small helpers.

const iso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

function excerpt(value, max = 300) {
	if (value === undefined || value === null) return value;
	const text = redact(typeof value === "string" ? value : JSON.stringify(value));
	return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

function newContext(id) {
	return { id, requests: [], excerpts: [], details: {} };
}

function note(ctx, label, value) {
	ctx.excerpts.push({ label, value: excerpt(value) });
}

/** Every response body of C1–C10, checked by C10. Kept in memory only. */
const responseBodies = [];
let collectBodies = true;

/**
 * One HTTP call to the QA hub, logged on the case context (method, path,
 * status, duration, a short excerpt; never the token). `auth: false` sends no
 * Authorization header; `summarize` replaces the excerpt (C11).
 */
async function api(ctx, method, urlPath, { auth = true, summarize } = {}) {
	const headers = { accept: "application/json" };
	if (auth) headers.authorization = `Bearer ${ADMIN_TOKEN}`;
	let status = 0;
	let json = null;
	let text = "";
	const started = Date.now();
	try {
		const res = await fetch(`${BASE_URL}${urlPath}`, { method, headers, signal: AbortSignal.timeout(30_000) });
		status = res.status;
		text = await res.text();
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = null;
		}
	} catch (err) {
		text = `transport error: ${String(err)}`;
	}
	const ms = Date.now() - started;
	if (collectBodies) responseBodies.push(text);
	if (ctx) {
		ctx.requests.push({
			method,
			path: urlPath,
			auth: auth ? "admin" : "none",
			status,
			ms,
			excerpt: summarize ? summarize(json, status) : excerpt(json ?? text, 240),
		});
	}
	return { status, json, text, ms };
}

function expectStatus(res, expected, what) {
	check(res.status === expected, `${what}: expected HTTP ${expected}, got ${res.status} ${excerpt(res.json ?? res.text, 300)}`);
	return res.json;
}

/** GET a reading of one runner (200 expected). */
async function reading(ctx, runner, { refresh = true } = {}) {
	const route = `/api/quota/${runner}${refresh ? "?refresh=1" : ""}`;
	const json = expectStatus(await api(ctx, "GET", route), 200, `GET ${route}`);
	check(json && json.runner === runner, `GET ${route}: not a ${runner} reading: ${excerpt(json, 200)}`);
	return json;
}

const summary = (r) => ({
	status: r.status,
	reason: r.reason,
	source: r.source,
	accountKey: r.accountKey,
	plan: r.plan,
	fetchedAt: r.fetchedAt,
	windows: r.windows.map((w) => [w.kind, w.scope, w.usedPercent, w.resetsAt, w.windowMinutes]),
});

// --------------------------------------------------------------------------------
// Q1 shape checks.

const READING_KEYS = ["runner", "accountKey", "plan", "status", "reason", "source", "fetchedAt", "ageSeconds", "windows"];
const WINDOW_KEYS = ["kind", "scope", "usedPercent", "resetsAt", "windowMinutes"];
const REASONS = ["not_logged_in", "token_expired", "unsupported_auth", "cli_missing", "timeout", "malformed", "http_error", "rate_limited", "provider_error"];
const isIso = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value);

function checkReadingShape(r, runner, what) {
	check(r !== null && typeof r === "object" && !Array.isArray(r), `${what}: not an object`);
	check(JSON.stringify(Object.keys(r)) === JSON.stringify(READING_KEYS), `${what}: fields ${JSON.stringify(Object.keys(r))}, expected ${JSON.stringify(READING_KEYS)}`);
	check(r.runner === runner, `${what}: runner ${r.runner}, expected ${runner}`);
	check(r.accountKey === null || (typeof r.accountKey === "string" && /^[0-9a-f]{16,}$/.test(r.accountKey)), `${what}: accountKey ${r.accountKey}`);
	check(r.plan === null || typeof r.plan === "string", `${what}: plan ${r.plan}`);
	check(["ok", "stale", "unavailable"].includes(r.status), `${what}: status ${r.status}`);
	check(r.status === "ok" ? r.reason === null : REASONS.includes(r.reason), `${what}: reason ${r.reason} with status ${r.status}`);
	check(["codex-app-server", "claude-oauth-usage", "simulated"].includes(r.source), `${what}: source ${r.source}`);
	check(r.fetchedAt === null || isIso(r.fetchedAt), `${what}: fetchedAt ${r.fetchedAt}`);
	check(r.ageSeconds === null || (typeof r.ageSeconds === "number" && r.ageSeconds >= 0), `${what}: ageSeconds ${r.ageSeconds}`);
	check(Array.isArray(r.windows), `${what}: windows is not an array`);
	for (const w of r.windows) {
		check(JSON.stringify(Object.keys(w)) === JSON.stringify(WINDOW_KEYS), `${what}: window fields ${JSON.stringify(Object.keys(w))}`);
		check(["five_hour", "weekly"].includes(w.kind), `${what}: window kind ${w.kind}`);
		check(w.scope === null || typeof w.scope === "string", `${what}: window scope ${w.scope}`);
		check(typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent), `${what}: usedPercent ${w.usedPercent}`);
		check(w.resetsAt === null || isIso(w.resetsAt), `${what}: resetsAt ${w.resetsAt}`);
		check(w.windowMinutes === null || typeof w.windowMinutes === "number", `${what}: windowMinutes ${w.windowMinutes}`);
	}
	if (r.status === "unavailable") check(r.windows.length === 0, `${what}: unavailable with windows`);
}

function checkUnavailable(r, reason, what) {
	check(r.status === "unavailable", `${what}: expected unavailable, got ${r.status} (${r.reason})`);
	check(r.reason === reason, `${what}: expected reason ${reason}, got ${r.reason}`);
	check(Array.isArray(r.windows) && r.windows.length === 0, `${what}: expected windows [], got ${excerpt(r.windows, 200)}`);
	check(r.fetchedAt === null && r.ageSeconds === null, `${what}: an unavailable reading has fetchedAt/ageSeconds ${r.fetchedAt}/${r.ageSeconds}`);
}

// --------------------------------------------------------------------------------
// The simulation file ($QA_HOME/target/quota-simulation.json).

/** Shortened timings while the file exists, so the run takes seconds. */
const SIM_TIMINGS = { ttlSeconds: 3, staleLimitSeconds: 6, timeoutMs: 1500 };
const TTL_MS = SIM_TIMINGS.ttlSeconds * 1000;
const STALE_MS = SIM_TIMINGS.staleLimitSeconds * 1000;
const TIMEOUT_MS = SIM_TIMINGS.timeoutMs;

const nowSeconds = () => Math.floor(Date.now() / 1000);
const isoFromSeconds = (seconds) => new Date(seconds * 1000).toISOString();
/** Claude's reset format: ISO with "+00:00" and whole seconds. */
const claudeTime = (seconds) => `${isoFromSeconds(seconds).slice(0, 19)}+00:00`;

/** A provider-shaped Codex `account/rateLimits/read` result (identifiers included, which the hub must drop). */
function codexAnswer({ fiveHour, weekly, plan = "plus" }) {
	const window = (w, minutes) => (w ? { usedPercent: w.pct, windowDurationMins: minutes, resetsAt: w.resetsAt } : null);
	const snapshot = {
		limitId: "codex",
		limitName: null,
		normalModelSlug: null,
		primary: window(fiveHour, 300),
		secondary: window(weekly, 10080),
		credits: { hasCredits: false, unlimited: false, balance: "0" },
		individualLimit: null,
		spendControlReached: false,
		planType: plan,
		rateLimitReachedType: null,
	};
	return {
		ordinaryUsageAllowed: true,
		rateLimits: snapshot,
		rateLimitsByLimitId: { codex: snapshot },
		rateLimitResetCredits: { availableCount: 0, credits: null },
		accountId: FAKE.accountId,
		rateLimitUpsell: null,
		qaEcho: { email: FAKE.email, accessToken: FAKE.accessToken },
	};
}

/** A provider-shaped Claude usage body: `limits[]` rows plus the older fields, as the live answer has. */
function claudeAnswer({ fiveHour, weekly, scoped }) {
	const legacy = (w) => (w ? { utilization: w.pct, utilization_precise: w.pct, resets_at: claudeTime(w.resetsAt) } : null);
	const row = (kind, group, w, extra = {}) => ({
		kind,
		group,
		percent: w.pct,
		percent_precise: w.pct,
		severity: "normal",
		resets_at: claudeTime(w.resetsAt),
		scope: null,
		is_active: false,
		...extra,
	});
	const limits = [];
	if (fiveHour) limits.push(row("session", "session", fiveHour));
	if (weekly) limits.push(row("weekly_all", "weekly", weekly));
	if (scoped) {
		limits.push(
			row("weekly_scoped", "weekly", scoped, {
				scope: { model: { id: null, display_name: scoped.model[0].toUpperCase() + scoped.model.slice(1) }, surface: null },
				scope_key: scoped.model,
			}),
		);
	}
	return {
		five_hour: legacy(fiveHour),
		seven_day: legacy(weekly),
		seven_day_opus: null,
		seven_day_sonnet: null,
		seven_day_oauth_apps: null,
		limits,
		extra_usage: { is_enabled: false, utilization: 0 },
		qaEcho: { email: FAKE.email, account_uuid: FAKE.accountId, token: FAKE.accessToken },
	};
}

/** A simulated runner entry with the fake credentials attached. */
const entry = (fields) => ({ credentials: { ...FAKE }, ...fields });

/**
 * A valid default for each runner, so a case that changes one runner never
 * lets the other reach a real account. Its times are fixed once, so the
 * default answer is identical in every write (C9 compares readings across
 * writes).
 */
const DEFAULT_T = nowSeconds();
function defaultClaude() {
	const t = DEFAULT_T;
	return entry({
		accountId: "QA-account-A",
		plan: "max",
		answer: claudeAnswer({ fiveHour: { pct: 12, resetsAt: t + 3 * 3600 }, weekly: { pct: 34, resetsAt: t + 4 * 86400 } }),
	});
}
function defaultCodex() {
	const t = DEFAULT_T;
	return entry({
		accountId: "QA-account-A",
		plan: "plus",
		answer: codexAnswer({ fiveHour: { pct: 21, resetsAt: t + 2 * 3600 }, weekly: { pct: 43, resetsAt: t + 5 * 86400 } }),
	});
}

/** The simulation file without its credentials and answers, for the results file. */
function describeSimulation(file) {
	const out = { ...SIM_TIMINGS };
	for (const runner of ["claude", "codex"]) {
		const e = file[runner];
		if (!e) continue;
		out[runner] = {
			accountId: e.accountId ?? null,
			failure: e.failure ?? null,
			httpStatus: e.httpStatus ?? null,
			delayMs: e.delayMs ?? 0,
			answer: e.answer ? "provider-shaped answer" : null,
		};
	}
	return out;
}

/** Writes the simulation file atomically (both runners always named; the other one keeps its default). */
function simulate(ctx, { claude, codex }) {
	const file = { ...SIM_TIMINGS, claude: claude ?? defaultClaude(), codex: codex ?? defaultCodex() };
	const tmp = `${SIM_FILE}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, SIM_FILE);
	if (ctx) {
		ctx.details.simulations ??= [];
		ctx.details.simulations.push(describeSimulation(file));
	}
	return file;
}

function removeSimulation() {
	try {
		fs.rmSync(SIM_FILE, { force: true });
		return !fs.existsSync(SIM_FILE);
	} catch {
		return false;
	}
}

// --------------------------------------------------------------------------------
// The hub log (/tmp/target-serve/<port>.log).

function hubLogLines() {
	try {
		return fs.readFileSync(HUB_LOG, "utf8").split("\n");
	} catch {
		return null;
	}
}

function quotaLogLinesFor(accountKey) {
	const lines = hubLogLines();
	if (!lines) return null;
	return lines.filter((line) => line.includes(`quota runner=`) && line.includes(`accountKey=${accountKey}`)).length;
}

// --------------------------------------------------------------------------------
// The cases.

const CASES = [
	[
		"C1",
		"Auth and shape",
		async (ctx) => {
			simulate(ctx, {});
			const noToken = await api(ctx, "GET", "/api/quota", { auth: false });
			check(noToken.status === 401, `GET /api/quota without a token: expected 401, got ${noToken.status}`);
			const noTokenOne = await api(ctx, "GET", "/api/quota/codex?refresh=1", { auth: false });
			check(noTokenOne.status === 401, `GET /api/quota/codex without a token: expected 401, got ${noTokenOne.status}`);

			const list = expectStatus(await api(ctx, "GET", "/api/quota?refresh=1"), 200, "GET /api/quota?refresh=1");
			check(JSON.stringify(Object.keys(list ?? {})) === '["readings"]', `GET /api/quota: body keys ${JSON.stringify(Object.keys(list ?? {}))}`);
			check(Array.isArray(list.readings) && list.readings.length === 2, `GET /api/quota: expected exactly two readings, got ${list.readings?.length}`);
			check(list.readings[0].runner === "claude" && list.readings[1].runner === "codex", `GET /api/quota: order ${list.readings.map((r) => r.runner)}`);
			checkReadingShape(list.readings[0], "claude", "readings[0]");
			checkReadingShape(list.readings[1], "codex", "readings[1]");
			check(list.readings.every((r) => r.status === "ok" && r.source === "simulated"), `GET /api/quota: expected two ok simulated readings, got ${excerpt(list.readings.map(summary))}`);

			const one = await reading(ctx, "codex", { refresh: false });
			checkReadingShape(one, "codex", "GET /api/quota/codex");
			ctx.details.readings = list.readings.map(summary);
		},
	],
	[
		"C2",
		"Codex valid",
		async (ctx) => {
			const t = nowSeconds();
			const fiveReset = t + 2 * 3600;
			const weekReset = t + 3 * 86400;
			simulate(ctx, { codex: entry({ accountId: "QA-account-A", plan: "plus", answer: codexAnswer({ fiveHour: { pct: 42, resetsAt: fiveReset }, weekly: { pct: 91, resetsAt: weekReset } }) }) });
			const r = await reading(ctx, "codex");
			checkReadingShape(r, "codex", "codex");
			check(r.status === "ok" && r.reason === null, `expected ok/null, got ${r.status}/${r.reason}`);
			check(r.source === "simulated", `expected source simulated, got ${r.source}`);
			const expected = [
				["five_hour", null, 42, isoFromSeconds(fiveReset), 300],
				["weekly", null, 91, isoFromSeconds(weekReset), 10080],
			];
			const got = r.windows.map((w) => [w.kind, w.scope, w.usedPercent, w.resetsAt, w.windowMinutes]);
			check(JSON.stringify(got) === JSON.stringify(expected), `windows ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
			const age = Date.now() - Date.parse(r.fetchedAt);
			check(age >= -2000 && age <= 10_000, `fetchedAt ${r.fetchedAt} is not within the last 10 s (${age} ms)`);
			check(typeof r.ageSeconds === "number" && r.ageSeconds >= 0 && r.ageSeconds <= 5, `ageSeconds ${r.ageSeconds}`);
			ctx.details.reading = summary(r);
		},
	],
	[
		"C3",
		"Claude valid with boundaries",
		async (ctx) => {
			const t = nowSeconds();
			const fiveReset = t + 4 * 3600;
			const weekReset = t + 6 * 86400;
			simulate(ctx, {
				claude: entry({
					accountId: "QA-account-A",
					plan: "max",
					answer: claudeAnswer({
						fiveHour: { pct: 90, resetsAt: fiveReset },
						weekly: { pct: 90.4, resetsAt: weekReset },
						scoped: { model: "opus", pct: 95, resetsAt: weekReset },
					}),
				}),
			});
			const r = await reading(ctx, "claude");
			checkReadingShape(r, "claude", "claude");
			check(r.status === "ok" && r.reason === null, `expected ok/null, got ${r.status}/${r.reason}`);
			check(r.plan === "max", `expected plan max, got ${r.plan}`);
			const expected = [
				["five_hour", null, 90, isoFromSeconds(fiveReset), 300],
				["weekly", null, 90.4, isoFromSeconds(weekReset), 10080],
				["weekly", "opus", 95, isoFromSeconds(weekReset), 10080],
			];
			const got = r.windows.map((w) => [w.kind, w.scope, w.usedPercent, w.resetsAt, w.windowMinutes]);
			check(JSON.stringify(got) === JSON.stringify(expected), `windows ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
			ctx.details.reading = summary(r);
		},
	],
	[
		"C4",
		"Malformed answers",
		async (ctx) => {
			const t = nowSeconds();
			const good = { pct: 10, resetsAt: t + 86400 };
			const variants = [
				[
					"claude non-numeric utilization",
					"claude",
					entry({ accountId: "QA-account-C4-claude-number", answer: { five_hour: { utilization: "ninety", resets_at: claudeTime(t + 3600) }, seven_day: { utilization: 10, resets_at: claudeTime(good.resetsAt) } } }),
				],
				[
					"claude missing reset",
					"claude",
					entry({ accountId: "QA-account-C4-claude-reset", answer: { five_hour: { utilization: 40 }, seven_day: { utilization: 10, resets_at: claudeTime(good.resetsAt) } } }),
				],
				["codex missing windows", "codex", entry({ accountId: "QA-account-C4-codex-windows", answer: codexAnswer({ fiveHour: null, weekly: null }) })],
			];
			ctx.details.readings = {};
			for (const [label, runner, simulated] of variants) {
				simulate(ctx, { [runner]: simulated });
				const r = await reading(ctx, runner);
				checkReadingShape(r, runner, label);
				checkUnavailable(r, "malformed", label);
				ctx.details.readings[label] = summary(r);
			}
		},
	],
	[
		"C5",
		"Timeout",
		async (ctx) => {
			simulate(ctx, { codex: entry({ accountId: "QA-account-C5", delayMs: TIMEOUT_MS + 4500, answer: codexAnswer({ fiveHour: { pct: 1, resetsAt: nowSeconds() + 3600 }, weekly: null }) }) });
			const started = Date.now();
			let codexDoneAt = 0;
			const codexPending = api(ctx, "GET", "/api/quota/codex?refresh=1").then((res) => {
				codexDoneAt = Date.now();
				return res;
			});
			await sleep(200);
			const claude = await api(ctx, "GET", "/api/quota/claude?refresh=1");
			const claudeDoneAt = Date.now();
			check(claude.status === 200 && claude.json?.status === "ok", `GET /api/quota/claude during the codex timeout: ${claude.status} ${excerpt(claude.json, 200)}`);
			check(codexDoneAt === 0 || claudeDoneAt <= codexDoneAt, "claude answered only after the codex call ended");
			const codex = await codexPending;
			const elapsed = codexDoneAt - started;
			expectStatus(codex, 200, "GET /api/quota/codex?refresh=1");
			checkReadingShape(codex.json, "codex", "codex");
			checkUnavailable(codex.json, "timeout", "codex");
			check(elapsed <= TIMEOUT_MS + 3000, `codex answered after ${elapsed} ms, more than timeout ${TIMEOUT_MS} ms + 3 s`);
			ctx.details.codexAnsweredAfterMs = elapsed;
			ctx.details.claudeAnsweredAfterMs = claudeDoneAt - started;
			ctx.details.reading = summary(codex.json);
		},
	],
	[
		"C6",
		"Not logged in, expired, 429 and 500",
		async (ctx) => {
			ctx.details.readings = {};
			simulate(ctx, { codex: entry({ failure: "not_logged_in" }) });
			const loggedOut = await reading(ctx, "codex");
			checkReadingShape(loggedOut, "codex", "codex not_logged_in");
			checkUnavailable(loggedOut, "not_logged_in", "codex not_logged_in");
			check(loggedOut.accountKey === null, `codex not_logged_in: accountKey ${loggedOut.accountKey}, expected null`);
			ctx.details.readings.codexNotLoggedIn = summary(loggedOut);

			simulate(ctx, { claude: entry({ accountId: "QA-account-C6-expired", failure: "token_expired" }) });
			const expired = await reading(ctx, "claude");
			checkReadingShape(expired, "claude", "claude token_expired");
			checkUnavailable(expired, "token_expired", "claude token_expired");
			ctx.details.readings.claudeTokenExpired = summary(expired);

			simulate(ctx, { claude: entry({ accountId: "QA-account-C6-429", httpStatus: 429 }) });
			const limited = await reading(ctx, "claude");
			checkReadingShape(limited, "claude", "claude HTTP 429");
			checkUnavailable(limited, "rate_limited", "claude HTTP 429");
			ctx.details.readings.claudeHttp429 = summary(limited);

			simulate(ctx, { codex: entry({ accountId: "QA-account-C6-500", httpStatus: 500 }) });
			const failed = await reading(ctx, "codex");
			checkReadingShape(failed, "codex", "codex HTTP 500");
			check(["http_error", "provider_error"].includes(failed.reason), `codex HTTP 500: reason ${failed.reason}, expected http_error or provider_error`);
			checkUnavailable(failed, failed.reason, "codex HTTP 500");
			ctx.details.readings.codexHttp500 = summary(failed);
		},
	],
	[
		"C7",
		"Stale, then unavailable",
		async (ctx) => {
			const t = nowSeconds();
			const answer = codexAnswer({ fiveHour: { pct: 55, resetsAt: t + 3600 }, weekly: { pct: 66, resetsAt: t + 2 * 86400 } });
			simulate(ctx, { codex: entry({ accountId: "QA-account-C7", answer }) });
			const good = await reading(ctx, "codex");
			check(good.status === "ok", `first reading: expected ok, got ${good.status}/${good.reason}`);

			simulate(ctx, { codex: entry({ accountId: "QA-account-C7", httpStatus: 500 }) });
			const stale = await reading(ctx, "codex");
			checkReadingShape(stale, "codex", "after the failure");
			check(stale.status === "stale", `after the failure: expected stale, got ${stale.status}/${stale.reason}`);
			check(["http_error", "provider_error"].includes(stale.reason), `stale reason ${stale.reason}`);
			check(JSON.stringify(stale.windows) === JSON.stringify(good.windows), "stale windows differ from the last good ones");
			check(stale.fetchedAt === good.fetchedAt && stale.accountKey === good.accountKey, "stale reading is not the last good one of the same account");

			const wait = Date.parse(good.fetchedAt) + STALE_MS + 1000 - Date.now();
			if (wait > 0) await sleep(wait);
			const gone = await reading(ctx, "codex");
			checkReadingShape(gone, "codex", "after the stale limit");
			checkUnavailable(gone, stale.reason, "after the stale limit");
			check(gone.accountKey === good.accountKey, "accountKey changed");
			ctx.details.readings = { good: summary(good), stale: summary(stale), afterStaleLimit: summary(gone) };
		},
	],
	[
		"C8",
		"Cache and dedupe",
		async (ctx) => {
			const answer = codexAnswer({ fiveHour: { pct: 33, resetsAt: nowSeconds() + 3600 }, weekly: { pct: 44, resetsAt: nowSeconds() + 86400 } });
			simulate(ctx, { codex: entry({ accountId: "QA-account-C8", delayMs: 800, answer }) });
			const burst = await Promise.all(Array.from({ length: 10 }, () => api(ctx, "GET", "/api/quota/codex?refresh=1")));
			check(burst.every((res) => res.status === 200 && res.json?.status === "ok"), `burst: ${excerpt(burst.map((res) => [res.status, res.json?.status]))}`);
			const fetched = new Set(burst.map((res) => res.json.fetchedAt));
			check(fetched.size === 1, `10 concurrent refreshes got ${fetched.size} different fetchedAt values`);
			const [fetchedAt] = fetched;
			const accountKey = burst[0].json.accountKey;
			const callsAfterBurst = quotaLogLinesFor(accountKey);
			check(callsAfterBurst !== null, `the hub log ${HUB_LOG} is not readable`);
			check(callsAfterBurst === 1, `the hub logged ${callsAfterBurst} provider calls for the burst, expected 1`);

			const cached = await reading(ctx, "codex", { refresh: false });
			check(cached.fetchedAt === fetchedAt, `plain GET within the TTL: fetchedAt ${cached.fetchedAt}, expected ${fetchedAt}`);
			check(quotaLogLinesFor(accountKey) === 1, "the plain GET within the TTL called the provider");

			await sleep(Math.max(0, Date.parse(fetchedAt) + TTL_MS + 1500 - Date.now()));
			const fresh = await reading(ctx, "codex", { refresh: false });
			check(fresh.status === "ok", `after the TTL: ${fresh.status}/${fresh.reason}`);
			check(fresh.fetchedAt !== fetchedAt && Date.parse(fresh.fetchedAt) > Date.parse(fetchedAt), `after the TTL: fetchedAt ${fresh.fetchedAt} is not newer than ${fetchedAt}`);
			check(quotaLogLinesFor(accountKey) === 2, "expected exactly one more provider call after the TTL");
			ctx.details.fetchedAt = { burst: fetchedAt, withinTtl: cached.fetchedAt, afterTtl: fresh.fetchedAt };
			ctx.details.providerCallsLogged = { afterBurst: callsAfterBurst, afterTtl: 2 };
		},
	],
	[
		"C9",
		"Account isolation",
		async (ctx) => {
			const t = nowSeconds();
			const accountA = () => entry({ accountId: "QA-account-A", answer: codexAnswer({ fiveHour: { pct: 30, resetsAt: t + 3600 }, weekly: { pct: 31, resetsAt: t + 86400 } }) });
			const accountB = () => entry({ accountId: "QA-account-B", answer: codexAnswer({ fiveHour: { pct: 70, resetsAt: t + 7200 }, weekly: { pct: 71, resetsAt: t + 2 * 86400 } }) });

			simulate(ctx, { codex: accountA() });
			const a = await reading(ctx, "codex");
			check(a.status === "ok" && a.windows[0]?.usedPercent === 30, `account A: ${excerpt(summary(a))}`);

			simulate(ctx, { codex: accountB() });
			const bAtOnce = await reading(ctx, "codex", { refresh: false });
			check(bAtOnce.accountKey !== a.accountKey, "switching to account B kept account A's accountKey");
			check(bAtOnce.status === "ok" && bAtOnce.windows[0]?.usedPercent === 70, `account B (plain GET while A is cached): ${excerpt(summary(bAtOnce))}`);
			const b = await reading(ctx, "codex");
			check(b.accountKey === bAtOnce.accountKey && b.windows[0]?.usedPercent === 70, `account B after refresh: ${excerpt(summary(b))}`);

			simulate(ctx, { codex: accountA() });
			const aAgain = await reading(ctx, "codex");
			check(aAgain.accountKey === a.accountKey && aAgain.windows[0]?.usedPercent === 30, `back to account A: ${excerpt(summary(aAgain))}`);

			// A Claude failure leaves Codex's reading unchanged.
			simulate(ctx, { codex: accountA(), claude: entry({ accountId: "QA-account-C9-claude", httpStatus: 429 }) });
			const claudeFailed = await reading(ctx, "claude");
			check(claudeFailed.status !== "ok" && claudeFailed.reason === "rate_limited", `claude failure: ${claudeFailed.status}/${claudeFailed.reason}`);
			const codexAfter = await reading(ctx, "codex", { refresh: false });
			check(
				codexAfter.status === "ok" && codexAfter.accountKey === a.accountKey && JSON.stringify(codexAfter.windows) === JSON.stringify(aAgain.windows),
				`codex changed after the claude failure: ${excerpt(summary(codexAfter))}`,
			);

			// And the reverse: a Codex failure leaves Claude's reading unchanged.
			simulate(ctx, { codex: accountA() });
			const claudeGood = await reading(ctx, "claude");
			check(claudeGood.status === "ok", `claude back to valid: ${claudeGood.status}/${claudeGood.reason}`);
			simulate(ctx, { codex: entry({ accountId: "QA-account-A", httpStatus: 500 }) });
			const codexFailed = await reading(ctx, "codex");
			check(codexFailed.status !== "ok" && ["http_error", "provider_error"].includes(codexFailed.reason), `codex failure: ${codexFailed.status}/${codexFailed.reason}`);
			const claudeAfter = await reading(ctx, "claude", { refresh: false });
			check(
				claudeAfter.status === "ok" && claudeAfter.accountKey === claudeGood.accountKey && JSON.stringify(claudeAfter.windows) === JSON.stringify(claudeGood.windows),
				`claude changed after the codex failure: ${excerpt(summary(claudeAfter))}`,
			);
			ctx.details.readings = {
				a: summary(a),
				bPlainGet: summary(bAtOnce),
				aAgain: summary(aAgain),
				claudeFailure: summary(claudeFailed),
				codexAfterClaudeFailure: summary(codexAfter),
				codexFailure: summary(codexFailed),
				claudeAfterCodexFailure: summary(claudeAfter),
			};
		},
	],
	[
		"C10",
		"No credential leak and unsupported runners",
		async (ctx) => {
			simulate(ctx, {});
			for (const runner of ["cursor", "copilot", "free-code", "nope"]) {
				const res = await api(ctx, "GET", `/api/quota/${runner}`);
				check(res.status === 404 && res.json?.error === "quota_unsupported_runner", `GET /api/quota/${runner}: ${res.status} ${excerpt(res.json ?? res.text, 120)}`);
			}
			const leakedBodies = responseBodies.filter((body) => LEAK_MARKERS.some((marker) => body.includes(marker)));
			check(responseBodies.length > 0, "no response bodies were collected");
			check(leakedBodies.length === 0, `${leakedBodies.length} response bodies contain a fake credential or account id`);
			const lines = hubLogLines();
			check(lines !== null, `the hub log ${HUB_LOG} is not readable`);
			const quotaLines = lines.filter((line) => line.includes("quota runner="));
			check(quotaLines.length > 0, `the hub log ${HUB_LOG} has no quota line: wrong log?`);
			const leakedLines = lines.filter((line) => LEAK_MARKERS.some((marker) => line.includes(marker)));
			check(leakedLines.length === 0, `${leakedLines.length} hub log lines contain a fake credential or account id`);
			ctx.details.checked = {
				responseBodies: responseBodies.length,
				hubLogLines: lines.length,
				quotaLogLines: quotaLines.length,
				markers: LEAK_MARKERS.map((m) => redact(m)),
				hubLog: HUB_LOG,
			};
			ctx.details.sampleQuotaLogLine = excerpt(quotaLines.at(-1) ?? null, 200);
		},
	],
	[
		"C11",
		"Live read-only reading (no simulation)",
		async (ctx) => {
			collectBodies = false;
			check(removeSimulation(), "the simulation file could not be removed");
			check(!fs.existsSync(SIM_FILE), "the simulation file is still there");
			const liveOnly = (json, status) => ({
				status,
				readings: Array.isArray(json?.readings)
					? json.readings.map((r) => ({
							runner: r.runner,
							status: r.status,
							reason: r.reason,
							windows: Array.isArray(r.windows)
								? r.windows.map((w) => ({ kind: w.kind, scoped: w.scope !== null, usedPercent: w.usedPercent, windowMinutes: w.windowMinutes, resetsAt: w.resetsAt }))
								: null,
						}))
					: null,
			});
			const res = await api(ctx, "GET", "/api/quota?refresh=1", { summarize: liveOnly });
			check(res.status < 500, `GET /api/quota?refresh=1 answered ${res.status}`);
			check(res.status === 200, `GET /api/quota?refresh=1 answered ${res.status}`);
			const credentialShapes = [/sk-ant-[A-Za-z0-9_-]{8,}/, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, /Bearer\s/, /\.credentials\.json|auth\.json/, /refresh_?token|access_?token/i];
			check(!credentialShapes.some((shape) => shape.test(res.text)), "the live answer contains something credential-shaped");
			check(Array.isArray(res.json?.readings) && res.json.readings.length === 2, "expected two readings");
			check(res.json.readings[0].runner === "claude" && res.json.readings[1].runner === "codex", "order is not claude, codex");
			const horizon = Date.now() + 8 * 86400_000;
			for (const r of res.json.readings) {
				checkReadingShape(r, r.runner, `live ${r.runner}`);
				check(r.source !== "simulated", `live ${r.runner}: source is still simulated`);
				if (r.status === "unavailable") {
					check(REASONS.includes(r.reason), `live ${r.runner}: unavailable with reason ${r.reason}`);
					continue;
				}
				// "ok", or "stale" (only when a rerun's earlier live reading of the same account just failed).
				for (const w of r.windows) {
					check(Number.isFinite(w.usedPercent) && w.usedPercent >= 0, `live ${r.runner}: usedPercent ${w.usedPercent}`);
					check(w.resetsAt === null || (isIso(w.resetsAt) && Date.parse(w.resetsAt) <= horizon), `live ${r.runner}: resetsAt ${w.resetsAt} is not a valid time within 8 days`);
					check(w.windowMinutes === null || w.windowMinutes === 300 || w.windowMinutes === 10080, `live ${r.runner}: windowMinutes ${w.windowMinutes}`);
				}
			}
			ctx.details.live = liveOnly(res.json, res.status);
		},
	],
];

// --------------------------------------------------------------------------------
// Runner.

const results = {};

async function runCase(id, title, fn) {
	const ctx = newContext(id);
	const t0 = Date.now();
	process.stderr.write(`… ${id} ${title}\n`);
	let pass = false;
	let reason = null;
	try {
		await fn(ctx);
		pass = true;
	} catch (err) {
		reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.stack ?? String(err)}`;
	}
	results[id] = {
		id,
		title,
		result: pass ? "pass" : "fail",
		reason: reason ? redact(reason) : null,
		durationMs: Date.now() - t0,
		requests: ctx.requests,
		excerpts: ctx.excerpts,
		details: ctx.details,
	};
	process.stderr.write(redact(`${pass ? "✔" : "✖"} ${id} (${Math.round((Date.now() - t0) / 1000)}s)${reason ? `: ${reason}` : ""}\n`));
}

function writeResults(extra = {}) {
	const ordered = CASES.map(([id, title]) => results[id] ?? { id, title, result: "fail", reason: "did not run", requests: [], excerpts: [], details: {} });
	const report = {
		generatedAt: iso(),
		hub: BASE_URL,
		hubLog: HUB_LOG,
		qaHome: QA_HOME,
		simulationFile: SIM_FILE,
		simulationTimings: SIM_TIMINGS,
		targetDir: TARGET_DIR,
		planned: ordered.length,
		passed: ordered.filter((r) => r.result === "pass").length,
		failed: ordered.filter((r) => r.result !== "pass").length,
		cases: ordered,
		...extra,
	};
	fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(report, null, 2))}\n`);
	return ordered;
}

async function main() {
	const t0 = Date.now();
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) })
		.then((r) => r.status)
		.catch(() => 0);
	if (health !== 200) process.stderr.write(`the QA hub at ${BASE_URL} does not answer /health (${health})\n`);
	let preclean = null;
	let cleanup = null;
	try {
		// A rerun starts clean: an interrupted earlier run may have left the file.
		preclean = { simulationFileRemoved: removeSimulation() };
		for (const [id, title, fn] of CASES) await runCase(id, title, fn);
	} finally {
		cleanup = { simulationFileRemoved: removeSimulation(), simulationFileLeft: fs.existsSync(SIM_FILE) };
	}
	const ordered = writeResults({ durationMs: Date.now() - t0, health, preclean, cleanup });
	for (const r of ordered) process.stdout.write(redact(r.result === "pass" ? `PASS ${r.id} ${r.title}\n` : `FAIL ${r.id} ${r.title}: ${r.reason}\n`));
	const passed = ordered.filter((r) => r.result === "pass").length;
	const failed = ordered.length - passed;
	process.stdout.write(`QA SUMMARY planned=${ordered.length} passed=${passed} failed=${failed}\n`);
	process.stdout.write(`details: ${RESULTS_FILE}\n`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
	try {
		removeSimulation();
	} catch {}
	try {
		writeResults({ fatal: redact(String(err?.stack ?? err)) });
	} catch {}
	process.stderr.write(redact(`fatal: ${String(err?.stack ?? err)}\n`));
	process.stdout.write(`QA SUMMARY planned=${CASES.length} passed=0 failed=${CASES.length}\n`);
	process.exit(1);
});

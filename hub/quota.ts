/**
 * Subscription quota readings for the runners that have plan limits: Claude,
 * Codex and GitHub Copilot. A reading tells, for the account a runner's runs
 * use on this machine, how much of each plan window (five-hour, weekly,
 * model-scoped weekly; for Copilot its monthly premium requests or AI credits)
 * is used, when it resets, when it was read and whether it can be trusted at
 * all. This is the plan's usage, NOT the context tokens of a session
 * (transcript.ts / usage.snapshot are a different thing).
 *
 * Layout:
 *  - `QuotaReading` is the one shape that leaves this module (contract row
 *    Q1): no credential, account id, email, path or raw provider output is
 *    ever part of it. `accountKey` is a hash of the runner and the account id.
 *  - One `QuotaProvider` per runner (Q2). `identify()` resolves who is logged
 *    in from local files (cheap, never the network); `fetchRaw()` asks the
 *    provider and returns its provider-shaped answer; `parse()` turns that
 *    answer into windows. The core validates what `parse()` returns.
 *  - The core (Q3): a per-account cache (TTL 60 s), one shared in-flight call
 *    per account (also with `refresh`), a 10 s timeout that aborts the call,
 *    and the last good reading of the SAME account returned as "stale" for up
 *    to 10 minutes after a failed refresh. Identity is resolved before the
 *    cache lookup, so a change of account never serves the previous one's
 *    reading. Different runners, and different accounts, never share entries,
 *    calls or errors.
 *  - Reason codes (Q4): every one of them means "unknown", never "limited".
 *    A confirmed limit is only a window's `usedPercent` in an "ok" or "stale"
 *    reading.
 *  - Simulation (Q5): `<TARGET_HOME>/quota-simulation.json`, read on every
 *    call, replaces the provider of each runner it names with a simulated one
 *    whose answer goes through the same parse, validation, identity, cache and
 *    timeout path (source "simulated"). Format: see `QuotaSimulationFile` and
 *    docs/quota.md. The hub never creates the file and no route can set it.
 *
 * Logging: one line per provider call, with at most runner, accountKey,
 * status, reason and duration. Nothing else from a provider (messages, raw
 * output, identity) reaches a log line or a reading.
 *
 * Providers: Codex reads `account/rateLimits/read` from a short-lived
 * `codex app-server` child (quota-codex.ts); Claude reads the OAuth usage
 * endpoint with Claude Code's local access token (quota-claude.ts); Copilot
 * reads `account.getQuota` from a short-lived `copilot --headless` child
 * (quota-copilot.ts).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { targetDir } from "./config.ts";
import { redactSecrets } from "./redact.ts";
import { claudeQuotaProvider } from "./quota-claude.ts";
import { codexQuotaProvider } from "./quota-codex.ts";
import { copilotQuotaProvider } from "./quota-copilot.ts";
import {
	QUOTA_REASONS,
	QuotaFailure,
	httpStatusReason,
	isQuotaEntitlement,
	isQuotaPlan,
	isQuotaReason,
	isQuotaScope,
	isoFromProviderTime,
	windowKindForMinutes,
	type QuotaEntitlement,
	type QuotaReason,
	type QuotaWindowKind,
} from "./quota-shared.ts";

// The reason codes, the failure class and the window helpers live in the
// leaf module quota-shared.ts (so the providers can use them without an import
// cycle); this module is their public entry.
export { QUOTA_REASONS, QuotaFailure, httpStatusReason, isQuotaPlan, isQuotaReason, isQuotaScope, isoFromProviderTime, windowKindForMinutes };
export type { QuotaEntitlement, QuotaReason, QuotaWindowKind };

// ---------------------------------------------------------------------------
// Contract types (Q1, Q2, Q4)

export const QUOTA_RUNNERS = ["claude", "codex", "copilot"] as const;
export type QuotaRunner = (typeof QUOTA_RUNNERS)[number];

export function isQuotaRunner(runner: string): runner is QuotaRunner {
	return (QUOTA_RUNNERS as readonly string[]).includes(runner);
}

export type QuotaStatus = "ok" | "stale" | "unavailable";
export type QuotaSource = "codex-app-server" | "claude-oauth-usage" | "copilot-account-quota" | "simulated";

export interface QuotaWindow {
	kind: QuotaWindowKind;
	/** null for the account-wide window; a model family (e.g. "opus") for a model-scoped one. */
	scope: string | null;
	/** Exactly as the provider reports it: no rounding, no clamping (above 100 is kept). */
	usedPercent: number;
	/**
	 * ISO 8601 UTC; null only when the provider gives none. As the provider
	 * gives it: Copilot's can be at or before `fetchedAt`, which is no renewal time.
	 */
	resetsAt: string | null;
	/** 300 for five hours, 10080 for a week, when known; null for Copilot's monthly windows. */
	windowMinutes: number | null;
}

export interface QuotaReading {
	runner: QuotaRunner;
	/** Opaque, stable per account: hex hash of the runner and the account id. null when nobody is logged in. */
	accountKey: string | null;
	/** Non-secret plan name ("max", "pro", "plus", …) when known, else null. */
	plan: string | null;
	status: QuotaStatus;
	/** null when status is "ok"; otherwise one of QUOTA_REASONS. */
	reason: QuotaReason | null;
	source: QuotaSource;
	/** ISO 8601 UTC time the provider answered for the windows shown; null when no windows are shown. */
	fetchedAt: string | null;
	/** Whole seconds since fetchedAt when the reading is returned; null with fetchedAt. */
	ageSeconds: number | null;
	/** Empty when status is "unavailable" or the entitlement is not "limited"; the last good windows when "stale". */
	windows: QuotaWindow[];
	/** Copilot readings only (absent for the other runners). "unknown" when status is "unavailable". */
	entitlement?: QuotaEntitlement;
}

// ---------------------------------------------------------------------------
// Provider interface

/** Who is logged in for a runner, resolved from local files only. */
export interface QuotaIdentity {
	/**
	 * The provider's account id. Hashed into `accountKey`; never returned or
	 * logged. null when nobody is logged in.
	 */
	accountId: string | null;
	/** Non-secret plan name read locally, when known. */
	plan?: string | null;
	/**
	 * Set when the provider cannot be asked for this login (not_logged_in,
	 * unsupported_auth, a locally expired token, …). The core then answers
	 * without a provider call: stale (last good reading of this account, within
	 * the stale limit) or unavailable.
	 */
	reason?: QuotaReason;
	/**
	 * Provider-private data `fetchRaw` needs (an access token, a home dir). The
	 * core never reads, logs or returns it.
	 */
	credential?: unknown;
}

/**
 * What `parse()` returns: the windows the provider reported, and a plan when
 * it gives one. Every QuotaWindow field must be present (null where the
 * contract allows it); the core rejects anything else as "malformed", and a
 * window whose `windowMinutes` does not match its kind (300 / 10080 / null for
 * the monthly kinds) too. Copilot also gives its `entitlement`: without windows
 * unless it is "limited".
 */
export interface ParsedQuota {
	windows: QuotaWindow[];
	plan?: string | null;
	entitlement?: QuotaEntitlement;
}

export interface ReadQuotaOptions {
	/** Bypass the cache. */
	refresh?: boolean;
	/**
	 * Copilot only: read the account of a launch in a Docker sandbox. It cannot
	 * use the host's login, so the hub hands it a token (copilot-token.ts) that
	 * may belong to another account. Claude and Codex mount the host's login into
	 * the container: for them this changes nothing.
	 */
	dockerToken?: boolean;
}

export interface QuotaProvider {
	runner: QuotaRunner;
	source: QuotaSource;
	/** Cheap local read of the logged-in account. Never a network call. May throw a QuotaFailure. */
	identify(options?: ReadQuotaOptions): QuotaIdentity | Promise<QuotaIdentity>;
	/**
	 * Asks the provider and returns its provider-shaped answer (unknown JSON).
	 * Fails with a QuotaFailure carrying a reason code. `signal` is aborted on
	 * timeout and also once the core is done with the call: release the child
	 * process or request on it.
	 */
	fetchRaw(identity: QuotaIdentity, signal: AbortSignal): Promise<unknown>;
	/** Pure: provider-shaped answer → windows. Throws QuotaFailure("malformed") on a bad shape. */
	parse(raw: unknown): ParsedQuota;
	/** Reason for an HTTP error status of this provider; `httpStatusReason` when absent. */
	httpStatusReason?(status: number): QuotaReason;
}

/** Each kind's window length; null for a calendar month, which has no fixed one. The order is the display order. */
const KIND_MINUTES: Record<QuotaWindowKind, number | null> = { five_hour: 300, weekly: 10080, premium_requests: null, ai_credits: null };
const KIND_ORDER = Object.keys(KIND_MINUTES);

// ---------------------------------------------------------------------------
// Timing (Q3) and the simulation file (Q5)

export const QUOTA_DEFAULTS = {
	/** A reading is served from the cache for this long. */
	ttlMs: 60_000,
	/** After a failed refresh, the last good reading is "stale" until it is this old. */
	staleLimitMs: 10 * 60_000,
	/** Each provider call is aborted after this long. */
	timeoutMs: 10_000,
} as const;

export interface QuotaTimings {
	ttlMs: number;
	staleLimitMs: number;
	timeoutMs: number;
}

export const QUOTA_SIMULATION_FILE = "quota-simulation.json";

/** Failures a simulated runner can answer with (besides `httpStatus`). */
export const QUOTA_SIMULATION_FAILURES = [
	"not_logged_in",
	"token_expired",
	"unsupported_auth",
	"cli_missing",
	"timeout",
	"malformed",
	"http_error",
	"rate_limited",
	"provider_error",
] as const satisfies readonly QuotaReason[];
export type QuotaSimulationFailure = (typeof QUOTA_SIMULATION_FAILURES)[number];

/**
 * One runner's entry in quota-simulation.json.
 *
 *  - accountId: the simulated account id (hashed into accountKey). Two values
 *    simulate two accounts. Absent → nobody logged in (not_logged_in).
 *  - plan: the plan name the local login would report.
 *  - answer: the provider-shaped answer, exactly what the real provider's
 *    `fetchRaw` returns (the Codex app-server result, the Claude usage body,
 *    Copilot's `{ quotaSnapshots, tokenBasedBilling? }`).
 *    It goes through that provider's `parse` and the core validation.
 *  - failure: answer with this reason instead. "not_logged_in" acts at the
 *    identity (accountKey null), "timeout" never answers (the core's timeout
 *    fires), "malformed" answers a payload that is not provider-shaped (it
 *    still goes through `parse`), the rest fail the call with that reason.
 *  - httpStatus: fail the call as an HTTP error with this status (400–599),
 *    mapped like the real provider maps it (429 → rate_limited, …).
 *  - delayMs: wait this long before answering or failing (0–120000).
 *  - credentials: fake credential strings (token, email, account id) carried
 *    as the identity's private `credential`. They must never reach a reading
 *    or a log line; the QA checks that.
 */
export interface QuotaSimulationEntry {
	accountId?: string;
	plan?: string | null;
	answer?: unknown;
	failure?: QuotaSimulationFailure | null;
	httpStatus?: number | null;
	delayMs?: number;
	credentials?: unknown;
}

/**
 * `<TARGET_HOME>/quota-simulation.json`. Every field is optional. The timing
 * overrides can only shorten the defaults and apply only while the file
 * exists. A runner the file does not name keeps its real provider. A file
 * that cannot be read or does not validate makes ALL runners simulated with
 * "provider_error" (never a silent fall-back to the real accounts).
 */
export interface QuotaSimulationFile {
	ttlSeconds?: number;
	staleLimitSeconds?: number;
	timeoutMs?: number;
	claude?: QuotaSimulationEntry;
	codex?: QuotaSimulationEntry;
	copilot?: QuotaSimulationEntry;
}

interface LoadedSimulation {
	timings: QuotaTimings;
	/** Per runner: its entry, "invalid" (answers provider_error), or absent (real provider). */
	runners: Partial<Record<QuotaRunner, QuotaSimulationEntry | "invalid">>;
}

const SIMULATION_MAX_BYTES = 256 * 1024;
const SIMULATION_MAX_DELAY_MS = 120_000;
const SIMULATION_MALFORMED_PAYLOAD = "QA-simulated-malformed-payload";

export function quotaSimulationPath(): string {
	return path.join(targetDir(), QUOTA_SIMULATION_FILE);
}

let warnedInvalidSimulation: number | null = null;

/** Reads the simulation file; null when it does not exist. Never throws. */
function loadSimulation(): LoadedSimulation | null {
	const file = quotaSimulationPath();
	let stat: fs.Stats | null = null;
	try {
		stat = fs.statSync(file);
	} catch (err) {
		// Only a file that is not there means "no simulation". Any other error
		// (permissions, I/O, a symlink loop) is an unusable file: the runners answer
		// provider_error and the real accounts are never asked instead.
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			warnedInvalidSimulation = null;
			return null;
		}
	}
	const invalid = (): LoadedSimulation => {
		const version = stat?.mtimeMs ?? -1;
		if (warnedInvalidSimulation !== version) {
			warnedInvalidSimulation = version;
			_quotaImpl.log(`quota simulation file is invalid; simulated runners answer provider_error`, "warning");
		}
		return { timings: { ...QUOTA_DEFAULTS }, runners: { claude: "invalid", codex: "invalid", copilot: "invalid" } };
	};
	if (!stat || !stat.isFile() || stat.size > SIMULATION_MAX_BYTES) return invalid();
	let data: unknown;
	try {
		data = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return invalid();
	}
	if (!isPlainObject(data)) return invalid();
	const timings: QuotaTimings = { ...QUOTA_DEFAULTS };
	const override = (value: unknown, scale: number, fallback: number, min: number): number | null => {
		if (value === undefined) return fallback;
		if (typeof value !== "number" || !Number.isFinite(value) || value * scale < min) return null;
		return Math.min(value * scale, fallback);
	};
	const ttl = override(data.ttlSeconds, 1000, QUOTA_DEFAULTS.ttlMs, 0);
	const stale = override(data.staleLimitSeconds, 1000, QUOTA_DEFAULTS.staleLimitMs, 0);
	const timeout = override(data.timeoutMs, 1, QUOTA_DEFAULTS.timeoutMs, 1);
	if (ttl === null || stale === null || timeout === null) return invalid();
	timings.ttlMs = ttl;
	timings.staleLimitMs = stale;
	timings.timeoutMs = timeout;
	const runners: LoadedSimulation["runners"] = {};
	for (const runner of QUOTA_RUNNERS) {
		if (data[runner] === undefined) continue;
		runners[runner] = validSimulationEntry(data[runner]) ?? "invalid";
	}
	return { timings, runners };
}

function validSimulationEntry(value: unknown): QuotaSimulationEntry | null {
	if (!isPlainObject(value)) return null;
	const entry: QuotaSimulationEntry = {};
	if (value.accountId !== undefined) {
		if (typeof value.accountId !== "string" || value.accountId === "" || value.accountId.length > 200) return null;
		entry.accountId = value.accountId;
	}
	if (value.plan !== undefined && value.plan !== null) {
		if (typeof value.plan !== "string") return null;
		entry.plan = value.plan;
	}
	if (value.failure !== undefined && value.failure !== null) {
		if (!(QUOTA_SIMULATION_FAILURES as readonly unknown[]).includes(value.failure)) return null;
		entry.failure = value.failure as QuotaSimulationFailure;
	}
	if (value.httpStatus !== undefined && value.httpStatus !== null) {
		if (typeof value.httpStatus !== "number" || !Number.isInteger(value.httpStatus) || value.httpStatus < 400 || value.httpStatus > 599) return null;
		entry.httpStatus = value.httpStatus;
	}
	if (value.delayMs !== undefined) {
		if (typeof value.delayMs !== "number" || !Number.isFinite(value.delayMs) || value.delayMs < 0 || value.delayMs > SIMULATION_MAX_DELAY_MS) return null;
		entry.delayMs = value.delayMs;
	}
	if (value.answer !== undefined) entry.answer = value.answer;
	if (value.credentials !== undefined) entry.credentials = value.credentials;
	return entry;
}

/** A provider that answers from a simulation entry through the real provider's parse. */
function simulatedProvider(real: QuotaProvider, entry: QuotaSimulationEntry | "invalid"): QuotaProvider {
	return {
		runner: real.runner,
		source: "simulated",
		identify(): QuotaIdentity {
			if (entry === "invalid") return { accountId: null, reason: "provider_error" };
			if (entry.failure === "not_logged_in" || entry.accountId === undefined) return { accountId: null, reason: "not_logged_in" };
			return { accountId: entry.accountId, plan: entry.plan ?? null, credential: entry.credentials };
		},
		async fetchRaw(_identity: QuotaIdentity, signal: AbortSignal): Promise<unknown> {
			if (entry === "invalid") throw new QuotaFailure("provider_error");
			await abortableDelay(entry.delayMs ?? 0, signal);
			if (entry.failure === "timeout") await untilAborted(signal);
			if (entry.httpStatus) {
				const status = entry.httpStatus;
				throw new QuotaFailure(real.httpStatusReason ? real.httpStatusReason(status) : httpStatusReason(status));
			}
			if (entry.failure === "malformed") return SIMULATION_MALFORMED_PAYLOAD;
			if (entry.failure) throw new QuotaFailure(entry.failure);
			return entry.answer;
		},
		parse: (raw) => real.parse(raw),
		httpStatusReason: real.httpStatusReason,
	};
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(new QuotaFailure("timeout"));
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new QuotaFailure("timeout"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function untilAborted(signal: AbortSignal): Promise<never> {
	return new Promise((_resolve, reject) => {
		if (signal.aborted) return reject(new QuotaFailure("timeout"));
		signal.addEventListener("abort", () => reject(new QuotaFailure("timeout")), { once: true });
	});
}

// ---------------------------------------------------------------------------
// Placeholder provider (not wired to any runner; tests use it)

function placeholderProvider(runner: QuotaRunner, source: QuotaSource): QuotaProvider {
	return {
		runner,
		source,
		identify: () => ({ accountId: null, reason: "provider_error" }),
		fetchRaw: () => Promise.reject(new QuotaFailure("provider_error")),
		parse: () => {
			throw new QuotaFailure("provider_error");
		},
	};
}

/** Exposed for tests: a provider that answers "unavailable" / "provider_error". */
export function placeholderQuotaProvider(runner: QuotaRunner): QuotaProvider {
	const sources: Record<QuotaRunner, QuotaSource> = { claude: "claude-oauth-usage", codex: "codex-app-server", copilot: "copilot-account-quota" };
	return placeholderProvider(runner, sources[runner]);
}

// ---------------------------------------------------------------------------
// Seams

type QuotaLogLevel = "info" | "warning";

/**
 * Same format and redaction as the daemon's log lines. The lines only ever
 * hold runner, accountKey, status, reason and duration; the redaction is a
 * second guard, not the first.
 */
function defaultLog(line: string, level: QuotaLogLevel): void {
	console.log(`${level === "warning" ? "[warn]" : "[info]"} ${redactSecrets(line)}`);
}

/**
 * Test seams. `providers` holds the real provider of each runner (tests swap
 * in fakes); `log` receives every log line; `reset()` forgets every cached
 * reading and in-flight call.
 */
export const _quotaImpl = {
	providers: {
		claude: claudeQuotaProvider,
		codex: codexQuotaProvider,
		copilot: copilotQuotaProvider,
	} as Record<QuotaRunner, QuotaProvider>,
	log: defaultLog as (line: string, level: QuotaLogLevel) => void,
	reset(): void {
		accounts.clear();
		warnedInvalidSimulation = null;
	},
};

// ---------------------------------------------------------------------------
// Core: identity, cache, dedupe, timeout, stale

type CallOutcome =
	| { ok: true; windows: QuotaWindow[]; plan: string | null; entitlement?: QuotaEntitlement; fetchedAtMs: number }
	| { ok: false; reason: QuotaReason };

interface GoodReading {
	windows: QuotaWindow[];
	plan: string | null;
	entitlement?: QuotaEntitlement;
	fetchedAtMs: number;
	source: QuotaSource;
}

interface AccountState {
	/** When the last provider call of this account ended; `reason` null when it succeeded. */
	last: { atMs: number; reason: QuotaReason | null } | null;
	/** The last successful answer of this account (what "ok" and "stale" show). */
	lastGood: GoodReading | null;
	inFlight: Promise<void> | null;
}

/** Keyed by runner, source and accountKey: runners, accounts and simulated vs real never share an entry. */
const accounts = new Map<string, AccountState>();

/** An entry this old (no call, no stale reading left to serve) is dropped when a new account shows up. */
const ACCOUNT_STATE_MAX_IDLE_MS = QUOTA_DEFAULTS.staleLimitMs + QUOTA_DEFAULTS.ttlMs;

function accountState(cacheKey: string): AccountState {
	let state = accounts.get(cacheKey);
	if (state) return state;
	const now = Date.now();
	for (const [key, other] of accounts) {
		if (!other.inFlight && (!other.last || now - other.last.atMs > ACCOUNT_STATE_MAX_IDLE_MS)) accounts.delete(key);
	}
	state = { last: null, lastGood: null, inFlight: null };
	accounts.set(cacheKey, state);
	return state;
}

/** Opaque per-account key: 32 hex chars of a SHA-256 over the runner and the account id. */
export function quotaAccountKey(runner: QuotaRunner, accountId: string): string {
	return crypto.createHash("sha256").update(`target-quota\u0000${runner}\u0000${accountId}`).digest("hex").slice(0, 32);
}

/**
 * The current quota reading of `runner`'s account on this machine. Served from
 * the per-account cache within the TTL unless `refresh`; concurrent calls for
 * one account share one provider call (also with `refresh`). Never throws for
 * provider problems: it answers "unavailable" or "stale" with a reason.
 */
export async function readQuota(runner: QuotaRunner, options: ReadQuotaOptions = {}): Promise<QuotaReading> {
	if (!isQuotaRunner(runner)) throw new TypeError("readQuota: unsupported runner");
	return readQuotaAttempt(runner, options, 1);
}

/** Copilot reads are made again at most once when the login changed during them (see below). */
const COPILOT_READ_ATTEMPTS = 2;

async function readQuotaAttempt(runner: QuotaRunner, options: ReadQuotaOptions, attempt: number): Promise<QuotaReading> {
	const real = _quotaImpl.providers[runner];
	try {
		const simulation = loadSimulation();
		const timings = simulation?.timings ?? { ...QUOTA_DEFAULTS };
		const simEntry = simulation?.runners[runner];
		const provider = simEntry === undefined ? real : simulatedProvider(real, simEntry);

		// Identity first: the cache is per account, so a change of login never
		// serves the previous account's entry.
		const identity = await resolveIdentity(provider, options);
		if (identity.accountId === null) {
			return unavailableReading(runner, provider.source, null, null, identity.reason ?? "not_logged_in");
		}
		const accountKey = quotaAccountKey(runner, identity.accountId);
		const cacheKey = `${runner}\u0000${provider.source}\u0000${accountKey}`;

		// A login the provider can't be asked for: no call and nothing cached,
		// only the last good reading of this account while it may be served stale.
		if (identity.reason) {
			const known = accounts.get(cacheKey) ?? { last: null, lastGood: null, inFlight: null };
			return failureReading(runner, provider.source, accountKey, identity, known, identity.reason, timings);
		}

		const state = accountState(cacheKey);
		const fresh = state.last !== null && Date.now() - state.last.atMs < timings.ttlMs;
		let asked = false;
		if (state.inFlight) {
			// Any read of this account while a provider call is in flight shares
			// that call (Q3), plain or refresh, even when the cache is still fresh.
			await state.inFlight;
			asked = true;
		} else if (!fresh || options.refresh) {
			const current = state;
			current.inFlight = callProvider(runner, provider, identity, accountKey, current, timings).finally(() => {
				current.inFlight = null;
			});
			await current.inFlight;
			asked = true;
		}
		// Copilot only: a Docker launch's token can be rotated while the provider is
		// asked (the hub hands the CLI a token it resolves again at each launch). A
		// reading made under the login that was current before the call is not about
		// the account a launch uses now: read again, for the login at the end of the
		// read, at most COPILOT_READ_ATTEMPTS times. Claude and Codex keep their reads.
		if (runner === "copilot" && asked && accountKeyOf(runner, await resolveIdentity(provider, options)) !== accountKey) {
			if (attempt < COPILOT_READ_ATTEMPTS) return readQuotaAttempt(runner, options, attempt + 1);
			return unavailableReading(runner, provider.source, null, null, "provider_error");
		}
		return readingFromState(runner, provider.source, accountKey, identity, state, timings);
	} catch {
		return unavailableReading(runner, real.source, null, null, "provider_error");
	}
}

/** The accountKey a reading made under this identity carries (null when nobody is logged in). */
function accountKeyOf(runner: QuotaRunner, identity: QuotaIdentity): string | null {
	return identity.accountId === null ? null : quotaAccountKey(runner, identity.accountId);
}

/**
 * The same reading as of now: `ageSeconds` recomputed from `fetchedAt`, and a
 * "stale" reading that has meanwhile reached the stale limit turned into
 * "unavailable" (same reason, no windows). For a caller that held a reading
 * while waiting for something else (GET /api/quota waits for every runner).
 */
export function ageQuotaReading(reading: QuotaReading): QuotaReading {
	if (reading.fetchedAt === null) return reading;
	const fetchedAtMs = Date.parse(reading.fetchedAt);
	if (!Number.isFinite(fetchedAtMs)) return reading;
	const age = Date.now() - fetchedAtMs;
	if (reading.status === "stale") {
		let staleLimitMs: number = QUOTA_DEFAULTS.staleLimitMs;
		try {
			staleLimitMs = loadSimulation()?.timings.staleLimitMs ?? staleLimitMs;
		} catch {
			// keep the default
		}
		if (age >= staleLimitMs) {
			return { ...reading, status: "unavailable", fetchedAt: null, ageSeconds: null, windows: [], ...entitlementField(reading.runner, "unknown") };
		}
	}
	return { ...reading, ageSeconds: Math.max(0, Math.floor(age / 1000)) };
}

async function resolveIdentity(provider: QuotaProvider, options: ReadQuotaOptions): Promise<QuotaIdentity> {
	try {
		const raw = await provider.identify(options);
		const accountId = typeof raw?.accountId === "string" && raw.accountId !== "" ? raw.accountId : null;
		const reason = raw?.reason === undefined ? undefined : isQuotaReason(raw.reason) ? raw.reason : "provider_error";
		return { accountId, plan: sanitizePlan(raw?.plan), reason, credential: raw?.credential };
	} catch (err) {
		return { accountId: null, reason: failureReason(err) };
	}
}

/** One provider call with the timeout; records its outcome in `state` and logs one line. */
async function callProvider(
	runner: QuotaRunner,
	provider: QuotaProvider,
	identity: QuotaIdentity,
	accountKey: string,
	state: AccountState,
	timings: QuotaTimings,
): Promise<void> {
	const started = Date.now();
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<CallOutcome>((resolve) => {
		timer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), timings.timeoutMs);
	});
	const work = (async (): Promise<CallOutcome> => {
		const raw = await provider.fetchRaw(identity, controller.signal);
		const fetchedAtMs = Date.now();
		const parsed = validateParsed(runner, provider.parse(raw));
		return { ok: true, ...parsed, fetchedAtMs };
	})().catch((err): CallOutcome => ({ ok: false, reason: failureReason(err) }));
	let outcome: CallOutcome;
	try {
		outcome = await Promise.race([work, timedOut]);
	} finally {
		clearTimeout(timer);
		// Timeout or not, the provider releases its child process / request now.
		controller.abort();
	}
	const ended = Date.now();
	if (outcome.ok) {
		state.lastGood = {
			windows: outcome.windows,
			plan: outcome.plan ?? identity.plan ?? null,
			entitlement: outcome.entitlement,
			fetchedAtMs: outcome.fetchedAtMs,
			source: provider.source,
		};
		state.last = { atMs: ended, reason: null };
	} else {
		state.last = { atMs: ended, reason: outcome.reason };
	}
	const reading = readingFromState(runner, provider.source, accountKey, identity, state, timings);
	_quotaImpl.log(
		`quota runner=${runner} accountKey=${accountKey} status=${reading.status} reason=${reading.reason ?? "-"} durationMs=${Math.max(0, ended - started)}`,
		reading.status === "ok" ? "info" : "warning",
	);
}

function failureReason(err: unknown): QuotaReason {
	return err instanceof QuotaFailure && isQuotaReason(err.reason) ? err.reason : "provider_error";
}

function readingFromState(
	runner: QuotaRunner,
	source: QuotaSource,
	accountKey: string,
	identity: QuotaIdentity,
	state: AccountState,
	timings: QuotaTimings,
): QuotaReading {
	if (state.last && state.last.reason === null && state.lastGood) {
		return goodReading(runner, accountKey, "ok", null, state.lastGood);
	}
	return failureReading(runner, source, accountKey, identity, state, state.last?.reason ?? "provider_error", timings);
}

/** After a failure: the last good reading of this account while younger than the stale limit, else unavailable. */
function failureReading(
	runner: QuotaRunner,
	source: QuotaSource,
	accountKey: string,
	identity: QuotaIdentity,
	state: AccountState,
	reason: QuotaReason,
	timings: QuotaTimings,
): QuotaReading {
	const good = state.lastGood;
	if (good && Date.now() - good.fetchedAtMs < timings.staleLimitMs) {
		return goodReading(runner, accountKey, "stale", reason, good);
	}
	return unavailableReading(runner, source, accountKey, identity.plan ?? null, reason);
}

/** The `entitlement` field of a Copilot reading; nothing for the other runners, whose readings do not have it. */
function entitlementField(runner: QuotaRunner, entitlement: QuotaEntitlement): { entitlement?: QuotaEntitlement } {
	return runner === "copilot" ? { entitlement } : {};
}

function goodReading(runner: QuotaRunner, accountKey: string, status: "ok" | "stale", reason: QuotaReason | null, good: GoodReading): QuotaReading {
	return {
		runner,
		accountKey,
		plan: good.plan,
		status,
		reason,
		source: good.source,
		fetchedAt: new Date(good.fetchedAtMs).toISOString(),
		ageSeconds: Math.max(0, Math.floor((Date.now() - good.fetchedAtMs) / 1000)),
		windows: good.windows.map((w) => ({ ...w })),
		...entitlementField(runner, good.entitlement ?? "unknown"),
	};
}

function unavailableReading(
	runner: QuotaRunner,
	source: QuotaSource,
	accountKey: string | null,
	plan: string | null,
	reason: QuotaReason,
): QuotaReading {
	return {
		runner,
		accountKey,
		plan,
		status: "unavailable",
		reason,
		source,
		fetchedAt: null,
		ageSeconds: null,
		windows: [],
		...entitlementField(runner, "unknown"),
	};
}

// ---------------------------------------------------------------------------
// Validation of what a provider's parse returns


/** A plan name that is safe to show (short, a name not an identifier: see isQuotaPlan), else null. */
function sanitizePlan(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const plan = value.trim();
	return isQuotaPlan(plan) ? plan : null;
}

/**
 * Checks a parse result and copies only the contract fields. Anything that
 * does not validate makes the whole answer "malformed": a window is never
 * invented, rounded or clamped.
 */
function validateParsed(runner: QuotaRunner, parsed: unknown): { windows: QuotaWindow[]; plan: string | null; entitlement?: QuotaEntitlement } {
	if (!isPlainObject(parsed) || !Array.isArray(parsed.windows)) throw new QuotaFailure("malformed");
	let entitlement: QuotaEntitlement | undefined;
	if (runner === "copilot") {
		if (!isQuotaEntitlement(parsed.entitlement)) throw new QuotaFailure("malformed");
		entitlement = parsed.entitlement;
	}
	if (entitlement === "unlimited" || entitlement === "unknown") {
		// The provider answered, and there is no usage to show: the entitlement says why.
		if (parsed.windows.length > 0) throw new QuotaFailure("malformed");
		return { windows: [], plan: sanitizePlan(parsed.plan), entitlement };
	}
	// A usage answer with no usable window is not a reading: it must not replace
	// the last good one (which may still be served stale).
	if (parsed.windows.length === 0) throw new QuotaFailure("malformed");
	const windows = parsed.windows.map(validateWindow);
	windows.sort(compareWindows);
	return { windows, plan: sanitizePlan(parsed.plan), entitlement };
}

function validateWindow(value: unknown): QuotaWindow {
	if (!isPlainObject(value)) throw new QuotaFailure("malformed");
	const { kind, scope, usedPercent, resetsAt, windowMinutes } = value;
	if (!isWindowKind(kind)) throw new QuotaFailure("malformed");
	if (scope !== null && !isQuotaScope(scope)) throw new QuotaFailure("malformed");
	if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) throw new QuotaFailure("malformed");
	let resets: string | null = null;
	if (resetsAt !== null) {
		const ms = typeof resetsAt === "string" ? Date.parse(resetsAt) : Number.NaN;
		if (!Number.isFinite(ms)) throw new QuotaFailure("malformed");
		resets = new Date(ms).toISOString();
	}
	if (windowMinutes !== null && (typeof windowMinutes !== "number" || windowMinutes !== KIND_MINUTES[kind])) throw new QuotaFailure("malformed");
	return { kind, scope, usedPercent, resetsAt: resets, windowMinutes };
}

function isWindowKind(value: unknown): value is QuotaWindowKind {
	return typeof value === "string" && KIND_ORDER.includes(value);
}

function compareWindows(a: QuotaWindow, b: QuotaWindow): number {
	if (a.kind !== b.kind) return KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
	if (a.scope === b.scope) return 0;
	if (a.scope === null) return -1;
	if (b.scope === null) return 1;
	return a.scope < b.scope ? -1 : 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

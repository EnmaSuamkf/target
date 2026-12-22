/**
 * What the agent-webhook-bridge broker behind a hook can do beyond the original
 * hook protocol (bridge contract row B3): its `GET /health` lists
 * `"capabilities": ["preflight", "failure_kind"]`. A broker whose answer has no
 * `capabilities` field (an older bridge), or that cannot be asked, has none.
 *
 * Why the hub must ask before it uses one: an older bridge does not know the
 * `preflightUrl` field and leaves it in the event body it renders into the
 * agent's prompt (`{{payload}}`), so sending it there would change the prompt and
 * hand the agent a URL carrying the run's callback token. With no capability the
 * hub sends exactly what it sent before (rule B3: "behave exactly as today").
 *
 * The answer is cached per broker origin (30 s; a failed probe only 5 s, so a
 * broker that comes back is seen soon), concurrent lookups share one request,
 * and a probe never takes more than 2 s. `brokerCapabilities` answers
 * synchronously from the cache (or when probing is switched off) and with a
 * promise otherwise, so a dispatch only waits when it has to.
 */

/** The pre-start check: `preflightUrl` in the event body, `notStarted` in the result (B1). */
export const CAPABILITY_PREFLIGHT = "preflight";
/** The structured `failure` of a usage-limit failure (B2). */
export const CAPABILITY_FAILURE_KIND = "failure_kind";

const PROBE_TIMEOUT_MS = 2_000;
const CACHE_TTL_MS = 30_000;
const FAILED_PROBE_TTL_MS = 5_000;

export type BrokerCapabilities = ReadonlySet<string>;

const NONE: BrokerCapabilities = new Set<string>();

/**
 * Test seam. `probe` asks one broker origin for its capabilities: the list, or
 * null when it could not be asked. `null` switches probing off for the whole
 * process: every broker reads as an older bridge with no capabilities,
 * synchronously (test-setup.ts does that, so no test that is not about the
 * bridge's capabilities sees a different event body or an extra request on its
 * fake broker). `now` is the clock of the cache.
 */
export const _brokerCapabilitiesImpl: {
	probe: ((origin: string) => Promise<string[] | null>) | null;
	now: () => number;
} = {
	probe: probeBrokerHealth,
	now: () => Date.now(),
};

interface CacheEntry {
	capabilities: BrokerCapabilities;
	expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<BrokerCapabilities>>();

/** Forgets every cached answer (tests; a broker known to have been replaced). */
export function clearBrokerCapabilitiesCache(): void {
	cache.clear();
	inFlight.clear();
}

/** `GET <origin>/health` → its `capabilities` (strings only), [] without the field, null when it could not be read. */
export async function probeBrokerHealth(origin: string): Promise<string[] | null> {
	try {
		const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "error" });
		if (!res.ok) return null;
		const body = (await res.json()) as unknown;
		if (typeof body !== "object" || body === null) return null;
		const list = (body as { capabilities?: unknown }).capabilities;
		return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return null;
	}
}

/** The broker origin of a hook URL (`http://127.0.0.1:8890/hook/x` → `http://127.0.0.1:8890`), or null. */
export function brokerOrigin(hookUrl: string): string | null {
	try {
		return new URL(hookUrl).origin;
	} catch {
		return null;
	}
}

/**
 * The capabilities of the broker that serves `hookUrl`: from the cache when it
 * is fresh (synchronously), else a promise of a fresh probe. Never throws or
 * rejects: a broker that cannot be asked has none.
 */
export function brokerCapabilities(hookUrl: string): BrokerCapabilities | Promise<BrokerCapabilities> {
	const probe = _brokerCapabilitiesImpl.probe;
	const origin = brokerOrigin(hookUrl);
	if (probe === null || origin === null) return NONE;
	const now = _brokerCapabilitiesImpl.now();
	const cached = cache.get(origin);
	if (cached && cached.expiresAt > now) return cached.capabilities;
	const running = inFlight.get(origin);
	if (running) return running;
	const lookup = probe(origin)
		.catch(() => null)
		.then((list) => {
			const capabilities: BrokerCapabilities = list === null ? NONE : new Set(list);
			cache.set(origin, {
				capabilities,
				expiresAt: _brokerCapabilitiesImpl.now() + (list === null ? FAILED_PROBE_TTL_MS : CACHE_TTL_MS),
			});
			return capabilities;
		})
		.finally(() => inFlight.delete(origin));
	inFlight.set(origin, lookup);
	return lookup;
}

/** Whether `brokerCapabilities` answered with a promise (a probe is being made). */
export function isPendingCapabilities(
	value: BrokerCapabilities | Promise<BrokerCapabilities>,
): value is Promise<BrokerCapabilities> {
	return value instanceof Promise;
}

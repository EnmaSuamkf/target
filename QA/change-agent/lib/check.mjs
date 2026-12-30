/**
 * The checks of the change-agent QA: a failed check ends its case with a message, waits poll a state (never a fixed
 * time), and every text a case prints or records is redacted of the tokens the run holds. Plain Node, built-ins only.
 */

export class CaseFailure extends Error {}

/** The tokens every printed text is redacted of: set once by the runner. */
export const SECRETS = { values: new Set() };

export function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

export function redact(text) {
	let out = String(text);
	for (const token of SECRETS.values) if (token) out = out.split(token).join("<redacted>");
	return out
		.replace(/token=[A-Za-z0-9._~-]+/g, "token=<redacted>")
		.replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
		.replace(/gh[opus]_[A-Za-z0-9]{8,}/g, "<redacted>");
}

export const short = (value, max = 300) => redact(typeof value === "string" ? value : JSON.stringify(value)).slice(0, max);

/** Fails the case unless `value` equals `expected` (compared as JSON). */
export function same(value, expected, what) {
	check(JSON.stringify(value) === JSON.stringify(expected), `${what}: expected ${short(expected)}, got ${short(value)}`);
}

/** Waits until `probe` is truthy (or the deadline passes); a probe that throws counts as not yet. */
export async function until(what, probe, timeoutMs = 60_000, step = 200) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		let value = null;
		try {
			value = await probe();
		} catch {
			value = null;
		}
		if (value) return value;
		if (Date.now() >= end) throw new CaseFailure(`timed out waiting: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, step));
	}
}

/** Waits a stated time, for a check that something does NOT happen within the ticks that could start it. */
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A quiet period that must show nothing: the probe runs repeatedly for `ms` and must stay falsy. Used for "never" checks,
 * which wait longer than the ticks and retry intervals that could start the thing (the caller passes that bound).
 */
export async function stays(what, probe, ms, step = 250) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const value = await probe();
		if (value) throw new CaseFailure(`${what} happened: ${short(value)}`);
		await wait(step);
	}
}

/** The result of one check of a case: name and whether it passed, with its message for the report. */
export function passed(name) {
	return { name, ok: true };
}

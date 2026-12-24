/**
 * Session and pipeline calls of the Target controls M2 QA. A pipeline is trusted only when a
 * signed-in session approves it (the admin token creates it as untrusted), so the cases that run
 * pipelines set the account of their hub and sign in. Plain Node, built-ins only.
 */

/** The account of a pair's hub (first run only) and a signed-in session cookie for it. */
export async function signIn(pair, password) {
	const setup = await pair.api("POST", "/api/auth/setup", { password });
	if (setup.status !== 200 && setup.status !== 409) throw new Error(`the account of pair ${pair.name}: HTTP ${setup.status}`);
	const res = await fetch(`${pair.hub}/api/auth/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password }),
		signal: AbortSignal.timeout(30_000),
	});
	const cookies = res.headers.getSetCookie?.() ?? [];
	const session = cookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_session") || c.includes("="));
	if (res.status !== 200 || !session) throw new Error(`sign in to pair ${pair.name}: HTTP ${res.status}`);
	return session;
}

/** An API call with the session cookie (for the calls only a signed-in session may make). */
export async function sessionCall(pair, cookie, method, urlPath, body) {
	const res = await fetch(`${pair.hub}${urlPath}`, {
		method,
		headers: { accept: "application/json", cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		signal: AbortSignal.timeout(30_000),
	});
	const text = await res.text();
	let json = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = { raw: text.slice(0, 200) };
	}
	return { status: res.status, json };
}

/**
 * A pipeline of this hub: created (untrusted) with the admin token, then approved by the session.
 * Returns its id, or throws with the reason.
 */
export async function trustedPipeline(pair, cookie, source) {
	const created = await pair.api("POST", "/api/pipelines", { source });
	if (created.status !== 200 && created.status !== 201) throw new Error(`create the pipeline: HTTP ${created.status} ${JSON.stringify(created.json).slice(0, 200)}`);
	const pipeline = created.json.pipeline ?? created.json;
	const id = pipeline.id;
	const hash = pipeline.sourceHash ?? pipeline.source_hash;
	if (!id || !hash) throw new Error(`the pipeline has no id or source hash: ${JSON.stringify(created.json).slice(0, 200)}`);
	const approved = await sessionCall(pair, cookie, "POST", `/api/pipelines/${id}/approve`, { sourceHash: hash });
	if (approved.status !== 200) throw new Error(`approve the pipeline: HTTP ${approved.status} ${JSON.stringify(approved.json).slice(0, 200)}`);
	return id;
}

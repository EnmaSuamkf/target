#!/usr/bin/env node
/**
 * Targets 3/4 — QA script cases C1–C7 (workflow "Targets 3/4 · target (Targets
 * reported to target-server, PR of target)"): the hub reports its Targets
 * through the activity report (`/ingest`) — `target.snapshot`, `target.log`,
 * `target.removed`, `target_id`/`milestone_id` on `workflow.updated` — and
 * `workflow.plan` goes out through the effective report config.
 *
 * Runs against the THROWAWAY stack started by the `target-qa-stack` pipeline
 * (hub + a real agent-webhook-bridge broker), which exports:
 *   QA_BASE_URL    throwaway hub (default http://127.0.0.1:8993)
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken)
 *   QA_HOME        /tmp/target-qa-<port> (target/, awb/, work/)
 *   QA_TARGET_DIR  the Target repository
 *
 * Safety: refuses to run (exit 2) when the hub is the live one (port 8893), when
 * the config is under the real ~/.target, when QA_HOME is inside the real HOME,
 * when the QA hub is device-linked (its events would go to a real server), or
 * when the capture port 127.0.0.1:8997 is taken. Everything it creates is named
 * `QA-…`; no workflow is ever started, so no agent runs. Tokens never reach the
 * output or the results file.
 *
 * The receiving end is a capture server of this script's own on
 * 127.0.0.1:8997 (a test fixture, never port 8990): `POST /ingest` keeps every
 * event in memory and answers `{ accepted: [ids], rejected: [] }` like
 * target-server (plain or gzip+base64 batches). The script points the QA hub's
 * report settings at it (`PUT /api/settings/report`: enabled, its URL, the token
 * `qa-sink-token`, intervalMs 2000, conversations off). The daemon reads the
 * flush interval at boot (30 s on a fresh hub), so every expected event is
 * waited for up to 90 s. Every tick sends a heartbeat, so each batch the sink
 * receives is one flush interval: "3 intervals" in C2 is 3 batches.
 *
 * Output: `PASS Cn <title>` or `FAIL Cn <title>: <reason>` per case, then
 * `QA SUMMARY planned=7 passed=<n> failed=<m>`; exit 0 only when failed=0.
 * Details (requests with method, path, status and short excerpts, and the
 * events each case matched) go to QA/targets-3/api-results.json next to this
 * file.
 *
 * Cleanup (in `finally`; QA data also once before the cases, so a rerun starts
 * clean): every Target and workflow named `QA-…` on the QA hub is deleted, the
 * QA hub's report settings are disabled again, and the capture server is
 * closed.
 *
 * Plain Node >= 24, built-ins only.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");

// --------------------------------------------------------------------------------
// Guard: the throwaway stack, or nothing.

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

const BASE_URL = (process.env.QA_BASE_URL || "http://127.0.0.1:8993").replace(/\/+$/, "");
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
	HUB_PORT = url.port;
}
const REAL_HOME = path.resolve(os.homedir());
const REAL_TARGET = path.join(REAL_HOME, ".target");
const QA_HOME = path.resolve(process.env.QA_HOME || `/tmp/target-qa-${HUB_PORT}`);
const HUB_CONFIG = path.resolve(process.env.QA_HUB_CONFIG || path.join(QA_HOME, "target", "config.json"));
const TARGET_DIR = path.resolve(process.env.QA_TARGET_DIR || path.join(SCRIPT_DIR, "..", ".."));
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
{
	if (inside(HUB_CONFIG, REAL_TARGET)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is under the real ~/.target`);
	if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) must not be inside the real HOME`);
	if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
	if (!fs.existsSync(path.join(TARGET_DIR, "hub", "target-report.ts"))) {
		refuse(`QA_TARGET_DIR (${TARGET_DIR}) is not the Target repository with hub/target-report.ts`);
	}
}

const ADMIN_TOKEN = (() => {
	try {
		const token = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8")).adminToken;
		if (typeof token !== "string" || token === "") refuse(`no adminToken in ${HUB_CONFIG}`);
		return token;
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
})();

const WORK_DIR = path.join(QA_HOME, "work", "targets-3");

/** The capture server: this script's own, loopback only, never 8990 (workflow 4/4's port). */
const SINK_HOST = "127.0.0.1";
const SINK_PORT = 8997;
const SINK_URL = `http://${SINK_HOST}:${SINK_PORT}/ingest`;
const SINK_TOKEN = "qa-sink-token";

/** What the QA hub's report settings are set to for the run. */
const REPORT_SETTINGS = { enabled: true, url: SINK_URL, token: SINK_TOKEN, intervalMs: 2000, includeConversations: "off" };

/** Every expected event is waited for this long (the daemon may flush every 30 s). */
const EVENT_WAIT_MS = 90_000;
const POLL_MS = 500;

/** Strings that must never reach the server (C1). */
const SECRET_INSTRUCTIONS = "QA-secret-instructions";
const SECRET_WORKDIR = "/tmp/QA-dir";

const SNAPSHOT_FIELDS = [
	"done_criteria",
	"goal",
	"milestones",
	"name",
	"planner_paused",
	"planner_workflow_id",
	"release_tag_pattern",
	"status",
	"target_id",
	"updated_at",
];
const MILESTONE_FIELDS = ["created_by", "milestone_id", "position", "release", "skipped", "status", "title", "workflow_ids"];
const LOG_FIELDS = ["created_at", "kind", "message", "milestone_id", "target_id"];

// --------------------------------------------------------------------------------
// Secrets never leave this process: every text that is printed or written goes
// through `redact`.

function redact(text) {
	return String(text)
		.split(ADMIN_TOKEN)
		.join("[REDACTED]")
		.split(SINK_TOKEN)
		.join("[REDACTED]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]")
		.replace(/([?&]token=)[A-Za-z0-9._~+/=-]+/g, "$1[REDACTED]");
}

// --------------------------------------------------------------------------------
// Small helpers.

const iso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sameKeys = (object, keys) => JSON.stringify(Object.keys(object ?? {}).sort()) === JSON.stringify([...keys].sort());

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
	ctx.excerpts.push({ label, value: excerpt(value, 900) });
}

/**
 * One HTTP call to the QA hub, logged on the case context (method, path, status,
 * a short excerpt; never the token). `log: false` keeps polling out of the log.
 */
async function api(ctx, method, urlPath, body, { auth = true, log = true, timeoutMs = 60_000 } = {}) {
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (auth) headers.authorization = `Bearer ${ADMIN_TOKEN}`;
	let status = 0;
	let json = null;
	let text = "";
	try {
		const res = await fetch(`${BASE_URL}${urlPath}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(timeoutMs),
		});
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
	if (log && ctx) {
		ctx.requests.push({ method, path: urlPath, status, excerpt: excerpt(json ?? text, 200) });
	}
	return { status, json, text };
}

function expectStatus(res, expected, what) {
	const list = Array.isArray(expected) ? expected : [expected];
	check(list.includes(res.status), `${what}: expected HTTP ${list.join("/")}, got ${res.status} ${excerpt(res.json ?? res.text, 300)}`);
	return res.json;
}

// --------------------------------------------------------------------------------
// The capture server (test fixture): POST /ingest like target-server.

const sink = {
	server: null,
	/** One entry per POST /ingest: when, how many events, whether the bearer was the QA one. */
	batches: [],
	/** Every event received, in arrival order: { seq, batch, receivedAt, kind, workflow_id, session_id, created_at, data, raw }. */
	events: [],
	/** Bodies the sink could not read. */
	errors: [],
};

function decodeEvents(body) {
	if (Array.isArray(body?.events)) return body.events;
	if (body?.events_encoding === "gzip+base64" && typeof body.events_encoded === "string") {
		const events = JSON.parse(gunzipSync(Buffer.from(body.events_encoded, "base64")).toString("utf8"));
		if (Array.isArray(events)) return events;
	}
	throw new Error("no events in the batch");
}

function startSink() {
	return new Promise((resolve, reject) => {
		const server = http.createServer((req, res) => {
			const answer = (status, payload) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(payload));
			};
			if (req.method !== "POST" || new URL(req.url ?? "/", SINK_URL).pathname !== "/ingest") {
				answer(404, { error: "not_found" });
				return;
			}
			const chunks = [];
			let size = 0;
			req.on("data", (chunk) => {
				size += chunk.length;
				if (size <= 50 * 1024 * 1024) chunks.push(chunk);
			});
			req.on("end", () => {
				let events;
				try {
					events = decodeEvents(JSON.parse(Buffer.concat(chunks).toString("utf8")));
				} catch (err) {
					sink.errors.push({ at: iso(), error: String(err) });
					answer(400, { error: "invalid_batch" });
					return;
				}
				const batch = sink.batches.length;
				const receivedAt = Date.now();
				sink.batches.push({
					at: new Date(receivedAt).toISOString(),
					events: events.length,
					authOk: req.headers.authorization === `Bearer ${SINK_TOKEN}`,
				});
				for (const event of events) {
					sink.events.push({
						seq: sink.events.length,
						batch,
						receivedAt,
						kind: event?.kind,
						workflow_id: event?.workflow_id ?? null,
						session_id: event?.session_id ?? null,
						created_at: event?.created_at ?? null,
						data: event?.data ?? null,
						raw: JSON.stringify(event),
					});
				}
				answer(200, { accepted: events.map((e) => e?.id).filter((id) => typeof id === "string"), rejected: [] });
			});
			req.on("error", () => answer(400, { error: "invalid_batch" }));
		});
		server.once("error", reject);
		server.listen(SINK_PORT, SINK_HOST, () => {
			sink.server = server;
			resolve();
		});
	});
}

function stopSink() {
	return new Promise((resolve) => {
		if (!sink.server) return resolve("not started");
		sink.server.closeAllConnections?.();
		sink.server.close(() => resolve("closed"));
		sink.server = null;
	});
}

/**
 * Waits up to `limitMs` for an event received at index `since` or later that
 * matches `predicate`; resolves to the LAST such event at the moment one is
 * seen (a later flush may carry a newer state of the same thing).
 */
async function waitEvent(what, predicate, { since = 0, limitMs = EVENT_WAIT_MS } = {}) {
	const end = Date.now() + limitMs;
	for (;;) {
		const found = sink.events.slice(since).filter(predicate);
		if (found.length > 0) return found[found.length - 1];
		if (Date.now() >= end) {
			const kinds = {};
			for (const e of sink.events.slice(since)) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
			throw new CaseFailure(
				`${what}: no such event within ${Math.round(limitMs / 1000)} s (received since: ${JSON.stringify(kinds)}; batches so far: ${sink.batches.length})`,
			);
		}
		await sleep(POLL_MS);
	}
}

/** Waits for `count` more batches (flush intervals), each within `EVENT_WAIT_MS`. */
async function waitBatches(what, count) {
	const start = sink.batches.length;
	for (let i = 1; i <= count; i++) {
		const end = Date.now() + EVENT_WAIT_MS;
		while (sink.batches.length < start + i) {
			if (Date.now() >= end) throw new CaseFailure(`${what}: flush ${i} of ${count} did not arrive within ${EVENT_WAIT_MS / 1000} s`);
			await sleep(POLL_MS);
		}
	}
	return sink.batches.slice(start, start + count).map((b) => b.at);
}

const snapshotsOf = (targetId, since = 0) =>
	sink.events.slice(since).filter((e) => e.kind === "target.snapshot" && e.data?.target_id === targetId);
const milestoneIn = (snapshot, milestoneId) => snapshot?.data?.milestones?.find((m) => m.milestone_id === milestoneId) ?? null;
const brief = (event) => ({ seq: event.seq, kind: event.kind, workflow_id: event.workflow_id, session_id: event.session_id, data: event.data });

/** Event excerpts never carry more than this many characters of one text field. */
function shortData(data) {
	return JSON.parse(
		JSON.stringify(data ?? null, (_key, value) => (typeof value === "string" && value.length > 120 ? `${value.slice(0, 60)}…[${value.length} chars]` : value)),
	);
}

function noteEvent(ctx, label, event) {
	note(ctx, label, { ...brief(event), data: shortData(event.data) });
}

// --------------------------------------------------------------------------------
// Shared state between the cases (each case checks what it needs).

const T = {
	targetId: null,
	m1: null,
	m2: null,
	w3: null,
	/** sink index right before QA-W3 was linked (C5 looks from here). */
	linkSince: null,
};

// --------------------------------------------------------------------------------
// Cases.

async function c1(ctx) {
	const created = expectStatus(
		await api(ctx, "POST", "/api/targets", {
			name: "QA-T3",
			status: "active",
			goal: "QA goal: the hub reports this Target to the server.",
			doneCriteria: "QA done: the sink received every event.",
			instructions: `${SECRET_INSTRUCTIONS}: these must never leave the hub.`,
			workdirs: [SECRET_WORKDIR],
			releaseTagPattern: "QA-t3-v0.N.0",
		}),
		201,
		"POST /api/targets QA-T3",
	);
	T.targetId = created?.target?.id;
	check(T.targetId, "POST /api/targets: no target id in the answer");
	const m1 = expectStatus(await api(ctx, "POST", `/api/targets/${T.targetId}/milestones`, { title: "QA-M1 first" }), 201, "add M1");
	const m2 = expectStatus(await api(ctx, "POST", `/api/targets/${T.targetId}/milestones`, { title: "QA-M2 second" }), 201, "add M2");
	T.m1 = m1?.milestone?.id;
	T.m2 = m2?.milestone?.id;
	check(T.m1 && T.m2, "the milestone routes answered no milestone ids");
	const detail = expectStatus(await api(ctx, "GET", `/api/targets/${T.targetId}`), 200, "GET QA-T3").target;

	const event = await waitEvent(
		"a target.snapshot of QA-T3 with its two milestones",
		(e) => e.kind === "target.snapshot" && e.data?.target_id === T.targetId && e.data?.milestones?.length === 2,
	);
	noteEvent(ctx, "target.snapshot", event);
	const s = event.data;
	check(event.workflow_id === null, `workflow_id is ${JSON.stringify(event.workflow_id)}, expected null`);
	check(event.session_id === null, `session_id is ${JSON.stringify(event.session_id)}, expected null`);
	check(sameKeys(s, SNAPSHOT_FIELDS), `snapshot fields are ${JSON.stringify(Object.keys(s).sort())}, expected exactly ${JSON.stringify(SNAPSHOT_FIELDS)}`);
	check(s.name === "QA-T3", `name ${JSON.stringify(s.name)}`);
	check(s.status === "active", `status ${JSON.stringify(s.status)}`);
	check(s.planner_paused === false, `planner_paused ${JSON.stringify(s.planner_paused)}`);
	check(s.goal === "QA goal: the hub reports this Target to the server.", `goal ${excerpt(s.goal)}`);
	check(s.done_criteria === "QA done: the sink received every event.", `done_criteria ${excerpt(s.done_criteria)}`);
	check(s.planner_workflow_id === null, `planner_workflow_id ${JSON.stringify(s.planner_workflow_id)}`);
	check(s.release_tag_pattern === "QA-t3-v0.N.0", `release_tag_pattern ${JSON.stringify(s.release_tag_pattern)}`);
	check(s.updated_at === detail.updatedAt, `updated_at ${s.updated_at} is not the Target's ${detail.updatedAt}`);
	for (const m of s.milestones) check(sameKeys(m, MILESTONE_FIELDS), `milestone fields are ${JSON.stringify(Object.keys(m).sort())}, expected exactly ${JSON.stringify(MILESTONE_FIELDS)}`);
	const expected = [
		{ milestone_id: T.m1, position: 1, title: "QA-M1 first", status: "planned", created_by: "operator", skipped: false, workflow_ids: [], release: null },
		{ milestone_id: T.m2, position: 2, title: "QA-M2 second", status: "planned", created_by: "operator", skipped: false, workflow_ids: [], release: null },
	];
	for (let i = 0; i < 2; i++) {
		const got = s.milestones[i];
		for (const [key, value] of Object.entries(expected[i])) {
			check(JSON.stringify(got[key]) === JSON.stringify(value), `milestone ${i + 1} ${key} is ${JSON.stringify(got[key])}, expected ${JSON.stringify(value)}`);
		}
	}
	const leaks = leakingEvents();
	ctx.details.leakCheck = { eventsScanned: sink.events.length, leaks: leaks.map((e) => `${e.seq} ${e.kind}`) };
	check(leaks.length === 0, `${leaks.length} received event(s) carry the instructions or a workdir: ${leaks.map((e) => e.kind).join(", ")}`);
}

/** Events that carry the Target's instructions or workdir anywhere. */
function leakingEvents() {
	return sink.events.filter((e) => e.raw.includes(SECRET_INSTRUCTIONS) || e.raw.includes(SECRET_WORKDIR));
}

async function c2(ctx) {
	check(T.targetId && T.m1, "QA-T3 was not created (C1 failed)");
	// 1. No change: no new snapshot for 3 flush intervals.
	const before = snapshotsOf(T.targetId).length;
	const flushes = await waitBatches("3 flush intervals without changes", 3);
	ctx.details.quietFlushes = flushes;
	const extra = snapshotsOf(T.targetId).slice(before);
	check(extra.length === 0, `${extra.length} new target.snapshot(s) of QA-T3 without any change during 3 flush intervals`);
	note(ctx, "no change", { flushesWaited: flushes.length, newSnapshots: 0 });

	// 2. A milestone renamed: a new snapshot with the new title.
	let since = sink.events.length;
	expectStatus(await api(ctx, "PATCH", `/api/targets/${T.targetId}/milestones/${T.m1}`, { title: "QA-M1 renamed" }), 200, "rename M1");
	const renamed = await waitEvent(
		"a target.snapshot with M1 renamed",
		(e) => e.kind === "target.snapshot" && e.data?.target_id === T.targetId && milestoneIn(e, T.m1)?.title === "QA-M1 renamed",
		{ since },
	);
	noteEvent(ctx, "snapshot after the rename", renamed);
	check(milestoneIn(renamed, T.m2)?.title === "QA-M2 second", "M2's title changed too");

	// 3. QA-W3 created (never started) and linked to M1: a new snapshot listing it.
	fs.mkdirSync(WORK_DIR, { recursive: true });
	const created = expectStatus(
		await api(ctx, "POST", "/api/workflows", { name: "QA-W3", runner: "claude", sandbox: "host", workdir: WORK_DIR }),
		[200, 201],
		"POST /api/workflows QA-W3",
	);
	T.w3 = created?.workflow?.id;
	check(T.w3, "POST /api/workflows QA-W3: no workflow id");
	expectStatus(
		await api(ctx, "POST", `/api/workflows/${T.w3}/steps`, {
			description: "QA-W3 step: never run (QA of the Targets report).",
			useSubagent: false,
			maxRetries: 0,
			recoverOnFailure: false,
		}),
		200,
		"add a step to QA-W3",
	);
	since = sink.events.length;
	T.linkSince = since;
	expectStatus(await api(ctx, "PUT", `/api/workflows/${T.w3}/milestone`, { milestoneId: T.m1 }), 200, "link QA-W3 to M1");
	const linked = await waitEvent(
		"a target.snapshot whose M1 lists QA-W3",
		(e) => e.kind === "target.snapshot" && e.data?.target_id === T.targetId && (milestoneIn(e, T.m1)?.workflow_ids ?? []).includes(T.w3),
		{ since },
	);
	noteEvent(ctx, "snapshot after the link", linked);
	const m1 = milestoneIn(linked, T.m1);
	check(JSON.stringify(m1.workflow_ids) === JSON.stringify([T.w3]), `M1 workflow_ids ${JSON.stringify(m1.workflow_ids)}`);
	check(m1.status === "ready", `M1 status ${m1.status}, expected ready (QA-W3 is a draft)`);
}

async function c3(ctx) {
	check(T.targetId && T.m1, "QA-T3 was not created (C1 failed)");
	// 1. A 700-character log entry: a target.log with a 500-character message.
	const message = `QA-log ${"abcdefghij".repeat(70)}`.slice(0, 700);
	check(message.length === 700, "the test message is not 700 characters");
	let since = sink.events.length;
	const posted = expectStatus(
		await api(ctx, "POST", `/api/targets/${T.targetId}/log`, { kind: "decision", message, milestoneId: T.m1 }),
		201,
		"POST log (700 characters)",
	);
	const entry = posted?.entry;
	check(entry?.createdAt, "POST log: no entry in the answer");
	const log = await waitEvent(
		"the target.log of the 700-character entry",
		(e) => e.kind === "target.log" && e.data?.target_id === T.targetId && e.data?.created_at === entry.createdAt && e.data?.kind === "decision",
		{ since },
	);
	noteEvent(ctx, "target.log", log);
	check(log.workflow_id === null, `workflow_id ${JSON.stringify(log.workflow_id)}, expected null`);
	check(sameKeys(log.data, LOG_FIELDS), `target.log fields are ${JSON.stringify(Object.keys(log.data).sort())}, expected exactly ${JSON.stringify(LOG_FIELDS)}`);
	check(log.data.milestone_id === T.m1, `milestone_id ${JSON.stringify(log.data.milestone_id)}`);
	check(log.data.message.length === 500, `message has ${log.data.message.length} characters, expected 500`);
	check(log.data.message.startsWith(message.slice(0, 499)), "the message is not the start of the entry");
	ctx.details.logMessageLength = log.data.message.length;

	// 2. An 800-character goal: the snapshot's goal has 600.
	const goal = `QA-goal ${"0123456789".repeat(80)}`.slice(0, 800);
	since = sink.events.length;
	expectStatus(await api(ctx, "PATCH", `/api/targets/${T.targetId}`, { goal }), 200, "PATCH goal (800 characters)");
	const snapshot = await waitEvent(
		"a target.snapshot with the 800-character goal",
		(e) => e.kind === "target.snapshot" && e.data?.target_id === T.targetId && String(e.data?.goal ?? "").startsWith(goal.slice(0, 100)),
		{ since },
	);
	noteEvent(ctx, "snapshot with the long goal", snapshot);
	check(snapshot.data.goal.length === 600, `goal has ${snapshot.data.goal.length} characters, expected 600`);
	check(snapshot.data.goal.startsWith(goal.slice(0, 599)), "the goal is not the start of the one set");
	ctx.details.goalLength = snapshot.data.goal.length;
}

async function c4(ctx) {
	const created = expectStatus(await api(ctx, "POST", "/api/targets", { name: "QA-T3-del", status: "draft" }), 201, "POST /api/targets QA-T3-del");
	const id = created?.target?.id;
	check(id, "POST /api/targets QA-T3-del: no id");
	const snapshot = await waitEvent("a target.snapshot of QA-T3-del", (e) => e.kind === "target.snapshot" && e.data?.target_id === id);
	noteEvent(ctx, "snapshot before the delete", snapshot);
	const since = sink.events.length;
	expectStatus(await api(ctx, "DELETE", `/api/targets/${id}`), 200, "DELETE QA-T3-del");
	const removed = await waitEvent("the target.removed of QA-T3-del", (e) => e.kind === "target.removed" && e.data?.target_id === id, { since });
	noteEvent(ctx, "target.removed", removed);
	check(removed.workflow_id === null && removed.session_id === null, "target.removed has a workflow_id or session_id");
	check(JSON.stringify(removed.data) === JSON.stringify({ target_id: id }), `target.removed data ${JSON.stringify(removed.data)}`);
	// The deleted Target is never snapshotted again.
	await waitBatches("one more flush after the delete", 1);
	const after = snapshotsOf(id, removed.seq + 1);
	check(after.length === 0, `${after.length} target.snapshot(s) of the deleted Target after its target.removed`);
}

async function c5(ctx) {
	check(T.w3 && T.linkSince !== null, "QA-W3 was not created and linked (C2 failed)");
	const linked = await waitEvent(
		"a workflow.updated of QA-W3 with its Target and milestone",
		(e) => e.kind === "workflow.updated" && e.workflow_id === T.w3 && e.data?.target_id === T.targetId && e.data?.milestone_id === T.m1,
		{ since: T.linkSince },
	);
	noteEvent(ctx, "workflow.updated after the link", linked);
	check(linked.data.name === "QA-W3", `name ${JSON.stringify(linked.data.name)}`);

	const since = sink.events.length;
	expectStatus(await api(ctx, "PUT", `/api/workflows/${T.w3}/milestone`, { milestoneId: null }), 200, "unlink QA-W3");
	const unlinked = await waitEvent(
		"a new workflow.updated of QA-W3 with target_id and milestone_id null",
		(e) => e.kind === "workflow.updated" && e.workflow_id === T.w3 && e.data?.target_id === null && e.data?.milestone_id === null,
		{ since },
	);
	noteEvent(ctx, "workflow.updated after the unlink", unlinked);
	check("target_id" in unlinked.data && "milestone_id" in unlinked.data, "the fields are missing instead of null");
}

async function c6(ctx) {
	check(T.w3, "QA-W3 was not created (C2 failed)");
	const plan = await waitEvent(
		"a workflow.plan of QA-W3",
		(e) => e.kind === "workflow.plan" && e.workflow_id === T.w3 && Array.isArray(e.data?.steps) && e.data.steps.length >= 1,
	);
	noteEvent(ctx, "workflow.plan", plan);
	check(plan.data.name === "QA-W3", `name ${JSON.stringify(plan.data.name)}`);
	// The device-linked half is a unit test (run in the test step): it must exist.
	const testFile = path.join(TARGET_DIR, "hub", "report-plan-config.test.ts");
	check(fs.existsSync(testFile), `${testFile} does not exist`);
	const source = fs.readFileSync(testFile, "utf8");
	check(source.includes("device-linked hub without a legacy URL"), "the unit test for a device-linked hub without a legacy URL is not in it");
	const workflowTs = fs.readFileSync(path.join(TARGET_DIR, "hub", "workflow.ts"), "utf8");
	const reportPlan = workflowTs.slice(workflowTs.indexOf("function reportPlan("), workflowTs.indexOf("function reportPlan(") + 200);
	check(reportPlan.includes("loadEffectiveReportConfig()"), "reportPlan does not decide with loadEffectiveReportConfig()");
	ctx.details.unitTest = "hub/report-plan-config.test.ts: device-linked hub without a legacy URL: workflow.plan goes out through the link";
}

async function c7(ctx) {
	check(T.targetId && T.m1, "QA-T3 was not created (C1 failed)");
	const since = sink.events.length;
	const posted = expectStatus(
		await api(ctx, "POST", `/api/targets/${T.targetId}/releases`, { milestoneId: T.m1, version: "v0.1.0", tag: "QA-tag" }),
		201,
		"POST release v0.1.0 for M1",
	);
	const release = posted?.release;
	check(release?.createdAt, "POST release: no release in the answer");
	const snapshot = await waitEvent(
		"a target.snapshot whose M1 has the release",
		(e) => e.kind === "target.snapshot" && e.data?.target_id === T.targetId && milestoneIn(e, T.m1)?.release?.version === "v0.1.0",
		{ since },
	);
	noteEvent(ctx, "snapshot with the release", snapshot);
	const got = milestoneIn(snapshot, T.m1).release;
	const expected = { version: "v0.1.0", tag: "QA-tag", created_at: release.createdAt };
	check(JSON.stringify(got) === JSON.stringify(expected), `M1 release ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
	check(milestoneIn(snapshot, T.m2)?.release === null, "M2 got a release too");
	// The release also writes a `release` log entry, which goes out as a target.log.
	const log = await waitEvent(
		"the target.log of the release",
		(e) => e.kind === "target.log" && e.data?.target_id === T.targetId && e.data?.kind === "release",
		{ since },
	);
	noteEvent(ctx, "target.log of the release", log);
}

const CASES = [
	["C1", "Snapshot on create: exact fields, milestones in order, no instructions or workdirs", c1],
	["C2", "Dedup and change: nothing for 3 flushes, then a snapshot per rename and per link", c2],
	["C3", "Log and truncation: target.log message cut to 500, goal cut to 600", c3],
	["C4", "Removed: DELETE /api/targets/:id sends target.removed", c4],
	["C5", "workflow.updated carries target_id and milestone_id, null after unlinking", c5],
	["C6", "workflow.plan reaches the sink through the effective config", c6],
	["C7", "Release in the snapshot: M1 release { version, tag, created_at }", c7],
];

// --------------------------------------------------------------------------------
// Runner, results and cleanup.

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

function sinkSummary() {
	const kinds = {};
	for (const e of sink.events) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
	return {
		url: SINK_URL,
		batches: sink.batches.length,
		batchesWithQaBearer: sink.batches.filter((b) => b.authOk).length,
		firstBatchAt: sink.batches[0]?.at ?? null,
		lastBatchAt: sink.batches.at(-1)?.at ?? null,
		events: sink.events.length,
		kinds,
		unreadableBodies: sink.errors.length,
	};
}

function writeResults(extra = {}) {
	const ordered = CASES.map(([id, title]) => results[id] ?? { id, title, result: "fail", reason: "did not run", requests: [], excerpts: [], details: {} });
	const summary = {
		generatedAt: iso(),
		hub: BASE_URL,
		qaHome: QA_HOME,
		targetDir: TARGET_DIR,
		planned: ordered.length,
		passed: ordered.filter((r) => r.result === "pass").length,
		failed: ordered.filter((r) => r.result !== "pass").length,
		cases: ordered,
		sink: sinkSummary(),
		...extra,
	};
	fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
	fs.writeFileSync(RESULTS_FILE, `${redact(JSON.stringify(summary, null, 2))}\n`);
	return ordered;
}

/** Deletes every QA- Target and then every QA- workflow on the QA hub (none of them ever runs). */
async function removeQaData(ctx) {
	const report = { targetsDeleted: [], workflowsDeleted: [], errors: [] };
	const targets = await api(ctx, "GET", "/api/targets?archived=include");
	for (const target of targets.json?.targets ?? []) {
		if (!String(target.name).startsWith("QA-")) continue;
		const res = await api(ctx, "DELETE", `/api/targets/${target.id}`);
		if (res.status === 200) report.targetsDeleted.push(target.name);
		else report.errors.push(`DELETE target ${target.name} → ${res.status}`);
	}
	const workflows = await api(ctx, "GET", "/api/workflows?archived=include");
	for (const workflow of workflows.json?.workflows ?? []) {
		if (!String(workflow.name).startsWith("QA-")) continue;
		const res = await api(ctx, "DELETE", `/api/workflows/${workflow.id}`);
		if (res.status === 200) report.workflowsDeleted.push(workflow.name);
		else report.errors.push(`DELETE workflow ${workflow.name} → ${res.status}`);
	}
	return report;
}

/** Points the QA hub's reporting at the sink. Returns the settings as they were (public view, no token). */
async function setReportSettings(ctx) {
	const before = expectStatus(await api(ctx, "GET", "/api/settings/report"), 200, "GET /api/settings/report").settings;
	expectStatus(await api(ctx, "PUT", "/api/settings/report", REPORT_SETTINGS), 200, "PUT /api/settings/report (enable, the sink)");
	const after = expectStatus(await api(ctx, "GET", "/api/settings/report"), 200, "GET /api/settings/report").settings;
	check(after?.enabled === true && after?.url === SINK_URL, `the report settings did not take: ${excerpt(after)}`);
	return { before, after };
}

/** Turns the QA hub's reporting off again. */
async function disableReportSettings(ctx, before) {
	const body = {
		enabled: false,
		url: "",
		intervalMs: typeof before?.intervalMs === "number" ? before.intervalMs : 30_000,
		includeConversations: before?.includeConversations ?? "off",
	};
	const put = await api(ctx, "PUT", "/api/settings/report", body);
	const after = (await api(ctx, "GET", "/api/settings/report")).json?.settings ?? null;
	return { status: put.status, enabled: after?.enabled ?? null, url: after?.url ?? null, disabled: put.status === 200 && after?.enabled === false };
}

async function cleanup(settingsBefore, settingsTouched) {
	const ctx = newContext("cleanup");
	const out = {};
	try {
		out.data = await removeQaData(ctx);
		out.targetsLeft = ((await api(ctx, "GET", "/api/targets?archived=include")).json?.targets ?? [])
			.filter((t) => String(t.name).startsWith("QA-"))
			.map((t) => t.name);
		out.workflowsLeft = ((await api(ctx, "GET", "/api/workflows?archived=include")).json?.workflows ?? [])
			.filter((w) => String(w.name).startsWith("QA-"))
			.map((w) => w.name);
	} catch (err) {
		out.dataError = redact(String(err));
	}
	try {
		out.reportSettings = settingsTouched ? await disableReportSettings(ctx, settingsBefore) : "not touched";
	} catch (err) {
		out.reportSettingsError = redact(String(err));
	}
	out.sink = await stopSink();
	out.requests = ctx.requests;
	return out;
}

async function main() {
	const t0 = Date.now();
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) })
		.then((r) => r.status)
		.catch(() => 0);
	if (health !== 200) process.stderr.write(`the QA hub at ${BASE_URL} does not answer /health (${health})\n`);
	// A device-linked hub reports to its linked server whatever its settings say:
	// QA events must never reach a real server.
	const link = await api(null, "GET", "/api/device-link", undefined, { log: false });
	if (link.status === 200 && link.json?.status?.state !== "local_unconfigured") {
		refuse(`the QA hub is device-linked (state ${link.json?.status?.state}); its events would go to a real server`);
	}
	try {
		await startSink();
	} catch (err) {
		refuse(`cannot listen on ${SINK_HOST}:${SINK_PORT} for the capture server: ${String(err)}`);
	}
	let preclean = null;
	let settings = null;
	let settingsTouched = false;
	let cleanupReport = null;
	let setupError = null;
	try {
		// A rerun starts clean: an interrupted earlier run may have left QA data.
		preclean = await removeQaData(newContext("preclean"));
		const setupCtx = newContext("setup");
		try {
			settingsTouched = true;
			settings = await setReportSettings(setupCtx);
		} catch (err) {
			setupError = redact(err instanceof CaseFailure ? err.message : String(err));
		}
		if (setupError === null) {
			for (const [id, title, fn] of CASES) await runCase(id, title, fn);
			// C1's promise holds for the whole run: no event, ever, carried the secrets.
			const leaks = leakingEvents();
			if (leaks.length > 0 && results.C1?.result === "pass") {
				results.C1.result = "fail";
				results.C1.reason = `after all cases, ${leaks.length} received event(s) carry the instructions or a workdir: ${leaks.map((e) => e.kind).join(", ")}`;
			}
			if (results.C1) results.C1.details.leakCheckAtEnd = { eventsScanned: sink.events.length, leaks: leaks.length };
		}
	} finally {
		cleanupReport = await cleanup(settings?.before ?? null, settingsTouched);
	}
	const ordered = writeResults({
		durationMs: Date.now() - t0,
		setupError,
		reportSettings: {
			before: settings?.before ?? null,
			set: { ...REPORT_SETTINGS, token: "[REDACTED]" },
			afterCleanup: cleanupReport?.reportSettings ?? null,
		},
		preclean: { targetsDeleted: preclean?.targetsDeleted ?? [], workflowsDeleted: preclean?.workflowsDeleted ?? [] },
		cleanup: cleanupReport,
	});
	if (setupError) process.stderr.write(`setup failed: ${setupError}\n`);
	for (const r of ordered) process.stdout.write(redact(r.result === "pass" ? `PASS ${r.id} ${r.title}\n` : `FAIL ${r.id} ${r.title}: ${r.reason}\n`));
	const passed = ordered.filter((r) => r.result === "pass").length;
	const failed = ordered.length - passed;
	process.stdout.write(`QA SUMMARY planned=${ordered.length} passed=${passed} failed=${failed}\n`);
	process.stdout.write(`details: ${RESULTS_FILE}\n`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
	try {
		await stopSink();
	} catch {}
	try {
		writeResults({ fatal: redact(String(err?.stack ?? err)) });
	} catch {}
	process.stderr.write(redact(`fatal: ${String(err?.stack ?? err)}\n`));
	process.stdout.write(`QA SUMMARY planned=${CASES.length} passed=0 failed=${CASES.length}\n`);
	process.exit(1);
});

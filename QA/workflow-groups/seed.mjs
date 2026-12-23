#!/usr/bin/env node
/**
 * QA seed for "Workflow groups 1/1 · target": fills a THROWAWAY hub with the
 * `QA-` workflows and Targets that cases C1 to C15 of ui-cases.mjs need, and
 * prints what it made.
 *
 *   QA_BASE_URL    the throwaway hub, http://127.0.0.1:<port> (never 8890 or 8893)
 *   QA_HUB_CONFIG  that hub's config.json (its adminToken; target.db sits beside it)
 *   QA_HOME        the QA stack's home, inside the system's temporary folder
 *
 *   node QA/workflow-groups/seed.mjs            create what is missing, then (re)apply states
 *
 * What it makes (every name starts with `QA-`):
 * - Target QA-Lantern: 6 milestones (M1 done, M2 in progress with 4 workflows:
 *   completed, running, failed, draft; M3 to M6 planned, no workflows) and a
 *   planner, paused before anything is linked so no wake is ever delivered.
 * - Target QA-Atlas: 16 milestones, one completed workflow each, achieved.
 * - Target QA-Grid: workflows named like a program ("QA-Grid 1/2 · …").
 * - Target QA-Harbor: one workflow, QA-Dock, whose name does not contain the
 *   Target's: a search by "Harbor" matches it through the group's name only.
 * - Programs: QA-Alpha (3, open work, created in reverse order, one name in
 *   another case and with double spaces), QA-Longnames (8, long names),
 *   QA-Beacon (3, one archived, one remote-origin), QA-Dune (finished 3 days
 *   ago), QA-Today (finished today).
 * - Single workflows: draft, failed, completed 23 h and 25 h ago, "1/1",
 *   "24/7", a lone "2/5", and 8 older finished ones (enough for "Show more").
 *
 * How: the hub's API (admin token) for everything it can do: workflows, one
 * step each, step statuses (the workflow status follows from them), Targets,
 * milestones, links, the planner and its pause, archiving, a Target's status.
 * Only what the API cannot set is written in that hub's own database
 * (target.db beside QA_HUB_CONFIG): an older `updated_at`, a running step (and
 * its workflow) or a step waiting for review (and its workflow), which the
 * hub's read-path heal leaves alone because the steps explain them, and the
 * origin of one remote workflow. A running step gets a fresh start and
 * progress time on every run, so the stale-step sweep (10 minutes idle) does
 * not touch it during QA. Running it again creates nothing new: it finds every
 * item by name, removes accidental duplicates, and applies the states again,
 * with the ages measured from now. It never starts a workflow, so no agent is
 * ever launched.
 *
 * Safety: refuses (exit 2) the ports 8890 and 8893, a QA_HOME outside the
 * system's temporary folder (or inside the real HOME), a config outside
 * QA_HOME, and a database that is not beside it. The admin token is never
 * printed.
 *
 * Plain Node >= 24, built-ins only.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

const LIVE_PORTS = new Set([8890, 8893]);
const HOUR = 3_600_000;

function refuse(message) {
	process.stderr.write(`seed: refusing to run: ${message}\n`);
	process.exit(2);
}

// --- Guards ----------------------------------------------------------------------

const BASE_URL = (process.env.QA_BASE_URL ?? "").replace(/\/+$/, "");
const HUB_CONFIG_RAW = process.env.QA_HUB_CONFIG ?? "";
const QA_HOME_RAW = process.env.QA_HOME ?? "";
if (!BASE_URL || !HUB_CONFIG_RAW || !QA_HOME_RAW) {
	refuse("QA_BASE_URL, QA_HUB_CONFIG and QA_HOME must all be set (the target-qa-stack pipeline sets them; ui-cases.mjs sets them for its own hub)");
}
let baseUrl;
try {
	baseUrl = new URL(BASE_URL);
} catch {
	refuse(`QA_BASE_URL is not a URL (${JSON.stringify(BASE_URL)})`);
}
if (baseUrl.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(baseUrl.hostname) || baseUrl.port === "") {
	refuse(`QA_BASE_URL must be http://127.0.0.1:<port> (got ${BASE_URL})`);
}
if (LIVE_PORTS.has(Number(baseUrl.port))) refuse(`QA_BASE_URL uses port ${baseUrl.port}, a live port`);

const realOrSelf = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
};
const inside = (p, root) => p === root || p.startsWith(`${root}${path.sep}`);
const TMP = realOrSelf(os.tmpdir());
const REAL_HOME = realOrSelf(os.homedir());
const QA_HOME = realOrSelf(QA_HOME_RAW);
const HUB_CONFIG = realOrSelf(HUB_CONFIG_RAW);
if (!inside(QA_HOME, TMP) || QA_HOME === TMP) refuse(`QA_HOME (${QA_HOME}) is not inside the system's temporary folder (${TMP})`);
if (inside(QA_HOME, REAL_HOME)) refuse(`QA_HOME (${QA_HOME}) is inside the real HOME`);
if (!inside(HUB_CONFIG, QA_HOME)) refuse(`QA_HUB_CONFIG (${HUB_CONFIG}) is not inside QA_HOME (${QA_HOME})`);
if (!fs.existsSync(HUB_CONFIG)) refuse(`QA_HUB_CONFIG ${HUB_CONFIG} does not exist`);
const DB_FILE = path.join(path.dirname(HUB_CONFIG), "target.db");
if (!fs.existsSync(DB_FILE)) refuse(`no hub database beside the config (${DB_FILE})`);
let ADMIN_TOKEN = "";
try {
	const config = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8"));
	ADMIN_TOKEN = typeof config.adminToken === "string" ? config.adminToken : "";
	if (config.port !== undefined && String(config.port) !== baseUrl.port) {
		refuse(`QA_HUB_CONFIG is the config of the hub on port ${config.port}, not of ${BASE_URL}`);
	}
} catch (err) {
	refuse(`cannot read ${HUB_CONFIG}: ${String(err?.message ?? err)}`);
}
if (!ADMIN_TOKEN) refuse(`no adminToken in ${HUB_CONFIG}`);
const WORK_DIR = path.join(QA_HOME, "work", "workflow-groups");

// --- What to make ------------------------------------------------------------------

const LANTERN = "QA-Lantern";
const ATLAS = "QA-Atlas";
const GRID = "QA-Grid";
const LANTERN_MILESTONES = ["QA groundwork", "QA live view", "QA stage 3", "QA stage 4", "QA stage 5", "QA stage 6"];
const ATLAS_MILESTONES = Array.from({ length: 16 }, (_, i) => `QA atlas leg ${i + 1}`);
const GRID_MILESTONES = ["QA grid stage"];
/** A Target whose name is in none of its workflows' names: a search by it matches through the group's name only. */
const HARBOR = "QA-Harbor";
const HARBOR_MILESTONES = ["QA harbor stage"];

/**
 * Every workflow: name, the status to end in, how many hours ago it was last
 * updated, and where it belongs. Listed in creation order (QA-Alpha on purpose
 * from 3 to 1, so its order can only come from the numbers).
 */
export const WORKFLOWS = [
	{ name: "QA-Lantern planner", status: "waiting", hours: 0.5, planner: LANTERN },
	{ name: "QA-Lantern M1 1/1 · schema (lays the tables)", status: "completed", hours: 50, target: LANTERN, milestone: 1 },
	{ name: "QA-Lantern M2 1/4 · api (serves the field)", status: "completed", hours: 5, target: LANTERN, milestone: 2 },
	{ name: "QA-Lantern M2 2/4 · ui (shows the field)", status: "running", hours: 0.2, target: LANTERN, milestone: 2 },
	{ name: "QA-Lantern M2 3/4 · docs (explains the field)", status: "failed", hours: 3, target: LANTERN, milestone: 2 },
	{ name: "QA-Lantern M2 4/4 · release", status: "draft", hours: 2, target: LANTERN, milestone: 2 },
	...ATLAS_MILESTONES.map((_, i) => ({
		name: `QA-Atlas M${i + 1} 1/1 · part-${i + 1} (finishes part ${i + 1})`,
		status: "completed",
		hours: 30 + i,
		target: ATLAS,
		milestone: i + 1,
	})),
	{ name: "QA-Grid 1/2 · api (named like a program)", status: "completed", hours: 6, target: GRID, milestone: 1 },
	{ name: "QA-Grid 2/2 · ui (named like a program)", status: "draft", hours: 4, target: GRID, milestone: 1 },
	{ name: "QA-Dock 1/1 · crane", status: "draft", hours: 1.4, target: HARBOR, milestone: 1 },
	{ name: "QA-Alpha 3/3 · docs", status: "draft", hours: 1.5 },
	{ name: "QA-ALPHA  2/3 · client (reads the field)", status: "waiting", hours: 0.7 },
	{ name: "QA-Alpha 1/3 · server (stores the field)", status: "completed", hours: 9 },
	...Array.from({ length: 8 }, (_, i) => ({
		name: `QA-Longnames ${i + 1}/8 · a-module-with-an-extraordinarily-long-name-number-${i + 1} (a detail that is long enough to wrap onto two lines and then be cut off with an ellipsis at the end)`,
		status: i < 3 ? "completed" : i === 3 ? "running" : "draft",
		hours: i < 3 ? 7 : i === 3 ? 0.3 : 1,
	})),
	{ name: "QA-Beacon 1/3 · server", status: "draft", hours: 2.5 },
	{ name: "QA-Beacon 2/3 · client (remote)", status: "failed", hours: 6, origin: "remote" },
	{ name: "QA-Beacon 3/3 · docs", status: "completed", hours: 30, archived: true },
	{ name: "QA-Dune 1/2 · plan", status: "completed", hours: 73 },
	{ name: "QA-Dune 2/2 · build", status: "completed", hours: 72 },
	{ name: "QA-Today 1/2 · plan", status: "completed", hours: 5 },
	{ name: "QA-Today 2/2 · build", status: "completed", hours: 3 },
	{ name: "QA-Single draft", status: "draft", hours: 1 },
	{ name: "QA-Single failed", status: "failed", hours: 20 },
	{ name: "QA-Single done 23h", status: "completed", hours: 23 },
	{ name: "QA-Single done 25h", status: "completed", hours: 25 },
	{ name: "QA-Tidy 1/1 · repo (cleanup)", status: "completed", hours: 8 },
	{ name: "QA-Fix 24/7 support", status: "draft", hours: 1.2 },
	{ name: "QA-Lone 2/5 · thing", status: "completed", hours: 12 },
	...Array.from({ length: 8 }, (_, i) => ({ name: `QA-Old single ${i + 1}`, status: "completed", hours: 100 + i })),
];

// --- API ---------------------------------------------------------------------------

async function api(method, urlPath, body) {
	const res = await fetch(`${BASE_URL}${urlPath}`, {
		method,
		headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
		body: body !== undefined ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(30_000),
	});
	const text = await res.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = { raw: text.slice(0, 200) };
	}
	return { status: res.status, json };
}

async function must(method, urlPath, body, ok = [200, 201]) {
	const res = await api(method, urlPath, body);
	if (!ok.includes(res.status)) throw new Error(`${method} ${urlPath} → ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
	return res.json;
}

const listWorkflows = async () => (await must("GET", "/api/workflows?archived=include")).workflows;
const listTargets = async () => (await must("GET", "/api/targets?archived=include")).targets;
const getTarget = async (id) => (await must("GET", `/api/targets/${id}`)).target;
const getWorkflow = async (id) => must("GET", `/api/workflows/${id}`);

// --- The database (only what the API cannot set) -----------------------------------

let db = null;
function database() {
	if (!db) {
		db = new DatabaseSync(DB_FILE);
		db.exec("PRAGMA busy_timeout = 5000;");
	}
	return db;
}

// --- Seeding -----------------------------------------------------------------------

const made = { targets: [], milestones: 0, workflows: [], removedDuplicates: 0 };

/** Keeps the first item of each name and deletes the others (only `QA-` names, only on this throwaway hub). */
async function dedupe(items, kind) {
	const byName = new Map();
	for (const item of items) {
		if (!item.name.startsWith("QA-")) continue;
		const list = byName.get(item.name) ?? [];
		list.push(item);
		byName.set(item.name, list);
	}
	const keep = new Map();
	for (const [name, list] of byName) {
		list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
		keep.set(name, list[0]);
		for (const extra of list.slice(1)) {
			await must("DELETE", `/api/${kind}/${extra.id}`, undefined, [200, 204]);
			made.removedDuplicates++;
		}
	}
	return keep;
}

async function ensureTarget(name, milestones, status) {
	const targets = await dedupe(await listTargets(), "targets");
	let target = targets.get(name);
	if (!target) {
		target = (await must("POST", "/api/targets", { name, goal: `${name}: QA goal for the workflow groups` })).target;
		made.targets.push(name);
	}
	let detail = await getTarget(target.id);
	for (let i = 0; i < milestones.length; i++) {
		if (detail.milestones.some((m) => m.position === i + 1 && m.title === milestones[i])) continue;
		await must("POST", `/api/targets/${target.id}/milestones`, { title: milestones[i], position: i + 1 });
		made.milestones++;
		detail = await getTarget(target.id);
	}
	if (status && detail.status !== status) await must("PATCH", `/api/targets/${target.id}`, { status });
	return getTarget(target.id);
}

async function ensureStep(workflowId) {
	const detail = await getWorkflow(workflowId);
	const steps = (detail.steps ?? []).filter((s) => s.kind !== "context");
	if (steps.length > 0) return steps[0];
	return (await must("POST", `/api/workflows/${workflowId}/steps`, { description: "QA seed step: never run" })).step;
}

async function main() {
	fs.mkdirSync(WORK_DIR, { recursive: true });
	const health = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
	if (!health?.ok) throw new Error(`the hub at ${BASE_URL} does not answer /health`);

	// Targets first. The planner of QA-Lantern is set and PAUSED before any
	// workflow is linked or settled: a milestone that ends only queues a wake.
	let workflows = await dedupe(await listWorkflows(), "workflows");
	const lanternBase = await ensureTarget(LANTERN, [], "active");
	const plannerSpec = WORKFLOWS.find((w) => w.planner === LANTERN);
	let planner = workflows.get(plannerSpec.name);
	if (!planner) {
		planner = (await must("POST", "/api/workflows", { name: plannerSpec.name, workdir: WORK_DIR })).workflow;
		made.workflows.push(plannerSpec.name);
	}
	if (lanternBase.planner?.workflowId !== planner.id) await must("PUT", `/api/targets/${lanternBase.id}/planner`, { workflowId: planner.id });
	if (!(await getTarget(lanternBase.id)).plannerPaused) await must("POST", `/api/targets/${lanternBase.id}/planner/pause`, {});

	const targets = {
		[LANTERN]: await ensureTarget(LANTERN, LANTERN_MILESTONES, "active"),
		[ATLAS]: await ensureTarget(ATLAS, ATLAS_MILESTONES, null),
		[GRID]: await ensureTarget(GRID, GRID_MILESTONES, "active"),
		[HARBOR]: await ensureTarget(HARBOR, HARBOR_MILESTONES, "active"),
	};

	// Workflows, each with one step that is never run.
	workflows = await dedupe(await listWorkflows(), "workflows");
	const ids = new Map();
	for (const spec of WORKFLOWS) {
		const milestoneId = spec.target ? targets[spec.target].milestones.find((m) => m.position === spec.milestone)?.id : undefined;
		if (spec.target && !milestoneId) throw new Error(`no milestone ${spec.milestone} in ${spec.target}`);
		let wf = workflows.get(spec.name);
		if (!wf) {
			wf = (await must("POST", "/api/workflows", { name: spec.name, workdir: WORK_DIR, ...(milestoneId ? { milestoneId } : {}) })).workflow;
			made.workflows.push(spec.name);
		} else if (milestoneId && wf.milestone?.id !== milestoneId) {
			await must("PATCH", `/api/workflows/${wf.id}/milestone`, { milestoneId });
		}
		ids.set(spec.name, wf.id);
	}

	// The states the API can set: a step's status decides the workflow's.
	for (const spec of WORKFLOWS) {
		const id = ids.get(spec.name);
		const step = await ensureStep(id);
		const wanted = { completed: "done", failed: "failed", draft: "pending", running: null, waiting: null }[spec.status];
		const { workflow } = await getWorkflow(id);
		if (wanted === null) continue; // running / waiting: the database, below
		if (workflow.archivedAt) continue; // archived: settled before, stays as it is
		if (workflow.status === "running" || workflow.status === "waiting" || step.status === "running" || step.status === "waiting") {
			// Left running or waiting by an earlier seed whose plan changed: settle it in the database first.
			database().prepare("UPDATE steps SET status = 'pending', started_at = NULL, last_progress_at = NULL, manual_review = 0 WHERE id = ?").run(step.id);
			database().prepare("UPDATE workflows SET status = 'draft', status_manual = 0 WHERE id = ?").run(id);
		}
		if (step.status !== wanted || workflow.status !== spec.status) {
			await must("POST", `/api/workflows/${id}/steps/${step.id}/status`, { status: wanted });
		}
		const after = (await getWorkflow(id)).workflow;
		if (after.status !== spec.status) throw new Error(`${spec.name} is ${after.status}, expected ${spec.status}`);
		if (spec.archived && !after.archivedAt) await must("POST", `/api/workflows/${id}/archive`, {});
	}

	// QA-Atlas is achieved once all its workflows are completed.
	if ((await getTarget(targets[ATLAS].id)).status !== "achieved") await must("PATCH", `/api/targets/${targets[ATLAS].id}`, { status: "achieved" });

	// What only the database can hold: running / waiting with the step that
	// explains it, one remote origin, and the ages (measured from now).
	const now = Date.now();
	const iso = (ms) => new Date(ms).toISOString();
	const handle = database();
	for (const spec of WORKFLOWS) {
		const id = ids.get(spec.name);
		const steps = handle.prepare("SELECT id FROM steps WHERE workflow_id = ? AND kind != 'context' ORDER BY order_index, rowid").all(id);
		const stepId = steps[0]?.id;
		if (spec.status === "running") {
			handle
				.prepare("UPDATE steps SET status = 'running', started_at = ?, last_progress_at = ?, finished_at = NULL, manual_review = 0 WHERE id = ?")
				.run(iso(now - 60_000), iso(now), stepId);
			handle.prepare("UPDATE workflows SET status = 'running', status_manual = 0 WHERE id = ?").run(id);
		} else if (spec.status === "waiting") {
			handle
				.prepare("UPDATE steps SET status = 'waiting', manual_review = 1, started_at = ?, finished_at = ? WHERE id = ?")
				.run(iso(now - 10 * 60_000), iso(now - 5 * 60_000), stepId);
			handle.prepare("UPDATE workflows SET status = 'waiting', status_manual = 0 WHERE id = ?").run(id);
		}
		if (spec.origin === "remote") {
			handle.prepare("UPDATE workflows SET origin = 'remote', remote_id = COALESCE(remote_id, ?) WHERE id = ?").run(`QA-remote-${id.slice(0, 8)}`, id);
		}
		handle.prepare("UPDATE workflows SET updated_at = ? WHERE id = ?").run(iso(now - spec.hours * HOUR), id);
	}

	// Read back through the API, as the UI will.
	const final = new Map((await listWorkflows()).map((w) => [w.name, w]));
	const rows = WORKFLOWS.map((spec) => {
		const w = final.get(spec.name);
		const ok = w && w.status === spec.status && Boolean(w.archivedAt) === Boolean(spec.archived);
		return { name: spec.name, status: w?.status ?? "missing", ageHours: spec.hours, archived: Boolean(w?.archivedAt), origin: w?.origin, ok };
	});
	const wrong = rows.filter((r) => !r.ok);
	process.stdout.write(
		`seed: ${made.workflows.length} workflows and ${made.targets.length} Targets created (${made.milestones} milestones), ${WORKFLOWS.length - made.workflows.length} workflows already there, ${made.removedDuplicates} duplicates removed\n`,
	);
	for (const r of rows) {
		process.stdout.write(`  ${r.ok ? "ok " : "BAD"} ${r.status.padEnd(9)} ${String(r.ageHours).padStart(5)}h${r.archived ? " archived" : ""}${r.origin === "remote" ? " remote" : ""}  ${r.name}\n`);
	}
	process.stdout.write(`  Targets: ${LANTERN} (6 milestones, planner paused), ${ATLAS} (16, achieved), ${GRID} (1), ${HARBOR} (1)\n`);
	if (wrong.length > 0) throw new Error(`${wrong.length} workflows are not in the state seeded: ${wrong.map((r) => r.name).join(", ")}`);
}

try {
	await main();
	db?.close();
	process.exit(0);
} catch (err) {
	db?.close();
	process.stderr.write(`seed: failed: ${String(err?.message ?? err)}\n`);
	process.exit(1);
}

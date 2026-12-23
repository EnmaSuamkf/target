/**
 * Reasoning effort, storage, hooks and rules (contract rows E3 and E4).
 *
 * - The levels of each agent (effort.ts) are exactly row E4, and one function
 *   says whether a level is valid for an agent, with the message the API shows.
 * - A workflow's effort lives on its awb hook, next to its model: written,
 *   read back and cleared there.
 * - Failure recovery's effort (`recoveryEffort`) and a standalone step's
 *   (`standaloneEffort`) live in the database.
 * - The two traps: the recovery hook and a standalone step's hook are COPIES of
 *   the workflow's hook, so they would carry its `effort` along. The recovery
 *   hook has the recovery's own effort or none; a standalone step's hook has its
 *   own, the workflow's when it runs the workflow's agent, and none otherwise.
 * - A database and a hooks.json from before efforts existed load, with every
 *   effort null, and the hooks the hub writes for them stay the hooks of today.
 *
 * Hermetic like the other engine suites: a throwaway TARGET_HOME and AWB_HOME,
 * a fake awb broker on a random port that records every POST and never calls
 * back (the tests play the agent through `onStepResult`), and the hub's HTTP
 * server on another port, for the URLs the engine builds. The database and
 * hooks.json are seeded with what a hub from before this change wrote, before
 * db.ts is imported, so every test runs on a MIGRATED database.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { StandaloneFields } from "./db.ts";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "target-test-agent-effort-"));
const targetHome = path.join(tmpHome, ".target");
const awbHome = path.join(tmpHome, ".agent-webhook-bridge");
process.env.HOME = tmpHome;
process.env.TARGET_HOME = targetHome;
process.env.AWB_HOME = awbHome;
fs.mkdirSync(targetHome, { recursive: true });
fs.mkdirSync(awbHome, { recursive: true });

// --- the fake awb broker ---------------------------------------------------------
interface BrokerRequest {
	path: string;
	headers: http.IncomingHttpHeaders;
	body: { jobId?: string; input?: string };
}
const brokerRequests: BrokerRequest[] = [];
const broker = http.createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		let body = {};
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		} catch {
			body = {};
		}
		brokerRequests.push({ path: req.url ?? "", headers: req.headers, body });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});
});
await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
const brokerPort = (broker.address() as { port: number }).port;

// --- a hooks.json and a database from before efforts existed -----------------------
const legacyWorkdir = fs.mkdtempSync(path.join(tmpHome, "legacy-wd-"));
const LEGACY_HOOK = {
	mode: "trigger",
	consumers: ["spawn:claude"],
	secret: "legacy-secret",
	promptTemplate: "legacy {{payload}}",
	workdir: legacyWorkdir,
	permissionMode: "bypassPermissions",
	model: "sonnet",
};
// Exactly what the hub of today writes for them: the recovery hook is a copy with
// its model and the recovery template; the standalone hook a copy with its own.
const LEGACY_RECOVERY_HOOK = { ...LEGACY_HOOK, promptTemplate: "{{payload}}", model: "opus" };
const LEGACY_STANDALONE_STEP_ID = "legacy-standalone-0001";
const LEGACY_STANDALONE_HOOK_NAME = `legacy-agent-standalone-${LEGACY_STANDALONE_STEP_ID.slice(0, 8)}`;
const LEGACY_STANDALONE_HOOK = { ...LEGACY_HOOK, model: "opus" };
const hooksFile = path.join(awbHome, "hooks.json");
fs.writeFileSync(
	hooksFile,
	JSON.stringify(
		{
			host: "127.0.0.1",
			port: brokerPort,
			hooks: {
				"legacy-agent": LEGACY_HOOK,
				"legacy-agent-recovery": LEGACY_RECOVERY_HOOK,
				[LEGACY_STANDALONE_HOOK_NAME]: LEGACY_STANDALONE_HOOK,
			},
		},
		null,
		2,
	),
);
{
	// The columns that matter here as a hub from before this change had them:
	// recovery_model on the workflow, the four standalone settings on the step, and
	// no effort anywhere. The migration adds every other column.
	const legacy = new DatabaseSync(path.join(targetHome, "target.db"));
	legacy.exec(`
		CREATE TABLE workflows (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, agent_name TEXT NOT NULL UNIQUE, hook_url TEXT NOT NULL,
			secret TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', last_session_id TEXT, md_path TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL, recovery_model TEXT
		);
		CREATE TABLE steps (
			id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'task', order_index INTEGER NOT NULL,
			description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', result TEXT, error TEXT, session_id TEXT,
			callback_token TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
			standalone_runner TEXT, standalone_model TEXT, standalone_permission_mode TEXT, standalone_sandbox TEXT
		);
	`);
	const now = new Date().toISOString();
	legacy
		.prepare(
			"INSERT INTO workflows (id, name, agent_name, hook_url, secret, md_path, created_at, updated_at, recovery_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.run(
			"legacy-wf",
			"QA- legacy",
			"legacy-agent",
			`http://127.0.0.1:${brokerPort}/hook/legacy-agent`,
			"legacy-secret",
			path.join(tmpHome, "legacy.md"),
			now,
			now,
			"opus",
		);
	const insert = legacy.prepare(
		"INSERT INTO steps (id, workflow_id, kind, order_index, description, callback_token, created_at, standalone_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	insert.run("legacy-task", "legacy-wf", "task", 0, "an agent step", "tok1", now, null);
	insert.run(LEGACY_STANDALONE_STEP_ID, "legacy-wf", "standalone", 1, "a standalone step", "tok2", now, "opus");
	legacy.close();
}

const db = await import("./db.ts");
const { getStep, getTemplate, getWorkflow, insertTemplate, open } = db;
const awb = await import("./awb.ts");
const { createAwbHook, hookRuntime, PUBLISHABLE_RUNNERS, setHookEffort, setHookModel, upsertRecoveryHook, upsertStandaloneHook } = awb;
const effort = await import("./effort.ts");
const { EFFORT_LEVELS, CURSOR_EFFORT_MODEL_EXAMPLE, effortProblem, effortsByRunner, isEffortOf, normalizeEffort, runnerEfforts } = effort;
const { loadConfig } = await import("./config.ts");
const { createServer } = await import("./server.ts");
const { ensureStandaloneHook, standaloneRuntime, standaloneSettingsProblem } = await import("./standalone.ts");
const {
	addStep,
	checkStandaloneSettings,
	createWorkflow,
	editStep,
	onStepResult,
	startWorkflow,
	updateWorkflowEffort,
	updateWorkflowModel,
	updateWorkflowRecoveryEffort,
	updateWorkflowRecoveryModel,
	WorkflowError,
} = await import("./workflow.ts");

const cfg = loadConfig();
const log = (_message: string) => {};
const server = createServer(cfg, log);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
cfg.port = (server.address() as { port: number }).port;

test.after(() => {
	server.close();
	broker.close();
	fs.rmSync(tmpHome, { recursive: true, force: true });
});

function hooks(): Record<string, Record<string, unknown>> {
	return (JSON.parse(fs.readFileSync(hooksFile, "utf8")) as { hooks: Record<string, Record<string, unknown>> }).hooks;
}

function hookUrl(name: string): string {
	return `http://127.0.0.1:${brokerPort}/hook/${encodeURIComponent(name)}`;
}

function posts(hookName: string): BrokerRequest[] {
	return brokerRequests.filter((r) => r.path === `/hook/${hookName}`);
}

let seq = 0;
function workflowOn(options: Parameters<typeof createWorkflow>[1] = {}) {
	seq++;
	return createWorkflow(`QA- effort ${seq}`, {
		workdir: fs.mkdtempSync(path.join(tmpHome, "wd-")),
		runner: "claude",
		model: "haiku",
		permissionMode: "bypassPermissions",
		...options,
	});
}

const INHERIT: StandaloneFields = {
	standaloneRunner: null,
	standaloneModel: null,
	standalonePermissionMode: null,
	standaloneSandbox: null,
	standaloneEffort: null,
};

// --- 1. the levels (row E4) ---------------------------------------------------------

test("the levels of each agent are exactly those of row E4, in order", () => {
	assert.deepEqual(
		{ ...EFFORT_LEVELS },
		{
			claude: ["low", "medium", "high", "xhigh", "max"],
			codex: ["low", "medium", "high", "xhigh", "max"],
			copilot: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
			cursor: [],
			"free-code": [],
		},
	);
	// One row per agent the hub can create a workflow on, and no other.
	assert.deepEqual(Object.keys(EFFORT_LEVELS).sort(), [...PUBLISHABLE_RUNNERS].sort());
	for (const runner of PUBLISHABLE_RUNNERS) assert.deepEqual(runnerEfforts(runner), EFFORT_LEVELS[runner]);
	// An agent the hub does not know, or a hook elsewhere (no runner), has none.
	assert.deepEqual(runnerEfforts("gemini"), []);
	assert.deepEqual(runnerEfforts(null), []);
	assert.deepEqual(runnerEfforts("constructor"), [], "only own keys are agents");
	// What GET /api/runners will return: a copy, so nobody can change the table.
	const copy = effortsByRunner();
	assert.deepEqual(copy, { ...EFFORT_LEVELS });
	copy.claude.push("turbo");
	assert.deepEqual(runnerEfforts("claude"), ["low", "medium", "high", "xhigh", "max"]);
	assert.throws(() => (EFFORT_LEVELS.claude as string[]).push("turbo"), TypeError, "the table itself is frozen");
});

test("normalizeEffort: a trimmed level, or null for absent, null, empty and anything that is not a string", () => {
	assert.equal(normalizeEffort("high"), "high");
	assert.equal(normalizeEffort("  max "), "max");
	for (const empty of [undefined, null, "", "   ", 3, {}, []]) assert.equal(normalizeEffort(empty), null, JSON.stringify(empty));
});

test("effortProblem: a level of the agent passes; any other is refused with the allowed levels named", () => {
	for (const runner of PUBLISHABLE_RUNNERS) {
		for (const level of EFFORT_LEVELS[runner]) assert.equal(effortProblem(runner, level), null, `${runner} ${level}`);
		// No effort is always fine: the CLI default (or inherited, for a standalone step).
		for (const none of [null, undefined, "", "  "]) assert.equal(effortProblem(runner, none), null, `${runner} ${none}`);
	}
	assert.equal(effortProblem("claude", " high "), null, "trimmed like everywhere else");

	const minimal = effortProblem("claude", "minimal");
	assert.equal(minimal, 'invalid effort "minimal" for claude (allowed: low, medium, high, xhigh, max)');
	assert.match(effortProblem("codex", "none") ?? "", /allowed: low, medium, high, xhigh, max/);
	assert.equal(effortProblem("copilot", "minimal"), null, "copilot has levels claude has not");
	assert.equal(
		effortProblem("copilot", "turbo", "standaloneEffort"),
		'invalid standaloneEffort "turbo" for copilot (allowed: none, minimal, low, medium, high, xhigh, max)',
	);
	assert.match(effortProblem("claude", "HIGH", "recoveryEffort") ?? "", /^invalid recoveryEffort "HIGH" for claude/, "levels are exact");
	assert.match(effortProblem("claude", 5) ?? "", /^invalid effort \(expected a level string, or null\/empty for the CLI default\)/);
	assert.match(effortProblem("claude", true, "standaloneEffort") ?? "", /or null\/empty for the inherited one/);
	assert.equal(isEffortOf("claude", "high"), true);
	assert.equal(isEffortOf("claude", "minimal"), false);
	assert.equal(isEffortOf("cursor", "high"), false);
	assert.equal(isEffortOf("claude", ""), false);
});

test("effortProblem: Cursor and free-code take any level only inside the model id, and the message says how", () => {
	for (const level of ["high", "low", "max"]) {
		const cursor = effortProblem("cursor", level) ?? "";
		assert.match(cursor, /^invalid effort: cursor has no effort levels: its effort goes in the model id/);
		assert.ok(cursor.includes(CURSOR_EFFORT_MODEL_EXAMPLE), "with the example");
		assert.match(cursor, /custom model in Settings > Agent models/, "and where to add such an id");
		const freeCode = effortProblem("free-code", level, "standaloneEffort") ?? "";
		assert.match(freeCode, /^invalid standaloneEffort: free-code has no effort levels: its effort goes in the model id/);
		assert.match(freeCode, /for example <model-id>\[effort=high\]/, "with an example");
		assert.match(freeCode, /custom model in Settings > Agent models/);
	}
	assert.equal(CURSOR_EFFORT_MODEL_EXAMPLE, "claude-opus-4-8[effort=high]");
	assert.match(effortProblem("gemini", "high") ?? "", /^invalid effort: the agent 'gemini' has no effort levels/);
	assert.match(effortProblem(null, "high") ?? "", /^invalid effort: the agent of this workflow has no effort levels/);
});

// --- 2. the workflow's effort, on its hook --------------------------------------------

test("createAwbHook writes effort next to model, hookRuntime reads it back; unset or empty writes no key", () => {
	const withEffort = createAwbHook("effort-hook", path.join(tmpHome, "h1"), "go", { model: "sonnet", effort: "high" });
	assert.equal(hooks()["effort-hook"]!.effort, "high");
	assert.equal(hooks()["effort-hook"]!.model, "sonnet");
	assert.equal(hookRuntime(withEffort.hookUrl).effort, "high");

	const none = createAwbHook("no-effort-hook", path.join(tmpHome, "h2"), "go", { model: "sonnet" });
	assert.equal("effort" in hooks()["no-effort-hook"]!, false);
	assert.equal(hookRuntime(none.hookUrl).effort, null);
	for (const [name, empty] of [
		["empty-effort-hook", ""],
		["blank-effort-hook", "  "],
		["null-effort-hook", null],
	] as const) {
		const { hookUrl: url } = createAwbHook(name, path.join(tmpHome, name), "go", { effort: empty });
		assert.equal("effort" in hooks()[name]!, false, `${JSON.stringify(empty)} writes no key`);
		assert.equal(hookRuntime(url).effort, null);
	}
	// A hook elsewhere is not ours to read: every field null, the effort too.
	assert.equal(hookRuntime("http://example.com/hook/x").effort, null);
});

test("setHookEffort sets, changes and clears the hook's effort, and never touches its model (nor setHookModel its effort)", () => {
	const { hookUrl: url } = createAwbHook("set-effort-hook", path.join(tmpHome, "h3"), "go", { model: "sonnet" });
	assert.equal(setHookEffort(url, "low"), true);
	assert.equal(hooks()["set-effort-hook"]!.effort, "low");
	assert.equal(setHookEffort(url, "low"), false, "the same level changes nothing");
	assert.equal(setHookEffort(url, "max"), true);
	assert.equal(hookRuntime(url).effort, "max");
	assert.equal(hookRuntime(url).model, "sonnet", "the model stays");
	assert.equal(setHookModel(url, "opus"), true);
	assert.equal(hookRuntime(url).effort, "max", "changing the model keeps the effort");
	assert.equal(setHookEffort(url, null), true);
	assert.equal("effort" in hooks()["set-effort-hook"]!, false, "null removes the key");
	assert.equal(hookRuntime(url).effort, null);
	assert.equal(setHookEffort(url, null), false, "clearing twice changes nothing");
	assert.equal(setHookEffort(url, "high"), true);
	assert.equal(setHookEffort(url, ""), true, "empty clears too");
	assert.equal("effort" in hooks()["set-effort-hook"]!, false);
	assert.equal(hookRuntime(url).model, "opus");
	assert.equal(setHookEffort(hookUrl("missing-hook"), "high"), false, "a missing hook");
	assert.equal(setHookEffort("http://example.com/hook/x", "high"), false, "a remote hook");
});

test("a workflow's effort: created on its hook, changed and cleared there, the model left alone", () => {
	const workflow = workflowOn({ effort: "low" });
	assert.equal(hooks()[workflow.agentName]!.effort, "low");
	assert.equal(hookRuntime(workflow.hookUrl).effort, "low");

	updateWorkflowEffort(workflow.id, "xhigh");
	assert.equal(hooks()[workflow.agentName]!.effort, "xhigh");
	assert.equal(hookRuntime(workflow.hookUrl).model, "haiku", "the model stays");

	updateWorkflowModel(workflow.id, "sonnet");
	assert.equal(hookRuntime(workflow.hookUrl).effort, "xhigh", "changing the model keeps the effort");

	updateWorkflowEffort(workflow.id, null);
	assert.equal("effort" in hooks()[workflow.agentName]!, false, "cleared = no key, the CLI default");
	assert.equal(hookRuntime(workflow.hookUrl).effort, null);
	assert.equal(hookRuntime(workflow.hookUrl).model, "sonnet");

	// Without an effort the workflow's hook is the hook of today: no key at all.
	const plain = workflowOn();
	assert.equal("effort" in hooks()[plain.agentName]!, false);
	assert.equal(hookRuntime(plain.hookUrl).effort, null);
	assert.equal(getWorkflow(plain.id)!.recoveryEffort, null);
	assert.equal(hooks()[`${plain.agentName}-recovery`], undefined, "no recovery hook before anything asks for one");
});

test("a workflow's effort cannot change while a step runs or is queued, with the model route's answer", () => {
	const workflow = workflowOn({ effort: "high" });
	const step = addStep(workflow.id, "a step");
	for (const status of ["running", "queued"]) {
		open().prepare("UPDATE steps SET status = ? WHERE id = ?").run(status, step.id);
		assert.throws(
			() => updateWorkflowModel(workflow.id, "sonnet"),
			(err: unknown) => err instanceof WorkflowError && err.message === "a step is running — change the model once it finishes",
		);
		assert.throws(
			() => updateWorkflowEffort(workflow.id, "low"),
			(err: unknown) => err instanceof WorkflowError && err.message === "a step is running — change the effort once it finishes",
		);
		assert.equal(hookRuntime(workflow.hookUrl).effort, "high", "nothing changed");
	}
	open().prepare("UPDATE steps SET status = 'pending' WHERE id = ?").run(step.id);
	updateWorkflowEffort(workflow.id, "low");
	assert.equal(hookRuntime(workflow.hookUrl).effort, "low");
	assert.throws(() => updateWorkflowEffort("no-such-workflow", "low"), /unknown workflow/);
});

// --- 3. Failure recovery: its own effort, never the workflow's ----------------------------

test("the recovery hook has the recovery effort or none, never the workflow's (trap 1)", () => {
	const workflow = workflowOn({ effort: "high" });
	const recoveryName = `${workflow.agentName}-recovery`;

	// No recovery effort: the copy drops the workflow's.
	const bare = upsertRecoveryHook(workflow.hookUrl, null, null);
	assert.ok(bare);
	assert.equal(hooks()[workflow.agentName]!.effort, "high");
	assert.equal("effort" in hooks()[recoveryName]!, false, "the workflow's effort is not copied");
	assert.equal(hookRuntime(bare.hookUrl).effort, null);

	// A recovery model alone: still none.
	updateWorkflowRecoveryModel(workflow.id, "sonnet");
	assert.equal(hooks()[recoveryName]!.model, "sonnet");
	assert.equal("effort" in hooks()[recoveryName]!, false);
	assert.equal(getWorkflow(workflow.id)!.recoveryEffort, null);

	// Its own effort: on the recovery hook, in the database, the workflow's untouched.
	const updated = updateWorkflowRecoveryEffort(workflow.id, "max");
	assert.equal(updated.recoveryEffort, "max");
	assert.equal(getWorkflow(workflow.id)!.recoveryEffort, "max");
	assert.equal(hooks()[recoveryName]!.effort, "max");
	assert.equal(hooks()[recoveryName]!.model, "sonnet", "changing the effort keeps the model");
	assert.equal(hooks()[workflow.agentName]!.effort, "high", "the workflow keeps its own");

	// Changing the recovery model keeps the recovery effort.
	updateWorkflowRecoveryModel(workflow.id, "opus");
	assert.equal(hooks()[recoveryName]!.effort, "max");
	assert.equal(getWorkflow(workflow.id)!.recoveryEffort, "max");

	// Changing the workflow's effort leaves the recovery's.
	updateWorkflowEffort(workflow.id, "low");
	upsertRecoveryHook(workflow.hookUrl, getWorkflow(workflow.id)!.recoveryModel, getWorkflow(workflow.id)!.recoveryEffort);
	assert.equal(hooks()[recoveryName]!.effort, "max");

	// Cleared: null in the database, no key on the hook, although the workflow has one.
	updateWorkflowRecoveryEffort(workflow.id, null);
	assert.equal(getWorkflow(workflow.id)!.recoveryEffort, null);
	assert.equal("effort" in hooks()[recoveryName]!, false);
	assert.equal(hooks()[workflow.agentName]!.effort, "low");
	assert.equal(hooks()[recoveryName]!.model, "opus");
});

test("createWorkflow takes recoveryEffort on its own, never from effort", () => {
	const both = workflowOn({ effort: "high", recoveryEffort: "low" });
	assert.equal(getWorkflow(both.id)!.recoveryEffort, "low");
	assert.equal(hooks()[`${both.agentName}-recovery`]!.effort, "low");
	assert.equal("model" in hooks()[`${both.agentName}-recovery`]!, false, "no recovery model = the CLI default");
	assert.equal(hooks()[both.agentName]!.effort, "high");

	const withModel = workflowOn({ effort: "high", recoveryModel: "sonnet" });
	assert.equal(getWorkflow(withModel.id)!.recoveryEffort, null);
	assert.equal(hooks()[`${withModel.agentName}-recovery`]!.model, "sonnet");
	assert.equal("effort" in hooks()[`${withModel.agentName}-recovery`]!, false);

	const blank = workflowOn({ recoveryEffort: "  " });
	assert.equal(getWorkflow(blank.id)!.recoveryEffort, null, "blank is the CLI default");
	assert.equal(hooks()[`${blank.agentName}-recovery`], undefined);
});

test("updateWorkflowRecoveryEffort is refused while a recovery runs, like the recovery model", () => {
	const workflow = workflowOn({ recoveryEffort: "high" });
	open().prepare("UPDATE workflows SET status = 'recovering' WHERE id = ?").run(workflow.id);
	assert.throws(() => updateWorkflowRecoveryModel(workflow.id, "sonnet"), /a Failure recovery is running — change the recovery model once it ends/);
	assert.throws(() => updateWorkflowRecoveryEffort(workflow.id, "low"), /a Failure recovery is running — change the recovery effort once it ends/);
	assert.equal(getWorkflow(workflow.id)!.recoveryEffort, "high");
	open().prepare("UPDATE workflows SET status = 'draft' WHERE id = ?").run(workflow.id);
});

/** A workflow with one judged agent step that fails for good on its judge and starts a recovery. */
async function recoveryDispatched(options: Parameters<typeof createWorkflow>[1]) {
	const workflow = workflowOn(options);
	const step = addStep(workflow.id, "Write hello into out.txt", {
		acceptanceCriteria: "out.txt contains goodbye",
		maxRetries: 0,
		recoverOnFailure: true,
	});
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	await onStepResult(step.id, { ok: true, result: "wrote hello", sessionId: "session-main" }, cfg, log);
	await onStepResult(step.id, { ok: true, result: JSON.stringify({ ok: false, reason: "hello, not goodbye" }), sessionId: "session-main" }, cfg, log);
	assert.equal(getWorkflow(workflow.id)!.status, "recovering");
	assert.equal(posts(`${workflow.agentName}-recovery`).length, 1, "the recovery job went to the recovery hook");
	return workflow;
}

test("a recovery dispatch refreshes its hook with the recovery effort, or none when it has none", async () => {
	const without = await recoveryDispatched({ effort: "high" });
	assert.equal(hooks()[without.agentName]!.effort, "high");
	assert.equal("effort" in hooks()[`${without.agentName}-recovery`]!, false, "no flag for the recovery run");

	const own = await recoveryDispatched({ effort: "high", recoveryEffort: "max" });
	assert.equal(hooks()[`${own.agentName}-recovery`]!.effort, "max");
	assert.equal(hooks()[own.agentName]!.effort, "high", "the workflow keeps high");
});

// --- 4. standalone steps: their own, inherited with the same agent, none with another ---------

test("a standalone step's effective effort: its own; the workflow's with the same agent; none with another", () => {
	const workflow = workflowOn({ effort: "high" });
	assert.equal(standaloneRuntime(INHERIT, workflow)!.effort, "high", "inherited: same agent");
	assert.equal(standaloneRuntime({ ...INHERIT, standaloneRunner: "claude" }, workflow)!.effort, "high", "naming the same agent inherits too");
	assert.equal(standaloneRuntime({ ...INHERIT, standaloneEffort: "low" }, workflow)!.effort, "low", "its own wins");
	assert.equal(standaloneRuntime({ ...INHERIT, standaloneRunner: "codex" }, workflow)!.effort, null, "another agent: dropped");
	assert.equal(standaloneRuntime({ ...INHERIT, standaloneRunner: "cursor" }, workflow)!.effort, null);
	assert.equal(
		standaloneRuntime({ ...INHERIT, standaloneRunner: "copilot", standaloneEffort: "minimal" }, workflow)!.effort,
		"minimal",
		"another agent with its own level",
	);
	const none = workflowOn();
	assert.equal(standaloneRuntime(INHERIT, none)!.effort, null, "nothing to inherit: the CLI default");
	assert.equal(standaloneRuntime({ ...INHERIT, standaloneEffort: "max" }, none)!.effort, "max");
	assert.equal(standaloneRuntime(INHERIT, { hookUrl: "http://example.com/hook/x" }), null, "a hook elsewhere: nothing to inherit from");
});

test("a standalone step's hook has its effective effort, never the workflow's by accident (trap 2)", () => {
	const workflow = workflowOn({ effort: "high" });
	const cases = [
		{ label: "inherited, same agent", fields: {}, expected: "high", runner: "claude" },
		{ label: "its own, same agent", fields: { standaloneEffort: "low" }, expected: "low", runner: "claude" },
		{ label: "another agent, nothing of its own", fields: { standaloneRunner: "codex" }, expected: null, runner: "codex" },
		{ label: "cursor, which has no levels", fields: { standaloneRunner: "cursor" }, expected: null, runner: "cursor" },
		{ label: "another agent, its own level", fields: { standaloneRunner: "codex", standaloneEffort: "xhigh" }, expected: "xhigh", runner: "codex" },
		{ label: "copilot, a level claude has not", fields: { standaloneRunner: "copilot", standaloneEffort: "minimal" }, expected: "minimal", runner: "copilot" },
	] as const;
	for (const { label, fields, expected, runner } of cases) {
		const step = addStep(workflow.id, `QA- standalone, ${label}`, { kind: "standalone", useSubagent: false, ...fields });
		assert.equal(ensureStandaloneHook(step, workflow), true, label);
		const own = hooks()[`${workflow.agentName}-standalone-${step.id.slice(0, 8)}`]!;
		assert.deepEqual(own.consumers, [`spawn:${runner}`], label);
		if (expected === null) assert.equal("effort" in own, false, `${label}: no effort key`);
		else assert.equal(own.effort, expected, label);
	}
	assert.equal(hooks()[workflow.agentName]!.effort, "high", "the workflow's own hook is untouched");

	// The workflow's effort changes: the next refresh of an inheriting step follows,
	// a step on another agent still gets none.
	updateWorkflowEffort(workflow.id, "max");
	const fresh = getWorkflow(workflow.id)!;
	const inheriting = addStep(workflow.id, "QA- inherits", { kind: "standalone", useSubagent: false });
	const elsewhere = addStep(workflow.id, "QA- elsewhere", { kind: "standalone", useSubagent: false, standaloneRunner: "copilot" });
	ensureStandaloneHook(inheriting, fresh);
	ensureStandaloneHook(elsewhere, fresh);
	assert.equal(hooks()[`${workflow.agentName}-standalone-${inheriting.id.slice(0, 8)}`]!.effort, "max");
	assert.equal("effort" in hooks()[`${workflow.agentName}-standalone-${elsewhere.id.slice(0, 8)}`]!, false);

	// upsertStandaloneHook itself: null removes what the copy carried over.
	const name = `${workflow.agentName}-standalone-direct00`;
	upsertStandaloneHook(workflow.hookUrl, name, { runner: "claude", model: null, effort: null, sandbox: null });
	assert.equal("effort" in hooks()[name]!, false);
	upsertStandaloneHook(workflow.hookUrl, name, { runner: "claude", model: null, effort: "medium", sandbox: null });
	assert.equal(hooks()[name]!.effort, "medium");
});

test("a standalone step dispatched first: its hook is written with its effort before the job is sent", async () => {
	const workflow = workflowOn({ effort: "high" });
	const step = addStep(workflow.id, "QA- dispatched standalone", { kind: "standalone", useSubagent: false, standaloneRunner: "codex" });
	await startWorkflow(workflow.id, cfg, log, [step.id]);
	const name = `${workflow.agentName}-standalone-${step.id.slice(0, 8)}`;
	assert.equal(posts(name).length, 1, "the step went to its own hook");
	assert.equal("effort" in hooks()[name]!, false, "codex does not inherit claude's high");
	assert.equal(hooks()[workflow.agentName]!.effort, "high");
});

test("standaloneEffort is stored, edited, cleared, and only a standalone step has it", () => {
	const workflow = workflowOn();
	const step = addStep(workflow.id, "QA- own effort", { kind: "standalone", useSubagent: false, standaloneEffort: "high" });
	assert.equal(step.standaloneEffort, "high");
	assert.equal(getStep(step.id)!.standaloneEffort, "high");

	editStep(workflow.id, step.id, "QA- own effort", { standaloneEffort: "low" });
	assert.equal(getStep(step.id)!.standaloneEffort, "low");
	editStep(workflow.id, step.id, "QA- own effort, new text", {});
	assert.equal(getStep(step.id)!.standaloneEffort, "low", "an edit that omits it keeps it");
	editStep(workflow.id, step.id, "QA- own effort", { standaloneEffort: null });
	assert.equal(getStep(step.id)!.standaloneEffort, null, "null = inherited");
	editStep(workflow.id, step.id, "QA- own effort", { standaloneEffort: "max" });
	editStep(workflow.id, step.id, "QA- own effort", { standaloneEffort: "  " });
	assert.equal(getStep(step.id)!.standaloneEffort, null, "blank = inherited");

	editStep(workflow.id, step.id, "QA- own effort", { standaloneEffort: "max" });
	editStep(workflow.id, step.id, "QA- now an agent step", { kind: "task" });
	assert.equal(getStep(step.id)!.standaloneEffort, null, "a step that stops being standalone loses it");

	assert.throws(() => addStep(workflow.id, "QA- agent step", { standaloneEffort: "high" }), /only a standalone step has standaloneEffort/);
	const task = addStep(workflow.id, "QA- agent step");
	assert.throws(() => editStep(workflow.id, task.id, "QA- agent step", { standaloneEffort: "high" }), /only a standalone step has standaloneEffort/);
	assert.equal(getStep(task.id)!.standaloneEffort, null);
});

test("a standalone step's level is checked against the agent it runs, with the API's message", async () => {
	const workflow = workflowOn();
	const from = { runner: "claude", permissionMode: "bypassPermissions", sandbox: "host" as const };
	assert.equal(await standaloneSettingsProblem({ ...INHERIT, standaloneEffort: "high" }, from), null);
	assert.equal(
		await standaloneSettingsProblem({ ...INHERIT, standaloneEffort: "minimal" }, from),
		'invalid standaloneEffort "minimal" for claude (allowed: low, medium, high, xhigh, max)',
	);
	assert.equal(await standaloneSettingsProblem({ ...INHERIT, standaloneRunner: "copilot", standaloneEffort: "minimal" }, from), null);
	assert.match(
		(await standaloneSettingsProblem({ ...INHERIT, standaloneRunner: "cursor", standaloneEffort: "high" }, from)) ?? "",
		/its effort goes in the model id, for example claude-opus-4-8\[effort=high\]/,
	);
	assert.match(
		(await standaloneSettingsProblem({ ...INHERIT, standaloneRunner: "free-code", standaloneEffort: "high" }, from)) ?? "",
		/free-code has no effort levels: its effort goes in the model id/,
	);
	// Through the check every route awaits before it adds or edits a step.
	await assert.rejects(checkStandaloneSettings(workflow.id, { kind: "standalone", standaloneEffort: "turbo" }), /allowed: low, medium, high, xhigh, max/);
	await checkStandaloneSettings(workflow.id, { kind: "standalone", standaloneRunner: "codex", standaloneEffort: "xhigh" });
	const step = addStep(workflow.id, "QA- checked", { kind: "standalone", useSubagent: false, standaloneRunner: "copilot", standaloneEffort: "none" });
	// Moving it to an agent that does not have its level is refused...
	await assert.rejects(checkStandaloneSettings(workflow.id, { standaloneRunner: "claude" }, step.id), /invalid standaloneEffort "none" for claude/);
	// ...unless the level goes with it.
	await checkStandaloneSettings(workflow.id, { standaloneRunner: "claude", standaloneEffort: null }, step.id);
});

test("a template's standalone step keeps its standaloneEffort; any other kind drops it", () => {
	const template = insertTemplate({
		name: "QA- effort template",
		steps: [
			{ description: "standalone", kind: "standalone", standaloneRunner: "codex", standaloneEffort: " high " },
			{ description: "inherits", kind: "standalone" },
			{ description: "agent step", kind: "task", standaloneEffort: "high" },
		],
	});
	const steps = getTemplate(template.id)!.steps;
	assert.equal(steps[0]!.standaloneEffort, "high");
	assert.equal(steps[1]!.standaloneEffort, null);
	assert.equal("standaloneEffort" in steps[2]!, false);
});

// --- 5. a database and a hooks.json from before this change ---------------------------

test("an old database migrates: the effort columns exist and every effort reads as null, the rest as it was", () => {
	const workflowColumns = (open().prepare("PRAGMA table_info(workflows)").all() as { name: string }[]).map((c) => c.name);
	const stepColumns = (open().prepare("PRAGMA table_info(steps)").all() as { name: string }[]).map((c) => c.name);
	assert.ok(workflowColumns.includes("recovery_effort"));
	assert.ok(stepColumns.includes("standalone_effort"));
	assert.equal(stepColumns.includes("effort"), false, "the workflow's effort lives on its hook, not in the database");

	const legacy = getWorkflow("legacy-wf")!;
	assert.equal(legacy.recoveryEffort, null);
	assert.equal(legacy.recoveryModel, "opus", "the recovery model is kept");
	assert.equal(getStep("legacy-task")!.standaloneEffort, null);
	const standalone = getStep(LEGACY_STANDALONE_STEP_ID)!;
	assert.equal(standalone.standaloneEffort, null);
	assert.equal(standalone.standaloneModel, "opus", "the standalone model is kept");
});

test("an old hooks.json loads with null efforts, and the hooks the hub refreshes for it are the hooks of today", () => {
	const before = fs.readFileSync(hooksFile, "utf8");
	const legacy = getWorkflow("legacy-wf")!;
	const runtime = hookRuntime(legacy.hookUrl);
	assert.equal(runtime.harness, "claude");
	assert.equal(runtime.model, "sonnet");
	assert.equal(runtime.effort, null);
	assert.equal(hookRuntime(hookUrl("legacy-agent-recovery")).effort, null);
	assert.equal(hookRuntime(hookUrl(LEGACY_STANDALONE_HOOK_NAME)).effort, null);
	assert.equal(standaloneRuntime(getStep(LEGACY_STANDALONE_STEP_ID)!, legacy)!.effort, null);

	// Refreshing them before a dispatch writes nothing: they already are what
	// the hub writes, i.e. a run gets the arguments of today.
	assert.ok(upsertRecoveryHook(legacy.hookUrl, legacy.recoveryModel, legacy.recoveryEffort));
	assert.equal(ensureStandaloneHook(getStep(LEGACY_STANDALONE_STEP_ID)!, legacy), true);
	const after = hooks();
	assert.deepEqual(after["legacy-agent"], LEGACY_HOOK);
	assert.deepEqual(after["legacy-agent-recovery"], LEGACY_RECOVERY_HOOK);
	assert.deepEqual(after[LEGACY_STANDALONE_HOOK_NAME], LEGACY_STANDALONE_HOOK);
	const legacyNames = ["legacy-agent", "legacy-agent-recovery", LEGACY_STANDALONE_HOOK_NAME];
	const pick = (text: string) =>
		JSON.stringify(legacyNames.map((name) => (JSON.parse(text) as { hooks: Record<string, unknown> }).hooks[name]));
	assert.equal(pick(fs.readFileSync(hooksFile, "utf8")), pick(before), "byte for byte the same entries");
});
